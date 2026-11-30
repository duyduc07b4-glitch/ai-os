# ai-os v0.4.0 — filtered hand-offs, a judge step, project memory, tracing with real token counts, and one more sandbox

**ai-os** is an operating layer for self-driving agent teams: a small
runtime that schedules, supervises and logs agent workers the way an
operating system manages programs — a persistent job queue, a heartbeat
scheduler, supervised workers, an append-only memory, and a hard safety
fence the system can never cross on its own. It runs on top of the OS
you already have; it is not a from-scratch operating system.

v0.4.0 keeps everything from v0.3.0 and makes agent work cheaper to
pass along, safer to trust, and easier to inspect. Finished work now
reaches the next agent job in a filtered, capped form instead of raw;
a job can carry a verification command that judges its own output
before it counts as done; agent jobs can learn across runs through a
shared project memory; every run can be written out as OpenTelemetry
GenAI spans — with real token counts when the bundled adapter drives
the model, delivered over a side channel that never touches the job's
output; the real API key can stay inside the ai-os process behind a
per-run placeholder proxy; and a third sandbox backend runs jobs in
single-use microVMs for owners who have a runner.

## Highlights

### A third sandbox backend: local microVMs (improvement 23)

- `workerSandbox: "microvm"` runs each job in a **single-use microVM
  with its own kernel** — unlike a container, the job does not share
  the host kernel. ai-os contains no hypervisor: it writes a per-run
  VM spec (JSON: kernel/rootfs paths, RAM from the run's memory cap,
  vCPUs, the job directory as the only shared writable area at
  `/work`) and hands it to an owner-configured Firecracker-style
  **runner command** under a two-verb contract — `run` boots the VM
  and destroys it on exit, `kill <name>` destroys a timed-out VM by
  name.
- **Network is off in the spec by default** (no network device is
  declared at all); the only exception is the existing per-agent
  `agentAllowNetwork` switch, and the isolation note then says so
  loudly. Secrets travel as environment variable **names only** —
  key values appear neither in the spec file nor on the runner
  command line.
- Selecting microVM without a usable runner **degrades loudly** down
  the chain microVM → Docker → namespaces, with the journal recording
  the level that actually ran; no path runs unsandboxed.
- **Honest verification note:** the development machine has **no KVM
  and no real microVM runner**, so this backend is covered by unit
  tests over the pure spec builder plus end-to-end worker tests
  against a fake runner executable; real-VM integration tests exist
  but **skip** where no runner or KVM is present.

### Filtered output, handed to the next agent (improvements 24 + 25)

- The output filters of the companion tool **tok-forge** now live
  inside ai-os as a pure domain module. When a run finishes, the raw
  output is stored exactly as before (`job.output`, journal,
  artifacts — nothing is lost) and the kernel additionally computes
  `job.agentOutput`: the filtered view downstream agents read. Seven
  filters (git status/log/diff, test-runner output, ls/tree, grep,
  generic long output) are chosen from the job's command line. Two
  hard rules carry over: **fail-open** (any filter error falls back
  to the raw output) and **never longer** (a "filtered" text that is
  not shorter is discarded). The policy switch `outputFilter`
  defaults **on**; off means behaviour exactly as before.
- When an **agent job** has dependencies, the kernel now attaches
  each finished dependency's filtered output to the prompt the agent
  worker receives — the stored job record keeps the original prompt;
  the enriched prompt exists only for that run. Injection is capped,
  truncations are announced inside the prompt itself, a `job.context`
  journal event lists the per-dependency byte counts, and shell jobs
  are never injected into (a command line is not a prompt).
- Measured end-to-end through the real CLI: `git log` on a fake
  60-commit repository reached agents at 1,791 bytes instead of
  17,862 (**−90.0%**), and a dependency's 12,110-byte output arrived
  inside the dependent agent's prompt as 1,791 filtered bytes —
  10,319 bytes smaller than injecting the raw output.

### The key-hiding proxy (improvement 26)

- With `agentWorker.keyProxy` enabled, each agent run gets its own
  **loopback-only HTTP proxy**: the agent's environment carries a
  randomly generated per-run placeholder token and the proxy's URL
  instead of the real key; the proxy substitutes the real key
  (environment-only, as since improvement 22) when forwarding to the
  configured upstream, and a wrong or missing placeholder is refused
  with a 401 before anything is forwarded.
- The real key now exists only in the ai-os process. A test runs a
  proxied agent job through the real kernel and file stores, then
  scans every file under the data directory (queue, hash-chained
  journal, sandbox) and asserts the key appears nowhere. Default
  **off**, strictly validated at startup.

