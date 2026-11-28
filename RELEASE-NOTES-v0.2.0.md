# ai-os v0.2.0 — isolation, wall-clock schedules, a dashboard that can act

**ai-os** is an operating layer for self-driving agent teams: a small
runtime that schedules, supervises and logs agent workers the way an
operating system manages programs — a persistent job queue, a heartbeat
scheduler, supervised workers, an append-only memory, and a hard safety
fence the system can never cross on its own. It runs on top of the OS
you already have; it is not a from-scratch operating system.

v0.2.0 keeps everything from v0.1.0 and adds the three things that were
roadmap items then: real OS-level worker isolation, clock-based
scheduling, and a web dashboard that can be driven — behind a login.

## Highlights

### Workers are now isolated at the OS level

- **Namespace layer (both workers).** When the machine supports
  unprivileged `unshare`, a job runs in its own user namespace with an
  **empty network namespace** — no interfaces at all, loopback down, so
  reaching the network is impossible at the OS level, not just
  discouraged by a pattern list — plus a **private mount namespace**.
  The shell worker is wrapped by command line; the agent worker by
  argv, its configured command line kept byte-for-byte intact. The
  isolation level *actually applied* is recorded in the job result and
  the journal (`job.isolation`) on every run — including when it is
  unavailable or switched off.
- **Filesystem "jail" level (both workers).** Inside the mount
  namespace, a setup script builds the job a **private filesystem
  root** (bind mounts + `chroot`): the job's own directory at `/work`
  is the only writable area, system directories are remounted
  read-only, `/dev` gets only safe device nodes — and everything else
  on the host (your real home, the OS data directory) simply does not
  exist in the new root. Jail capability is probed separately; where
  it cannot be built, jobs degrade to the namespaces level and the
  recorded note says why. Two independent switches in `config.json`:
  `workerIsolation` and `workerFilesystemIsolation` (both default on).
- **Fix — timeouts now really kill namespaced jobs.** Live
  verification caught `unshare` blocking SIGTERM while waiting for its
  child, so a job with a 1-second cap ran its full 30 seconds. Behind
  `unshare`, both workers now kill with SIGKILL (verified: cut at
  ~1.2 s).
- **Fix — jail with a relative data path.** The installed-package
  smoke test caught the jail setup failing (`mount point does not
  exist`) when the data directory was given as a relative path — the
  default `.ai-os-data` included. Jail plans now resolve the job
  directory to an absolute path first (regression-tested).

### Wall-clock schedules

- `add --at <ISO time>` — run **exactly once** at that moment; a moment
  already in the past counts as due and runs at the first cycle.
- `add --daily <HH:MM>` — run **every day** at that local wall-clock
  time (the process timezone: `TZ` if set, otherwise the system zone),
  re-scheduling itself to tomorrow after each successful run.
- The three schedule kinds (`--every`, `--at`, `--daily`) are mutually
  exclusive and compose with dependencies, per-job timeouts and
  retries exactly like interval jobs.

### The dashboard can act — so it demands a login

- **Token required.** The token comes from `AI_OS_DASHBOARD_TOKEN` or
  the `dashboardToken` field of `<data-dir>/config.json`. With no
  token configured, `ai-os dashboard` refuses to start — there is no
  open mode. Tokens are compared in constant time and never appear in
  the journal, the queue, or error messages.
- **Sessions + CSRF.** Login creates a session (an `HttpOnly;
  SameSite=Strict` cookie holding a random session id, never the
  token); every state-changing POST also needs the session's CSRF
  token.
- **Controls.** Add a shell job (through the exact same kernel +
  policy gate as the CLI — a forbidden command is blocked exactly as
  before), cancel a queued job, re-run a failed job (attempt count
  preserved), and engage STOP. Each action logs its own journal event
  (`dashboard.job.add`, `dashboard.job.cancel`, `dashboard.job.retry`,
  `dashboard.stop`). Still localhost-only — use an SSH tunnel for
  remote access; there is no HTTPS yet.

