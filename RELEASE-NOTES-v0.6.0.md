# ai-os v0.6.0 — verification time on the dashboard, traces shipped in one batch, memory limits you can tune

**ai-os** is an operating layer for self-driving agent teams: a small
runtime that schedules, supervises and logs agent workers the way an
operating system manages programs — a persistent job queue, a heartbeat
scheduler, supervised workers, an append-only memory, and a hard safety
fence the system can never cross on its own. It runs on top of the OS
you already have; it is not a from-scratch operating system.

v0.6.0 keeps everything from v0.5.0 and finishes three threads that
earlier improvements deliberately left open. The verification duration
that improvement 34 recorded in the effort ledger and showed in
`stats` now also appears on the web dashboard — the last surface that
was missing it. OTLP trace export no longer POSTs every span
separately: all of a run's spans travel in a single payload.
And the project-memory write caps that improvement 31 left as
hard-coded constants (it made only the read-side injection caps
configurable) are configuration keys now, validated at startup like
every other policy value. No new surface features, no format changes —
three loose ends tied off.

## Highlights

### Verification duration on the web dashboard (improvement 41)

- Improvement 34 recorded each run's verification-step duration in
  the effort ledger and showed it in the `stats` command, but the
  web dashboard's Duration column still showed only the job run
  itself. The status report now carries a `verifications` map
  (job id → verified runs / measured verified runs / total measured
  verification duration), built from the same run-stats aggregation
  as the existing `durations` and `injections` maps.
- A job's duration label on the dashboard appends a verification
  segment — "kiểm chứng: tổng <duration> (N lần đo được)" — for
  jobs present in that map. The total and the count cover only the
  verification runs that were actually measured, exactly the
  ledger's discipline from improvement 34.
- A job enters the map only when at least one of its verification
  runs was measured (total non-null): jobs that never verify, and
  jobs whose verification ran but was never measured, keep the
  exact previous label — no fabricated number for an unmeasured
  step — and a dashboard with no measured verification anywhere
  renders byte-for-byte as before. No journal format or
  measurement changes: this is purely the display layer consuming
  improvement 34's data.

### Batched OTLP trace export (improvement 42)

- Improvement 38 POSTed every span separately — a run with a
  verification step cost two requests for one trace. The spans of
  one job run now travel in a single OTLP payload: the kernel
  appends all of the run's spans to the local trace file first,
  then calls the `TraceExporter` port exactly once with the whole
  batch (`exportSpans`, replacing the per-span `exportSpan`), and
  the HTTP exporter sends one POST whose single `resourceSpans` →
  `scopeSpans` carries every span in recording order. A new pure
  builder, `buildOtlpTracePayloadForSpans`, assembles the batch;
  the single-span builder of improvement 38 remains and is now
  the batch-of-one case of the same code path.
- The batching point is the run, synchronously inside the run's
  own trace recording — deliberately no time-based background
  queue, so one-shot CLI invocations cannot lose spans at process
  exit.
- Failure semantics are improvement 38's, now batch-scoped: one
  attempt per batch, no retries, and a failed POST degrades to
  exactly one `job.trace.export_failed` journal event whose
  message states the batch size; the run's outcome and the local
  trace file are untouched. One deliberate strengthening over
  improvement 38: export now happens only after *all* of the
  run's spans are stored, so a mid-run trace-store failure
  exports nothing instead of a partial trace (the stored spans
  remain the system of record either way).
- The `tracingExport` config is untouched — same `{url,
  timeoutMs}` shape, same validation, absent/`null` still means
  no exporter and no network at all. Content capture remains
  absolutely off on the export path, exactly as in improvement
  38: payloads carry span metadata and character lengths, never
  prompt or output content.

### Project-memory write caps moved into config (improvement 44)

- Improvement 31 made the memory *injection* (read) caps
  configurable but left the three *write* caps of the
  improvement-28 memory store as hard-coded constants. They are
  now `PolicyConfig` keys — `memoryWriteMaxEntriesPerRun`
  (default 5, range 1–1,000), `memoryWriteMaxEntryChars`
  (default 1,000, range 1–100,000) and
  `memoryWriteMaxStoreChars` (default 200,000, range
  1–10,000,000) — with defaults exactly equal to the old
  constants, so a config file without the new keys behaves
  byte-for-byte as before.
- `planMemoryWrites` and `describeMemorySkipReason` take an
  optional `MemoryWriteCaps` set (defaulting to the old
  constants); the kernel builds the effective set from config
  and passes it on both write paths — agent harvest and the
  operator's `memory add` — so journal skip reasons now name
  the *effective* cap that refused a write, not the constant.
- Validation mirrors improvement 31: `MEMORY_WRITE_CAP_RANGES`
  plus the pure `findInvalidMemoryWriteCap` finder, checked at
  startup in the composition root — a non-integer or
  out-of-range value is a `ConfigFileError` naming the field
  and the OS refuses to start.
