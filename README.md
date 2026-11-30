# ai-os — an operating layer for self-driving agent teams

**ai-os** is a small runtime that manages a team of AI workers the way an
operating system manages programs: a scheduler with a heartbeat, a
persistent job queue, supervised workers, an append-only memory, and a
hard safety fence the system can never cross on its own.

It is **not** a from-scratch operating system. It is an *autonomy layer*
that runs on top of the OS you already have — built for one job: letting
agents work continuously **inside boundaries set by their human owner**.

## The six organs

| # | Organ | What it does |
|---|-------|--------------|
| 1 | **Kernel / heartbeat** | Wakes up each cycle, claims work from the queue, runs it, logs everything, sleeps. Stops early when the STOP switch is on. |
| 2 | **Worker manager** | Each job runs in a supervised child process: max runtime (killed on timeout), capped output, exactly one job with a fixed command and limits. A failing worker never crashes the kernel. |
| 3 | **Persistent job queue** | Every job lives in a durable queue with exactly five states — `queued → running → done / failed`, or `queued → blocked`. Illegal transitions throw. Restart the OS and the queue is intact. |
| 4 | **Memory** | An append-only JSONL journal (the black box: what ran, what was blocked, when) plus the queue itself as current state. Nothing is ever edited or deleted from the journal. |
| 5 | **Policy gate** | The fence, checked *before* any job runs: a forbidden-pattern list (e.g. `rm -rf`, `sudo`, `curl`), a per-cycle job cap, a per-cycle budget cap (over-cap jobs are deferred, not dropped), and an emergency STOP file that halts intake immediately. Every gate decision is journaled. |
| 6 | **Reporting** | `ai-os status` prints the STOP state, queue counts by status, the active policy parameters, per-job block reasons/outputs, and the latest journal events. `ai-os stats` prints the per-job **effort ledger** aggregated from the journal: runs, total/average/last duration, failure and timeout counts, CPU time and peak memory per job plus system totals. An authenticated web dashboard (`ai-os dashboard`) shows the same state in a browser (including a Duration column per job) and — after login — controls it (add/cancel/re-run jobs, engage STOP; every action journaled), and `ai-os verify` checks the journal's hash chain. |

## The autonomy fence

Autonomy is only ever granted *inside* the fence:

- **No self-replication.** The OS runs on the owner's machine, for the
  owner. It does not copy itself elsewhere or create accounts.
- **No spending.** No organ of the OS holds money or calls paid services.
  The policy "budget" is a per-cycle cap on abstract job cost, not cash.
- **Anything outside the fence waits for the owner.** Unfamiliar jobs,
  anything touching accounts, money, or legal status is recorded and
  held — never decided by the OS.
- **The owner can always stop everything.** The `STOP` file outranks
  every other organ and works even mid-run.
- **Everything is logged.** Intake, runs, blocks, deferrals, halts — all
  of it lands in the append-only journal.

Honest limitation: the policy gate is a *denylist*, not a sandbox. It
reliably blocks known-dangerous patterns, but unfamiliar jobs still need
a human's judgment. Shell workers do run in a *tightened* environment —
a private working directory per job under the data dir, a scrubbed
environment (only PATH/LANG/TZ/USER pass through, HOME points at the
job's own directory, no parent secrets leak in), and a configurable
virtual-memory cap (`workerMemoryLimitMb`, enforced with `ulimit -v`).
On top of that tightening, both real workers now have an **OS-level
isolation layer** (on by default, `workerIsolation` in `config.json`):
when the machine supports unprivileged `unshare`, the job runs in its
own user namespace with an **empty network namespace (no network at
all)** and a private mount namespace, and the isolation level actually
applied is recorded in the job result and the journal
(`job.isolation`). The shell worker is wrapped by command line, the
agent worker by argv (its configured command line stays intact, and
with a memory cap the order is `unshare` → the `ulimit` wrapper →
`exec` → the agent). Where namespaces are unavailable the job falls
back to the environment gate alone — and the record says so.
On top of the namespaces, the layer's strongest level — **jail** (its
own switch, `workerFilesystemIsolation`, also on by default) — builds
the job a **private filesystem root** inside its mount namespace
(bind mounts + `chroot`): the job's directory at `/work` is the only
writable area, system directories are mounted read-only, and host
paths outside the allowed area (the user's real home, the OS data
directory) do not exist in the new root. Jail capability is probed
separately; where it cannot be built, jobs degrade to the namespaces
level and the recorded note says why.
Above jail sits **jail+pid** (its own switch, `workerPidIsolation`,
also on by default): the job additionally gets its **own PID
namespace** (`unshare --pid --fork`) — it is PID 1 in its own process
namespace, so it can neither see nor signal host processes (at the
plain jail level it still shares the host PID namespace). The jail
setup also mounts a **fresh `/proc`** of that very namespace into the
root *where the platform allows mounting proc* — then `ps` and
`/proc` inside the jail show only the job's own processes. The two
sub-capabilities are probed separately because they genuinely come
apart: the machine ai-os runs on creates PID namespaces fine but its
platform refuses proc mounts inside user namespaces (a locked-down
container `/proc`), so there the applied level is jail+pid *without*
`/proc` — and the recorded note says exactly that instead of claiming
one. This is still not a full container: there is no cgroup
(resource caps remain `ulimit`-based, and a PID namespace does not
stop a job from fork-bombing inside its own namespace beyond the
memory cap and the system's process limits).

Both workers now run through a **pluggable sandbox backend**
(`workerSandbox` in `config.json`). The default `"namespaces"`
backend is the layer above, unchanged. The `"docker"` backend
runs each job in a **single-use container** (`docker run --rm`):
network off at container level (`--network none`), the job's
directory mounted at `/work` as the only host-shared writable
area, the job running as the OS process's own uid (not root),
and memory/CPU caps enforced by **real cgroups** (`--memory`,
`--memory-swap`, `--cpus`) — closing the no-cgroup gap of the
namespace levels when Docker is selected. The image is chosen
with `workerDockerImage` (default `alpine:latest`; it must
already exist on the machine — ai-os never pulls images, and an
agent job runs the configured agent command *inside* the image,
so the image must contain it). A timed-out job's container is
killed **by name** (`docker kill` + `docker rm -f`), because
killing the `docker` CLI does not stop a container. Honest
limits: a container shares the host kernel (it is not a VM),
the Docker daemon itself runs as root, and because the host
`/proc` sampler cannot see inside a container, Docker runs
record CPU/peak-memory as null in the effort ledger rather than
crediting the thin CLI client's numbers to the job. If Docker
is selected but unavailable, runs **degrade to the namespace
backend** and the isolation note says so prominently — the
journal always records the level that actually ran.
The `"microvm"` backend runs each job in a **single-use
microVM with its own kernel** — the step past containers,
following the Docker Sandboxes shape. ai-os ships no
hypervisor: it writes a per-run **VM spec** (kernel/rootfs
paths from `workerMicroVmKernelPath` / `workerMicroVmRootfsPath`,
RAM from the run's memory cap, vCPUs from `workerMicroVmCpus`,
the job directory shared at `/work` as the only host-shared
writable area, and network **off in the spec by default** —
no network device is declared) and hands it to an
owner-configured **runner command** (`workerMicroVmRunner`,
a Firecracker-style wrapper) under a two-verb contract
(`run --spec <file> --name <name>` boots the VM and destroys
it when the job ends; `kill <name>` destroys it by name —
the force-kill for timed-out runs, because killing the
runner does not guarantee the VM is gone). The spec carries
environment variable **names only**: the runner reads values
from its own process environment, so secret values appear
neither in the spec file nor on the runner command line.
MicroVM runs also record CPU/peak memory as null (the host
sampler only sees the runner process). If the runner is not
configured or not answering, runs **degrade loudly down the
chain** — microVM → Docker → namespaces — with a warning in
the isolation note at each step. Honest limit: a real run
needs a KVM host, a real runner and kernel/rootfs images,
none of which the development machine has — the backend is
verified end-to-end against a fake runner executable, and
the real-VM integration tests skip where no runner is
present. The backend port's shape (a launch handle plus a
box-kill sequence) remains ready for a future remote
microVM backend (E2B/Daytona style); none is implemented.

## Quick start (the demo)

```bash
npm install
npm run build

# enqueue work (data lives in ./.ai-os-data by default)
node dist/main.js add --title "Check the time" --kind shell --cmd "date"
node dist/main.js add --title "Disk usage"     --kind shell --cmd "df -h ."
node dist/main.js add --title "Must be blocked" --kind shell --cmd "rm -rf /tmp/x"

node dist/main.js run --cycles 1     # heartbeat: 2 jobs run, 1 is blocked
node dist/main.js serve --interval 5 --max-cycles 10
                                     # daemon mode: heartbeat loops, picking
                                     # up jobs enqueued mid-run; ends at the
                                     # cycle cap or the moment STOP engages
node dist/main.js status             # queue + policy gate + journal

node dist/main.js stop               # engage the emergency STOP file
node dist/main.js run --cycles 1     # kernel halts, takes no new work
node dist/main.js resume             # release STOP
```

