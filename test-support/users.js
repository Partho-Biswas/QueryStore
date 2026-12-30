// Helpers for the tests. Require memory-database.js and server.js first.
const bcrypt = require('bcrypt');
const mongoose = require('mongoose');

// Adds an account directly, without going through signup and its emailed code
const addUser = async ({ username, email, password }) =>
    mongoose.model('User').create({ username, email, passwordHash: await bcrypt.hash(password, 4) });

// Catches every email instead of sending it. Undo it with jest.restoreAllMocks().
const catchMail = () => {
    const sentMail = [];
    jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
        sentMail.push(JSON.parse(options.body));
        return new Response('{"ok":true}');
    });
    return sentMail;
};

// Waits until exactly this many emails went out, and returns the last one
const waitForMail = async (sentMail, count = 1) => {
    for (let i = 0; i < 200 && sentMail.length < count; i++) await new Promise((r) => setTimeout(r, 10));
    expect(sentMail).toHaveLength(count);
    return sentMail[count - 1];
};

module.exports = { addUser, catchMail, waitForMail };
