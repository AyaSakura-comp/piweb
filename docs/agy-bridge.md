# Proposal: Gemini models via the Antigravity (`agy`) CLI

**Status:** CLI bridge with AGY observability additions under development.
Earlier bridge verification was performed on branch `gemini`; it does not
establish deployment or reliability of the newer command manager and child watcher.
See [current observability status](agy-observability-status.md).

## The proposal

Offer Google's Gemini models in Piweb by bridging to the `agy` CLI rather than
adding a Gemini provider to pi.

`agy` is already a complete agent: it owns its tools (shell, file edit, browser,
web search, subagents), its permission model, and its own conversation store.
Reimplementing any of that inside Piweb would be redundant and would drift.
So the bridge does the minimum that makes agy look like a Piweb model, and
**delegates every action to the agy CLI**:

1. `agy models` is published as synthetic `agy/<id>` catalog entries, so the
   existing model picker, `/model` command, per-session override, badge, and
   thinking picker all work with no UI change.
2. A turn on an `agy/*` model spawns
   `agy --input-format stream-json --output-format stream-json` and submits
   `{ "event": "user", "message": { "content": "…" } }` on stdin. It translates
   output into the pi-shaped events the transports already render, retaining
   the same CLI for bounded status reconciliation of unfinished commands.

PiWeb does not drive the AGY model or choose its tools. AGY owns conversation
history; PiWeb stores observed command events and channel-owned child transcript
snapshots for read-only display.

## Why a CLI bridge instead of a pi provider

|                    | CLI bridge                                            | pi provider                                |
| ------------------ | ----------------------------------------------------- | ------------------------------------------ |
| Tools              | agy's own (browser, subagents, image gen, web search) | pi's, reimplemented against the Gemini API |
| Auth / quota       | agy's existing Google login                           | new credential path                        |
| Conversation state | agy's store, resumed by id                            | pi session files                           |
| Piweb code         | one module + one routing branch                       | provider, auth, tool plumbing              |

