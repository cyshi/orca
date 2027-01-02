# Orca sessions through Herdr Core

Local Orca Agent chats, Bots, workers, automations and auxiliary generation share the in-process Herdr gateway. The only registered execution adapters are for Codex, Antigravity (agy) and Claude Code. Missing Herdr, unsupported providers, unverified handles, old provider relays and terminal-only, remote or WSL launches fail closed. The regular automation dispatcher uses managed chats even for a terminal preference. A caller requiring a raw terminal cannot use it as a fallback.

## Running the branch

Put `hc`, `codex`, `claude` and `agy` on the host and Herdr login PATH. Authenticate and complete each native client's first-run setup in the intended workspace first. Use a separate Orca development profile. Launch Orca as usual. The adapter defaults to the Herdr session `orca-native`. Inspect its terminals with `hc ls --session orca-native --table`.

- Set `ORCA_HERDR_SESSION` to isolate profiles. The optional executable overrides are `ORCA_HERDR_HC`, `ORCA_HERDR_CODEX`, `ORCA_HERDR_CLAUDE` and `ORCA_HERDR_AGY`. Orca's installation checks still need to discover the programs.
- The old `ORCA_HERDR_CORE=0` switch is ignored. An existing chat needs its local `herdr-executions` binding for cold resume. Earlier agy aliases additionally have a workspace-scoped proof in `herdr-resume`. Preserve both with the profile. Start a new chat if identity cannot be verified.
- The gateway journals operation digests, terminal identities and transitions in `herdr-executions/events.jsonl`. It claims each Orca session and message pair before sending. A duplicate is refused even after a restart. An ambiguous delivery needs review. The journal does not contain prompts or answers.
- The bridge sends text to interactive programs via `hc connect`. It waits for confirmation before reporting delivery and never falls back to another model transport on error. Standard CLI histories and provider retention apply. Orca's session environment and instructions go to that native process.
- A live terminal must match the session, workspace and process identity. Cold starts use Codex's status UUID, Claude's assigned session ID or agy's conversation UUID. agy reports its ID after the first send. A private temporary log under `herdr-resume` is removed once the ID is captured or the terminal is closed. A crash can leave this log behind.
- Stop interrupts the current turn. An unconfirmed interrupt closes the owned terminal. A recognized permission dialog offers a person a single approval or Stop. An unrecognized dialog only offers Stop. A changed prompt invalidates the decision. Login, workspace trust and first-run questions stay with the native client.
- Codex receives Orca instructions, the shell command environment and compatible MCP servers in a private launch profile. Claude Code receives compatible MCP servers through a private config file. The files are created with mode 0600 and removed on normal terminal close. A host crash may leave sensitive configuration behind in the Codex home or the Orca profile's `herdr-config` directory. agy uses its native tools and the Orca CLI environment.

## Verification and limits

On macOS, start the built orcad server with an isolated profile and open the Orca web client. Link a local test project to a new Codex Bot with approval prompts enabled. In Home Chat, send one request to create an item, dispatch one Antigravity worker to fix the ANSI-colored reply parser, independently run `node --test reply.test.mjs` and close the item only on success. Answer individual permission requests as a person. Do not create the item or dispatch from a separate driver.

The test project used a copy of `src/main/herdr/screen.ts` named `reply.ts` from before the fix. The five checks covered plain replies, colored delimiters, multiline text with a literal END_ORCA, invalid frames and non-SGR escapes. Two failed before the edit. The native agy worker edited only the parser, ran the checks and sent a worker_done report. Codex independently ran all five checks successfully. The item history recorded the Bot as the actor for creation, linking, progress, acceptance comment and closure. The first run also exposed a stale permission card after approval in the native terminal. The Bot stopped a duplicate follow-up before closing.

A second run caught a false prompt mismatch when agy added a pending-count badge to its footer. With that fixed, a fresh profile completed the same one-message task with a single dispatch. Five individual approvals in Orca Home Chat covered inspecting the workspace, reproducing the failure, editing the parser, retesting with a Git status and diff, and sending the report. The Bot independently verified the fix and closed the item. The worker used the registered agent ID `antigravity`. The Orca CLI does not accept `agy` as an agent ID.

In the strict build, the Bot used a single dispatch, rejected an optional extra command, ran the requested tests itself and followed up with the original worker. Both native clients were checked for cold resume, stop and subsequent input. No Claude login or runtime validation was attempted for this change.