Or run the scripted end-to-end demo, which records its full real output
into `KET-QUA-CHAY-THAT.md`:

```bash
bash demo.sh
```

Policy is configurable via `<data-dir>/config.json` (forbidden patterns,
per-cycle caps, worker timeout, cycle delay) — see
`src/domain/policy.ts` for the defaults.

**Injection caps (improvement 31):** how much context the kernel may
append to an agent job's prompt is configurable too. The defaults are
exactly the values that used to be hard-coded constants, so leaving
these keys out changes nothing:

| Key | Default | Valid range | Meaning |
| --- | --- | --- | --- |
| `agentContextPerDependencyChars` | 3,000 | integer 1 – 100,000 | Max characters of *each* finished dependency's output injected into an agent prompt (improvement 25). |
| `agentContextTotalChars` | 8,000 | integer 1 – 1,000,000 | Max characters of dependency output injected in total. Each part's effective cap is `min(per-dependency, remaining total)`, so a total below the per-part cap is valid — the total is then the binding one. |
| `memoryPerEntryChars` | 1,000 | integer 1 – 100,000 | Max characters of *each* project-memory entry injected into an agent prompt (improvement 28). Injection (read) cap only — the memory *write* caps are the separate keys in the next table (improvement 44). |
| `memoryTotalChars` | 4,000 | integer 1 – 1,000,000 | Max characters of memory content injected in total; same `min(...)` rule as the dependency pair. |

A non-integer or out-of-range value is a startup error
(`ConfigFileError` naming the field, its range and the current
value) — the OS refuses to start rather than silently misread a
cap. Truncation notes inside the prompt name the *effective* total
cap, so an agent can tell a configured 250 from the default 8,000.

**Memory write caps (improvement 44):** the three limits on the
*write* side of the project-memory store (improvement 28) are
configurable with the same discipline — the defaults are exactly
the values that used to be hard-coded constants, so leaving these
keys out changes nothing:

| Key | Default | Valid range | Meaning |
| --- | --- | --- | --- |
| `memoryWriteMaxEntriesPerRun` | 5 | integer 1 – 1,000 | Max memory entries one agent run may write into the store; further proposals are skipped with a `job.memory.skipped` journal event, as before. |
| `memoryWriteMaxEntryChars` | 1,000 | integer 1 – 100,000 | Max characters of one entry's content at write time; longer content is skipped whole (never truncated — cutting mid-sentence would corrupt a fact). |
| `memoryWriteMaxStoreChars` | 200,000 | integer 1 – 10,000,000 | Max total store size in characters (topic + content of every entry); once reached, new entries are skipped until the operator removes some with `memory remove`. |

Out-of-range values fail startup exactly like the injection caps
above, and the skip reasons recorded in the journal name the
*effective* cap, so a configured limit is distinguishable from the
default in the log. The operator's own `memory add` goes through
the same three caps, as it always has.

**Agent workers:** jobs of kind `agent` carry a prompt instead of
a shell command. Configure an external agent command in the same
`config.json` — `"agentWorker": { "command": "<cmd>", "args": ["..."] }`
(any agent CLI; nothing is hard-coded) — and the OS runs it under the
same timeout, policy gate, retry rules and sandbox as every other
job, collecting capped output:

```bash
node dist/main.js add --title "Ask the agent" --kind agent --prompt "Summarize today's factory status"
```

There are two ways to plug a **real AI** into that command slot:

1. **An agent CLI you already have** (Claude Code, Codex, OpenCode…).
   How the prompt reaches it depends on the CLI, so the argument
   contract is flexible: if any configured arg contains the
   placeholder `"{prompt}"`, the job's prompt is substituted into the
   argv array at that spot (never through a shell — special
   characters in the prompt cannot break or inject into the command)
   and stdin is closed empty; with no placeholder, the args stay
   untouched and the prompt is delivered over stdin as before.
2. **The bundled HTTP adapter** (`adapters/openai-agent.mjs`, plain
   Node, no dependencies) for any OpenAI-compatible chat endpoint —
   no CLI needed. Point `agentWorker` at it (see the sample config
   below); it reads the prompt from stdin (or from the `{prompt}`
   argument), POSTs to the endpoint, and prints the model's reply.

> **Trust warning.** The agent command is *third-party code running
> inside the sandbox* — the sandbox is the only fence around it.
> Only configure an agent command you trust. Every agent run is
> journaled with the exact command and effective arguments that ran
> (the `job.agent` journal event), with secret-looking values masked.
> Prefer running on Linux, where the namespace isolation layer
> (including network isolation) is available.

**API keys** are read *only* from environment variables — never
from `config.json`, never from the command line. List the variable
names you allow into agent jobs under `agentWorker.envPassthrough`;
the OS process's values for exactly those names are passed into the
agent's (otherwise scrubbed) environment, and their values are
masked out of the journal. **Networking** for agent jobs is a
separate opt-in switch, `"agentAllowNetwork": true` (default
`false`): sandboxes are network-off by default, so an API-calling
agent needs this switch — when on, *only* agent jobs get network
(the namespace backend drops the empty network namespace, the
Docker backend drops `--network none`, the microVM backend
declares a network device in the VM spec) and the isolation note in
the journal states loudly that the network was ON by owner
configuration. Shell jobs never get this switch. Running with a
real key is then one step — export the key in the shell that starts
ai-os:

```bash
export AIOS_AGENT_API_KEY=<your key>   # your shell only; never in config.json
node dist/main.js run --cycles 1
```

Sample `config.json` for the adapter path:

```json
{
  "agentAllowNetwork": true,
  "agentWorker": {
    "command": "node",
    "args": ["adapters/openai-agent.mjs", "--url", "https://api.openai.com/v1/chat/completions", "--model", "<model>"],
    "envPassthrough": ["AIOS_AGENT_API_KEY"]
  }
}
```

**Key-hiding proxy (opt-in):** with `envPassthrough` alone, the
agent process still *holds* the real key in its environment — a
prompt-injected or careless agent can print it into the job
output. Turn on `"agentWorker.keyProxy"` and the key never
reaches the agent at all (the Docker Sandboxes pattern: a
host-side proxy swaps a placeholder for the real credential):

```json
{
  "agentAllowNetwork": true,
  "agentWorker": {
    "command": "node",
    "args": ["adapters/openai-agent.mjs", "--model", "<model>"],
    "envPassthrough": ["AIOS_AGENT_API_KEY"],
    "keyProxy": { "enabled": true, "upstream": "https://api.openai.com", "keyEnv": "AIOS_AGENT_API_KEY" }
  }
}
```

For each agent run, ai-os starts a short-lived HTTP proxy bound
to `127.0.0.1` only (a random free port, or `"port"` when
configured). The agent's environment gets the key variable set
to a per-run **placeholder token** and the API URL variable
(`"urlEnv"`, default `AIOS_AGENT_API_URL` — the variable the
bundled adapter reads; in this mode the adapter args must *not*
pin `--url`, so the env URL wins) pointed at the proxy. The
proxy checks the placeholder, swaps in the real key (read from
the OS process's environment under `keyEnv`, as always — never
from a file) and forwards the request untouched; a wrong or
missing placeholder gets a 401 and nothing is forwarded. The
proxy dies with the run. The real key exists only in the ai-os
process: it is in no config file, no agent environment, no job
record, journal or artifact — a test scans every file under
the data directory after a proxied run and asserts the key is
absent. Honest limits: the placeholder is a live credential
*for the duration of the run* — anything holding it can spend
the owner's API credit through the local proxy, though it is
useless at the upstream itself and is never written down; only
Bearer-token HTTP APIs fit this pattern; and the agent must be
able to reach the host's loopback — true for direct runs and
for the namespace backend with `agentAllowNetwork` on, but
*not* inside Docker/microVM sandboxes, which have their own
loopback (those keep using the `envPassthrough` path). Default
off; a malformed `keyProxy` block aborts startup like the
other safety switches.

