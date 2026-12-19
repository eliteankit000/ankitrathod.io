import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { getEnv } from "./env.js";
import { getClientIp, hashIp, sendError } from "./http.js";

const ROUTE_LIMITS = {
  "create-order": { limit: 10, window: "10 m", windowMs: 10 * 60 * 1000 },
  "verify-payment": { limit: 20, window: "10 m", windowMs: 10 * 60 * 1000 },
  "claim-free": { limit: 5, window: "10 m", windowMs: 10 * 60 * 1000 },
  subscribe: { limit: 5, window: "10 m", windowMs: 10 * 60 * 1000 },
  download: { limit: 30, window: "10 m", windowMs: 10 * 60 * 1000 },
  products: { limit: 120, window: "1 m", windowMs: 60 * 1000 },
  config: { limit: 120, window: "1 m", windowMs: 60 * 1000 },
  admin: { limit: 60, window: "1 m", windowMs: 60 * 1000 }
};

const memoryBuckets = new Map();
const limitersCache = new Map();

function checkMemoryRateLimit(key, limit, windowMs) {
  const now = Date.now();
  const cutoff = now - windowMs;
  const timestamps = (memoryBuckets.get(key) || []).filter((ts) => ts > cutoff);

  if (timestamps.length >= limit) {
    const oldest = timestamps[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    memoryBuckets.set(key, timestamps);
    return { allowed: false, remaining: 0, retryAfterSec };
  }

  timestamps.push(now);
  memoryBuckets.set(key, timestamps);

  if (memoryBuckets.size > 5000) {
    for (const [bucketKey, list] of memoryBuckets.entries()) {
      if (list.length === 0 || list[list.length - 1] < cutoff) {
        memoryBuckets.delete(bucketKey);
      }
    }
  }

  return { allowed: true, remaining: Math.max(0, limit - timestamps.length), retryAfterSec: 0 };
}

function getUpstashLimiter(routeName, env) {
  const spec = ROUTE_LIMITS[routeName] || ROUTE_LIMITS.products;
  const cacheKey = `${env.upstashUrl}:${routeName}`;
  if (limitersCache.has(cacheKey)) {
    return limitersCache.get(cacheKey);
  }
  const redis = new Redis({ url: env.upstashUrl, token: env.upstashToken });
  const ratelimit = new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(spec.limit, spec.window),
    prefix: `rl:${routeName}`
  });
  limitersCache.set(cacheKey, ratelimit);
  return ratelimit;
}

export async function enforceRateLimit(req, res, routeName, extraKey = "") {
  const env = getEnv();
  const spec = ROUTE_LIMITS[routeName] || ROUTE_LIMITS.products;
  const ipHash = hashIp(getClientIp(req), env.ipHashSecret);
  const identifier = extraKey ? `${ipHash}:${extraKey}` : ipHash;

  let result;
  if (env.upstashUrl && env.upstashToken) {
    try {
      const limiter = getUpstashLimiter(routeName, env);
      const outcome = await limiter.limit(identifier);
      const retryAfterSec = outcome.success
        ? 0
        : Math.max(1, Math.ceil((outcome.reset - Date.now()) / 1000));
      result = {
        allowed: outcome.success,
        remaining: outcome.remaining,
        retryAfterSec
      };
    } catch (err) {
      console.error("[ratelimit] Upstash error, falling back to memory:", err?.message || "Unknown");
      result = checkMemoryRateLimit(`${routeName}:${identifier}`, spec.limit, spec.windowMs);
    }
  } else {
    result = checkMemoryRateLimit(`${routeName}:${identifier}`, spec.limit, spec.windowMs);
  }

  res.setHeader("X-RateLimit-Remaining", String(result.remaining));
  if (!result.allowed) {
    res.setHeader("Retry-After", String(result.retryAfterSec));
    sendError(res, 429, "Too many requests. Please try again in a few minutes.");
    return false;
  }

  return true;
}

export function __resetMemoryRateLimitForTests() {
  memoryBuckets.clear();
}