- The 120-character topic cap stays a constant on purpose:
  topics are truncated labels, not rejected content — a
  formatting rule, not a capacity limit. The injection caps of
  improvement 31 are unchanged.

## Upgrading from 0.5.0

- **Your data directory keeps working, unchanged.** This release
  changes no on-disk format: queue records, the hash-chained
  journal, memory stores and trace files written by 0.5.0 load
  exactly as before, and `ai-os verify` stays intact. The
  dashboard's verification segment is computed from the same run
  stats the ledger already aggregates — nothing new is stored.
- Three new optional `config.json` keys (the memory write caps
  above). Absent keys mean the old constants, so an existing
  config behaves byte-for-byte as before; invalid values are
  config errors that stop startup with a clear message naming
  the field. The `tracingExport` key is unchanged in shape and
  validation. No other configuration changes.
- No CLI commands were added, removed or renamed. The help
  banner's release line now reads "AI OS v0.6";
  `ai-os --version` reports `0.6.0`.
- One internal change worth knowing if you build on the code:
  the `TraceExporter` port's per-span method was replaced by a
  per-batch one (`exportSpans`). Custom exporter implementations
  need the corresponding one-method update; the bundled HTTP
  exporter is already migrated.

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
npm install /path/to/ai-os-0.6.0.tgz
./node_modules/.bin/ai-os --version        # prints: 0.6.0

# or run it straight from the extracted tarball:
tar -xzf ai-os-0.6.0.tgz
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
their output. How much a run may write is capped; the caps are
config keys now (defaults shown):

```json
{
  "agentMemory": true,
  "memoryWriteMaxEntriesPerRun": 5,
  "memoryWriteMaxEntryChars": 1000,
  "memoryWriteMaxStoreChars": 200000
}
```

```bash
ai-os memory add "deploy" "the staging box needs the VPN first"
ai-os memory list           # each entry shows its id
ai-os memory remove "<id>"  # journaled as memory.removed
```

Tracing (opt-in via `"tracing": true`): every finished run lands in
`<data-dir>/traces.jsonl` as OpenTelemetry GenAI spans, renders as a
timeline on the dashboard, and — with `"tracingExport": { "url":
"http://localhost:4318/v1/traces" }` in `config.json` — is also
pushed to an OTLP collector as one batch per run, one attempt per
batch, failures journaled and never fatal to the run.

```bash
ai-os trace <jobId>         # per-run timeline: spans, durations, status
ai-os stats                 # includes per-job token totals + coverage
```

Full feature list: see [CHANGELOG.md](CHANGELOG.md). Real recorded
end-to-end runs: `KET-QUA-CHAY-THAT.md` (in the source repository).

## Verification

`npm run check` (lint + typecheck + dependency rules + tests):
**658 passed / 5 skipped**. The 5 skipped are the Docker and microVM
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
  O(store size) — bounded by the store's size cap, which is now
  configurable (`memoryWriteMaxStoreChars`) but still a hard stop:
  once the store is full, further writes are skipped (and
  journaled), never queued. The entry id is a 64-bit
  non-cryptographic identifier, not a secret.
- **Trace timestamps are wall-clock**, millisecond precision (the
  trailing digits of the nanosecond fields are that fact, not
  invented precision), so span durations can differ by a few
  milliseconds from the effort ledger's monotonic-clock durations.
  The dashboard timeline shows only the five most recent runs that
  have spans; the full per-job timeline remains the `trace <jobId>`
  command. OTLP export is **one attempt per run batch with no
  retry or queue**: a collector that is down at that moment simply
  misses that run's spans (each miss is journaled as
  `job.trace.export_failed` with the batch size; the spans remain
  in the local file). Export speaks OTLP/HTTP JSON only — no gRPC,
  and no authentication headers can be configured.
- **Token counts are real only for workers that report them** — the
  bundled adapter, or a custom agent command that writes the usage
  file. Other workers' spans carry no token attributes.
- The verification step runs in the job's own private directory —
  for **worktree jobs it does not run inside the worktree copy**;
  its duration is recorded separately (`verifyDurationMs`), shown
  by `stats` and on the dashboard's Duration column, but is not
  folded into the run's main `durationMs`; and on the Docker
  backend the verify command cannot read stdin (containers are
  launched without `-i`), so there it should check files instead.
  The dashboard column cannot distinguish "never verified" from
  "verified but never measured" — both keep the plain duration
  label; `stats` makes the distinction.
- The key-hiding proxy covers **Bearer-token HTTP APIs only**;
  Docker and microVM backends have their own loopback and cannot
  reach it, so those backends keep the older env-passthrough path.
- Worktree merge-back can be selective per file, but a single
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
