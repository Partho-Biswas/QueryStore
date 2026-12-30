require('dotenv').config(); // Load environment variables from .env file
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const path = require('path');
const auth = require('./authMiddleware');
const {
    loginLimits, signupLimit, newAddressLimits, confirmCodeLimit, forgotPasswordLimit, resetPasswordLimit,
    currentPasswordLimit, forgetFailedLogins,
} = require('./rateLimits');

const app = express();
const PORT = process.env.PORT || 3000; // Use port from environment or default to 3000

// Middleware
app.use(cors());
app.use(express.json());
app.use((req, res, next) => {
    req.body ??= {}; // missing when a request has no JSON, and the routes below read from it
    next();
});

// Pages without .html in their address
const page = (file) => (req, res) => res.sendFile(file, { root: path.join(__dirname, 'public') });
app.get('/login', page('auth.html'));
app.get('/account', page('account.html'));
app.get('/share/:shareId', page('share.html'));

// The addresses these pages had before, for old bookmarks and links that were already shared
app.get('/index.html', (req, res) => res.redirect('/'));
app.get('/auth.html', (req, res) => res.redirect('/login'));
app.get('/account.html', (req, res) => res.redirect('/account'));
app.get('/share.html', (req, res) => res.redirect(req.query.id ? `/share/${encodeURIComponent(req.query.id)}` : '/'));

app.use(express.static(path.join(__dirname, 'public'))); // Only the website files; never the project root

// --- MongoDB Connection ---
mongoose.connect(process.env.MONGO_URI).then(() => {
    console.log('Successfully connected to MongoDB Atlas!');
}).catch(err => {
    console.error('Error connecting to MongoDB Atlas:', err);
    process.exit(1); // Exit if we can't connect to the database
});

// --- Mongoose Schema & Model ---
const userSchema = new mongoose.Schema({
    username: { type: String, required: true, unique: true, trim: true, lowercase: true },
    email: { type: String, required: true, trim: true, lowercase: true },
    passwordHash: { type: String, required: true },
    tokenVersion: { type: Number, default: 0 }, // raised to end every existing login of this user
});

// Skips accounts without an email. Two old accounts have none, and a plain unique index would treat
// them as duplicates and never be created.
userSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string' } } });

const User = mongoose.model('User', userSchema);

// Mongoose Schema & Model for Folders. Which queries are inside is stored on the queries themselves.
const MAX_FOLDER_NAME = 50;
const folderSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true, maxlength: MAX_FOLDER_NAME },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }
});
folderSchema.index({ user: 1, name: 1 }, { unique: true });

const Folder = mongoose.model('Folder', folderSchema);

// An earlier version of a query, kept inside the query itself so that both are always deleted together
const versionSchema = new mongoose.Schema({
    title: { type: String, required: true },
    text: { type: String, required: true },
    tags: [String],
    savedAt: { type: Date, required: true } // when this version was written, not when it was replaced
});
const MAX_VERSIONS = 20; // the oldest are dropped after that

// Mongoose Schema & Model for Queries
const querySchema = new mongoose.Schema({
    title: { type: String, required: true },
    text: { type: String, required: true },
    tags: [{ type: String, trim: true }],
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    folder: { type: mongoose.Schema.Types.ObjectId, ref: 'Folder' }, // missing when it is in no folder
    isPublic: { type: Boolean, default: false },
    isPinned: { type: Boolean, default: false },
    shareId: { type: String, unique: true, sparse: true }, // sparse index allows multiple nulls
    shareExpiresAt: { type: Date }, // missing when the link works forever
    createdAt: { type: Date, default: Date.now },
    editedAt: { type: Date }, // last change to the title, text, or tags
    deletedAt: { type: Date }, // set while the query is in the trash
    versions: { type: [versionSchema], select: false } // newest first; only loaded where it is needed
}, {
    // Two edits at the same moment: the second one fails instead of losing the first one's text (see changeQuery)
    optimisticConcurrency: ['title', 'text', 'tags', 'versions'],
    toJSON: {
        transform: (doc, json) => {
            delete json.versions; // these have their own endpoint
            return json;
        }
    }
});

// MongoDB itself removes queries that have been in the trash this long. Queries without deletedAt are never removed.
const TRASH_SECONDS = 30 * 24 * 60 * 60;
querySchema.index({ deletedAt: 1 }, { expireAfterSeconds: TRASH_SECONDS });

const Query = mongoose.model('Query', querySchema);

// Mongoose Schema & Model for password reset codes.
// One document per user (_id is the user's _id), so request limits survive restarts.
const passwordResetSchema = new mongoose.Schema({
    _id: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    codeHash: { type: String }, // removed once the code has been used
    expiresAt: { type: Date, required: true },
    attempts: { type: Number, default: 0 },
    sentAt: { type: Date, required: true },
    windowStart: { type: Date, required: true },
    sentInWindow: { type: Number, default: 1 }
});

const PasswordReset = mongoose.model('PasswordReset', passwordResetSchema);

