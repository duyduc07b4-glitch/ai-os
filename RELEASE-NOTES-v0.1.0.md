# ai-os v0.1.0 — first release

**ai-os** is an operating layer for self-driving agent teams: a small
runtime that schedules, supervises and logs agent workers the way an
operating system manages programs — a persistent job queue, a heartbeat
scheduler, supervised workers, an append-only memory, and a hard safety
fence the system can never cross on its own. It runs on top of the OS
you already have; it is not a from-scratch operating system.

## Highlights

- **Persistent 5-state job queue** (`queued → running → done / failed`,
  or `queued → blocked`) that survives restarts, with **priorities**,
  **automatic retries**, **job dependencies** (`--after`) and
  **recurring jobs** (`--every 5m`).
- **Two worker kinds**: supervised **shell workers** and **agent
  workers** that hand a prompt to any external agent CLI you configure
  (nothing hard-coded, no model embedded).
- **A tightened worker environment**: a private working directory per
  job, a scrubbed environment (parent secrets never leak in), and a
  configurable per-job memory cap.
- **A policy gate in front of every run**: forbidden-pattern list,
  per-cycle job and budget caps (over-cap jobs are deferred, not
  dropped), and an **emergency STOP file** that halts intake instantly.
- **A tamper-evident memory**: an append-only journal protected by a
  SHA-256 **hash chain**, plus `ai-os verify` to check it.
- **Daemon mode** (`ai-os serve`) that picks up jobs enqueued while it
  runs, and a **read-only web dashboard** (`ai-os dashboard`) showing
  queue, journal, gate state and chain integrity.
- **Job artifacts**: finished jobs inventory their output files (path,
  size, SHA-256), so the next job — or you — can pick them up exactly.

## Install & quick run

Requires Node.js ≥ 18 (Linux/macOS).

From the release tarball (the tarball ships prebuilt — no build step,
and ai-os has zero runtime dependencies):

```bash
# in any project directory (or add -g for a global install):
npm install /path/to/ai-os-0.1.0.tgz
./node_modules/.bin/ai-os status

# or run it straight from the extracted tarball:
tar -xzf ai-os-0.1.0.tgz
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
ai-os run --cycles 1        # 2 jobs run, the forbidden one is blocked
ai-os list                  # queue with states, priorities, retries
ai-os verify                # journal integrity: intact
ai-os serve --interval 5 --max-cycles 10   # daemon mode
ai-os dashboard             # read-only status page on 127.0.0.1:8420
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
- The worker environment gate is **tightening, not isolation** — jobs
  run with the ai-os process's privileges, can write to absolute paths
  and can reach the network. Container/namespace isolation is on the
  roadmap.
- Single machine, single queue; recurring jobs are interval-based only
  (no cron-style calendar schedules yet).
- The hash chain **detects** tampering but does not prevent it; entries
  written before the chain existed remain unprotected.
- The dashboard is localhost-only, read-only and unauthenticated — a
  local status page, not a hosted service.

## License

MIT © 2026 Nguyen Duy Duc
