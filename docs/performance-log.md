# express-rs performance log

One entry per iteration of the `performance-loop` skill (`.claude/skills/performance-loop/SKILL.md`), keep or revert, newest last.
Numbers come from `bench/results/*.json`. Format and rules: the skill.

### 2026-12-09: RX-20 Phase 1 profile — where a JS-handled request spends the JS thread: MEASURE
- Setup: release `.node` (3.0 MB) at `8fb6578`, Node 24.22.1, Ryzen 9 5900X, load 4–10/24. App: `GET /users/:id` → `res.json({ id, q })` (hello) and `express.json()` + `POST /echo` → `res.json(req.body)` (JSON POST). `oha -c 100`, `--cpu-prof --cpu-prof-interval 200`, `perf record -F 1999` on the same process, `/proc/<pid>/task/*/stat` for user/sys per thread. Profile-load RPS is not a benchmark.
- JS thread is saturated: 94% user + 3–4% sys of one core at 38.5k RPS (hello) and 25.6k RPS (JSON POST) → about 25 µs of JS-thread time per hello request (fulmine: about 12.7 µs per request end to end). Tokio workers are not the limit (about 1.3 cores, half of it sys).
- V8 CPU profile, hello (self time of the busy JS thread): calls into Rust (5 per request: `method`, `url`, `header` ×2, `reply`; attributed to the `lib/panic.js` guard frame) 24%; `(program)` (V8/libuv native, includes the TSFN wake) 17%; `lib/response.js` facade 14%; express lib (`res.json`/`send`, ETag, content-type parse) 14%; node core 13% (ETag `crypto` hash 6.5%, `checkInvalidHeaderChar` 1.5%); router layer walk 6%; `lib/request.js` 3%; GC 2%. JSON POST: same shape, plus `fastJson` 9%.
- perf, JS thread: V8 runtime + JIT code about 52% (`MapUpdater::FindTargetMap`, `GeneralizeField`, `KeyedLoadIC_Megamorphic`, `KeyedStoreIC_Megamorphic`, string-table lookups: shape churn on `req`/`res`), Rust `.node` 7.7%, libc 5.9% (malloc/free), napi glue (`napi_unwrap`, `GlobalHandles::Create`, `FunctionCallbackWrapper`) about 1–2%.
- Panic guard cost: A/B with the `lib/panic.js` guard removed from `Request` methods: 29,925 → 30,058 RPS (noise). The guard is not the cost; the Rust work behind the 5 calls is.
- Hop share (RX-21 go/no-go input, PRD-RX-20 Decisions): on the JS thread, the hop is the TSFN wake (sys 3–4%, part of `(program)`) plus the napi boundary (`.node` 7.7% + glue 1–2% + share of malloc) ≈ 10–15% today. About 80% is JS work (facades, express internals, ETag, shape churn). The rule is applied after Phase 2, when the JS share shrinks and the hop share grows.
- Next (profile order): (1) stable shapes on `req`/`res` (megamorphic ICs, map transitions); (2) ETag without a `crypto.Hash` object per response, byte-identical to `etag`; (3) fewer/cheaper Rust calls per request (pass `method`/`url` with the dispatch, header reads); (4) lazy stream state (AC-3).

### 2026-12-09: req/res built with the app's prototypes, so express's per-request setPrototypeOf is a no-op: KEEP
- Change: `lib/express.js` `dispatch()` constructs `req`/`res` with `Reflect.construct(..., new.target)` whose prototype is `app.request`/`app.response` (cached per app).
- Before -> after: hello (`GET /users/:id` → `res.json`, interleaved, oha -c 100, 5 × 5 s, median) 28,035 → 31,691 RPS (+13%), load 6–12/24, base `8fb6578`. Tests 114/114 + 103/103, compat 1259/1261, new AC-5 lifetime test passes on both targets.
- Cause: `app.handle` (express `application.js:152`, 7.2% self) re-parented every new `req`/`res` (`Object.setPrototypeOf`), a map transition per object per request; V8 then saw megamorphic loads and `MapUpdater` work.
- Next: ETag without a `crypto.Hash` object per response (6.5%).

### 2026-12-09: ETag with one-shot crypto.hash() instead of a Hash object per response: KEEP
- Change: new `lib/etag.js` (the `etag` 1.8.1 algorithm with `crypto.hash('sha1', …)`), installed in the require cache before express loads (`lib/express.js`). Test: `test/integration/etag.test.mjs` (same bytes and errors as the package for strings, Unicode, buffers, weak/strong, `fs.Stats`).
- Before -> after: hello 33,111 → 37,577 RPS (+13%), interleaved 5 × 5 s, load 8/24, base `ca9ca91`. Tests 117/117 + 106/106, compat 1259/1261.
- Cause: `crypto.createHash()` builds a native Hash object (a C++ BaseObject with a weak handle) per response, plus `update`/`digest` calls; `crypto.hash()` is one call.
- Next: cheaper Rust calls per request (`method`/`url` with the dispatch; `header` ×2), then lazy `Readable` state (AC-3).

### 2026-12-09: memoize express's per-response setCharset and mime.contentType (pure string functions): KEEP
- Change: new `lib/memo.js` (bounded 256-entry memo, throws not cached), installed before express loads (`lib/express.js`). Test: `test/integration/memo.test.mjs`.
- Before -> after: hello 34,949 → 37,914 RPS (+8%; rounds 31.3–36.2k vs 33.9–40.4k), interleaved 5 × 5 s, load 4–11/24, base `5b943a6`. Tests 119/119 + 108/108, compat 1259/1261.
- Cause: `res.send` re-parsed and re-formatted the same `Content-Type` (content-type `parse`/`parseParameters`/`format`, about 3.7%), and `res.set` ran a mime lookup (1%) on every response.
- Next: `lib/response.js` header path (`setHeader`/`getHeader`/`_serializeHeaders`, about 8%), then Rust call count.

### 2026-12-09: lazy Readable state on req (RX-20 AC-3): KEEP (required AC, perf neutral)
- Change: `lib/request.js` — `IncomingMessage` extends a `LazyReadable` base (runs `Stream` init only); a prototype accessor builds `ReadableState` on first stream use. Test: `test/integration/lazy.test.mjs` AC-3 (red before: `[true, true]`; green after).
- Before -> after: hello 37,094 → 36,605 (−1.3%) and, in reverse order, 36,213 → 35,291 (−2.5%); round spread 27.7k–41.3k, so inside the noise band, load 9–11/24. 150 KB streamed JSON POST 1,381 → 1,388 (neutral). Tests 120/120 + 108/108, compat 1259/1261, base `ea5af69`.
- Cause: the saved `ReadableState` allocation is small next to the rest of the request; kept because AC-3 requires it and it is not measurably slower.
- Next: fewer napi calls per request (napi-rs 3.17 class calls cost about 245 ns each: class-identity check + native-borrow registration on `&str` returns).

### 2026-12-09: cached header keys + no second check of string header values (E6): DISCARD
- Change tried: `lib/response.js` — validate and lower-case each header name once (internalized key cache), skip the serialize-time re-check for string values.
- Before -> after: hello 41,813 → 42,704 RPS, paired same-round ratio 1.015x (8 rounds, order alternated), load 8–10/24, base `1c1ca88`. Under the 3% bar: reverted.
- Kept: `test/integration/routing.test.mjs` "array value changed after setHeader" — express-rs re-checks arrays at serialize time (Node 24 sends the late value; we are stricter). Passes before and after.
- Learned: the A/B script favored the first slot in each round (two runs disagreed by 12%). It now alternates order per round and prints the paired ratio; trust the paired ratio.

### 2026-12-09: RX-15 route pre-match (per-router segment trie over simple route layers): KEEP
- Change: new `lib/prematch.js`, one call in `dispatch` (`lib/express.js`). Each simple route layer (literal segments, whole-segment `:params`) answers `match()` through a per-router trie walked once per distinct path; candidates still run Express's own `match()`, so results are exact (rewrites, `next('route')`, OPTIONS, case, trailing slash, mounted routers, routes added after listen). Test: `test/integration/prematch.test.mjs` (red before: 988 `match` calls for `/r987/42`; green after: ≤2).
- Before -> after: 1,000 routes, `GET /r987/42`: 6,473 → 22,491 RPS (paired 3.86x; real Express 5,853, so 3.84x Express). hello 44,367 → 43,476 (paired 0.980x, inside the round spread 33.2k–47.3k). 4–6 rounds × 5 s, order alternated, load 8–9/24, base `31d5060`. Tests 125/125 + 111/111, compat 1259/1261.
- Next top cost on this row: the router still iterates all 1,000 layers (one cheap `match` call each, about 20 µs per request). Removing the loop needs a compiled dispatch (RX-21 compiled-route table), not a filtered stack: a filtered stack breaks `req.url` rewrites.

### 2026-12-09: pre-match marks candidates with an epoch number instead of a Set: KEEP
- Change: `lib/prematch.js` — the trie walk stamps candidate layers with `++epoch`; each layer compares one integer instead of a `Set.has`.
- Before -> after: 1,000 routes 25,489 → 27,739 RPS, paired 1.155x (6 rounds, order alternated, load 6.6–8/24, base `525bd5b`). Prematch tests 4/4; `npm test` below.

### 2026-12-09: realistic-stack memory (official run: 417 MiB RSS vs express 108): RECORDED, no change
- Measured on `bed6917`: under 6 × 5 s of load, `heapUsed` oscillates 48–107 MiB and RSS plateaus at about 430 MiB (no leak). `heapTotal` is about 159 MiB. With `MALLOC_ARENA_MAX=2`, RSS falls 438 → 337 MiB at the same RPS: glibc gives each of the 24 Tokio threads its own arena. Express sits at 107–126 MiB.
- Next: a Rust global allocator (mimalloc) or fewer Tokio threads would remove most of the arena part; the V8 part needs a heap profile. Owner: RX-16 / RX-24 (memory rows), after the libuv lane.

### 2026-12-10: RX-21 AC-5 — hello on the libuv lane, where the JS thread spends its time: RECORDED, no change
- Method: `perf record -F 3000 -p <pid>` for 8 s on the single JS thread of the uv-lane server (hello, `taskset -c 2`, oha `-c 100` on cpus 16-23, 27,274 RPS under profile), unstripped release build in a scratch target dir, `node --perf-basic-prof`. User space only (`perf_event_paranoid=2`); `profile-top.mjs` cannot be used because a V8 `.cpuprofile` has no Rust frames. Base `640f3ad`.
- Share of the thread's samples (self time): `node` binary (V8 runtime, libuv, builtins) 40.0%; JIT-compiled JS 29.8%; the addon 16.9%; libc 7.7%; unresolved kernel frames 5.0%.
- Inside the addon: napi runtime (`native_borrow`, `value_ref`, class instances) 5.2%; `http`/`bytes`/`fmt` helpers 4.3% (header maps, `server::build`); hyper `h1::role` parse + encode 1.6%; **hyper `h1::dispatch` 0.6%**; hyper conn/io 0.3%; the uv lane itself (`Conn::drive`, read/write callbacks, tier-0 `Routes::walk` 0.3%) 0.6%.
- Verdict: hyper's dispatcher is 0.6% of the JS thread (hyper h1 as a whole ≈ 2.4%, ≈ 6.6% with the helpers it drives). It is not a top cost, so the custom `httparse` parser stays rejected (architecture doc). 70% of the thread is V8/Node and JIT code, which is the Express facade and `res.json` work from the RX-20 profile; that is why hello is 0.28x fulmine on this lane while the transport is cheap.
- Smoke table (`LANE=uv` vs default, load 8-10/24): see PRD-RX-21, Phase 3. hello unpinned: express 23,613, Tokio lane 47,187, uv lane 27,558, fulmine 98,711. Lane choice: uv is 0.58x the Tokio lane unpinned and 1.35x at one core, so RX-22 needs a core-count rule.


### 2026-12-10: RX-23 Phase 1 — batched JS dispatch on the Tokio lane (one queue, one wake, one JS entry per batch): KEEP
- Change: `src/async_queue.rs` + `Handler` in `src/server.rs`: finished hyper requests go into a `Mutex<Vec>`; only a push into an empty queue calls the TSFN; the TSFN argument drains the queue into one JS array (`lib/express.js` `runBatch`). Test: `test/integration/batch.test.mjs` (4,000 requests over 100 connections make fewer JS entries than requests; a lone request is one entry).
- Before -> after (`bench/ab.sh`, base `9004ee1` vs branch, Tokio lane, 7 rounds x 4 s, `oha -c 100`, order rotated, load 5-9/24): one core (server on cpu 0): hello 20,239 -> 25,615 (paired 1.26x), json-post 14,948 -> 16,358 (1.14x), api 10,942 -> 11,666 (1.07x); unpinned: hello 47,205 -> 66,701 (1.42x), json-post 31,033 -> 37,598 (1.19x), api 26,603 -> 32,473 (1.19x). Control, no JS on the path: static 63,126 -> 61,663 unpinned (1.03x), pinned 11,531 -> 11,224 in the 7-round run and 10,987 -> 11,133 in a 9-round re-run (noise). The uv lane did not change on hello (27,997 -> 27,687, 0.99x) or json-post (20,647 -> 20,258, 0.98x): inside the round spread.
- Cause: Node's TSFN runs one callback scope per queued item (mutex, handle scope, tick and microtask check, `napi_call_function`); under 100 connections the V8 thread now pays that once per batch. At one core the saved wakes also save context switches between the Tokio worker and the V8 thread.
- Queue A/B (same session, pinned, 9 rounds): `Mutex<Vec>` hello 25,176 / json-post 17,413, `crossbeam-queue` `SegQueue` + flag 25,914 / 17,038. No difference beyond noise: `Mutex<Vec>` kept, no new dependency.
- Owner's hard-gate row: json-post@1c on the Tokio lane, `npm run bench -- hello json-post` (3 x 5 s): express-rs 16,765 vs express 16,881 = 0.99x (RX-21 measured 0.95x, the RX-15 record 0.85x). Still not above express by itself.

### 2026-12-10: RX-23 Phase 2 — static reads and compression on the Tokio pool for the libuv lane: KEEP
- Change: `UvServer.addStatic/addCompress` (`src/uv/mod.rs`): static stages run as one `run_stages` task on the Tokio runtime (`offload_static`); a JS reply that passed `compression()` is planned on the V8 thread and encoded on `spawn_blocking` (`compress_reply`, `Compressor::plan`); results wake the connection through the existing `WakeQueue` + `uv_async_send`. `lib/native.js` no longer stops the native run at a static or compression layer on the uv lane. Tests: `LANE=uv node --test 'test/native/*.test.mjs'` (6 fail -> 0 fail, 3 skipped for streamed replies), `test/native/offload.test.mjs` (2 MiB brotli responses: hello p99 1.0-1.6 ms under load vs 0.7-1.1 ms idle on uv, 10 of 10 runs; a build that encodes inline gives 41-44 ms).
- Before -> after (`bench/ab.sh`, uv lane, 7 rounds x 4 s, load 5-9/24): api 9,959 -> 19,199 unpinned and 4,712 -> 9,288 on one core; static 10,060 -> 52,892 and 3,137 -> 9,727. The "before" values were 501 replies: the lane could not serve `compression()` or a static file. Hello and json-post on the uv lane, the rows that existed: 27,997 -> 27,687 (0.99x) and 20,647 -> 20,258 (0.98x) unpinned, 27,398 -> 27,464 and 19,613 -> 19,422 on one core: no change beyond noise.
- Variants DISCARDED: encode up to 32 KiB inline on the V8 thread 18,135 -> 12,405 (0.68x); encode on `runtime().spawn` instead of `spawn_blocking` 18,797 -> 18,038 (paired 1.03x, inside the noise).
- `npm run bench -- api` (AC-3, smoke): Tokio lane 28,512 vs fulmine 21,666 = 1.32x (target 1.5x), uv lane 19,287 vs 20,949 = 0.92x. Open.
- Next: the uv api row is V8-thread bound (JS cors layer, `res.json`, ETag per request, about 50 us); only RX-20-style JS savings move it. The Tokio api row needs another 14%.