// Mongoose Schema & Model for emails waiting to be confirmed, for a new account or a changed email.
// An account is only created once its email is confirmed, so nobody can hold on to someone else's email.
const pendingEmailSchema = new mongoose.Schema({
    // Random, and only told to the browser that asked for the code. Without it, someone could sign up with your
    // email just after you, and the code you type in would confirm their account and their password.
    _id: { type: String },
    purpose: { type: String, enum: ['signup', 'email-change'], required: true },
    email: { type: String, required: true },
    username: { type: String }, // only for signup
    passwordHash: { type: String }, // only for signup
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, // only for a changed email
    codeHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true }
});
pendingEmailSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 }); // MongoDB removes them once expired

const PendingEmail = mongoose.model('PendingEmail', pendingEmailSchema);

// Without this, a unique index that MongoDB refuses to create goes unnoticed
for (const model of [User, Folder, Query, PasswordReset, PendingEmail]) {
    model.on('index', (error) => {
        if (error) console.error(`Could not create the indexes for ${model.modelName}:`, error.message);
    });
}

// --- Checking input ---
// JSON can hold numbers, lists, and objects where text is expected
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isPassword = (value) => typeof value === 'string' && value !== '';
const isEmail = (value) => /^[^\s@,;<>]+@[^\s@,;<>]+$/.test(value); // the same check as in google-apps-script/Code.gs

// Used after auth on routes with a query :id
const checkQueryId = (req, res, next) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        return res.status(404).json({ message: 'Query not found or user not authorized.' });
    }
    next();
};

// Used after auth on routes that save a query
const checkQueryInput = (req, res, next) => {
    const { title, text, tags } = req.body;
    if (!isText(title) || !isText(text)) {
        return res.status(400).json({ message: 'Title and text are required.' });
    }
    if (tags != null && !(Array.isArray(tags) && tags.every(tag => typeof tag === 'string'))) {
        return res.status(400).json({ message: 'Tags must be a list of words.' });
    }
    next();
};

const cleanTags = (tags) => (tags || []).map(tag => tag.trim().toLowerCase()).filter(tag => tag);


// --- Emailed one-time codes ---
const CODE_TTL_MS = 10 * 60 * 1000;  // a code is valid for 10 minutes
const CODE_MAX_ATTEMPTS = 5;         // guesses allowed per code
const WRONG_CODE = 'That code is wrong or has expired. Request a new one if needed.';

const createCode = () => crypto.randomInt(0, 1000000).toString().padStart(6, '0');

// A 6-digit code is trivial to brute-force from a plain hash, so key the hash with the server secret.
const hashCode = (purpose, id, code) =>
    crypto.createHmac('sha256', process.env.JWT_SECRET).update(`${purpose}:${id}:${code}`).digest('hex');
const isSameHash = (a, b) => crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

const isEmailSetUp = () => Boolean(process.env.MAIL_SCRIPT_URL && process.env.MAIL_SCRIPT_SECRET);

// Emails go out through a Google Apps Script web app (see google-apps-script/Code.gs),
// because Render's free plan blocks SMTP ports. The script picks the wording that fits the purpose.
const sendCodeEmail = async (purpose, email, code) => {
    const response = await fetch(process.env.MAIL_SCRIPT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: process.env.MAIL_SCRIPT_SECRET, purpose, to: email, code }),
        signal: AbortSignal.timeout(30000) // the script can be slow to wake up
    });

    // Apps Script answers 200 even on failure (an HTML page if it is misconfigured), so check the body
    const body = await response.text();
    let result;
    try {
        result = JSON.parse(body);
    } catch {
        throw new Error(`Mail script returned HTTP ${response.status} without JSON. Check MAIL_SCRIPT_URL and that access is set to "Anyone".`);
    }
    if (!result.ok) {
        throw new Error(`Mail script refused to send: ${result.error}`);
    }
};

// Emails a code that confirms an address, and answers the request. The browser sends the confirmationId back with the code.
const askForConfirmation = async (res, purpose, email, details) => {
    const isHosted = process.env.RENDER || process.env.NODE_ENV === 'production';
    if (!isEmailSetUp() && isHosted) {
        console.error('Emails cannot be confirmed: MAIL_SCRIPT_URL or MAIL_SCRIPT_SECRET is not set.');
        return res.status(503).json({ message: 'We cannot send emails right now. Please try again later.' });
    }

    const confirmationId = crypto.randomBytes(16).toString('hex');
    const code = createCode();
    await PendingEmail.create({
        ...details,
        _id: confirmationId,
        purpose,
        email,
        codeHash: hashCode(purpose, confirmationId, code),
        expiresAt: new Date(Date.now() + CODE_TTL_MS)
    });

    if (isEmailSetUp()) {
        try {
            await sendCodeEmail(purpose, email, code);
        } catch (error) {
            console.error('Error sending confirmation code:', error);
            return res.status(502).json({ message: 'We could not send an email to that address. Check it and try again.' });
        }
    } else {
        console.log(`Email is not set up on this computer. The code for ${email} is ${code}`);
    }
    res.status(202).json({ confirmationId, message: `We sent a 6-digit code to ${email}. Check your spam folder too.` });
};

