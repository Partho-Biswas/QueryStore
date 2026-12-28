const { clearDatabase } = require('../test-support/memory-database'); // must come before ../server
const request = require('supertest');

jest.spyOn(console, 'log').mockImplementation(() => {}); // hide the server's startup messages
const { app, mongoose, server } = require('../server');
const { clearRateLimits } = require('../rateLimits');

// Signs up and logs in, then returns functions that send requests as that user
const createUser = async (username) => {
    await request(app).post('/signup').send({ username, email: `${username}@example.com`, password: 'a-password' });
    const { token } = (await request(app).post('/login').send({ identifier: username, password: 'a-password' })).body;
    const send = (method, url, body) => request(app)[method](url).set('Authorization', `Bearer ${token}`).send(body);
    return {
        list: async () => (await send('get', '/api/queries')).body,
        tags: () => send('get', '/api/tags'),
        add: (body) => send('post', '/api/queries', body),
        edit: (id, body) => send('put', `/api/queries/${id}`, body),
        pin: (id) => send('patch', `/api/queries/${id}/pin`),
        share: (id) => send('post', `/api/queries/${id}/share`),
        remove: (id) => send('delete', `/api/queries/${id}`),
        trash: async () => (await send('get', '/api/trash')).body,
        restore: (id) => send('post', `/api/trash/${id}/restore`),
        removeForever: (id) => send('delete', `/api/trash/${id}`),
        emptyTrash: () => send('delete', '/api/trash'),
    };
};
const openShared = (shareId) => request(app).get(`/api/public/queries/${shareId}`);

const example = { title: 'All users', text: 'SELECT * FROM users;', tags: ['users'] };
const unknownId = '64b000000000000000000000';
let ann;
let bob;

