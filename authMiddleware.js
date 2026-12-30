const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

module.exports = async function (req, res, next) {
    // Get token from header
    const authHeader = req.header('Authorization');

    // Check if not token
    if (!authHeader) {
        return res.status(401).json({ message: 'No token, authorization denied' });
    }

    // Check if the token has the correct format 'Bearer <token>'
    const tokenParts = authHeader.split(' ');
    if (tokenParts.length !== 2 || tokenParts[0] !== 'Bearer') {
        return res.status(401).json({ message: 'Token is not valid' });
    }
    const token = tokenParts[1];

    let decoded;
    try {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
        return res.status(401).json({ message: 'Token is not valid' });
    }

    try {
        // A password reset raises the user's tokenVersion, which ends logins made before it.
        // Tokens issued before this check existed have no version and count as 0.
        const user = await mongoose.model('User').findById(decoded.user.id).select('tokenVersion');
        if (!user || user.tokenVersion !== (decoded.user.tokenVersion || 0)) {
            return res.status(401).json({ message: 'Token is not valid' });
        }
    } catch (err) {
        // Not a 401: the login may be fine, so a database hiccup must not log the user out
        console.error('Error checking login:', err);
        return res.status(500).json({ message: 'Could not check your login. Please try again.' });
    }

    req.user = decoded.user;
    req.loginEndsAt = decoded.exp; // in seconds
    next();
};