// Returns what was waiting for this code, or null if the code is wrong, used, or expired
const useConfirmation = async (purpose, { confirmationId, code }, owner = {}) => {
    if (!isText(confirmationId) || !isText(code)) return null;

    // Count the attempt before checking it, so parallel guesses cannot get past the limit
    const pending = await PendingEmail.findOneAndUpdate(
        { ...owner, _id: confirmationId, purpose, expiresAt: { $gt: new Date() }, attempts: { $lt: CODE_MAX_ATTEMPTS } },
        { $inc: { attempts: 1 } },
        { returnDocument: 'after' }
    );
    if (!pending || !isSameHash(pending.codeHash, hashCode(purpose, confirmationId, code.trim()))) return null;

    return PendingEmail.findOneAndDelete({ _id: confirmationId }); // if two requests race, only one gets it
};

const createToken = (user, expiresIn) => jwt.sign(
    { user: { id: user.id, username: user.username, tokenVersion: user.tokenVersion } },
    process.env.JWT_SECRET,
    { expiresIn }
);

// --- API Endpoints ---

// POST /signup - Check the details of a new user and email them a code. The account does not exist yet.
app.post('/signup', signupLimit, newAddressLimits, async (req, res) => {
    let { username, email, password } = req.body;

    if (!isText(username) || !isText(email) || !isPassword(password)) {
        return res.status(400).json({ message: 'Username, email, and password are required.' });
    }

    username = username.toLowerCase().trim();
    email = email.toLowerCase().trim();

    // Otherwise someone could take another person's email as their username and get in the way of their login
    if (username.includes('@')) {
        return res.status(400).json({ message: 'Usernames cannot contain @. Please choose another one.' });
    }
    if (!isEmail(email)) {
        return res.status(400).json({ message: 'That is not a valid email address.' });
    }

    try {
        const existingUser = await User.findOne({ $or: [{ username }, { email }] });
        if (existingUser) {
            if (existingUser.username === username) {
                return res.status(409).json({ message: 'Username already exists.' });
            }
            return res.status(409).json({ message: 'Email already exists.' });
        }

        const salt = await bcrypt.genSalt(10);
        const passwordHash = await bcrypt.hash(password, salt);

        await askForConfirmation(res, 'signup', email, { username, passwordHash });
    } catch (error) {
        console.error('Error during signup:', error);
        res.status(500).json({ message: 'An error occurred during signup.' });
    }
});

// POST /api/signup/confirm - Create the account, using the emailed code
app.post('/api/signup/confirm', confirmCodeLimit, async (req, res) => {
    try {
        const pending = await useConfirmation('signup', req.body);
        if (!pending) return res.status(400).json({ message: WRONG_CODE });

        const { username, email, passwordHash } = pending;
        await User.create({ username, email, passwordHash });
        res.status(201).json({ message: 'User created successfully.', user: { username } });
    } catch (error) {
        // Someone else can take the username or email before the code is entered; the database lets only one in
        if (error.code === 11000) {
            const field = error.keyPattern?.email ? 'Email' : 'Username';
            return res.status(409).json({ message: `${field} already exists.` });
        }
        console.error('Error confirming signup:', error);
        res.status(500).json({ message: 'An error occurred during signup.' });
    }
});

// POST /login - Authenticate a user and return a JWT
app.post('/login', loginLimits, async (req, res) => {
    let { identifier, password, rememberMe } = req.body; // 'identifier' can be username or email

    if (!isText(identifier) || !isPassword(password)) {
        return res.status(400).json({ message: 'Username/Email and password are required.' });
    }

    identifier = identifier.toLowerCase().trim();

    try {
        // Some old usernames look like emails, so the owner of an email always comes before a username like it
        const lookups = [{ username: identifier }, { email: identifier }];
        if (identifier.includes('@')) lookups.reverse();
        const user = await User.findOne(lookups[0]) || await User.findOne(lookups[1]);

        if (!user) {
            return res.status(401).json({ message: 'Invalid credentials.' });
        }

        const isMatch = await bcrypt.compare(password, user.passwordHash);
        if (!isMatch) {
            return res.status(401).json({ message: 'Invalid credentials.' });
        }

        const token = createToken(user, rememberMe === true ? '30d' : '1h');
        res.status(200).json({ token, user: { username: user.username } });
    } catch (error) {
        console.error('Error during login:', error);
        res.status(500).json({ message: 'An error occurred during login.' });
    }
});

// --- Password Reset (emailed one-time code) ---
const RESET_RESEND_WAIT_MS = 60 * 1000;             // at most one email per minute per account
const RESET_LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const RESET_MAX_EMAILS_PER_WINDOW = 5;              // and at most 5 emails per day per account

const issueResetCode = async (email) => {
    const user = await User.findOne({ email });
    if (!user) return;

    const now = Date.now();
    const previous = await PasswordReset.findById(user._id);
    const sameWindow = previous && now - previous.windowStart < RESET_LIMIT_WINDOW_MS;

    if (previous && now - previous.sentAt < RESET_RESEND_WAIT_MS) return;
    if (sameWindow && previous.sentInWindow >= RESET_MAX_EMAILS_PER_WINDOW) return;

    const code = createCode();
    const record = {
        codeHash: hashCode('password-reset', user._id, code),
        expiresAt: new Date(now + CODE_TTL_MS),
        attempts: 0,
        sentAt: new Date(now),
        windowStart: sameWindow ? previous.windowStart : new Date(now),
        sentInWindow: sameWindow ? previous.sentInWindow + 1 : 1
    };

    // Simultaneous requests: only one may claim the send. The loser matches nothing or hits a duplicate _id.
    if (previous) {
        const claimed = await PasswordReset.findOneAndUpdate({ _id: user._id, sentAt: previous.sentAt }, record);
        if (!claimed) return;
    } else {
        await PasswordReset.create({ _id: user._id, ...record });
    }

    await sendCodeEmail('password-reset', user.email, code);
};