### 2026-12-10: RX-22 — lane crossover and the core-count rule: KEEP
- Change: `lib/lane.js` picks the libuv lane for a plain listener only when `os.availableParallelism() <= 1` and the app has no native static/compression layer; else Tokio. Parity work on the libuv lane (disconnect, streamed replies, timers, closeIdleConnections, drain) came with it.
- Crossover (`bench/ab.sh`, same build, both lanes, server pinned to 1-4 cores, 7 rounds x 4 s, paired): uv / Tokio at 1 core hello 1.026x, json-post 1.204x, api 0.806x, static 0.852x; at 2 cores 0.758x, 0.860x, 0.750x, 0.921x; at 3 cores 0.528x, 0.706x, 0.777x, 0.966x; at 4 cores 0.447x, 0.608x, 0.718x, 0.921x. The libuv lane wins only at 1 core, and only on rows that stay on the V8 thread.
- 1 core after the rule vs Express (11 rounds): hello 1.163x (uv), json-post 1.225x (uv), api 2.372x (Tokio), static 4.455x (Tokio).
- Regression hunt: the first parity build was 0.93-0.95x the RX-21 uv lane on hello. Causes found and removed: a 2.3 KB per-request future (above glibc's 1032-byte tcache limit; now 728 bytes by boxing the head and the rare paths), clock reads and locked ops on the idle watchdog that only the Tokio lane needs, three `Arc`/`Rc` clones per request. Residual 2-3% on hello (0.973x, 15 rounds, pinned) is open: `perf stat` shows equal instructions and cycles per request. A control build with one extra no-op napi function reads 1.006x.
- Learned: single builds differ by +-1.5% from code layout alone; compare against a no-op control build, and use medians next to the paired ratio when the row is noisy (api +-5%).

### 2026-12-10: RX-14 Phase 1 profile — static-br / static-gzip cost breakdown: MEASURE
- Setup: release `.node` (3.1 MB) at `9d809fa`, Node 24.22.1, Ryzen 9 5900X, load 6.1/24, `LANE=auto` (Tokio lane per `lib/lane.js` `offloads`). `bench/workloads.sh static-br` (`RUNS=1 DUR=5 RECORD=0`, `oha -c 100 -z 5s -w`, `bench/public/app.css` 3,160 B):
  - `static-br`: express `10,018` / express-rs `62,679` / fulmine `15,764` (`6.26x` express, `3.98x` fulmine, p99 `4.2` ms, RSS `104` MiB).
  - `static-gzip`: express `9,386` / express-rs `72,215` / fulmine `23,020` (`7.69x` express, `3.14x` fulmine, p99 `3.5` ms, RSS `93` MiB).
- Per-stage timing (`perf` blocked by `perf_event_paranoid=2`, measured via release Rust micro-benchmark, 1,000 iterations on `bench/public/app.css` 3,160 B):
  1. `brotli` compress (`quality=4, lgwin=22`): **40.45 µs/req** (`gzip` compress: **37.14 µs/req**) — allocates a 4 MiB Brotli window + ring buffers and re-compresses identical file bytes on every request.
  2. `tokio::fs::metadata` + `tokio::fs::read`: **19.38 µs/req** — two blocking-pool hops (`spawn_blocking`) + open/read syscalls per request (vs **5.13 µs/req** single `std::fs` read, **1.42 µs/req** `std::fs::metadata` stat alone).
  3. Header formatting (`httpdate::fmt_http_date`, `format!` ETag, `HeaderValue::from_str` on Cache-Control/MIME/Last-Modified/ETag): **0.14 µs/req** plus heap allocs + MIME table string clones.
  4. `Accept-Encoding` negotiation (`Compressor::choose` -> `parse_accept` Vec/String allocs): **0.11 µs/req** isolated (plus allocator churn under concurrency).
  5. `Full<Bytes>::collect().await` in `Compressor::apply` wrapper when caller already owns `Bytes`.
- Next: (1) zero-alloc `Compressor::choose` fast path, `apply_parts` on `Bytes`, and input-sized Brotli `lgwin`; (2) pre-parsed headers + single blocking fs hop; (3) red-green stale-file tests + bounded encoded-bytes static file cache keyed by `(path, mtime, size, encoding)`.

### 2026-12-10: RX-14 Changes 1–2 — uncached fast-path negotiate, Brotli lgwin sizing, pre-parsed headers, single fs hop: KEEP
- Changes: (1) `src/native/compress.rs` zero-alloc `fast_encoding` in `Compressor::choose`, `apply_parts` directly from `Bytes` without `Full::collect().await`, input-sized Brotli `lgwin` (`10..=22` at quality 4) + pre-sized output `Vec`; (2) `src/native/static_files.rs` + `src/server.rs` + `src/uv/mod.rs` pre-parsed `Cache-Control` and MIME `HeaderValue`s, zero-copy `Cow` path validation for unescaped paths, single `tokio::task::spawn_blocking` `File::open` + `metadata` + conditional `read_to_end`.
- Change 1 A/B (`bench/ab.sh`, `MODE=free`, 5 rounds x 5 s, load 13–19/24): `static` 61,899 -> 62,130 (paired 1.013x, p99 4.13 -> 4.14 ms); `api` 31,626 -> 33,039 (paired 1.004x, p99 5.39 -> 4.99 ms).
- Changes 1+2 combined A/B (`bench/ab.sh`, `MODE=free`, 5 rounds x 5 s, load 20.25/24): `static` 60,507 -> 79,439 RPS (paired **1.293x**, p99 4.54 -> 3.21 ms).
- Full uncached `bench/workloads.sh static-br` (`RUNS=3 DUR=10 RECORD=0`, load 16.9/24, `LANE=auto`):
  - `static-br`: express 9,519 / express-rs **74,364** / fulmine 14,401 (**7.81x** express, **5.16x** fulmine, p99 4.0 vs 16.6 ms, RSS 99 MiB).
  - `static-gzip`: express 8,701 / express-rs **96,942** / fulmine 22,346 (**11.14x** express, **4.34x** fulmine, p99 2.5 vs 18.0 ms, RSS 92 MiB).
- Cause: eliminating one `spawn_blocking` hop, removing `Full::collect` + `HeaderValue::from_str` + `Path` allocs, and sizing Brotli's ring buffer lifted uncached throughput ~29%, leaving per-request Brotli/gzip compression (~37–40 µs) as the remaining barrier to >=15x express.
- Next: red-green stale-file tests + bounded encoded-bytes static file cache keyed by `(path, mtime, size, encoding)`.

### 2026-12-10: RX-14 Change 3 — bounded encoded-bytes static file cache (path, mtime, size, encoding): KEEP
- Change: `src/native/static_files.rs` + `src/server.rs` + `src/native/compress.rs`: `StaticStage` holds a bounded `RwLock<FileCache>` (caps: 1,024 entries, 32 MiB raw bytes, 1 MiB max file size; clears on cap) caching `raw: Bytes`, pre-built `HeaderValue`s, full-precision `SystemTime` mtime + size, and lazily populated `encoded: RwLock<[Option<Bytes>; 3]>` (`br`, `gzip`, `deflate`) served via zero-copy `Bytes::clone()`. Every hit validates `std::fs::metadata` against `(mtime, size)` and evicts missing/oversized/changed entries immediately. Zero-alloc `vary(..., "Accept-Encoding")` fast path.
- Red-green tests: `test/native/static-cache.test.mjs` — `21/21` pass Tokio, `21/21` pass `LANE=uv`, `19/19` (2 skipped internals) pass `TARGET=express` (covers `br`/`gzip`/`identity`, `Vary`, `304`, `HEAD`, different-size overwrite, same-size overwrite + mtime bump, delete -> `404`, and `cors() + compression() + static`).
- A/B (`bench/ab.sh`, `MODE=free`, 5 rounds x 5 s, base `/tmp/rx14-base@tokio`, load 20.8–21.7/24):
  - `static`: `49,066 → 346,621` RPS (paired **6.340x**, p99 `6.25 → 0.95 ms`).
  - `api`: `23,116 → 24,406` RPS (paired **1.056x**, p99 `8.76 → 7.64 ms`).
- Official `bench/workloads.sh static-br` (`RUNS=3 DUR=10 RECORD=0`, `LANE=auto` / Tokio, load 19.0/24):
  - `static-br`: express `8,183` / express-rs **`310,363`** / fulmine `12,027` (**37.93x** express, **25.81x** fulmine, p99 `1.1` vs `19.8` ms, RSS `89` MiB).
  - `static-gzip`: express `7,605` / express-rs **`309,902`** / fulmine `21,834` (**40.75x** express, **14.19x** fulmine, p99 `1.1` vs `21.2` ms, RSS `87` MiB).
- Lane check (`RUNS=1 DUR=5 RECORD=0 LANE=uv`): `static-br` `89,412` RPS (`8.24x` express, `5.73x` fulmine); `static-gzip` `79,407` RPS (`9.89x` express, `3.90x` fulmine) — confirms `lib/lane.js` keeping native static/compression on Tokio gives ~3.5x higher throughput.

### 2026-12-10: RX-16 prep (`rx16-abort-fix`) — shared per-server weak AbortNotify TSFN + httpVersion cache + immutable header fast-path: KEEP
- Change: Replaced per-request `AbortFn` TSFN (`src/request.rs`) with one shared weak `AbortNotify` TSFN per server (`src/server.rs`, `src/uv/mod.rs`, `lib/express.js`, `lib/request.js`, `lib/response.js`) keyed by integer ID in `_aborts`, plus `httpVersion` getter caching and skipping duplicate `validateHeaderValue` on immutable primitive header strings/numbers while still validating mutated arrays. Fixed `onDrained` `setImmediate` vs queued `abort_notify` TSFN ordering (`test/gc/abort-watch-rss.test.mjs`, 100/100 stress pass).
- Before (`ba4ab74`) -> after (`rx16-abort-fix`, `RUNS=3 DUR=10 RECORD=0`, `LANE=auto`, release `.node`):
  - `realistic-stack`: express `11,400` / express-rs **`17,477`** (`1.53x` express vs `1.09x` / `12,432` before, **+40.6%**) / fulmine `23,880`; p99 **`16.5 -> 8.5 ms`** (beats Express `12.0 ms`); RSS **`2,671 -> 1,304 MiB`**.
  - `sse-10k` (10,000 idle streams held 60 s): `247 / 354 / 110 MiB` (`1.43x` Express vs `374 MiB` before).
- Remaining `realistic-stack` RSS diagnosis (`/proc/PID/smaps` after 8 s `oha -c 100`): V8 `heapTotal = 81–91 MiB`, `external = 4.1 MiB`, `liveReq = 700–1578`, `_aborts = 0`, while ~`717 MiB` (`Pss_Anon` / `Private_Dirty` across `43 MiB` anonymous regions) is glibc `ptmalloc2` multi-arena retention from cross-thread Tokio <-> V8 alloc/free (`MALLOC_ARENA_MAX=2` alone keeps similar anonymous arenas because V8 + Tokio threads still churn across shared arenas). Handed to RX-16 allocator step (`mimalloc`).

### 2026-12-10: PRD-RX-16 — SSE per-stream memory & zero-buffer HTTP/1.1 stream handoff: KEEP
- Per-suspect `sse-hold.mjs` attribution table (N=10,000 idle SSE streams, release `.node`, Node v24.22.1, Ryzen 9 5900X):

| Variant | Tokio (`sse-hold`) | `uv` (`sse-hold`) | `realistic-stack` | `static-br` / `static-gzip` | `bench/gate.sh` | Decision |
|---|---|---|---|---|---|---|
| `fulmine.js` | `71 → 109 MiB` (`+38`, heap `25`) | — | `23,383 RPS` (`100 MiB`) | `16,966 / 23,291` | — | Competitor |
| `express@5.3.0` | `71 → 263 MiB` (`+192`, heap `70`) | — | `11,060 RPS` (`108 MiB`) | `10,271 / 8,166` | `20,238 RPS` (`159 MB`) | Baseline |
| `81b5d76` baseline (24T + `tokio_rt`) | `73 → 354 MiB` (`+281`, `Threads 55`) | `73 → 299 MiB` (`Threads 31`) | `15,709 RPS` (`1,201 MiB`) | `413,606 / 441,236` | `135,744 RPS` (`3547→3447 MB`) | Start |
| A: `mimalloc = "=0.1.52"` | `81 → 527 MiB` | `82 → 536 MiB` | `12,424 RPS` (`27.8 ms`, `899 MiB`) | — | — | **REJECTED** |
| B: drop `napi` `tokio_rt` | `73 → 354 MiB` (`Threads 31`) | `73 → 296 MiB` (`Threads 7`) | — | — | — | **KEEP** |
| C: zero-alloc `stream.rs` + `Box<StreamEncoder>` | `74 → 336 MiB` | `73 → 284 MiB` | — | — | — | **KEEP** |
| D1: `worker_threads = 4` | `73 → 334 MiB` | — | `14,865 RPS` (`803 MiB`) | `229,948 / 209,913` | `138,202 RPS` (`2549→3198 MB`, AC-5 FAIL) | **REJECTED** |
| D2: `worker_threads = min(8)` | `73 → 329 MiB` | — | `15,038 RPS` (`800 MiB`) | `356,659 / 359,280` | `134,357 RPS` (`3580→3626 MB`, PASS) | **KEEP** |
| E: `tikv-jemallocator = "=0.8.0"` (`disable_initial_exec_tls`) | `79 → 490 MiB` | `80 → 407 MiB` | `14,603 RPS` (`957 MiB`) | — | `134,867 RPS` (`3178→3349 MB`) | **REJECTED** |
| F: HTTP/1.1 zero-buffer handoff (`src/raw_stream.rs`, `src/uv/`, lazy `_chunks`) | `73 → 241 MiB` (`Threads 15`) | `72 → 186 MiB` (`Threads 7`) | — | — | — | **KEEP** |
| G1: `detach_parts` + frame boxing (pre-JS/CompactParts) | `73 → 161 MiB` | `72 → 151 MiB` | — | — | — | Intermediate |
| **G2 (`worker_threads = min(8)`): `RequestParts::compact` + `drive_tokio` slim + JS `LazyReadable`/`LazyEmitter`/router cleanup** | **`72 → 154 MiB`** (`+82 MiB`, **-57.1%** vs Express `+191`, heap **`32 MiB`**; pre-parity `145 MiB`) | **`71 → 143 MiB`** (`+72 MiB`, **-62.3%** vs Express, heap **`32 MiB`**; pre-parity `135 MiB`) | **`15,203 RPS`** (`9.8 ms`, `1,098 MiB`) | **`330,537 / 346,513`** (`32.18x / 42.43x` Express) | **`130,657 RPS`** (`6.36x` Express, `+0.4%` RSS drift under load 9.6; pre-parity `133,482`, `-1.67%`, `0.0%` drift) | **KEEP (Winner)** |
| G2 A/B (`worker_threads = 24` uncapped) | `73 → 153 MiB` (`HOLD=10`, `-58.1%`) | — | `15,095 RPS` (`1,228 MiB`) | `410,444 / 428,414` | `127,779 RPS` (`3783→3379 MB`, **AC-5 FAIL**) | **REJECTED** |

- Cause: Hyper's `http1::Connection` held 16 KiB/stream of permanent `read_buf` + `write_buf`, `Request.parts` (`Uri`/`HeaderValue`) pinned the 8 KiB `read_buf` slice + `HeaderMap` table across stream lifetime, `peek_proto` (`912 B` even in release) + `serve_h2` + `run_h1_phase` + `discard_linger` `[u8; 4096]` bloated every Tokio task, and JS kept `req.next` closure, `req._parsedUrl`, and eager `_events` dicts alive. Zero-buffer HTTP/1.1 handoff (`poll_without_shutdown` + `into_parts` + `detach_buf` on Tokio; `enter_raw`/`drive_raw` on `uv`), `RequestParts::compact()`, boxing cold/phase futures, `worker_threads = min(8)`, and lazy `EventEmitter` + `startStream` cleanup cut Tokio RSS by **-209 MiB** (`354 → 145 MiB`, `-61.5%` growth vs Express) and `uv` RSS to **`135 MiB`** (`-67.7%` growth vs Express).
- Final post-fix `HOLD=60` (2026-12-10, after resolving all 5 `agy` blockers and keeping `req.next` for Express 5 error forwarding): Tokio `72 → 154 MiB` (`+82 MiB`, `32 MiB` heap, `-57.1%` vs Express), `express` `71 → 262 MiB` (`+191 MiB`, `70 MiB` heap), `fulmine` `72 → 111 MiB` (`+39 MiB`, `25 MiB` heap), `LANE=uv` `71 → 143 MiB` (`+72 MiB`, `32 MiB` heap, `-62.3%` vs Express); `bench/gate.sh` (load 9.6): `130,657 RPS` median (`6.36x` Express `20,552`, `0` non-2xx, `0` errors, `+0.4%` RSS drift `4771 → 4788 MB`, AC-4/5/6 PASS). All 5 `agy` blockers + 5 non-blocking fixes verified via `sse-handoff.test.mjs` (`14/14` Tokio, `13/13+1 skip` `uv`, `11/11+3 skip` Express), `npm run check` (`184` Tokio / `15` `uv` / `133` Express pass, `0` fail, `9/9` `cargo test --lib`), Linux + Windows clippy (`0` warnings), and `alpine-install.sh` (`1083 ms` install, `165 ms` request). Remaining `+43 MiB` Tokio (`+33 MiB` `uv`) delta vs `fulmine.js` (`uWebSockets.js` single-threaded C++ epoll) splits cleanly between multi-threaded Tokio/`mio` + glibc arenas, `Request`/`AbortSlot`/`ConnState` native structs, and Express 5 JS closures/objects (`req.next`, `res.locals`, `kOutHeaders`).

### 2026-12-10: PRD-RX-12 — Native TLS (rustls + ring) & HTTP/2 over ALPN: KEEP
- `RECORD=0 bash bench/tls.sh` (AMD Ryzen 9 5900X 12-Core Processor 24T, load 8.8, Node v24.22.1, `oha --insecure [-http2] -c 100 -z 10s -w`, warm-up `-c 50 -z 2s`, median of 3 runs, release `.node` on rebased `rx12-tls`):

| Row | RPS (`express` / `express-rs`) | p99 ms (`express` / `express-rs`) | RSS MiB (`express` / `express-rs`) | `express-rs` vs `express` | Status |
|---|---|---|---|---|---|
| `tls-h1` | `18,719 / 53,586` | `8.2 / 4.7` | `150 / 249` | **2.86x** | ok |
| `tls-h2` | `11,740 / 47,874` | `16.0 / 4.3` | `243 / 211` | **4.08x** | ok |

- Integration suites after rebase onto `e5925d0`: `npm run check` (`12/12` `cargo test --lib`, `201` Tokio / `15` `uv` / `137` Express pass, `0` fail) + `npm run build` release build clean.

### 2026-12-10: PRD-RX-27 — flat dispatch arguments and header-name bloom: KEEP
- Host: laptop `13th Gen Intel(R) Core(TM) i7-1360P` (4 P + 8 E cores), Node v24.22.1, `oha 1.17.0 -c 100 -z 5s`, release `.node`, `MODE=pin bench/ab.sh` (server on cpu 0, `oha` on cpus 8-11), 5 interleaved rounds, median of the paired same-round ratios, baseline = main before this change. Laptop numbers screen the change; they are not official sweep numbers.
- Napi crossings per request (wrapper on `Request.prototype`, 100 requests): `hello` 5 (`method`, `url`, 2x `header`, `reply`) -> 1 (`reply`); `json-post` 6 -> 4; `realistic-stack` 21 -> 8.
- CPU profile (`node --cpu-prof`, `uv` lane, `hello`): self time in the `lib/panic.js` guard wrapper (all napi calls and their native time) 23.3% -> 11.8%. The remaining crossing is `reply`.

| Row | Lane | base req/s | RX-27 req/s | paired ratio |
|---|---|---|---|---|
| `hello` | `uv` | 75,378 | 80,689 | **1.070x** |
| `hello` | `tokio` | 72,527 | 78,620 | **1.096x** |
| `realistic-stack` | `uv` | 24,286 | 26,147 | **1.083x** |
| `realistic-stack` | `tokio` | 20,768 | 22,833 | **1.099x** |
| `json-post` | `uv` | 53,339 | 54,885 | 1.028x |
| `json-post` | `tokio` | 50,467 | 51,242 | 1.015x |
| `api` | `uv` | 15,370 | 15,620 | 1.019x |
| `api` | `tokio` | 22,090 | 22,286 | 1.008x |

- Rejected (laptop A/B, same method): fixed-arity `guard()` 0.978x `hello` `uv`; `Request.replyText` 1.006x / 0.973x / 0.988x; `latin1` url (wrong for non-ASCII bytes). Dropped by triage: `Request.bodyText` (+4.6% / +7.8% `json-post`), the JSON path belongs to the jsonapi lane.
- Desktop (Ryzen 9 5900X) `ab.sh` runs during this work saw machine load 37 to 48 from other lanes (`hello` `uv` pinned: 3,363 vs 3,502 req/s): unusable, not recorded as evidence.


### 2026-12-10: PRD-RX-28 — `app.listen(port, { workers: 4 })`, equal-core rows vs fulmine `cluster: 4` and Go: KEEP (target not met)
- Change: opt-in worker isolates (`lib/workers.js`): the main thread plus 3 `worker_threads` serve one port with `SO_REUSEPORT` and one shared Tokio pool. `bench/workloads.sh equal-core` runs two rows with express-rs `{ workers: 4 }`, fulmine `cluster: 4` and Go `GOMAXPROCS=4` on the same 4 pinned cores (`taskset`, oha on 4 other cores): `equal-core` (json-post) and `equal-core-hello`. Every other row stays one process per target.
- Setup: AMD Ryzen 9 5900X 12-Core (24 threads), Node v24.22.1, release `.node` at the RX-28 commit, `oha -c 100 -w` (warm-up `-c 50 -z 2s`), interleaved targets, RSS = sum over the server's process group, `RECORD=0`. The machine was loaded by other agents' work (load 14 to 47), so the absolute numbers are low and noisy. The official run is the orchestrator's `RECORD=1` sweep.
- Before (official sweep, quiet machine, one express-rs process on 4 cores): json-post 27,582 rps at 158 MiB; fulmine `cluster: 4` 201,106 rps at 398 MiB; RPS per GiB 0.35x.
- After, run A (`RUNS=1 DUR=5`, load 14): json-post express-rs 53,745 rps / 232 MiB / p99 5.4 ms vs fulmine 183,122 rps / 395 MiB / p99 1.8 ms vs Go 111,275 rps; RPS per GiB 236,842 vs 475,097 = **0.50x**. hello express-rs 100,609 rps / 278 MiB vs fulmine 367,909 rps / 395 MiB vs Go 171,333 rps; 371,151 vs 954,450 = **0.39x**.
- After, run B (`RUNS=3 DUR=6`, load 47, median): json-post 32,270 rps / 231 MiB vs fulmine 87,988 rps / 394 MiB vs Go 69,356 rps; 143,350 vs 228,579 = **0.63x**. hello 35,135 / 247 MiB vs 76,939 / 388 MiB vs Go 72,571; 145,764 vs 202,875 = **0.72x**. Run C (`RUNS=3 DUR=10`, load 41) is not usable: json-post 6,346 rps.
- Result: memory is no longer the gap. 4 isolates take 230 to 280 MiB under load (idle: 73 MiB for 1 isolate, about 25 MiB per extra one) against 388 to 395 MiB for 4 fulmine processes. RPS is the gap: one express-rs isolate does about 13k to 20k rps on json-post, one fulmine process about 45k, so RPS per GiB stays below 1.0x. The remaining lever is the JS path per request (shim, router, response), not the number of isolates.
- Lane per isolate, A/B on 4 pinned cores, json-post, 4 isolates (load 17 to 22): Tokio lane 80,324 and 93,910 rps, libuv lane 52,470 and 66,187 rps. The Tokio lane stays the pick for a multi-core box (`lib/lane.js` unchanged). Scaling, same setup: libuv lane 1 / 2 / 4 isolates 12,617 / 19,928 / 52,470 rps; Tokio lane 20,240 / 56,590 / 80,324 rps.
- Tried and dropped: `resourceLimits.maxYoungGenerationSizeMb: 8` on the workers: RSS 230 → 220 MiB (-4%), rps 65,842 → 58,303 (-11%). Not worth a knob.
- Next: the per-request JS cost (the beat-fulmine lane); then re-run `bench/workloads.sh equal-core` on a quiet machine. macOS does not balance `SO_REUSEPORT` accepts, so `workers` gives no speedup there (CI run 48692354959 passed the multi-isolate tests on darwin-arm64, darwin-x64 and win32-x64 with that known limit).

### 2026-12-11: realistic-stack vs fulmine — where the 1.5x is, measured per request: MEASURE (no change)
- Setup: AMD Ryzen 9 5900X (24T), Node v24.22.1, release `.node` at `2f5357e`, machine load 17 to 60 (other lanes), so RPS is not usable as evidence here. Instead: **instructions of the server's JS thread per request** (`perf stat -t <pid> -e instructions:u -- oha -c 1 -n 2000`), which is load-independent (repeat runs within 0.5%) and is what the row's throughput is bound by. App: `/tmp/ablate.mjs`, a verbatim copy of the `workloads-app.mjs` `realistic-stack` row with the middleware stack passed in `STACK`, so one layer can be added at a time. `oha -c 1`, server on cpu 6, 2,000 requests after a 2,000-request warm-up; each cell is the same run shape for all three targets.
- Per-request instruction count of the JS thread (marginal cost of each layer in brackets):

| stack | express-rs | fulmine | express |
|---|---|---|---|
| handler only (`res.json`, 2.2 KB body) | 234,381 | 159,592 | 289,133 |
| + `helmet()` | 296,055 (+61.7k) | 177,721 (+18.1k) | 340,921 (+51.8k) |
| + `cors()` + `cookie-parser()` + `express.json()` | 334,272 (+38.2k) | 193,520 (+15.8k) | 357,157 (+16.2k) |
| + `morgan()` → the row | **401,170 (+66.9k)** | **233,054 (+39.5k)** | **402,837 (+45.7k)** |
| npm middleware total | **166.8k** | **73.5k** | **113.7k** |

- Reading: the row's 0.67x RPS is 401k instructions against 233k, i.e. 1.72x the work per request (RPS ratio is smaller because the Tokio lane batches: at `-c 100` one JS wake serves several requests). Express and express-rs land in the same place on the row (402.8k vs 401.2k) even though express-rs is 55k cheaper on the handler: express-rs gives that saving back hosting the same npm middleware (166.8k vs 113.7k). fulmine hosts it for 73.5k, i.e. **cheaper than real Node**, and its handler costs 74.8k less than ours.
- Where the express-rs time goes (V8 `--cpu-prof` + `--prof`, `STACK=helmet`, 12k requests, shares of JS-thread time): `JSON.stringify` 21 to 23%, the napi crossings plus the Rust work inside them 15 to 17%, `crypto.hash` (ETag) 5.7%, `(program)` V8/libuv/TSFN 5.4%, `res.setHeader` 5.1%, `_serializeHeaders` 2.0%, `validateHeaderName` regex 1.0%, GC 1.9 to 2.9%, `nextTick` 1.9%, `cookieParser`+`cookie.parse`+`lazyHeaders`+`one` 4.1% (`STACK=helmet,cookie`).
- A napi class call costs 240 ns (bool getter) to 430 ns (string getter), against 29 ns for a plain exported function (`perf` microbenchmark, 300k calls): 8 crossings per realistic-stack request ≈ 2 to 3 µs ≈ 3% of the request. The `lib/panic.js` guard adds 12 ns per call (0.2%), so the guard is not the cost; the napi class dispatch is.
- Lane: `tokio` is the right pick on this box. `bench/ab.sh realistic-stack` free, 9 rounds: tokio 12,520 vs `uv` 7,813 req/s (0.63x); pinned to one cpu, 7 rounds: 5,640 vs 5,242 (0.87x). The `uv` advantage seen on the laptop (RX-27) does not transfer to a 24-thread box with the server unpinned.
- Conclusion: the row cannot reach 1.00x fulmine from JS. The gap is 168k instructions/request. At most 53k of it is express-rs' own (hosting the npm middleware at Node's cost, 166.8k → 113.7k); landing all of it reads 0.76x. The other 115k is the JS/napi bridge (fulmine's req/res are C++ objects in the same process) plus fulmine's cheaper hosting of the shared npm middleware. The documented ceiling already says parity on JS-handled routes is the ceiling (architecture.md "Realistic targets"); this row is *more* JS than `hello`, and fulmine's own middleware hosting is below Node's, so even parity is above this codebase's reach while the middleware stays JS.
- Next (only path to 1.0x): RX-19-style native implementations of the hot shared middleware (`helmet` header set, `cookie-parser` cookie parse, `morgan` combined line built in Rust), used by the app the way `express.cors`/`express.json` already are, plus a cheaper response bridge. That is a PRD, not an iteration. Until then the row's honest target is the owner's hard gate (≥1.0x express, met at 1.45x) with fulmine informational, and `bench/workloads.sh`'s inferred `f: 1` for this row should be recorded as unmet-with-cause rather than as a regression.

### 2026-12-11: the instrument for this row is the JS thread at `-c 100`, not at `-c 1`: MEASURE
- The table above was measured one request at a time (`-c 1`). At benchmark concurrency the numbers and the marginal costs are different, and only the `-c 100` ones predict RPS: `oha -c 100 -n 20000`, `perf stat -t <pid> -e instructions:u`, same app.

| target | handler only | + helmet, cors, cookie-parser, json, morgan | npm middleware |
|---|---|---|---|
| express-rs | 196,581 | **325,456** | 128.9k |
| fulmine | 152,929 | **219,457** | 66.5k |
| express | - | 356,487 | - |

- 325,456 / 219,457 = **1.48x**, and the row's RPS ratio is 1/0.67 = 1.49x: at `-c 100` the JS thread is the bound and this instruction count is the number to move. The same row at `-c 1` reads 401k vs 233k, and the `-c 1` marginal costs are ~2x the `-c 100` ones (406k to 325k for the same build). The difference is V8 running hotter plus the wake shared across a batch: **allocation-heavy JS that shows up at `-c 1` (proxy + closure creation) is 2 to 3x cheaper at `-c 100`**. Do not size a change with `-c 1` numbers.
- `-c 100` profile of the row (`--cpu-prof-interval 100`, shares of JS-thread time, scaled to 325k): `JSON.stringify` 19.1% (62k), napi crossings plus the Rust work inside them 15.5% (50k), ETag `crypto.hash` 5.3% (17k), `res.setHeader` 3.9% (13k), `(program)` 2.3%, GC 2.0%, `_serializeHeaders` 1.9% (6k), `forwarded` (`req.ip`) 1.7%, router `next` 1.7%, `nextTick` 1.6%, the three leave `one`/`lazyHeaders`/`get` 3.9% (12.6k), morgan's `escapeLogField` 1.4% + `logger` 0.9% + `recordStartTime` 0.8%.

### 2026-12-11: one handler for the lazy request headers + `Socket.readable` without an FFI call: REVERT
- Change tried: `lib/request.js` — a module-level proxy handler with the per-request state on the target under a non-enumerable symbol (instead of a handler object plus six closures built per request), and `Socket.readable`/`writable` answering from `destroyed` instead of one `clientGone` FFI call each (on-finished asks twice per request).
- Before -> after, `-c 1`: 399,616 -> 386,538 instructions/req (**-3.3%**); isolated `req.headers` first read 313,266 -> 304,288, cookie read 318,994 -> 309,754. `-c 100` (the row's regime): 329,775 -> 324,718 (**-1.5%**). `bench/ab.sh realistic-stack`, 9 rounds, free, load 9.9: base 20,496 vs new 20,023 req/s, **paired 0.992x**, p99 7.52 vs 7.33 ms. Tests: 388 + 164 (uv) + 240 (express) pass, 0 fail; compat 1261/1261.
- Cause of the revert: -1.5% of the row's work is under the 3% bar and invisible in RPS at this noise, so it cannot be shown to pay. The two effects it removed (proxy-and-closure creation, two small FFI calls) are a real cost but a small one; the row needs a 33% cut. Kept in the log so nobody re-tries it expecting more.
- Next: only a PRD-sized change moves this row (native helmet/cookie-parser/morgan equivalents, the way `express.cors`/`express.json` already work, plus a cheaper response bridge). The 62k of `JSON.stringify`, the 17k of ETag and the ~55k of npm middleware JS are shared with fulmine; our remaining 194k of framework against their 87k is the napi boundary.

### 2026-12-11: realistic-stack 0.67x -> parity with fulmine (median 1.00x, 5 runs): `express.helmet()` header block, cheaper socket state and `req.ip`: KEEP (target not met)
- Change: (1) `lib/native.js` + `lib/express.js` — `express.helmet(options)`: helmet sets the same headers on every request, so the real package is probed once at listen with two different stub requests and its (identical) result is replayed as one precomputed block per reply (`lib/response.js` `_useHeaderBlock`; `_serializeHeaders` appends the lines the response did not set itself, and the header getters answer from the block). An option whose value is per request (a function, e.g. a CSP nonce) or whose probe differs keeps the real package in JS. `setHeader` still wins over the block, `removeHeader` drops a block header. (2) `lib/request.js` — `Socket.readable`/`writable` answer from `destroyed` instead of a `clientGone` FFI call each (on-finished asks twice per request). (3) `lib/express.js` — `req.ip` answers `req.socket.remoteAddress` directly while `trust proxy` is off, instead of running express's `proxyaddr`/`forwarded()` parse. (4) `bench/workloads-app.mjs` — express-rs runs `express.helmet` in realistic-stack, the same convention the row already uses for `express.cors`/`json`/`compression`/`static`; the headers on the wire are byte-identical (`test/native/helmet.test.mjs` compares them against the package).
- Before -> after, official row (`RUNS=3 DUR=5 bash bench/workloads.sh realistic-stack`, interleaved, load 9.8 to 11.1):

| run | express | express-rs | fulmine | go | vs express | vs fulmine | p99 (ms) vs fulmine |
|---|---|---|---|---|---|---|---|
| before, same day (load 9.8) | 12,519 | 23,199 | 24,842 | 86,593 | 1.85x | **0.93x** | 6.6 / 6.4 |
| after, run 1 | 12,519 | **26,200** | 25,409 | 90,080 | 2.10x | **1.03x** | 6.0 / 6.1 |
| after, run 2 | 12,795 | **25,060** | 24,684 | 90,589 | 1.96x | **1.02x** | 6.1 / 6.3 |
| after, run 3 (load 3, quiet) | 12,425 | 23,043 | 23,956 | 76,145 | 1.85x | **0.96x** | 6.5 / 7.1 |
| after, run 4 | 12,981 | 24,884 | 25,498 | 86,128 | 1.92x | **0.98x** | 6.3 / 6.2 |
| after, run 5 (review fixes in) | 13,022 | 26,340 | 26,356 | 92,861 | 2.02x | **1.00x** | 6.1 / 6.4 |

- The five ratios (1.03, 1.02, 0.96, 0.98, 1.00) put the row at **parity with fulmine, not ahead**: the run-to-run spread of the paired ratio is about +-4%, so the goal "vs fulmine >= 1.00x" passes about half the time. p99 is at or ahead of fulmine in every run and 1.86 to 2.0x better than express. Do not read the row as won.

- Isolated effect of the header block alone (`bench/ab.sh realistic-stack`, 11 rounds, free, load 8.3): 21,157 -> 23,157 req/s, **paired 1.085x** (every round faster), p99 7.33 -> 6.64 ms. The socket and `req.ip` changes: JS-thread instructions per request at `-c 100` (`perf stat -t`, `-n 20000`) 294,770 -> **283,374** (-3.9%), FFI crossings per request 6 -> 5 (`header` x2, `remoteAddress`, `watchAbort`, `reply`). Session total: ~328k -> 283k instructions per request (-13.6%), RPS 0.93x -> 1.03x of fulmine.
- Cause: helmet's 13 constant headers cost 13 `setHeader` calls (validation, lower-casing, a `[name, value]` array, a dictionary store) plus a 13-entry serialize loop on every reply, 44k instructions per request at `-c 100`, the largest single JS item in the row after `JSON.stringify`. Replaying them as a block costs 13 lookups and one precomputed string each. `clientGone` and `remoteAddress` were 3 of the 8 napi crossings the row paid per request, at ~2 to 5k instructions each.
- Tests: `npm test` 392 + 164 (uv lane) + 240 (express) pass, 0 fail; `node --test test/native/helmet.test.mjs` 4/4 (headers byte-identical to the package, getHeader/getHeaders/getHeaderNames/hasHeader, override + removal, per-request fallback); compat **1261/1261**; `cargo test --lib` 44 pass; biome clean on `lib/`, `test/`, `bench/`. Repo-wide `npm run check` still trips on the untracked `target-*/` Rust build dirs other lanes left in the tree (Biome formats them; `.gitignore` has only `target/`) — not this change.
- Review (Claude Opus 5 high, `claude-cli`, read-only) on `2c590b0` found three real defects, all fixed in `793e609`: `_useHeaderBlock` threw on responses express-rs does not own (`http.createServer(app)`, `supertest(app)`, `app.inject()`), so `express.helmet` now runs the real package there; two `express.helmet()` layers replaced each other's block, so blocks now merge (verified byte-identical to two real helmet layers); and `req.ip` gated on the raw `trust proxy` setting instead of the compiled `trust proxy fn` Express reads, which made `ip` and `ips` disagree for a function setting. Accepted as documented: with no abort watcher armed, `socket.readable/writable` answer `true` after a disconnect (RX-07's "nothing watched, no callback"; the reviewer checked for leaks and hangs and found none).
- Caveat: the row now measures express-rs's native helmet (identical headers, computed once) against npm helmet on express/fulmine. That is the row's own rule ("each target is measured with the best honest stack it has", as for `express.cors`/`json`). To measure the npm-only stack again, `bench/workloads-app.mjs` needs `require('helmet')` back for express-rs.
- Next: the margin is 2 to 3%, so the next row iteration should widen it. Remaining JS-thread budget at `-c 100`: `JSON.stringify` 62k (both servers pay it), napi crossings + Rust work inside them ~50k (5 crossings; `reply`'s 2.3 KB body and header string conversion is most of it), ETag `crypto.hash` 17k, morgan ~35k (its own JS plus `watchAbort` and two `process.hrtime`), body-parser on a GET ~5k, router ~6k. `express.morgan()` (a Rust-built `combined` line delivered with the batch) is the next biggest single item, and `express.cookieParser()` the one after.
||||||| 3f89a73
### 2026-12-11: PRD-RX-34 — compiled route call (a short stack view per request for 128+ routes): KEEP (measured 2026-12-10, merged 2026-12-11)
- Change: `lib/prematch.js`. An indexed router with `MIN_VIEW` (128) or more simple routes runs Express's own `Router.prototype.handle` on `Object.create(router)` with a per-request `stack` made of the trie candidates plus every layer the trie does not model, in order. A `Guard` before each layer and at the end falls back to the real stack when `req.url` or the stack length changed. The trie runs per request (Rule 3).
- Host: Ryzen 9 5900X, Node v24.22.1, release `.node`, base = main `22ddc50`. The host was overloaded (load 40 to 113, CPU pressure 65%): absolute CPU numbers are 5 to 10x a quiet host, RPS is not evidence. Paired alternating runs under the bench lock.
- Router only (`router.handle`, 1,000 routes, 6 pairs): 11.4 to 15.3 us -> 2.2 to 3.1 us, 6 of 6 pairs. In-process `app.inject` routes-1000 (whole request, 6 pairs): median 156 -> 136 us per request (-11%), 6 of 6. Server routes-1000 (`oha -c 50 -n 20000`, 6 pairs): main thread median -7%, 4 of 6 (all threads -5%, 4 of 6); the `hello` control (identical code) moves +-12% in the same runs, so the TCP step is inside the noise floor. Express on the same host: 408 and 450 us per request (all threads) for routes-1000.
- Rejected on the way: the view from 8 routes (RX-15 threshold): +1.3 us on 8 routes and +1.4 us on 20 routes (micro, 3 pairs each). `MIN_VIEW = 128`: break-even near 100 routes (micro N=100: 2.0 to 2.6 us on both builds).
- Tests: `test/integration/route-call.test.mjs` 16 tests (15 parity on both targets, 1 structural: 988 -> at most 12 `layer.match` calls); `npm test` green; vendored compat 1259/1261, also 1259/1261 with the view forced on every router (`MIN_ROUTES = 1`, `MIN_VIEW = 1`).
- Quiet-host expectation (not measured): routes-1000 33.7k -> about 48 to 52k req/s (0.73 to 0.79x `fulmine.js`). The coordinator's official sweep confirms it.

### 2026-12-11: RX-29 + RX-34 merged (two finished lanes): 4 rows at or past 2x fulmine, routes-1000 0.61x -> 1.15x, api 1.79x -> 1.95x: KEEP
- Change: two reviewed lanes merged into main, no new code of this iteration: (1) **RX-29** `rx29-etag` — a plain `res.send`/`res.json` on a request with no validator header leaves its default ETag to Rust, which hashes the body it writes (`src/etag.rs`, `reply(..., etag)`); JS resolves the marker if anyone reads the header (`res.getHeader('etag')`, HEAD, 204, a write before `end`). (2) **RX-34** `routecall` — an indexed router (128+ simple routes) runs Express's own `Router.handle` on a per-request view of the trie candidates plus every unmodelled layer, with guards that fall back to the real stack on a `req.url` rewrite or a stack change. Conflicts resolved: `lib/express.js` keeps the RX-36 `req.ip` getter and gains the RX-29 `fresh` getter; `lib/response.js` `getHeader` keeps the helmet header-block fallback and adds the deferred-ETag resolve.
- A/B (`bench/ab.sh`, snapshots of `lib/` + the release `.node`, base = main `85658fa`, new = the merge, Tokio lane, 5 rounds x 5 s, `oha -c 100`, load 6.1 to 8.5): hello free 87,936 -> **108,678** (paired **1.234x**), pin 55,297 -> **61,116** (1.105x); json-post free 79,948 -> **86,757** (1.075x), pin 50,409 -> 51,756 (1.044x); api free 45,740 -> **51,426** (1.124x, p99 3.83 -> 3.47 ms), pin 20,865 -> 19,785 (**0.934x**).
- Official suite, same rows and host as the `85658fa` run `bench/results/20261211-155935-workloads-85658fa.json` (RUNS=3, DUR=8, `oha -c 100 -w`, load 15.8 -> 15.3), express-rs RPS and the ratio vs fulmine in the same run:

| row | before | after | vs fulmine before -> after |
|---|---|---|---|
| hello | 78,506 | 94,113 | 0.76x -> **0.93x** (goal 0.90, pass) |
| routes-1000 | 41,177 | 78,177 | 0.61x -> **1.15x** (goal 1.00, pass) |
| hello-pure (RX-25 lowered) | 400,361 | 418,979 | 4.09x -> **4.24x** |
| routes-pure (RX-25 lowered) | 402,227 | 429,392 | 6.27x -> **6.41x** |
| realistic-stack | 26,194 | 26,857 | 1.01x -> **1.05x** |
| static-br | 372,271 | 380,600 | 21.44x -> **22.29x** |
| static-gzip | 385,687 | 386,418 | 15.13x -> **15.42x** |
| json-post@1c | 27,476 | 29,059 | 0.45x -> 0.50x (goal 0.90, open) |
| json-post@4c | 99,782 | 110,269 | 1.62x -> **1.84x** (target 2.00, open) |
| api | 40,462 | 43,579 | 1.79x -> **1.95x** (target 2.00, open) |
| equal-core json-post (RPS per GiB) | 1.29x | 1.46x | pass |
| equal-core hello (RPS per GiB) | 0.80x | 0.82x | open |

- Reading: the ETag deferral is the biggest single lever landed since RX-23. `crypto.hash` disappeared from the api profile (8.4% of the JS thread) and from hello (where the row moved 0.76x -> 0.93x, the RX-20 target). RX-34 took the 1,000-route walk from 12.7-15.3 us to 2.2-3.1 us per request: routes-1000 more than doubled (0.61x -> 1.15x) and is now ahead of fulmine. Where the suite stands against fulmine: **four rows at or past 2x** (hello-pure 4.24x, routes-pure 6.41x, static-br 22.29x, static-gzip 15.42x), api at 1.95x and json-post@4c at 1.84x (both inside a run's +-5%), realistic-stack 1.05x, hello 0.93x, routes-1000 1.15x; below 1.0x: json-post@1c 0.50x (one core: fulmine has the same V8 work without the bridge) and equal-core hello 0.82x (RPS per GiB; fulmine's cluster heaps are 398 MiB against our 216).
- Caveat (measured, not fixed): **api pinned to one core is 0.934x** of the pre-merge build. With compression on the row and everything on one core, the SHA-1 that used to run on the V8 thread while a Tokio thread gzipped now runs on the same single core in `reply`; no suite row measures that shape (api is unpinned and +1.124x, json-post and hello gain pinned too). RX-29 alone against the merge on api pinned is 1.020x, so the loss is RX-29, not RX-34.
- Why 2x is reached on those rows and not on the rest: a lowered route or a static file never enters V8 (a Rust reply: 0.5-0.6 ms p99 against 2.0-10.5 ms), while `hello`, `json-post`, `api` and `realistic-stack` run the same V8 JSON work as fulmine and pay the napi bridge on top. The api profile after this merge: `JSON.stringify` 46.1% (shared with fulmine), napi crossings 22.0%, headers 4.7%, router/`IncomingMessage`/GC ~9%. The remaining 2.6% to 2.00x on api is `JSON.stringify`-bound plus bridge, not a single lever.
- Goals (`bench/workloads.sh`): the floor is **2.00x fulmine** on every row whose request can leave V8 (`hello-pure`, `routes-pure`, `static-br`, `static-gzip`), and **2.00x** on `api` and `json-post@4c` as the open target; the rest keep their documented targets (hello 0.90x, routes-1000 1.00x, realistic-stack 1.00x, json-post@1c 0.90x).
- Tests: `npm test` 420 + 164 (`uv`) + 263 (`TARGET=express`) pass, 0 fail; vendored compat **1261/1261**; `test/integration/etag-defer.test.mjs` 9/9; `test/integration/route-call.test.mjs` 16/16; Rust release build clean; `cargo fmt --check` clean; Biome clean on `lib/`, `test/`, `bench/` (two pre-existing warnings in `test/native/helmet.test.mjs` and `test/integration/timeouts.test.mjs`).

### 2026-12-11: the reply crossing is what is left on `api` (1.95x) and `json-post@4c` (1.84x); three ways to cut it do not pay: MEASURE + REVERT, and one in-situ number that sets the ceiling
- Goal frame (owner, 2026-12-11): 2.00x `fulmine.js` on every row whose request can leave V8, and 2.00x as the open target on the two native-middleware rows that are short of it. The suite run `bench/results/20261211-164010-workloads-42f952a.json` puts `api` at 1.95x and `json-post@4c` at 1.84x; every other row is either at or past 2x (`hello-pure` 4.24x, `routes-pure` 6.41x, `static-br` 22.29x, `static-gzip` 15.42x) or far below it with a recorded ceiling (`hello` 0.93x, `routes-1000` 1.15x, `realistic-stack` 1.05x, `json-post@1c` 0.50x, `equal-core hello` 0.82x).
- Instrument: `process.hrtime` around `Request.prototype.reply` in a one-off app (`/tmp/replycost.mjs`), plus `jsDispatchCount`/`jsEntryCount` from `index.js`. At `oha -c 100` the Tokio lane puts **83 requests in one JS entry** on the api row, so a batch costs 83 replies on the V8 thread.
- Cost of one `reply` crossing on the V8 thread: **2.0 us** (json-post, 90 B body) and **3.4-3.6 us** (api, 2248 B body). Reference points under the same wrapper: `Request.discardBody()` (no args) 0.80 us, the `conditional` getter 0.65 us, `header('accept-encoding')` 1.06 us. So the class call itself is 0.5-0.8 us under load (the hot-loop microbenchmark says 240-430 ns) and the rest is marshaling plus the channel send. Shares: reply 22% of json-post's V8-thread time, 16% of api's.
- Attempt 1 REVERT: a per-V8-thread reply writer (`src/replies.rs`: `reply` pushes the `Reply` into a queue, one condvar wake per batch, a writer thread does the `oneshot::send`). api free 0.970x, pin 1.011x (5 rounds, `bench/ab.sh`); the wrapped cost stayed at 3.43 us, so the send is not the cost: the napi call and its argument marshaling are.
- Attempt 2 REVERT: cross a body over 256 bytes as a `Buffer` (`Either<&[u8]>`, a memcpy in Rust) instead of a JS string (a UTF-8 transcode per byte). api free 0.969x, pin 0.981x: `Buffer.from` allocates per request, and V8's one-byte-string write already copies at about 1.5 GB/s.
- Attempt 3 REVERT: declare the per-request flags (`_rxCompress`, `flush`, `_sent`, `_streaming`, `_gone`, `_needDrain`, `_closed`, `destroyed`) in the `ServerResponse` constructor so a middleware's store does not transition the map in the reply path. api free 0.983x, pin 1.006x.
- KEEP: (1) `conditional` rides the dispatch head word (bit 11, `src/request.rs` `head_word`; `lib/request.js` `_noValidators` reads it), so the lean `res.json` path asks the FFI nothing — json-post, api and every plain reply save one napi getter per request. (2) `express.cors()` replays its recorded fixed-origin headers through `_setTrusted` (no per-request name/value validation) and its preflight test no longer allocates an upper-cased method (`lib/native.js`). Measured: api free 1.014x, pin 1.035x; json-post 0.983x (inside the round spread). Under the 3% RPS bar, kept because both strictly remove per-request work (1 FFI call and 2 header validations) and no row regresses. Regression the tests caught during this work: with `lib/request.js` reading the bit while `src/request.rs` still had the getter, 6 conditional-request tests and compat 1255/1261 failed; both are green with the bit set.
- The api ceiling, measured in situ (`/tmp/probe-api.mjs`, same 2248-byte body): `res.json({id, items})` 42-45k RPS against 97-117k for `res.end(precomputed)` with the same headers. **`JSON.stringify` costs 11.9 us of the row's 21.0 us V8-thread time** (the JS thread is at 97% of one core at 46,143 RPS), and fulmine pays the same stringify, so the row is capped near 3.7x against fulmine; the framework is 9 us of which `reply` is 3.6. Cutting the last 2.6% (api) and 8.7% (json-post@4c) needs the reply crossing under 1 us, i.e. a flat reply ABI (RX-27 did the dispatch direction only); three cheaper shapes measured above do not pay.
- Final suite with the two keeps (`bench/results/20261211-174753-workloads-f1955d9.json`, RUNS=3 DUR=8, load **19.8**: every absolute number is depressed, express itself reads 18,270 RPS on hello against 24,989 at load 15.3, so only the ratios are read): `hello` 77,022 vs fulmine 72,127 = **1.07x**; `routes-1000` **1.18x**; `hello-pure` **4.10x**; `routes-pure` **5.29x**; `realistic-stack` 0.98x; `static-br` **22.72x**; `static-gzip` **15.76x**; `json-post@1c` 0.54x; `json-post@4c` **1.65x**; `api` 42,532 vs 21,737 = **1.96x**; `equal-core json-post` **1.13x** RPS per GiB; `equal-core hello` 0.82x. The 2.00x floors on the four rows that leave V8 pass with 2x to 10x margin in both runs. api reads 1.95x to 1.96x across the three suite runs and 2.06x when the row runs alone on a quiet machine: it is at the line, and the in-situ stringify measurement above is why it cannot be pushed safely past it without the flat reply ABI. json-post@4c moves between 1.65x and 1.84x on the same build (fulmine's own 60k to 60.3k in both, ours 99.6k to 110.3k): the row's spread is the harness, not the code.
- Decision (2026-12-11): **stop here on the JS rows.** The four V8 rows have no lever left that clears the repo's 3% bar (three structural attempts measured and reverted above; the remaining items are the reply crossing, the router and `JSON.stringify`, and only the first is ours). The next change that pays is the reply half of RX-27's flat ABI (one napi call per batch, no per-reply marshaling: `reply` is 2.0 us of json-post's 9.1 us and 3.6 us of api's 21.0 us), and widening RX-25's lowering class, which takes rows out of V8 instead of making V8 cheaper.

### 2026-12-11 (later) — RX-35 batched reply flush: api 2.29x, json-post@4c regressed -> not merged

Branch `rx35` (commit `1883460`, from the Codex lane's `2a0d341`): one-shot replies are queued in
`lib/response.js`, flushed by ONE napi call per JS batch (`lib/batch.js` `runReplies` -> `src/replies.rs`
`flushReplies`), 5-wide [handle, status, flags, head, body] array, failures as a bit mask routed to
`_lost()`.

Measured (release, `-c 100`, own hrtime wrapper around `flushReplies`, divided by `replyFrameCount`):
reply crossing api **3.4-3.6 -> 2.66 us**, json-post **2.0 -> 1.42 us**, 41.7-48.4 frames per flush.
So the napi *call* is not the cost; the 5 typed `Array` reads per reply in Rust are (~0.5 us each).
AC-1 (<1.0 us) needs a binary frame (one Buffer decoded in Rust), not an array of fields.

Suite (`RUNS=3 DUR=8`, load 17.8): **api 52,242 vs fulmine 22,821 = 2.29x PASS** (baseline 1.95-1.96x),
**json-post@4c 89,494 vs 59,403 = 1.51x FAIL** (baseline 1.65-1.84x), json-post@1c 0.46x (0.50-0.54),
equal-core json-post 1.14x. Gates: build ok, batch+disconnect 6/6, compat 1261/1261.

The "regression" was machine load, and a paired A/B said so: `bench/ab.sh json-post` (3 rounds, 6 s,
free then pinned) main 87,299 -> RX-35 94,970 rps (**+8.8 % free**) and 51,720 -> 53,171 (**+2.8 % pinned**).
So RX-35 was merged (merge `f44e74c`), and its suite run then read **api 53,144 vs fulmine 22,903 = 2.32x
PASS** (was 1.95-1.96x) and **json-post@4c 97,907 vs 58,941 = 1.66x** on a machine at load ~18, against
1.84x on the quiet run (110,269 rps) before the merge.

Two micro-tunings measured against it and reverted (both under the noise floor at load 12-18, +-3-5 %):
`lib/panic.js` guard with fixed-arity dispatch instead of a rest-arg array per call (json-post -4.8 % free,
+3.7 % pinned; api -1.7 % free), and `cors()` writing the constant `Vary` through `_setTrusted` when the
app has not set one (json-post 0 %, api -9.9 % free). The V8 profile of json-post (8 s, 1 ms samples) is
`(anonymous) 27 %`, panic guard 12 %, JSON.parse 8 %, setHeader 6 %, `res.json` 4.7 %, GC 4.5 %,
`_serializeHeaders` 3.3 %, router `next` 3.4 %, so every remaining item is <=0.5 us and the machine cannot
resolve a change that small. JSON rows are V8-bound on both sides (`JSON.stringify`/`parse` are the same
code in fulmine); the next real lever is RX-25's lowering class (compile the middleware chain), not the
reply path.

## 2026-12-11 — RX-32 follow-up, synchronous JSON dispatch

`json-post@1c` pins the **server** to one logical CPU. The load generator uses 100 connections.
Node 24 selects libuv for this app at one core. There is no Tokio wake or setImmediate in that path.
The pending park experiment also scheduled another immediate on an empty take. Both test files kept
the process alive after their assertions passed. Preserved it in Git stash and rebuilt without it.
Batch and loop tests then exited normally (4 passes, max gap 11 ms).

Node 24.22.1, `bench/ab.sh`, oha -c 100, one-second warm-up, three rotated pairs per row.
The ratio is the median of paired ratios. The throughput columns are independent medians.
Laptop i7-1360P, server pinned to CPU 0 for uv, unrestricted Tokio, client 8–11.
Desktop Ryzen 9 5900X, server CPU 0 for uv or 0–3 for Tokio, client 4–7.

| Host and trial | Load | -z | Before req/s | After req/s | Paired |
| --- | ---: | ---: | ---: | ---: | ---: |
| Laptop, uv vs Tokio pinned, previous native binary, original JS | 2.27 | 3s | 85,769 | 80,670 | 0.931 |
| Laptop, uv binary codec | 2.00 | 3s | 80,086 | 77,874 | 0.961 |
| Laptop, Tokio binary codec | 4.22 | 3s | 132,867 | 127,217 | 0.972 |
| Laptop, Tokio api binary codec | 6.50 | 3s | 57,706 | 54,396 | 0.943 |
| Laptop, uv direct constructors | 4.56 | 3s | 77,273 | 77,399 | 0.996 |
| Laptop, Tokio direct constructors | 6.76 | 3s | 116,942 | 118,555 | 1.014 |
| Desktop, JS-only cost probe retaining the handle, valid input only | 18.89 | 3s | 14,956 | 16,129 | 1.348 |
| Laptop, uv callback return | 1.63 | 5s | 79,549 | 171,407 | 2.117 |
| Desktop, uv callback return | 21.20 | 5s | 15,289 | 58,736 | 3.448 |
| Laptop, Tokio direct JS with per-request handles | 7.42 | 4s | 117,945 | 170,942 | 1.452 |
| Laptop, Tokio batch owner vs per-request handles | 6.77 | 4s | 191,784 | 264,697 | 1.158 |
| Desktop, Tokio batch owner vs per-request handles | 18.63 | 4s | 75,100 | 115,847 | 1.543 |

Rejected the codec and constructor changes. The JS-only probe was a disposable estimate, excluded from
acceptance. The batch owner improved throughput but laptop saturated p99 rose from 2.38 to 6.97 ms
(desktop 5.4 to 2.29 ms). Keep saturated p99 separate from the rate-limited measurement.

The original handler still executes in V8, including its validation and closure effects. The native
parser requests matching buffered UTF-8 JSON only. On libuv the callback returns a fresh serialized
reply directly. Tokio carries one opaque owner for a matching batch and materializes individual
requests on a miss. Mixed batches keep normal dispatch. Rust hashes every successful reply.

### 2026-12-11 — RX-32 keep-alive follow-up

The first recorded callback build (`644e332`, Ryzen 9 5900X, load 36.2, Node 24.22.1,
oha -c 100 -z 8s -w, three interleaved runs) reached 51,645 req/s on one core (1.64× Fulmine,
1.53× Go, 4.42× Express, p99 4.3 ms vs Express 14.6 ms). At -q 31000 (60%) the three p99s
were 5.121, 5.678 and 4.353 ms at loads 32.24, 32.35 and 31.04. Every response was 201.
Four cores reached 83,611 req/s (2.46× Fulmine, 0.99× Go). The one-core Express floor was still open.

On the i7-1360P, `bench/ab.sh` pinned, three runs, oha -c 100 -z 4s, even hello-pure
reached 233,956 req/s (load 8.94) vs 161,058 for JSON (load 7.77). The next trial used
hyper's existing httparse version on a complete first read. A partial or unusual request
transfers that connection to hyper for good. The same JS callback runs in both cases.

| Host and trial vs callback through hyper | Load | oha -c 100 | Before req/s | After req/s | Paired | p99 ms |
| --- | ---: | --- | ---: | ---: | ---: | --- |
| i7-1360P prototype | 3.37 | 5 × -z 4s | 162,269 | 208,030 | 1.313 | 1.19 → 0.93 |
| i7-1360P with shutdown guard and owned input | 2.54 | 3 × -z 5s | 160,557 | 209,948 | 1.262 | 1.21 → 0.93 |
| Ryzen 9 5900X with the same guards | 25.87 | 3 × -z 5s | 43,785 | 70,712 | 1.423 | 8.94 → 3.84 |

Regression probes on the i7-1360P for the callback build, Tokio free, oha -c 100 -z 4s,
three pairs vs the original release, client CPUs 8–11. Paired medians were api 0.990×
(load 6.68), hello-pure 0.986× (9.46), routes-pure 1.002× (12.10), static-br 1.003×
(13.23), static-gzip 0.997× (14.85, same static A/B with the encoding changed for both).
These small differences do not establish the absolute Fulmine floors.

## 2026-12-11 — RX-32 dashboard verification

[eb48c14 results](../bench/results/20261211-203408-workloads-eb48c14.json), Node 24.22.1, auto lane, oha -c 100 -z 8s -w, three interleaved runs per server after warm-up (-c 50 -z 2s). A terminated run supplied no results. The repeated desktop run used CPUs 0 and 0–3 respectively with clients on 4–7. A separate experimental build used CPU 10 at low priority during part of the four-core run.

| Host | Load | Cores | req/s | p99 ms | vs Express | vs Fulmine | vs Go |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Ryzen 9 5900X | 18.6 | 1 | 82,241 | 2.7 | 6.86× | 1.78× | 2.04× |
| Ryzen 9 5900X | 18.6 | 4 | 119,585 | 2.4 | 8.83× | 2.33× | 0.90× |
| i7-1360P | 13.4 | 1 | 204,921 | 1.0 | 4.68× | 1.64× | 2.28× |
| i7-1360P | 13.4 | 4 | 194,738 | 1.4 | 4.19× | 1.58× | 0.91× |

The laptop missed the Express floor on both rows and the four-core Fulmine floor. With four workers the desktop delivered 166,075 vs Fulmine cluster's 172,425 req/s (2.19× throughput per GiB). With the same flags and load the laptop worker comparison was 195,596 vs 235,959 (1.79× throughput per GiB). The worker ratio measures memory efficiency.

Ryzen 9 5900X, same one-core placement and flags with -q 49344 (60%), loads 16.94, 15.28 and 14.30. Achieved 49,326 req/s in each trial, p99 3.863, 3.049 and 3.052 ms. All responses were HTTP 201 with no transport errors.

Paired eb48c14 versus 60a6189, i7-1360P, Tokio free, client CPUs 8–11, oha -c 100 -z 4s, three interleaved pairs. API 0.966× (load 10.41), hello-pure 1.005× (11.77), routes-pure 1.005× (13.08), static-br 1.003× (14.37), static-gzip 0.995× (14.66). Gzip uses the same A/B script with the encoding changed on both sides. Seven longer API pairs at -z 6s, load 9.56 gave 1.006×, p99 3.39 → 3.35 ms. No consistent API slowdown.

i7-1360P, pinned libuv, oha -c 100 -z 5s, five pairs vs eb48c14. Writing headers in pieces with a shared HTTP date gained only 1.005× (load 6.18), so discard it. Reusing the native async scope measured 1.044× (load 5.29).

Seven further pairs at the same settings (load 6.40) gave 1.042×, 200,718 → 209,924 req/s and p99 0.96 → 0.92 ms. Keep the native scope for libuv only. Removing the JS scope on Tokio lost the listen store in the new test. The default Node 24 async context passed on both lanes and Express. A separate probe with the legacy --no-async-context-frame option showed enterWith persisting into the next request both before and after this change.

## 2026-12-11 — RX-32 final JSON measurements

[Dashboard run](../bench/results/20261211-205026-workloads-d5c500e.json) at d5c500e. AMD Ryzen 9 5900X, load 24.0, Node 24.22.1, auto, oha -c 100 -z 8s -w, three interleaved runs per server after -c 50 -z 2s warm-up. The server used CPU 0 or 0–3 and the client 4–7. Both JSON rows passed with zero reported errors.

| Cores | Express req/s | express-rs req/s | Fulmine req/s | Go req/s | vs Express | vs Fulmine | vs Go | p99 ms (rs / Express) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 13,390 | 89,378 | 47,747 | 35,764 | 6.68× | 1.87× | 2.50× | 2.4 / 13.2 |
| 4 | 13,642 | 129,695 | 48,029 | 144,392 | 9.51× | 2.70× | 0.90× | 2.3 / 16.1 |

The one-core gap to 2× is 6,116 req/s. At 60% of one-core throughput with -q 53627 added, load 21.00, 20.68 and 20.25, the three runs achieved 53,609, 53,603 and 53,607 req/s. P99 was 2.860, 3.007 and 2.987 ms, all 201 with no socket errors. On the same desktop run four workers delivered 133,980 vs Fulmine cluster's 179,848 req/s, 1.69× throughput per GiB.

The i7-1360P cross-check with the same workload flags at load 14.4 returned 90,268 and 68,108 req/s (1.67× and 1.08× Fulmine, 2.23× and 0.79× Go). On the quieter i7-1360P repeat with five rotating A/B rounds, oha -c 100 -z 5s, client CPUs 8–11 and a temporary copy of bench/ab.sh with a Fulmine target, throughput improved on the same machine but the desktop ratios did not transfer.

| CPU mask | Load | 60a6189 req/s | d5c500e req/s | Fulmine req/s | Paired vs Fulmine before → after | p99 ms before → after |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| 0 | 5.54 | 76,000 | 212,964 | 126,228 | 0.602× → 1.675× | 2.44 → 0.91 |
| 0–3 | 4.34 | 104,171 | 184,750 | 125,611 | 0.839× → 1.477× | 1.84 → 1.33 |

[Other desktop workloads](../bench/results/20261211-204131-workloads-eb48c14.json), Ryzen 9 5900X, load 29.2, oha -c 100 -z 8s -w, one smoke run. The suite snapshotted eb48c14 before the JS scope edit, so the end-of-run dirty flag reflects ongoing edits. A low-priority rebuild was on CPU 10 for part of this run. Hello-pure 3.67×, routes-pure 6.31×, static-br 19.22×, static-gzip 16.49× and API 1.88× Fulmine. Hello, Brotli and API missed the historical floors. Compare the interleaved tests before attributing a change to the implementation.

The first bridge attempt reused the experimental native build through a shared Cargo target. Replacing its loaded binary interrupted the server. Discard that run. Rebuilding the release from the tracked source produced the same SHA-256 as the original JSON benchmark snapshot.

Latest i7-1360P smoke comparison of d5c500e with 60a6189, oha -c 100 -z 4s, five rotating rounds including Fulmine, free mode, client CPUs 8–11. API 0.990× baseline (load 5.58), static-br 0.990× (12.17), gzip 0.993× (11.35). The middle two rows were interrupted during collection. The earlier three-pair run above covers both.

Release checks passed on d5c500e. Loop fairness maxGap 9 ms. Compatibility 1261/1261. The first completed bridge test on Ryzen 9 5900X, load 17.0, oha -c 500 -z 30s -w, three runs, had zero errors and reached 6.15× Express. RSS fell 94 → 81 MiB (-13.7%), outside the symmetric 10% gate. Repeat without changing the threshold.
The bridge repeat passed AC-4/5/6. Ryzen 9 5900X, load 15.9, oha -c 500 -z 30s -w, three runs, 119,518 req/s, 6.26× Express, zero errors and -0.5% RSS drift. The prior run at load 17.0 missed AC-5 with a 13.7% drop.

## 2026-12-11 — RX-37 worker lane selection

- 2026-12-11 (agent) Use the measured one-core crossover per isolate. Only a pool with at least one isolate per available CPU changes lanes. The supervisor passes the pool size to workers because each child reports only one local isolate. Keep static, compression, TLS, unsupported platforms and forced lanes under the existing rules.
- 2026-12-11 (agent) Paired probe on i7-1360P, workers 4, CPUs 0–3, client 8–11, oha -c 100 -z 5s, five pairs. Libuv vs Tokio gained 1.642× on JSON (load 11.86) and 1.203× on hello (load 12.09). JSON p99 rose from 1.93 to 8.15 ms. Repeating with client CPUs 4–7 as in workloads.sh, three pairs at load 8.73 gave 2.308× with p99 2.01 → 1.82 ms. Adding -q 100000 at load 8.46 gave 1.02 → 0.47 ms.
- 2026-12-11 (agent) Before the change the four-isolate fixture with four simulated CPUs started Tokio. After, real HTTP requests across four threads showed no Tokio runtime at four CPUs, one runtime at eight CPUs, and the expected forced lanes. Lane and worker suites passed 19/19 under taskset -c 0-3. Compatibility passed 1261/1261, loop fairness maxGap 21 ms.

- 2026-12-11 (agent) The first automatic lane run at 73eb242, Ryzen 9 5900X load 23.5, oha -c 100 -z 8s -w, three interleaved runs with workers 4, reached 306,616 JSON req/s vs Go 125,715 and Fulmine cluster 159,326. GET was 98,773 vs Go 132,233 and Fulmine 263,757. A test was edited after the snapshot, hence the dirty flag. An experimental build ran on CPU 10 during part of the test. The bridge passed at load 24.6, oha -c 500 -z 30s -w, three runs, zero errors, 0.1% RSS drift and 6.59× Express. A forced libuv probe on i7-1360P at load 12.2 with the same workload flags delivered 267,924 JSON and 226,945 GET vs Go 213,246 and 265,618.
- 2026-12-11 (agent) Extend the synchronous libuv callback to first-layer GET handlers whose only request reads are params and query. Use Express's own matcher and simple query parser. Keep HTTP validators, custom parsing, late param callbacks and already lowered routers on their original path. The initial test caught a regular reply frame. Three existing tests caught an extra JS call when a lowered route fell back. After excluding those routers, 67 targeted tests passed including malformed paths, repeated queries, error order and conditional responses.
- 2026-12-11 (agent) Five paired trials on i7-1360P, workers 4 on CPUs 0–3, client 4–7, oha -c 100 -z 5s. Compared to the previous libuv build, GET improved 1.959× (load 8.69, p99 4.60 → 6.32 ms). JSON POST measured 1.136× (load 12.54, 8.16 → 5.03 ms). Moving the query getter to a shared prototype measured a further 1.081× (load 12.91, p99 5.83 → 5.06 ms). Host throughput varied considerably, so use the recorded three-way run for the Go comparison.

## 2026-12-11 — RX-37 equal-core results

[Recorded 51a5b2d](../bench/results/20261211-212044-workloads-51a5b2d.json), Ryzen 9 5900X, load 23.3, Node 24.22.1, `RUNS=3 DUR=8 RECORD=1 bash bench/workloads.sh equal-core json-post`. Auto lane, oha -c 100 -z 8s -w, median of three interleaved runs per target. Warm-up -c 50 -z 2s. Clients ran on CPUs 4–7. One core used CPU 0. Four cores used 0–3. No express-rs errors.

| Workload | express-rs req/s | Fulmine req/s | Go req/s | vs Fulmine | vs Go | p99 ms (rs / Fulmine / Go) | RSS MiB (rs / Fulmine / Go) |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| JSON POST, 1 core | 102,841 | 45,960 | 35,144 | 2.24× | 2.93× | 2.4 / 4.3 / 7.5 | 80 / 81 / 17 |
| JSON POST, 4 cores | 115,013 | 37,997 | 105,009 | 3.03× | 1.10× | 2.3 / 9.9 / 5.5 | 88 / 84 / 17 |
| JSON POST, 4 workers | 285,383 | 153,689 | 120,243 | 1.86× | 2.37× | 2.2 / 1.9 / 4.2 | 161 / 397 / 19 |
| Dynamic GET, 4 workers | 224,123 | 209,562 | 172,058 | 1.07× | 1.30× | 1.3 / 2.4 / 3.0 | 161 / 389 / 18 |

The first two rows used one process without a worker pool. Express served 13,172 and 11,113 req/s respectively, p99 13.1 and 21.8 ms. The worker rows compare four isolates with four Fulmine processes and Go on four cores. The suite's worker pass/fail compares requests/s per GiB to Fulmine. The table and dashboard detail badges report raw throughput. Go retained a clear RSS advantage. These are host-specific results. The 2× gap to single-process Fulmine has varied across runs.

i7-1360P cross-check, same flags, four workers, load 13.3. GET 279,274 vs Fulmine 278,453 and Go 193,716 req/s. JSON 264,340 vs 231,705 and 207,893. Go p99 at saturation was 3.7/2.9 ms vs express-rs 8.1/8.2 ms and its RSS was 17/18 MiB vs 159/159 MiB.

For latency, a temporary copy of workloads.sh added the same oha rate limit to all three targets. At -q 115000 (i7-1360P, load 10.4, otherwise identical flags), Go sustained only 90,711 GET and 69,040 POST req/s. At -q 50000 (load 3.7), all servers sustained at least 49,982 req/s. GET p99 was 0.3/0.3/0.5 ms and JSON p99 0.4/0.4/0.6 ms (express-rs / Fulmine / Go).

One-core SLO check on the same Ryzen 9 5900X with oha -c 100 -z 8s -w -q 61705, 60% of the measured median. Loads 25.72, 27.05 and 27.37. Rates 59,032, 61,661 and 60,247 req/s, all HTTP 201, zero transport errors. P99 4.920, 4.164 and 4.547 ms. The client sustained 97.6% of the offered rate at the median.

[Bridge](../bench/results/20261211-212356-bridge-gate-51a5b2d.json), Ryzen 9 5900X, load 28.1, oha -c 500 -z 30s -w, three runs. Zero errors, +0.2% RSS drift, 5.07× Express. The dashboard edit during this run accounts for the dirty flag. The runtime matched 51a5b2d.

Regression checks for 51a5b2d against 60a6189, Node 24.22.1, free-mode Tokio and rotating targets. Temporary copies of bench/ab.sh changed the accepted encoding for gzip and included Fulmine on desktop. Paired ratios use within-round comparisons. The Fulmine column divides median rates.

| Row | Ryzen 9 5900X load | Paired vs original | vs Fulmine | i7-1360P load | Paired vs original |
| --- | ---: | ---: | ---: | ---: | ---: |
| API | 30.84 | 1.415× | 2.16× | 6.42 | 0.973× |
| hello-pure | 38.20 | 1.086× | 4.56× | 12.98 | 1.004× |
| routes-pure | 35.55 | 0.934× | 4.98× | 14.91 | 1.001× |
| static-br | 38.58 | 0.869× | 19.65× | 14.94 | 0.995× |
| static-gzip | 35.19 | 1.017× | 12.77× | 13.73 | 0.998× |

Ryzen used three rounds of oha -c 100 -z 4s, client 16–23. Intel used five pairs of oha -c 100 -z 5s, client 8–11. Nine further API pairs on the Intel at -z 6s and load 8.36 gave 0.987×, p99 3.85 → 4.02 ms. The desktop missed the handoff floors on API, routes and both static rows. The original desktop build also missed API, routes and gzip. The laptop showed much smaller changes on routes and static. A small API regression remains possible.

## 2026-12-11 — RX-38 middleware and listener memory

- The stock [realistic-stack run](../bench/results/20261211-213435-workloads-f04ce05.json) on f04ce05, Ryzen 9 5900X, load 29.9, Node 24.22.1, oha -c 100 -z 8s -w, median of three interleaved runs, gave 17,819 req/s vs Express 8,589, Fulmine 16,258 and Go 45,144. P99 was 14.2 / 17.2 / 21.1 / 20.4 ms respectively, RSS 178 / 107 / 96 / 26 MiB. This is a GET with Helmet, CORS, cookie parsing, a JSON middleware layer, Morgan writing to a sink and a 40-item response. It exercises neither a database nor request JSON parsing.
- i7-1360P, free Tokio, client 8–11, oha -c 100 -z 5s. Five pairs vs 60a6189 gave 1.002× (load 6.10, p99 4.33 → 4.18 ms). Seven pairs with the MIME transfer moved to the first static layer gave 0.997× vs f04ce05 (load 4.45). In the final implementation the existing static mount count triggers the transfer once after registration. Five pairs at -z 6s, load 3.69 gave 1.013× vs f04ce05, p99 4.36 → 4.29 ms. Treat the changes as noise.
- Ryzen 9 5900X, load 26.16–26.70, Node 24.22.1 with --expose-gc. In five pairs of fresh processes, collect GC and sample process RSS after loading the module, listen on 32 ephemeral loopback ports with independent JSON apps, collect GC again and subtract the first reading. Median incremental RSS fell 10.41 → 3.38 MiB. Median time to listen fell 30.45 → 17.08 ms. This measures listener setup. It cannot establish a per-worker saving of 7 MiB or a long-term RSS slope.
- The new test failed on the API-only listener before the change (one MIME call). Both lanes now pass all ten targeted static and middleware cases. The integration test varies cookies, malformed JSON, the size limit, async errors and request context across file reads. Morgan must log every response once. It also passed against Express. A separate 60-request probe per server matched Express response bodies, ETags, CSP and log statuses.
- The release passed 1261/1261 on both compatibility lanes. Fairness maxGap was 22 ms. The bridge passed all three checks at 7.73× Express, zero errors and -0.5% RSS drift (Ryzen 9 5900X, load 22.5, oha -c 500 -z 30s -w, three runs). The dirty flag on the bridge record reflects this uncommitted listener change.

## 2026-12-11 — RX-39 realistic-stack RSS

Ryzen 9 5900X, Node 24.22.1, 2aa076e release, default Tokio, one process. All realistic-stack
tests below used the stock handler, cookie and origin headers, oha -c 50 -z 2s warm-up and
-c 100 -w for timed traffic. Load varied enough to treat absolute throughput cautiously.

- The 178 MiB on the dashboard came from realistic-stack alone. The 84 MiB on the JSON run
  combined 1c and 4c. The harness samples process-group RSS just after traffic stops.
- Diagnostic run with --expose-gc, load 12.86–18.18, two 30 s windows in one process.
  Sample process.memoryUsage(), v8.getHeapStatistics() and liveRequestCount() every second.
  RSS started at 72 MiB, reached 178 MiB with 82 MiB of physical V8 heap, then 210 MiB
  with 128 MiB of physical heap. The second window peaked at 213 MiB. After each window,
  wait 3 s and force two collections for diagnosis. Both times live handles reached zero
  and heapUsed fell to 8 MiB. RSS remained 207 MiB after the second collection. Collection
  frees objects without guaranteeing that the OS gets pages back. This test cannot rule out
  a slow leak.
- Rejected three scratch changes. Moving header proxy traps to a shared prototype reached
  207–210 MiB (-z 8s), splitting batches into groups of 16 reached 172–173 MiB (-z 12s),
  and moving proxy state out of the WeakMap reached 160 MiB (-z 25s). These exploratory
  runs overlapped other probes. None established a repeatable saving.
- Node --max-semi-space-size=8 kept new_space at 16 MiB in a 30 s probe with
  v8.getHeapSpaceStatistics(). RSS held at 118 MiB from second 10 through idle.
  Diagnostic traffic and settings stay out of the dashboard.

### Deployment experiment

Start a fresh server for each trial with PORT, TARGET=express-rs and EXPRESS_RS_DIR set.
Run `node bench/workloads-app.mjs realistic-stack` with either stock Node or
`--max-semi-space-size=N` before the script name. Use the same warm-up, request headers,
path and timed oha flags as above. Sample RSS with `ps -p "$pid" -o rss=` immediately
after the timed window. Rotate stock/8/16, 16/stock/8, 8/16/stock. No preload or forced GC.
Medians of three runs, all HTTP 200 and zero transport errors.

| Host and flags | Semi-space MiB | RSS MiB | req/s | p99 ms |
| --- | ---: | ---: | ---: | ---: |
| Ryzen 9 5900X, load 9.13–15.11, -z 10s | default | 164 | 24,214 | 9.7 |
| same | 8 | 128 | 26,859 | 6.3 |
| same | 16 | 153 | 26,651 | 8.5 |
| i7-1360P, load 2.44–5.19, -z 12s | default | 165 | 41,131 | 4.9 |
| same | 8 | 114 | 42,455 | 4.5 |
| same | 16 | 130 | 40,690 | 4.8 |

The 8 MiB runs used less RSS in every group. Throughput varied with load. On Intel the
stock runs ranged from 19,779 to 45,286 req/s and the first 8 MiB run was 6.3% slower
than its stock counterpart. Avoid inferring a speedup from the medians.

At matched load on i7-1360P (load 4.27–5.39), oha -q 15000 -c 100 -z 10s -w,
stock/8, 8/stock, stock/8, RSS was 147/114, 128/122, 166/122 MiB respectively.
Median stock → 8 MiB results were 147 → 122 MiB, 14,993 → 14,995 req/s, p99
11.9 → 11.9 ms. All requests returned 200. Sample each process right after load.

[Stock comparison](../bench/results/20261211-215427-workloads-2aa076e.json), 2aa076e, Ryzen 9 5900X,
load 12.7, oha -c 100 -z 8s -w, three interleaved trials. Express-rs, Express, Fulmine
and Go gave 23,157 / 10,100 / 20,223 / 75,027 req/s, 8.6 / 17.5 / 9.9 / 8.9 ms p99
and 166 / 108 / 98 / 26 MiB. All four had zero errors. The dirty flag reflects docs and
dashboard work. The server and benchmark code match 2aa076e. Neither the difference from
178 MiB nor the throughput change from the previous dashboard sample proves a runtime gain.

### RX-37 floor recheck

Ryzen 9 5900X, default Tokio, client CPUs 16–23, three rotating rounds of oha -c 100
-z 6s, 60a6189 vs 2aa076e and Fulmine. The paired column uses the median within-round
ratio. The Fulmine column divides the two throughput medians.

| Workload | Load | Original req/s | Branch req/s | Fulmine req/s | Paired | vs Fulmine | Handoff floor |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| api | 15.12 | 46,386 | 43,776 | 20,878 | 0.944× | 2.10× | 2.29× |
| routes-pure | 26.27 | 282,261 | 321,548 | 48,978 | 1.070× | 6.57× | 5.93× |
| static-br | 23.78 | 318,816 | 275,527 | 13,756 | 0.896× | 20.03× | 22× |
| static-gzip | 23.83 | 284,931 | 288,486 | 16,664 | 1.015× | 17.31× | 16× |

The API and Brotli floors remain open. CPU load and the disagreement with the earlier
Intel pairs limit confidence in the size of either regression.

## 2026-12-11 — RX-40 synchronous GET dispatch

Node 24.22.1, i7-1360P, 487a409 vs candidate, unpinned Tokio servers, oha on CPUs
8–11, -c 100 -z 5s after a 1 s warm-up, five rotating pairs with bench/ab.sh.
The late route uses the same script with the routes-1000 app at /r987/42.
The first candidate submitted all GETs without validators to the original JS matcher.
The second rules out unrelated URLs in Rust by checking the first route's literal prefix.
A negative match still takes the original Express path. The handler runs once, including
when it throws. Only registered native CORS and compression layers can precede a GET
on this path. A conditional request uses the full response facade for freshness.

| Trial | Load | Base req/s | Candidate req/s | Median paired ratio | p99 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| API, initial | 5.25 | 63,144 | 91,839 | 1.420× | 2.79 → 2.13 |
| Realistic stack, initial | 4.38 | 43,094 | 43,198 | 0.998× | 4.40 → 4.44 |
| Plain GET, initial | 9.78 | 152,855 | 223,421 | 1.440× | 1.68 → 7.25 |
| Late GET, initial | 8.75 | 141,116 | 120,312 | 0.848× | 1.72 → 1.96 |
| Late GET, prefix check | 9.26 | 140,156 | 139,602 | 0.996× | 1.73 → 1.72 |

The first build regressed late routes. A test detected the redundant resume for an unrelated
path before the prefix check. After the check the request went straight to ordinary dispatch.
The full middleware workload still runs Helmet, cookie-parser, Morgan and the normal router.

Matched traffic on the final build used the same host, five rotating pairs and flags with a
fixed request rate. At -q 91000 for plain GET (load 7.71), 90,955 → 90,957 req/s,
p99 1.51 → 1.22 ms. At -q 37000 for the API (load 6.54), both builds returned 36,983
req/s, p99 1.79 → 1.29 ms. These rates approximate 60% of the original medians.

[Desktop comparison](../bench/results/20261211-221104-workloads-487a409.json),
Ryzen 9 5900X, load 22.3, Node 24.22.1, three interleaved oha -c 100 -z 8s -w runs.
The suite snapshotted the initial candidate before the prefix check. A low-priority
single-core build on CPU 10 overlapped part of routes-pure. The server snapshot and
workload stayed unchanged throughout the run.

| Workload | req/s | vs Fulmine | vs Go | Handoff floor vs Fulmine |
| --- | ---: | ---: | ---: | ---: |
| API | 62,810 | 3.54× | 0.43× | 2.29× |
| hello-pure | 378,438 | 4.52× | 2.10× | 4.11× |
| routes-pure | 345,590 | 6.76× | 1.66× | 5.93× |
| static-br | 273,981 | 18.91× | 2.95× | 22× |
| static-gzip | 306,565 | 14.68× | 2.96× | 16× |

Bridge, i7-1360P load 8.3, oha -c 500 -z 30s -w, three runs. The release passed
zero errors and -0.1% RSS drift, missed the 3× gate at 154,706 vs Express 60,461
(2.56×). The bare bridge uses addRoute and direct replies, outside the new JSON path.
On the same laptop, three rotating pairs running bench/rust-poc.mjs on both builds
at -c 500 -z 12s -w after -c 50 -z 3s, load 7.63–8.45, returned only HTTP 200.
The original reached 166,322 / 161,825 / 162,442 req/s and the new build reached
165,519 / 150,572 / 163,389 (0.995× median paired). Neither build's median clears
three times the Express rate above.

[Desktop bridge](../bench/results/20261211-221601-bridge-gate-487a409.json),
Ryzen 9 5900X, load 15.8, oha -c 500 -z 30s -w, three runs. All checks passed with
121,837 vs 18,874 req/s (6.46× Express), zero errors and -0.2% RSS drift.
The result depends heavily on the host. Retain the laptop failure above.

Final release vs 487a409 and Fulmine on Ryzen 9 5900X, oha -c 100 -z 6s,
free Tokio, client CPUs 16–23, three rotating rounds. Temporary bench/ab.sh copy
added the Fulmine target and selected the same encoding for all three servers.
The paired column is the median of within-round ratios. The peer column divides medians.

| Row | Load | Base req/s | Final req/s | Fulmine req/s | Paired | vs Fulmine |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| API | 13.70 | 39,903 | 61,462 | 20,747 | 1.368× | 2.96× |
| static-br | 19.83 | 232,051 | 298,003 | 12,300 | 1.133× | 24.23× |
| static-gzip | 21.86 | 240,157 | 284,930 | 18,719 | 1.055× | 15.22× |

API p99 fell 5.22 → 3.72 ms. Gzip missed the 16× historical floor even though the
previous build was slower in this comparison. No native static handler changed.

[Final Intel JSON run](../bench/results/20261211-221905-workloads-487a409.json),
i7-1360P load 11.9, Node 24.22.1, oha -c 100 -z 8s -w, three interleaved runs,
server CPUs 0 or 0–3, client 4–7. Rust 1.96.0 built the release on Intel. The Go
baseline used the same binary as on Ryzen. One-core JSON reached 213,662 req/s
(1.69× Fulmine, 2.33× Go), four cores 206,050 (1.64× Fulmine, 0.99× Go).
Both missed 5× Express, and four cores missed 2× Fulmine. Four workers reached
269,360 vs Fulmine cluster 237,948 and Go 213,250 req/s, 155 / 373 / 18 MiB.
The 2.72× cluster ratio is throughput per GiB. Keep it separate from throughput.

Final Intel one-core latency at about 60% of capacity, load 6.22, oha -q 128197
-c 100 -z 8s, three rotating pairs on CPU 0, client CPUs 4–7. Base → final
128,175 → 128,163 req/s, p99 0.87 → 0.88 ms.

## RX-41 — JSON reply ownership (2026-12-11)

Baseline 853872f, Node 24.22.1. On Intel i7-1360P (load 1.52), CPU 0 with
oha on 4–7, -c 100 -z 8s -w, V8 CPU profiling at 100 µs put 11.4% of samples
in parseJsonText and 3.2% in serialization. V8 reported 77.2% idle, which can
include native work. On Ryzen 9 5900X (CPU 2, client 4–7, -c 100 -z 12s -w),
perf at 4 kHz for 9 s left 27% of samples unresolved. Neither profile supports
skipping the parser or replacing the application handler.

Tokio now transfers the serialized status and body to the worker. It builds the
headers there and shares the same response builder as the libuv fallback. A Rust
test checks pointer identity for a 12 KiB Unicode payload. The direct libuv wire
writer is unchanged. API and realistic-stack still execute the app callback.

Intel i7-1360P, oha -c 100 -z 5s after 1 s warmup, five rotating pairs.
JSON used server CPUs 0–3 (Tokio) or 0 (libuv), client 4–7. Other rows used
unrestricted Tokio, client 8–11. Paired ratios are medians within rounds.

| Workload | Load | Base req/s | RX-41 req/s | Paired | p99 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| JSON 4c | 5.13 | 194,870 | 196,693 | 1.007× | 1.32 → 1.31 |
| JSON 1c | 3.51 | 206,530 | 204,843 | 0.993× | 0.62 → 0.91 |
| API | 5.74 | 72,928 | 75,232 | 1.032× | 2.65 → 2.66 |
| realistic-stack | 4.66 | 42,612 | 43,116 | 1.012× | 4.55 → 4.56 |

The API run started during a toolchain transfer. Treat these small changes as
noise. The one-core p99 increase under saturation warrants a fixed-rate check.

On Intel i7-1360P at -q 123000 -c 100 -z 5s, same pins, load 3.17, five
pairs reached 122,940 → 122,948 req/s with p99 0.90 → 0.87 ms. The saturated
latency difference did not repeat at matched traffic.

[Stock JSON run](../bench/results/20261211-223222-workloads-853872f.json)
on Ryzen 9 5900X, load 20.3, oha -c 100 -z 8s -w, three interleaved runs
after -c 50 -z 2s, client CPUs 4–7. A low-priority unit test build on CPU 10
overlapped part of the one-core run. These measurements compare servers on the
same host and do not establish a speedup over the previous build.

| Server allocation | req/s | vs Fulmine | vs Go | RSS MiB |
| --- | ---: | ---: | ---: | ---: |
| One core | 102,398 | 2.34× | 2.23× | 80 |
| Four cores, one JS thread | 113,552 | 2.50× | 0.90× | 86 |
| Four workers | 315,306 | 1.72× | 2.22× | 159 |

The equal-core row compares four workers to Fulmine cluster (182,786 req/s,
400 MiB) and Go (142,261 req/s, 19 MiB). Its **throughput per GiB** ratios
are 4.34× and 0.26×. These are process-group snapshots without a pod memory cap.

Ryzen 9 5900X, load 17.52, libuv CPU 0 and client 4–7, three rotating pairs
at -q 61439 -c 100 -z 8s. Throughput was 61,080 → 61,186 req/s, p99
3.58 → 3.53 ms. The first candidate run delivered 60,180 req/s. Both medians
fell slightly short of the requested rate.

Matched RSS on Intel i7-1360P, Tokio CPUs 0–3, client 4–7. Three rotating pairs
of fresh processes with stock Node, oha -c 100 -z 10s after 1 s at the same
rate. Sample the server PID immediately after traffic. No forced collections.

| Workload | oha rate | Load | req/s | RSS MiB | p99 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| realistic-stack | -q 30000 | 1.91 | 29,996 → 29,996 | 162.9 → 162.8 | 2.49 → 2.38 |
| json-post | -q 115000 | 3.55 | 114,981 → 114,973 | 86.2 → 85.8 | 0.99 → 1.01 |

Removing a copy did not materially change RSS. The mixed middleware route uses
the ordinary response path. These short windows cannot establish long-term growth.

[First bridge gate](../bench/results/20261211-223727-bridge-gate-853872f.json),
Ryzen 9 5900X, load 15, oha -c 500 -z 30s -w, three runs per server. Zero
errors, 119,369 vs 16,989 req/s (7.03× Express). AC-5 failed as RSS fell
93 → 84 MiB (-10.1%). The gate checks absolute drift in both directions.

[Unchanged repeat](../bench/results/20261211-224234-bridge-gate-853872f.json),
Ryzen 9 5900X, load 17.6, oha -c 500 -z 30s -w, three runs per server. All
checks passed with zero errors, 116,963 vs 17,863 req/s (6.55× Express) and
83 → 81 MiB RSS (-2.5%). This checks the bridge over short windows only.

## RX-42 — Helmet header allocation and ordering (2026-12-11)

### Rejected experiment with prejoined headers

Baseline d86fb85 and candidate, Ryzen 9 5900X, Node 24.22.1 release, Tokio
CPUs 0–3, client 4–7. Unchanged realistic-stack workload with cookie and
origin headers, oha -q 12000 -c 100 -z 6s after 2 s warm-up at the same rate.
Sampled allocations through Node inspector HeapProfiler at a 32 KiB interval,
including objects collected by minor and major GC. Divide sampled self bytes
by successful requests. One run each, 71,996 → 71,997 HTTP 200 responses.

| Estimated V8 bytes per request | Before | After |
| --- | ---: | ---: |
| Entire process | 24,489 | 23,452 |
| Response header serialization | 1,614 | 568 |

These are allocation estimates with sampling enabled. They do not measure resident
memory. The largest remaining named site was the router's next function, around
3.9 KiB per request. The package code, route, logging and response body stayed
unchanged. Only the constant Helmet lines are joined once. A later override or
removal still selects individual lines.

Intel i7-1360P, Node 24.22.1, same release binary as Ryzen. Five rotating
pairs on realistic-stack with unrestricted Tokio, client 8–11, load 3.62,
oha -c 100 -z 6s after a 1 s warm-up. Medians 44,530 → 44,538 req/s,
p99 4.34 → 4.41 ms. Median within-round ratio 1.003×. No throughput gain
established.

At a fixed rate on Intel i7-1360P, Tokio 0–3, client 4–7, load 2.65,
oha -q 30000 -c 100 -z 12s after 1 s at the same rate, five rotating pairs
of fresh processes. Median post-run RSS rose 152.1 → 163.4 MiB. Four of
five pairs increased. Throughput was 29,996 → 29,995 req/s, p99 2.57 → 2.43 ms.

[Bridge gate](../bench/results/20261211-224800-bridge-gate-d86fb85.json),
Ryzen 9 5900X load 17.4, oha -c 500 -z 30s -w, three runs. All checks passed
at 112,093 vs 18,294 req/s (6.13× Express), zero errors and +0.1% RSS drift.
The Go comparison binary was built at low priority during the Express half.

Intel i7-1360P, load 4.0, stock realistic-stack on the automatic lane,
oha -c 100 -z 8s -w after -c 50 -z 2s, three interleaved rounds. The first
run printed 42,164 req/s (1.47× Express, 0.82× Fulmine, 0.49× Go) and
154 MiB RSS. The host Git wrapper then failed to read its metadata, so this
run has no dashboard record. Repeat with system Git. Both runs used the same
Go binary built from the repository on Ryzen.

[Stock repeat](../bench/results/20261211-225234-workloads-d86fb85.json),
Intel i7-1360P, load 7.9, oha -c 100 -z 8s -w after -c 50 -z 2s, three
interleaved runs. The automatic lane missed the realistic-stack target.

| Server | req/s | p99 ms | RSS MiB |
| --- | ---: | ---: | ---: |
| Express | 29,643 | 3.9 | 123 |
| express-rs | 42,229 | 4.8 | 165 |
| Fulmine | 49,565 | 2.3 | 95 |
| Go | 85,079 | 7.0 | 22 |

The middleware GET parses a cookie, sets security and CORS headers, runs JSON
middleware, logs to a sink and returns 40 items. It has no database or inbound
JSON body. These results cannot predict application performance with either.

Ryzen 9 5900X CPU profiles, server CPUs 0–3, client 4–7, realistic-stack,
oha -c 100 -z 12s -w, V8 sampling interval 150 µs. The Tokio process at load
9.92 served 254,154 HTTP 200 responses. JSON serialization accounted for
24.4% of non-idle self time. The native call wrapper accounted for 24.5%.
Grouping its samples by caller attributed 1,359 ms to batch reply flushing,
690 ms to single-header reads and 547 ms to taking the next batch. These
samples include the native calls. Removing the panic guard would not recover
that time. Fulmine at load 10.95 served 264,477 HTTP 200 responses with 31.1%
of non-idle self time in stringify and 8.0% in hashing. Profiling affects
throughput, so use the stock run above for server comparisons.

Intel i7-1360P, load 1.98, Tokio CPUs 0–3, client 4–7. Three rotating
pairs of fresh processes at oha -q 30000 -c 100 -z 36s after 1 s warm-up.
Read RSS once per second. Average each 12 s window per process and take the
median across trials. No GC flags, no preload, stock middleware.

| RSS MiB | Seconds 1–12 | Seconds 13–24 | Seconds 25–36 |
| --- | ---: | ---: | ---: |
| d86fb85 | 143.7 | 156.6 | 158.9 |
| Prejoined headers | 160.2 | 167.2 | 205.3 |

Throughput 29,999 → 29,998 req/s, p99 2.65 → 2.71 ms. Final-window means
by pair were 156.9 → 208.4, 207.7 → 205.3 and 158.9 → 201.8 MiB. Baseline
also reached the high range once. The results do not establish a leak or
explain the heap growth. They rule out claiming a reliable memory saving.
Reject the allocation experiment.

### Final ordering fix alone

Keep only the change to middleware precedence. An incoming Helmet block clears
earlier writes and removals for names it sets. Other headers remain untouched.

Intel i7-1360P, load 2.81, Tokio CPUs 0–3, client 4–7. Same three rotating
pairs, one-second RSS sampling and 12 s averaging windows, oha -q 30000
-c 100 -z 36s after 1 s warm-up. Throughput 29,999 → 29,998 req/s and
p99 2.72 → 2.35 ms.

| RSS MiB | Seconds 1–12 | Seconds 13–24 | Seconds 25–36 |
| --- | ---: | ---: | ---: |
| d86fb85 | 159.6 | 163.5 | 187.9 |
| Ordering fix | 138.0 | 151.3 | 153.9 |

Final windows by pair were 187.9 → 152.7, 196.9 → 153.9 and 152.1 → 155.3
MiB. The baseline varied substantially even between identical protocols, so
the observed drop is insufficient to predict a stable deployment saving.
No hours-long slope was measured.

[Final realistic-stack run](../bench/results/20261211-230227-workloads-d86fb85.json),
Intel i7-1360P, load 5.6, automatic lane, oha -c 100 -z 8s -w after -c 50 -z 2s,
three interleaved rounds. Express-rs reached 42,073 req/s, p99 4.3 ms, 153 MiB,
against Express 28,587 req/s, Fulmine 49,765 and Go 86,448. The realistic-stack
row failed its 1× Fulmine target at 0.85×. Go throughput ratio was 0.49×.

[Final bridge gate](../bench/results/20261211-230150-bridge-gate-d86fb85.json),
Ryzen 9 5900X, load 20.0, oha -c 500 -z 30s -w, three runs. All checks
passed at 114,631 vs 17,301 req/s (6.63× Express), zero errors and -4.8% drift.

## RX-43 — Batched reply metadata (2026-12-11)

119f084 vs the packed status and flags word. Both releases run Node 24.22.1.
The ordinary synchronous reply still sends the original request handle,
response headers and body to Rust. Only one typed array element read is
removed. The separate specialized JSON dispatch has no such field.

Intel i7-1360P, Tokio CPUs 0–3, client 4–7, load 1.35, realistic-stack,
oha -c 100 -z 5s after 1 s warm-up, five rotating pairs. A process.hrtime.bigint
wrapper timed flushReplies, including warm-up, divided by the native frame count
on shutdown. Median 2.480 → 2.430 µs per response, 71.6 → 69.5 responses per
flush. Four pairs got cheaper. One was slightly more expensive. Median throughput
40,725 → 40,387 req/s, median within-pair ratio 1.000×, p99 4.30 → 4.53 ms.
The sub-microsecond RX-35 target remains open for ordinary replies. These
measurements do not cover flushJson.

Uninstrumented Intel i7-1360P, oha -c 100 after 1 s warm-up, five rotating
pairs each. Free Tokio uses client 8–11, pinned Tokio uses server 0–3 and
client 4–7, libuv uses server 0 and client 4–7. Ratios use within-pair medians.

| Workload | Duration | Load | req/s | Paired | p99 ms |
| --- | --- | ---: | ---: | ---: | ---: |
| realistic-stack Tokio free | -z 8s | 4.45 | 42,931 → 42,597 | 0.999× | 4.39 → 4.49 |
| hello Tokio pinned | -z 5s | 7.33 | 205,983 → 206,370 | 1.006× | 1.18 → 1.17 |
| realistic-stack libuv | -z 5s | 3.50 | 27,991 → 28,190 | 1.006× | 6.03 → 6.09 |

The experimental bridge gate passed on Ryzen 9 5900X, load 15.1, oha -c 500
-z 30s -w, three runs per server. Express-rs 116,992 vs Express 17,301 req/s
(6.76×), zero errors, -9.3% RSS drift. Keep this rejected experiment out of
the dashboard's latest release results.

Matched realistic-stack traffic on Intel i7-1360P, load 2.87, Tokio CPUs 0–3,
client 4–7, oha -q 30000 -c 100 -z 12s after 1 s at the same rate, three
rotating pairs. Median throughput 29,995 → 29,994 req/s, p99 2.77 → 2.47 ms,
server RSS immediately after traffic 163.4 → 164.8 MiB. The fixed-rate p99
improvement did not carry over to saturation. Keep the original format.
The rebuilt release matched the 119f084 native binary byte for byte.

## RX-44 — Request header allocation and freshness (2026-12-11)

Baseline c4543c1, Node 24.22.1. With the stock realistic-stack route on
Ryzen 9 5900X, oha -n 1000 -c 20, a wrapper counted 1,000 Cookie reads and
1,000 User-Agent reads, no repeats and no full enumerations. The opportunity
was per-request proxy setup. Share the handler methods and keep the state
on the request so freshness only trusts its own lazy headers.

Ryzen 9 5900X, Tokio CPUs 0–3, client 4–7, realistic-stack, oha -q 12000
-c 100 -z 6s after 2 s at the same rate. Node inspector sampled heap
allocations at a 32 KiB interval including minor and major GC collections.
Divide summed self bytes by HTTP 200 responses. Three rotating pairs gave
24,709 → 23,376, 24,284 → 23,411 and 24,758 → 23,534 bytes per response.
Medians 24,709 → 23,411 (-5.3%). The second baseline delivered only 61,188
successful requests with 98 deadline aborts. The other five trials reached
71,983–71,997. These are sampled totals, not a live heap measurement.

Intel i7-1360P, unrestricted Tokio, client 8–11, load 3.65, realistic-stack,
oha -c 100 -z 8s after 1 s warm-up. Five rotating pairs reached median
44,244 → 45,521 req/s, paired ratio 1.033×, p99 4.31 → 3.96 ms. Four pairs
improved. This small result on one shared host needs replication.

Intel i7-1360P, load 1.91, Tokio CPUs 0–3 and client 4–7. Three rotating
pairs of fresh processes under realistic-stack, oha -q 30000 -c 100 -z 36s
after 1 s warm-up at the same rate. Stock Node, no GC flags or preload.
Sample RSS each second, average over 12 s windows, take medians across runs.

| RSS MiB | Seconds 1–12 | Seconds 13–24 | Seconds 25–36 |
| --- | ---: | ---: | ---: |
| c4543c1 | 160.5 | 163.4 | 197.4 |
| Shared header methods | 120.0 | 123.0 | 126.2 |

Final windows by pair were 161.0 → 124.5, 204.5 → 126.2 and 197.4 → 138.4
MiB. Throughput 29,999 → 29,998 req/s, p99 2.62 → 2.37 ms. The baseline
has varied substantially across earlier trials. Use this paired change for
these windows only.

[Bridge gate](../bench/results/20261211-231926-bridge-gate-c4543c1.json),
Ryzen 9 5900X, load 14.1, oha -c 500 -z 30s -w, three runs after warm-up.
110,792 vs 19,255 req/s, 5.75× Express, zero errors and +0.2% drift.

[Stock realistic-stack comparison](../bench/results/20261211-232222-workloads-c4543c1.json),
Intel i7-1360P, load 5.4, automatic lane, oha -c 100 -z 8s -w after
-c 50 -z 2s, three interleaved rounds. The Go binary was built from this
checkout on Ryzen. RSS is a process-group snapshot immediately after load.

| Server | req/s | p99 ms | RSS MiB |
| --- | ---: | ---: | ---: |
| Express | 29,114 | 3.9 | 122 |
| express-rs | 44,257 | 3.9 | 125 |
| Fulmine | 48,903 | 2.2 | 97 |
| Go | 87,857 | 6.9 | 21 |

The 0.91× Fulmine result still misses the realistic-stack target. Go ratio
0.50×. The earlier RX-42 stock run on Intel reached 42,073 req/s and 153 MiB.
Those stock results are separate runs. Use the paired data for attribution.

Ryzen 9 5900X, load 12.24, unrestricted Tokio, client CPUs 16–23, five
rotating pairs, oha -c 100 -z 6s after a 1 s warm-up. Median 27,335 → 24,771
req/s, paired 0.906×, p99 6.87 → 9.21 ms. Results swung from 27,721 → 31,392
in round one to 30,386 → 19,197 in round four. The host reported 60.54%
CPU pressure over ten seconds just after this run. Repeat with client 4–7
and both unrestricted and pinned servers.

Ryzen 9 5900X repeat, client 4–7, oha -c 100 -z 6s after a 1 s warm-up,
seven rotating pairs per mode. Unrestricted at load 11.86, medians 25,138
→ 24,807 req/s, paired ratio 1.011× and p99 10.75 → 8.75 ms. Pinned to
CPUs 0–3 at load 8.42, 27,877 → 26,157 req/s, paired ratio 0.990× and
p99 8.74 → 7.82 ms. The first large slowdown did not repeat. The difference
between ratios of medians and within-pair medians illustrates the variability
on this machine. There is no established throughput improvement on Ryzen.

Intel i7-1360P, load 1.63, one longer pair with candidate first. Same pinned
Tokio and client CPUs, realistic-stack, oha -q 30000 -c 100 -z 120s after
1 s at the same rate. Sample server RSS once per second with ps. Baseline
30,000 req/s, p99 3.08 ms. Candidate 29,999 req/s, p99 2.18 ms.

| Mean RSS MiB | 1–30 s | 31–60 s | 61–90 s | 91–120 s |
| --- | ---: | ---: | ---: | ---: |
| c4543c1 | 165.3 | 215.4 | 222.3 | 222.5 |
| RX-44 | 125.4 | 131.4 | 152.3 | 153.5 |

Peak samples 222.7 → 155.9 MiB. The final window was 31% lower. The rising
candidate RSS shows why the shorter dashboard reading cannot size a pod.
One two-minute pair cannot establish hours-long growth or a stable plateau.

## RX-45 — Mixed middleware and four workers (2026-12-11)

Runtime ffcc8a7, Node 24.22.1, oha -c 100 -z 8s -w after -c 50 -z 2s,
three interleaved rounds. The same GET /api/items/7 uses a session cookie,
Origin, Helmet, CORS, cookie parsing, a JSON middleware layer, Morgan to a sink
and a freshly serialized 40-item response. No database, external log service
or request body. Go used the same repository binary built on Ryzen.
[AMD Ryzen 9 5900X](../bench/results/20261211-233153-workloads-ffcc8a7.json)
load 14.1 and [Intel i7-1360P](../bench/results/20261211-233206-workloads-ffcc8a7.json)
load 8.0. All reported error counts were zero.

The ordinary comparison uses unrestricted processes. The equal-core comparison
pins servers to CPUs 0–3 and client to 4–7 on Ryzen. On Intel, the harness
selects server CPUs 0,2,4,6 and client 8–11 using the first thread per core
from lscpu. It uses four express-rs isolates,
Fulmine cluster size four and Go GOMAXPROCS=4. RSS is summed over the server
session after each timed run. No container memory cap was applied.

| Host | Configuration | express-rs req/s | Fulmine req/s | Go req/s | vs Fulmine | vs Go |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Ryzen | Ordinary | 25,342 | 22,038 | 70,976 | 1.15× | 0.36× |
| Ryzen | Four cores | 47,073 | 92,233 | 84,486 | 0.51× | 0.56× |
| Intel | Ordinary | 43,297 | 50,379 | 87,728 | 0.86× | 0.49× |
| Intel | Four cores | 79,718 | 134,712 | 128,135 | 0.59× | 0.62× |

Four-core p99 in ms for express-rs / Fulmine / Go was 4.9 / 2.7 / 5.9 on
Ryzen and 5.0 / 1.5 / 3.0 on Intel. RSS in MiB was 237 / 421 / 17 on Ryzen
and 250 / 401 / 17 on Intel. Throughput per GiB reached 0.91× and 0.95×
Fulmine respectively, and 0.04× Go on both. Neither host passed the
equal-core efficiency target. The two rows have different CPU affinity, so
their quotient cannot isolate the worker benefit.

### Worker count at fixed affinity

Temporary bench/ab.sh copy passed each numeric label as WORKERS to the
unchanged app and sampled server RSS after the timed window. Auto lane,
three rotating rounds of realistic-stack with oha -c 100 -z 8s after 1 s
warm-up. Each row lists medians for one, two and four workers respectively.
Scaling is the median of matched four-worker / one-worker ratios.

| Host and server CPUs | Client | Load | req/s | p99 ms | RSS MiB | Scaling |
| --- | --- | ---: | --- | --- | --- | ---: |
| Ryzen 9 5900X 0–3 | 4–7 | 13.93 | 26,415 / 42,265 / 47,077 | 7.36 / 6.45 / 5.50 | 133 / 192 / 236 | 1.83× |
| Intel i7-1360P 0–3 (two physical cores) | 4–7 | 4.91 | 40,474 / 53,115 / 50,759 | 4.20 / 3.98 / 5.21 | 136 / 174 / 236 | 1.25× |
| Intel i7-1360P 0,2,4,6 (four physical cores) | 8–11 | 4.21 | 45,574 / 67,562 / 76,337 | 3.70 / 3.67 / 5.30 | 123 / 171 / 248 | 1.63× |

On Intel, lscpu places logical CPUs 0 and 1 on one core, and 2 and 3 on
another. The first Intel control exercises four hardware threads across two
physical cores. This also applies to earlier Intel experiments explicitly
using taskset 0–3. The standard equal-core suite uses the four-core layout.

### Four-worker transport choice

Five rotating realistic-stack pairs, WORKERS=4, oha -c 100 -z 6s after 1 s
warm-up. Force libuv then Tokio in the existing harness. CPU layouts above.

| Host and server CPUs | Load | req/s libuv → Tokio | Paired | p99 ms |
| --- | ---: | ---: | ---: | ---: |
| Ryzen 9 5900X 0–3 | 13.51 | 43,016 → 48,663 | 1.174× | 5.76 → 6.83 |
| Intel i7-1360P 0–3 | 5.16 | 50,438 → 50,993 | 1.012× | 5.46 → 6.02 |
| Intel i7-1360P 0,2,4,6 | 6.58 | 78,087 → 67,797 | 0.873× | 5.10 → 5.03 |

Keep the existing crossover. Forcing Tokio lost throughput on four distinct
Intel cores. On Ryzen the throughput gain came with higher p99 and a noisy
baseline (24,043–48,646 req/s). Neither result supports changing the default.

## RX-46 — JSON middleware without body framing (2026-12-11)

Compare ef4399f with the same release binary and Node 24.22.1. Use
bench/ab.sh, rotating pairs, oha -c 100 -z 6s after a 1 s warm-up.
The isolated GET probe adds app.use(express.json()) before hello in a
temporary copy for both sides. The handler still reads the parameter
and query, increments the counter and serializes a new reply. The stock
realistic-stack includes Helmet, CORS, cookie parsing, JSON middleware,
Morgan and a 40-item response. Cookie parsing already needs headers and
Morgan later needs the socket. Only the probe can avoid both allocations
for the entire request. Neither exercises the specialized JSON POST route.

| Host | Workload | Server CPUs | Client CPUs | Pairs | Load | req/s before → after | Paired | p99 ms |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| Intel i7-1360P | GET + JSON | Tokio 0,2,4,6 | 8–11 | 5 | 4.00 | 158,205 → 160,174 | 1.019× | 1.41 → 1.41 |
| Intel i7-1360P | realistic-stack | Tokio 0,2,4,6 | 8–11 | 5 | 5.46 | 45,094 → 46,305 | 1.024× | 3.83 → 3.65 |
| Intel i7-1360P | GET + JSON | libuv 0 | 8–11 | 5 | 3.29 | 87,270 → 90,029 | 1.031× | 2.20 → 2.06 |
| Ryzen 9 5900X | GET + JSON | Tokio 0–3 | 4–7 | 3 | 19.14 | 91,373 → 89,468 | 0.965× | 2.90 → 3.03 |
| Ryzen 9 5900X | realistic-stack | Tokio 0–3 | 4–7 | 3 | 14.00 | 26,947 → 27,827 | 0.991× | 7.68 → 7.08 |

All five Intel mixed pairs improved. On Ryzen the within-pair median was
near zero change despite the higher throughput median. The Ryzen GET
pairs ranged from 0.888× to 1.124×. Both Ryzen runs had high host load.

Intel i7-1360P, load 3.02 → 2.66, Tokio CPUs 0,2,4,6 and client 8–11,
realistic-stack, oha -q 30000 -c 100 -z 24s after 1 s at the same rate.
Three rotating pairs with one RSS sample per second. Final eight-second
means in MiB were 117.2 → 118.0, 119.3 → 113.7 and 119.9 → 132.4.
Each process served 719,953–719,971 HTTP 200 responses. The client
reported 0–39 deadline aborts per run. No consistent memory gain.

Intel i7-1360P load 2.44, four libuv workers on 0,2,4,6, client 8–11.
An inspector session per isolate sampled realistic-stack at 250 µs for
oha -c 100 -z 12s -w after 3 s warm-up. 953,331 HTTP 200 responses.
The res.json function including JSON.stringify accounted for 31.4–33.8%
of non-idle self samples per isolate. Anonymous samples without a source
accounted for 14.9–16.1%. GC took 3.7–5.1%. No single worker dominated.
This profile cannot attribute the entire res.json cost to serialization.

Ryzen 9 5900X GET + JSON repeat on the same CPUs, load 11.92, five pairs
at oha -c 100 -z 5s. Median 74,406 → 90,702 req/s, paired 1.160×,
p99 3.38 → 2.94 ms. The initial loss did not repeat. Baseline ranged
from 58,378 to 89,369 req/s, too variable to claim a reliable speedup.

Intel i7-1360P, load 4.98, four libuv workers on 0,2,4,6, client 8–11,
five realistic-stack pairs at oha -c 100 -z 6s. Median 77,408 → 78,845
req/s, paired 1.004×, p99 5.08 → 5.13 ms. Treat this as flat.

### 2026-12-14: RX-25 Phase 3 — Go baseline rows and the RX-26 go/no-go profile: MEASURE (GO)
- Setup: snapshot at `e99eef6` (lib/ + release `.node` 5,949,408 B), Intel i7-1360P (16 threads), Node v24.22.1, `bench/workloads.sh hello hello-pure json-post validate-shape` with `RUNS=3 DUR=10`, `oha -c 100 -z 10s -w` (warm-up `-c 50 -z 2s`), median of 3 interleaved runs, equal-core rows pinned (server 4 threads, client 4). Result `bench/results/20261214-090106-workloads-e99eef66.json`. The run printed `load 13.5`: other sessions' jobs had just ended and the offload quiet lock kept them out of the timed window, but the 5-minute average still carried their builds. A first, unlocked run at load 15.6 is discarded (its CPU/req is 25–35% higher).
- RPS express-rs vs go, CPU µs/req express-rs vs go: hello 266,911 vs 220,799 (1.21x), 24.8 vs 39.0 (1.57x less); hello-pure 421,927 vs 215,996 (1.95x), 17.2 vs 39.5 (2.30x less); validate-shape 343,936 vs 173,383 (1.98x), 21.9 vs 49.8 (2.28x less); json-post@1c 204,942 vs 88,774 (2.31x), 4.9 vs 11.2 (2.29x less); json-post@4c 200,244 vs 217,326 (0.92x), 15.3 vs 16.8 (1.10x less); equal-core 4c: hello 273,760 vs 260,241 (1.05x), 8.8 vs 12.3; validate 264,674 vs 231,313 (1.14x), 8.6 vs 14.4; json-post 264,850 vs 209,274 (1.27x), 7.5 vs 17.5. The full table with all four targets is in PRD-RX-25 AC-4.
- RX-26 gate: IR dispatch is **31% of handler CPU** — `validate-shape` compiles to 52 ops, `vm::run` costs 490 ns of the lowered path's 1,596 ns on the Ryzen desktop and 811 ns of 2,612 ns on the i7-1360P, measured in the same release build by the two `#[ignore]`d tests (`cargo test --release --lib cost -- --ignored --nocapture`; the test binary also runs on the laptop). 31% against the 15% bar → **GO**. The gate's other clause is false: CPU per request is 1.10–2.30x lower than Go on every row.
- Ceiling for RX-26, from the same numbers: the lowered handler path is 2.6 µs of the 21.9 µs burned per validate-shape request (hyper, tokio and the loop own the rest), so compiling the IR can win at most ~3.7% of request CPU. The JIT must be judged on handler-path CPU and p99, not on a Go comparison this work already wins.
- Method: `perf` cannot sample the laptop (`kernel.perf_event_paranoid = 3`, no passwordless sudo) and neither host has valgrind, so the share comes from timing the two functions in a release build rather than from sampling. A microbenchmark runs warmer than the server (no icache pressure from hyper/tokio), so 31% is a lower bound.
- RX-30 AC-5 A/B, same host, `bench/ab.sh json-post-validate` with 5 rounds of 5 s at 100 connections, targets interleaved and rotating: the Ajv route (route stays in V8 behind a JS middleware) 74,423 RPS at p99 2.00 ms versus the native-validate route (whole route lowered) 168,237 RPS at p99 0.65 ms, paired median **2.235x** (free mode, load 6.26); pinned to one server core 75,462 → 171,032 RPS, p99 1.96 → 0.61 ms, paired **2.271x** (load 3.31).