**Token usage (side channel):** the endpoint's `usage` figures
never travel over the agent's stdout — that stream *is* the
job's output. Instead, the agent worker sets an
`AIOS_USAGE_FILE` environment variable on every agent run.
Its value is just a file name (`.aios-usage.json`) resolved
against the run's working directory — the job's private
directory under every sandbox backend, at whatever absolute
path that backend mounts it (`/work` in the jail, Docker and
microVM backends) — so the one bare name works everywhere.
The bundled adapter writes `{model, inputTokens,
outputTokens}` there after a successful call (mapping the
response's `prompt_tokens`/`completion_tokens`), only when
the response carries a usable count, and a failed write
never fails the run. The worker then reads the file back,
validates it strictly (one malformed field discards the
whole file), reports it through `WorkerResult.usage` —
feeding the tracing spans and the `stats` token totals
(improvements 29/30) — and deletes it before artifact
inventory, so it never appears in a job's record, output or
artifacts. Any agent command may write the same file to
report its own usage; commands that don't are unaffected.

**Dependency context:** when an agent job declares
dependencies (`add --after <id>`), the kernel appends the
finished dependencies' output to the prompt before handing
it to the agent worker, so a chained agent job actually
reads what the previous steps produced. It reads the
**filtered** copy (`agentOutput`, improvement 24) when one
exists and the raw output otherwise; each dependency
contributes at most 3,000 characters and all of them at
most 8,000 in total, with any truncation announced inside
the prompt. Both caps are configurable
(`agentContextPerDependencyChars` / `agentContextTotalChars`
in `config.json`, improvement 31 — the figures above are
the defaults). The job record keeps the original prompt — the
enriched prompt exists only for that run — and the journal
records what was injected (`job.context` event +
`injectedContextBytes` in the run's ledger metrics); the
latest run's injected byte counts also surface in `status`
and in the dashboard's outputs section (improvement 31).
Jobs without dependencies and non-agent jobs are unaffected.

**Worktree jobs:** `add --worktree <source-dir>` makes a job work
on a **private copy** of a directory instead of in its empty
private directory (the git-worktree pattern, as in Orca: one copy
per job, so parallel jobs on the same source never collide). The
source is never written by the job. When a run ends — done or
failed — the OS records a **change manifest** against the source
(added / modified / deleted files with SHA-256 on both sides;
read it with `artifacts <jobId>`), snapshots the content of the
added/modified files into the job's snapshot store, and deletes
the copy; every retry starts from a fresh copy. The OS **never
merges on its own** — merging is the operator's explicit
`apply-worktree <jobId>` command. Before writing anything, the
merge **verifies the source is still exactly as the job left
it**: every modified/deleted file must still hash to the
source-side hash recorded in the manifest, every added file must
still be absent, and the snapshotted content must still match
the copy-side hash. Any mismatch is a conflict and **nothing is
applied** (all-or-nothing); `--dry-run` prints the verified plan
without touching the source. Files over the 100 MB hash
threshold carry no snapshot, so they are reported as not
mergeable instead of being merged blind. A successful merge is
marked on the job record (a second merge is refused) and logged
as `job.worktree.applied`. Copies are capped at 200 MB of file
content (a larger source fails the job clearly before it runs),
and system directories, the OS data directory itself and the
user's home directory are rejected as sources:

```bash
node dist/main.js add --title "Refactor the docs" --kind shell \
  --cmd "sed -i 's/old/new/' README.md" --worktree ~/projects/my-app
node dist/main.js run --cycles 1
node dist/main.js artifacts <jobId>            # the change manifest: what the copy changed
node dist/main.js apply-worktree <jobId> --dry-run   # verified merge plan, source untouched
node dist/main.js apply-worktree <jobId>             # merge it back into the source
node dist/main.js apply-worktree <jobId> --files README.md,src/app.ts   # selective merge: only these manifest paths
```

**Selective merge (improvement 35):** `--files` takes a
comma-separated list of manifest paths (relative, as shown by
`artifacts`) and merges only those. Only the selected entries are
conflict-checked and written — including deletions: a selected
file the run deleted in the copy is deleted at the source, exactly
as in a full merge — while a conflict on an unselected file does
not block the merge, and the result output states that explicitly.
Everything unselected stays untouched in the source. The job
record remembers the selectively merged paths
(`worktreeAppliedFiles`) instead of marking the manifest applied,
so the remaining paths can be merged later with another `--files`
call, or with a plain `apply-worktree`, which then merges only
what remains; re-selecting an already-merged path is a clear
error rather than a fake conflict, and the manifest is marked
applied only once every path has been merged. The selection is
validated before anything is planned or written — absolute paths,
paths containing `..`, and paths not in the manifest are rejected
and nothing is merged. The `job.worktree.applied` journal event of
a selective merge lists the merged files and how many changes were
skipped.

**Verification step (verify command):** `add --verify "<command>"`
gives a job a judge of its own (the planner/worker/judge pattern).
After every **successful** run of a job that has a verify command,
the OS runs that command — through the same shell worker and
sandbox as the job itself, in the job's own private working
directory — and hands it the run's **full raw output on stdin**,
so checks like `grep -q "total: 42"` or a script that reads stdin
(or inspects the files the run left in its directory) just work.
Exit 0 → the run counts as `done` and the job record carries
`verified: true` (journal event `job.verified`). A non-zero exit
**or a timeout** (the verify run inherits the job's own timeout)
→ the run counts as **failed**: the journal gets a distinct
`job.verify_failed` event with the exit code, logged just before
the run-end `job.failed`, and the normal retry policy applies —
a retry re-runs the job *and* the verification. The policy gate
screens the verify command against exactly the same denylist as
the main command before anything runs, and a job whose main run
failed is never verified. `status` shows a one-line verified /
verify-failed marker for jobs whose latest run went through
verification, and the dashboard marks such jobs in the queue
table. Honest limits: verification runs in the job's private
directory — for worktree jobs that is *not* inside the run's
copy; the verify run's own duration is kept out of the run's
main `durationMs` but is recorded separately in the effort
ledger as `verifyDurationMs` on the run-end event and
aggregated by `stats` (improvement 34, see the Status
section); and under the Docker
sandbox backend the stdin text is written to the `docker` client
process, which does not forward stdin into the container (no
`-i`), so on that backend a verify command should check the
job's files rather than read its stdin.

**Project memory (long-term memory for agent jobs):** with
`"agentMemory": true` in `config.json` (default **off**), agent
jobs stop starting from a blank slate. The kernel keeps a
shared, per-project memory store — a JSONL file
at `<data>/memory/entries.jsonl` (writes append; operator
removal rewrites it atomically, improvement 32), managed by the kernel and
**outside every job's sandbox** (the journal's storage
discipline without its hash chain: this is a working store,
not the audit log, and every write/skip is already recorded
in the hash-chained journal). Before an agent job runs, the
kernel attaches the entries relevant to its prompt — simple
keyword overlap on tokens of 3+ characters, most relevant
first, newest first on ties — capped at 1,000 characters per
entry and 4,000 in total, with truncations announced inside
the prompt (both injection caps are configurable via
`memoryPerEntryChars` / `memoryTotalChars` in `config.json`,
improvement 31 — the figures above are the defaults; the
write caps below are not configurable); the stored job record keeps the original prompt,
a `job.memory.injected` journal event lists the per-entry
byte counts, and the run's ledger metrics carry
`injectedMemoryBytes`. After the run, the kernel harvests
lines of the form `AIOS-MEMORY: <topic> | <content>` from the
job's full raw output and writes them into the store stamped
with their provenance (writing job id + timestamp) — the
agent *proposes*, the kernel writes, so a job can never
corrupt the store's format. Writes are capped (content
≤ 1,000 characters, topic ≤ 120, at most 5 entries per run,
exact duplicates refused, store ≤ 200,000 characters);
anything over a cap is skipped with a `job.memory.skipped`
journal event and **never fails the job**. The operator
manages the store directly with `memory list`,
`memory add "<topic>" "<content>"` (source recorded as
`cli`, same caps — but a refused add is a loud error, not a
silent skip), `memory search "<keyword>"` and
`memory remove "<id>"` (improvement 32: every entry has a
stable id derived from the entry itself, `memory list`
prints it, and removal — journaled as `memory.removed` —
is an atomic rewrite of the store file; an unknown id is
a loud error and changes nothing); those work
whether or not the switch is on — the switch only governs
the agent jobs themselves. Shell jobs are never injected
into and never harvested. Honest limits: relevance is plain
keyword matching (no embeddings, no semantic ranking), and
removal is by exact id only — there is no bulk delete or
edit-in-place; a wrong entry is either removed by id or
corrected by appending a newer one, which is also the one
preferred on equal relevance.

**Tracing (OpenTelemetry GenAI spans):** with
`"tracing": true` in `config.json` (default **off**, strictly
validated at startup like the other behaviour switches),
every finished job run is also recorded as **spans** in
`<data>/traces.jsonl` — one JSON object per line, written by
hand to the OpenTelemetry GenAI semantic conventions (no
OTel library): an agent run becomes a root span named
`invoke_agent`, a shell/mock run a root span named
`execute_tool` (from a GenAI system's point of view a shell
command the OS executes is a tool execution), and a run's
verification step (improvement 27) becomes a child
`execute_tool` span pointing at the root via
`parentSpanId`. Spans carry the OTLP-style shape — hex
`traceId`/`spanId`, `startTimeUnixNano`/`endTimeUnixNano`
as strings, `status.code` of `STATUS_CODE_OK` /
`STATUS_CODE_ERROR` (the *effective* outcome: a
verify-failed run is an ERROR span with
`ai_os.verify_failed: true`) — with two documented
simplifications: attributes are a flat key→value object
instead of OTLP's `{key, value}` array, and span kind is
the string `"internal"`. Attributes follow the GenAI
conventions where the data exists:
`gen_ai.operation.name`, plus the ai-os keys
`ai_os.job.id`, `ai_os.job.kind`, `ai_os.exit_code`,
`ai_os.prompt.chars` / `ai_os.output.chars` (character
*lengths* only). **Content capture is OFF, absolutely:**
no prompt, output or command text ever lands in a span —
only metadata. The operator reads traces with
`trace <jobId>` (a per-run timeline: span, duration,
status, and model/token figures when present) and `stats`
gains a per-job token section aggregated from the trace
file, which states its own coverage. The web dashboard
renders the same spans as a **timeline (waterfall)**
(improvement 33): the most recent runs with spans (at most
five, newest first), one block per run with bars positioned
and sized by time inside the run's window — the root span
plus the verification child span indented — coloured by
status (green OK, red ERROR) and labelled with duration
and, when the span carries them, model and token figures.
The section is read-only and does not depend on the
`tracing` switch (the switch governs *writing* spans);
when the trace file has no spans the section is simply
absent and the page is unchanged, and a trace read error
likewise leaves it absent — read errors are reported by
the `trace` command, following the `stats` precedent that
an observability extra never breaks the main surface. The file follows the
journal's corruption discipline (a truncated last line is
tolerated with a warning, mid-file corruption is a hard
error) but carries no hash chain — it is observability
data, not the audit log; a failed trace write degrades to
a `job.trace.error` journal event and never changes a
run's outcome. Honest limits: **token counts exist only
when a worker reports them** through the optional
`WorkerResult.usage` port field (`gen_ai.request.model`,
`gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`).
Since improvement 30 the agent worker *does* report them
for the bundled adapter, through a clean side channel (see
"Token usage" under Agent workers): the adapter writes the
endpoint's `usage` figures to a small file in the run's
working directory instead of printing them — an agent
command's stdout/stderr are merged into the job's output,
so anything printed there would corrupt the output (and
the dependency-context / memory-harvest inputs built on
it). Spans from custom agent commands that never write
that file still carry **no** token attributes — the
absence is the honest "not measured", and the kernel never
estimates tokens from text length. Span timestamps come
from the OS wall clock (millisecond precision; the nano
fields therefore end in six zeroes), and trace/span ids
are derived deterministically from the run's identity
(job id + start time + attempt) — unique per run, not
cryptographic.