// After a change of password or email, a code sent earlier must not work anymore
const cancelResetCode = (userId) => PasswordReset.updateOne({ _id: userId }, { $unset: { codeHash: 1 } });

// POST /api/forgot-password - Email a one-time reset code
app.post('/api/forgot-password', forgotPasswordLimit, (req, res) => {
    const { email } = req.body || {};

    if (typeof email !== 'string' || !email.trim()) {
        return res.status(400).json({ message: 'Email is required.' });
    }
    if (!isEmailSetUp()) {
        console.error('Password reset is unavailable: MAIL_SCRIPT_URL or MAIL_SCRIPT_SECRET is not set.');
        return res.status(503).json({ message: 'Password reset is temporarily unavailable.' });
    }

    // Reply before doing the work, so neither the answer nor its timing reveals whether the account exists
    res.status(200).json({ message: 'If that email has an account, a 6-digit code is on its way. Check your spam folder too.' });

    issueResetCode(email.toLowerCase().trim()).catch(error => {
        console.error('Error sending password reset code:', error);
    });
});

// Returns the user and their reset record if the emailed code is right, or null
const checkResetCode = async (email, code) => {
    const user = await User.findOne({ email: email.toLowerCase().trim() });
    if (!user) return null;

    // Count the attempt before checking it, so parallel guesses cannot get past the limit
    const reset = await PasswordReset.findOneAndUpdate(
        { _id: user._id, expiresAt: { $gt: new Date() }, attempts: { $lt: CODE_MAX_ATTEMPTS } },
        { $inc: { attempts: 1 } },
        { returnDocument: 'after' }
    );
    if (!reset || !reset.codeHash) return null;

    return isSameHash(reset.codeHash, hashCode('password-reset', user._id, code.trim())) ? { user, reset } : null;
};

// POST /api/reset-password/check - Check the emailed code, and tell the owner of the email their username.
// Only after the code: before it, anyone could look up the username that belongs to an email.
app.post('/api/reset-password/check', resetPasswordLimit, async (req, res) => {
    const { email, code } = req.body;
    if (!isText(email) || !isText(code)) {
        return res.status(400).json({ message: 'Email and code are required.' });
    }

    try {
        const found = await checkResetCode(email, code);
        if (!found) return res.status(400).json({ message: WRONG_CODE });

        // Only wrong guesses count, so the same code still works when the new password is sent
        await PasswordReset.updateOne({ _id: found.user._id, codeHash: found.reset.codeHash }, { $inc: { attempts: -1 } });
        res.status(200).json({ username: found.user.username });
    } catch (error) {
        console.error('Error checking reset code:', error);
        res.status(500).json({ message: 'Something went wrong. Please try again.' });
    }
});

// POST /api/reset-password - Set a new password using the emailed code
app.post('/api/reset-password', resetPasswordLimit, async (req, res) => {
    const { email, code, newPassword } = req.body || {};

    if (![email, code, newPassword].every(value => typeof value === 'string' && value.trim())) {
        return res.status(400).json({ message: 'Email, code, and new password are required.' });
    }

    const rejectCode = () => res.status(400).json({ message: WRONG_CODE });

    try {
        const found = await checkResetCode(email, code);
        if (!found) return rejectCode();
        const { user, reset } = found;

        const passwordHash = await bcrypt.hash(newPassword, 10);

        // Use up the code first; if two requests race, only one gets to change the password
        const claimed = await PasswordReset.findOneAndUpdate(
            { _id: user._id, codeHash: reset.codeHash },
            { $unset: { codeHash: 1 } }
        );
        if (!claimed) return rejectCode();

        // Raising tokenVersion logs out every device, including anyone who got into the account
        await User.updateOne({ _id: user._id }, { $set: { passwordHash }, $inc: { tokenVersion: 1 } });
        forgetFailedLogins(req, user);
        res.status(200).json({ message: 'Password reset successfully.' });
    } catch (error) {
        console.error('Error during password reset:', error);
        res.status(500).json({ message: 'An error occurred during password reset.' });
    }
});

// --- Account API Endpoints (Protected) ---

// Used on everything that could lock the owner out, so an unlocked computer or a stolen login is not enough.
// Answers 403 and not 401, because the pages treat 401 as "your login has ended".
const checkCurrentPassword = async (req, res, next) => {
    const { currentPassword } = req.body;
    if (!isPassword(currentPassword)) {
        return res.status(400).json({ message: 'Your current password is required.' });
    }
    try {
        const user = await User.findById(req.user.id);
        if (!user || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
            return res.status(403).json({ message: 'Your current password is wrong.' });
        }
        req.account = user;
    } catch (error) {
        console.error('Error checking the current password:', error);
        return res.status(500).json({ message: 'Something went wrong. Please try again.' });
    }
    next();
};
const ownerOnly = [auth, currentPasswordLimit, checkCurrentPassword];