## Upgrading from 0.1.0

- **Your data directory keeps working.** Queue files written by 0.1.0
  load unchanged — the new schedule fields (`runAt`, `dailyAt`) are
  normalized to `null` (covered by automated tests) — and the journal
  hash chain resumes across the upgrade; `ai-os verify` stays intact.
- **One behavior change:** `ai-os dashboard` now **requires a token**
  (see above). A dashboard started the 0.1.0 way — no token — will
  refuse to start until you set one.
- New `config.json` switches are all optional with safe defaults:
  `workerIsolation` (on), `workerFilesystemIsolation` (on),
  `dashboardToken` (unset = dashboard will not start).
- No CLI commands were removed or renamed; `--at` / `--daily` are new
  `add` options.

## Install & quick run

Requires Node.js ≥ 18 (Linux/macOS). For the highest isolation level,
Linux with unprivileged user namespaces (`unshare`, from util-linux);
where namespaces are unavailable, jobs degrade cleanly — first to the
environment gate, with the applied level recorded — never fail
spuriously.

From the release tarball (the tarball ships prebuilt — no build step,
and ai-os has zero runtime dependencies):

```bash
# in any project directory (or add -g for a global install):
npm install /path/to/ai-os-0.2.0.tgz
./node_modules/.bin/ai-os status

# or run it straight from the extracted tarball:
tar -xzf ai-os-0.2.0.tgz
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
ai-os add --title "Disk usage"      --kind shell --cmd "df -h ."
ai-os add --title "Must be blocked" --kind shell --cmd "rm -rf /tmp/x"
ai-os add --title "Tomorrow 9am"    --kind shell --cmd "date" --daily 09:00
ai-os run --cycles 1        # runnable jobs run, the forbidden one is blocked
ai-os list                  # queue with states, priorities, retries
ai-os verify                # journal integrity: intact
ai-os serve --interval 5 --max-cycles 10   # daemon mode
AI_OS_DASHBOARD_TOKEN=pick-a-secret ai-os dashboard
                            # authenticated dashboard on 127.0.0.1:8420
ai-os stop                  # emergency STOP — kernel takes no new work
ai-os resume                # release STOP
```

Agent jobs need one line of configuration in `<data-dir>/config.json`:

```json
{ "agentWorker": { "command": "<your-agent-cli>", "args": [] } }
```

```bash
ai-os add --title "Ask the agent" --kind agent --prompt "Summarize today's status"
```

Full feature list: see [CHANGELOG.md](CHANGELOG.md). Real recorded
end-to-end runs: `KET-QUA-CHAY-THAT.md` (in the source repository).

## Known limitations

- The policy gate is a **denylist, not a sandbox**: it blocks
  known-dangerous patterns but cannot judge unfamiliar jobs.
- Isolation is strong but **not a full container**: no PID namespace
  (the jail mounts no `/proc`), no cgroups (resource caps remain
  `ulimit`-based), and the chroot is a path fence resting on the mount
  namespace. Per-job jail trees under `<data>/sandbox/.jail/` are kept
  after runs — no automatic cleanup yet.
- Single machine, single queue; schedules are interval, one-shot and
  daily only (no weekly/monthly or full cron expressions). If the
  machine sleeps past a due moment, the job runs once on wake —
  missed occurrences are not replayed.
- The hash chain **detects** tampering but does not prevent it;
  entries written before the chain existed remain unprotected.
- The dashboard has a **single shared token** (no per-user accounts or
  roles), sessions live in process memory (a restart logs everyone
  out), and it is localhost-only without HTTPS — use an SSH tunnel.
- The agent worker needs an external agent CLI configured by the
  owner; ai-os ships no built-in model or provider integration.
- Artifacts over 100 MB are listed without a SHA-256 hash.

## License

MIT © 2026 Nguyen Duy Duc
