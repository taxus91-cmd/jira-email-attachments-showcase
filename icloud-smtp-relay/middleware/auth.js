import crypto from 'node:crypto';

/**
 * Constant-time Bearer token authentication middleware.
 * Uses crypto.timingSafeEqual on equal-length SHA-256 digests to prevent
 * timing side-channel leaks regardless of token length mismatch.
 */
export function requireBearerAuth(req, res, next) {
  const configuredSecret = process.env.RELAY_SECRET;

  if (!configuredSecret || configuredSecret.trim().length < 16) {
    return res.status(500).json({
      error: 'RELAY_MISCONFIGURED',
      message: 'Server RELAY_SECRET is missing or shorter than 16 characters.'
    });
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      error: 'UNAUTHORIZED',
      message: 'Missing or malformed Authorization header. Expected "Bearer <token>".'
    });
  }

  const providedToken = authHeader.slice('Bearer '.length).trim();
  if (!providedToken) {
    return res.status(401).json({
      error: 'UNAUTHORIZED',
      message: 'Bearer token must not be empty.'
    });
  }

  const expectedDigest = crypto.createHash('sha256').update(configuredSecret, 'utf8').digest();
  const providedDigest = crypto.createHash('sha256').update(providedToken, 'utf8').digest();

  if (!crypto.timingSafeEqual(expectedDigest, providedDigest)) {
    return res.status(403).json({
      error: 'FORBIDDEN',
      message: 'Invalid relay bearer token.'
    });
  }

  return next();
}