// GET /api/account - Get the logged-in user's details
app.get('/api/account', auth, async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        res.status(200).json({ username: user.username, email: user.email || null }); // two old accounts have no email
    } catch (error) {
        console.error('Error fetching account:', error);
        res.status(500).json({ message: 'Error fetching your account.' });
    }
});

// POST /api/account/password - Change the password, and log out every other device
app.post('/api/account/password', ownerOnly, async (req, res) => {
    const { newPassword } = req.body;
    if (!isText(newPassword)) {
        return res.status(400).json({ message: 'A new password is required.' });
    }

    try {
        const passwordHash = await bcrypt.hash(newPassword, 10);
        const user = await User.findOneAndUpdate(
            { _id: req.account._id, passwordHash: req.account.passwordHash }, // not if it was just reset elsewhere
            { $set: { passwordHash }, $inc: { tokenVersion: 1 } },
            { returnDocument: 'after' }
        );
        if (!user) {
            return res.status(409).json({ message: 'Your password was just changed somewhere else. Please log in again.' });
        }
        await cancelResetCode(user._id);

        // A new login for this device, which ends when the old one would have
        const secondsLeft = Math.max(1, req.loginEndsAt - Math.floor(Date.now() / 1000)) || '1h';
        res.status(200).json({ message: 'Password changed. Your other devices were logged out.', token: createToken(user, secondsLeft) });
    } catch (error) {
        console.error('Error changing password:', error);
        res.status(500).json({ message: 'An error occurred while changing your password.' });
    }
});

// POST /api/account/email - Email a code to the new address. The old one stays until the code is entered.
app.post('/api/account/email', ownerOnly, newAddressLimits, async (req, res) => {
    if (!isText(req.body.email) || !isEmail(req.body.email.trim())) {
        return res.status(400).json({ message: 'That is not a valid email address.' });
    }
    const email = req.body.email.toLowerCase().trim();

    try {
        if (email === req.account.email) {
            return res.status(400).json({ message: 'That is already your email.' });
        }
        if (await User.findOne({ email })) {
            return res.status(409).json({ message: 'Email already exists.' });
        }
        await askForConfirmation(res, 'email-change', email, { user: req.account._id });
    } catch (error) {
        console.error('Error starting email change:', error);
        res.status(500).json({ message: 'An error occurred while changing your email.' });
    }
});

// POST /api/account/email/confirm - Change the email, using the emailed code
app.post('/api/account/email/confirm', auth, confirmCodeLimit, async (req, res) => {
    try {
        const pending = await useConfirmation('email-change', req.body, { user: req.user.id });
        if (!pending) return res.status(400).json({ message: WRONG_CODE });

        await User.updateOne({ _id: req.user.id }, { $set: { email: pending.email } });
        await cancelResetCode(req.user.id);
        res.status(200).json({ message: 'Email changed.', email: pending.email });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({ message: 'Email already exists.' });
        }
        console.error('Error confirming email change:', error);
        res.status(500).json({ message: 'An error occurred while changing your email.' });
    }
});

// POST /api/account/delete - Delete the account and everything in it for good
app.post('/api/account/delete', ownerOnly, async (req, res) => {
    const user = req.account._id;
    try {
        // The user goes last: if something fails halfway, they can still log in and try again,
        // and no shared link is left working without an owner
        await Query.deleteMany({ user });
        await Folder.deleteMany({ user });
        await PendingEmail.deleteMany({ user });
        await PasswordReset.deleteOne({ _id: user });
        await User.deleteOne({ _id: user });
        res.status(200).json({ message: 'Your account was deleted.' });
    } catch (error) {
        console.error('Error deleting account:', error);
        res.status(500).json({ message: 'An error occurred while deleting your account. Please try again.' });
    }
});

// --- Public API Endpoint ---

// Queries shared before links could expire have no shareExpiresAt
const hasWorkingLink = (query) =>
    Boolean(query.isPublic && query.shareId && (!query.shareExpiresAt || query.shareExpiresAt > new Date()));

// GET /api/public/queries/:shareId - Get a shared query
app.get('/api/public/queries/:shareId', async (req, res) => {
    try {
        const query = await Query.findOne({ shareId: req.params.shareId, isPublic: true, deletedAt: null });
        if (!query || !hasWorkingLink(query)) {
            return res.status(404).json({ message: 'Shared query not found.' });
        }
        // Return only non-sensitive data
        res.status(200).json({
            title: query.title,
            text: query.text,
            tags: query.tags,
            createdAt: query.createdAt
        });
    } catch (error) {
        console.error('Error fetching shared query:', error);
        res.status(500).json({ message: 'Error fetching shared query.' });
    }
});


// --- Query API Endpoints (Protected) ---

// Every lookup of one query goes through one of these, so nobody can reach another user's queries
const ownQuery = (req) => ({ _id: req.params.id, user: req.user.id, deletedAt: null });
const ownTrashedQuery = (req) => ({ _id: req.params.id, user: req.user.id, deletedAt: { $ne: null } });

