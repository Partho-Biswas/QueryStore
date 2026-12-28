// Require this file BEFORE ../server. It makes the tests safe to run:
//   - all data lives in memory inside the test process and disappears afterwards
//   - mongoose never opens a connection, so the real database cannot be reached
//   - nothing from the real .env file is used (dotenv never replaces variables that already exist)
//
// Mongoose itself is real, so schemas, validation, and type casting work as usual. Only the
// MongoDB operations this app uses are imitated, and anything else throws. Unique indexes
// other than _id are not enforced.
const mongoose = require('mongoose');

Object.assign(process.env, {
    MONGO_URI: 'mongodb://127.0.0.1:1/never-used',
    JWT_SECRET: 'test-only-secret',
    MAIL_SCRIPT_URL: 'http://127.0.0.1:1/never-used',
    MAIL_SCRIPT_SECRET: 'test-only-mail-secret',
    PORT: '0', // any free port, so tests can run while the app is running
});

mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);
mongoose.connect = async () => mongoose;

const store = new Map(); // collection name -> array of documents
const docsIn = (collection) => {
    if (!store.has(collection.name)) store.set(collection.name, []);
    return store.get(collection.name);
};

const unsupported = (what) => {
    throw new Error(`The in-memory test database does not support ${what}. Add it to test-support/memory-database.js.`);
};

const comparable = (value) => (value instanceof Date ? value.getTime() : value == null ? null : String(value));
const isOperators = (value) => value?.constructor === Object && Object.keys(value).some((key) => key.startsWith('$'));

const matchesValue = (actual, expected) => {
    if (!isOperators(expected)) return comparable(actual) === comparable(expected);
    return Object.entries(expected).every(([operator, value]) => {
        if (operator === '$gt') return actual > value;
        if (operator === '$lt') return actual < value;
        return unsupported(operator);
    });
};

const matches = (doc, filter = {}) => Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return expected.some((option) => matches(doc, option));
    if (key.startsWith('$')) return unsupported(key);
    return matchesValue(doc[key], expected);
});

const applyUpdate = (doc, update) => {
    for (const [operator, fields] of Object.entries(update)) {
        for (const [key, value] of Object.entries(fields)) {
            if (operator === '$set') doc[key] = value;
            else if (operator === '$unset') delete doc[key];
            else if (operator === '$inc') doc[key] = (doc[key] || 0) + value;
            else if (operator !== '$setOnInsert') unsupported(operator);
        }
    }
};

Object.assign(mongoose.Collection.prototype, {
    async findOne(filter) {
        const doc = docsIn(this).find((item) => matches(item, filter));
        return doc ? { ...doc } : null;
    },
    find(filter, options = {}) {
        const sort = Object.entries(options.sort || {});
        const found = docsIn(this).filter((item) => matches(item, filter)).map((item) => ({ ...item }));
        found.sort((a, b) => {
            for (const [key, direction] of sort) {
                if (a[key] > b[key]) return direction;
                if (a[key] < b[key]) return -direction;
            }
            return 0;
        });
        return { toArray: async () => found };
    },
    async insertOne(doc) {
        if (docsIn(this).some((item) => matches(item, { _id: doc._id }))) {
            throw Object.assign(new Error('E11000 duplicate key error: _id'), { code: 11000 });
        }
        docsIn(this).push({ ...doc });
        return { acknowledged: true, insertedId: doc._id };
    },
    async updateOne(filter, update) {
        const doc = docsIn(this).find((item) => matches(item, filter));
        if (doc) applyUpdate(doc, update);
        return { acknowledged: true, matchedCount: doc ? 1 : 0, modifiedCount: doc ? 1 : 0 };
    },
    async findOneAndUpdate(filter, update, options = {}) {
        const doc = docsIn(this).find((item) => matches(item, filter));
        if (!doc) return null;
        const before = { ...doc };
        applyUpdate(doc, update);
        return options.returnDocument === 'after' ? { ...doc } : before;
    },
    async deleteOne(filter) {
        const docs = docsIn(this);
        const index = docs.findIndex((item) => matches(item, filter));
        if (index !== -1) docs.splice(index, 1);
        return { acknowledged: true, deletedCount: index === -1 ? 0 : 1 };
    },
    async findOneAndDelete(filter) {
        const docs = docsIn(this);
        const index = docs.findIndex((item) => matches(item, filter));
        return index === -1 ? null : docs.splice(index, 1)[0];
    },
    aggregate: () => unsupported('aggregate'),
});

// Only empties the in-memory store. It never sends a delete to any database.
const clearDatabase = () => {
    if (mongoose.connection.readyState !== 0) {
        throw new Error('Refusing to run: the tests are connected to a real database.');
    }
    store.clear();
};

module.exports = { clearDatabase };