beforeEach(async () => {
    clearDatabase();
    clearRateLimits();
    [ann, bob] = [await createUser('ann'), await createUser('bob')];
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

describe('Queries', () => {
    it('saves a query and lists it', async () => {
        const res = await ann.add(example);
        expect(res.statusCode).toBe(201);
        expect(res.body).toMatchObject({ ...example, isPinned: false, isPublic: false });
        expect(await ann.list()).toEqual([res.body]);
    });

    it('keeps the text exactly as written, and cleans up tags', async () => {
        const text = "  SELECT '<b>'\n\tFROM t;  ";
        const { body } = await ann.add({ title: 'Exact', text, tags: [' Users ', 'API', '  '] });
        expect(body.text).toBe(text);
        expect(body.tags).toEqual(['users', 'api']);
    });

    it('works without tags', async () => {
        const res = await ann.add({ title: 'No tags', text: 'SELECT 1' });
        expect(res.statusCode).toBe(201);
        expect(res.body.tags).toEqual([]);
    });

    it('edits a query and returns the new version', async () => {
        const { _id } = (await ann.add(example)).body;
        const res = await ann.edit(_id, { title: 'Changed', text: 'SELECT 2', tags: ['New'] });
        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({ _id, title: 'Changed', text: 'SELECT 2', tags: ['new'] });
        expect(await ann.list()).toEqual([res.body]);
    });

    it('deletes only the chosen query', async () => {
        const first = (await ann.add(example)).body;
        const second = (await ann.add({ ...example, title: 'Second' })).body;
        expect((await ann.remove(first._id)).statusCode).toBe(200);
        expect(await ann.list()).toEqual([second]);
        expect((await ann.remove(first._id)).statusCode).toBe(404);
    });

    it('lists pinned queries first, then the newest', async () => {
        const ids = [];
        for (const title of ['oldest', 'middle', 'newest']) {
            ids.push((await ann.add({ ...example, title })).body._id);
            await new Promise((r) => setTimeout(r, 5)); // so that the creation times differ
        }
        const titles = async () => (await ann.list()).map((query) => query.title);
        expect(await titles()).toEqual(['newest', 'middle', 'oldest']);

        expect((await ann.pin(ids[0])).body.isPinned).toBe(true);
        expect(await titles()).toEqual(['oldest', 'newest', 'middle']);

        expect((await ann.pin(ids[0])).body.isPinned).toBe(false);
        expect(await titles()).toEqual(['newest', 'middle', 'oldest']);
    });

    it('ignores fields a visitor must not set', async () => {
        const { body } = await ann.add({ ...example, user: unknownId, isPublic: true, shareId: 'chosen', isPinned: true });
        expect(body).toMatchObject({ isPublic: false, isPinned: false });
        expect(body.shareId).toBeUndefined();
        expect(await ann.list()).toHaveLength(1);
    });
});

describe('Privacy between users', () => {
    it('hides queries and tags from other users', async () => {
        await ann.add(example);
        expect(await bob.list()).toEqual([]);
        expect((await bob.tags()).body).toEqual([]);
    });

    it("does not let anyone change, pin, share, or delete another user's query", async () => {
        const query = (await ann.add(example)).body;
        const codes = [
            await bob.edit(query._id, { title: 'x', text: 'x' }),
            await bob.pin(query._id),
            await bob.share(query._id),
            await bob.remove(query._id),
        ].map((res) => res.statusCode);
        expect(codes).toEqual([404, 404, 404, 404]);
        expect(await ann.list()).toEqual([query]);
    });

    it.each([
        ['get', '/api/queries'],
        ['get', '/api/tags'],
        ['post', '/api/queries'],
        ['put', `/api/queries/${unknownId}`],
        ['patch', `/api/queries/${unknownId}/pin`],
        ['post', `/api/queries/${unknownId}/share`],
        ['delete', `/api/queries/${unknownId}`],
        ['get', '/api/trash'],
        ['post', `/api/trash/${unknownId}/restore`],
        ['delete', `/api/trash/${unknownId}`],
        ['delete', '/api/trash'],
    ])('needs a login for %s %s', async (method, url) => {
        expect((await request(app)[method](url).send(example)).statusCode).toBe(401);
    });
});

describe('Trash', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const addAndRemove = async (user, title) => {
        const query = (await user.add({ ...example, title })).body;
        await user.remove(query._id);
        return query;
    };

    it('keeps a deleted query for 30 days', async () => {
        const query = await addAndRemove(ann, 'Old');
        expect(await ann.list()).toEqual([]);
        const [trashed] = await ann.trash();
        expect(trashed).toMatchObject({ _id: query._id, title: 'Old', text: example.text });
        expect(new Date(trashed.removedAt) - new Date(trashed.deletedAt)).toBe(30 * DAY);
    });

    it('lets MongoDB remove only queries that are in the trash, after 30 days', () => {
        const expiring = mongoose.model('Query').schema.indexes().filter(([, options]) => 'expireAfterSeconds' in options);
        expect(expiring).toEqual([[{ deletedAt: 1 }, expect.objectContaining({ expireAfterSeconds: 30 * 24 * 60 * 60 })]]);
    });

    it('never gives a query a deletion date before it is deleted', async () => {
        const { _id } = (await ann.add({ ...example, deletedAt: new Date(0) })).body;
        await ann.edit(_id, { ...example, deletedAt: new Date(0) });
        await ann.pin(_id);
        const saved = await mongoose.model('Query').findById(_id).lean();
        expect(saved).not.toHaveProperty('deletedAt');
        expect(await ann.list()).toHaveLength(1);
    });

    it('restores a query exactly as it was', async () => {
        const { _id } = (await ann.add(example)).body;
        const before = (await ann.pin(_id)).body;
        await ann.remove(_id);
        expect((await ann.restore(_id)).statusCode).toBe(200);
        expect(await ann.list()).toEqual([before]);
        expect(await ann.trash()).toEqual([]);
        expect(await mongoose.model('Query').findById(_id).lean()).not.toHaveProperty('deletedAt');
    });

    it('lists the latest deleted query first', async () => {
        await addAndRemove(ann, 'first');
        await new Promise((r) => setTimeout(r, 5)); // so that the deletion times differ
        await addAndRemove(ann, 'second');
        expect((await ann.trash()).map((query) => query.title)).toEqual(['second', 'first']);
    });

    it('deletes one query for good', async () => {
        const gone = await addAndRemove(ann, 'gone');
        await addAndRemove(ann, 'kept');
        expect((await ann.removeForever(gone._id)).statusCode).toBe(200);
        expect((await ann.trash()).map((query) => query.title)).toEqual(['kept']);
        expect((await ann.restore(gone._id)).statusCode).toBe(404);
    });

    it("empties only the user's own trash, and leaves saved queries alone", async () => {
        await ann.add({ ...example, title: 'saved' });
        await addAndRemove(ann, 'one');
        await addAndRemove(ann, 'two');
        await addAndRemove(bob, 'of bob');
        expect((await ann.emptyTrash()).body.deletedCount).toBe(2);
        expect(await ann.trash()).toEqual([]);
        expect((await ann.list()).map((query) => query.title)).toEqual(['saved']);
        expect((await bob.trash()).map((query) => query.title)).toEqual(['of bob']);
    });

    it('cannot delete a saved query for good without going through the trash', async () => {
        const { _id } = (await ann.add(example)).body;
        expect((await ann.removeForever(_id)).statusCode).toBe(404);
        expect((await ann.restore(_id)).statusCode).toBe(404);
        expect(await ann.list()).toHaveLength(1);
    });

    it('does not allow editing, pinning, or sharing a query in the trash', async () => {
        const { _id } = await addAndRemove(ann, 'trashed');
        const codes = [await ann.edit(_id, example), await ann.pin(_id), await ann.share(_id)].map((res) => res.statusCode);
        expect(codes).toEqual([404, 404, 404]);
    });

    it("hides the trash from other users", async () => {
        const { _id } = await addAndRemove(ann, 'private');
        expect(await bob.trash()).toEqual([]);
        expect((await bob.restore(_id)).statusCode).toBe(404);
        expect((await bob.removeForever(_id)).statusCode).toBe(404);
        expect(await ann.trash()).toHaveLength(1);
    });

    it('turns a shared link off, and on again after a restore', async () => {
        const { _id } = (await ann.add(example)).body;
        const { shareId } = (await ann.share(_id)).body;
        await ann.remove(_id);
        expect((await openShared(shareId)).statusCode).toBe(404);
        await ann.restore(_id);
        expect((await openShared(shareId)).statusCode).toBe(200);
    });
});

describe('Tags', () => {
    it('lists each tag once, in alphabetical order', async () => {
        await ann.add({ ...example, tags: ['users', 'api'] });
        await ann.add({ ...example, tags: ['Users', 'billing'] });
        const res = await ann.tags();
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(['api', 'billing', 'users']);
    });

    it('drops a tag when no query uses it anymore', async () => {
        const { _id } = (await ann.add(example)).body;
        await ann.remove(_id);
        expect((await ann.tags()).body).toEqual([]);
    });
});

describe('Sharing', () => {
    it('lets anyone with the link read the query, without private details', async () => {
        const { _id } = (await ann.add(example)).body;
        const res = await ann.share(_id);
        expect(res.statusCode).toBe(200);
        expect(res.body.shareId).toMatch(/^[0-9a-f]{24}$/);

        const shared = await openShared(res.body.shareId);
        expect(shared.statusCode).toBe(200);
        expect(shared.body).toMatchObject(example);
        expect(Object.keys(shared.body).sort()).toEqual(['createdAt', 'tags', 'text', 'title']);
    });

    it('keeps the same link when shared again, and shows later edits', async () => {
        const { _id } = (await ann.add(example)).body;
        const { shareId } = (await ann.share(_id)).body;
        await ann.edit(_id, { title: 'Edited', text: 'SELECT 2' });
        expect((await ann.share(_id)).body.shareId).toBe(shareId);
        expect((await openShared(shareId)).body.title).toBe('Edited');
    });

    it('gives nothing for unknown links, unshared queries, or deleted queries', async () => {
        const { _id } = (await ann.add(example)).body;
        expect((await openShared('unknown')).statusCode).toBe(404);
        expect((await openShared(_id)).statusCode).toBe(404);

        const { shareId } = (await ann.share(_id)).body;
        await ann.remove(_id);
        expect((await openShared(shareId)).statusCode).toBe(404);
    });
});
