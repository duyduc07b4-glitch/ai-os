# ai-os v0.7.0 — a verification that ran but was never measured is now stated on the dashboard

**ai-os** is an operating layer for self-driving agent teams: a small
runtime that schedules, supervises and logs agent workers the way an
operating system manages programs — a persistent job queue, a heartbeat
scheduler, supervised workers, an append-only memory, and a hard safety
fence the system can never cross on its own. It runs on top of the OS
you already have; it is not a from-scratch operating system.

v0.7.0 is a small release: it keeps everything from v0.6.0 and closes
one display gap that improvement 41 deliberately left. Improvement 41
put verification duration on the web dashboard, but admitted a job to
the status report's `verifications` map only when at least one of its
verification runs was actually measured — so a job whose verification
step ran but was never measured looked exactly like a job that never
verifies, even though the `stats` command has told the two apart since
improvement 34. The dashboard now states the ran-but-unmeasured case
instead of hiding it. No new surface features, no format changes, no
measurement changes — one loose end tied off.

## Highlights

### Unmeasured verification is now visible on the web dashboard (improvement 45)

- The status report's `verifications` map now carries every job
  whose verification step ran at least once (`verifiedRuns > 0`),
  with the same summary shape as before (verified runs / measured
  verified runs / total measured verification duration). Previously
  a job entered the map only when at least one verification run was
  measured (total non-null).
- The dashboard's duration label appends a distinct segment for the
  ran-but-unmeasured case — "kiểm chứng: N lần (chưa đo được thời
  lượng)" ("verification: N runs (duration not measured)") — next to
  the unchanged measured segment "kiểm chứng: tổng <duration> (N lần
  đo được)".
- Jobs that never verify still have no map entry and keep the exact
  previous label, and a dashboard with no verification anywhere
  still renders byte-for-byte as before. No total is ever shown for
  an unmeasured step — the "unmeasured ≠ 0" discipline of
  improvement 34 is kept; only the *absence* of measurement is now
  stated instead of hidden. No journal format or measurement
  changes: this is purely the display layer consuming improvement
  34's data.

## Upgrading from 0.6.0

- **Your data directory keeps working, unchanged.** This release
  changes no on-disk format: queue records, the hash-chained
  journal, memory stores and trace files written by 0.6.0 load
  exactly as before, and `ai-os verify` stays intact. The new
  dashboard segment is computed from the same run stats the ledger
  already aggregates — nothing new is stored.
- **No configuration changes.** No new keys, no changed defaults;
  an existing `config.json` behaves byte-for-byte as before.
- **No CLI commands were added, removed or renamed.** The help
  banner's release line now reads "AI OS v0.7";
  `ai-os --version` reports `0.7.0`.
- The only visible change: on the web dashboard, a job whose
  verification ran but was never measured now shows the
  ran-but-unmeasured segment in its Duration label instead of the
  plain label. Every other dashboard rendering is unchanged.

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
npm install /path/to/ai-os-0.7.0.tgz
./node_modules/.bin/ai-os --version        # prints: 0.7.0

# or run it straight from the extracted tarball:
tar -xzf ai-os-0.7.0.tgz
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
config keys (defaults shown):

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
**660 passed / 5 skipped**. The 5 skipped are the Docker and microVM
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
  O(store size) — bounded by the store's size cap, which is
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
  The dashboard now distinguishes "never verified" from "verified
  but never measured" (improvement 45), but it still shows no
  verification total for an unmeasured step — by design, no number
  is ever fabricated for a step that was not measured; `stats`
  reports both counts.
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
