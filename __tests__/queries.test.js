const { clearDatabase } = require('../test-support/memory-database'); // must come before ../server
const request = require('supertest');

jest.spyOn(console, 'log').mockImplementation(() => {}); // hide the server's startup messages
const { app, mongoose, server } = require('../server');
const { clearRateLimits } = require('../rateLimits');
const { addUser } = require('../test-support/users');

// Adds a user and logs in, then returns functions that send requests as that user
const createUser = async (username) => {
    await addUser({ username, email: `${username}@example.com`, password: 'a-password' });
    const { token } = (await request(app).post('/login').send({ identifier: username, password: 'a-password' })).body;
    const send = (method, url, body) => request(app)[method](url).set('Authorization', `Bearer ${token}`).send(body);
    return {
        list: async () => (await send('get', '/api/queries')).body,
        tags: () => send('get', '/api/tags'),
        add: (body) => send('post', '/api/queries', body),
        edit: (id, body) => send('put', `/api/queries/${id}`, body),
        pin: (id) => send('patch', `/api/queries/${id}/pin`),
        share: (id, expiresInDays) => send('post', `/api/queries/${id}/share`, { expiresInDays }),
        stopSharing: (id) => send('delete', `/api/queries/${id}/share`),
        versions: async (id) => (await send('get', `/api/queries/${id}/versions`)).body,
        restoreVersion: (id, versionId) => send('post', `/api/queries/${id}/versions/${versionId}/restore`),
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
        ['delete', `/api/queries/${unknownId}/share`],
        ['get', `/api/queries/${unknownId}/versions`],
        ['post', `/api/queries/${unknownId}/versions/${unknownId}/restore`],
        ['delete', `/api/queries/${unknownId}`],
        ['get', '/api/trash'],
        ['post', `/api/trash/${unknownId}/restore`],
        ['delete', `/api/trash/${unknownId}`],
        ['delete', '/api/trash'],
    ])('needs a login for %s %s', async (method, url) => {
        expect((await request(app)[method](url).send(example)).statusCode).toBe(401);
    });
});

