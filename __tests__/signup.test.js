const { clearDatabase } = require('../test-support/memory-database'); // must come before ../server
const request = require('supertest');

jest.spyOn(console, 'log').mockImplementation(() => {}); // hide the server's startup messages
const { app, mongoose, server } = require('../server');
const { clearRateLimits } = require('../rateLimits');
const { addUser, catchMail } = require('../test-support/users');

const User = mongoose.model('User');
const PendingEmail = mongoose.model('PendingEmail');

const ann = { username: 'ann', email: 'ann@example.com', password: 'first-password' };
const signup = (body = ann) => request(app).post('/signup').send(body);
const confirm = (confirmationId, code) => request(app).post('/api/signup/confirm').send({ confirmationId, code });
const login = (identifier, password) => request(app).post('/login').send({ identifier, password });
const wrongCodeFor = (code) => (code === '000000' ? '000001' : '000000');

let sentMail;

// Does the first step, and returns what is needed for the second
const start = async (body) => {
    const res = await signup(body);
    expect(res.statusCode).toBe(202);
    return [res.body.confirmationId, sentMail.at(-1).code];
};

beforeEach(() => {
    clearDatabase();
    clearRateLimits();
    sentMail = catchMail();
});

afterEach(() => jest.restoreAllMocks());
afterAll(() => new Promise((resolve) => server.close(resolve)));

describe('Asking for an account', () => {
    it('emails a code, and creates no account yet', async () => {
        const res = await signup({ ...ann, email: ' Ann@Example.com ' });
        expect(res.statusCode).toBe(202);
        expect(res.body.confirmationId).toMatch(/^[0-9a-f]{32}$/);
        expect(sentMail).toEqual([
            { secret: 'test-only-mail-secret', purpose: 'signup', to: ann.email, code: expect.stringMatching(/^\d{6}$/) },
        ]);
        expect(JSON.stringify(res.body)).not.toContain(sentMail[0].code);
        expect(await User.findOne({ username: 'ann' })).toBeNull();
        expect((await login('ann', ann.password)).statusCode).toBe(401);
    });

    it.each([
        ['username', { username: 'ANN', email: 'other@example.com' }, 'Username already exists.'],
        ['email', { username: 'other', email: 'ANN@example.com' }, 'Email already exists.'],
    ])('rejects a used %s', async (_, difference, message) => {
        await addUser(ann);
        const res = await signup({ ...ann, ...difference });
        expect(res.statusCode).toBe(409);
        expect(res.body.message).toBe(message);
        expect(sentMail).toEqual([]);
    });

    it('rejects a username that looks like an email', async () => {
        const res = await signup({ ...ann, username: 'someone@example.com' });
        expect(res.statusCode).toBe(400);
        expect(res.body.message).toBe('Usernames cannot contain @. Please choose another one.');
        expect(sentMail).toEqual([]);
    });

    it.each(['not-an-email', 'a@b@c', 'a@example.com,b@example.com', 'a b@example.com', '@example.com'])('rejects the email "%s"', async (email) => {
        expect((await signup({ ...ann, email })).statusCode).toBe(400);
        expect(sentMail).toEqual([]);
    });

    it.each(['username', 'email', 'password'])('requires %s', async (field) => {
        expect((await signup({ ...ann, [field]: undefined })).statusCode).toBe(400);
    });

    it('says when the email could not be sent', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        global.fetch.mockImplementation(async () => new Response('{"ok":false,"error":"no"}'));
        expect((await signup()).statusCode).toBe(502);
    });

    it('sends at most 5 codes to one email, however many visitors ask', async () => {
        process.env.RENDER = 'true';
        try {
            const from = (i) => signup().set('CF-Connecting-IP', `203.0.113.${i}`);
            for (let i = 0; i < 5; i++) expect((await from(i)).statusCode).toBe(202);
            expect((await from(6)).statusCode).toBe(429);
            expect(sentMail).toHaveLength(5);
        } finally {
            delete process.env.RENDER;
        }
    });
});

