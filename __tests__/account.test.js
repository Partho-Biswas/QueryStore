const { clearDatabase } = require('../test-support/memory-database'); // must come before ../server
const jwt = require('jsonwebtoken');
const request = require('supertest');

jest.spyOn(console, 'log').mockImplementation(() => {}); // hide the server's startup messages
const { app, mongoose, server } = require('../server');
const { clearRateLimits } = require('../rateLimits');
const { addUser, catchMail, waitForMail } = require('../test-support/users');

const User = mongoose.model('User');
const Query = mongoose.model('Query');

const ann = { username: 'ann', email: 'ann@example.com', password: 'first-password' };
const bob = { username: 'bob', email: 'bob@example.com', password: 'bobs-password' };
const currentPassword = ann.password;
const login = (identifier, password, rememberMe) => request(app).post('/login').send({ identifier, password, rememberMe });
const as = (token) => (method, url, body) => request(app)[method](url).set('Authorization', `Bearer ${token}`).send(body);
const logIn = async ({ username, password }, rememberMe) => (await login(username, password, rememberMe)).body.token;

let sentMail;
let asAnn;

beforeEach(async () => {
    clearDatabase();
    clearRateLimits();
    sentMail = catchMail();
    await addUser(ann);
    await addUser(bob);
    asAnn = as(await logIn(ann));
});

afterEach(() => jest.restoreAllMocks());
afterAll(() => new Promise((resolve) => server.close(resolve)));

it('shows the username and email, and nothing secret', async () => {
    expect((await asAnn('get', '/api/account')).body).toEqual({ username: 'ann', email: ann.email });
});

it.each([
    ['get', '/api/account'],
    ['post', '/api/account/password'],
    ['post', '/api/account/email'],
    ['post', '/api/account/email/confirm'],
    ['post', '/api/account/delete'],
])('needs a login for %s %s', async (method, url) => {
    expect((await request(app)[method](url).send({ currentPassword })).statusCode).toBe(401);
});

describe('The current password', () => {
    it.each(['password', 'email', 'delete'])('is needed for %s', async (action) => {
        const body = { newPassword: 'second-password', email: 'new@example.com' };
        expect((await asAnn('post', `/api/account/${action}`, body)).statusCode).toBe(400);
        // Not 401, which the pages understand as "your login has ended"
        expect((await asAnn('post', `/api/account/${action}`, { ...body, currentPassword: 'wrong' })).statusCode).toBe(403);
        expect(sentMail).toEqual([]);
        expect((await login('ann', ann.password)).statusCode).toBe(200);
    });

    it('can be guessed wrong 10 times, on all actions together', async () => {
        for (let i = 0; i < 10; i++) {
            const action = ['password', 'email', 'delete'][i % 3];
            expect((await asAnn('post', `/api/account/${action}`, { currentPassword: 'wrong' })).statusCode).toBe(403);
        }
        expect((await asAnn('post', '/api/account/delete', { currentPassword })).statusCode).toBe(429);
        const asBob = as(await logIn(bob));
        expect((await asBob('post', '/api/account/delete', { currentPassword: 'wrong' })).statusCode).toBe(403);
    });
});

describe('Changing the password', () => {
    const change = (send, newPassword = 'second-password') => send('post', '/api/account/password', { currentPassword, newPassword });

    it('logs out other devices, but not this one', async () => {
        const asOtherDevice = as(await logIn(ann));
        const res = await change(asAnn);
        expect(res.statusCode).toBe(200);

        expect((await asOtherDevice('get', '/api/queries')).statusCode).toBe(401);
        expect((await as(res.body.token)('get', '/api/queries')).statusCode).toBe(200);
        expect((await login('ann', 'second-password')).statusCode).toBe(200);
        expect((await login('ann', ann.password)).statusCode).toBe(401);
    });

    it.each([[true], [false]])('does not make the login last longer (remember me: %s)', async (rememberMe) => {
        const before = await logIn(ann, rememberMe);
        const { token } = (await change(as(before))).body;
        expect(Math.abs(jwt.decode(token).exp - jwt.decode(before).exp)).toBeLessThanOrEqual(1);
    });

    it('cancels a reset code that was sent before', async () => {
        await request(app).post('/api/forgot-password').send({ email: ann.email });
        const { code } = await waitForMail(sentMail);
        await change(asAnn);
        const res = await request(app).post('/api/reset-password').send({ email: ann.email, code, newPassword: 'third-password' });
        expect(res.statusCode).toBe(400);
        expect((await login('ann', 'second-password')).statusCode).toBe(200);
    });
});

