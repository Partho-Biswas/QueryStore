// Require this file BEFORE ../server. It makes the tests safe to run:
//   - all data lives in memory inside the test process and disappears afterwards
//   - mongoose never opens a connection, so the real database cannot be reached
//   - nothing from the real .env file is used (dotenv never replaces variables that already exist)
//
// Mongoose itself is real, so schemas, validation, and type casting work as usual. Only the
// MongoDB operations this app uses are imitated, and anything else throws. Unique indexes are
// taken from the schemas and enforced.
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
        if (operator === '$ne') return comparable(actual) !== comparable(value);
        if (operator === '$in') return value.some((item) => comparable(item) === comparable(actual));
        if (operator === '$type' && value === 'string') return typeof actual === 'string';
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

// Throws like MongoDB does when doc would break a unique index. Pass ignore to skip the version being replaced.
const checkUnique = (collection, doc, ignore) => {
    const model = Object.values(mongoose.models).find((item) => item.collection.name === collection.name);
    const unique = model.schema.indexes().filter(([, options]) => options.unique);
    for (const [keyPattern, options] of [[{ _id: 1 }, {}], ...unique]) {
        const keys = Object.keys(keyPattern);
        const covered = (item) => matches(item, options.partialFilterExpression)
            && !(options.sparse && keys.every((key) => item[key] === undefined));
        const same = (item) => keys.every((key) => comparable(item[key]) === comparable(doc[key]));
        if (covered(doc) && docsIn(collection).some((item) => item !== ignore && covered(item) && same(item))) {
            throw Object.assign(new Error(`E11000 duplicate key error: ${keys}`), { code: 11000, keyPattern });
        }
    }
};

const changeDoc = (collection, doc, update) => {
    const changed = { ...doc };
    applyUpdate(changed, update);
    checkUnique(collection, changed, doc);
    docsIn(collection).splice(docsIn(collection).indexOf(doc), 1, changed);
    return changed;
};

const fieldOf = (doc, path) => doc[path.slice(1)]; // '$tags' -> doc.tags
const sortDocs = (docs, sort) => docs.sort((a, b) => {
    for (const [key, direction] of Object.entries(sort)) {
        if (a[key] > b[key]) return direction;
        if (a[key] < b[key]) return -direction;
    }
    return 0;
});

const stages = {
    $match: (docs, filter) => docs.filter((doc) => matches(doc, filter)),
    $unwind: (docs, path) => docs.flatMap((doc) => (fieldOf(doc, path) || []).map((value) => ({ ...doc, [path.slice(1)]: value }))),
    $group: (docs, spec) => {
        if (Object.keys(spec).join() !== '_id') return unsupported('$group with anything but _id');
        return [...new Set(docs.map((doc) => fieldOf(doc, spec._id)))].map((_id) => ({ _id }));
    },
    $sort: sortDocs,
    $project: (docs, spec) => docs.map((doc) =>
        Object.fromEntries(Object.entries(spec).filter(([, from]) => from).map(([key, from]) => [key, fieldOf(doc, from)]))),
};

Object.assign(mongoose.Collection.prototype, {
    async findOne(filter) {
        const doc = docsIn(this).find((item) => matches(item, filter));
        return doc ? { ...doc } : null;
    },
    find(filter, options = {}) {
        const found = docsIn(this).filter((item) => matches(item, filter)).map((item) => ({ ...item }));
        return { toArray: async () => sortDocs(found, options.sort || {}) };
    },
    async insertOne(doc) {
        checkUnique(this, doc);
        docsIn(this).push({ ...doc });
        return { acknowledged: true, insertedId: doc._id };
    },
    async updateOne(filter, update) {
        const doc = docsIn(this).find((item) => matches(item, filter));
        if (doc) changeDoc(this, doc, update);
        return { acknowledged: true, matchedCount: doc ? 1 : 0, modifiedCount: doc ? 1 : 0 };
    },
    async updateMany(filter, update) {
        const docs = docsIn(this).filter((item) => matches(item, filter));
        for (const doc of docs) changeDoc(this, doc, update);
        return { acknowledged: true, matchedCount: docs.length, modifiedCount: docs.length };
    },
    async findOneAndUpdate(filter, update, options = {}) {
        const doc = docsIn(this).find((item) => matches(item, filter));
        if (!doc) return null;
        const changed = changeDoc(this, doc, update);
        return { ...(options.returnDocument === 'after' ? changed : doc) };
    },
    async deleteOne(filter) {
        const docs = docsIn(this);
        const index = docs.findIndex((item) => matches(item, filter));
        if (index !== -1) docs.splice(index, 1);
        return { acknowledged: true, deletedCount: index === -1 ? 0 : 1 };
    },
    async deleteMany(filter) {
        const docs = docsIn(this);
        const kept = docs.filter((item) => !matches(item, filter));
        const deletedCount = docs.length - kept.length;
        docs.splice(0, docs.length, ...kept);
        return { acknowledged: true, deletedCount };
    },
    async findOneAndDelete(filter) {
        const docs = docsIn(this);
        const index = docs.findIndex((item) => matches(item, filter));
        return index === -1 ? null : docs.splice(index, 1)[0];
    },
    aggregate(pipeline) {
        const run = (docs, stage) => {
            const [[name, spec]] = Object.entries(stage);
            return stages[name] ? stages[name](docs, spec) : unsupported(name);
        };
        return { toArray: async () => pipeline.reduce(run, docsIn(this).map((doc) => ({ ...doc }))) };
    },
});

// Only empties the in-memory store. It never sends a delete to any database.
const clearDatabase = () => {
    if (mongoose.connection.readyState !== 0) {
        throw new Error('Refusing to run: the tests are connected to a real database.');
    }
    store.clear();
};

module.exports = { clearDatabase };