Look around uses facts supplied by Orca and validates suggestions before calling the existing handler. It does not browse projects or services independently. Memory upkeep uses reply-only mode. Both request restricted native configurations and refuse interactive escalation. One-shot text generation uses this policy too. The avatar path requires native image support and a session-owned file. Restricted Claude jobs are unavailable.

The adapter reads a final text frame from a TUI and requests replies under 3,500 characters. Wrapping may alter structured responses. Missing or ambiguous frames fail the turn. Streaming, image input, mid-turn model switching, live account changes and recovery of interrupted tools remain unsupported. Agents must already be signed in and ready in their launch directories.

The CI import check protects known entry points. Upstream provider source remains in the fork for compatibility and transcript handling. The gateway is part of the host process. Ordinary shells, setup scripts, plugins, provider-native subprocesses and arbitrary trusted host code are outside its isolation boundary. Do not treat the import check, local audit files or CLI settings as OS enforcement.

## Standalone command from the original proof

This opt-in Bun command exercises Orca's BotItemsStore, Run, Task, Dispatch, inbox and worker report reconciliation in a fresh local profile. It leaves Electron, the desktop chat routes, and your usual databases alone.

Use a prepared Orca checkout with the workspace packages built. The example assumes macOS, `hc` 0.1.23, `codex` 0.180.0 and `agy` 1.6.7 on the Herdr login PATH. Sign into the two native CLIs and resolve any initial trust prompts yourself in a dedicated empty directory. Use only disposable data. Prompts pass through local process arguments, native agent histories and your configured model providers. The prompts request no tool use. They do not sandbox agy.

Run from the repository root, outside any existing Herdr terminal. Use a dedicated session without overriding HC_SOCKET.

```sh
export ORCA_BACKGROUND_LAUNCH=1
export HC_SESSION=orca-cli-demo
work="$HOME/.cache/orca-hc-poc/probe"
mkdir -p "$work"
pnpm exec bun config/scripts/herdr-cli/run.ts --cwd "$work" \
  --chat 'Remember batch HERON for this session. Reply with the name only.' \
  --task 'Ask agy to sum 37, 19 and 26. Output the remembered batch name, a hyphen, and the sum, no spaces.' \
  --expect HERON-82
```

- Supply only repeatable `--chat` arguments for plain conversation. All turns in one invocation share a live interactive Codex terminal. There is no SDK fallback.
- With `--task`, Codex returns a constrained plan. The host validates the agy assignment, creates the item, starts the native agy child under Codex, links the Dispatch and sends the brief. The bridge alone writes the worker's response as `worker_done`. It delivers the stored report to the original Codex terminal for review.
- Only a positive Codex verdict **and** an exact result match close the item. The expected value stays out of the prompts. Run again with `--expect HERON-83` to exercise the mismatch path. A completed Task can have a parent item in `needs_you`.
- Exit 0 means accepted or chat complete, 2 means review needed, 1 means a runtime failure. A failed handoff after item creation leaves the item for manual review. No permission dialog is answered automatically.

The first JSON line names the private run directory under `~/.cache/orca-hc-poc`. It contains `trace.jsonl` with plaintext requests and replies, plus `bot-items.sqlite` and `orchestration.sqlite` for task runs. Delete the run directory when finished. The bridge relies on the native clients for authentication. Each invocation cleans up its own terminals on normal return or a caught error. After a forced exit, check `hc ls --table` in the same session for the names recorded in the trace.

This proof is limited to one coordinator, one worker and short text replies. The parser reads at most three screen lines for Codex and one for agy. A random per-turn marker, end token, terminal identity and Herdr turn counters guard against stale or partial replies. TUI changes can break the parser. Long transcripts, retries across restarts, automatic background monitoring and integration with existing desktop Bot chats are outside this proof.

## Standalone command results

| Chat context                                 | Assignment                           | Worker report | Codex review | Exact check | Stored item |
| -------------------------------------------- | ------------------------------------ | ------------- | ------------ | ----------- | ----------- |
| HERON                                        | Sum 37, 19, 26                       | HERON-82      | accepted     | HERON-82    | done        |
| HERON                                        | Sum 37, 19, 26                       | HERON-82      | accepted     | HERON-83    | needs_you   |
| LYNX, recalled on a second Chinese chat turn | Sum distinct values in 9, 4, 9, 6, 4 | LYNX-19       | accepted     | LYNX-19     | done        |

After each run, reopening both stores confirmed the item link to the Dispatch, the completed Task and Dispatch, and a read and delivered report addressed to the Run. Only accepted items had a close note.
