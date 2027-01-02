# Orca bot workflow through Herdr Core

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

## Live verification

| Chat context                                 | Assignment                           | Worker report | Codex review | Exact check | Stored item |
| -------------------------------------------- | ------------------------------------ | ------------- | ------------ | ----------- | ----------- |
| HERON                                        | Sum 37, 19, 26                       | HERON-82      | accepted     | HERON-82    | done        |
| HERON                                        | Sum 37, 19, 26                       | HERON-82      | accepted     | HERON-83    | needs_you   |
| LYNX, recalled on a second Chinese chat turn | Sum distinct values in 9, 4, 9, 6, 4 | LYNX-19       | accepted     | LYNX-19     | done        |

After each run, reopening both stores confirmed the item link to the Dispatch, the completed Task and Dispatch, and a read and delivered report addressed to the Run. Only accepted items had a close note.
