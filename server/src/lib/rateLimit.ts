import { getConnInfo } from "@hono/node-server/conninfo";
import { Context, MiddlewareHandler } from "hono";
import { isCloudflareAddress } from "./cloudflare";

type RateBucket = { count: number; resetAt: number };

// x-forwarded-for is client-appendable, so trust x-real-ip (set solely by the reverse proxy) first;
// when only XFF is present, trust its last hop (the proxy's own append) rather than the spoofable first one.
const getPeerAddress = (c: Context): string => {
  const realIp = c.req.header("x-real-ip");
  if (realIp) return realIp.trim();

  const forwarded = c.req.header("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded.split(",").map((hop) => hop.trim()).filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1];
  }

  return getConnInfo(c).remote.address ?? "unknown";
};

// Anyone can send cf-connecting-ip, so it only counts on requests that came through Cloudflare.
const getClientKey = (c: Context): string => {
  const peer = getPeerAddress(c);
  const visitor = c.req.header("cf-connecting-ip");
  return visitor && isCloudflareAddress(peer) ? visitor.trim() : peer;
};

/** Counts requests per client. Returns true once a client is over the limit for the window. */
export const createRateLimiter = (limit: number, windowMs: number): ((c: Context) => boolean) => {
  const buckets = new Map<string, RateBucket>();

  return (c) => {
    const key = getClientKey(c);
    const now = Date.now();
    const bucket = buckets.get(key);

    if (!bucket || bucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      // Opportunistic sweep so the map cannot grow without bound.
      if (buckets.size > 10_000) {
        for (const [bucketKey, value] of buckets) {
          if (value.resetAt <= now) buckets.delete(bucketKey);
        }
      }
      return false;
    }

    bucket.count += 1;
    return bucket.count > limit;
  };
};

export const rateLimit = (limit: number, windowMs: number): MiddlewareHandler => {
  const isRateLimited = createRateLimiter(limit, windowMs);
  return async (c, next) => {
    if (!isRateLimited(c)) return next();
    const error = "Too many requests. Please wait a few minutes and try again.";
    return c.json({ success: false, error, message: error }, 429);
  };
};