// Returns the user's folder, or null if there is no such folder or it belongs to someone else
const findOwnFolder = async (req, folderId) =>
    (mongoose.isObjectIdOrHexString(folderId) ? Folder.findOne({ _id: folderId, user: req.user.id }) : null);

// GET /api/queries - Get all queries for the logged-in user
app.get('/api/queries', auth, async (req, res) => {
    try {
        // Sort by isPinned (descending, so true comes first) then createdAt (descending)
        const queries = await Query.find({ user: req.user.id, deletedAt: null }).sort({ isPinned: -1, createdAt: -1 });
        res.status(200).json(queries);
    } catch (error) {
        console.error('Error fetching queries:', error);
        res.status(500).json({ message: 'Error fetching queries.' });
    }
});

// PATCH /api/queries/:id/pin - Toggle pin status
app.patch('/api/queries/:id/pin', auth, checkQueryId, async (req, res) => {
    try {
        const query = await Query.findOne(ownQuery(req));
        if (!query) {
            return res.status(404).json({ message: 'Query not found or user not authorized.' });
        }
        query.isPinned = !query.isPinned;
        await query.save();
        res.status(200).json(query);
    } catch (error) {
        console.error('Error pinning query:', error);
        res.status(500).json({ message: 'Error pinning query.' });
    }
});

// GET /api/tags - Get all unique tags for the logged-in user
app.get('/api/tags', auth, async (req, res) => {
    try {
        const tags = await Query.aggregate([
            { $match: { user: new mongoose.Types.ObjectId(req.user.id), deletedAt: null } },
            { $unwind: '$tags' },
            { $group: { _id: '$tags' } },
            { $sort: { _id: 1 } },
            { $project: { _id: 0, tag: '$_id' } }
        ]);
        res.status(200).json(tags.map(t => t.tag));
    } catch (error) {
        console.error('Error fetching tags:', error);
        res.status(500).json({ message: 'Error fetching tags.' });
    }
});

// POST /api/queries - Create a new query for the logged-in user
app.post('/api/queries', auth, checkQueryInput, async (req, res) => {
    const { title, text, tags, folderId } = req.body;

    try {
        const folder = folderId == null ? null : await findOwnFolder(req, folderId);
        if (folderId != null && !folder) {
            return res.status(404).json({ message: 'That folder was not found.' });
        }

        const newQuery = new Query({
            title,
            text,
            tags: cleanTags(tags),
            user: req.user.id,
            folder: folder?._id
        });
        await newQuery.save();
        res.status(201).json(newQuery);
    } catch (error) {
        console.error('Error creating query:', error);
        res.status(500).json({ message: 'Error creating query.' });
    }
});

// DELETE /api/queries/:id - Move a query to the trash
app.delete('/api/queries/:id', auth, checkQueryId, async (req, res) => {
    try {
        const query = await Query.findOneAndUpdate(ownQuery(req), { $set: { deletedAt: new Date() } });
        if (!query) {
            return res.status(404).json({ message: 'Query not found or user not authorized.' });
        }
        res.status(200).json({ message: 'Query moved to the trash.' });
    } catch (error) {
        console.error('Error deleting query:', error);
        res.status(500).json({ message: 'Error deleting query.' });
    }
});

// The only way the title, text, or tags of a query change, so the version before is always kept.
// getContent receives the query and returns its new content, or nothing if there is none.
const changeQuery = async (req, getContent) => {
    for (let attempt = 1; ; attempt++) {
        const query = await Query.findOne(ownQuery(req)).select('+versions');
        const content = query && getContent(query);
        if (!content) return null;

        const { title, text, tags } = query.toObject();
        query.set(content);
        if (!query.isModified()) return query; // saved without changes

        const previous = { title, text, tags, savedAt: query.editedAt || query.createdAt };
        query.versions = [previous, ...query.versions].slice(0, MAX_VERSIONS);
        query.editedAt = new Date();
        try {
            return await query.save();
        } catch (error) {
            // Someone else saved it in the meantime: start again from their version, so that it is kept too
            if (!(error instanceof mongoose.Error.VersionError) || attempt === 5) throw error;
        }
    }
};

// PUT /api/queries/:id - Update a query
app.put('/api/queries/:id', auth, checkQueryId, checkQueryInput, async (req, res) => {
    const { title, text, tags } = req.body;

    try {
        const updatedQuery = await changeQuery(req, () => ({ title, text, tags: cleanTags(tags) }));

        if (!updatedQuery) {
            return res.status(404).json({ message: 'Query not found or user not authorized.' });
        }

        res.status(200).json(updatedQuery);
    } catch (error) {
        console.error('Error updating query:', error);
        res.status(500).json({ message: 'Error updating query.' });
    }
});

// GET /api/queries/:id/versions - Get the earlier versions of a query, latest first
app.get('/api/queries/:id/versions', auth, checkQueryId, async (req, res) => {
    try {
        const query = await Query.findOne(ownQuery(req)).select('+versions');
        if (!query) {
            return res.status(404).json({ message: 'Query not found or user not authorized.' });
        }
        res.status(200).json(query.versions);
    } catch (error) {
        console.error('Error fetching versions:', error);
        res.status(500).json({ message: 'Error fetching earlier versions.' });
    }
});

