# Changelog

All notable changes to **ai-os** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Brain-plug design document (`BRAIN-DESIGN.md`) — design
  only, not a runnable feature.** A Vietnamese design for
  attaching a real AI brain to ai-os later: the closed
  self-operating loop (scan → brain evaluates → enqueue →
  sandboxed run → verification → lessons into project
  memory), the sockets that already exist for it
  (improvements 22, 26, 27, 28/32/44, 29/30, 31/44, 46, 47),
  the four pieces designed here but **not built** (a
  "director" job kind whose output is new jobs under a strict
  in/out contract and per-run generation caps, standardized
  "sense" scan commands with structured output, a learning
  loop turning verification results and the effort ledger
  into memory entries with measurable criteria, and the
  safety fence for a brain: per-cycle budgets, network off by
  default, the existing policy gate, everything in the
  hash-chained journal), and a three-stage roadmap (A design
  — this document; B frame, runnable with any external agent
  command and no API key; C a real brain, gated on the
  owner's API-key and spending decision). No code changed.
- **Improvement 47: multiple queues.** Jobs can now belong to
  a named queue (`add --queue <name>`, or the optional queue
  field on the dashboard's add form); the job record gains a
  `queue` field, and queue files written by older versions
  load with every job in the always-present `default` queue,
  behaving exactly as before. Named queues are declared in
  `config.json` under a new `queues` key mapping each name to
  its own per-cycle caps `{maxJobsPerCycle, budgetPerCycle}`;
  the key is validated at startup with the project's usual
  discipline (a pure `findInvalidQueues` checker: names must
  match the queue-name format, at most 64 queues, both caps
  integers in range — a bad value is a `ConfigFileError`
  naming the queue and the field, and startup is refused).
  Enqueueing into an undeclared queue is refused at the gate
  with an error listing the queues that do exist, so no job
  can land in a queue that would never run. Cycle planning
  is now **round-robin across queues**: within a queue the
  existing priority order applies unchanged, and each pass
  gives every queue with room exactly one job, so a flooded
  high-priority queue cannot starve the others while global
  room remains. Each queue's own caps bind its jobs, and the
  global per-cycle caps remain the ceiling over the sum of
  all queues. `list` and `status` show a job's queue (only
  when it is not `default`, so single-queue output is
  unchanged), `status` gains a per-queue counts section when
  more than one queue exists, and the dashboard gains a
  Queue column in the job table plus the same per-queue
  section under the same condition. No journal event types
  were added or changed — the only trace is a note on the
  existing `job.enqueued` event for non-default queues, so
  old journals verify exactly as before. Honest limits:
  fairness is plain round-robin (no weights or priorities
  *between* queues), caps are per-cycle counts rather than
  true concurrency limits (a cycle still runs its selected
  jobs sequentially), and a queue removed from the config
  leaves its queued jobs deferred — never selected — until
  the queue is declared again.

## [0.8.0] — 2026-11-30

### Added

- **Improvement 46: full cron-expression schedules.** Jobs can
  now carry a standard 5-field cron expression (`add --cron
  "<expr>"`, or the optional cron field on the dashboard's add
  form) alongside the existing wall-clock shorthands. The new
  pure-domain parser (`src/domain/cron.ts`, no new
  dependencies) accepts `*`, single values, ranges (`9-17`),
  lists (`9,17`), steps (`*/15`, `9-17/2`, and `5/20` in the
  standard a-to-max reading) and English month/weekday
  abbreviations (`jan`, `mon-fri`); day-of-week `0` and `7`
  are both Sunday, with `7` normalized to `0`. The expression
  is validated at enqueue time — an invalid one is refused
  with an error naming the exact field and item (wrong field
  count, a 6th seconds field, an out-of-range value, a
  reversed range, a bad step, an `@macro`) — and stored
  normalized on the job record as `cronExpr`; queue files
  written by older versions load with `cronExpr: null`. The
  next run is computed by scanning local days in the process
  timezone through the same wall-clock conversion as the
  daily/weekly/monthly schedules, and after each `done` run
  the job re-schedules to the next match with the same
  `job.rescheduled.wallclock` journal event (no journal
  format change); a cron job that exhausts its retries stops
  at `failed` with `job.reschedule.skipped`, like the other
  schedules. The classic cron OR rule is implemented and
  documented in the README, the CLI help and the dashboard
  form: when both day-of-month and day-of-week are
  restricted, a day matches when either matches; a field
  counts as restricted unless it is a bare `*` with no step
  anywhere, so `*/2` in the day field is restricted — the
  same reading as the factory's cron-forge tool. Days that
  do not exist (31 February) never match, and an expression
  with no match within ten years fails with a clear error
  instead of hanging. Honest limits: no seconds field, no
  `@daily`-style macros, no Quartz extensions (`L`, `W`,
  `#`, `?`), and local times inside a DST spring-forward gap
  resolve through the shared wall-clock-to-UTC conversion.

## [0.7.0] — 2026-11-30

### Added

- **Improvement 45: unmeasured verification is now visible on
  the web dashboard.** Improvement 41 put a job in the status
  report's `verifications` map only when at least one of its
  verification runs was actually measured, so on the dashboard
  a job whose verification ran but was never measured looked
  exactly like a job that never verifies — while the `stats`
  command (improvement 34) has always told the two apart. The
  map now carries every job whose verification step ran at
  least once (`verifiedRuns > 0`), with the same summary shape
  as before, and the dashboard's duration label appends a
  distinct segment for the ran-but-unmeasured case —
  "kiểm chứng: N lần (chưa đo được thời lượng)" — next to the
  unchanged measured segment "kiểm chứng: tổng <duration>
  (N lần đo được)". Jobs that never verify still have no map
  entry and keep the exact previous label, a dashboard with
  no verification anywhere still renders byte-for-byte as
  before, and no total is ever shown for an unmeasured step —
  the "unmeasured ≠ 0" discipline of improvement 34 is kept;
  only the *absence* of measurement is now stated instead of
  hidden. No journal format or measurement changes: this is
  purely the display layer consuming improvement 34's data.

## [0.6.0] — 2026-11-30

### Added

- **Improvement 41: verification duration on the web dashboard.**
  Improvement 34 recorded each run's verification-step duration
  in the effort ledger and showed it in the `stats` command, but
  the web dashboard's Duration column still showed only the job
  run itself. The status report now carries a `verifications`
  map (job id → verified runs / measured verified runs / total
  measured verification duration), built from the same run-stats
  aggregation as the existing `durations` and `injections` maps,
  and the dashboard's duration label appends a verification
  segment — "kiểm chứng: tổng <duration> (N lần đo được)" —
  for jobs present in that map. A job enters the map only when
  at least one of its verification runs was actually measured
  (total non-null): jobs that never verify, and jobs whose
  verification ran but was never measured, keep the exact
  previous label — no fabricated number for an unmeasured step,
  and a dashboard with no measured verification anywhere
  renders byte-for-byte as before. No journal format or
  measurement changes: this is purely the display layer
  consuming improvement 34's data.
- **Improvement 42: batched OTLP trace export.** Improvement
  38 POSTed every span separately — a run with a verification
  step cost two requests for one trace. The spans of one job
  run now travel in a single OTLP payload: the kernel appends
  all of the run's spans to the local trace file first, then
  calls the `TraceExporter` port exactly once with the whole
  batch (`exportSpans`, replacing the per-span `exportSpan`),
  and the HTTP exporter sends one POST whose single
  `resourceSpans` → `scopeSpans` carries every span in
  recording order (a new pure builder,
  `buildOtlpTracePayloadForSpans`; the single-span builder
  remains and is now the batch-of-one case of the same code
  path). The batching point is the run, synchronously inside
  the run's own trace recording — deliberately no time-based
  background queue, so one-shot CLI invocations cannot lose
  spans at process exit. Failure semantics are unchanged and
  now batch-scoped: one attempt per batch, no retries, and a
  failed POST degrades to exactly one
  `job.trace.export_failed` journal event whose message
  states the batch size; the run's outcome and the local
  trace file are untouched. One deliberate strengthening over
  improvement 38: export now happens only after *all* of the
  run's spans are stored, so a mid-run trace-store failure
  exports nothing instead of a partial trace (the stored
  spans remain the system of record either way). The
  `tracingExport` config is untouched — same `{url,
  timeoutMs}` shape, same validation, absent/`null` still
  means no exporter and no network at all.
- **Improvement 44: project-memory write caps moved into
  config.** Improvement 31 made the memory *injection*
  (read) caps configurable but left the three *write* caps
  of the improvement-28 memory store as hard-coded
  constants. They are now `PolicyConfig` keys —
  `memoryWriteMaxEntriesPerRun` (default 5, range
  1–1,000), `memoryWriteMaxEntryChars` (default 1,000,
  range 1–100,000) and `memoryWriteMaxStoreChars`
  (default 200,000, range 1–10,000,000) — with defaults
  exactly equal to the old constants, so a config file
  without the new keys behaves byte-for-byte as before.
  `planMemoryWrites` and `describeMemorySkipReason` take
  an optional `MemoryWriteCaps` set (defaulting to the
  old constants); the kernel builds the effective set
  from config and passes it on both write paths (agent
  harvest and the operator's `memory add`), so journal
  skip reasons now name the *effective* cap. Validation
  mirrors improvement 31: `MEMORY_WRITE_CAP_RANGES` +
  the pure `findInvalidMemoryWriteCap` finder, checked
  at startup in the composition root — a non-integer or
  out-of-range value is a `ConfigFileError` naming the
  field and the OS refuses to start. The 120-character
  topic cap stays a constant (topics are truncated
  labels, not rejected content — a formatting rule, not
  a capacity limit), and the injection caps of
  improvement 31 are unchanged.

## [0.5.0] — 2026-11-30

### Added

- **Improvement 38: OTLP trace export over HTTP.**
  Improvement 29 recorded spans only to the local
  `<data>/traces.jsonl`; they can now also be shipped
  to an external observability system. A new optional
  `tracingExport` policy key — `{ "url": ...,
  "timeoutMs": ... }`, absent or `null` by default —
  names an OTLP collector endpoint (for example
  `http://localhost:4318/v1/traces` of a local
  OpenTelemetry Collector; Jaeger and Grafana Tempo
  accept the same protocol). After each span is safely
  appended to the local trace file, the kernel pushes
  it through a new `TraceExporter` port (HTTP
  implementation in infra) as a standard OTLP/JSON
  payload: one pure builder in the domain translates
  the flat local span shape into real
  `resourceSpans` / `scopeSpans` / `spans` with typed
  `{key, value}` attributes (integers as `intValue`
  strings, per protobuf JSON), numeric span-kind
  (SPAN_KIND_INTERNAL) and status enums, and a minimal
  resource (`service.name = "ai-os"`). The key is
  validated at startup like every other config key —
  the URL must parse as http/https and `timeoutMs`
  (optional, default 5000) must be an integer within
  100–60000, otherwise startup stops with a
  `ConfigFileError` naming the field; with the key
  absent no exporter is constructed and no network
  connection is opened for traces. Export is strictly
  secondary: exactly one attempt per span, no silent
  retries, and any failure (network error, non-2xx
  reply, timeout) is swallowed into a
  `job.trace.export_failed` journal event with a
  shortened reason — a run's outcome never changes and
  the span stays in the local file. Content capture
  remains absolutely off on the export path: the
  payload carries exactly what the span carries
  (metadata and character lengths, never prompt or
  output content), asserted by tests at both the kernel
  and the HTTP layer, the latter against a real local
  HTTP server. Tests 620 → 637 passed / 5 skipped.
- **Improvement 36: `--version` flag for the CLI.** The
  CLI had no version flag from v0.1 to v0.4.0 (the
  version showed only as the help banner's release-line
  label and inside package.json). `ai-os --version`,
  `ai-os -v` and the `version` subcommand now print
  exactly one line — the version itself — and exit 0.
  The single source is the `version` field of the
  package's own `package.json`, read at runtime by a
  small reader in the ui layer: the module sits two
  levels below the package root in both the source
  tree (`src/ui/`) and the built tree (`dist/ui/`), so
  one relative path resolves correctly in dev, in
  tests and in the published tarball — no
  build-generated constant that can drift, no second
  hard-coded copy. The entry point (`src/main.ts`)
  answers a version request BEFORE loading config or
  building any infrastructure (and `runCli` recognizes
  it too, for programmatic/test callers), so it works
  in any directory: no data dir need exist and a
  broken `config.json` does not block it — verified
  end-to-end against a deliberately corrupted config.
  Recognition is first-argument only: after a
  subcommand (e.g. `add --version`) the flag keeps
  that subcommand's pre-existing meaning. The help
  text gains a `--version | -v | version` entry; the
  help banner is unchanged. Tests 612 → 620 passed /
  5 skipped.
- **Improvement 35: selective per-file worktree merge.**
  `apply-worktree` (improvement 19) gains
  `--files <path1,path2,...>`: only the listed manifest
  paths are conflict-checked and merged back to the
  source — a selected file the run deleted in the copy
  is deleted at the source exactly as in a full merge —
  while unselected changes stay untouched in the source
  and a conflict on an unselected file does not block
  the merge (the CLI note and the refusal/success
  messages say so explicitly). The selection is
  validated by a pure helper before anything is planned
  or written: absolute paths, backslash/drive-letter
  forms, `..` segments escaping the tree, empty entries
  and paths not present in the manifest are all clear
  errors with nothing merged (atomic at the decision
  level); the merge applier re-checks the selection as
  defense in depth, and its deletion-geometry guard now
  considers only the selected deletions. The job record
  gains `worktreeAppliedFiles` (pre-35 records load
  with an empty list): a selective merge records the
  merged paths there instead of marking the manifest
  applied, so the remaining paths can be merged later —
  by another `--files` call or by a plain
  `apply-worktree`, which then targets only what
  remains. Re-selecting an already-merged path is a
  clear error rather than a fake conflict, and the
  manifest is marked applied only when the merged set
  covers every manifest path. The `job.worktree.applied`
  journal event of a selective merge lists the merged
  files and the number of skipped changes; a completing
  merge's event says the manifest is now fully merged.
  Without `--files` on a never-partially-merged
  manifest, behaviour, messages and journal events are
  byte-for-byte improvement 19's (locked by an exact
  message assertion in the tests). `artifacts` also
  notes which paths were already merged selectively.
  Tests 603 → 612 passed / 5 skipped.
- **Improvement 34: verification duration in the effort
  ledger.** The verification step of improvement 27 was
  the one part of a run the effort ledger did not
  measure: the run-end record carried only the main run's
  metrics. A run that goes through verification now
  records a separate optional `verifyDurationMs` on the
  same run-end journal event (`job.done` / `job.failed` —
  a verify-failed run carries it too, since the step did
  run). The value follows the ledger's source discipline:
  the verify worker's own monotonic measurement when it
  reports one (at the assembly point the verify worker is
  the shell worker), falling back to the wall-clock span
  around the verify call, and `null` when the step ran
  but nothing could measure it — never a fabricated 0.
  The main `durationMs` is unchanged and never includes
  verification time, so the two numbers add up to the
  run's whole machine time without either losing its
  meaning. The field follows the backward-compatibility
  discipline of the byte fields of improvements 24/25/28:
  absent entirely on runs that never went through
  verification (no verify command, or the main run failed
  first), and outside the journal hash chain's canonical
  form, so journals written before this change — with or
  without the field — verify exactly as before.
  `computeRunStats` aggregates it per job and system-wide
  as `verifiedRuns` (runs whose record carries the
  field), `measuredVerifiedRuns` (of those, the ones with
  a measurement) and `totalVerifyDurationMs` (sum over
  measured runs; `null` when no verified run measured —
  the same "unmeasured is null, never 0" honesty as CPU
  time), and `ai-os stats` prints a verification segment
  on a job's line and on the totals line only when
  verified runs exist, leaving output for never-verified
  jobs byte-for-byte unchanged. Tests 594 → 603 passed /
  5 skipped.

- **Improvement 33: trace timeline (waterfall) on the
  dashboard.** The tracing spans of improvement 29 were
  only readable through the CLI `trace` command; the web
  dashboard now renders them as a timeline section,
  "Dòng thời gian lần chạy gần nhất". It shows the most
  recent runs that have spans (at most five, newest
  first): each run is a block titled with the job's
  title, the run's start time and the trace id, and each
  span is a labelled row — GenAI span name, OK/ERROR
  status, duration computed from the span's own nano
  timestamps, and model/token/exit-code figures only
  when the span carries them — above a bar positioned
  and sized by time within the run's window, coloured
  green for OK and red for ERROR. The verification
  child span is indented under its root span and marked
  as the verification step. The dashboard reads spans
  through the same `TraceStore` port as the CLI
  (`Kernel.listTraces` via `fetchDashboardPage`) and,
  like the other read surfaces, does not depend on the
  `tracing` switch — the switch governs writing spans,
  not reading them. With no spans the section is absent
  and the page is byte-for-byte unchanged (the bars use
  inline styles only, so not even a stylesheet rule is
  added); a trace read error — store not wired in this
  composition, or mid-file corruption — likewise leaves
  the section absent, following the precedent of the
  token section in `stats`: an observability extra
  never breaks the main surface, and the `trace`
  command remains the surface that reports read errors.
  Pure server-rendered HTML/CSS (no JavaScript, no new
  dependency), and span data (span names, model names)
  is HTML-escaped like every other value on the page.
  Tests 587 → 594 passed / 5 skipped.

- **Improvement 32: memory remove command.** The project
  memory store (improvement 28) was append-only: a wrong
  entry could only be corrected by appending a newer one.
  Entries now carry a **stable id** — `memoryEntryId` in
  `domain/memory.ts`, 16 lowercase hex characters derived
  purely from the entry itself (`at + source + topic +
  content`, FNV-1a 64-bit). The id is never stored on
  disk, so entries written before ids existed have one
  the moment they are read, the `entries.jsonl` format is
  byte-for-byte unchanged, old stores read and prune
  exactly as new ones, and an entry's id does not move
  when other entries are removed. `memory list` (and
  `memory search`) now print each entry's id, and the
  new `memory remove "<id>"` command deletes that entry
  through the kernel (`Kernel.removeMemory`, a new
  `remove(id)` method on the `MemoryStore` port): the
  entry is never injected into an agent prompt again,
  and the removal is recorded in the hash-chained
  journal as `memory.removed` with the id, the topic, an
  80-character content preview and the entry's
  provenance — the audit trail lives in the journal, not
  in the store file. An unknown or missing id is a loud
  error and the store is left unchanged, mirroring
  `memory add`'s operator discipline; like the other
  `memory` commands, removal works whether or not the
  `agentMemory` switch is on, and agent jobs never reach
  this path — their writes stay append-only proposals.
  Underneath, `FileMemoryStore.remove` rewrites the
  store file **atomically** under the data lock (temp
  file + fsync + rename + directory fsync via the shared
  `writeFileAtomic`, the queue store's discipline),
  deliberately *not* via tombstone lines: a tombstone
  would add a second line shape every reader must carry
  forever, and a tombstone truncated by a crashed append
  would be skipped by the reader — silently resurrecting
  the removed entry. The rewritten file stays plain
  entry-only JSONL under the existing corruption
  discipline, and a crash mid-removal leaves either the
  old or the new file whole. Tests 573 → 587 passed /
  5 skipped.

## [0.4.0] — 2026-11-30

### Added

- **Improvement 31: injection caps in config + injected-bytes
  display.** The four caps that bound what the kernel appends
  to an agent job's prompt — per-dependency and total
  characters for dependency context (improvement 25),
  per-entry and total characters for project memory
  (improvement 28) — were hard-coded constants; they are now
  `config.json` keys on `PolicyConfig`:
  `agentContextPerDependencyChars` (default 3,000),
  `agentContextTotalChars` (default 8,000),
  `memoryPerEntryChars` (default 1,000) and
  `memoryTotalChars` (default 4,000). The defaults are
  exactly the old constants and `buildDependencyContext` /
  `buildMemoryContext` take the caps as a parameter whose
  own default is those constants, so a config file that
  omits the keys produces byte-for-byte the same injected
  prompts as before — existing configs load unchanged. Each
  cap must be an integer in range (per-part caps
  1 – 100,000; totals 1 – 1,000,000, spec table
  `INJECTION_CAP_RANGES` in `domain/policy.ts`); the pure
  `findInvalidInjectionCap` check runs at startup and a
  wrong-typed or out-of-range value aborts with a
  `ConfigFileError` naming the field, its range and the
  current value — the same fail-loud discipline as the
  boolean behaviour switches. The effective cap of each
  part stays `min(per-part, remaining total)`, so a total
  below the per-part cap is valid, and the truncation /
  omission notes inside the prompt now name the *effective*
  total instead of the old constant. The memory **write**
  caps (entry length, writes per run, store size) are
  deliberately out of scope and remain constants. Display:
  the run-stats aggregation (`domain/stats.ts`) now also
  tracks each job's latest-run `injectedContextBytes` /
  `injectedMemoryBytes` — taken from the run-end ledger
  record of the *latest* run, so a later run that injects
  nothing resets them to absent rather than leaving stale
  figures — and `buildStatusReport` exposes them as an
  `injections` map containing only jobs that actually
  injected. `status` prints one extra line for such jobs
  (`ngữ cảnh đã tiêm: X byte (phụ thuộc) + Y byte (bộ nhớ)`,
  each side only when that side was injected — it now reads
  the full journal for the aggregation, like `stats`
  already did), and the dashboard's outputs section shows
  the same line per job block; jobs without injection
  render exactly as before on both surfaces. Verified end
  to end with the built CLI: a string cap and a zero cap
  each abort startup with exit 1 and the field/range/value
  message, a small valid cap pair starts normally. Tests
  559 → 573 passed / 5 skipped.
- **Improvement 30: real token counts for agent runs (usage
  side channel).** Improvement 29's spans could only carry
  token attributes when a worker reported them through
  `WorkerResult.usage` — and none did, because an agent
  command's stdout/stderr are merged into the job's output
  (which also feeds dependency context and memory harvest),
  leaving no clean channel back. This improvement builds
  that channel as a small file. On every agent run the
  agent worker sets an `AIOS_USAGE_FILE` environment
  variable whose value is just a *file name*
  (`.aios-usage.json`), resolved against the run's working
  directory: every sandbox backend makes the job's private
  directory the working directory but at a different
  absolute path (the real path for direct/namespace runs,
  `/work` inside the filesystem jail, a Docker container
  or a microVM), so a bare name is the only form valid
  everywhere — a host absolute path was the first design
  and was caught, before release, not existing inside the
  jail at all. The bundled `adapters/openai-agent.mjs`
  now, after a successful call, writes the endpoint's
  usage figures to that file — `prompt_tokens` →
  `inputTokens`, `completion_tokens` → `outputTokens`,
  plus the model that actually responded (falling back to
  the configured model when the response omits it) — and
  only when the response carries at least one usable
  count; it never prints usage to stdout/stderr, and a
  failed write is swallowed so reporting can never fail a
  successful run. The worker reads the file when the run
  settles, validates it strictly (the file is untrusted
  third-party output: malformed JSON, a non-object root,
  a non-integer/negative/unsafe token count, or a model
  that is not a short control-character-free string each
  discard the *whole* file; at least one count must be
  present; unknown fields are ignored), fills
  `WorkerResult.usage`, and deletes the file in the same
  settle step — before the kernel inventories artifacts
  or diffs a worktree, so the usage JSON never lands in a
  job's record, output or artifacts. A same-named file
  left by a previous attempt of the same job (the private
  directory is shared across attempts) is removed before
  the run starts, so stale numbers are never misread.
  Custom agent commands may write the same file to report
  their own usage; commands that never write it behave
  exactly as before, and the key-hiding proxy
  (improvement 26) is untouched — usage rides in the API
  response body, which the adapter reads the same way
  through the proxy. Verified end to end through the real
  CLI against a local OpenAI-format stub returning fixed
  usage (123 in / 45 out, model `stub-model-e2e`): the
  job's `invoke_agent` span carries exactly those figures,
  `trace` prints them, `stats` totals them with 1/1
  coverage, the job output is the stub's answer only, and
  no usage file remains — repeated through the key-hiding
  proxy and with a usage-writing agent inside the
  filesystem jail (working directory `/work`). Honest
  limits: an agent that changes its own working directory
  before writing, or a CLI agent that re-invokes the
  adapter from a different directory, writes the file
  somewhere the worker never looks — usage is then simply
  absent, never wrong; endpoints that omit `usage` from
  their responses likewise report nothing. Tests 534 →
  559 passed / 5 skipped.
- **Improvement 29: OpenTelemetry GenAI tracing (JSONL spans).**
  Every finished job run can now also be recorded as spans in
  `<data>/traces.jsonl` — one JSON object per line, hand-written
  to the OpenTelemetry GenAI semantic conventions (no OTel
  library, no new dependency). A run produces one root span —
  `invoke_agent` for agent jobs, `execute_tool` for shell/mock
  jobs (a shell command executed by the OS is a tool execution
  from a GenAI system's point of view; the span name stops at
  the operation because the kernel has no single trustworthy
  agent/tool target name — the configured agent command is
  already journaled, masked, as `job.agent`) — plus a child
  `execute_tool` span for the run's verification step
  (improvement 27) when it ran, linked by `parentSpanId` and
  marked `ai_os.verify: true`. Span shape follows OTLP/JSON
  (hex `traceId`/`spanId`, `startTimeUnixNano`/
  `endTimeUnixNano` as strings, `status.code` of
  `STATUS_CODE_OK`/`STATUS_CODE_ERROR` carrying the run's
  *effective* outcome — a verify-failed run is an ERROR span
  with `ai_os.verify_failed: true`, a timeout carries
  `ai_os.timed_out: true`) with two documented
  simplifications: attributes are a flat key→value object
  instead of OTLP's `{key, value}` array, and `kind` is the
  string `"internal"` (every run is a local child process).
  Attributes: `gen_ai.operation.name`, `ai_os.job.id`,
  `ai_os.job.kind`, `ai_os.exit_code` when present, and
  `ai_os.prompt.chars`/`ai_os.output.chars` — character
  *lengths* only. **Content capture is OFF, absolutely:** no
  prompt, output or command text ever lands in a span (the
  GenAI content attributes are opt-in upstream; ai-os never
  writes them). Gated by the new `tracing` policy switch
  (default **off**; a non-boolean value in `config.json`
  aborts startup with a `ConfigFileError`, like
  `outputFilter`/`agentMemory`) — off means no spans and no
  trace file, behaviour exactly as before. The store follows
  the journal's corruption discipline (truncated last line
  tolerated with a `readWarning()`, mid-file corruption or a
  malformed span is a hard `TraceCorruptionError`) but has no
  hash chain: it is observability data, not the audit log,
  and a failed trace write degrades to a `job.trace.error`
  journal event and **never changes a run's outcome**.
  Operator surface: `trace <jobId>` prints the per-run
  timeline (span, duration computed from the spans' own
  timestamps, status, model/token figures when present), and
  `stats` appends a per-job token section aggregated from
  the trace file that states its coverage. **Honest limits:**
  token counts and the model name appear only when a worker
  reports them through the new optional `WorkerResult.usage`
  port field (`gen_ai.request.model`,
  `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`)
  — and no current worker does: the bundled
  `adapters/openai-agent.mjs` receives `usage` from the API
  but discards it, because an agent command's stdout/stderr
  are merged into the job's output (which feeds dependency
  context and memory harvest), leaving no clean side
  channel; the kernel never estimates tokens from text
  length, so today's real spans carry no token attributes
  and `stats` says so instead of printing a fake zero. Span
  timestamps come from the OS wall clock at millisecond
  precision (the nano fields end in six zeroes), and
  trace/span ids are derived deterministically from the
  run's identity (job id + start time + attempt number) —
  unique per run, not cryptographic. Tests 509 → 534
  passed / 5 skipped.
