const { clearDatabase } = require('../test-support/memory-database'); // must come before ../server
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const request = require('supertest');

jest.spyOn(console, 'log').mockImplementation(() => {}); // hide the server's startup messages
const { app, mongoose, server } = require('../server');
const { clearRateLimits } = require('../rateLimits');

const User = mongoose.model('User');
const PasswordReset = mongoose.model('PasswordReset');

const ann = { username: 'ann', email: 'ann@example.com', password: 'first-password' };
const signup = (body = ann) => request(app).post('/signup').send(body);
const login = (identifier, password) => request(app).post('/login').send({ identifier, password });

beforeEach(() => {
    clearDatabase();
    clearRateLimits();
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

it('never connects to a real database', () => {
    expect(mongoose.connection.readyState).toBe(0);
    expect(process.env.MONGO_URI).toBe('mongodb://127.0.0.1:1/never-used');
});

describe('Public files', () => {
    const projectRoot = path.join(__dirname, '..');

    it.each(['/', '/index.html', '/auth.html', '/share.html', '/app.js', '/auth.js', '/share.js', '/styles.css'])(
        'serves %s',
        async (url) => {
            expect((await request(app).get(url)).statusCode).toBe(200);
        }
    );

    // Files from other sites can be blocked on some networks, which breaks the whole design
    it.each(['index.html', 'auth.html', 'share.html'])('%s loads its styles and scripts from this site', async (page) => {
        const html = fs.readFileSync(path.join(projectRoot, 'public', page), 'utf8');
        const files = [...html.matchAll(/<(?:script[^>]*\ssrc|link[^>]*rel="stylesheet"[^>]*\shref|link[^>]*\shref)="([^"]+)"[^>]*>/g)]
            .filter(([tag]) => !tag.includes('rel="icon"'))
            .map(([, url]) => url);
        expect(files.length).toBeGreaterThan(2);

        for (const file of files) {
            expect(file).not.toMatch(/^(https?:)?\/\//);
            expect((await request(app).get(`/${file}`)).statusCode).toBe(200);
        }
    });

    // Checks every file really present, so private notes and backups on this computer are covered too
    it('serves no other file from the project folder', async () => {
        const rootFiles = fs.readdirSync(projectRoot, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
        const privateFiles = [...rootFiles, '__tests__/server.test.js', 'test-support/memory-database.js', 'node_modules/express/package.json'];
        expect(rootFiles).toContain('server.js');

        const exposed = [];
        for (const file of privateFiles) {
            for (const prefix of ['/', '/..%2f', '/%2e%2e/']) {
                const url = prefix + file.split('/').map(encodeURIComponent).join('/');
                if ((await request(app).get(url)).statusCode === 200) exposed.push(url);
            }
        }
        expect(exposed).toEqual([]);
    });
});

describe('POST /signup', () => {
    it('creates a user and stores only a hash of the password', async () => {
        const res = await signup();

        expect(res.statusCode).toBe(201);
        expect(res.body.message).toBe('User created successfully.');
        const user = await User.findOne({ username: 'ann' });
        expect(user.email).toBe('ann@example.com');
        expect(user.passwordHash).toMatch(/^\$2/);
    });

    it('rejects a username that is already taken', async () => {
        await signup();
        const res = await signup({ ...ann, username: 'ANN', email: 'other@example.com' });
        expect(res.statusCode).toBe(409);
        expect(res.body.message).toBe('Username already exists.');
    });

    it('rejects an email that is already used', async () => {
        await signup();
        const res = await signup({ ...ann, username: 'other', email: 'ANN@example.com' });
        expect(res.statusCode).toBe(409);
        expect(res.body.message).toBe('Email already exists.');
    });

    it.each(['username', 'email', 'password'])('requires %s', async (field) => {
        const res = await signup({ ...ann, [field]: undefined });
        expect(res.statusCode).toBe(400);
    });
});

describe('POST /login', () => {
    beforeEach(() => signup());

    it.each(['ann', 'ann@example.com', ' ANN '])('logs in with "%s"', async (identifier) => {
        const res = await login(identifier, ann.password);
        expect(res.statusCode).toBe(200);
        expect(res.body.user.username).toBe('ann');

        const queries = await request(app).get('/api/queries').set('Authorization', `Bearer ${res.body.token}`);
        expect(queries.statusCode).toBe(200);
    });

    it('gives the same answer for a wrong password and an unknown user', async () => {
        const wrongPassword = await login('ann', 'wrong');
        const unknownUser = await login('nobody', ann.password);
        expect(wrongPassword.statusCode).toBe(401);
        expect(unknownUser.statusCode).toBe(401);
        expect(unknownUser.body).toEqual(wrongPassword.body);
    });
});

describe('Staying logged in', () => {
    const HOUR = 60 * 60;
    const getQueries = (token) => request(app).get('/api/queries').set('Authorization', `Bearer ${token}`);

    beforeEach(() => signup());
    afterEach(() => jest.restoreAllMocks());

    it.each([
        ['30 days with "Remember me"', true, 30 * 24 * HOUR],
        ['1 hour without it', false, HOUR],
        ['1 hour when the choice is missing', undefined, HOUR],
        ['1 hour when the choice is not true or false', 'yes', HOUR],
    ])('lasts %s', async (_, rememberMe, seconds) => {
        const res = await request(app).post('/login').send({ identifier: 'ann', password: ann.password, rememberMe });
        const { iat, exp } = jwt.decode(res.body.token);
        expect(exp - iat).toBe(seconds);
    });

    it('keeps logins made before tokens had a version', async () => {
        const user = await User.findOne({ username: 'ann' });
        const oldToken = jwt.sign({ user: { id: user.id, username: 'ann' } }, process.env.JWT_SECRET);
        expect((await getQueries(oldToken)).statusCode).toBe(200);
    });

    it('ends when the account is deleted', async () => {
        const { token } = (await login('ann', ann.password)).body;
        await User.deleteOne({ username: 'ann' });
        expect((await getQueries(token)).statusCode).toBe(401);
    });

    it('is not ended by a database problem', async () => {
        const { token } = (await login('ann', ann.password)).body;
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(User, 'findById').mockImplementation(() => { throw new Error('database is down'); });
        expect((await getQueries(token)).statusCode).toBe(500);
    });
});

describe('Limits on repeated attempts', () => {
    // Sends requests one by one and returns the status codes
    const repeat = async (times, send) => {
        const codes = [];
        for (let i = 0; i < times; i++) codes.push((await send(i)).statusCode);
        return codes;
    };
    const times = (count, code) => Array(count).fill(code);
    const loginFrom = (ip, identifier, password) =>
        request(app).post('/login').set('CF-Connecting-IP', ip).send({ identifier, password });

    afterEach(() => { delete process.env.RENDER; });

    it('blocks one account after 10 wrong passwords, even for the right password', async () => {
        await signup();
        expect(await repeat(10, () => login('ann', 'wrong'))).toEqual(times(10, 401));

        const blocked = await login(' ANN ', ann.password);
        expect(blocked.statusCode).toBe(429);
        expect(blocked.body.message).toMatch(/^Too many failed logins\. Try again in 15 minutes/);
        expect(blocked.body.token).toBeUndefined();
    });

    it('cannot be passed by sending many guesses at once', async () => {
        await signup();
        const codes = (await Promise.all(times(25, () => login('ann', 'wrong')).map((send) => send()))).map((r) => r.statusCode);
        expect(codes.filter((code) => code === 401).length).toBeLessThanOrEqual(10);
    });

    it('does not count successful logins', async () => {
        await signup();
        expect(await repeat(12, () => login('ann', ann.password))).toEqual(times(12, 200));
    });

    it('leaves other accounts alone until one visitor has failed 30 times', async () => {
        await signup();
        await repeat(10, () => login('ann', 'wrong'));
        expect((await login('someone-else', 'wrong')).statusCode).toBe(401);

        await repeat(19, (i) => login(`user${i}`, 'wrong'));
        expect((await login('yet-another', 'wrong')).statusCode).toBe(429);
    });

    it('counts visitors on Render separately', async () => {
        process.env.RENDER = 'true';
        await signup();
        await repeat(10, () => loginFrom('203.0.113.1', 'ann', 'wrong'));
        expect((await loginFrom('203.0.113.1', 'ann', ann.password)).statusCode).toBe(429);
        expect((await loginFrom('203.0.113.2', 'ann', ann.password)).statusCode).toBe(200);
    });

    // Uses an account that does not exist, because checking 100 real passwords is slow
    it('stops many visitors guessing one account after 100 wrong passwords', async () => {
        process.env.RENDER = 'true';
        const codes = await repeat(100, (i) => loginFrom(`198.51.100.${i}`, 'ghost', 'wrong'));
        expect(codes).toEqual(times(100, 401));
        expect((await loginFrom('203.0.113.3', 'ghost', 'wrong')).statusCode).toBe(429);
        expect((await loginFrom('203.0.113.3', 'someone-else', 'wrong')).statusCode).toBe(401);
    });

    it('ignores visitor addresses that anyone could fake', async () => {
        await signup();
        await repeat(10, (i) => loginFrom(`203.0.113.${i}`, 'ann', 'wrong').set('X-Forwarded-For', `203.0.113.${i}`));
        expect((await loginFrom('203.0.113.99', 'ann', ann.password)).statusCode).toBe(429);
    });

    it.each([
        ['signup', 20, 400, () => request(app).post('/signup').send({})],
        ['reset codes', 10, 200, () => request(app).post('/api/forgot-password').send({ email: 'nobody@example.com' })],
        ['resetting a password', 20, 400, () => request(app).post('/api/reset-password').send({})],
    ])('limits %s to %i requests', async (_, limit, normal, send) => {
        expect(await repeat(limit, send)).toEqual(times(limit, normal));
        const blocked = await send();
        expect(blocked.statusCode).toBe(429);
        expect(blocked.body.message).toMatch(/^Too many attempts\. Try again in \d+ minutes\.$/);
    });
});

describe('Password reset', () => {
    let sentMail;

    const requestCode = (email = ann.email) => request(app).post('/api/forgot-password').send({ email });
    const reset = (code, newPassword = 'second-password') =>
        request(app).post('/api/reset-password').send({ email: ann.email, code, newPassword });
    const wrongCodeFor = (code) => (code === '000000' ? '000001' : '000000');

    // The server replies before it sends the email, so wait for the email to go out
    const waitForMail = async (count = 1) => {
        for (let i = 0; i < 200 && sentMail.length < count; i++) await new Promise((r) => setTimeout(r, 10));
        expect(sentMail).toHaveLength(count);
        return sentMail[count - 1].code;
    };

    beforeEach(async () => {
        sentMail = [];
        jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
            sentMail.push(JSON.parse(options.body));
            return new Response('{"ok":true}');
        });
        await signup();
    });

    afterEach(() => jest.restoreAllMocks());

    it('changes the password with the emailed code, once', async () => {
        expect((await requestCode()).statusCode).toBe(200);
        const code = await waitForMail();
        expect(sentMail[0]).toEqual({ secret: 'test-only-mail-secret', to: ann.email, code: expect.stringMatching(/^\d{6}$/) });

        expect((await reset(code)).statusCode).toBe(200);
        expect((await login('ann', 'second-password')).statusCode).toBe(200);
        expect((await login('ann', ann.password)).statusCode).toBe(401);
        expect((await reset(code, 'third-password')).statusCode).toBe(400);
    });

    it('logs out every device', async () => {
        const getQueries = (token) => request(app).get('/api/queries').set('Authorization', `Bearer ${token}`);
        const before = (await login('ann', ann.password)).body.token;
        expect((await getQueries(before)).statusCode).toBe(200);

        await requestCode();
        await reset(await waitForMail());

        expect((await getQueries(before)).statusCode).toBe(401);
        const after = (await login('ann', 'second-password')).body.token;
        expect((await getQueries(after)).statusCode).toBe(200);
    });

    it('lets someone in straight after a reset, even if they were blocked for wrong passwords', async () => {
        for (let i = 0; i < 10; i++) await login('ann', 'wrong');
        expect((await login('ann', ann.password)).statusCode).toBe(429);

        await requestCode();
        await reset(await waitForMail());
        expect((await login('ann', 'second-password')).statusCode).toBe(200);
    });

    it('refuses to change the password without a code', async () => {
        const res = await reset(undefined);
        expect(res.statusCode).toBe(400);
        expect((await login('ann', ann.password)).statusCode).toBe(200);
    });

    it('does not reveal whether an email has an account', async () => {
        const unknown = await requestCode('nobody@example.com');
        const known = await requestCode();
        expect(unknown.statusCode).toBe(200);
        expect(unknown.body).toEqual(known.body);

        await waitForMail();
        expect(sentMail[0].to).toBe(ann.email);
    });

    it('cancels the code after 5 wrong guesses, even when sent together', async () => {
        await requestCode();
        const code = await waitForMail();
        const guesses = await Promise.all(Array.from({ length: 10 }, () => reset(wrongCodeFor(code))));
        expect(guesses.every((res) => res.statusCode === 400)).toBe(true);
        expect((await reset(code)).statusCode).toBe(400);
    });

    it('refuses an expired code', async () => {
        await requestCode();
        const code = await waitForMail();
        await PasswordReset.updateOne({}, { expiresAt: new Date(Date.now() - 1) });
        expect((await reset(code)).statusCode).toBe(400);
    });

    it('lets only one of two simultaneous resets through', async () => {
        await requestCode();
        const code = await waitForMail();
        const results = await Promise.all([reset(code, 'a-password'), reset(code, 'b-password')]);
        expect(results.map((res) => res.statusCode).sort()).toEqual([200, 400]);
    });

    it('sends at most one email per minute and five per day', async () => {
        await Promise.all([requestCode(), requestCode(), requestCode()]);
        await waitForMail();

        const pretendAMinutePassed = () => PasswordReset.updateOne({}, { sentAt: new Date(Date.now() - 61 * 1000) });
        for (let count = 2; count <= 5; count++) {
            await pretendAMinutePassed();
            await requestCode();
            await waitForMail(count);
        }

        await pretendAMinutePassed();
        await requestCode();
        await new Promise((r) => setTimeout(r, 200));
        expect(sentMail).toHaveLength(5);
    });

    it('is unavailable when email is not set up', async () => {
        const url = process.env.MAIL_SCRIPT_URL;
        const log = jest.spyOn(console, 'error').mockImplementation(() => {});
        delete process.env.MAIL_SCRIPT_URL;
        try {
            expect((await requestCode()).statusCode).toBe(503);
            expect(log).toHaveBeenCalled();
        } finally {
            process.env.MAIL_SCRIPT_URL = url;
        }
    });
});
