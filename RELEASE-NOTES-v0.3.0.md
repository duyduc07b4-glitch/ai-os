# ai-os v0.3.0 — a fuller calendar, an effort ledger, worktrees, a hardened core, Docker boxes, and real AI behind a trust gate

**ai-os** is an operating layer for self-driving agent teams: a small
runtime that schedules, supervises and logs agent workers the way an
operating system manages programs — a persistent job queue, a heartbeat
scheduler, supervised workers, an append-only memory, and a hard safety
fence the system can never cross on its own. It runs on top of the OS
you already have; it is not a from-scratch operating system.

v0.3.0 keeps everything from v0.2.0 and closes most of its honest
limitations list: schedules now cover the whole calendar (weekly and
monthly, not just daily), a PID namespace joins the jail, resource caps
become real cgroups when the new Docker sandbox backend is selected,
every run leaves an effort record, jobs can work in private copies of
a source tree with a verified merge-back, the state files are hardened
against crashes and concurrent processes — and agent jobs can finally
drive a real AI endpoint, through a bundled adapter whose API key
never touches a config file, behind a journal that records exactly
what ran.

## Highlights

### The calendar is complete: weekly and monthly schedules

- `add --weekly <dow> <HH:MM>` — run every week on the chosen weekday
  (`mon`…`sun`, or `0`–`6` with 0 = Sunday); `add --monthly <day>
  <HH:MM>` — run every month on the chosen day-of-month (1–31). Both
  use the same timezone/DST-aware wall-clock engine, the same
  re-scheduling mechanism and the same journal event
  (`job.rescheduled.wallclock`) as `--daily`.
- **A month that does not have the chosen day is skipped entirely** —
  a day-31 job never runs in February. It is not clamped to the
  month's last day and gets no catch-up run.
- All five schedule kinds (`--every`, `--at`, `--daily`, `--weekly`,
  `--monthly`) are mutually exclusive and compose with dependencies,
  per-job timeouts and retries exactly like interval jobs. Schedules
  are shown in `list` and in the dashboard's Schedule column.
- The jail also gains a **PID namespace** (the "jail+pid" level, new
  switch `workerPidIsolation`, on by default): the job is PID 1 in
  its own namespace, so it can neither see host processes nor signal
  them, and a fresh `/proc` is mounted where the platform allows it.
  The two sub-capabilities are probed separately and the recorded
  isolation note states exactly which combination actually ran.

### Every run leaves an effort record

- Each run-end journal event (`job.done` / `job.failed` /
  `job.timeout`) now carries a hash-protected **metrics** record:
  wall-clock duration (monotonic clock — a timed-out job records the
  real duration until it was killed), exit code, killing signal, CPU
  time and peak memory, the last two sampled from `/proc` across the
  job's whole process tree on Linux.
- Honest by design: sampling is not kernel accounting, and whatever
  cannot be measured (mock workers, no readable `/proc`, non-Linux,
  Docker runs — see below) is recorded as `null`, never invented.
- The new **`stats` command** aggregates the ledger per job and for
  the whole system (run counts, done/failed/timeout split, total /
  average / last duration, total CPU, peak memory, failure rate),
  and the dashboard gains a **Duration** column.

### Worktree isolation — and a merge-back that verifies first

- `add --worktree <source-dir>`: the job no longer runs in an empty
  directory — each attempt gets a **fresh private copy** of the
  source tree (capped at 200 MB) as its working directory, so
  parallel jobs can work the same source without stepping on each
  other, and **the source tree is never written by the job**. When
  the run ends, the kernel diffs the copy against the source, stores
  a **change manifest** on the job record (added / modified /
  deleted, with SHA-256 hashes), logs it as `job.worktree.diff`,
  and deletes the copy. The OS never merges back on its own.