**Exporting traces (OTLP over HTTP, improvement 38;
batched per run in improvement 42):** the local JSONL
file stays the system of record, but with
`"tracingExport"` in `config.json` the spans of each
run are *also* POSTed to an external OTLP collector
(Jaeger, Grafana Tempo, the OpenTelemetry Collector,
…) as standard OTLP/JSON — once every span of the run
is safely in the trace file, they travel together in
one payload: a real `resourceSpans` / `scopeSpans` /
`spans` structure with typed `{key, value}`
attributes, numeric span-kind and status enums, and a
minimal resource (`service.name = "ai-os"`):

```json
"tracingExport": { "url": "http://localhost:4318/v1/traces", "timeoutMs": 5000 }
```

`timeoutMs` is optional (default 5000, valid range
100–60000); an absent or `null` `tracingExport` (the
default) disables export entirely — no exporter is
even constructed, so no network connection is opened
for traces and behaviour is exactly as in improvement
29. The config is strictly validated at startup like
every other key (a malformed URL or an out-of-range
timeout is a `ConfigFileError`). Export is strictly
best-effort: **one attempt per run batch, no silent
retries**; a network error, a non-2xx reply or a
timeout only produces a single
`job.trace.export_failed` journal event (naming the
batch size) with a shortened reason — it never
changes a run's outcome, and the spans remain in the
local trace file regardless. The content-capture rule
applies unchanged to the export path: the payload
carries exactly what the spans carry — metadata,
never prompt or output content.

**Multiple queues (improvement 47):** until now every job
ran in a single queue under the global per-cycle caps. A
job can now belong to a **named queue** — `add --queue
<name>`, or the optional queue field on the dashboard's
add form. The queue named `default` always exists and is
where every job without `--queue` goes, behaving exactly
as before; queue files written by older versions load
with every job in `default`. Further queues are declared
in `config.json`, each with its **own per-cycle caps**:

```json
"queues": {
  "batch":  { "maxJobsPerCycle": 1, "budgetPerCycle": 100 },
  "urgent": { "maxJobsPerCycle": 5, "budgetPerCycle": 5 }
}
```

The `queues` key is validated at startup like every other
config key (names must be letters/digits/`-`/`_` starting
with a letter or digit, at most 64 queues, both caps
integers in range — `maxJobsPerCycle` 1–10,000,
`budgetPerCycle` 1–100,000,000): a bad value is a
`ConfigFileError` naming the queue and the field, and the
OS refuses to start. A queue that is *not* declared cannot
receive jobs at all — enqueueing into one is refused at
the gate with an error listing the queues that do exist,
so no job can land in a queue that would never run.
Declaring an entry for `default` itself gives the default
queue its own caps; without one it uses the global caps,
as before. Cycle planning picks jobs **round-robin
across queues**: within each queue the existing priority
order applies unchanged (higher priority first, older
first on ties), and each pass gives every queue with room
exactly one job — the first in its order that fits all
four caps — so a flooded high-priority queue cannot
starve the others while global room remains. The global
caps stay the ceiling over everything: the sum over all
queues never exceeds `maxJobsPerCycle` / `budgetPerCycle`
even when the per-queue caps add up to more. `list` shows
a job's queue (only for non-default queues, so
single-queue output is unchanged), `status` adds a
per-queue counts section when more than one queue exists,
and the dashboard's job table gains a Queue column plus
the same per-queue section under the same condition. No
journal event types were added — the only trace is a note
on the existing `job.enqueued` event for non-default
queues, so old journals verify exactly as before. Honest
limits: fairness is plain round-robin — there are no
weights or priorities *between* queues; the caps are
per-cycle counts, not true concurrency limits (a cycle
still runs its selected jobs one after another); and
removing a queue from the config leaves its queued jobs
deferred — never selected — until the queue is declared
again (they are never silently moved to another queue).

## CLI reference

```text
ai-os [--data <dir>] <command> [options]     (data dir defaults to ./.ai-os-data)
```

