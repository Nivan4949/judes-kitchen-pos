const jwt = require('jsonwebtoken');

/**
 * Auth Middleware
 * Separates JWT verification from database-dependent license checks
 * to prevent transient DB errors from triggering 401 (and thus logging out users).
 */
const DEV_JWT_SECRET = 'dev_local_only_secret_change_me';
let warnedDevSecret = false;

const getJwtSecret = () => {
    const secret = process.env.JWT_SECRET;
    if (secret && secret.trim()) {
        return secret;
    }
    if (process.env.NODE_ENV === 'production') {
        const err = new Error('Server misconfiguration: JWT_SECRET is not set in production');
        err.statusCode = 500;
        throw err;
    }
    if (!warnedDevSecret) {
        console.warn('[auth] WARNING: JWT_SECRET is not set. Using dev-only fallback secret. Do NOT use in production.');
        warnedDevSecret = true;
    }
    return DEV_JWT_SECRET;
};

const extractBearerToken = (authHeader) => {
    if (!authHeader || typeof authHeader !== 'string') return null;
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : null;
};

const getOptionalUser = (req) => {
    const token = extractBearerToken(req.headers && req.headers.authorization);
    if (!token) return null;
    try {
        return jwt.verify(token, getJwtSecret());
    } catch (error) {
        if (error && error.statusCode === 500) {
            throw error;
        }
        return null;
    }
};

// Short-lived in-memory cache for active licenses to avoid a DB round-trip on every POS request
const licenseCache = new Map();
const LICENSE_CACHE_TTL_MS = 60 * 1000;

const auth = (allowedRoles = []) => {
    return async (req, res, next) => {
        const token = extractBearerToken(req.headers.authorization);
        if (!token) {
            return res.status(401).json({ message: 'Authentication required' });
        }

        let decoded;

        // Phase 1: JWT Verification (Purely local/CPU bound)
        try {
            decoded = jwt.verify(token, getJwtSecret());
            req.user = decoded;
        } catch (error) {
            if (error && error.statusCode === 500) {
                console.error('Auth configuration error:', error.message);
                return res.status(500).json({ message: 'Internal server error during authentication' });
            }
            console.error('JWT Verification Failed:', error.message);
            return res.status(401).json({ message: 'Session expired or invalid. Please login again.' });
        }

        // Phase 2: Database Dependent Checks (License/Permissions)
        try {
            // SaaS: Verify license status if not Super Admin
            if (decoded.role !== 'ADMIN' && decoded.licenseId) {
                const now = Date.now();
                const cached = licenseCache.get(decoded.licenseId);
                let license = cached && cached.expiresAt > now ? cached.data : null;

                if (!license) {
                    const prisma = require('../config/prisma');
                    license = await prisma.license.findUnique({ where: { id: decoded.licenseId } });
                    if (license && license.status === 'ACTIVE' && new Date(license.expiryDate) >= new Date()) {
                        licenseCache.set(decoded.licenseId, { data: license, expiresAt: now + LICENSE_CACHE_TTL_MS });
                    }
                }
                
                if (!license || license.status !== 'ACTIVE') {
                    licenseCache.delete(decoded.licenseId);
                    return res.status(403).json({ message: 'License is inactive or invalid' });
                }
                
                if (new Date(license.expiryDate) < new Date()) {
                    licenseCache.delete(decoded.licenseId);
                    return res.status(403).json({ message: 'License has expired' });
                }
            }

            if (allowedRoles.length > 0 && !allowedRoles.includes(decoded.role)) {
                return res.status(403).json({ message: 'Access denied: insufficient permissions' });
            }

            next();
        } catch (dbError) {
            console.error('Database error in auth middleware:', dbError.message);
            // Return 500 instead of 401 to prevent frontend logout
            return res.status(500).json({ 
                message: 'Internal server error during authentication', 
                details: 'Database connectivity issue' 
            });
        }
    };
};

auth.getJwtSecret = getJwtSecret;
auth.getOptionalUser = getOptionalUser;

module.exports = auth;
