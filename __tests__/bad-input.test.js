const { clearDatabase } = require('../test-support/memory-database'); // must come before ../server
const fs = require('fs');
const path = require('path');
const request = require('supertest');

jest.spyOn(console, 'log').mockImplementation(() => {}); // hide the server's startup messages
const { app, mongoose, server } = require('../server');
const { clearRateLimits } = require('../rateLimits');
const { addUser } = require('../test-support/users');

const User = mongoose.model('User');
const ann = { username: 'ann', email: 'ann@example.com', password: 'a-password' };
const post = (url, body) => request(app).post(url).send(body);

// Values that try to become database commands, or that are simply not text
const notText = [{ $ne: null }, { $gt: '' }, { $regex: '.*' }, { $where: 'sleep(5000)' }, { $in: ['ann'] }, ['ann'], { toLowerCase: 'x' }, true, 7, null, '', '   '];
const trickText = ["' OR '1'='1", "ann'; DROP TABLE users;--", '{"$ne":null}', '[$ne]', '__proto__'];

let token;
let asAnn;

beforeEach(async () => {
    clearDatabase();
    clearRateLimits();
    await addUser(ann);
    token = (await post('/login', { identifier: 'ann', password: ann.password })).body.token;
    asAnn = (method, url, body) => request(app)[method](url).set('Authorization', `Bearer ${token}`).send(body);
});

afterEach(() => jest.restoreAllMocks());
afterAll(() => new Promise((resolve) => server.close(resolve)));

// Sends one request per value and returns the different status codes that came back
const codesFor = async (values, send) => {
    const codes = new Set();
    for (const value of values) {
        clearRateLimits();
        codes.add((await send(value)).statusCode);
    }
    return [...codes];
};

describe('Login, signup, and password reset', () => {
    it('never logs in with something that is not the password', async () => {
        const passwords = notText.filter((value) => value !== '   ');
        expect(await codesFor(notText, (identifier) => post('/login', { identifier, password: ann.password }))).toEqual([400]);
        expect(await codesFor(passwords, (password) => post('/login', { identifier: 'ann', password }))).toEqual([400]);
        expect(await codesFor(trickText, (identifier) => post('/login', { identifier, password: ann.password }))).toEqual([401]);
        expect(await codesFor(trickText, (password) => post('/login', { identifier: 'ann', password }))).toEqual([401]);
    });

    it('refuses signups with anything but text', async () => {
        for (const field of ['username', 'email']) {
            expect(await codesFor(notText, (value) => post('/signup', { ...ann, username: 'new', email: 'new@example.com', [field]: value }))).toEqual([400]);
        }
        expect(await User.findOne({ username: 'new' })).toBeNull();
    });

    it('refuses codes that are anything but text', async () => {
        for (const field of ['confirmationId', 'code']) {
            const good = { confirmationId: 'a'.repeat(32), code: '000000' };
            for (const url of ['/api/signup/confirm', '/api/account/email/confirm']) {
                expect(await codesFor(notText, (value) => asAnn('post', url, { ...good, [field]: value }))).toEqual([400]);
            }
        }
    });

    it('refuses account changes with anything but text', async () => {
        const passwords = notText.filter((value) => value !== '   ');
        for (const url of ['/api/account/password', '/api/account/email', '/api/account/delete']) {
            const good = { newPassword: 'hacked', email: 'new@example.com' };
            expect(await codesFor(passwords, (currentPassword) => asAnn('post', url, { ...good, currentPassword }))).toEqual([400]);
        }
        const currentPassword = ann.password;
        expect(await codesFor(notText, (newPassword) => asAnn('post', '/api/account/password', { currentPassword, newPassword }))).toEqual([400]);
        expect(await codesFor(notText, (email) => asAnn('post', '/api/account/email', { currentPassword, email }))).toEqual([400]);
        expect((await post('/login', { identifier: 'ann', password: ann.password })).statusCode).toBe(200);
    });

    it('refuses password resets with anything but text', async () => {
        for (const field of ['email', 'code', 'newPassword']) {
            const good = { email: ann.email, code: '000000', newPassword: 'hacked' };
            expect(await codesFor(notText, (value) => post('/api/reset-password', { ...good, [field]: value }))).toEqual([400]);
            if (field === 'newPassword') continue; // not sent when only checking the code
            expect(await codesFor(notText, (value) => post('/api/reset-password/check', { ...good, [field]: value }))).toEqual([400]);
        }
        expect((await post('/login', { identifier: 'ann', password: ann.password })).statusCode).toBe(200);
    });

    it('answers requests with no content or broken JSON clearly', async () => {
        for (const url of ['/login', '/signup', '/api/signup/confirm', '/api/forgot-password', '/api/reset-password', '/api/reset-password/check']) {
            expect((await request(app).post(url)).statusCode).toBe(400);
            const broken = await request(app).post(url).set('Content-Type', 'application/json').send('{"broken');
            expect(broken.statusCode).toBe(400);
            expect(broken.body.message).toBe('The request was not understood.');
        }
    });
});