- **Improvement 28: long-term project memory for agent jobs.**
  A shared, per-project memory store so agent runs stop
  starting from a blank slate. The store lives at
  `<data>/memory/entries.jsonl` — append-only JSONL (one
  `{topic, content, source, at}` object per line), chosen
  because the store is machine-read/machine-written and
  grows by appending, exactly like the journal (it follows
  the journal's corruption discipline — a truncated last
  line from a crash mid-append is tolerated with a
  `readWarning()`, mid-file corruption or a malformed entry
  is a hard `MemoryCorruptionError` — but carries no hash
  chain: it is a working store, not the audit log, and every
  write/skip is recorded in the hash-chained journal). It is
  kernel-managed and sits **outside every job's sandbox**:
  agents never touch it directly. Reading: with the new
  `agentMemory` policy switch on (default **off**; a
  non-boolean value in `config.json` aborts startup with a
  `ConfigFileError`, like `outputFilter`), the kernel
  attaches the entries relevant to an agent job's prompt
  before the run — relevance is simple keyword overlap
  (tokens of 3+ characters shared between prompt and
  topic+content, most relevant first, newest first on
  ties), capped at 1,000 characters per entry and 4,000
  total with truncations announced inside the prompt,
  following improvement 25's discipline exactly (stored
  record keeps the original prompt; dedicated
  `job.memory.injected` journal event with per-entry byte
  counts; `injectedMemoryBytes` in the run's ledger
  metrics). Writing: after any agent run, the kernel
  harvests `AIOS-MEMORY: <topic> | <content>` lines from
  the run's full raw output and writes them stamped with
  provenance (job id + clock time) — the agent proposes,
  the kernel writes. Write caps: content ≤ 1,000 chars
  (longer is skipped, never truncated mid-fact), topic
  truncated at 120, at most 5 entries per run, exact
  duplicates (same topic + content) refused, store capped
  at 200,000 chars; skips are journaled as
  `job.memory.skipped` with per-entry reasons and **never
  fail the job**, and store read/write errors inside a
  cycle degrade to `job.memory.error` events instead of
  breaking the cycle (the worktree-bookkeeping precedent).
  The operator surface is `memory list`,
  `memory add "<topic>" "<content>"` (source `cli`,
  journaled as `memory.added`, same caps but a refusal is
  a loud error) and `memory search "<keyword>"` — all
  available with the switch on or off; the switch governs
  only the agent jobs. Shell jobs are never injected into
  and never harvested; with the switch off or no store
  assembled, behaviour is byte-for-byte as before. Verified
  end to end through the real CLI with a stub agent worker:
  run 1's `AIOS-MEMORY:` line landed in the store with its
  job-id provenance, run 2 received that entry inside its
  prompt (echoed back by the stub), and run 2's repeated
  proposal was refused as a duplicate. Honest limits:
  relevance is plain keyword matching — no embeddings or
  semantic ranking — and there is no delete/edit command
  yet; a wrong entry is corrected by appending a newer one
  (preferred on equal relevance). Tests 479 → 509 passed /
  5 skipped.