describe('Changing the email', () => {
    const ask = (email = 'new@example.com', send = asAnn) => send('post', '/api/account/email', { currentPassword, email });
    const confirm = (confirmationId, code, send = asAnn) => send('post', '/api/account/email/confirm', { confirmationId, code });

    it('waits for the code that was sent to the new address', async () => {
        const res = await ask(' New@Example.com ');
        expect(res.statusCode).toBe(202);
        expect(sentMail).toEqual([expect.objectContaining({ purpose: 'email-change', to: 'new@example.com' })]);
        expect((await asAnn('get', '/api/account')).body.email).toBe(ann.email);

        const { confirmationId } = res.body;
        expect((await confirm(confirmationId, sentMail[0].code)).body.email).toBe('new@example.com');
        expect((await login('new@example.com', ann.password)).statusCode).toBe(200);
        expect((await login(ann.email, ann.password)).statusCode).toBe(401);
        expect((await confirm(confirmationId, sentMail[0].code)).statusCode).toBe(400);
    });

    it('refuses the same email, a used one, and one that is not valid', async () => {
        expect((await ask(ann.email)).statusCode).toBe(400);
        expect((await ask(bob.email)).statusCode).toBe(409);
        expect((await ask('not-an-email')).statusCode).toBe(400);
        expect(sentMail).toEqual([]);
    });

    it("does not accept someone else's code, or a code for signing up", async () => {
        const { confirmationId } = (await ask()).body;
        const asBob = as(await logIn(bob));
        expect((await confirm(confirmationId, sentMail[0].code, asBob)).statusCode).toBe(400);
        expect((await request(app).post('/api/signup/confirm').send({ confirmationId, code: sentMail[0].code })).statusCode).toBe(400);

        const signup = await request(app).post('/signup').send({ username: 'new', email: 'x@example.com', password: 'x' });
        expect((await confirm(signup.body.confirmationId, sentMail[1].code)).statusCode).toBe(400);
        expect((await asAnn('get', '/api/account')).body.email).toBe(ann.email);
    });

    it('refuses an email that someone else took in the meantime', async () => {
        const { confirmationId } = (await ask()).body;
        await addUser({ username: 'fast', email: 'new@example.com', password: 'x' });
        expect((await confirm(confirmationId, sentMail[0].code)).statusCode).toBe(409);
        expect((await asAnn('get', '/api/account')).body.email).toBe(ann.email);
    });

    it('lets an old account without an email add one', async () => {
        await User.updateOne({ username: 'ann' }, { $unset: { email: 1 } });
        expect((await asAnn('get', '/api/account')).body.email).toBeNull();
        const { confirmationId } = (await ask()).body;
        expect((await confirm(confirmationId, sentMail[0].code)).statusCode).toBe(200);
    });
});

describe('Deleting the account', () => {
    const example = { title: 'All users', text: 'SELECT 1', tags: [] };

    it("removes the user and everything of theirs, and nothing of anyone else's", async () => {
        const asBob = as(await logIn(bob));
        await asBob('post', '/api/queries', example);
        const shared = (await asAnn('post', '/api/queries', example)).body;
        const { shareId } = (await asAnn('post', `/api/queries/${shared._id}/share`)).body;
        const trashed = (await asAnn('post', '/api/queries', example)).body;
        await asAnn('delete', `/api/queries/${trashed._id}`);

        expect((await asAnn('post', '/api/account/delete', { currentPassword })).statusCode).toBe(200);

        expect((await asAnn('get', '/api/queries')).statusCode).toBe(401);
        expect((await login('ann', ann.password)).statusCode).toBe(401);
        expect((await request(app).get(`/api/public/queries/${shareId}`)).statusCode).toBe(404);
        expect(await Query.find({})).toHaveLength(1);
        expect((await asBob('get', '/api/queries')).body).toHaveLength(1);
    });

    it('keeps the login when something fails, so that it can be tried again', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(Query, 'deleteMany').mockImplementationOnce(() => { throw new Error('database is down'); });
        expect((await asAnn('post', '/api/account/delete', { currentPassword })).statusCode).toBe(500);
        expect((await asAnn('post', '/api/account/delete', { currentPassword })).statusCode).toBe(200);
    });
});