- **`apply-worktree <jobId> [--dry-run]`** is the operator-invoked
  merge: the manifest records the source-side hash of every entry
  and the kernel snapshots the content of added/modified files
  before the copy is deleted. Applying first builds a verified
  plan — every source entry must still match its recorded hash,
  every added entry must still be absent, snapshot content must
  still match its recorded hash. **Any conflict aborts the whole
  merge; nothing is written.** A successful merge is marked on the
  job (a second one is refused) and logged as
  `job.worktree.applied`. Files over the 100 MB hash threshold have
  no content snapshot and are reported **not mergeable** rather
  than merged blind.

### Core hardening: no more silent state loss

- **Inter-process data-directory lock.** A single advisory `LOCK`
  file (O_EXCL, holder PID + acquisition time) now serializes every
  state-mutating operation and each journal append. A second ai-os
  process on the same data directory is refused with a clear error
  naming the holder — never a silent overwrite. Stale locks from
  dead processes are recovered safely.
- **Durable atomic writes everywhere.** State files go through one
  helper: unique temp file, fsync, rename, directory fsync. Journal
  appends fsync before returning. A crash or power loss can no
  longer leave a half-written file at a state path.
- **Corrupt files fail loudly.** A corrupt `queue.json` is
  quarantined byte-for-byte to `queue.json.corrupt-<timestamp>` and
  loading fails with recovery instructions (previously it was
  silently replaced by an empty queue). The journal tolerates
  exactly one kind of damage — a truncated **last** line from a
  crash mid-append — reported separately via `readWarning()` as a
  truncated-tail warning, explicitly **not** a hash-chain break,
  while corruption anywhere else throws `JournalCorruptionError`
  naming the line. A syntactically broken `config.json` aborts
  startup with the file name and the parser's position instead of
  silently running on defaults.

### Pluggable sandbox backends — namespaces or Docker

- Both workers now run through a **`SandboxBackend` port**
  (`workerSandbox` in `config.json`: `"namespaces"`, the default,
  or `"docker"`). The namespace backend wraps the existing
  unshare + jail isolation layer unchanged.
- The **Docker backend** runs each job in a single-use container
  (`docker run --rm`): network off (`--network none`), the job
  directory mounted at `/work` as the only host-shared writable
  area, `--user` set to the host uid/gid (jobs are not root in the
  box), and memory/CPU caps as **real cgroup limits** (`--memory`,
  `--memory-swap` pinned equal, `--cpus` from `workerDockerCpus`) —
  closing the "no cgroups" gap of the namespace levels when Docker
  is selected. The image (`workerDockerImage`, default
  `alpine:latest`) must already exist on the machine; ai-os never
  pulls images. A timed-out run's container is **killed by name** —
  killing the `docker` CLI does not stop a container.
- Selecting Docker on a machine without it **degrades to the
  namespace backend** with a prominent warning at the head of the
  isolation note; the journal always records the level that
  actually ran. Docker runs record CPU/peak memory as `null` in
  the effort ledger (the host sampler only sees the thin CLI
  client); wall duration is still measured.
- The port's shape (a launch handle plus a box-kill sequence) is
  declared ready for a future remote microVM backend
  (E2B/Daytona style); none is implemented.
- **Honest verification note:** the development machine has **no
  Docker**, so this backend is covered by unit tests over the pure
  command builder plus end-to-end worker tests against a fake
  `docker` CLI on PATH (run/kill semantics emulated), and
  real-container integration tests exist but **skip** where Docker
  or the image is absent.

### Real-AI wiring, behind a trust gate

- **Bundled HTTP adapter** `adapters/openai-agent.mjs` (plain Node,
  zero dependencies): an agent command that talks to any
  OpenAI-compatible chat endpoint. Its API key is read **only**
  from an environment variable (named by `--key-env`, default
  `AIOS_AGENT_API_KEY`) — never from `config.json` or the command
  line — and every message it prints is scrubbed of the key value.
  Docker launches pass secret-named env vars to `docker run` by
  name only (`-e NAME`), so key values never appear on the docker
  command line either.