describe('When email is not set up', () => {
    const url = process.env.MAIL_SCRIPT_URL;
    beforeEach(() => { delete process.env.MAIL_SCRIPT_URL; });
    afterEach(() => {
        process.env.MAIL_SCRIPT_URL = url;
        delete process.env.RENDER;
    });

    it('prints the code in the server window on your own computer', async () => {
        const print = jest.spyOn(console, 'log').mockImplementation(() => {});
        const { confirmationId } = (await signup()).body;
        const code = print.mock.calls.flat().join().match(/\b\d{6}\b/)[0];
        expect((await confirm(confirmationId, code)).statusCode).toBe(201);
    });

    it('refuses signups on a hosted server, and prints no code', async () => {
        process.env.RENDER = 'true';
        const print = jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
        expect((await signup()).statusCode).toBe(503);
        expect(print).not.toHaveBeenCalled();
    });
});

describe('Entering the code', () => {
    it('creates the account, stores only a hash of the password, and works once', async () => {
        const [id, code] = await start();
        const res = await confirm(id, ` ${code} `);
        expect(res.statusCode).toBe(201);
        expect(res.body.user.username).toBe('ann');

        const user = await User.findOne({ username: 'ann' });
        expect(user.email).toBe(ann.email);
        expect(user.passwordHash).toMatch(/^\$2/);
        expect((await login(ann.email, ann.password)).statusCode).toBe(200);
        expect((await confirm(id, code)).statusCode).toBe(400);
    });

    it('cancels the code after 5 wrong guesses, even when sent together', async () => {
        const [id, code] = await start();
        const guesses = await Promise.all(Array.from({ length: 10 }, () => confirm(id, wrongCodeFor(code))));
        expect(guesses.every((res) => res.statusCode === 400)).toBe(true);
        expect((await confirm(id, code)).statusCode).toBe(400);
        expect(await User.findOne({ username: 'ann' })).toBeNull();
    });

    it('refuses an expired code, and lets MongoDB remove it', async () => {
        const [id, code] = await start();
        await PendingEmail.updateOne({}, { expiresAt: new Date(Date.now() - 1) });
        expect((await confirm(id, code)).statusCode).toBe(400);
        expect(PendingEmail.schema.indexes()).toEqual([[{ expiresAt: 1 }, expect.objectContaining({ expireAfterSeconds: 0 })]]);
    });

    // Otherwise they could wait for the owner of the email to type in a code, and then know the password
    it("does not mix up two people signing up with the same email", async () => {
        const [ownerId, ownerCode] = await start();
        const [otherId, otherCode] = await start({ ...ann, username: 'other', password: 'other-password' });
        if (ownerCode !== otherCode) expect((await confirm(ownerId, otherCode)).statusCode).toBe(400);
        expect((await confirm(ownerId, ownerCode)).statusCode).toBe(201);
        expect((await confirm(otherId, otherCode)).statusCode).toBe(409);
        expect((await login(ann.email, ann.password)).statusCode).toBe(200);
    });

    it('creates one account when the same code is sent twice at once', async () => {
        const [id, code] = await start();
        const results = await Promise.all([confirm(id, code), confirm(id, code)]);
        expect(results.map((res) => res.statusCode).sort()).toEqual([201, 400]);
    });

    it.each([
        ['email', { username: 'other' }, 'Email already exists.'],
        ['username', { email: 'other@example.com' }, 'Username already exists.'],
    ])('lets only one of two simultaneous signups have the same %s', async (_, difference, message) => {
        const first = await start();
        const second = await start({ ...ann, ...difference });
        const results = await Promise.all([confirm(...first), confirm(...second)]);
        expect(results.map((res) => res.statusCode).sort()).toEqual([201, 409]);
        expect(results.find((res) => res.statusCode === 409).body.message).toBe(message);
    });
});
