# ai-os v0.5.0 — traces you can see and ship, merges you can pick from, a memory you can prune

**ai-os** is an operating layer for self-driving agent teams: a small
runtime that schedules, supervises and logs agent workers the way an
operating system manages programs — a persistent job queue, a heartbeat
scheduler, supervised workers, an append-only memory, and a hard safety
fence the system can never cross on its own. It runs on top of the OS
you already have; it is not a from-scratch operating system.

v0.5.0 keeps everything from v0.4.0 and makes the observability built
in v0.4.0 easier to use and the operator's control finer-grained. The
tracing spans that v0.4.0 could only list through a CLI command now
render as a timeline on the web dashboard, and they can also be
shipped to a real observability system over OTLP/HTTP. The effort
ledger now measures the verification step it used to skip. Worktree
merge-back no longer has to be all-or-nothing: an operator can merge
selected files and leave the rest for later. Project memory — until
now append-only — gains a remove command with a journaled audit
trail. And the CLI finally answers `--version`.

## Highlights

### Trace timeline (waterfall) on the dashboard (improvement 33)

- The web dashboard gains a timeline section, "Dòng thời gian lần
  chạy gần nhất". It shows the most recent runs that have spans (at
  most five, newest first): each run is a block titled with the job's
  title, the run's start time and the trace id, and each span is a
  labelled row — GenAI span name, OK/ERROR status, duration computed
  from the span's own nano timestamps, and model/token/exit-code
  figures only when the span carries them — above a bar positioned
  and sized by time within the run's window, coloured green for OK
  and red for ERROR. The verification child span is indented under
  its root span and marked as the verification step.
- The dashboard reads spans through the same `TraceStore` port as the
  CLI `trace` command and, like the other read surfaces, does not
  depend on the `tracing` switch — the switch governs writing spans,
  not reading them. With no spans the section is absent and the page
  is byte-for-byte unchanged; a trace read error likewise leaves the
  section absent instead of breaking the page (the `trace` command
  remains the surface that reports read errors). Pure
  server-rendered HTML/CSS — no JavaScript, no new dependency — and
  span data is HTML-escaped like every other value on the page.

### Verification duration in the effort ledger (improvement 34)

- The verification step (improvement 27) was the one part of a run
  the effort ledger did not measure. A run that goes through
  verification now records a separate optional `verifyDurationMs` on
  the same run-end journal event (`job.done` / `job.failed` — a
  verify-failed run carries it too, since the step did run).
- The value follows the ledger's source discipline: the verify
  worker's own monotonic measurement when it reports one, falling
  back to the wall-clock span around the verify call, and `null`
  when the step ran but nothing could measure it — never a
  fabricated 0. The main `durationMs` is unchanged and never
  includes verification time, so the two numbers add up to the run's
  whole machine time.
- The field is absent entirely on runs that never went through
  verification, and it sits outside the journal hash chain's
  canonical form, so journals written before this change verify
  exactly as before. `ai-os stats` aggregates it per job and
  system-wide (`verifiedRuns`, `measuredVerifiedRuns`,
  `totalVerifyDurationMs`) and prints a verification segment only
  when verified runs exist — output for never-verified jobs is
  byte-for-byte unchanged.

### Selective per-file worktree merge (improvement 35)

- `apply-worktree` (improvement 19) gains
  `--files <path1,path2,...>`: only the listed manifest paths are
  conflict-checked and merged back to the source — a selected file
  the run deleted in the copy is deleted at the source exactly as in
  a full merge — while unselected changes stay untouched in the
  source and a conflict on an unselected file does not block the
  merge (the CLI note and the refusal/success messages say so
  explicitly).
- The selection is validated before anything is planned or written:
  absolute paths, backslash/drive-letter forms, `..` segments
  escaping the tree, empty entries and paths not present in the
  manifest are all clear errors with nothing merged; the merge
  applier re-checks the selection as defense in depth.
