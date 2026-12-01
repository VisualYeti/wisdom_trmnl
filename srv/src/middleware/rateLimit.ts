import rateLimit from 'express-rate-limit';
import { Request } from 'express';
import { config } from '../config.js';
import { apiKeyStore, publicIpStore } from '../services/rateLimitStore.js';
import { findActiveApiKey } from '../services/apiKeyService.js';

const rateLimitMessage = {
  success: false,
  error: {
    code: 'RATE_LIMIT_EXCEEDED',
    message: 'Too many requests. Please try again later.',
  },
};

// Paths (relative to /api) that use only the public IP limiter.
export const PUBLIC_API_PATHS = new Set(['/v1/quote/public', '/v1/quotes/public/history']);

// Rate limit valid API keys per key; everything else (no key, or a key that
// doesn't check out) per client IP. Keying on the raw header would let callers
// dodge the limit by rotating junk values, or burn another key's quota.
function apiKeyOrIp(req: Request): string {
  const provided = req.get(config.apiKeyHeader);
  const apiKey = provided ? findActiveApiKey(provided) : null;
  return apiKey ? `key:${apiKey.key_prefix}#${apiKey.id}` : `ip:${req.ip ?? 'unknown'}`;
}

export const apiRateLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  max: config.rateLimitMaxRequests,
  standardHeaders: true,
  legacyHeaders: false,
  store: apiKeyStore,
  message: rateLimitMessage,
  keyGenerator: apiKeyOrIp,
});

// Stricter limiter for the public (no API key) endpoints, by IP
export const publicRateLimiter = rateLimit({
  windowMs: config.publicRateLimitWindowMs,
  max: config.publicRateLimitMaxRequests,
  standardHeaders: true,
  legacyHeaders: false,
  store: publicIpStore,
  message: rateLimitMessage,
});