### A verification step — the judge (improvement 27)

- A job can carry a **verify command** (`add --verify "<cmd>"`).
  After every successful run, the kernel re-runs the shell worker on
  the verify command in the job's own private directory, with the
  run's **full raw output on stdin** — so a check can be as simple as
  `grep -q "total: 42"`, and it can also inspect files the job left
  behind.
- Exit 0 marks the record `verified: true` and logs `job.verified`;
  a non-zero exit or a timeout logs a distinct `job.verify_failed`
  and turns the run into a normal failure — retries re-run job +
  verification, recurring jobs reschedule only on a verified done,
  and dependents unblock only on a verified done. If no verify
  worker is assembled, a job with a verify command fails closed —
  never silently passed.
- The policy gate screens the verify command with the **same
  denylist** as the main command. `status` and the dashboard show a
  verified / verify-failed marker; jobs without a verify command
  behave exactly as before.

### Project memory: agent jobs learn across runs (improvement 28)

- With the `agentMemory` policy switch on (default **off**), agent
  jobs share an append-only **project memory store** at
  `<data>/memory/entries.jsonl` — kernel-managed, outside every job's
  sandbox, with the journal's corruption discipline.
- Before an agent run, the kernel attaches the store entries
  relevant to the job's prompt (capped per entry and in total,
  truncations announced in the prompt, `job.memory.injected` event).
  After the run, lines of the form `AIOS-MEMORY: <topic> | <content>`
  in the run's output are harvested into the store — stamped with
  the writing job's id and the run time, capped at 5 entries per run,
  exact duplicates refused; over-cap proposals are skipped with a
  journal event and never fail the job. Lessons from failed runs are
  harvested too — they are still knowledge.
- The operator gets `memory list`, `memory add` and `memory search`,
  which work with the switch on or off. There is deliberately no
  delete/edit command yet: a wrong entry is corrected by a newer one.