// POST /api/queries/:id/versions/:versionId/restore - Go back to an earlier version. The current one is kept too.
app.post('/api/queries/:id/versions/:versionId/restore', auth, checkQueryId, async (req, res) => {
    try {
        const query = await changeQuery(req, ({ versions }) => {
            const version = versions.find(({ _id }) => String(_id) === req.params.versionId);
            return version && { title: version.title, text: version.text, tags: [...version.tags] };
        });
        if (!query) {
            return res.status(404).json({ message: 'That version was not found.' });
        }
        res.status(200).json(query);
    } catch (error) {
        console.error('Error restoring version:', error);
        res.status(500).json({ message: 'Error restoring that version.' });
    }
});

const SHARE_DAYS = [1, 7, 30];

// POST /api/queries/:id/share - Create a link for a query, or change how long its link works.
// expiresInDays is one of SHARE_DAYS, or null for a link that works forever.
app.post('/api/queries/:id/share', auth, checkQueryId, async (req, res) => {
    const { expiresInDays } = req.body;
    if (expiresInDays != null && !SHARE_DAYS.includes(expiresInDays)) {
        return res.status(400).json({ message: `A link can work for ${SHARE_DAYS.join(', ')} days, or forever.` });
    }

    try {
        const query = await Query.findOne(ownQuery(req));

        if (!query) {
            return res.status(404).json({ message: 'Query not found or user not authorized.' });
        }

        // A link that was turned off or has expired never comes back; sharing again makes a new one
        const isNewLink = !hasWorkingLink(query);
        if (isNewLink) {
            query.shareId = crypto.randomBytes(12).toString('hex');
            query.isPublic = true;
        }
        if (isNewLink || expiresInDays !== undefined) {
            query.shareExpiresAt = expiresInDays ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000) : undefined;
        }
        await query.save();

        res.status(200).json({ shareId: query.shareId, shareExpiresAt: query.shareExpiresAt || null });
    } catch (error) {
        console.error('Error sharing query:', error);
        res.status(500).json({ message: 'Error sharing query.' });
    }
});

// DELETE /api/queries/:id/share - Turn off the link of a query
app.delete('/api/queries/:id/share', auth, checkQueryId, async (req, res) => {
    try {
        const query = await Query.findOneAndUpdate(
            ownQuery(req),
            { $set: { isPublic: false }, $unset: { shareId: 1, shareExpiresAt: 1 } }
        );
        if (!query) {
            return res.status(404).json({ message: 'Query not found or user not authorized.' });
        }
        res.status(200).json({ message: 'The link was turned off.' });
    } catch (error) {
        console.error('Error turning off link:', error);
        res.status(500).json({ message: 'Error turning off the link.' });
    }
});

// --- Folder API Endpoints (Protected) ---

// Returns the cleaned-up name, or answers the request and returns null if the name cannot be used
const checkFolderName = async (req, res) => {
    if (!isText(req.body.name)) {
        res.status(400).json({ message: 'A folder name is required.' });
        return null;
    }
    const name = req.body.name.trim();
    if (name.length > MAX_FOLDER_NAME) {
        res.status(400).json({ message: `A folder name can have at most ${MAX_FOLDER_NAME} characters.` });
        return null;
    }
    const folders = await Folder.find({ user: req.user.id });
    const isTaken = folders.some(folder => folder.id !== req.params.id && folder.name.toLowerCase() === name.toLowerCase());
    if (isTaken) {
        res.status(409).json({ message: 'You already have a folder with that name.' });
        return null;
    }
    return name;
};

// Two requests at the same moment can both pass the check above; the database lets only one in
const answerFolderError = (res, error, message) => {
    if (error.code === 11000) {
        return res.status(409).json({ message: 'You already have a folder with that name.' });
    }
    console.error(message, error);
    res.status(500).json({ message });
};

const checkFolderId = (req, res, next) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        return res.status(404).json({ message: 'That folder was not found.' });
    }
    next();
};

// GET /api/folders - Get the logged-in user's folders
app.get('/api/folders', auth, async (req, res) => {
    try {
        const folders = await Folder.find({ user: req.user.id });
        folders.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' }));
        res.status(200).json(folders.map(({ _id, name }) => ({ _id, name })));
    } catch (error) {
        console.error('Error fetching folders:', error);
        res.status(500).json({ message: 'Error fetching folders.' });
    }
});

// POST /api/folders - Create a folder
app.post('/api/folders', auth, async (req, res) => {
    try {
        const name = await checkFolderName(req, res);
        if (!name) return;
        const { _id } = await Folder.create({ name, user: req.user.id });
        res.status(201).json({ _id, name });
    } catch (error) {
        answerFolderError(res, error, 'Error creating the folder.');
    }
});

// PUT /api/folders/:id - Rename a folder
app.put('/api/folders/:id', auth, checkFolderId, async (req, res) => {
    try {
        const name = await checkFolderName(req, res);
        if (!name) return;
        const folder = await Folder.findOneAndUpdate({ _id: req.params.id, user: req.user.id }, { $set: { name } });
        if (!folder) {
            return res.status(404).json({ message: 'That folder was not found.' });
        }
        res.status(200).json({ _id: folder._id, name });
    } catch (error) {
        answerFolderError(res, error, 'Error renaming the folder.');
    }
});