- The job record gains `worktreeAppliedFiles` (older records load
  with an empty list): a selective merge records the merged paths
  there instead of marking the manifest applied, so the remaining
  paths can be merged later — by another `--files` call or by a
  plain `apply-worktree`, which then targets only what remains.
  Re-selecting an already-merged path is a clear error rather than
  a fake conflict, and the manifest is marked applied only when the
  merged set covers every manifest path. Without `--files` on a
  never-partially-merged manifest, behaviour, messages and journal
  events are byte-for-byte improvement 19's. `artifacts` also notes
  which paths were already merged selectively.

### A `--version` flag for the CLI (improvement 36)

- The CLI had no version flag from v0.1 to v0.4.0 (the version
  showed only as the help banner's release-line label and inside
  package.json). `ai-os --version`, `ai-os -v` and the `version`
  subcommand now print exactly one line — the version itself — and
  exit 0.
- The single source is the `version` field of the package's own
  `package.json`, read at runtime: the reader module sits two
  levels below the package root in both the source tree (`src/ui/`)
  and the built tree (`dist/ui/`), so one relative path resolves
  correctly in dev, in tests and in the published tarball — no
  build-generated constant that can drift, no second hard-coded
  copy.
- The entry point answers a version request BEFORE loading config
  or building any infrastructure, so it works in any directory: no
  data dir need exist and a broken `config.json` does not block it.
  Recognition is first-argument only: after a subcommand (e.g.
  `add --version`) the flag keeps that subcommand's pre-existing
  meaning. The help banner now reads "AI OS v0.5".

### OTLP trace export over HTTP (improvement 38)

- Improvement 29 recorded spans only to the local
  `<data>/traces.jsonl`; they can now also be shipped to an external
  observability system. A new optional `tracingExport` policy key —
  `{ "url": ..., "timeoutMs": ... }`, absent or `null` by default —
  names an OTLP collector endpoint (for example
  `http://localhost:4318/v1/traces` of a local OpenTelemetry
  Collector; Jaeger and Grafana Tempo accept the same protocol).
- After each span is safely appended to the local trace file, the
  kernel pushes it through a `TraceExporter` port as a standard
  OTLP/JSON payload: a pure domain builder translates the flat local
  span shape into real `resourceSpans` / `scopeSpans` / `spans` with
  typed attributes (integers as `intValue` strings, per protobuf
  JSON), numeric span-kind and status enums, and a minimal resource
  (`service.name = "ai-os"`).
- The key is validated at startup like every other config key — the
  URL must parse as http/https and `timeoutMs` (optional, default
  5000) must be an integer within 100–60000, otherwise startup stops
  with a `ConfigFileError` naming the field. With the key absent no
  exporter is constructed and no network connection is opened for
  traces.
- Export is strictly secondary: exactly one attempt per span, no
  silent retries, and any failure (network error, non-2xx reply,
  timeout) is swallowed into a `job.trace.export_failed` journal
  event with a shortened reason — a run's outcome never changes and
  the span stays in the local file. Content capture remains
  absolutely off on the export path: the payload carries exactly
  what the span carries (metadata and character lengths, never
  prompt or output content), asserted by tests at both the kernel
  and the HTTP layer, the latter against a real local HTTP server.

### Memory remove command (improvement 32)

- The project memory store (improvement 28) was append-only: a wrong
  entry could only be corrected by appending a newer one. Entries
  now carry a **stable id** — 16 lowercase hex characters derived
  purely from the entry itself (`at + source + topic + content`,
  FNV-1a 64-bit). The id is never stored on disk, so entries written
  before ids existed have one the moment they are read, the
  `entries.jsonl` format is byte-for-byte unchanged, and an entry's
  id does not move when other entries are removed.
- `memory list` (and `memory search`) now print each entry's id, and
  the new `memory remove "<id>"` command deletes that entry through
  the kernel: the entry is never injected into an agent prompt
  again, and the removal is recorded in the hash-chained journal as
  `memory.removed` with the id, the topic, an 80-character content
  preview and the entry's provenance — the audit trail lives in the
  journal, not in the store file. An unknown or missing id is a loud
  error and the store is left unchanged; removal works whether or
  not the `agentMemory` switch is on, and agent jobs never reach
  this path — their writes stay append-only proposals.
