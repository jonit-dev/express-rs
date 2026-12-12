// Production relevance model. THE one file to edit when your view of "what matters" changes.
//
// Weights (1-10) and tiers are an editorial judgment, not a measurement. They come from two independent reviews
// of the benchmark rows against real production use (0.5-2 vCPU containers, memory limit, I/O-bound handlers,
// a CDN or proxy in front, 20-200 routes, middleware stack, JSON in and out).
//   tier 1 = decides a migration or a rollback.   tier 2 = matters for specific setups.
//   tier 3 = synthetic / micro-benchmark: an engineering tool, never a headline.
// Where the two reviews disagreed, the choice is noted in a comment on that row.
//
// metric: the row's primary metric, one of 'rps' | 'p99' | 'rss' | 'gib' (RPS per GiB RSS) | 'pass' | 'errors' | 'gc'.
// 'pass', 'errors' and 'gc' have no fulmine or Go value: they show as a gate, not as a ratio.

export const TIERS = {
  1: { name: 'Decides a migration', hint: 'Fix a loss here first. A failure here is a rollback.' },
  2: { name: 'Matters for specific setups', hint: 'Streaming, multi-core pods, app-side compression, small images.' },
  3: { name: 'Synthetic / micro-benchmark', hint: 'Engineering tools. Do not quote as a headline.' },
}