| Command | What it does |
|---------|--------------|
| `add --title <t> --kind shell\|mock --cmd <cmd>` | Enqueue a shell job. Options: `--cost <n>`, `--priority <n>` (higher runs first), `--retries <n>`, `--timeout <s>` (per-job runtime cap overriding the OS default; the worker is killed at the job's own cap and the job fails with a recorded timeout reason), `--after <jobId>` (repeatable — run only when every dependency is `done`; a `failed`/`blocked` dependency blocks this job with the reason recorded), `--every <60s\|5m\|1h>` (recurring: re-queues itself after each `done` run), `--at <ISO time>` (wall-clock one-shot: runs exactly once at that moment; a past moment counts as already due and runs at the first cycle), `--daily <HH:MM>` (wall-clock daily: runs every day at that local time — the process timezone, `TZ` if set else the system zone — and re-schedules to tomorrow after each `done` run), `--weekly <dow> <HH:MM>` (wall-clock weekly: runs every week on that weekday at that local time; `<dow>` is `mon`…`sun` or a number `0`–`6` where **0 = Sunday**, and the job re-schedules to the same weekday next week after each `done` run), `--monthly <day> <HH:MM>` (wall-clock monthly: runs every month on that day-of-month, `1`–`31`, at that local time; **a month that does not have that day is skipped entirely** — e.g. day 31 never runs in February, with no clamping to the month's last day and no catch-up run), `--cron "<expression>"` (full cron schedule: a standard 5-field expression — minute, hour, day-of-month, month, day-of-week — with `*`, ranges, lists, steps and English month/weekday abbreviations, in the process timezone; day-of-week `0` and `7` are both Sunday; **the classic cron OR rule applies**: when both day-of-month and day-of-week are restricted, a day matches when either matches; an invalid expression is rejected at enqueue time with an error naming the wrong field/item; no seconds field and no `@daily`-style macros). The schedule options are mutually exclusive. `--worktree <dir>` (worktree job: each run works in a fresh private copy of `<dir>` — the source is never written; when the run ends, a change manifest against the source is recorded on the job and the copy is deleted; copies are capped at 200 MB and system/data/home directories are rejected as sources; the OS never merges on its own — see `apply-worktree`). `--verify <cmd>` (verification step: after each successful run the OS runs `<cmd>` in the job's private directory with the run's full raw output on its stdin; exit 0 → `done` with `verified: true` on the record, non-zero or timeout → the run counts as failed with a `job.verify_failed` journal event and retries re-run job + verification; the policy gate screens it with the same denylist as the main command). `--queue <name>` (multiple queues, improvement 47: the job belongs to the named queue — `default` always exists; any other queue must be declared in `config.json` under `queues` with its own per-cycle caps, and enqueueing into an undeclared queue is refused with an error listing the existing queues). |
| `add --title <t> --kind agent --prompt <p>` | Enqueue an agent job (same options); the prompt goes over stdin to the configured external agent command — or into its argv at the `"{prompt}"` placeholder if the configured args contain one. |
| `list` | List all jobs and their states (done jobs include their artifact count; a job in a named queue shows its queue name — jobs in the `default` queue render exactly as before). |
| `artifacts <jobId>` | List a done job's output files: name, full path, size, SHA-256, mtime. Files over 100 MB are listed without a hash. For a **worktree job**, also prints the change manifest of the latest run against its source directory (added / modified / deleted with the copy-side SHA-256; files over the hash threshold are compared by size only) — printed even when the job failed, because the manifest is the basis for the operator's merge-or-discard decision. |
| `apply-worktree <jobId> [--dry-run] [--files <p1,p2,...>]` | Merge a worktree job's latest change manifest back into its source directory — operator-invoked only, the OS never merges on its own. First **verifies the source is untouched since the run**: modified/deleted files must still match the source-side SHA-256 recorded in the manifest (symlinks: the recorded target), added files must still be absent, and the content to write (snapshotted when the manifest was computed) must still match the copy-side hash. Any conflict or unverifiable entry **aborts the whole merge — nothing is written** — and is listed with its reason. Files over the 100 MB hash threshold have no content snapshot and are reported as not mergeable. Manifests recorded before this feature lack source-side hashes and are refused by default. On success the job record is marked as applied (a second merge is refused) and a `job.worktree.applied` journal event records the counts. `--dry-run` prints the verified plan only. `--files` merges selectively: only the listed manifest paths are verified and written (conflicts on unselected files do not block; a selected deletion deletes at the source), the rest stays untouched and unmarked so it can be merged later; absolute paths, `..` escapes and unknown paths are rejected before anything is written. |
| `run [--cycles <n>]` | Run n heartbeat cycles (default 1). |
| `serve [--interval <s>] [--max-cycles <n>]` | Daemon mode: heartbeat loops, picking up jobs enqueued mid-run; ends at the cycle cap (default 0 = unlimited) or the moment STOP engages. |
| `status [--journal <n>]` | Report: queue counts, policy gate state, per-job details, latest journal events. For agent jobs whose latest run had context injected, one extra line per job: `ngữ cảnh đã tiêm: X byte (phụ thuộc) + Y byte (bộ nhớ)` (each side shown only when that side was actually injected; the dashboard's outputs section shows the same figures). When more than one queue exists (improvement 47), a per-queue counts section follows the totals — counts by status plus each queue's effective per-cycle caps — and each non-`default` job carries a queue line; with a single queue the report is exactly as before. |
| `stats` | Effort ledger aggregated from the journal (not the live queue): per job — run count, done/failed/timeout split, total + average + last-run duration, total CPU time and peak memory; plus system totals and the failure rate. Every finished run is recorded in its journal end event (`job.done` / `job.failed` / `job.timeout`) as a hash-protected `metrics` record: wall duration (monotonic clock in the worker; a timed-out job records the real time until it was killed), exit code, killing signal, and CPU time + peak RSS of the job's process tree sampled from `/proc` on Linux. Whatever cannot be measured (mock workers, no `/proc`) is recorded as `null` and shown as `—`, never invented; runs from journals written before this feature are counted but reported as unmeasured. When the trace file (see `trace`) has spans, a per-job **token** section aggregated from it is appended, stating its coverage (runs that reported token counts / runs traced). |
| `dashboard [--port <n>]` | Authenticated web dashboard at `http://127.0.0.1:<port>` (default 8420), auto-refreshing every 10 s. **Requires a token** — env `AI_OS_DASHBOARD_TOKEN` or the `dashboardToken` field in `<data>/config.json`; with no token it refuses to start. After login (form at `/login`) you can add shell jobs (with an optional cron expression and an optional queue, improvement 47), cancel queued jobs, re-run failed jobs and engage STOP; every POST needs the session CSRF token and logs its own `dashboard.*` journal event. The job table carries a Queue column, and with more than one queue configured a per-queue counts section appears (improvement 47). Localhost only — use an SSH tunnel for remote access, there is no HTTPS yet. |
| `memory list` | List the project memory store (improvement 28): every entry with topic, provenance (writing job id or `cli`), timestamp and its stable id (improvement 32), oldest first. |
| `memory add "<topic>" "<content>"` | Add a memory entry by hand (source `cli`, journaled as `memory.added`). Same write caps as agent-proposed entries (content ≤ 1,000 chars, topic ≤ 120, store ≤ 200,000 chars, exact duplicates refused) — a refused add is an error with the reason, nothing written. Works regardless of the `agentMemory` switch. |
| `memory search "<keyword>"` | Case-insensitive substring search over topic + content of the memory store. |
| `memory remove "<id>"` | Remove one entry from the memory store by its stable id (improvement 32; ids are printed by `memory list`). The entry is never injected again; the removal is journaled as `memory.removed` (id + topic + content preview + provenance). An unknown id is an error and the store is left unchanged. Works regardless of the `agentMemory` switch. |
| `trace <jobId>` | Print the run timeline of one job from the trace file (`<data>/traces.jsonl`, improvement 29): one trace per run — the root span (`invoke_agent` for agent jobs, `execute_tool` for shell/mock jobs, per the OpenTelemetry GenAI conventions) plus a child span for the verification step when it ran — each with duration, OK/ERROR status, and model/token figures only when the worker reported them. Traces are only *written* while the `tracing` switch in `config.json` is on (default **off**); reading works regardless. Spans never contain prompt/output content — metadata and character lengths only. When the trace file has spans, `stats` also prints a per-job token section aggregated from it, stating how many runs actually reported token counts. |
| `verify` | Verify the journal's hash chain: reports "intact" or the first broken entry (exit 1 on a break). |
| `stop` / `resume` | Engage / release the emergency STOP file. |
| `--version` / `-v` / `version` | Print the package version — exactly one line, the `version` field of the package's own `package.json` (the single source; no second hard-coded copy anywhere) — and exit 0. Works in any directory: the entry point answers *before* loading config, so neither a data dir nor a valid `config.json` is needed. Recognized only as the **first** argument; after a subcommand (e.g. `add --version`) it keeps that subcommand's existing meaning. |
| `help` | Print usage. |

## Architecture

Three layers, enforced by machines rather than conventions
(ESLint + dependency-cruiser + strict TypeScript, all part of
`npm run check`):

```
src/ui/       CLI — talks only to the domain
src/domain/   Pure logic: jobs, policy, kernel, reporting, ports
src/infra/    Port implementations: JSON/JSONL files, child processes
src/main.ts   The single composition root
```

```bash
npm run check   # lint + typecheck + dependency rules + 737 tests
```

## Status

v0.8.0 — eighth release (2026-11-30). New in v0.8.0:
full cron-expression schedules (46) — written up in the
Newest paragraphs below. New in v0.7.0:
unmeasured verification is now visible on the web
dashboard (45). New in v0.6.0:
verification duration on the web dashboard (41), batched
OTLP trace export (42), and the project-memory write caps
moved into config (44). New in v0.5.0: a remove
command for project memory (32), the trace timeline
(waterfall) on the dashboard (33), verification duration in
the effort ledger (34), selective per-file worktree merge
(35), a `--version` flag for the CLI (36), and OTLP trace
export over HTTP (38). New in v0.4.0: a third sandbox backend
(local microVMs, improvement 23), the embedded tok-forge
output filter (24) with dependency-context injection (25),
a key-hiding proxy for agent jobs (26), a per-job
verification step (27), long-term project memory for agent
jobs (28), OpenTelemetry GenAI tracing (29) with real token
counts delivered by the bundled adapter (30), and
configurable injection caps with injected-bytes display
(31). The core runs and is verified end-to-end (see
`KET-QUA-CHAY-THAT.md` for real recorded runs: safe jobs executed, a
forbidden job blocked by the gate, STOP engaged and released, job
priorities/retries, dependencies, recurring jobs, wall-clock schedules
(one-shot, daily, weekly and monthly) and full cron-expression
schedules, an agent job executed
by a configured external agent command, the tightened worker
environment, namespace + jail isolation proven live, the
authenticated dashboard exercised over real HTTP, and job artifacts).
Shipped in this release: the
persistent 5-state queue with priorities, retries, dependencies and
recurring jobs; shell and agent workers behind the environment gate
(per-job directory, scrubbed environment, memory cap); the policy gate
with STOP; the hash-chained journal with `verify`; daemon mode
(`serve`); the web dashboard; and job artifacts. New in v0.2.0:
namespace + filesystem ("jail") isolation for both workers,
wall-clock scheduling (`--at` one-shot, `--daily` daily), and an
authenticated web dashboard with controls (token login, session +
CSRF, add/cancel/re-run/STOP actions — each journaled; the dashboard
refuses to start without a token). New in v0.3.0: a PID namespace
inside the jail (the "jail+pid" level above), and weekly/monthly
wall-clock schedules (`--weekly <dow> <HH:MM>`, `--monthly <day>
<HH:MM>` — months lacking the chosen day are skipped, never clamped).
Also new in v0.3.0: a per-run **effort ledger** — every
run-end journal event now carries a hash-protected metrics record
(wall duration, exit code/signal, CPU time and peak memory sampled
from `/proc`), aggregated by the new `stats` command and a Duration
column on the dashboard. Also new: **worktree directory isolation**
(`--worktree <dir>`) — each run of a worktree job works in a fresh
private copy of a source directory (the source is never written),
and the run's change manifest against the source is recorded on
the job for the operator's merge-or-discard decision; the copy is
deleted afterwards and nothing is ever merged back automatically.
Newest: the operator-invoked **merge-back command**
(`apply-worktree <jobId> [--dry-run]`) — it applies the manifest
to the source only after verifying the source still matches the
source-side hashes recorded in the manifest (any conflict aborts
the whole merge, nothing is written), writes the content that was
snapshotted when the manifest was computed, marks the job as
applied, and logs `job.worktree.applied`.
Latest (core hardening, no new surface features): the data
directory is now protected by an **inter-process lock** (a `LOCK`
file in the data directory; every state-mutating operation and
each journal append runs inside it, and a second ai-os process
on the same directory is refused with a clear message naming
the holder PID — stale locks from dead processes are recovered
automatically), all state writes are **atomic and fsynced**
(temp file + fsync + rename + directory fsync), and corrupt
files fail loudly instead of silently: a corrupt queue file is
quarantined byte-for-byte with recovery instructions, a journal
whose last line was truncated by a crash mid-append reads fine
with a distinct truncated-tail warning (not a hash-chain
break — `verify` prints the two separately) while corruption
anywhere else in the journal is a hard error, and a
syntactically broken `config.json` aborts startup naming the
file and the error position instead of silently running on
defaults.
Newest (sandbox backends): both workers now run through a
**pluggable sandbox backend port** — the namespace layer became
one implementation of it (wrapped, not rewritten), and a
**Docker backend** (`workerSandbox: "docker"`) adds single-use
containers with network off, the job directory mounted at
`/work`, a non-root in-container user, and real **cgroup**
memory/CPU caps; timed-out containers are killed by name, and
selecting Docker on a machine without it degrades to the
namespace backend with a prominent warning in the isolation
note (the journal records the level that actually ran). A
third backend (`workerSandbox: "microvm"`) runs each job in
a **local microVM** with its own kernel via an
owner-configured Firecracker-style runner command: a per-run
VM spec (network off in the spec by default, environment
variable names only — no secret values), timed-out VMs
destroyed by name, and loud step-by-step degradation
(microVM → Docker → namespaces) when no runner is usable;
it is verified against a fake runner executable, as the
development machine has no KVM or real runner. A *remote*
microVM backend remains future work.
Newest (real-AI wiring): agent jobs can now drive a **real AI
endpoint** through the bundled `adapters/openai-agent.mjs` — a
zero-dependency command that talks to any OpenAI-compatible chat
endpoint, reading its API key **only** from an environment
variable (never from config or the command line, and scrubbed
from everything it prints). A configured agent arg containing
`"{prompt}"` receives the prompt in argv (never through a shell);
otherwise the prompt still goes over stdin. The new
`agentWorker.envPassthrough` list is the single explicit
exception to the environment gate's secret scrubbing, and the
`agentAllowNetwork` switch (default **off**) is the only way an
agent job gets network — shell jobs never do, and the journaled
isolation note says loudly when the network was on. Every agent
run journals its effective command with secret-looking values
masked (`job.agent`): the configured agent command is
third-party code, the sandbox is the only fence, and the
journal now says exactly what ran. Verified end-to-end against
a local OpenAI-compatible stub server; a run with a real API
key remains the owner's one step (export the key, run).
Newest (embedded output filter, improvement 24): the output
filters of the companion tool **tok-forge** now live inside
ai-os as a pure domain module (`src/domain/outputFilter.ts`).
When a run finishes, the kernel stores the worker's raw output
exactly as before (`job.output`, journal, artifacts — nothing
is lost) and additionally computes `job.agentOutput`: the
filtered view that downstream agent jobs read. Seven filters
(git status/log/diff, test-runner output, ls/tree, grep, and a
generic long-output filter) are chosen from the job's command
line, with content sniffing for test output as a fallback. Two
hard rules carry over from tok-forge: **fail-open** (any filter
error falls back to the raw output) and **never longer** (a
"filtered" text that is not shorter is discarded). Each
run-end journal metrics record also gains `outputBytes` /
`filteredOutputBytes`, so the savings are auditable in the
hash-chained journal. The switch is the policy field
`outputFilter` (`config.json`, default **on**); off means
behaviour exactly as before. Measured end-to-end on a fake
60-commit repository through the real CLI: `git log`
17,862 → 1,791 bytes handed to agents (**−90.0%**) and
`git status` on a dirty tree 605 → 74 bytes (**−87.8%**).
Newest (dependency context for agent jobs, improvement 25):
the filtered copy now has consumers. When an **agent job**
has dependencies, the kernel attaches each finished
dependency's `agentOutput` (falling back to the raw output
when no filtered copy exists) to the prompt the agent
worker receives — the stored job record keeps the original
prompt; the enriched prompt exists only for that run.
Injection is capped (3,000 characters per dependency,
8,000 characters total, constants documented in
`domain/kernel.ts`), truncations are announced inside the
prompt itself, a dedicated `job.context` journal event
lists the per-dependency byte counts, and the run's
ledger metrics carry `injectedContextBytes`. Shell jobs
are never injected into (a command line is not a prompt).
Measured end to end with a stub agent worker: a shell
job's 12,110-byte `git log` output reached the dependent
agent job as 1,791 filtered bytes inside a 2,031-byte
prompt — 10,319 bytes smaller than injecting the raw
output. The CLI `status` view and the web dashboard now
also show the filtered copy next to the raw output (with
the byte saving) whenever the two differ.
Newest (key-hiding proxy for agent jobs, improvement 26):
the second half of the Docker Sandboxes pattern scouted
earlier — a host-side proxy that swaps a placeholder for
the real credential. With `"agentWorker.keyProxy"` enabled,
each agent run gets its own loopback-only HTTP proxy: the
agent's environment carries a randomly generated per-run
placeholder token and the proxy's URL instead of the real
key, the proxy substitutes the real key (environment-only,
as since improvement 22) when forwarding to the configured
upstream, and a wrong or missing placeholder is refused
with a 401 before anything is forwarded. The real key now
exists only in the ai-os process — a test runs a proxied
agent job through the real kernel and file stores, then
scans every file under the data directory (queue,
hash-chained journal, sandbox) and asserts the key appears
nowhere. Default off, strictly validated at startup.
Tests 451 → 461 passed / 5 skipped.
Newest (verification step, improvement 27): a job can now
carry a **verify command** (`add --verify "<cmd>"`, stored
as `verifyCommand` on the record) — the judge step of the
planner/worker/judge pattern, written up in full under
"Verification step" above. After every successful run the
kernel re-runs the same shell worker on a copy of the job
whose command line is the verify command (worktree source
stripped, so verification happens in the job's own private
directory) and whose **stdin is the run's full raw output**;
exit 0 marks the record `verified: true` and logs
`job.verified`, while a non-zero exit or a timeout logs a
distinct `job.verify_failed` (with the exit code) and turns
the run into a normal failure — retries re-run job +
verification, recurring jobs reschedule only on a verified
done, and dependents unblock only on a verified done. The
policy gate screens the verify command with the same
denylist as the main command (a forbidden verify command
blocks the job before anything runs). `status` shows a
one-line verified / verify-failed marker and the dashboard
marks verified jobs in the queue table. Records written
before this feature load with both new fields `null` (no
verification), and jobs without a verify command behave
exactly as before. One environment finding along the way:
`execFile`'s `input` option never delivered EOF to the child
on this machine, so the shell worker now writes stdin by
hand and ends it (EPIPE swallowed). Tests 461 → 479
passed / 5 skipped.
Newest (project memory, improvement 28): agent jobs can now
learn across runs through a shared **project memory store**,
written up in full under "Project memory" above. With the
`agentMemory` policy switch on (default **off**, strictly
validated at startup like the other behaviour switches), the
kernel attaches the store entries relevant to an agent job's
prompt before it runs (simple keyword matching, capped at
1,000 characters per entry and 4,000 in total, truncations
announced in the prompt, `job.memory.injected` event +
`injectedMemoryBytes` in the run's ledger metrics) and
afterwards harvests `AIOS-MEMORY: <topic> | <content>` lines
from the run's full raw output into the store — stamped with
the writing job's id and the run time, capped at 5 entries
per run with content/topic/store-size caps and exact-duplicate
refusal; over-cap proposals are skipped with a
`job.memory.skipped` event and never fail the job. The store
itself is an append-only JSONL file at
`<data>/memory/entries.jsonl`, kernel-managed and outside
every job's sandbox, with the journal's corruption discipline
(a truncated last line is tolerated with a warning, mid-file
corruption is a hard error). The operator gets `memory list`,
`memory add` (source `cli`) and `memory search`, which work
with the switch on or off. With the switch off — or no store
assembled — behaviour is exactly as before, and shell jobs
are never injected into or harvested. Verified end to end
through the real CLI against a stub agent: run 1's lesson
landed in the store with its provenance, run 2 received it
inside its prompt, and its repeated proposal was refused as
a duplicate. Tests 479 → 509 passed / 5 skipped.
Newest (OpenTelemetry GenAI tracing, improvement 29):
every finished run can now also be written as **spans**
to `<data>/traces.jsonl` — hand-rolled to the OpenTelemetry
GenAI semantic conventions, no OTel dependency — under the
`tracing` policy switch (default **off**, strictly
validated at startup). An agent run is a root span
`invoke_agent`, a shell/mock run a root span
`execute_tool`, and a run's verification step a child
`execute_tool` span; status carries the run's effective
outcome, and attributes are metadata only — **content
capture is off**: no prompt, output or command text is
ever recorded, only character lengths and, when a worker
reports them through the new optional `WorkerResult.usage`
port field, the model name and token counts
(`gen_ai.request.model`, `gen_ai.usage.*`). When the run
went through the agent worker with the bundled adapter,
those figures are real endpoint numbers delivered over
the improvement-30 side channel (see the newest status
entry below); other workers report nothing and their
spans carry no token attributes — the kernel never
estimates them. The operator surface is `trace <jobId>`
(per-run timeline) plus a per-job token section in
`stats` that states its own coverage; trace-write
failures degrade to `job.trace.error` journal events and
never change a run's outcome. Tests 509 → 534 passed /
5 skipped.
Newest (real token counts for agent runs, improvement
30): the side channel the tracing entry above was waiting
for. The agent worker now sets an `AIOS_USAGE_FILE`
environment variable on every agent run — its value is
just a *file name* (`.aios-usage.json`), resolved against
the run's working directory, because every sandbox
backend makes the job's private directory the working
directory but at a different absolute path (the real path
for direct/namespace runs, `/work` inside the jail, a
Docker container or a microVM), so a bare name is the
only form that is valid everywhere. The bundled adapter,
after a successful call, writes the endpoint's `usage`
(`prompt_tokens` → `inputTokens`, `completion_tokens` →
`outputTokens`, plus the responding model) to that file
— never to stdout — and only when the response actually
carries a usable count; a failed write is swallowed and
never fails the run. After the run, the worker reads the
file back, validates it strictly (one malformed field
discards the whole file: counts must be non-negative
safe integers, the model a short control-character-free
string, at least one count present), fills
`WorkerResult.usage`, and deletes the file before the
kernel inventories artifacts or diffs a worktree, so the
usage JSON never lands in a job's record, output or
artifacts. A stale file from a previous attempt of the
same job is removed before the run starts, so old numbers
are never misread as new ones. Custom agent commands
that know the convention can write the same file; ones
that don't behave exactly as before. Verified end to end
through the real CLI against a local OpenAI-format stub
(fixed usage 123 in / 45 out): the span carries exactly
those figures and the stub's model, `stats` totals them
with 1/1 coverage — and the same flow through the
key-hiding proxy (improvement 26) and inside the
filesystem jail. Tests 534 → 559 passed / 5 skipped.
Newest (injection caps in config + injected-bytes
display, improvement 31): the four prompt-injection caps
— per-dependency and total for dependency context
(improvement 25), per-entry and total for project memory
(improvement 28) — are now `config.json` keys
(`agentContextPerDependencyChars`, `agentContextTotalChars`,
`memoryPerEntryChars`, `memoryTotalChars`) instead of
hard-coded constants. The defaults in
`defaultPolicyConfig` are exactly the old constants
(3,000 / 8,000 / 1,000 / 4,000), so a config that omits
the keys behaves byte-for-byte as before; a non-integer
or out-of-range value (per-part caps 1 – 100,000, totals
1 – 1,000,000) aborts startup with a `ConfigFileError`
naming the field, and the truncation notes inside the
prompt name the *effective* total, so a configured cap is
visible to the agent that hit it. The memory *write* caps
are deliberately not part of this — they stay constants.
The same change surfaces the numbers that until now lived
only in the journal: the run-stats aggregation now tracks
each job's latest-run `injectedContextBytes` /
`injectedMemoryBytes` (a later run that injects nothing
resets them — the figures describe the latest run, not
the latest injecting run), `status` prints a
`ngữ cảnh đã tiêm: X byte (phụ thuộc) + Y byte (bộ nhớ)`
line for jobs that have them, and the dashboard's outputs
section shows the same line; jobs without injection
render exactly as before. Tests 559 → 573 passed /
5 skipped.
Newest (memory remove command, improvement 32): the
project memory store can now be pruned by hand. Every
entry carries a **stable id** — 16 lowercase hex
characters derived purely from the entry itself
(`at + source + topic + content`, FNV-1a 64-bit) — so
entries written before ids existed have one the moment
they are read, the on-disk format is unchanged, and an
entry's id does not move when other entries are
removed. `memory list` prints each entry's id, and
`memory remove "<id>"` deletes that entry through the
kernel: a removed entry is never injected again, the
removal is journaled as `memory.removed` (id, topic, an
80-character content preview and the entry's
provenance — the audit trail lives in the hash-chained
journal, not in the store), and an unknown id is a loud
error that changes nothing. Underneath, the store
rewrites its file atomically (temp file + fsync +
rename + directory fsync, the queue store's discipline)
under the data lock — no tombstone lines, so the file
stays plain entry-only JSONL with its existing
corruption discipline, and a crash mid-removal leaves
either the old or the new file whole. Writes stay
append-only; removal is an operator-only path that
agent jobs never reach, and like the other `memory`
commands it works whether or not the `agentMemory`
switch is on. Tests 573 → 587 passed / 5 skipped.
Newest (trace timeline on the dashboard, improvement 33):
the spans of the trace file (improvement 29) are no longer
CLI-only — the web dashboard renders the most recent runs
as a **timeline (waterfall)**, at most five runs, newest
first. Each run is a block titled with the job's title,
the run's start time and the trace id; inside it, every
span is a labelled row (GenAI span name, OK/ERROR status,
duration computed from the span's own nano timestamps,
plus model/token/exit-code figures only when the span
carries them) above a bar positioned and sized by time
within the run's window, coloured green for OK and red
for ERROR; the verification child span is indented under
its root. The dashboard reads spans through the same
`TraceStore` port the `trace` command uses
(`Kernel.listTraces`) and never consults the `tracing`
switch — the switch governs writing, not reading. With no
spans the section is absent and the page is byte-for-byte
what it was; a trace read error (store not wired in this
composition, mid-file corruption) also leaves it absent,
following the `stats` token-section precedent — the
`trace` command remains the surface that reports read
errors. The bars are plain server-rendered HTML/CSS with
inline styles only (no new stylesheet rules, no
JavaScript), and span data (span names, model names) is
HTML-escaped like every other value on the page.
Tests 587 → 594 passed / 5 skipped.
Newest (verification duration in the effort ledger,
improvement 34): the verification step (improvement 27)
now has its duration measured and recorded, closing the
honest limit noted there. When a run goes through
verification, the run-end journal event's ledger record
carries a separate optional `verifyDurationMs` — the
verify worker's own monotonic measurement when it reports
one (at the assembly point the verify worker is the shell
worker), falling back to the wall-clock span around the
verify call, and `null` when the step ran but nothing
could measure it. The main `durationMs` still measures
only the job run itself — the two numbers are never
merged, so old readings keep their meaning. Like the
byte fields of improvements 24/25/28, the new field sits
outside the journal hash chain's canonical form, so
journals written before this change verify exactly as
before, and runs that never went through verification
carry no field at all. `stats` aggregates it per job and
system-wide (`verifiedRuns`, `measuredVerifiedRuns`,
`totalVerifyDurationMs`, with the same "unmeasured is
null, never 0" honesty as CPU time) and prints a
verification segment on a job's line — and on the totals
line — only when that job actually has verified runs, so
output for never-verified jobs is unchanged.
Tests 594 → 603 passed / 5 skipped.
Newest (selective per-file worktree merge,
improvement 35): `apply-worktree` (improvement 19)
gains `--files <path1,path2,...>` to merge only some of
a worktree job's manifest paths back to the source.
Only the selected entries are conflict-checked and
written — a file the run deleted is deleted at the
source when selected, while a conflict on an
UNSELECTED file does not block the merge and the
result output says exactly that. Unselected changes
stay untouched in the source. The job record gains
`worktreeAppliedFiles` (old records load with an
empty list): the paths merged selectively are
remembered instead of the manifest being marked
applied, so the rest can be merged later with another
`--files` call — or a plain `apply-worktree`, which
then merges only what remains. Re-selecting an
already-merged path is a clear error, not a fake
conflict; the manifest is marked applied only once
every path has been merged. Paths are validated
before anything is planned or written: absolute
paths, `..` escapes and paths not in the manifest are
rejected with nothing merged (atomic at the decision
level). Without `--files` on a never-partially-merged
manifest, behaviour, messages and journal events are
exactly improvement 19's. The `job.worktree.applied`
journal event of a selective merge lists the merged
files and the number of skipped changes, and the CLI
prints the same selection note. Selection state lives
on the job record only — the merge engine itself is
unchanged apart from taking an optional path filter.
Tests 603 → 612 passed / 5 skipped.
Newest (--version flag, improvement 36): the CLI gains
the standard version surface it lacked from v0.1 to
v0.4.0 (until now the version showed only as the help
banner's release-line label and inside package.json).
`ai-os --version`, `ai-os -v` and `ai-os version` print
exactly one line — the version itself — and exit 0.
The single source is the `version` field of the
package's own package.json, read at runtime: the
reader sits two levels below the package root in both
the source tree (src/ui/) and the built tree
(dist/ui/), so one relative path is correct in dev,
in tests and in the published tarball, with no
build-generated constant to drift and no second
hard-coded copy. The entry point answers BEFORE
loading config or building any infrastructure, so it
works in any directory — no data dir and no valid
config.json required (verified end-to-end against a
deliberately broken config file). Recognition is
first-argument only: after a subcommand (e.g.
`add --version`) the flag keeps that subcommand's
existing meaning. Tests 612 → 620 passed / 5 skipped.
Newest (OTLP trace export, improvement 38): spans can
now also leave the machine. With `"tracingExport":
{ "url": ..., "timeoutMs": ... }` in `config.json`
(absent or `null` — the default — means no export and
no network at all), every span, right after it is
safely appended to the local trace file, is POSTed to
the configured collector as a standard OTLP/JSON
payload (real `resourceSpans` structure, typed
attributes, numeric kind/status enums — the flat local
shape is translated by one pure builder in the
domain). The URL must parse as http/https and the
timeout (default 5000 ms) must be an integer in
100–60000, validated at startup like every other
config key. Export is a strictly secondary concern:
one attempt per span, no silent retries, and any
failure — network down, collector refusing, timeout —
degrades to a `job.trace.export_failed` journal event
while the run's outcome and the local trace file stay
exactly as they were. Content capture remains off on
the export path too: the payload carries only what
the span carries. Tests 620 → 637 passed / 5 skipped.
Newest (verification duration on the dashboard,
improvement 41): the effort ledger's verification
duration (improvement 34) reaches the last surface that
was missing it. The status report gains a `verifications`
map built from the same run-stats aggregation as the
Duration column itself, and a job's duration label on
the dashboard appends " · kiểm chứng: tổng <duration>
(N lần đo được)" — the total and the count cover only
the verification runs that were actually measured. A
job enters the map only when at least one verification
run measured (total non-null), so jobs that never
verify — and jobs whose verification ran unmeasured —
keep the exact previous label: no fabricated number
for an unmeasured step, and a dashboard with no
measured verification anywhere is byte-for-byte what
it was. Nothing about the journal format or the
measurement itself changes; this is the display layer
consuming improvement 34's data, following the
injections map precedent of improvement 31.
Tests 637 → 642 passed / 5 skipped.
Newest (batched OTLP trace export, improvement 42):
improvement 38 shipped every span as its own POST —
a run with a verification step cost two requests for
one trace. The spans of a run now travel together:
the kernel appends all of the run's spans to the
local trace file, then calls the exporter port once
with the whole batch, and the HTTP exporter sends a
single POST whose one `resourceSpans` → `scopeSpans`
carries every span in recording order (new pure
builder `buildOtlpTracePayloadForSpans`; the
single-span builder of 38 remains as the batch-of-one
case of the same path). The batching point is the
run itself, synchronously inside trace recording —
no time-based background queue, so a one-shot CLI
run cannot lose spans when the process exits.
Failure semantics are 38's, batch-scoped: one
attempt per batch, no retries, one
`job.trace.export_failed` event naming the batch
size, run outcome and local file untouched. One
deliberate strengthening: export happens only after
*all* of the run's spans are stored, so a mid-run
trace-store failure exports nothing instead of a
partial trace. The `tracingExport` config is
unchanged — same shape, same validation, absent or
`null` still means no exporter and no network.
Tests 642 → 647 passed / 5 skipped.
Newest (memory write caps in config, improvement 44):
improvement 31 moved the memory *injection* (read) caps
into config but left the three *write* caps of the
project-memory store as constants in the domain. They
are config keys now — `memoryWriteMaxEntriesPerRun`
(5), `memoryWriteMaxEntryChars` (1,000) and
`memoryWriteMaxStoreChars` (200,000) — with defaults
exactly equal to the old constants, so an existing
config.json behaves byte-for-byte as before. The
kernel builds the effective write-cap set from
`PolicyConfig` and hands it to the same pure planner
(`planMemoryWrites`) on both write paths — agent
harvest and the operator's `memory add` — and the
skip reasons written to the journal
(`job.memory.skipped`) name the *effective* cap, not
the constant. Validation follows the improvement-31
pattern exactly: a pure finder
(`findInvalidMemoryWriteCap`) over a ranges table,
checked at the composition root, where a non-integer
or out-of-range value is a `ConfigFileError` naming
the field and refuses startup. The topic cap (120
characters, topics are truncated labels rather than
rejected) stays a constant — it is a formatting rule,
not a capacity limit.
Tests 647 → 658 passed / 5 skipped.
Newest (unmeasured verification on the dashboard,
improvement 45): improvement 41 admitted a job to the
status report's `verifications` map only when at least
one verification run was actually measured, so on the
dashboard a job whose verification ran unmeasured was
indistinguishable from a job that never verifies — a
distinction the `stats` command has drawn since
improvement 34. The map now carries every job whose
verification step ran at least once (`verifiedRuns >
0`), with the same summary shape, and the duration
label appends a distinct segment for the
ran-but-unmeasured case — " · kiểm chứng: N lần (chưa
đo được thời lượng)" — beside the unchanged measured
segment. Jobs that never verify still have no entry
and keep the exact previous label, a dashboard with
no verification anywhere still renders byte-for-byte
as before, and no total is ever fabricated for an
unmeasured step: the absence of a measurement is now
stated, not hidden.
Tests 658 → 660 passed / 5 skipped.
Newest (full cron-expression schedules, improvement 46):
a job can now carry a full standard 5-field cron expression
(`--cron "<expr>"`, also settable from the dashboard's add
form) — minutes, hours, day-of-month, month and day-of-week
with `*`, ranges (`9-17`), lists (`9,17`), steps (`*/15`,
`9-17/2`, and `5/20` meaning 5-to-max by 20) and English
month/weekday abbreviations (`jan`, `mon-fri`); day-of-week
0 and 7 are both Sunday. The expression is parsed and
rejected at enqueue time with an error naming the exact
field and item that is wrong, stored normalized on the job
record, and after each `done` run the job re-schedules to
the expression's next match (the same
`job.rescheduled.wallclock` event as the other wall-clock
schedules) in the process timezone, like every wall-clock
schedule. The classic cron OR rule is implemented and
documented: when BOTH day-of-month and day-of-week are
restricted, a day matches when EITHER matches — `0 0 15 * 1`
runs on the 15th AND on every Monday; a field counts as
restricted unless it is a bare `*` with no step anywhere,
so `*/2` in the day field is restricted (the same reading
as the factory's cron-forge tool). Days that do not exist
(31 February) simply never match, and an expression with
no match inside ten years is rejected with a clear error
instead of hanging. Honest limits: no seconds field
(6-field expressions are refused, naming the reason), no
`@daily`-style macros (the `--daily`/`--weekly`/`--monthly`
shorthands cover those), no Quartz extensions (`L`, `W`,
`#`, `?`), and a local time inside a DST spring-forward gap
resolves through the same wall-clock-to-UTC conversion as
the other schedules.
Tests 660 → 692 passed / 5 skipped.
Newest (multiple queues, improvement 47): jobs can now
belong to a **named queue** (`add --queue <name>`, or the
optional queue field on the dashboard's add form) — written
up in full under "Multiple queues" above. The job record
gains a `queue` field (old queue files load with every job
in the always-present `default` queue, behaviour
byte-for-byte as before), named queues are declared in
`config.json` under a `queues` key with their own per-cycle
job-count and budget caps (strictly validated at startup —
a bad name or cap is a `ConfigFileError` naming the queue
and the field), and enqueueing into an undeclared queue is
refused at the gate with the existing queues listed, so no
job can land in a queue that would never run. Cycle
planning is **round-robin across queues**: the existing
priority order applies inside each queue, each pass gives
every queue with room exactly one job, and the global
per-cycle caps remain the ceiling over the sum of all
queues — a flooded high-priority queue can no longer
starve the others while global room remains. `list` shows
a job's queue (non-`default` only), `status` gains a
per-queue counts section when more than one queue exists,
and the dashboard gains a Queue column in the job table
plus the same section under the same condition. No journal
event types were added or changed (only a note on
`job.enqueued` for non-default queues), so old journals
verify exactly as before. Honest limits: plain round-robin
fairness (no weights or priorities *between* queues),
per-cycle caps rather than true concurrency limits, and a
queue removed from the config leaves its jobs deferred —
never selected, never silently moved — until it is
declared again.
Tests 692 → 737 passed / 5 skipped.
Still on the roadmap:
a remote microVM sandbox backend, and a dedicated restricted
OS user for workers on the namespace backend.

Also on the roadmap: **plugging in a real AI brain later**.
ai-os is deliberately designed so that an external agent/model
can be attached afterwards and the system becomes
self-operating — scanning for work, proposing its own jobs,
running them under verification, and recording lessons into
project memory. The design (in Vietnamese) is written up in
[`BRAIN-DESIGN.md`](BRAIN-DESIGN.md): stage A (this design) is
done; stage B (building the director/senses/learning-loop
frame, runnable with any external agent command, no API key
needed) and stage C (attaching a real brain — the owner's
decision on API key and spend) are **designed, not built**.

Design document (Vietnamese): [`KIEN-TRUC.md`](KIEN-TRUC.md).

## License

MIT © 2026 Nguyen Duy Duc
