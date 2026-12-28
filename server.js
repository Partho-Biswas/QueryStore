require('dotenv').config(); // Load environment variables from .env file
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const path = require('path');
const { loginLimits, signupLimit, forgotPasswordLimit, resetPasswordLimit, forgetFailedLogins } = require('./rateLimits');

const app = express();
const PORT = process.env.PORT || 3000; // Use port from environment or default to 3000

// Middleware
app.use(cors());
app.use(express.json());
app.use((req, res, next) => {
    req.body ??= {}; // missing when a request has no JSON, and the routes below read from it
    next();
});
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

// Mongoose Schema & Model for Queries
const querySchema = new mongoose.Schema({
    title: { type: String, required: true },
    text: { type: String, required: true },
    tags: [{ type: String, trim: true }],
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    isPublic: { type: Boolean, default: false },
    isPinned: { type: Boolean, default: false },
    shareId: { type: String, unique: true, sparse: true }, // sparse index allows multiple nulls
    createdAt: { type: Date, default: Date.now },
    deletedAt: { type: Date } // set while the query is in the trash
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

// Without this, a unique index that MongoDB refuses to create goes unnoticed
for (const model of [User, Query, PasswordReset]) {
    model.on('index', (error) => {
        if (error) console.error(`Could not create the indexes for ${model.modelName}:`, error.message);
    });
}

// --- Checking input ---
// JSON can hold numbers, lists, and objects where text is expected
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isPassword = (value) => typeof value === 'string' && value !== '';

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


// --- API Endpoints ---

// POST /signup - Create a new user
app.post('/signup', signupLimit, async (req, res) => {
    let { username, email, password } = req.body;

    if (!isText(username) || !isText(email) || !isPassword(password)) {
        return res.status(400).json({ message: 'Username, email, and password are required.' });
    }

    username = username.toLowerCase().trim();
    email = email.toLowerCase().trim();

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

        const newUser = new User({ username, email, passwordHash });
        await newUser.save();
        res.status(201).json({ message: 'User created successfully.', user: { username: newUser.username } });
    } catch (error) {
        // Two signups at the same moment can both pass the check above; the database lets only one in
        if (error.code === 11000) {
            const field = error.keyPattern?.email ? 'Email' : 'Username';
            return res.status(409).json({ message: `${field} already exists.` });
        }
        console.error('Error during signup:', error);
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
        // Find user by username OR email
        const user = await User.findOne({ 
            $or: [
                { username: identifier },
                { email: identifier }
            ] 
        });

        if (!user) {
            return res.status(401).json({ message: 'Invalid credentials.' });
        }

        const isMatch = await bcrypt.compare(password, user.passwordHash);
        if (!isMatch) {
            return res.status(401).json({ message: 'Invalid credentials.' });
        }

        // Create and sign a JWT
        const payload = {
            user: {
                id: user.id,
                username: user.username,
                tokenVersion: user.tokenVersion
            }
        };

        jwt.sign(
            payload,
            process.env.JWT_SECRET,
            { expiresIn: rememberMe === true ? '30d' : '1h' },
            (err, token) => {
                if (err) throw err;
                res.status(200).json({ token, user: { username: user.username } });
            }
        );
    } catch (error) {
        console.error('Error during login:', error);
        res.status(500).json({ message: 'An error occurred during login.' });
    }
});

// --- Password Reset (emailed one-time code) ---
const RESET_CODE_TTL_MS = 10 * 60 * 1000;           // a code is valid for 10 minutes
const RESET_RESEND_WAIT_MS = 60 * 1000;             // at most one email per minute per account
const RESET_LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const RESET_MAX_EMAILS_PER_WINDOW = 5;              // and at most 5 emails per day per account
const RESET_MAX_ATTEMPTS = 5;                       // guesses allowed per code

// A 6-digit code is trivial to brute-force from a plain hash, so key the hash with the server secret.
const hashResetCode = (userId, code) =>
    crypto.createHmac('sha256', process.env.JWT_SECRET).update(`password-reset:${userId}:${code}`).digest('hex');

// Emails go out through a Google Apps Script web app (see google-apps-script/Code.gs),
// because Render's free plan blocks SMTP ports.
const sendResetCodeEmail = async (email, code) => {
    const response = await fetch(process.env.MAIL_SCRIPT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: process.env.MAIL_SCRIPT_SECRET, to: email, code }),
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

const issueResetCode = async (email) => {
    const user = await User.findOne({ email });
    if (!user) return;

    const now = Date.now();
    const previous = await PasswordReset.findById(user._id);
    const sameWindow = previous && now - previous.windowStart < RESET_LIMIT_WINDOW_MS;

    if (previous && now - previous.sentAt < RESET_RESEND_WAIT_MS) return;
    if (sameWindow && previous.sentInWindow >= RESET_MAX_EMAILS_PER_WINDOW) return;

    const code = crypto.randomInt(0, 1000000).toString().padStart(6, '0');
    const record = {
        codeHash: hashResetCode(user._id, code),
        expiresAt: new Date(now + RESET_CODE_TTL_MS),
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

    await sendResetCodeEmail(user.email, code);
};

// POST /api/forgot-password - Email a one-time reset code
app.post('/api/forgot-password', forgotPasswordLimit, (req, res) => {
    const { email } = req.body || {};

    if (typeof email !== 'string' || !email.trim()) {
        return res.status(400).json({ message: 'Email is required.' });
    }
    if (!process.env.MAIL_SCRIPT_URL || !process.env.MAIL_SCRIPT_SECRET) {
        console.error('Password reset is unavailable: MAIL_SCRIPT_URL or MAIL_SCRIPT_SECRET is not set.');
        return res.status(503).json({ message: 'Password reset is temporarily unavailable.' });
    }

    // Reply before doing the work, so neither the answer nor its timing reveals whether the account exists
    res.status(200).json({ message: 'If that email has an account, a 6-digit code is on its way. Check your spam folder too.' });

    issueResetCode(email.toLowerCase().trim()).catch(error => {
        console.error('Error sending password reset code:', error);
    });
});

// POST /api/reset-password - Set a new password using the emailed code
app.post('/api/reset-password', resetPasswordLimit, async (req, res) => {
    const { email, code, newPassword } = req.body || {};

    if (![email, code, newPassword].every(value => typeof value === 'string' && value.trim())) {
        return res.status(400).json({ message: 'Email, code, and new password are required.' });
    }

    const rejectCode = () => res.status(400).json({ message: 'That code is wrong or has expired. Request a new one if needed.' });

    try {
        const user = await User.findOne({ email: email.toLowerCase().trim() });
        if (!user) return rejectCode();

        // Count the attempt before checking it, so parallel guesses cannot get past the limit
        const reset = await PasswordReset.findOneAndUpdate(
            { _id: user._id, expiresAt: { $gt: new Date() }, attempts: { $lt: RESET_MAX_ATTEMPTS } },
            { $inc: { attempts: 1 } },
            { returnDocument: 'after' }
        );
        if (!reset || !reset.codeHash) return rejectCode();

        const expected = Buffer.from(reset.codeHash, 'hex');
        const actual = Buffer.from(hashResetCode(user._id, code.trim()), 'hex');
        if (!crypto.timingSafeEqual(expected, actual)) return rejectCode();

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

// --- Public API Endpoint ---
// GET /api/public/queries/:shareId - Get a shared query
app.get('/api/public/queries/:shareId', async (req, res) => {
    try {
        const query = await Query.findOne({ shareId: req.params.shareId, isPublic: true, deletedAt: null });
        if (!query) {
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
const auth = require('./authMiddleware');

// Every lookup of one query goes through one of these, so nobody can reach another user's queries
const ownQuery = (req) => ({ _id: req.params.id, user: req.user.id, deletedAt: null });
const ownTrashedQuery = (req) => ({ _id: req.params.id, user: req.user.id, deletedAt: { $ne: null } });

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
    const { title, text, tags } = req.body;

    try {
        const newQuery = new Query({
            title,
            text,
            tags: cleanTags(tags),
            user: req.user.id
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

// PUT /api/queries/:id - Update a query
app.put('/api/queries/:id', auth, checkQueryId, checkQueryInput, async (req, res) => {
    const { title, text, tags } = req.body;

    try {
        const updatedQuery = await Query.findOneAndUpdate(
            ownQuery(req),
            { title, text, tags: cleanTags(tags) },
            { returnDocument: 'after', runValidators: true }
        );

        if (!updatedQuery) {
            return res.status(404).json({ message: 'Query not found or user not authorized.' });
        }

        res.status(200).json(updatedQuery);
    } catch (error) {
        console.error('Error updating query:', error);
        res.status(500).json({ message: 'Error updating query.' });
    }
});

// POST /api/queries/:id/share - Generate a shareable link for a query
app.post('/api/queries/:id/share', auth, checkQueryId, async (req, res) => {
    try {
        const query = await Query.findOne(ownQuery(req));

        if (!query) {
            return res.status(404).json({ message: 'Query not found or user not authorized.' });
        }

        // If the query is already public, just return the existing shareId
        if (query.isPublic && query.shareId) {
            return res.status(200).json({ shareId: query.shareId });
        }

        // Otherwise, generate a new shareId and make the query public
        const shareId = crypto.randomBytes(12).toString('hex');
        query.shareId = shareId;
        query.isPublic = true;
        await query.save();

        res.status(200).json({ shareId });
    } catch (error) {
        console.error('Error sharing query:', error);
        res.status(500).json({ message: 'Error sharing query.' });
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