export const RELEVANCE = {
  // ---- Tier 1
  compat: {
    tier: 1,
    weight: 10,
    metric: 'pass',
    label: 'Express 5.3.0 test-suite compatibility',
    why: 'A drop-in that breaks one real app behavior is a failed migration. No speed number matters then.',
    caveat: 'The Express suite does not cover third-party middleware or your own app. Pair it with real apps.',
  },
  ...Object.fromEntries(
    ['stack-opt-in-cookies', 'stack-opt-in-logging', 'stack-opt-in'].map((key) => [
      key,
      {
        tier: 2,
        weight: 5,
        metric: 'rps',
        also: 'p99',
        label: key,
        why: 'Measures the effect of opting into cookie parsing, access logging or both.',
        caveat: 'Requires application changes. Compare with realistic-stack for unchanged applications.',
      },
    ]),
  ),
  'realistic-stack': {
    tier: 1,
    weight: 10, // review A: 9, review B: 10 -> 10 (closest row to a real API)
    label: 'Realistic middleware stack (realistic-stack)',
    metric: 'rps', // RPS is the headline number; p99 is the second line and also feeds the Fix next priority
    also: 'p99',
    why: 'Helmet, cors, cookies, JSON body and logging is what a real Express service runs. It sets replica count and tail latency.',
    caveat: 'The handler does no I/O. Real services wait on a database, so the real gap is smaller.',
  },
  errors: {
    tier: 1,
    weight: 9,
    metric: 'errors',
    label: 'Non-2xx responses and socket errors',
    why: 'Any error under load is a dropped user request. Zero errors is the gate for every other number.',
    caveat: 'A short clean run hides leaks and slow failures. Needs the 30 s gate plus a soak run.',
  },
  'json-post@1c': {
    tier: 1,
    weight: 9,
    label: 'JSON API on 1 core (json-post@1c)',
    metric: 'rps', // review A: rps, review B: p99 -> rps (cost per request); under saturation p99 tracks rps
    why: 'One pinned core with CORS, body parse, validation and a JSON reply is the typical 1 vCPU API pod. It maps to cost per request.',
    caveat: 'Saturated RPS is not the SLO point. Read p99 at about 60% load too.',
  },
  'stack-snapshot': {
    tier: 2,
    weight: 5,
    metric: 'rps',
    also: 'p99',
    label: 'stack-snapshot',
    why: 'Measures both adapters plus deep-frozen item data, which Rust serializes again for each reply.',
    caveat:
      'Requires the two adapters and data frozen with Object.freeze. Compare with realistic-stack for unchanged applications.',
  },
  'equal-core-stack-snapshot': {
    tier: 2,
    weight: 5,
    metric: 'gib',
    also: 'rps',
    label: 'equal-core stack-snapshot',
    why: 'Measures four-worker throughput and memory with both adapters and deep-frozen item data.',
    caveat:
      'Requires the two adapters and data frozen with Object.freeze. The drop-in middleware stack has a separate gate.',
  },
  'equal-core-stack-opt-in': {
    tier: 2,
    weight: 5,
    metric: 'gib',
    also: 'rps',
    label: 'equal-core stack-opt-in',
    why: 'Measures four-worker throughput and memory with explicit cookie and access log adapters.',
    caveat: 'The drop-in middleware stack has a separate gate.',
  },
  'equal-core-realistic-stack': {
    tier: 1,
    weight: 8,
    metric: 'gib',
    also: 'rps',
    label: 'equal-core realistic-stack',
    why: 'Compares middleware throughput per GiB across workers on the same number of pinned cores.',
    caveat: 'RSS includes all workers. No memory cap is enforced. Compare raw throughput and p99 separately.',
  },
  'equal-core': {
    tier: 1, // review A: tier 1 w8, review B: tier 2 w7 -> tier 1 w8 (best cost-per-request proxy)
    weight: 8,
    metric: 'gib',
    also: 'rps',
    label: 'equal-core json-post (4 cores)',
    why: 'Compares JSON throughput per GiB on the same number of pinned cores.',
    caveat: 'RSS includes all workers. No memory cap is enforced.',
  },
  memory: {
    tier: 1,
    weight: 8,
    metric: 'rss',
    label: 'Resident memory after load',
    why: 'Resident memory affects how many instances fit on a host.',
    caveat:
      'The runner samples RSS just after traffic stops. Worker comparisons are separate. A snapshot cannot show leaks or peak memory.',
  },
  api: {
    tier: 1,
    weight: 7, // review A: 7, review B: 8; metric p99 vs rps -> rps (the 1.38x win is RPS)
    label: 'Public API: CORS, gzip, JSON (api)',
    metric: 'rps',
    why: 'CORS plus gzip plus JSON is a plain public API.',
    caveat: 'A proxy often does the gzip, so that part may not run in your deployment.',
  },

  // ---- Tier 2
  gc: {
    tier: 2,
    weight: 6,
    metric: 'gc',
    label: 'GC pause per 100k requests',
    why: 'GC pauses make p99 spikes and missed SLOs even when average RPS looks fine.',
    caveat: 'Only express-rs is recorded. It measures pause time, not whether a pause hits user latency.',
  },
  'json-post@4c': {
    tier: 2,
    weight: 6,
    label: 'JSON API on 4 cores (json-post@4c)',
    metric: 'rps',
    why: 'Shows if throughput scales across cores for bigger pods and VMs.',
    caveat: 'Most teams scale out many small pods, so 1c matters more than 4c.',
  },
  'sse-10k': {
    tier: 2,
    weight: 5, // review A: 6, review B: 5 -> 5 (only apps with streaming)
    metric: 'rss',
    label: 'SSE: 10,000 idle streams',
    why: 'Held connections decide memory per pod for chat, notifications and live feeds.',
    caveat: 'Idle streams do not test fan-out write load or reconnect storms.',
  },
  'dynamic-gzip': {
    tier: 2,
    weight: 5,
    label: 'Fresh JSON, gzip per request (dynamic-gzip)',
    metric: 'rps',
    why: 'Fresh JSON compressed per request is a real CPU cost when the app, not the proxy, compresses.',
    caveat: 'Most stacks compress at the proxy or CDN. A 22 KB reply is bigger than a typical API reply.',
  },
  'alpine-install': {
    tier: 2,
    weight: 4, // review A: 5, review B: 4 -> 4 (pass or fail, checked once)
    metric: 'pass',
    label: 'Alpine (musl) install and start',
    why: 'A native module that fails on musl or in a small image breaks the deploy.',
    caveat: 'Pass or fail only. Says nothing about runtime speed, arm64 or glibc.',
  },

  // ---- Tier 3: synthetic / micro-benchmark
  'static-gzip': {
    tier: 3, // review A: tier 2, review B: tier 3 -> 3 (a CDN serves static files)
    weight: 3,
    label: 'Static file, gzip (static-gzip)',
    metric: 'rps',
    why: 'A CDN or nginx serves static files in front of most apps.',
    caveat: 'The big win comes from an encoded cache. It does not apply to API traffic.',
  },
  'tls-h1': {
    tier: 3, // review A: tier 2, review B: tier 3 -> 3 (TLS ends at the load balancer)
    weight: 3,
    label: 'TLS, HTTP/1.1 (tls-h1)',
    metric: 'rps',
    why: 'Most deployments end TLS at the load balancer or ingress.',
    caveat: 'Matters only for mTLS meshes or edge nodes with no proxy.',
  },
  'equal-core-hello': {
    tier: 3,
    weight: 3,
    metric: 'gib',
    also: 'rps',
    label: 'equal-core hello (4 cores)',
    why: 'Framework overhead per core and per GiB with no middleware.',
    caveat: 'A small GET omits application middleware.',
  },
  'routes-1000': {
    tier: 3,
    weight: 3,
    label: '1,000 routes, late match (routes-1000)',
    metric: 'rps',
    why: 'Router lookup cost at scale. A late match in 1,000 routes is an edge case.',
    caveat: 'Real apps have 20 to 300 routes, and handler and I/O time dwarf routing time.',
  },
  'dynamic-br': {
    tier: 2, // rated with dynamic-gzip: same work (fresh JSON compressed per request), same caveat. Weight 4: brotli is rarer in-app.
    weight: 4,
    label: 'Fresh JSON, brotli per request (dynamic-br)',
    metric: 'rps',
    why: 'Brotli per request is CPU heavy. Few teams run it in the app.',
    caveat: 'A proxy usually does brotli, or it is set to a low level.',
  },
  hello: {
    tier: 3,
    weight: 2, // review A: 3, review B: 2 -> 2
    label: 'Hello: one route, tiny JSON (hello)',
    metric: 'rps',
    why: 'The cleanest framework-overhead number, good for engineering regression checks.',
    caveat: 'No production service is one route with a tiny reply. A hello win or loss predicts little.',
  },
  'static-br': {
    tier: 3,
    weight: 2, // review A: 3, review B: 2 -> 2
    label: 'Static file, brotli (static-br)',
    metric: 'rps',
    why: 'Precompressed static is the best case for a cache, and a CDN job in production.',
    caveat: 'A big multiple here can hide losses on rows that matter.',
  },
  'hello-pure': {
    tier: 3,
    weight: 1, // review A: 2, review B: 1 -> 1
    label: 'Hello, closure-free handler (hello-pure)',
    metric: 'rps',
    why: 'Ceiling of Rust route lowering for closure-free handlers.',
    caveat: 'Real handlers close over a database, config or logger, so lowering rarely applies. Upper bound only.',
  },
  'routes-pure': {
    tier: 3,
    weight: 1,
    label: '1,000 routes, closure-free handlers (routes-pure)',
    metric: 'rps',
    why: 'Two synthetic traits at once: 1,000 routes and closure-free handlers.',
    caveat: 'Weakest link to a real app. Never quote a high result as a headline.',
  },
  'tls-h2': {
    tier: 3,
    weight: 1,
    label: 'TLS, HTTP/2 (tls-h2)',
    metric: 'rps',
    why: 'HTTP/2 end to end into the app is rare. Load balancers speak HTTP/1.1 to the backend.',
    caveat: 'fulmine.js cannot run it, so there is no peer comparison.',
  },
  bridge: {
    tier: 3,
    weight: 1,
    metric: 'rps',
    label: 'Bare bridge',
    why: 'Only the Rust to V8 call cost. Useful to engineers, silent to users.',
    caveat: 'No HTTP stack or middleware. Never put it in a customer-facing comparison.',
  },
}