The tradeoff is that an agy turn does not share pi's session file, so `/pi
status` token accounting and `--until-done` do not apply to it. That is inherent
to delegating the whole turn, and is the price of getting agy's toolchain for
free. Piweb mirrors only AGY child transcripts explicitly disclosed by a
structured `subagent` event; it does not scan AGY's global conversation store.

## How it works

```
queue.ts ── model ref is agy/* ? ──▶ invokeAgy()  ──spawn──▶ agy --output-format stream-json
                 │                        │
                 │                        └── translate events ──▶ onEvent (same pi shapes)
                 └── otherwise ──▶ RPC session / invokeAgent (pi, unchanged)
```

`src/agent/agy.ts` handles CLI invocation and event translation;
`agy-subagents.ts` projects child transcripts and `agy-commands.ts` tracks
command evidence. The command-manager API, persistence and UI are documented
in [AGY command manager](agy-command-manager.md).

| concern        | how                                                                                                                                                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| catalog        | `listAgyModels()` runs `agy models`, cached 5 min; merged into `listAvailableModels()`                                                                                                                                        |
| routing        | `isAgyModelRef(ref)` — a single branch in `queue.ts`, placed **before** the RPC branch because agy has no RPC/steer mode                                                                                                      |
| conversation   | agy's `conversation_id` from the `init` event, stored per channel in `<session dir>/agy-conversation.json`, replayed as `--conversation <id>`                                                                                 |
| thinking       | Piweb's six levels fold onto agy's `--effort low\|medium\|high`; `supportsXhigh: false` makes `resolveThinkingForModel` downgrade xhigh to high                                                                               |
| tools          | `step_type: "tool"` → `toolcall_end` (ACTIVE) and a `role=tool` `message_end` (DONE), so tool calls and outputs render exactly like pi's                                                                                      |
| subagents      | `step_type: "subagent"` becomes visible tool activity; completed launch metadata and its validated `log_uri` transcript are copied into the channel generation and appear under **⋯ → Subagents** as read-only `AGY` children |
| text           | `agent_response` deltas accumulate; the `result` event's `response` is authoritative                                                                                                                                          |
| attachments    | staged by `downloadAttachments` and handed over by absolute path — agy has its own file tools, so nothing is inlined into the prompt                                                                                          |
| errors         | `formatAgyError()` turns the common 429 into "quota exhausted — resets in 4h5m58s"                                                                                                                                            |
| abort          | the signal SIGTERMs agy and returns `aborted`, matching the pi path                                                                                                                                                           |
| outbound media | agy emits markdown (`![c](/abs/chart.png)`); `convertLocalMediaLinks()` rewrites links that resolve to a real local file into pi's `[[file: …]]` marker so the existing attachment pipeline delivers them                     |
| `/until goal`  | agy has no `--until-done` loop, so `unwrapUntilDoneGoal()` strips the SOH-wrapped sentinel and restates the goal as an autonomous instruction instead of leaking it into the prompt                                           |

### `/agy-usage` quota lookup

agy has no usage subcommand, so `src/agy-usage.ts` makes the same two Code
Assist calls agy makes, with agy's own OAuth token:

1. `v1internal:loadCodeAssist` with `{"metadata":{"ideType":"ANTIGRAVITY"}}`.
   The reply's `cloudaicompanionProject` names the account's project
   (`aicode-consumers` for a personal Google account).
2. `v1internal:retrieveUserQuotaSummary` with `{"project": <that name>}`.

Both calls need the `antigravity/cli/… (aidev_client; …)` User-Agent. Missing
either the header or the project gets the same misleading
`403 SUBSCRIPTION_REQUIRED "You do not have a valid license"`. The project
became required with agy 1.5.3 (2026-11-09); until then `/agy-usage` sent `{}`
and reported 「agy 額度 API 拒絕存取」. If it breaks again, run agy through a
local HTTPS proxy and compare its own request with ours. A 401 on either call
refreshes the token once and retries.

### BTW: agy's own `/btw`

BTW in an AGY session is agy's own `/btw`, which only agy's TUI runs: print
mode refuses it, and `agy acp` / `agy -i "/btw …"` send it to the main
conversation as an ordinary message. `src/agent/agy-btw.ts` pastes it into a
TUI opened on the session's conversation in a private tmux server, and reads
the side conversation agy forks for it through `agy acp` `session/load` before
closing the TUI. See [BTW workspace](btw-workspace.md#agy-sessions-agys-own-btw-2026-11-10).

### Background-task notices are not assistant prose

AGY can emit `<SYSTEM_MESSAGE>[Task Completed] … Stdout: …` as the text of
an `agent_response` step and repeat it in `result.response`. The bridge tracks
step text across deltas, suppresses steps identified by the leading system marker
from narration, and strips the observed notice text from the final response.
Normal prose merely mentioning the marker is not treated as a notice. Background
command evidence continues through the command tracker; the filter does not
execute or reinterpret stdout.

This is a worker-side filter (`src/agent/agy.ts`, commit `d6c21d9`). It applies to
newly processed responses, not old persisted messages. A web-only deployment does
not activate worker changes; restart the worker safely after active work drains.
See `test/agy-bridge.test.ts` for split-notice, final-response and unindexed-notice
regressions.

### Three things that will bite anyone editing this

- **agy model ids already encode the reasoning effort.** `gemini-3.5-flash-low`
  plus `--effort medium` is rejected outright with
  `invalid model selection … conflicts with --effort=medium`, and the turn fails
  before `init`. `modelIdEncodesEffort()` suppresses the flag for any id ending
  in `-minimal`/`-low`/`-medium`/`-high`/`-xhigh`/`-max`, so the id wins; only
  ids without a suffix (`claude-sonnet-4-6`) actually take `--effort`. A suffix
  agy adds later (`-xhigh` arrived with agy 1.5.7's `gemini-4-hydrogen-xhigh`
  and failed every turn on it) is caught at run time: when agy answers
  `conflicts with --effort`, `invokeAgy` runs the message once more without
  the flag. This only reproduces with a
  thinking level set, which is why it survived the first round of testing and
  was caught by the deployed end-to-end run.
- **agy blocks on an open stdin.** `agy models` produces no output at all and
  eventually times out if stdin is a pipe that never closes. `runAgy()` spawns
  with `stdio: ['ignore', …]` for exactly this reason; an `execFile`-style call
  will look like a hung binary. (`agy models` also writes its
  "Fetching available models..." status line to **stderr**, not stdout.)
- **agy blocks on permission prompts.** Piweb has no UI to answer them, so
  `AGY_SKIP_PERMISSIONS` defaults to true. Turning it off makes any tool-using
  turn hang until `--print-timeout`.

### Server errors that pass are retried

Google answers a busy model with `Our servers are experiencing high traffic
right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity
available for model … on the server)`, and agy ends the turn there (2026-11-12,
three times in two days on one session). Pi and Claude Code retry such errors
themselves; agy does not, so `invokeAgy()` does: a turn whose agy error text
(never the model's reply) reads as a passing server failure — `UNAVAILABLE`,
no capacity, high traffic, 500/502/503/504, a stream gone idle — runs again
after each of `AGY_RETRY_DELAYS`. Quota (`RESOURCE_EXHAUSTED`, 429), sign-in
and bad-request errors are not retried. While it waits, a thinking row says
why and when (`⏳ Google 的模型伺服器目前滿載，15 秒後自動重試（第 1/4 次）`);
a newer message or `/pi stop` ends the wait. After the last one the error
says how many times it tried.

agy writes the user's message into its conversation (`USER_INPUT`) before it
calls the model, so a failed attempt already holds it. The retry checks the
brain transcript: if this attempt's message is there, it sends a short
"carry on with the message above" (`AGY_RETRY_CONTINUE`) instead of the message
again; otherwise (it failed before recording, or no transcript, as on macOS)
it resends the message. The conversation id is read per attempt, so a first
turn that failed resumes the conversation it started.

### A model refused as unknown right after a boot

agy checks `--model` against the model list it fetches as it starts. On
2026-11-22, in the first minute after each reboot, that fetch timed out
(`agy models`: `timed out waiting for available models`), and the AGY session
failed with `invalid model selection (--model "gemini-4-neon-high" --effort
""): model gemini-4-neon-high is not recognized as a known model or custom
model in settings`, a model `agy models` listed a minute later. So on that
error `invokeAgy()` runs `agy models` itself: when the list has the model, or
cannot be fetched, the turn is retried on the same `AGY_RETRY_DELAYS` waits
(`⏳ agy 還沒拿到模型清單（多半是剛開機、網路還沒好）…`); agy refused before
recording anything, so the message itself is sent again. Only when the list
loads without the model does the turn end, with `agy 已經沒有 <id> 這個模型了，
用 /model 換一個。`

`test/agy-retry.test.ts` plays Google's side with a fake agy.

### agy models missing from the picker right after a boot

2026-12-14: after a reboot the model picker had no agy model for ten minutes.
The worker starts before the network is up. Two things then went wrong:

- `listAvailableModels()` keeps its list for 30 s. A turn recovered at startup
  built that list before `agy models` had answered, and the first catalog
  publish served it again, without agy, although agy had answered by then. The
  list now remembers which agy list it was built from and is rebuilt as soon as
  that one changes (`cachedAgyModels()` returns the same array until it does).
- A failed `agy models` (`Please sign in to view available models`, because
  the token refresh could not reach Google) was kept for the full 5 minutes,
  and the next publish was 10 minutes away. A failed or empty listing now keeps
  the models already listed and is asked again after 15 s, doubling for each
  failure in a row up to the normal 5 minutes. While agy has listed nothing the
  worker publishes the catalog again after 15, 30, 60, 120 and 240 s
  (`AGY_CATALOG_RETRY_MS`); after that the ten-minute refresh carries on.

Tests: `test/model-catalog-agy-late.test.ts`, `test/agy-models-retry.test.ts`
(fake agy), `test/worker-agy-catalog-retry.test.ts`.

### A print window that runs out is not the end of the turn

On 2026-12-04 (「agy 會在這種等待的時候突然完全沒有回應」) a two-hour agy turn
ended on 「現在重新編譯 V2 並檢查所有 kernel…」 and nothing more. agy 1.5.24's
`--print-timeout` does not stop a turn. When the window (measured from the last
message PiWeb wrote to agy's stdin) runs out, agy prints a result with the text
so far, stops printing, and exits once stdin closes:

```json
{"status": "SUCCESS", "response": "Waiting for the first command to finish.\n", "finished_reason": "print_timeout"}
```

PiWeb took that as the reply. That turn ran one 60m window, was kept going by
chance (a background task was pending, so PiWeb sent its reconciliation
message), and the next window closed it while agy was retrying a 503.

Now `runAgyAttempt()` answers a window that ran out with `AGY_KEEP_GOING`
("not a new request … keep working on that request") on the still-open stdin.
agy forwards it into the running turn (`Forwarding mid-turn user message`) and
prints on, through to the real result, which has no `finished_reason`. A window
counts as run out when:

- the result says `finished_reason: print_timeout`, or
- the result says `finished_reason: error` and arrived one window after
  PiWeb's last message. A window that saw a model error (503, agy retrying it
  itself) is labelled `error` with that error's text (seen live twice on one
  turn). agy's stderr note (`print timeout after …`) is not always written and
  can trail the result on its own pipe, so it is not read.

A window is not kept going when a tool call has run through all of it (a
foreground daemon, what the print timeout is for). That turn ends with an
error naming the call. A result that ran out a window, or one agy ended early
(`error`, `interrupted`), is never delivered as the reply, though agy exits 0
with text. `AGY_TURN_LIMIT` (6h) bounds a turn however many windows it is kept
going through; reaching it ends the turn with a reply saying so ("continue"
picks it up), not the silent abort the old 3 × print-timeout cap gave.

Measured on the real agy with `AGY_PRINT_TIMEOUT=30s` and three 20 s commands:
three windows ran out, each was kept going, and the turn ended with
`ALL DONE one two three`; in one run a window that saw a 503 was kept going
by its timing. `test/agy-print-timeout.test.ts` plays agy with a fake.

## Configuration

| variable                | default | meaning                                               |
| ----------------------- | ------- | ----------------------------------------------------- |
| `AGY_ENABLED`           | `true`  | offer agy models at all                               |
| `AGY_BIN`               | `agy`   | binary path                                           |
| `AGY_MODELS_TIMEOUT_MS` | `20000` | catalog probe timeout                                 |
| `AGY_PRINT_TIMEOUT`     | `60m`   | passed as `--print-timeout` (agy's own default is 5m); a window that runs out is kept going (see above) |
| `AGY_TURN_LIMIT`        | `6h`    | longest one turn may run, across print windows; then it stops with a reply saying so |
| `AGY_SKIP_PERMISSIONS`  | `true`  | `--dangerously-skip-permissions`; see above           |
| `AGY_RETRY_DELAYS`      | `15s,30s,60s,120s` | waits before re-running a turn Google's servers failed in passing; `off` = none |

With `AGY_ENABLED=false` (or no `agy` binary) the catalog probe fails soft, no
`agy/*` refs are offered, and nothing else changes.

## Verification

Unit (`npm test`):

- `test/agy-bridge.test.ts` — ref detection, catalog parsing, event translation, quota/error formatting (including SIGTERM/code 143 and elapsed time checking), conversation-id round trip and corrupt-store handling.
- `test/agy-subagents.test.ts` — transcript projection and delayed refresh, with passing acknowledgement/abort/ownership/deletion/replacement regressions.
- `test/agy-retry.test.ts` — a fake agy failing with 503 no capacity: the turn runs again and continues the recorded message, resends one agy never recorded, gives up after the last wait, leaves quota alone, stops waiting on a newer message; a run settles as soon as agy exits.
- `test/agy-commands.test.ts` — command state, task-ID correlation, output receipt, continuation and unknown-on-exit behavior.
- `test/queue-agy-routing.test.ts` — an `agy/*` model reaches `invokeAgy` and
  **not** `invokeAgent`; every other model stays on the pi path; `RPC_STEER=true`
  does not divert an agy turn.

End to end Playwright:

- `test/e2e/agy-interaction.spec.ts` — mobile E2E test verifying model picker selection, `/agy-usage` command synchronization, SSE streaming (thinking block, tool call, tool result, assistant message), interactive details expansion, and clean SIGTERM/cancellation error rendering.
- `test/e2e/agy-subagents-live.spec.ts` — opt-in deployed walkthrough using a real AGY model and `invoke_subagent`; requires `PIWEB_AGY_LIVE_URL` and `PIWEB_AGY_LIVE_TOKEN`. It records visible launch activity, the AGY-labelled child list, assistant-only witness output, persisted API projection, geometry, and browser errors without recording authentication traces.
- `test/e2e/agy-parent-continuation-live.spec.ts` — real sequential proof that a child returns through `send_message`, the parent subsequently performs its own `view_file` work, and PiWeb receives the final main-agent update. It asserts persisted event ordering as well as the recorded mobile UI.

AGY marks `invoke_subagent` DONE when launch finishes, before the child itself
necessarily answers. The watcher refreshes the channel-owned copy within the
invoking turn, checking cancellation, queue ownership and directory identity.
It no longer treats text-only acknowledgements as completion, and is stopped
before that turn releases its lease. Docker reads only the copy.

The command manager is a separate event-stream projection and does not use that
watcher. Its real isolated E2E test covers command execution, output, subsequent
parent tooling and a final main-chat reply. It does **not** verify detached
completion after the CLI exits. See [verification scope](agy-observability-status.md).

End to end against the real `agy` binary and real Gemini:

| check                    | result                                                                             |
| ------------------------ | ---------------------------------------------------------------------------------- |
| catalog merge            | 14 agy entries (11 Gemini) inside an 87-model catalog                              |
| resolution               | bare `gemini-3.1-pro-high` and full `agy/gemini-3.7-flash-low` both resolve        |
| thinking fold            | `xhigh` → `high`, `adjusted: true`, reason `xhigh_to_high`                         |
| tool use                 | `echo AGY_BRIDGE_E2E` ran; `toolcall_end` + `tool` events emitted; output reported |
| conversation persistence | id written to the channel's session dir                                            |
| **memory across turns**  | codeword seeded in turn 1, returned verbatim in turn 2, same conversation id       |

Deployed, through the real HTTPS UI at a 390x844 phone viewport:

| check           | result                                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------- |
| picker          | `agy/gemini-3.5-flash-low` listed, `AGY` badge, `reasoning` tag                                                     |
| badge adjacency | AGY (grey) sits directly above LOCAL (green) and GEM (blue) and stays tellable apart                                |
| selection       | `/pi model` round-trips; topbar badge switches to AGY                                                               |
| tool streaming  | `run_command` call and its `PIWEB_E2E_OK` result render as tool / tool_result rows                                  |
| reply           | markdown code block renders; no horizontal page scroll (390 == 390)                                                 |
| **continuity**  | second turn in the same session returned `SILVER_HERON`                                                             |
| `/until goal`   | goal ran autonomously, wrote the probe file, re-read it to verify, and summarised — no sentinel in the prompt       |
| media           | asked agy for a matplotlib chart; the PNG arrived as a real 900x600 attachment rendered inline, not a broken `![…]` |

## Follow-ups not done here

- **Provider badge colour.** `agy` falls through `providerBadge()`'s default and
  renders a neutral `AGY`. A dedicated colour needs a client-side mirror in
  `providerBadgeFor()` plus a visual check against its neighbours in the real
  list (see CLAUDE.md §5) — not something to pick blind.
- **`/pi status`** reports pi's context and does not describe an agy session.
- **Steering** (`RPC_STEER`) does not apply — a running agy turn can be aborted
  but not steered.
- **Detached `schedule` callbacks cannot open a new Piweb reply after the
  one-shot AGY CLI exits.** The bridge tells AGY to prefer `invoke_subagent`,
  collect child results before ending, and never promise a later update it
  cannot deliver. The Subagents view is persisted read-only visibility, not a
  live control channel.