- **Improvement 27: verification step (the judge).** A job can
  carry an optional verify command (`add --verify "<cmd>"`,
  stored as `verifyCommand` on the record) — the judge of the
  planner/worker/judge pattern. After every **successful** run,
  the kernel runs the verify command through the same shell
  worker and sandbox, in the job's own private working
  directory, with the run's **full raw output on its stdin**
  (the worker port gained an optional stdin input for this).
  Exit 0 → the run is `done`, the record carries
  `verified: true` and the journal logs `job.verified`. A
  non-zero exit or a timeout (the verify run inherits the
  job's own timeout) → the journal logs a distinct
  `job.verify_failed` event with the exit code and the run
  counts as **failed**, so the existing retry policy re-runs
  the job *and* the verification; recurring jobs reschedule
  only on a verified `done`, and dependents unblock only on a
  verified `done`. A job whose main run failed is never
  verified. The policy gate screens the verify command
  against exactly the same denylist as the main command —
  a forbidden verify command blocks the job before anything
  runs. `status` shows a one-line verified / verify-failed
  marker for jobs whose latest run was verified, and the
  dashboard marks such jobs in the queue table. Records
  written before this feature load with both new fields
  `null` (no verification); jobs without a verify command
  behave byte-for-byte as before. One environment finding
  along the way: `execFile`'s `input` option never delivered
  EOF to the child on this machine (stdin-reading commands
  hung until the timeout), so the shell worker now writes
  stdin by hand and ends it, swallowing EPIPE. Honest limits:
  for worktree jobs, verification runs in the job's private
  directory, not inside the run's copy; and the verify run's
  duration is not in the effort ledger (the ledger keeps the
  main run's metrics). Tests 461 → 479 passed / 5 skipped.
- **Improvement 26: key-hiding proxy for agent jobs.** The
  second half of the Docker Sandboxes pattern recorded in the
  scouting log (the disposable-microVM half landed as
  improvement 23): a host-side credential proxy, so the agent
  worker never sees the real API key at all. New opt-in block
  `"agentWorker.keyProxy"` in `config.json` — `enabled`
  (default **off**; off means behaviour exactly as improvement
  22), `upstream` (the real API base URL), `keyEnv` (the NAME
  of the environment variable holding the key — the value is
  never in the file, per improvement 22's discipline),
  `urlEnv` (the variable the proxy URL is handed to the agent
  in; default `AIOS_AGENT_API_URL`, the bundled adapter's
  variable) and `port` (default 0 = OS-chosen per run). The
  block is strictly validated at startup like the other safety
  switches: a non-boolean `enabled`, a non-URL `upstream` or a
  malformed variable name aborts startup with a
  `ConfigFileError` instead of silently changing where the key
  flows. When on, each agent run starts a local HTTP proxy
  (`src/infra/keyProxy.ts`) bound to `127.0.0.1` only and
  living exactly as long as the run: the agent's environment
  receives a randomly generated per-run placeholder in the key
  variable and the proxy URL in the URL variable — the real
  key is *not* passed down even when its variable is listed in
  `envPassthrough`. The proxy forwards method, path, query,
  headers and body untouched after swapping
  `Authorization: Bearer <placeholder>` for the real key; a
  wrong or missing placeholder is refused with a 401 and
  nothing is forwarded; proxy error messages are scrubbed of
  the key. A missing key variable fails the job clearly before
  the agent starts. Verified end to end against a local
  OpenAI-compatible stub server: the agent sees only the
  placeholder, the upstream receives the real key, a
  wrong-token agent gets a 401 with zero upstream requests,
  proxy-off runs behave exactly as improvement 22, and a
  kernel-level test scans **every file under the data
  directory** (queue, hash-chained journal, sandbox) after a
  proxied run and asserts the real key appears nowhere.
  Honest limits: the placeholder is a live, credit-spending
  credential *through the local proxy* for the run's duration
  (useless at the upstream itself, dead with the run, never
  written down); only Bearer-token HTTP APIs fit the pattern;
  and the agent must be able to reach the host loopback, so
  Docker/microVM sandboxes (which have their own loopback)
  still use the `envPassthrough` path. Tests 451 → 461
  passed / 5 skipped.
- **Improvement 25: dependency context injection + filtered-output
  display.** The filtered output of improvement 24 now has
  consumers. (1) *Injection*: when an **agent job** has
  dependencies, the kernel appends each finished dependency's
  `agentOutput` to the prompt handed to the agent worker
  (falling back to the raw `output` when no filtered copy
  exists, e.g. `outputFilter` off or a legacy record), so a
  chained agent job actually reads what the previous steps
  produced. The stored job record keeps the original prompt;
  the enriched prompt exists only for that run, passed as a
  copy. Caps are documented constants in `domain/kernel.ts`:
  3,000 characters per dependency, 8,000 characters total;
  a truncated section carries an in-prompt note, and
  dependencies skipped because the total cap was reached are
  counted in a closing note. The policy gate still evaluates
  the job's own prompt exactly as before — injected text is
  output data from already-gated, completed jobs, not a new
  command. Shell jobs are never injected into. A dedicated
  `job.context` journal event lists each dependency's
  injected byte count, and the run-end ledger metrics gain
  `injectedContextBytes` (absent when nothing was injected;
  the canonical hash-chain content is unchanged, so existing
  journals still verify). (2) *Display*: the CLI `status`
  view and the web dashboard now show the filtered copy next
  to the raw output, with the byte saving, whenever the two
  differ; when they are equal only the raw output is shown,
  as before. Measured end to end with the built CLI kernel
  and a stub agent worker (fake 60-commit `git log`): raw
  dependency output 12,110 bytes → filtered 1,791 bytes
  injected into a 2,031-byte prompt (the raw text would have
  made it 10,319 bytes longer). Tests 439 → 451 passed /
  5 skipped.
- **Improvement 24: embedded output filter (from tok-forge).**
  The output filters of the companion tool tok-forge are ported
  to TypeScript as a pure domain module
  (`src/domain/outputFilter.ts`) and wired into the kernel's
  run-finish path. Every finished run now stores, next to the
  raw worker output (`job.output` — unchanged, still what the
  journal and artifacts keep), a filtered view
  (`job.agentOutput`) for downstream agent jobs: one line per
  commit for `git log`, a compact branch/staged/unstaged/
  untracked summary for `git status`, changed lines with long
  context runs collapsed for `git diff`, passing tests
  collapsed to a count with failures kept for test-runner
  output, capped listings for `ls`/`tree`, per-file caps for
  `grep`/`rg`, and head+tail truncation with repeated-line
  collapsing for any other long output. The filter is chosen
  from the job's command line (test output is also recognised
  by content). Two hard rules: **fail-open** — a filter error
  or an unrecognised format yields the raw output — and
  **never longer** — a result that is not shorter than the raw
  output is discarded. New policy switch `outputFilter`
  (`config.json`, default `true`); with it off, no filtered
  view is computed and behaviour is exactly as before. Run-end
  journal metrics records gain `outputBytes` /
  `filteredOutputBytes` when the switch is on, so the saving
  is part of the hash-chained record. Measured end-to-end
  through the CLI on a fake 60-commit repository (filesystem
  isolation off for that run, because this machine's `git` is
  a wrapper script that needs `/dev/fd`, unavailable inside
  the jail): `git log` 17,862 → 1,791 bytes (**−90.0%**),
  `git status` on a dirty tree 605 → 74 bytes (**−87.8%**).
  Known limits, inherited from tok-forge: unusual output
  formats (e.g. `git log --stat`, watch-mode test runners,
  forced colour) may not be recognised and pass through raw;
  a failing test whose *name* contains the word "passing" or
  "failing" can be miscounted by the test filter.
- **A third sandbox backend: local microVMs** (`workerSandbox:
  "microvm"` in `config.json`; see the new
  `src/infra/microvmSandbox.ts`). Following the Docker
  Sandboxes shape — one disposable machine per run, its own
  kernel, network policy decided on the host side — a run can
  now execute inside a single-use **microVM** instead of a
  container: unlike a container, the job does **not** share
  the host kernel. ai-os contains no hypervisor: it writes a
  per-run **VM spec** (JSON: kernel and rootfs paths from the
  new `workerMicroVmKernelPath` / `workerMicroVmRootfsPath`,
  RAM taken from the run's `workerMemoryLimitMb`, vCPUs from
  the new `workerMicroVmCpus`, the job directory as the only
  host-shared writable area at `/work`, the payload as a raw
  command line or argv) and hands it to an owner-configured
  **runner command** (`workerMicroVmRunner` — a
  Firecracker-style wrapper) under a two-verb contract:
  `run --spec <file> --name <name>` boots the VM, forwards
  stdio, exits with the job's exit code and destroys the VM;
  `kill <name>` destroys it by name — the force-kill sequence
  for timed-out runs, because killing the runner process does
  not guarantee the VM is gone. **Network is off in the spec
  by default** (no network device is declared at all); the
  only exception is the existing per-agent `agentAllowNetwork`
  switch, which declares the device, and the run's isolation
  note then states loudly that the network was ON. Secrets
  follow the Docker backend's rule from the real-AI wiring:
  the spec carries environment variable **names only**
  (`envNames`) — the runner, spawned by the worker with the
  job's scrubbed env, reads the values from its own process
  environment, so key values appear neither in the spec file
  nor on the runner command line. MicroVM runs record
  CPU/peak memory as null in the effort ledger (the host
  `/proc` sampler only sees the thin runner process), exactly
  like Docker runs. Selecting `"microvm"` without a usable
  runner (not configured, binary not answering its probe, or
  kernel/rootfs not configured) **degrades loudly down the
  chain** — microVM → Docker → namespaces — with a prominent
  warning at the head of the isolation note at each step; the
  journal records the level that actually ran, and no path
  runs unsandboxed. All new config keys are optional with
  safe defaults (the backend stays `"namespaces"`; runner,
  kernel and rootfs default to empty = unconfigured), so
  existing data directories and configs behave exactly as
  before. Honest verification note: the development machine
  has **no KVM and no real microVM runner**, so the backend
  is covered by unit tests over the pure spec builder plus
  end-to-end worker tests against a fake runner executable
  that emulates the runner contract (boot/run/kill semantics),
  and real-VM integration tests exist but **skip** where no
  runner or KVM is present. Test count 397 → 419 passed (+2
  real-VM integration tests skipped on machines without a
  runner).

## [0.3.0] — 2026-11-29

Third release. The calendar catches up with the clock (weekly and
monthly wall-clock schedules), every run now leaves an effort record
(duration, CPU, peak memory) that `stats` aggregates, jobs can work
in private worktree copies of a source tree with an
operator-invoked, hash-verified merge-back, the core is hardened
against crashes and concurrent processes (data-directory lock,
atomic fsynced writes, corrupt files that fail loudly instead of
silently emptying state), the isolation layer becomes a pluggable
sandbox-backend port with a Docker backend (real cgroup caps), and
agent jobs gain real-AI wiring: a bundled OpenAI-compatible adapter
whose API key lives only in an environment variable, behind a
trust gate that journals exactly what ran. All 0.2.0 data
directories keep working unchanged (new job/config fields load
with safe defaults; the journal hash chain resumes across the
upgrade).

### Added

- **Real-AI wiring for agent jobs, with a trust gate** (see the
  rewritten "Agent workers" section in the README). (1) *Flexible
  prompt contract*: a configured agent arg containing the
  placeholder `"{prompt}"` receives the job's prompt inside the
  argv array (never through a shell; stdin is then closed empty);
  without a placeholder the prompt still goes over stdin — old
  configs behave exactly as before. (2) *Bundled HTTP adapter*
  `adapters/openai-agent.mjs` (plain Node, no dependencies): an
  agent command that talks to any OpenAI-compatible chat endpoint.
  Its API key is read **only** from an environment variable (named
  by `--key-env`, default `AIOS_AGENT_API_KEY`) — never from
  `config.json` or the command line — and every message it prints
  is scrubbed of the key value. (3) *Selected env passthrough*:
  `agentWorker.envPassthrough` lists env var names the owner
  allows from the OS process env into agent jobs — the single
  explicit exception to the environment gate's secret scrubbing,
  agent jobs only. (4) *Per-agent network switch*
  `"agentAllowNetwork"` (default `false`): when on, only agent
  jobs run with network (namespace backend drops the empty
  network namespace, Docker backend drops `--network none`) and
  the isolation note journaled for the run states loudly that the
  network was ON by owner configuration; shell jobs never get
  this switch. (5) *Trust gate*: every agent run's result now
  carries the effective command + arguments with secret-looking
  values masked, and the kernel journals it as a `job.agent`
  event — the configured agent command is third-party code, the
  sandbox is the only fence, and the journal now says exactly
  what ran. Docker launches also pass secret-named env vars to
  `docker run` by name only (`-e NAME`), so key values no longer
  appear on the docker command line. Invalid values for the new
  config fields (non-boolean `agentAllowNetwork`, malformed
  `envPassthrough` names) are config errors that stop startup
  with a clear message, per the existing corrupt-config
  discipline. Verified end-to-end with the built binary against
  a local fake OpenAI-compatible server (network on: reply
  becomes the job output, request recorded with the key in the
  Authorization header, metrics + `job.agent` journaled; network
  off: the connection fails inside the empty network namespace
  and the job fails cleanly) and with a fake CLI agent over both
  the stdin and `{prompt}` paths; a live-key run remains the
  owner's one step (export the key, run).

- **Pluggable sandbox backends, with a Docker backend**
  (`workerSandbox` in `config.json`: `"namespaces"` default, or
  `"docker"`; see the new `SandboxBackend` port in
  `src/domain/ports.ts` and `src/infra/sandbox.ts`). Both workers
  now ask a backend for a ready-made run in a box instead of
  calling the isolation layer directly: the worker passes the
  raw command/argv plus the run context (job directory, job id +
  attempt, memory cap, scrubbed env), and the backend returns
  the launch (file/args, actual isolation level + note, kill
  signal, box-kill sequence, whether the child process tree may
  be sampled for the effort ledger) and enforces the memory cap
  inside the run it builds. The **namespace backend** wraps the
  existing unshare isolation layer unchanged (it only adds the
  contract around it: embedding the `ulimit` cap and deriving
  the kill signal from the level). The **Docker backend** runs
  each job in a single-use container (`docker run --rm`):
  network off (`--network none`), the job directory mounted at
  `/work` as the only host-shared writable area, `--user` set
  to the OS process's uid/gid (jobs are not root in the box),
  and memory/CPU caps as **real cgroup limits** (`--memory`,
  `--memory-swap` pinned to the same value, `--cpus` from the
  new `workerDockerCpus`) — closing the recorded "no cgroups"
  gap of the namespace levels when Docker is selected. The
  image comes from the new `workerDockerImage` (default
  `alpine:latest`) and must already exist on the machine —
  ai-os never pulls images; agent jobs run the configured agent
  command inside the image, so the image must contain it. A
  timed-out run's container is **killed by name**
  (`docker kill` + `docker rm -f` on the unique
  `ai-os-<jobId>-a<attempt>` name), because killing the `docker`
  CLI does not stop a container. Docker runs record CPU/peak
  memory as null in the effort ledger (the host `/proc` sampler
  only sees the thin CLI client, not the job in the box) while
  wall duration is still measured. Selecting Docker on a
  machine without it **degrades to the namespace backend** with
  a prominent warning at the head of the isolation note — the
  journal records the level that actually ran, following the
  existing degradation precedent. The port's shape (a launch
  handle plus a box-kill sequence) is declared ready for a
  future remote microVM backend (E2B/Daytona style); none is
  implemented. Honest verification note: the development
  machine has **no Docker**, so the Docker backend is covered
  by unit tests over the pure command builder plus end-to-end
  worker tests against a fake `docker` CLI on PATH (run/kill
  semantics emulated), and real-container integration tests
  exist but **skip** where Docker or the image is absent.
  Test count 341 → 361 passed (+3 real-Docker integration tests
  skipped on machines without Docker).

- **Operator-invoked worktree merge-back** (`apply-worktree
  <jobId> [--dry-run]`): the merge command the worktree feature
  deliberately left open. The change manifest now also records
  the **source-side** SHA-256 (and symlink target) of every
  modified/deleted entry at diff time, and the kernel snapshots
  the **content** of added/modified files into the job's snapshot
  store (`.worktree-snapshots/<job>` under the sandbox root)
  before the copy is deleted — content is captured only for
  files under the existing 100 MB hash threshold; oversized
  files have no snapshot and are reported as **not mergeable**
  rather than merged blind. `apply-worktree` first builds a
  verified plan: every modified/deleted entry must still match
  its recorded source-side hash (deleted oversized files are
  verified by size only), every added entry must still be absent
  from the source, paths must resolve inside the source tree
  without crossing a symlinked parent, and the snapshot content
  must still match the recorded copy-side hash. **Any conflict
  or unverifiable entry aborts the whole merge — nothing is
  written** (all-or-nothing) — and is listed with its reason;
  manifests written before this feature lack source-side hashes
  and are refused by default. The apply step re-verifies from
  scratch before writing (deletions first, then writes, so
  file↔symlink type changes at one path work), creates missing
  parent directories, and never writes through a symlink. A
  successful merge is marked on the job record
  (`worktreeAppliedAt` — a second merge is refused) and logged
  as `job.worktree.applied` with the write/symlink/delete
  counts; a refused merge logs `job.worktree.apply.refused`.
  `--dry-run` prints the verified plan and touches nothing.
  Old queue files load the new fields (`worktreeAppliedAt`, and
  the new per-change source-side fields) as `null`. Test count
  303 → 313, including a full round trip (run → snapshot →
  dry-run → merge → source matches, hash-verified), conflict
  aborts leaving the source byte-identical, double-merge
  refusal, oversized entries reported unmergeable, legacy
  manifests refused, path-escape refusal, and journal hash-chain
  verification after a real merge.

- **Worktree directory isolation for jobs** (`add --worktree
  <source-dir>`, modelled on Orca's per-agent git worktrees): a job
  with a worktree source no longer runs in its empty private
  directory — before each run, the worker-environment port copies
  the source tree into a **private copy** under the OS data area
  (`.worktrees/<job>-a<attempt>` inside the sandbox root) and the
  worker runs with the copy as its working directory, so several
  jobs can work the same source in parallel without stepping on
  each other, and **the source tree is never written by the job**.
  The copy composes with the existing isolation levels unchanged:
  at the jail levels the copy (not the job directory) is the one
  directory bound at `/work`. When a run ends — `done` **or**
  `failed` — the kernel diffs the copy against the source and
  stores a **change manifest** on the job record (`added` /
  `modified` / `deleted` entries with the copy-side SHA-256 for
  added/modified files, computed with the same streaming hasher
  and 100 MB hash threshold as artifact inventory; files over the
  threshold are compared by size only and flagged `oversized`),
  logs it as a dedicated `job.worktree.diff` journal event, and
  then **deletes the copy** — only the manifest is kept. The
  manifest is shown by the existing `artifacts <jobId>` command
  and summarised in `list`. **The OS never merges back on its
  own**: the operator reads the manifest and decides; the
  operator-invoked merge command itself arrived as the next
  improvement (see the `apply-worktree` entry above). Every attempt gets a **fresh copy from the source**
  (a stale copy at the same path is wiped first), so a retry never
  inherits the previous attempt's changes. Safety fences: the
  source path is validated at enqueue time (absolute path
  required; `/`, `/home` itself, and the system roots `/etc`,
  `/usr`, `/bin`, `/sbin`, `/lib*`, `/proc`, `/sys`, `/dev`,
  `/boot`, `/root` are rejected by the domain) and again on disk
  at preparation time (must exist and be a directory; the user's
  home directory itself and any overlap in either direction with
  the OS data directory are rejected); the copy is capped at
  **200 MB** of regular-file content — a larger source fails the
  job clearly *before* it runs, with the partial copy removed.
  Preparation failures in general (missing source, oversize,
  un-copyable entries such as fifos) now become a clear `failed`
  result from both real workers instead of propagating out of the
  kernel cycle. Old queue files load the new job fields
  (`worktreeSource`, `worktreeChanges`) as `null` / `[]`. Two
  shared infra helpers moved to their own modules (`jobDir.ts`,
  `fileHash.ts`) to keep the dependency graph acyclic. Test count
  270 → 303, including copy/diff unit tests, guard rejections,
  fresh-copy-on-retry, two jobs editing the same file of one
  source with the source left intact, a failed job still getting
  its manifest, oversize failing before the run, journal hash
  chain verification after a real worktree run, and an end-to-end
  smoke run of the built CLI at the jail+pid isolation level.

- **Per-run effort ledger** — every run-end journal event
  (`job.done` / `job.failed` / `job.timeout`) now carries a
  hash-protected `metrics` record: wall-clock duration of the run,
  exit code, killing signal, CPU time and peak memory. Workers
  measure duration with a monotonic clock around the child process
  (a timed-out job records the **real duration until it was killed**
  on its existing `job.timeout` event) and sample CPU time (user +
  system, accumulated across the job's whole process tree) and peak
  total RSS from `/proc` on Linux (`infra/processSampler.ts`, ~25 ms
  sampling). Honest limits, by design: sampling is not kernel
  accounting — a grandchild that is born and dies inside one sampling
  interval can be missed, and whatever cannot be measured (mock
  workers, no readable `/proc`, non-Linux) is recorded as `null`,
  never invented; when a worker reports no measurement at all, the
  kernel falls back to `finishedAt − startedAt` for duration and
  leaves CPU/memory `null`. The metrics are part of the journal's
  hash-chain content (entries without metrics keep the exact legacy
  canonical form, so pre-existing journals still verify intact;
  tampering with a recorded number breaks the chain at that entry).
  New **`stats` command** aggregates the ledger from the journal —
  per job: run count, done/failed/timeout split, total/average/last
  duration, total CPU, peak memory; plus system totals, failure
  rate, and a separate count of unmeasured legacy runs — and the web
  dashboard gains a **Duration** column (last run · total · run
  count, same label style as the Schedule column). Test count
  242 → 270, including sampler parsing/tree-accounting tests, real
  `sleep` duration bounds, timeout-duration recording, hash-chain
  tamper detection on metrics, and CLI/dashboard aggregation.

- **Weekly and monthly wall-clock schedules** (`--weekly <dow>
  <HH:MM>`, `--monthly <day> <HH:MM>`) alongside the existing `--at`
  one-shot and `--daily`: a weekly job runs on the chosen weekday
  (`mon`…`sun`, or `0`–`6` with **0 = Sunday**) and a monthly job on
  the chosen day-of-month (1–31), both at the given local wall-clock
  time in the process timezone, re-scheduled after each `done` run
  through the same mechanism, journal event
  (`job.rescheduled.wallclock`) and strictly-after rule as `--daily`.
  **A month that does not have the chosen day is skipped entirely** —
  a day-31 job never runs in February; it is not clamped to the
  month's last day and gets no catch-up run. Both new schedules are
  computed by the same timezone/DST-aware wall-clock engine
  (`nextWeeklyOccurrence` / `nextMonthlyOccurrence` in
  `domain/wallclock.ts`), are stored on the job like `dailyAt`
  (old queue files load the new fields as `null`), conflict with
  every other schedule kind at creation time, and are shown in
  `list` and in a new **Schedule** column on the web dashboard.
  Test count 221 → 242, including week/month boundary cases, the
  February skip for days 29/30/31 (leap and non-leap), a DST change
  falling inside the scheduled week, and rejection of malformed
  weekday/day/time input.

- **PID namespace inside the jail — the "jail+pid" isolation level**
  (both workers; new config switch `workerPidIsolation`, on by
  default, independent of the network and filesystem switches):
  where the jail level is reachable and the machine can create one,
  the job additionally runs in its **own PID namespace**
  (`unshare --pid --fork`) — it is PID 1 in that namespace, so it
  can neither see host processes nor send signals to them (at the
  plain jail level the job still shares the host PID namespace and
  can signal same-user processes). The jail setup script also
  mounts a **fresh `/proc`** of that namespace into the jail root
  where the platform allows mounting proc, so `ps`/`/proc` inside
  the jail show only the job's own processes. The two
  sub-capabilities are probed separately (two-stage harmless probe,
  cached) because they genuinely come apart: the reference machine
  creates PID namespaces but its platform refuses proc mounts
  inside user namespaces (locked-down container `/proc`; plain,
  `subset=pid` and `hidepid` mounts are all denied), so there the
  applied level is jail+pid *without* `/proc` — and the recorded
  isolation note says exactly that, distinguishing all four cases
  (proc mounted / proc refused / PID disabled by config / PID
  infeasible on this machine). Timeout discipline is unchanged and
  regression-tested behind the new wrap for both workers: unshare
  still blocks SIGTERM, workers still kill with SIGKILL, and
  `--kill-child` plus the kernel's namespace teardown take the
  whole job tree down (a 30 s sleeper is still cut at its 1 s cap).
  Live-verified end to end: a shell job reports `PID=1` and cannot
  `kill -0` a host bait process, an agent job likewise reports
  PID 1, and the control run with `workerPidIsolation: false`
  sees the bait (`BAIT-VISIBLE`) from the same jail — the PID
  namespace is what hides it. Test count 195 → 221, including
  real-unshare integration tests that skip themselves on machines
  without the capability.

- **Core hardening: inter-process data-directory lock** — a
  single advisory lock file (`LOCK` in the data directory,
  created with O_EXCL, carrying holder PID + acquisition time)
  now serializes every state-mutating kernel operation (enqueue,
  cancel, requeue, worktree apply, each run cycle) and the
  journal's read-last-hash + append step, via a new `DataLock`
  domain port implemented by `FileDataLock`. A second ai-os
  process on the same data directory gets a clear
  `DataDirLockedError` naming the holder PID and since when —
  never a silent overwrite. Stale locks are recovered safely:
  a lock whose PID is dead (or whose content stayed unreadable
  past a 5 s grace window) is removed only if its content is
  unchanged since inspection. Within one process, nested calls
  along the same async chain share the critical section
  (AsyncLocalStorage), independent concurrent calls on the same
  instance queue in memory, and the release path never deletes
  another holder's lock (per-acquisition token). Verified
  against a real second process holding the lock.
- **Core hardening: durable atomic writes everywhere** — all
  state files (job queue, STOP) now go through one atomic-write
  helper: unique temp file in the same directory, fsync of the
  file, rename, fsync of the directory. Journal appends fsync
  before returning. A crash or power loss at any point can no
  longer leave a half-written file at a state path.

### Fixed

- The jail setup script's `chroot` trampoline used a hard-coded
  exit code 39 for its `cd /work` step, which could collide with a
  sequential mount-step code on hosts with all five `/dev` nodes
  bound (making that failure code ambiguous). The trampoline now
  uses exit code 99, outside the sequential range — surfaced by
  the new proc-mount step's uniqueness test.
- **Silent data-loss paths on corrupt files are closed** —
  previously the queue store returned an empty queue on ANY load
  error (a corrupt `queue.json` was silently overwritten by the
  next save), the journal returned an empty log if ANY line
  failed to parse (one truncated tail hid the whole journal),
  and a syntactically broken `config.json` silently fell back
  to defaults. Now: a corrupt queue file is quarantined
  byte-for-byte to `queue.json.corrupt-<timestamp>` and loading
  fails loudly with recovery instructions; the journal tolerates
  exactly one kind of damage — a truncated LAST line from a
  crash mid-append — reported separately via `readWarning()`
  (the `verify`/`status` commands print it as a truncated-tail
  warning, explicitly NOT a hash-chain break; the next append
  trims the fragment first), while a corrupt line anywhere else
  throws `JournalCorruptionError` naming the line; and a broken
  `config.json` aborts startup with the file name and the
  parser's position message instead of running on defaults.

### Engineering

- 397 automated tests passing, 3 skipped (up from 195 passing in
  0.2.0). The 3 skipped tests are the real-Docker integration
  tests, which skip on machines without Docker — the development
  machine has no Docker, so the Docker backend is verified by
  unit tests over its command builder, end-to-end worker tests
  against a fake `docker` CLI, and live degradation runs, not by
  real containers. The real-AI wiring is verified end-to-end
  against a local OpenAI-compatible stub server, not with a real
  API key.

## [0.2.0] — 2026-11-28

Second release. The two workers gain real OS-level isolation —
namespaces for both, plus a bind-mount + chroot filesystem root
(the "jail" level) — jobs gain wall-clock schedules (`--at` /
`--daily`), and the web dashboard turns from a read-only page into
an authenticated control surface. All 0.1.0 data directories keep
working unchanged (queue files written by 0.1.0 load with the new
schedule fields normalized to `null`; the journal hash chain resumes
across the upgrade).

### Added

- **Wall-clock schedules: `add --at <ISO time>` and `add --daily <HH:MM>`** —
  jobs can now be pinned to the clock, not only to intervals:
  - `--at` runs the job **exactly once** at the given moment; a moment
    already in the past counts as due and runs at the first cycle.
  - `--daily` runs the job **every day at a local wall-clock time**,
    interpreted in the **process timezone** (`TZ` if set, otherwise the
    system zone, resolved once at startup). After each `done` run the
    kernel re-schedules it to tomorrow at the same wall time and logs a
    dedicated `job.rescheduled.wallclock` event; a daily job that fails
    with retries exhausted stops at `failed` and is **not** rescheduled
    (same rule as `--every`, same `job.reschedule.skipped` event).
  - The three schedule kinds (`--every`, `--at`, `--daily`) are
    **mutually exclusive** — combining them is rejected at enqueue with
    a clear conflict error. All schedules share the existing due-time
    mechanism (`nextRunAt`), so wall-clock jobs compose with
    dependencies (`--after`), per-job timeouts and retries unchanged,
    and STOP still wins over an overdue job.
  - New job fields `runAt` / `dailyAt` ride the normal queue/journal
    lifecycle; queue files written by older versions load with both
    fields normalized to `null`.
  - Honest limits: no weekly/monthly or full cron-expression
    schedules yet; if the machine sleeps past a due moment, the job
    runs once at the first cycle after wake — missed daily occurrences
    during sleep are not replayed one by one.

- **Filesystem isolation for both workers — the "jail" level** — the
  isolation layer gains its strongest level on top of namespaces:
  inside the job's mount namespace, a setup script builds a **private
  filesystem root** with bind mounts and `chroot`s into it:
  - the job's own directory, bind-mounted at `/work`, is the **only
    writable area**; system directories the command needs (`/usr`,
    `/etc`, … per the host's real layout) are bind-mounted and
    **remounted read-only**; merged-usr symlinks (`/bin -> usr/bin`,
    …) are recreated inside the root; `/dev` receives only individual
    safe device nodes (null, zero, full, random, urandom);
  - everything else on the host filesystem — the user's real home,
    the OS data directory — **does not exist** in the new root, so
    absolute paths outside the allowed area are simply unreachable.
  - Capability is **auto-detected separately** (a probe builds a
    throwaway root and runs `true` inside it, result cached); where a
    jail cannot be built, jobs degrade cleanly to the namespaces
    level and the recorded note says why (not feasible on this
    machine / switched off / no job directory).
  - **Separate config switch** `\"workerFilesystemIsolation\"`
    (default `true`), independent of `\"workerIsolation\"`: turning
    it off keeps network/mount namespaces but skips the filesystem
    root, and the journal note says so.
  - Applies to **both workers**: the shell worker wraps its command
    line, the agent worker its argv — in both cases the target runs
    via a `cd /work` trampoline inside the chroot with `HOME=/work`,
    argv elements passed through `"$@"` uninterpreted, and the
    SIGKILL kill discipline for launches behind `unshare` unchanged.
  - Honest limits: still **not a full container** — no PID namespace
    (the jail mounts no `/proc`), no cgroups (resource caps remain
    `ulimit`-based), and the chroot is a *path* fence resting on the
    mount namespace rather than a separate kernel security boundary;
    the per-job jail tree under `<data>/sandbox/.jail/` is kept after
    the run (empty directories and symlinks only).

- **OS-level isolation layer for the shell worker** — on top of the
  worker environment gate, a shell job's command can now run inside
  Linux namespaces created with `unshare` (util-linux), with **no root
  required** (user namespace + `--map-root-user`):
  - an **empty network namespace** — the job has no network interfaces
    at all (loopback is down), so it cannot reach the network, not even
    the host itself; this is an OS-level block, unlike the policy
    gate's pattern list;
  - a **private mount namespace** (`--propagation private`), so a
    job's mount changes cannot leak back to the host.
  - Capability is **auto-detected** by a harmless probe
    (`unshare ... true`, result cached): full namespaces → network-only
    → unavailable, degrading one step at a time.
  - The isolation level **actually applied** is recorded on every run:
    in the job's output (`[cách ly: ...]`), in the worker result, and
    in the journal as a dedicated **`job.isolation`** event — including
    when isolation is unavailable or switched off, so no job is ever
    silently "isolated" only on paper.
  - **Config switch** `"workerIsolation"` in `config.json` (default
    `true` = on when available). Setting it to `false` runs shell jobs
    through the environment gate only, and the record says so.
  - **Fallback is by design:** on machines where unprivileged user
    namespaces are unavailable (missing `unshare`, kernel/AppArmor
    restrictions), shell jobs run exactly as before through the
    environment gate.
  - Honest limits (at the time of that step): this is **not a full
    container**. There is no pivot_root/chroot and no bind-mount
    setup, so the mount namespace separates the mount *table* but
    does **not** hide the host filesystem — a job can still
    read/write absolute paths. *(Superseded by the jail level above,
    which adds exactly that bind-mount + chroot filesystem root.)*

- **The agent worker now runs through the same namespace isolation
  layer** — it spawns by argv (no shell), so the isolator gained an
  argv-shaped wrap (`JobIsolator.wrapArgv`): the configured agent
  argv stays byte-for-byte intact as the tail of the launch, never
  re-joined into a shell string. When a memory limit is also set,
  the composition order is `unshare` → the `ulimit` shell wrapper →
  `exec` → the agent, so the limit applies *inside* the namespace to
  the agent process itself, the prompt still arrives via stdin, and
  the agent's isolation level is recorded in its result and in the
  journal (`job.isolation`) exactly like shell jobs — including on
  failure and on timeout. Both real workers now share one isolator
  instance (and one cached capability probe) in the composition root.

### Changed

- **Authenticated web dashboard with controls** — the dashboard is no
  longer read-only, and because it can now write, it refuses to run
  unauthenticated:
  - **Token required**: the token comes from the
    `AI_OS_DASHBOARD_TOKEN` environment variable or the
    `dashboardToken` field of the data dir's `config.json` (env wins).
    With no token configured, `ai-os dashboard` exits with a clear
    refusal — there is no open mode. Tokens are compared in constant
    time over their SHA-256 digests (`timingSafeEqual`), and the token
    is never written to the journal, the queue, or any error message.
  - **Sessions + CSRF**: login (form at `/login`, first-open
    `/?token=…`, or `Authorization: Bearer …` for reads) creates a
    session — an `HttpOnly; SameSite=Strict` cookie holding a random
    session id, never the token itself. Every state-changing POST
    additionally requires the session's own CSRF token; missing/wrong
    CSRF is a 403, and Bearer alone cannot write.
  - **Controls**: add a shell job (through the exact same kernel +
    policy gate as the CLI — a forbidden command is blocked exactly
    as before), cancel a queued job (new kernel `cancelJob`: queued →
    blocked with a recorded reason), re-run a failed job (new kernel
    `requeueJob`: failed → queued with the attempt count *preserved*,
    so the retry rules are not reset), and engage STOP. Each action
    logs its own journal event (`dashboard.job.add`,
    `dashboard.job.cancel`, `dashboard.job.retry`, `dashboard.stop`).
  - Still **localhost-only** (127.0.0.1): for remote viewing use an
    SSH tunnel; there is no HTTPS yet. Honest limits: a single shared
    token (no per-user accounts or roles), sessions live in the
    dashboard process memory (a restart logs everyone out), and the
    status page still auto-refreshes every 10 s.

### Fixed

- **Kill discipline fix, found by live verification:** `unshare`
  *blocks* SIGTERM while waiting for its child, so a wrapped
  process tree ignored the workers' timeout/output-cap kills and
  ran to its natural end (a 1-second-timeout job took the full 30
  seconds). When a launch really runs behind `unshare` (levels
  `namespaces`/`network`), both workers now kill with **SIGKILL**;
  `--kill-child` then takes the job down with `unshare`
  immediately (verified: the same job is cut at ~1.2 s). All other
  launches keep the previous SIGTERM behavior. The latent flaw
  existed in the shell worker too and is fixed there the same way
  (execFile `killSignal`).
- **Jail plans now use absolute paths** — with a *relative* data
  directory (`--data ./data`; the default `.ai-os-data` is relative
  too), a job at the jail level failed before it started: the
  root-setup script runs with the job's own directory as its working
  directory, so the plan's relative mount points resolved against the
  wrong base (`mount: …: mount point does not exist`, exit 31) and an
  ordinary `echo` job ended `failed`. The isolator now resolves the
  job directory to an absolute path before planning the jail, and a
  regression test pins the behavior. Found by the v0.2.0
  installed-package smoke test — the earlier live proofs all used
  absolute temp directories, which is why it slipped through.

### Known limitations (honest list)

- **The policy gate is a denylist, not a sandbox.** It reliably blocks
  known-dangerous patterns, but it cannot judge unfamiliar jobs — those
  still need the owner's judgment.
- **Isolation is strong, but not a full container.** Namespaces + the
  jail level cut the network and hide the host filesystem, yet there is
  still no PID namespace (the jail mounts no `/proc`), no cgroups
  (resource caps remain `ulimit`-based), and the chroot is a *path*
  fence resting on the mount namespace rather than a separate kernel
  security boundary. The per-job jail tree under
  `<data>/sandbox/.jail/` is kept after the run — no automatic cleanup
  yet.
- **Single machine, single queue, single data directory.** No
  multi-host distribution, no concurrent kernels on one data directory.
- **The hash chain detects tampering; it does not prevent it.** There
  are no digital signatures and no external anchoring, and journal
  entries written before the chain existed stay unprotected.
- **Schedules: intervals, one-shot and daily only.** No weekly/monthly
  or full cron-expression schedules yet; if the machine sleeps past a
  due moment, the job runs once at the first cycle after wake — missed
  occurrences are not replayed one by one.
- **The agent worker needs an external agent CLI** configured by the
  owner; ai-os ships no built-in model or provider integration.
- **The dashboard has a single shared token** — no per-user accounts or
  roles; sessions live in the dashboard process memory (a restart logs
  everyone out); it is localhost-only with no HTTPS (use an SSH tunnel
  for remote access).
- **Artifacts over 100 MB are listed without a SHA-256 hash.**
- Platform: Node.js ≥ 18 on Linux/macOS. The memory cap relies on
  `ulimit -v`, so it is Unix-only; namespace and jail isolation need
  Linux with unprivileged user namespaces and degrade cleanly — with
  the applied level recorded — where they are unavailable.

### Engineering

- 195 automated tests, all passing (up from 92 in 0.1.0). New since
  0.1.0: isolation tests for both workers (capability detection,
  launch wrapping for command lines and for argv — including the
  unshare-around-ulimit composition —, per-job isolation recording,
  the SIGKILL kill discipline, jail mount plans and the fallback
  paths — all driven by fake probes/runners, independent of the test
  machine), wall-clock scheduling tests (fake clock; timezone/DST and
  month/year boundaries; backward-compatible loading of pre-0.2.0
  queue files), and dashboard tests (token auth on every route,
  session cookies, CSRF enforcement, control actions against a real
  kernel over real HTTP).

## [0.1.0] — 2026-11-28

First release. ai-os is an operating layer for self-driving agent teams:
a small runtime that schedules, supervises and logs agent workers the way
an operating system manages programs — inside a hard safety fence set by
the human owner. It runs on top of an existing OS; it is not a
from-scratch operating system.

### Job queue & scheduling

- **Persistent job queue with exactly five states** — `queued`, `running`,
  `done`, `failed`, `blocked`. Illegal state transitions throw. The queue
  is stored as JSON written via temp-file + rename, so a crash mid-write
  never corrupts it, and the queue survives restarts intact.
- **Job priorities** — higher-priority jobs run first; ties break by age
  (oldest first), so ordering is stable and predictable.
- **Retries for failed jobs** — a per-job retry budget (`--retries`):
  a failed job returns to `queued` while attempts remain (journaled as
  `job.retry`) and stays `failed` once the budget is exhausted.
- **Job dependencies** — `add --after <jobId>` (repeatable): a job runs
  only when *every* dependency is `done`. If a dependency ends `failed`
  or `blocked`, the dependent job is marked `blocked` with the reason
  recorded — no job ever waits forever on a dead dependency.
- **Recurring jobs** — `add --every <interval>` (`60s`, `5m`, `1h`, …):
  a recurring job that finishes `done` re-queues itself with
  next run = completion time + interval. A recurring job that exhausts
  its retries stops at `failed` and is *not* rescheduled.

### Workers

- **Shell worker** — runs a job's command in a supervised child process
  (`sh -c` via `execFile`) with a timeout kill and capped output. A
  failing or crashing worker never takes the kernel down with it.
- **Agent worker** — jobs of kind `agent` carry a *prompt* instead of a
  command. The prompt is passed over stdin to an external agent command
  configured by the owner in `config.json` (`"agentWorker": { "command",
  "args" }`); no AI provider is hard-coded and ai-os embeds no model of
  its own. Output is capped (64 KB), timeouts apply, and retries work
  exactly as for shell jobs.
- **Worker environment gate** (applies to shell *and* agent workers) —
  every job runs tightened:
  - a **private working directory** per job under the data directory
    (`sandbox/<jobId>/`), so relative-path writes stay in the job's box;
  - a **scrubbed environment** — only `PATH`, `LANG`, `TZ`, `USER` pass
    through from the parent; `HOME` points at the job's own directory,
    so parent secrets in environment variables never leak into a job;
  - a **configurable memory cap** (`workerMemoryLimitMb`, enforced with
    `ulimit -v`) that kills a job which exceeds it.

### Safety fence

- **Policy gate, checked before any job runs** — a configurable
  forbidden-pattern list (default includes `rm -rf`, `sudo`, `shutdown`,
  `mkfs`, `curl`, `wget`, …) matched against shell commands *and* agent
  prompts; a per-cycle job cap and a per-cycle budget cap (over-cap jobs
  are **deferred** to a later cycle, never dropped). Every gate decision
  is written to the journal.
- **Emergency STOP file** — while a `STOP` file exists in the data
  directory the kernel takes no new work, in both one-shot and daemon
  mode. STOP outranks everything and is released with `ai-os resume`.

### Memory & integrity

- **Append-only JSONL journal** — every intake, run, block, deferral
  and halt is recorded; entries are never edited or deleted.
- **Hash-chained journal** — each entry carries a SHA-256 hash of the
  previous entry's hash plus its own content, chained from a genesis
  constant. The chain resumes correctly across restarts and across
  processes appending to the same journal.
- **`ai-os verify`** — walks the whole journal and reports either
  "intact" or the exact position, event and reason of the first break
  (exit code 1 on a break). Entries written before the hash chain
  existed are reported separately as an *unprotected segment* instead of
  raising a false alarm.

### Daemon mode & reporting

- **`ai-os serve`** — continuous heartbeat loop (`--interval`,
  `--max-cycles`) that picks up jobs enqueued *while it is running*,
  honours the per-cycle caps, and stops cleanly on STOP or at the cycle
  cap; the exit reason is journaled and printed.
- **`ai-os status` / `ai-os list`** — queue counts by state, per-job
  block reasons and outputs, active policy parameters, latest journal
  events.
- **Read-only web dashboard** — `ai-os dashboard --port <n>` serves a
  single self-refreshing (10 s) page on `127.0.0.1`: job counts, recent
  jobs, recent journal events, gate state and the latest hash-chain
  verification result. It accepts no input of any kind.
- **Job artifacts** — when a job finishes, the files in its private
  directory are inventoried (name, path, size, SHA-256, mtime).
  `ai-os artifacts <jobId>` lists them so a dependent job — or the
  owner — can pick up the exact outputs. Files over 100 MB are listed
  with a "too large" note and no hash.

### Engineering

- Three-layer architecture (ui → domain → infra) enforced by ESLint,
  strict TypeScript and dependency-cruiser as part of `npm run check`.
- 92 automated tests, all passing; real end-to-end runs recorded in
  `KET-QUA-CHAY-THAT.md`.

### Known limitations (honest list)

- **The policy gate is a denylist, not a sandbox.** It reliably blocks
  known-dangerous patterns, but it cannot judge unfamiliar jobs — those
  still need the owner's judgment.
- **The worker environment gate is tightening, not isolation.** Jobs
  run with the ai-os process's own privileges: they can still write to
  absolute paths outside their private directory and can still reach
  the network. True OS-level isolation (containers / namespaces /
  chroot) is on the roadmap, not in this release.
- **Single machine, single queue, single data directory.** No
  multi-host distribution, no concurrent kernels on one data directory.
- **The hash chain detects tampering; it does not prevent it.** There
  are no digital signatures and no external anchoring, and journal
  entries written before the chain existed stay unprotected.
- **Recurring jobs are interval-based only** (`--every`). There is no
  calendar/cron-style scheduling yet.
- **The agent worker needs an external agent CLI** configured by the
  owner; ai-os ships no built-in model or provider integration.
- **The dashboard is localhost-only and has no authentication** — it is
  a local status page, not a hosted service.
- **Artifacts over 100 MB are listed without a SHA-256 hash.**
- Platform: Node.js ≥ 18 on Linux/macOS. The memory cap relies on
  `ulimit -v`, so it is Unix-only.

[0.4.0]: https://github.com/duyduc07b4-glitch/ai-os/releases/tag/v0.4.0
[0.3.0]: https://github.com/duyduc07b4-glitch/ai-os/releases/tag/v0.3.0
[0.2.0]: https://github.com/duyduc07b4-glitch/ai-os/releases/tag/v0.2.0
[0.1.0]: https://github.com/duyduc07b4-glitch/ai-os/releases/tag/v0.1.0
