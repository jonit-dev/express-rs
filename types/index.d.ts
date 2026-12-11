// express-rs is a drop-in for express: the public types are Express's own, plus the opt-in native middleware (RX-19).
import e = require('express')

import type { Readable } from 'node:stream'

declare global {
  namespace Express {
    interface Request {
      /** Set by `express.multipart()`: the stored (or streamed) file parts, in request order. */
      files?: e.MultipartFile[]
    }
  }
}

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

  /** A file part, as multer's disk storage reports it. With `onFile`, `destination`, `filename` and `path` are absent. */
  interface MultipartFile {
    fieldname: string
    originalname: string
    encoding: string
    mimetype: string
    size: number
    destination?: string
    filename?: string
    path?: string
    /** Whatever the `onFile` promise resolved to. */
    [extra: string]: unknown
  }

  type MultipartOptions =
    | { dest: string; onFile?: never }
    | {
        dest?: never
        /**
         * Gets each file part as a stream. Rust reads the next chunk after the stream took the last one. An object
         * the returned promise resolves to is merged into the entry of `req.files`.
         */
        onFile: (
          file: Pick<MultipartFile, 'fieldname' | 'originalname' | 'encoding' | 'mimetype'>,
          stream: Readable,
        ) => unknown
      }

  /** Fixed-window rate limit with `express-rate-limit`'s draft-6 headers. State is per process. */
  function rateLimit(options: RateLimitOptions): RequestHandler

  /** Stores 200 replies to GET. Skips `no-store`, `no-cache`, `private`, `Set-Cookie` and unlisted `Vary`. */
  function cache(options: CacheOptions): RequestHandler

  /** Parses multipart/form-data in Rust. Files go to `dest` or to `onFile`; `req.body` holds the text fields. */
  function multipart(options: MultipartOptions): RequestHandler
}
export = e