// A new or unknown row key never breaks the page: it shows as "unrated" in tier 3 until someone rates it here.
export const relevanceOf = (key) =>
  RELEVANCE[key] ?? {
    tier: 3,
    weight: 1,
    metric: 'rps',
    unrated: true,
    why: 'Not rated yet. Add this row to dashboard/src/relevance.js.',
    caveat: '',
  }

// Gaps in the benchmark suite, from the two reviews. Nothing here is measured. effort: S small, M medium.
export const NOT_MEASURED = [
  {
    name: 'I/O-bound handler (20-50 ms fake DB wait, 1,000+ connections)',
    why: 'Most Node services wait on I/O. Shows queueing, RSS per request in flight and loop fairness.',
    effort: 'S',
  },
  {
    name: 'Fixed-rate p99 and p99.9 (open loop, 50% and 80% of capacity)',
    why: 'SLOs are set at the load you run, not at saturation.',
    effort: 'S',
  },
  {
    name: 'Container limits (0.5 vCPU, 256 MiB cgroup) and cold start',
    why: 'Shows CPU throttling, OOM margin and start time inside real limits.',
    effort: 'M',
  },
  {
    name: 'Overload, graceful shutdown and restart (2x capacity, SIGTERM under load)',
    why: 'Backpressure, 503 behavior and dropped keep-alive requests on a rolling deploy.',
    effort: 'M',
  },
  {
    name: 'Soak with slow clients and large bodies (hours, RSS slope)',
    why: 'Leaks, buffer pinning and slow-client backpressure only show over hours.',
    effort: 'M',
  },
  {
    name: 'Ecosystem smoke (passport, express-session, multer, http-proxy-middleware, an ORM)',
    why: 'Third-party middleware compatibility is the top migration risk. The Express suite does not cover it.',
    effort: 'M',
  },
]