- **Flexible prompt contract:** a configured agent arg containing
  the placeholder `"{prompt}"` receives the job's prompt inside
  the argv array — never through a shell; without a placeholder the
  prompt still goes over stdin, so old configs behave exactly as
  before.
- **Selected env passthrough:** `agentWorker.envPassthrough` lists
  the env var names the owner allows from the OS process env into
  agent jobs — the single explicit exception to the environment
  gate's secret scrubbing, agent jobs only.
- **Per-agent network switch:** `"agentAllowNetwork"` (default
  `false`). When on, only agent jobs run with network (the
  namespace backend drops the empty network namespace, the Docker
  backend drops `--network none`) and the isolation note journaled
  for the run states loudly that the network was ON by owner
  configuration. Shell jobs never get this switch.
- **Trust gate:** every agent run's result carries the effective
  command + arguments with secret-looking values masked, and the
  kernel journals it as a `job.agent` event. The configured agent
  command is third-party code; the sandbox is the only fence; the
  journal now says exactly what ran.
- Verified end-to-end with the built binary against a local fake
  OpenAI-compatible server (network on: the reply becomes the job
  output, the request is recorded with the key in the Authorization
  header, metrics + `job.agent` journaled; network off: the
  connection fails inside the empty network namespace and the job
  fails cleanly) and with a fake CLI agent over both the stdin and
  `{prompt}` paths. **A run with a real API key has not been done**
  — it remains the owner's one step (export the key, run).

## Upgrading from 0.2.0

- **Your data directory keeps working.** Queue files written by
  0.2.0 load unchanged — the new job fields (`weeklyAt`,
  `monthlyAt`, `worktreeSource`, `worktreeChanges`,
  `worktreeAppliedAt`) are normalized to `null` / `[]` (covered by
  automated tests) — and the journal hash chain resumes across the
  upgrade; `ai-os verify` stays intact. Journal entries written
  before run metrics existed keep their exact legacy canonical
  form, so pre-existing journals still verify.
- **One new startup behavior:** if another ai-os process is
  already working on the same data directory, state-mutating
  commands now stop with a `DataDirLockedError` naming the holder
  PID instead of racing it. Stale locks from dead processes are
  recovered automatically.
- New `config.json` switches are all optional with safe defaults:
  `workerPidIsolation` (on), `workerSandbox` (`"namespaces"`),
  `workerDockerImage` (`alpine:latest`), `workerDockerCpus`
  (unset), `agentAllowNetwork` (**off**), and
  `agentWorker.envPassthrough` (empty). Invalid values for the new
  fields are config errors that stop startup with a clear message.
- No CLI commands were removed or renamed; `--weekly`, `--monthly`,
  `--worktree`, `stats` and `apply-worktree` are new.

## Install & quick run

Requires Node.js ≥ 18 (Linux/macOS). For the highest isolation level,
Linux with unprivileged user namespaces (`unshare`, from util-linux);
where namespaces are unavailable, jobs degrade cleanly — first to the
environment gate, with the applied level recorded — never fail
spuriously. The Docker backend additionally needs Docker and a
pre-pulled image.

From the release tarball (the tarball ships prebuilt — no build step,
and ai-os has zero runtime dependencies):

```bash
# in any project directory (or add -g for a global install):
npm install /path/to/ai-os-0.3.0.tgz
./node_modules/.bin/ai-os status

# or run it straight from the extracted tarball:
tar -xzf ai-os-0.3.0.tgz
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
ai-os add --title "Monday 9am"      --kind shell --cmd "date" --weekly mon 09:00
ai-os add --title "First of month"  --kind shell --cmd "date" --monthly 1 09:00
ai-os run --cycles 1        # runnable jobs run, the forbidden one is blocked
ai-os list                  # queue with states, priorities, retries, schedules
ai-os stats                 # the effort ledger: durations, CPU, peak memory
ai-os verify                # journal integrity: intact
ai-os serve --interval 5 --max-cycles 10   # daemon mode
AI_OS_DASHBOARD_TOKEN=pick-a-secret ai-os dashboard
                            # authenticated dashboard on 127.0.0.1:8420
ai-os stop                  # emergency STOP — kernel takes no new work
ai-os resume                # release STOP
```