describe('Queries', () => {
    const good = { title: 'All users', text: 'SELECT 1', tags: ['users'] };

    it('answers 404 for a query id that cannot exist', async () => {
        const ids = ['abc', '1', 'undefined', '$ne', "' OR 1=1", '{"$ne":null}', 'abcdefghijkl'].map(encodeURIComponent);
        expect(await codesFor(ids, (id) => asAnn('put', `/api/queries/${id}`, good))).toEqual([404]);
        expect(await codesFor(ids, (id) => asAnn('delete', `/api/queries/${id}`))).toEqual([404]);
        expect(await codesFor(ids, (id) => asAnn('patch', `/api/queries/${id}/pin`))).toEqual([404]);
        expect(await codesFor(ids, (id) => asAnn('post', `/api/queries/${id}/share`))).toEqual([404]);
        expect(await codesFor(ids, (id) => asAnn('delete', `/api/queries/${id}/share`))).toEqual([404]);
        expect(await codesFor(ids, (id) => asAnn('get', `/api/queries/${id}/versions`))).toEqual([404]);
        const { _id } = (await asAnn('post', '/api/queries', good)).body;
        expect(await codesFor(ids, (id) => asAnn('post', `/api/queries/${_id}/versions/${id}/restore`))).toEqual([404]);
        expect(await codesFor(ids, (id) => request(app).get(`/api/public/queries/${id}`))).toEqual([404]);
    });

    it('answers 400 for a title, text, or tags in the wrong format, and changes nothing', async () => {
        const { _id } = (await asAnn('post', '/api/queries', good)).body;
        const badTags = ['users', 7, true, { $ne: null }, [1], [null], [['users']], [{ $gt: '' }]];
        for (const [method, url] of [['post', '/api/queries'], ['put', `/api/queries/${_id}`]]) {
            expect(await codesFor(notText, (title) => asAnn(method, url, { ...good, title }))).toEqual([400]);
            expect(await codesFor(notText, (text) => asAnn(method, url, { ...good, text }))).toEqual([400]);
            expect(await codesFor(badTags, (tags) => asAnn(method, url, { ...good, tags }))).toEqual([400]);
            expect((await asAnn(method, url)).statusCode).toBe(400);
        }
        const saved = (await asAnn('get', '/api/queries')).body;
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject(good);
    });

    it('answers 400 for a link that should work for an unknown time, and shares nothing', async () => {
        const { _id } = (await asAnn('post', '/api/queries', good)).body;
        const badDays = [0, -1, 2, 1.5, 1e9, '7', '', true, false, [7], { $gt: 0 }];
        expect(await codesFor(badDays, (expiresInDays) => asAnn('post', `/api/queries/${_id}/share`, { expiresInDays }))).toEqual([400]);
        expect((await asAnn('get', '/api/queries')).body[0].isPublic).toBe(false);
    });

    it('says when a query is too large', async () => {
        const res = await asAnn('post', '/api/queries', { ...good, text: 'x'.repeat(200000) });
        expect(res.statusCode).toBe(413);
        expect(res.body.message).toBe('That is too large to save.');
    });

    it('does not reveal details when something unexpected breaks', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(User, 'findOne').mockImplementation(() => { throw new Error('secret detail'); });
        const res = await post('/login', { identifier: 'ann', password: ann.password });
        expect(res.statusCode).toBe(500);
        expect(res.text).not.toContain('secret detail');
    });
});

describe('Unique accounts', () => {
    it('allows several old accounts without an email', async () => {
        await User.collection.insertOne({ _id: new mongoose.Types.ObjectId(), username: 'old1', passwordHash: 'x' });
        await User.collection.insertOne({ _id: new mongoose.Types.ObjectId(), username: 'old2', passwordHash: 'x' });
        expect(await User.findOne({ username: 'old2' })).not.toBeNull();
    });
});

it('sends every login from the login page in the format the server expects', () => {
    const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'auth.js'), 'utf8');
    const logins = page.match(/fetch\('\/login'[\s\S]*?JSON\.stringify\(\{[^}]*\}/g);
    expect(logins).toHaveLength(2); // the login form, and the automatic login after signup
    for (const login of logins) expect(login).toMatch(/\{ identifier\b/);
});
