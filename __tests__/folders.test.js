const { clearDatabase } = require('../test-support/memory-database'); // must come before ../server
const request = require('supertest');

jest.spyOn(console, 'log').mockImplementation(() => {}); // hide the server's startup messages
const { app, mongoose, server } = require('../server');
const { clearRateLimits } = require('../rateLimits');
const { addUser } = require('../test-support/users');

const Folder = mongoose.model('Folder');
const unknownId = '64b000000000000000000000';
const password = 'a-password';

// Adds a user and logs in, then returns functions that send requests as that user
const createUser = async (username) => {
    await addUser({ username, email: `${username}@example.com`, password });
    const { token } = (await request(app).post('/login').send({ identifier: username, password })).body;
    const send = (method, url, body) => request(app)[method](url).set('Authorization', `Bearer ${token}`).send(body);
    return {
        send,
        folders: async () => (await send('get', '/api/folders')).body,
        addFolder: (name) => send('post', '/api/folders', { name }),
        rename: (id, name) => send('put', `/api/folders/${id}`, { name }),
        removeFolder: (id) => send('delete', `/api/folders/${id}`),
        move: (queryIds, folderId) => send('post', '/api/queries/move', { queryIds, folderId }),
        add: async (title, folderId) => (await send('post', '/api/queries', { title, text: 'SELECT 1', folderId })).body,
        // { title: folder id, or undefined when it is in no folder }
        places: async () => Object.fromEntries((await send('get', '/api/queries')).body.map((query) => [query.title, query.folder])),
    };
};

let ann;
let bob;

beforeEach(async () => {
    clearDatabase();
    clearRateLimits();
    [ann, bob] = [await createUser('ann'), await createUser('bob')];
});

afterEach(() => jest.restoreAllMocks());
afterAll(() => new Promise((resolve) => server.close(resolve)));

it.each([
    ['get', '/api/folders'],
    ['post', '/api/folders'],
    ['put', `/api/folders/${unknownId}`],
    ['delete', `/api/folders/${unknownId}`],
    ['post', '/api/queries/move'],
])('needs a login for %s %s', async (method, url) => {
    expect((await request(app)[method](url).send({ name: 'x' })).statusCode).toBe(401);
});

describe('Folders', () => {
    it('are listed by name, with numbers in the right order', async () => {
        for (const name of ['Week 10', 'week 2', ' Billing ']) expect((await ann.addFolder(name)).statusCode).toBe(201);
        const folders = await ann.folders();
        expect(folders.map((folder) => folder.name)).toEqual(['Billing', 'week 2', 'Week 10']);
        expect(Object.keys(folders[0]).sort()).toEqual(['_id', 'name']);
    });

    it('cannot have the same name twice, but two users can use the same name', async () => {
        await ann.addFolder('Reports');
        expect((await ann.addFolder(' REPORTS ')).statusCode).toBe(409);
        expect((await bob.addFolder('Reports')).statusCode).toBe(201);
        expect(await ann.folders()).toHaveLength(1);
    });

    it('cannot get the same name twice when created at the same moment', async () => {
        await ann.addFolder('Reports');
        jest.spyOn(Folder, 'find').mockResolvedValueOnce([]); // the other one was not there yet when this one looked
        expect((await ann.addFolder('Reports')).statusCode).toBe(409);
        expect(await ann.folders()).toHaveLength(1);
    });

    it('can be renamed, also when only capital letters change', async () => {
        const { _id } = (await ann.addFolder('reports')).body;
        await ann.addFolder('Billing');
        expect((await ann.rename(_id, 'Reports')).body).toEqual({ _id, name: 'Reports' });
        expect((await ann.rename(_id, 'billing')).statusCode).toBe(409);
        expect((await ann.folders()).map((folder) => folder.name)).toEqual(['Billing', 'Reports']);
    });

    it.each([undefined, null, '', '   ', 7, ['x'], { $ne: null }, 'x'.repeat(51)])('cannot be named %j', async (name) => {
        const { _id } = (await ann.addFolder('Reports')).body;
        expect((await ann.addFolder(name)).statusCode).toBe(400);
        expect((await ann.rename(_id, name)).statusCode).toBe(400);
        expect(await ann.folders()).toEqual([{ _id, name: 'Reports' }]);
    });

    it('keep their queries when deleted, also the ones in the trash', async () => {
        const { _id } = (await ann.addFolder('Reports')).body;
        const other = (await ann.addFolder('Other')).body._id;
        await ann.add('inside', _id);
        await ann.add('elsewhere', other);
        const trashed = await ann.add('trashed', _id);
        await ann.send('delete', `/api/queries/${trashed._id}`);

        expect((await ann.removeFolder(_id)).statusCode).toBe(200);
        await ann.send('post', `/api/trash/${trashed._id}/restore`);
        expect(await ann.places()).toEqual({ inside: undefined, elsewhere: other, trashed: undefined });
        expect(await ann.folders()).toHaveLength(1);
        expect((await ann.removeFolder(_id)).statusCode).toBe(404);
    });

    it("cannot be seen, changed, or filled by another user", async () => {
        const { _id } = (await ann.addFolder('Private')).body;
        const inside = await ann.add('inside', _id);
        const { _id: bobsQuery } = await bob.add('of bob');

        expect(await bob.folders()).toEqual([]);
        expect((await bob.rename(_id, 'Mine')).statusCode).toBe(404);
        expect((await bob.removeFolder(_id)).statusCode).toBe(404);
        expect((await bob.move([bobsQuery], _id)).statusCode).toBe(404);
        expect((await bob.move([inside._id], null)).statusCode).toBe(404);
        expect((await bob.send('post', '/api/queries', { title: 'x', text: 'x', folderId: _id })).statusCode).toBe(404);

        expect(await ann.folders()).toEqual([{ _id, name: 'Private' }]);
        expect(await ann.places()).toEqual({ inside: _id });
        expect(await bob.places()).toEqual({ 'of bob': undefined });
    });

    it('are deleted together with the account', async () => {
        await ann.addFolder('Reports');
        await bob.addFolder('Reports');
        await ann.send('post', '/api/account/delete', { currentPassword: password });
        expect(await Folder.find({})).toHaveLength(1);
    });
});

