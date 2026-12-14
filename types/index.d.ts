// express-rs is a drop-in for express: the public types are Express's own, the opt-in native middleware (RX-19), plus app.inject().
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

  /** The JSON Schema 2020-12 keywords the Rust validator checks. Any other keyword throws at `validate()`. */
  interface BodySchema {
    type?: string | string[]
    properties?: Record<string, BodySchema>
    required?: string[]
    additionalProperties?: boolean
    items?: BodySchema
    enum?: unknown[]
    const?: unknown
    minimum?: number
    maximum?: number
    minLength?: number
    maxLength?: number
    minItems?: number
    maxItems?: number
  }

  /**
   * Checks `req.body` against the schema and answers 400 with `{ errors: [{ instancePath, keyword, message }] }`.
   * Mount it after `express.json()`; Rust then checks the body it buffered, before any JS runs.
   */
  function validate(options: { body: BodySchema }): RequestHandler
}
import type lmr = require('light-my-request')

declare function rs(): rs.Express

declare namespace rs {
  export import json = e.json
  export import raw = e.raw
  export import text = e.text
  export import application = e.application
  export import request = e.request
  export import response = e.response
  export import static = e.static
  export import urlencoded = e.urlencoded
  export import Router = e.Router
  export import RouterOptions = e.RouterOptions
  export import CookieOptions = e.CookieOptions
  export import Errback = e.Errback
  export import ErrorRequestHandler = e.ErrorRequestHandler
  export import Handler = e.Handler
  export import IRoute = e.IRoute
  export import IRouter = e.IRouter
  export import IRouterHandler = e.IRouterHandler
  export import IRouterMatcher = e.IRouterMatcher
  export import MediaType = e.MediaType
  export import NextFunction = e.NextFunction
  export import Locals = e.Locals
  export import Request = e.Request
  export import RequestHandler = e.RequestHandler
  export import RequestParamHandler = e.RequestParamHandler
  export import Response = e.Response
  export import Send = e.Send
  /** Uses cookie-parser for secrets, options and complex inputs. */
  export function cookieParser(
    secret?: string | string[],
    options?: { decode?: (value: string) => string },
  ): e.RequestHandler
  /** Combined output to a stream can use Rust. Other options retain Morgan semantics. */
  export function accessLog(
    format: string,
    options?: {
      stream?: { write(line: string): unknown }
      immediate?: boolean
      skip?: (req: e.Request, res: e.Response) => boolean
    },
  ): e.RequestHandler
  /** Deep-frozen JSON copy. Optional: any deep-frozen plain data in a compact JSON reply serializes in Rust. */
  export function snapshot<T>(value: T): Readonly<T>
  export import rateLimit = e.rateLimit
  export import cache = e.cache
  export import multipart = e.multipart
  export import validate = e.validate
  export import RateLimitOptions = e.RateLimitOptions
  export import CacheOptions = e.CacheOptions
  export import MultipartFile = e.MultipartFile
  export import MultipartOptions = e.MultipartOptions
  export import BodySchema = e.BodySchema

  export type InjectOptions = lmr.InjectOptions
  export type InjectResponse = lmr.Response
  export type InjectChain = lmr.Chain
  export type InjectPayload = lmr.InjectPayload
  export type InjectCallback = lmr.CallbackFunc

  export interface Application extends e.Application {
    inject: lmr.BoundInjectFunction
  }

  export interface Express extends e.Express {
    inject: lmr.BoundInjectFunction
  }
}

export = rs
