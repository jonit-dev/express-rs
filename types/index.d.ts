// express-rs is a drop-in for express: the public types are Express's own, plus the opt-in native middleware (RX-19).
import e = require('express')

declare module 'express' {
  interface RateLimitOptions {
    /** Length of one window in ms. */
    windowMs: number
    /** Requests a key may make in one window. The next one gets 429. */
    limit: number
    /** `'ip'` (default) is checked in Rust with no JS call. A function runs in JS for every request. */
    key?: 'ip' | ((req: Request) => string)
  }

  interface CacheOptions {
    /** How long a stored reply is served, in ms. */
    ttlMs: number
    /** Request header names whose values are part of the cache key. */
    vary?: string[]
  }

  /** Fixed-window rate limit with `express-rate-limit`'s draft-6 headers. State is per process. */
  function rateLimit(options: RateLimitOptions): RequestHandler

  /** Stores 200 replies to GET. Skips `no-store`, `no-cache`, `private`, `Set-Cookie` and unlisted `Vary`. */
  function cache(options: CacheOptions): RequestHandler
}
export = e