- Underneath, the store file is rewritten **atomically** (temp file
  + fsync + rename + directory fsync, the queue store's
  discipline), deliberately *not* via tombstone lines: a tombstone
  truncated by a crashed append would be skipped by the reader —
  silently resurrecting the removed entry. A crash mid-removal
  leaves either the old or the new file whole.

## Upgrading from 0.4.0

- **Your data directory keeps working.** Queue records written by
  0.4.0 load unchanged — the new job field (`worktreeAppliedFiles`)
  normalizes to an empty list on load — and the journal hash chain
  resumes across the upgrade; `ai-os verify` stays intact (the new
  `verifyDurationMs` run field sits outside the chain's canonical
  form by design). Memory stores written by 0.4.0 read exactly as
  before; their entries simply gain derived ids when listed.
- One new optional `config.json` key: `tracingExport`
  (`{ "url": ..., "timeoutMs": ... }`, absent or `null` = off).
  Invalid values are config errors that stop startup with a clear
  message naming the field. No other configuration changes;
  improvements 32–36 need no new switches.
- No CLI commands were removed or renamed. New since 0.4.0: the
  `memory remove` command, the `apply-worktree --files` option, and
  `--version` / `-v` / `version`. The help banner's release line now
  reads "AI OS v0.5"; `ai-os --version` reports `0.5.0`.

## Install & quick run

Requires Node.js ≥ 18 (Linux/macOS). For the highest isolation level,
Linux with unprivileged user namespaces (`unshare`, from util-linux);
where namespaces are unavailable, jobs degrade cleanly — first to the
environment gate, with the applied level recorded — never fail
spuriously. The Docker backend additionally needs Docker and a
pre-pulled image; the microVM backend needs a Firecracker-style
runner plus kernel/rootfs images.

From the release tarball (the tarball ships prebuilt — no build step,
and ai-os has zero runtime dependencies):

```bash
# in any project directory (or add -g for a global install):
npm install /path/to/ai-os-0.5.0.tgz
./node_modules/.bin/ai-os --version        # prints: 0.5.0

# or run it straight from the extracted tarball:
tar -xzf ai-os-0.5.0.tgz
node package/dist/main.js status
```

From source:

```bash
npm install
npm run build
```

Try it (data lives in `./.ai-os-data` by default; override with
`--data <dir>`):

```bash
ai-os add --title "Check the time"  --kind shell --cmd "date"
ai-os add --title "Must be blocked" --kind shell --cmd "rm -rf /tmp/x"
ai-os run --cycles 1        # runnable jobs run, the forbidden one is blocked
ai-os list                  # queue with states, priorities, retries, schedules
ai-os stats                 # the effort ledger: durations, CPU, peak memory,
                            # verification totals when verified runs exist
ai-os verify                # journal integrity: intact
ai-os stop                  # emergency STOP — kernel takes no new work
ai-os resume                # release STOP
```

Project memory (opt-in via `"agentMemory": true` in
`<data-dir>/config.json`): agent jobs receive relevant entries in
their prompt and leave lessons behind as `AIOS-MEMORY:` lines in
their output. Entries can now be pruned by id:

```bash
ai-os memory add "deploy" "the staging box needs the VPN first"
ai-os memory list           # each entry shows its id
ai-os memory remove "<id>"  # journaled as memory.removed
```

Worktree merge-back can be selective — merge only the files you have
reviewed, leave the rest in the copy:

```bash
ai-os apply-worktree <jobId> --files src/app.ts,README.md
ai-os apply-worktree <jobId>   # later: merges only what remains
```

Tracing (opt-in via `"tracing": true`): every finished run lands in
`<data-dir>/traces.jsonl` as OpenTelemetry GenAI spans, renders as a
timeline on the dashboard, and — with `"tracingExport": { "url":
"http://localhost:4318/v1/traces" }` in `config.json` — is also
pushed to an OTLP collector, one attempt per span, failures journaled
and never fatal to the run.

```bash
ai-os trace <jobId>         # per-run timeline: spans, durations, status
ai-os stats                 # includes per-job token totals + coverage
```