Worktree jobs — the job edits a private copy; you decide the merge:

```bash
ai-os add --title "Edit a copy" --kind shell \
  --cmd "echo changed >> notes.txt" --worktree /path/to/source
ai-os run --cycles 1
ai-os artifacts <jobId>          # read the change manifest
ai-os apply-worktree <jobId> --dry-run   # verified plan, touches nothing
ai-os apply-worktree <jobId>             # all-or-nothing merge-back
```

Agent jobs need one line of configuration in `<data-dir>/config.json`:

```json
{ "agentWorker": { "command": "<your-agent-cli>", "args": [] } }
```

```bash
ai-os add --title "Ask the agent" --kind agent --prompt "Summarize today's status"
```

To drive a real AI endpoint with the bundled adapter, point the
agent command at it, allow the key's env var through, and — only if
the endpoint is remote — opt that agent in to network:

```json
{
  "agentWorker": {
    "command": "node",
    "args": ["/path/to/adapters/openai-agent.mjs",
             "--base-url", "https://api.openai.com/v1",
             "--model", "gpt-4o-mini"],
    "envPassthrough": ["AIOS_AGENT_API_KEY"]
  },
  "agentAllowNetwork": true
}
```

```bash
export AIOS_AGENT_API_KEY=<your key>   # the key lives only here
ai-os add --title "Ask the model" --kind agent --prompt "Say hello"
ai-os run --cycles 1
```

Full feature list: see [CHANGELOG.md](CHANGELOG.md). Real recorded
end-to-end runs: `KET-QUA-CHAY-THAT.md` (in the source repository).

## Known limitations

- The policy gate is a **denylist, not a sandbox**: it blocks
  known-dangerous patterns but cannot judge unfamiliar jobs.
- Isolation is strong but **not a full container** on the namespace
  backend: caps there remain `ulimit`-based (real cgroup caps exist
  only via the Docker backend), and the chroot is a path fence
  resting on the mount namespace. Per-job jail trees under
  `<data>/sandbox/.jail/` are kept after runs — no automatic
  cleanup yet. The Docker backend is **not yet verified against a
  real Docker daemon** (see the honest verification note above).
- **No microVM sandbox backend yet** — the backend port is shaped
  for one (E2B/Daytona style), but only the namespace and Docker
  backends are implemented.
- Worktree merge-back is **all-or-nothing per job**: there is no
  selective per-file merge, and files over 100 MB have no content
  snapshot, so they are reported not mergeable instead of merged.
- Single machine, single queue, single data directory (now
  lock-protected against a second process).
- Schedules cover intervals, one-shot, daily, weekly and monthly —
  still **no full cron expressions**. If the machine sleeps past a
  due moment, the job runs once on wake — missed occurrences are
  not replayed.
- The hash chain **detects** tampering but does not prevent it;
  entries written before the chain existed remain unprotected.
- The dashboard has a **single shared token** (no per-user accounts
  or roles), sessions live in process memory (a restart logs
  everyone out), and it is localhost-only without HTTPS — use an
  SSH tunnel.
- The bundled AI adapter is verified against a local
  OpenAI-compatible stub, **not with a real API key**; the owner
  supplies the key and the endpoint, and the configured agent
  command remains third-party code fenced only by the sandbox.
- Effort metrics are sampled, not kernel-accounted: a process born
  and dead inside one sampling interval can be missed, and Docker
  runs record CPU/peak memory as `null`.
- Artifacts over 100 MB are listed without a SHA-256 hash.

## License

MIT © 2026 Nguyen Duy Duc