// DELETE /api/folders/:id - Delete a folder. Its queries are kept, and are then in no folder.
app.delete('/api/folders/:id', auth, checkFolderId, async (req, res) => {
    try {
        const folder = await findOwnFolder(req, req.params.id);
        if (!folder) {
            return res.status(404).json({ message: 'That folder was not found.' });
        }
        // Also the ones in the trash, so that they can be restored without their folder
        await Query.updateMany({ user: req.user.id, folder: folder._id }, { $unset: { folder: 1 } });
        await Folder.deleteOne({ _id: folder._id, user: req.user.id });
        res.status(200).json({ message: 'Folder deleted. Its queries were kept.' });
    } catch (error) {
        console.error('Error deleting folder:', error);
        res.status(500).json({ message: 'Error deleting the folder.' });
    }
});

// POST /api/queries/move - Put one or more queries into a folder, or into none when folderId is null
app.post('/api/queries/move', auth, async (req, res) => {
    const { queryIds, folderId } = req.body;
    const isIdList = Array.isArray(queryIds) && queryIds.length > 0 && queryIds.every(id => mongoose.isObjectIdOrHexString(id));
    if (!isIdList || folderId === undefined) {
        return res.status(400).json({ message: 'Choose the queries and the folder.' });
    }

    try {
        const folder = folderId === null ? null : await findOwnFolder(req, folderId);
        if (folderId !== null && !folder) {
            return res.status(404).json({ message: 'That folder was not found.' });
        }
        const { matchedCount } = await Query.updateMany(
            { _id: { $in: queryIds }, user: req.user.id, deletedAt: null },
            folder ? { $set: { folder: folder._id } } : { $unset: { folder: 1 } }
        );
        if (matchedCount === 0) {
            return res.status(404).json({ message: 'Query not found or user not authorized.' });
        }
        res.status(200).json({ message: 'Moved.', movedCount: matchedCount });
    } catch (error) {
        console.error('Error moving queries:', error);
        res.status(500).json({ message: 'Error moving queries.' });
    }
});

// --- Trash API Endpoints (Protected) ---

// GET /api/trash - Get the logged-in user's deleted queries, latest first
app.get('/api/trash', auth, async (req, res) => {
    try {
        const queries = await Query.find({ user: req.user.id, deletedAt: { $ne: null } }).sort({ deletedAt: -1 });
        res.status(200).json(queries.map(query => ({
            _id: query._id,
            title: query.title,
            text: query.text,
            tags: query.tags,
            deletedAt: query.deletedAt,
            removedAt: new Date(query.deletedAt.getTime() + TRASH_SECONDS * 1000) // when it is gone for good
        })));
    } catch (error) {
        console.error('Error fetching trash:', error);
        res.status(500).json({ message: 'Error fetching the trash.' });
    }
});

// POST /api/trash/:id/restore - Put a query back
app.post('/api/trash/:id/restore', auth, checkQueryId, async (req, res) => {
    try {
        const query = await Query.findOneAndUpdate(ownTrashedQuery(req), { $unset: { deletedAt: 1 } }, { returnDocument: 'after' });
        if (!query) {
            return res.status(404).json({ message: 'Query not found or user not authorized.' });
        }
        res.status(200).json(query);
    } catch (error) {
        console.error('Error restoring query:', error);
        res.status(500).json({ message: 'Error restoring query.' });
    }
});

// DELETE /api/trash/:id - Delete one query from the trash for good
app.delete('/api/trash/:id', auth, checkQueryId, async (req, res) => {
    try {
        const query = await Query.findOneAndDelete(ownTrashedQuery(req));
        if (!query) {
            return res.status(404).json({ message: 'Query not found or user not authorized.' });
        }
        res.status(200).json({ message: 'Query deleted for good.' });
    } catch (error) {
        console.error('Error deleting query from trash:', error);
        res.status(500).json({ message: 'Error deleting query.' });
    }
});

// DELETE /api/trash - Delete everything in the logged-in user's trash for good
app.delete('/api/trash', auth, async (req, res) => {
    try {
        const { deletedCount } = await Query.deleteMany({ user: req.user.id, deletedAt: { $ne: null } });
        res.status(200).json({ message: 'Trash emptied.', deletedCount });
    } catch (error) {
        console.error('Error emptying trash:', error);
        res.status(500).json({ message: 'Error emptying the trash.' });
    }
});

// --- Error Handler ---
// Catches what the routes do not, such as broken JSON, and answers in the JSON format the pages expect
app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status || error.statusCode;
    if (status === 413) return res.status(413).json({ message: 'That is too large to save.' });
    if (status >= 400 && status < 500) return res.status(status).json({ message: 'The request was not understood.' });
    console.error('Unexpected error:', error);
    res.status(500).json({ message: 'Something went wrong. Please try again.' });
});

// --- Start the Server ---
const server = app.listen(PORT, () => {
    console.log(`Server is running on http://localhost:${PORT}`);
});

module.exports = { app, mongoose, server };