describe('Queries in folders', () => {
    it('can be moved many at once, to another folder, and out again', async () => {
        const [first, second] = [(await ann.addFolder('First')).body._id, (await ann.addFolder('Second')).body._id];
        const [a, b] = [await ann.add('a'), await ann.add('b', first)];
        await ann.add('c');

        expect((await ann.move([a._id, b._id], second)).body.movedCount).toBe(2);
        expect(await ann.places()).toEqual({ a: second, b: second, c: undefined });
        expect((await ann.move([a._id], null)).statusCode).toBe(200);
        expect(await ann.places()).toEqual({ a: undefined, b: second, c: undefined });
    });

    it('only move the queries of the user, when the list also has others', async () => {
        const { _id } = (await ann.addFolder('Reports')).body;
        const [mine, other] = [await ann.add('mine'), await bob.add('of bob')];
        expect((await ann.move([mine._id, other._id], _id)).body.movedCount).toBe(1);
        expect(await bob.places()).toEqual({ 'of bob': undefined });
    });

    it('stay in their folder when edited, pinned, or restored from the trash', async () => {
        const { _id } = (await ann.addFolder('Reports')).body;
        const query = await ann.add('a', _id);
        await ann.send('put', `/api/queries/${query._id}`, { title: 'a', text: 'SELECT 2' });
        await ann.send('patch', `/api/queries/${query._id}/pin`);
        await ann.send('delete', `/api/queries/${query._id}`);
        await ann.send('post', `/api/trash/${query._id}/restore`);
        expect(await ann.places()).toEqual({ a: _id });
    });

    it('do not show their folder to people with a shared link', async () => {
        const { _id } = (await ann.addFolder('Secret project')).body;
        const query = await ann.add('a', _id);
        const { shareId } = (await ann.send('post', `/api/queries/${query._id}/share`)).body;
        const shared = (await request(app).get(`/api/public/queries/${shareId}`)).body;
        expect(Object.keys(shared).sort()).toEqual(['createdAt', 'tags', 'text', 'title']);
    });

    it('are not moved by a request that makes no sense', async () => {
        const { _id } = (await ann.addFolder('Reports')).body;
        const query = await ann.add('a');
        for (const ids of [undefined, null, [], 'abc', query._id, ['abc'], [null], [{ $ne: null }], { $ne: null }]) {
            expect((await ann.move(ids, _id)).statusCode).toBe(400);
        }
        expect((await ann.move([query._id], undefined)).statusCode).toBe(400);
        for (const folderId of ['', 'abc', 7, unknownId, { $ne: null }, [_id]]) {
            expect((await ann.move([query._id], folderId)).statusCode).toBe(404);
            expect((await ann.send('post', '/api/queries', { title: 'x', text: 'x', folderId })).statusCode).toBe(404);
        }
        for (const id of ['abc', '$ne', '1']) {
            expect((await ann.rename(id, 'x')).statusCode).toBe(404);
            expect((await ann.removeFolder(id)).statusCode).toBe(404);
        }
        expect(await ann.places()).toEqual({ a: undefined });
    });
});