- **Honest note:** relevance is **simple keyword matching** (lower-
  cased word tokens of 3+ characters; score = how many of the
  prompt's distinct words appear in the entry) — no embeddings, no
  semantic understanding. Very short prompts, and short words in any
  language, can match weakly.

### OpenTelemetry GenAI tracing (improvement 29)

- Under the `tracing` policy switch (default **off**), every finished
  run is also written as **spans** to `<data>/traces.jsonl` —
  hand-rolled to the OpenTelemetry GenAI semantic conventions, no
  OTel dependency. An agent run is a root span `invoke_agent`, a
  shell/mock run a root span `execute_tool`, and a run's verification
  step a child `execute_tool` span.
- **Content capture is off, absolutely:** no prompt, output or
  command text is ever recorded — only metadata (durations,
  character lengths, exit codes, and model/token counts when a
  worker reports them). Trace-write failures degrade to
  `job.trace.error` journal events and never change a run's outcome.
- The operator surface is `trace <jobId>` (a per-run timeline) plus a
  per-job token section in `stats` that states its own coverage
  instead of printing a fake zero.
- **Honest note:** span timestamps come from the OS **wall clock**
  (millisecond precision — the trailing digits of the nanosecond
  fields are that fact, not invented precision), so span durations
  can differ by a few milliseconds from the effort ledger's
  monotonic-clock durations. There is no OTLP network export and no
  dashboard waterfall yet; the JSONL file is the read surface.

### Real token counts from the bundled adapter (improvement 30)

- The agent worker now sets an `AIOS_USAGE_FILE` environment variable
  on every agent run. Its value is just a **file name**
  (`.aios-usage.json`), resolved against the run's working
  directory — the only form valid in every sandbox backend, since
  each backend makes the job's private directory the working
  directory at a different absolute path.
- After a successful call, the bundled adapter writes the endpoint's
  `usage` (`prompt_tokens` → `inputTokens`, `completion_tokens` →
  `outputTokens`, plus the responding model) to that file — never to
  stdout, and only when the response actually carries a usable
  count. The worker reads it back, validates it strictly (one
  malformed field discards the whole file), fills the
  `WorkerResult.usage` port field opened by improvement 29, and
  **deletes the file** before the kernel inventories artifacts — so
  the usage JSON never lands in a job's record, output or artifacts.
- Verified end-to-end through the real CLI against a local
  OpenAI-format stub (fixed usage 123 in / 45 out): the span carries
  exactly those figures and the stub's model, `stats` totals them
  with 1/1 coverage — and the same flow works through the key-hiding
  proxy and inside the filesystem jail. Custom agent commands that
  know the convention can write the same file; ones that don't
  behave exactly as before. Workers that report nothing produce
  spans with no token attributes — the kernel **never estimates**
  token counts from text length.

### Injection caps in config + injected-bytes display (improvement 31)

- The four prompt-injection caps — per-dependency and total
  characters for dependency context (25), per-entry and total for
  project memory (28) — are now `config.json` keys
  (`agentContextPerDependencyChars`, `agentContextTotalChars`,
  `memoryPerEntryChars`, `memoryTotalChars`). The defaults are
  exactly the old constants (3,000 / 8,000 / 1,000 / 4,000), so a
  config that omits the keys produces byte-for-byte the same
  injected prompts as before; a wrong-typed or out-of-range value
  aborts startup with a `ConfigFileError` naming the field, its
  range and the current value. The memory **write** caps stay
  constants, deliberately.
- `status` and the dashboard now show each job's latest-run injected
  byte counts (dependency context + project memory); a later run
  that injects nothing resets the figures instead of leaving stale
  numbers on display.

## Upgrading from 0.3.0

- **Your data directory keeps working.** Queue records written by
  0.3.0 load unchanged — the new job fields (`verifyCommand`,
  `verified`) normalize to `null` on load — and the journal hash
  chain resumes across the upgrade; `ai-os verify` stays intact.
  The memory and trace stores are new files that appear only when
  the corresponding feature first writes.
- New `config.json` switches are all optional with safe defaults:
  `workerSandbox: "microvm"` is opt-in (with `workerMicroVmRunner`,
  `workerMicroVmKernelPath`, `workerMicroVmRootfsPath`,
  `workerMicroVmCpus`), `outputFilter` (on), `agentWorker.keyProxy`
  (off), `agentMemory` (**off**), `tracing` (**off**), and the four
  injection caps (the old constants). Invalid values are config
  errors that stop startup with a clear message.
- No CLI commands were removed or renamed. New since 0.3.0: the
  `memory` and `trace` commands, the `add --verify` flag, and the
  token section in `stats`.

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
npm install /path/to/ai-os-0.4.0.tgz
./node_modules/.bin/ai-os status

# or run it straight from the extracted tarball:
tar -xzf ai-os-0.4.0.tgz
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
ai-os stats                 # the effort ledger: durations, CPU, peak memory
ai-os verify                # journal integrity: intact
ai-os stop                  # emergency STOP — kernel takes no new work
ai-os resume                # release STOP
```

A job that must prove its own result — the verify command receives
the run's full output on stdin:

```bash
ai-os add --title "Compute a total" --kind shell \
  --cmd "echo total: 42" --verify "grep -q 'total: 42'"
ai-os run --cycles 1
ai-os status                # shows the verified marker
```

Project memory (opt-in via `"agentMemory": true` in
`<data-dir>/config.json`): agent jobs receive relevant entries in
their prompt and leave lessons behind as `AIOS-MEMORY:` lines in
their output.

```bash
ai-os memory add "deploy" "the staging box needs the VPN first"
ai-os memory list
ai-os memory search deploy
```

Tracing (opt-in via `"tracing": true`): every finished run lands in
`<data-dir>/traces.jsonl` as OpenTelemetry GenAI spans.

```bash
ai-os trace <jobId>         # per-run timeline: spans, durations, status
ai-os stats                 # includes per-job token totals + coverage
```

Full feature list: see [CHANGELOG.md](CHANGELOG.md). Real recorded
end-to-end runs: `KET-QUA-CHAY-THAT.md` (in the source repository).

## Verification

`npm run check` (lint + typecheck + dependency rules + tests):
**573 passed / 5 skipped**. The 5 skipped are the Docker and microVM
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
  weakly. Memory entries cannot be deleted or edited yet, only
  superseded by newer entries.
- **Trace timestamps are wall-clock**, millisecond precision (see the
  honest note above); there is no OTLP network export and no
  dashboard waterfall yet.
- **Token counts are real only for workers that report them** — the
  bundled adapter, or a custom agent command that writes the usage
  file. Other workers' spans carry no token attributes.
- The verification step runs in the job's own private directory —
  for **worktree jobs it does not run inside the worktree copy**;
  its duration is not part of the effort ledger; and on the Docker
  backend the verify command cannot read stdin (containers are
  launched without `-i`), so there it should check files instead.
- The key-hiding proxy covers **Bearer-token HTTP APIs only**;
  Docker and microVM backends have their own loopback and cannot
  reach it, so those backends keep the older env-passthrough path.
- Worktree merge-back is **all-or-nothing per job**: there is no
  selective per-file merge, and files over 100 MB have no content
  snapshot, so they are reported not mergeable instead of merged.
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