Full feature list: see [CHANGELOG.md](CHANGELOG.md). Real recorded
end-to-end runs: `KET-QUA-CHAY-THAT.md` (in the source repository).

## Verification

`npm run check` (lint + typecheck + dependency rules + tests):
**637 passed / 5 skipped**. The 5 skipped are the Docker and microVM
integration tests, which skip on machines without a Docker daemon or
a microVM runner/KVM — including the development machine.

## Known limitations

- The policy gate is a **denylist, not a sandbox**: it blocks
  known-dangerous patterns but cannot judge unfamiliar jobs.
- The **Docker backend is not yet verified against a real Docker
  daemon** (unit tests over the command builder plus a fake `docker`
  CLI), and the **microVM backend is not yet verified on a real
  runner or KVM host** (fake runner; integration tests skip). The
  namespace backend remains the verified default.
- Isolation is strong but **not a full container** on the namespace
  backend: caps there remain `ulimit`-based (real cgroup caps exist
  only via the Docker backend), and the chroot is a path fence
  resting on the mount namespace. Per-job jail trees under
  `<data>/sandbox/.jail/` are kept after runs — no automatic cleanup
  yet.
- **Project-memory relevance is simple keyword matching** — no
  embeddings or semantic search; very short prompts can match
  weakly. Entries can be removed one at a time by id, but there is
  still no in-place edit (edit = remove + add) and no bulk removal;
  each removal rewrites the store file atomically, which is
  O(store size) — bounded by the store's existing size cap. The
  entry id is a 64-bit non-cryptographic identifier, not a secret.
- **Trace timestamps are wall-clock**, millisecond precision (the
  trailing digits of the nanosecond fields are that fact, not
  invented precision), so span durations can differ by a few
  milliseconds from the effort ledger's monotonic-clock durations.
  The dashboard timeline shows only the five most recent runs that
  have spans; the full per-job timeline remains the `trace <jobId>`
  command. OTLP export is **one attempt per span with no retry or
  queue**: a collector that is down at that moment simply misses
  those spans (each miss is journaled as `job.trace.export_failed`;
  the spans remain in the local file). Export speaks OTLP/HTTP JSON
  only — no gRPC, and no authentication headers can be configured.
- **Token counts are real only for workers that report them** — the
  bundled adapter, or a custom agent command that writes the usage
  file. Other workers' spans carry no token attributes.
- The verification step runs in the job's own private directory —
  for **worktree jobs it does not run inside the worktree copy**;
  its duration is now recorded separately (`verifyDurationMs`) but
  is not folded into the run's main `durationMs`; and on the Docker
  backend the verify command cannot read stdin (containers are
  launched without `-i`), so there it should check files instead.
- The key-hiding proxy covers **Bearer-token HTTP APIs only**;
  Docker and microVM backends have their own loopback and cannot
  reach it, so those backends keep the older env-passthrough path.
- Worktree merge-back can now be selective per file, but a single
  merge call is still atomic over its selected set (one conflicting
  selected file blocks that call's whole selection), and files over
  100 MB have no content snapshot, so they are reported not
  mergeable instead of merged.
- Single machine, single queue, single data directory (lock-protected
  against a second process).
- Schedules cover intervals, one-shot, daily, weekly and monthly —
  still **no full cron expressions**. If the machine sleeps past a
  due moment, the job runs once on wake — missed occurrences are not
  replayed.
- The hash chain **detects** tampering but does not prevent it;
  entries written before the chain existed remain unprotected.
- The dashboard has a **single shared token** (no per-user accounts
  or roles), sessions live in process memory (a restart logs
  everyone out), and it is localhost-only without HTTPS — use an SSH
  tunnel.
- The bundled AI adapter is verified against a local
  OpenAI-compatible stub, **not with a real API key**; the owner
  supplies the key and the endpoint, and the configured agent
  command remains third-party code fenced only by the sandbox.
- Effort metrics are sampled, not kernel-accounted: a process born
  and dead inside one sampling interval can be missed, and Docker /
  microVM runs record CPU/peak memory as `null`.
- Artifacts over 100 MB are listed without a SHA-256 hash.

## License

MIT © 2026 Nguyen Duy Duc
