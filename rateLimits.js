const crypto = require('crypto');
const { rateLimit, ipKeyGenerator, MemoryStore } = require('express-rate-limit');

// Counts live in memory, so they start again from zero whenever the server restarts.

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// On Render every request passes through Cloudflare, which sets CF-Connecting-IP itself and refuses
// requests that try to fake it. X-Forwarded-For can be faked, and elsewhere so can CF-Connecting-IP.
const visitorIp = (req) => {
    const ip = (process.env.RENDER && req.get('cf-connecting-ip')) || req.ip || 'unknown';
    return ipKeyGenerator(ip); // treats one IPv6 network as a single visitor
};

// Hashed, so long input cannot fill the memory and no usernames or emails are kept in it
const accountKey = (identifier) =>
    crypto.createHash('sha256').update(String(identifier ?? '').toLowerCase().trim()).digest('hex');
const visitorAccountKey = (req, identifier) => `${visitorIp(req)}|${accountKey(identifier)}`;

const stores = [];
const createLimit = ({ name, windowMs, limit, key = visitorIp, message, ...options }) => {
    const store = new MemoryStore();
    stores.push(store);
    return rateLimit({
        store,
        windowMs,
        limit,
        identifier: name,
        keyGenerator: key,
        standardHeaders: 'draft-8',
        legacyHeaders: false,
        handler: (req, res) => {
            const minutes = Math.max(1, Math.ceil((req.rateLimit.resetTime - Date.now()) / MINUTE));
            const wait = `${minutes} minute${minutes === 1 ? '' : 's'}`;
            res.status(429).json({ message: message(wait) });
        },
        ...options,
    });
};

// --- Login: only wrong passwords count ---
const failedLogins = {
    message: (wait) => `Too many failed logins. Try again in ${wait}, or use "Forgot Password?".`,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (req, res) => res.statusCode !== 401,
};

// One visitor trying many accounts. Generous, because an office can share one address.
const loginByVisitor = createLimit({ ...failedLogins, name: 'login-visitor', windowMs: 15 * MINUTE, limit: 30 });

// One visitor guessing one account
const loginByVisitorAndAccount = createLimit({
    ...failedLogins,
    name: 'login-visitor-account',
    windowMs: 15 * MINUTE,
    limit: 10,
    key: (req) => visitorAccountKey(req, req.body?.identifier),
});

// Many visitors guessing one account. High, because reaching it also keeps the owner out.
const loginByAccount = createLimit({
    ...failedLogins,
    name: 'login-account',
    windowMs: HOUR,
    limit: 100,
    key: (req) => accountKey(req.body?.identifier),
});

// Someone who has just reset their password must be able to log in with it straight away
const forgetFailedLogins = (req, user) => {
    for (const identifier of [user.username, user.email]) {
        if (!identifier) continue;
        loginByVisitorAndAccount.resetKey(visitorAccountKey(req, identifier));
        loginByAccount.resetKey(accountKey(identifier));
    }
};

// Someone at an unlocked computer, or with a stolen login, guessing the password on the account page
const currentPasswordLimit = createLimit({
    name: 'current-password',
    windowMs: 15 * MINUTE,
    limit: 10,
    key: (req) => String(req.user.id),
    message: (wait) => `Too many wrong passwords. Try again in ${wait}.`,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (req, res) => res.statusCode !== 403,
});

// --- Signup and password reset: every request counts ---
const tooManyAttempts = (wait) => `Too many attempts. Try again in ${wait}.`;

// --- Emails to addresses that are not confirmed yet: only requests that sent one count ---
const newAddressLimits = [
    // Nobody can fill someone else's inbox with codes
    createLimit({
        name: 'new-address',
        windowMs: HOUR,
        limit: 5,
        key: (req) => accountKey(req.body?.email),
        message: (wait) => `Too many codes were sent to that email. Try again in ${wait}.`,
        skipFailedRequests: true,
    }),
    // A free Gmail account can send about 100 emails a day. This keeps some of them for password resets.
    createLimit({
        name: 'new-address-total',
        windowMs: 24 * HOUR,
        limit: 60,
        key: () => 'everyone',
        message: () => 'We cannot send more confirmation emails today. Please try again tomorrow.',
        skipFailedRequests: true,
    }),
];

module.exports = {
    loginLimits: [loginByVisitor, loginByVisitorAndAccount, loginByAccount],
    currentPasswordLimit,
    newAddressLimits,
    confirmCodeLimit: createLimit({ name: 'confirm-code', windowMs: 15 * MINUTE, limit: 20, message: tooManyAttempts }),
    signupLimit: createLimit({ name: 'signup', windowMs: HOUR, limit: 20, message: tooManyAttempts }),
    forgotPasswordLimit: createLimit({ name: 'forgot-password', windowMs: HOUR, limit: 10, message: tooManyAttempts }),
    resetPasswordLimit: createLimit({ name: 'reset-password', windowMs: 15 * MINUTE, limit: 20, message: tooManyAttempts }),
    forgetFailedLogins,
    clearRateLimits: () => stores.forEach((store) => store.resetAll()), // for the tests
};