describe('Earlier versions', () => {
    const saved = (query) => ({ title: query.title, text: query.text, tags: query.tags });

    it('keeps what a query was before each edit, latest first', async () => {
        const { _id, createdAt } = (await ann.add(example)).body;
        expect(await ann.versions(_id)).toEqual([]);

        const second = (await ann.edit(_id, { title: 'Second', text: 'SELECT 2', tags: ['two'] })).body;
        await ann.edit(_id, { title: 'Third', text: 'SELECT 3' });
        const versions = await ann.versions(_id);
        expect(versions.map(saved)).toEqual([{ title: 'Second', text: 'SELECT 2', tags: ['two'] }, example]);
        expect(versions.map((version) => version.savedAt)).toEqual([second.editedAt, createdAt]);
    });

    it('keeps nothing when nothing changed, or when a query is pinned or shared', async () => {
        const { _id } = (await ann.add(example)).body;
        expect((await ann.edit(_id, example)).statusCode).toBe(200);
        await ann.pin(_id);
        await ann.share(_id);
        expect(await ann.versions(_id)).toEqual([]);
    });

    it('goes back to an earlier version, and keeps the current one', async () => {
        const { _id } = (await ann.add(example)).body;
        await ann.pin(_id);
        await ann.edit(_id, { title: 'Mistake', text: 'oops' });
        const [version] = await ann.versions(_id);

        const res = await ann.restoreVersion(_id, version._id);
        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({ _id, ...example, isPinned: true });
        expect((await ann.versions(_id)).map((item) => item.title)).toEqual(['Mistake', example.title]);
    });

    it('keeps the last 20', async () => {
        const { _id } = (await ann.add(example)).body;
        for (let i = 1; i <= 22; i++) await ann.edit(_id, { title: `Edit ${i}`, text: 'x' });
        const versions = await ann.versions(_id);
        expect(versions).toHaveLength(20);
        expect(versions[0].title).toBe('Edit 21');
        expect(versions[19].title).toBe('Edit 2');
    });

    it('loses nothing when two edits happen at the same moment', async () => {
        const { _id } = (await ann.add(example)).body;

        // Lets edit B happen completely between the moment edit A reads the query and the moment it saves
        const { prototype } = mongoose.model('Query');
        const realSave = prototype.save;
        const save = jest.spyOn(prototype, 'save').mockImplementationOnce(async function () {
            expect((await ann.edit(_id, { title: 'B', text: 'x' })).statusCode).toBe(200);
            return realSave.call(this);
        });
        try {
            expect((await ann.edit(_id, { title: 'A', text: 'x' })).statusCode).toBe(200);
        } finally {
            save.mockRestore();
        }

        expect((await ann.list())[0].title).toBe('A');
        expect((await ann.versions(_id)).map((version) => version.title)).toEqual(['B', example.title]);
    });

    it('are not sent along with the query, or shown to anyone with its link', async () => {
        const { _id } = (await ann.add(example)).body;
        const edited = (await ann.edit(_id, { title: 'New', text: 'SELECT 2' })).body;
        const { shareId } = (await ann.share(_id)).body;
        for (const body of [edited, (await ann.list())[0], (await ann.pin(_id)).body, (await openShared(shareId)).body]) {
            expect(JSON.stringify(body)).not.toContain(example.title);
        }
        // Left out by the database too, so that a long list stays fast
        expect(mongoose.model('Query').schema.path('versions').options.select).toBe(false);
    });

    it('are hidden from other users', async () => {
        const { _id } = (await ann.add(example)).body;
        await ann.edit(_id, { title: 'New', text: 'SELECT 2' });
        const [version] = await ann.versions(_id);
        expect(await bob.versions(_id)).toEqual({ message: expect.any(String) });
        expect((await bob.restoreVersion(_id, version._id)).statusCode).toBe(404);
        expect((await ann.list())[0].title).toBe('New');
    });

    it('come back when the query is restored from the trash', async () => {
        const { _id } = (await ann.add(example)).body;
        await ann.edit(_id, { title: 'New', text: 'SELECT 2' });
        await ann.remove(_id);
        expect(await ann.versions(_id)).toEqual({ message: expect.any(String) });
        await ann.restore(_id);
        expect(await ann.versions(_id)).toHaveLength(1);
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

    it.each([1, 7, 30])('can make a link that works for %i days', async (days) => {
        const { _id } = (await ann.add(example)).body;
        const { shareId, shareExpiresAt } = (await ann.share(_id, days)).body;
        expect(Math.abs(new Date(shareExpiresAt) - Date.now() - days * 24 * 60 * 60 * 1000)).toBeLessThan(5000);
        expect((await openShared(shareId)).statusCode).toBe(200);

        await mongoose.model('Query').updateOne({ _id }, { shareExpiresAt: new Date(Date.now() - 1) });
        expect((await openShared(shareId)).statusCode).toBe(404);

        const again = (await ann.share(_id, null)).body;
        expect(again.shareId).not.toBe(shareId);
        expect(again.shareExpiresAt).toBeNull();
        expect((await openShared(shareId)).statusCode).toBe(404);
        expect((await openShared(again.shareId)).statusCode).toBe(200);
    });

    it('can change how long a link works, and keeps the link', async () => {
        const { _id } = (await ann.add(example)).body;
        const { shareId } = (await ann.share(_id, null)).body;
        const shorter = (await ann.share(_id, 1)).body;
        expect(shorter).toEqual({ shareId, shareExpiresAt: expect.any(String) });
        expect((await ann.share(_id)).body).toEqual(shorter); // no time given, so nothing changes
        expect((await ann.share(_id, null)).body).toEqual({ shareId, shareExpiresAt: null });
    });

    it('turns a link off for good, and makes a new one when shared again', async () => {
        const { _id } = (await ann.add(example)).body;
        const { shareId } = (await ann.share(_id, 7)).body;
        expect((await bob.stopSharing(_id)).statusCode).toBe(404);
        expect((await openShared(shareId)).statusCode).toBe(200);

        expect((await ann.stopSharing(_id)).statusCode).toBe(200);
        expect((await openShared(shareId)).statusCode).toBe(404);
        const [query] = await ann.list();
        expect(query).toMatchObject({ ...example, isPublic: false });
        expect(query).not.toHaveProperty('shareId');

        const again = (await ann.share(_id)).body;
        expect(again.shareId).not.toBe(shareId);
        expect(again.shareExpiresAt).toBeNull();
        expect((await openShared(shareId)).statusCode).toBe(404);
    });

    it('lets several queries be not shared', async () => {
        for (const title of ['one', 'two']) {
            const { _id } = (await ann.add({ ...example, title })).body;
            await ann.share(_id);
            expect((await ann.stopSharing(_id)).statusCode).toBe(200);
        }
        expect(await ann.list()).toHaveLength(2);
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
