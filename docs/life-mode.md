# Life Mode: workflow and software architecture

Life is a deliberately small, persistent chat surface for the current Pi default.
Piweb stores one protected `channels.kind='life'` channel, reuses its channel and
transcript across entries, and removes channel/model management from its UI.
Choosing **New Life session** promotes the current conversation into the ordinary
Sessions list, then replaces Life with a brand-new empty channel and Pi folder.

## Product contract

- On a phone, start within 56 px of the **right edge** and swipe left. A drag
  commits after 22% of the visual viewport, while a shorter fast flick commits
  when its projected velocity crosses the same boundary. The 48×64 px water-drop
  leaf is also a button: its rounded body is nested inside the current page, its
  pointed tip meets the right edge, and it inherits that page's transform. Tap
  it to auto-settle the current page and reveal Life. Automatic settlement uses
  a balanced 150–320 ms page ease rather than a front-loaded snap. Life API and
  history navigation starts only after the source page is fully covered, so a
  fast response cannot replace visible source content mid-travel; once Life is
  ready, the stationary underlay crossfades into the real transcript for 180 ms.
- Vertical motion wins after the 8 px axis lock, so the gesture does not steal
  transcript scrolling. Because the fixed button is outside the transcript's
  scroll ancestry, a vertical drag beginning on it forwards that locked motion
  to the transcript explicitly. After release, the settling preview owns pointer and
  keyboard input, blocks the underlying drawer/composer and edge button, and
  moves focus to **Cancel** until Life entry succeeds or fails. Cancellation
  returns focus to the edge button.
- Life has the stable JID `web:life` and one randomly named, persistent Pi
  session folder. The partial unique database index permits only one Life row.
- Re-entry restores the same row and transcript while clearing model and cwd
  overrides (persisting an explicit thinking level override when chosen). **New Life session**
  is the deliberate boundary: under an immediate database lock, the old row, transcript,
  Pi folder, logs, scheduled tasks, and media ownership are re-keyed to a new standard
  `web:*` JID, while a new empty `web:life` row receives a freshly reserved folder.
- Life runs on the model chosen in Settings → 預設模型 → Life 模式
  (`meta` `model.default.life`, Pi models only: agy and Claude Code hand the
  turn to another CLI). With none chosen (「Pi 預設」), or when the worker's
  catalog no longer offers the chosen one, every Life turn asks the configured
  `PI_BIN` for its exact current runtime model. It never trusts stale values
  from `pi --continue`.
- **New Life session** gives the conversation it promotes the model it ran on
  as its own (`lifeArchiveModel` in `src/db.ts`): the one its Pi session file
  last recorded while the catalog offers it, else Life's default, else Pi's.
  Left without one, an ordinary session follows the 開發模式 default, so a
  Life chat moved onto, say, Claude Code the moment it was promoted.
- Life thinking defaults to **`low`** (`LIFE_DEFAULT_THINKING` in
  `src/agent/channel-settings.ts`), not Pi's runtime default, so everyday chat
  stays fast. Settings → 預設 thinking sets a different default for Life and
  for ordinary sessions (開發模式, else `PI_THINKING`) separately, stored in
  `meta` (`thinking.default.life` / `thinking.default.standard`) and read by
  the worker on every turn. An explicit thinking override chosen in the picker
  wins. Both are clamped to what the resolved model supports (e.g. `off` for a
  non-reasoning model), and the picker shows the mode's default when no
  override is set.
- **Quick tags** (`LIFE_TAGS` in `public/app.js`: 記帳, 生圖, 修圖) sit above the
  Life composer. Tapping one arms it for the next message only: the draft is sent
  as plain text with a `【label】` card in front (e.g. `【記帳】晚餐 120 元`). No
  skill routing is involved; the model reads the card like any other text. Add a
  tag by appending to `LIFE_TAGS`.
- Life always runs at `PI_CWD`; it cannot set a per-session cwd.
- Rename, delete, clear, restore, model, cwd, and reset-cwd operations
  are rejected server-side. The header exposes **pi status** and the **thinking level**
  picker only after the exact Life generation is confirmed; the status shortcut
  enqueues `pi status` with that generation. Emergency `pi stop` remains available. The dedicated **New Life session**
  pencil immediately before ⋯ calls
  `POST /api/life-session/new`: it saves the current conversation into the
  standard list under an extractive first-prompt title and opens a fresh, empty
  Life session. The server still refuses rotation while Life has active or
  queued work, but the pencil does not stop there: on that 409 it enqueues a
  generation-bound `pi stop` and retries for up to 20 s. A stopped Life parent
  retires as soon as Pi settles, even with live async children
  (`retireRpcSessionWhenSettled`), so its lease no longer holds New Life until
  the children or idle timeout finish. The stopped conversation is archived like
  any other. The
  lower-level typed `/pi new` command remains available for rotating only Pi's
  internal context without promoting the transcript. Life's overflow contains
  **Search**, **Subagents**, **Media** and, below the separator, **Delete
  session** (2026-10-29); Sessions and New pi session stay hidden there.
  Delete session confirms, then runs the pencil's rotation (stopping a running
  turn the same way) and soft-deletes the conversation it promoted, so it lands
  in **Recently deleted** (restorable, purged after the retention period)
  instead of Sessions, and Life opens empty. It is the client composing two
  existing fenced calls (`POST /api/life-session/new`, then `DELETE
  /api/sessions/<archived jid>`); the web tier still refuses DELETE on
  `web:life` itself. If the second call fails, Life has still started over and
  the old conversation stays in Sessions, which an alert says.
- The ordinary composer, attachments, transcript history, streaming events, and
  existing integrations remain available; Life adds no separate voice/ASR stack.
- Tapping **Sessions** or swiping right from within 36 px of the phone's left
  edge returns from Life. The back swipe follows the finger, commits after 22%
  of the viewport, yields to vertical transcript scrolling and foreground
  overlays, and cancels on a shallow drag, leftward reversal, touch cancellation,
  newer navigation, or the desktop breakpoint. A committed swipe and the
  **Sessions** button both settle the Life page right over a Sessions underlay,
  wait for the standard destination, then crossfade; a shallow swipe eases home.
  Cancel before standard navigation begins restores the existing Life page.
  Cancel—or the desktop breakpoint—after selection begins issues a newer Life
  navigation, invalidating the pending standard result before fading back.
- Returning from Life, or rolling back a failed Life history load, restores the
  last selected standard session when available, otherwise the newest standard
  session. If none exists, Piweb closes the Life stream, clears
  Life history/partial/busy/search ownership, and renders `no session`; a later
  composer submit cannot target `web:life`.
- `localStorage.piweb.mode` stores only the device's presentation mode. It is
  not the source of truth for the Life channel or Pi settings. The Life endpoint
  returns an in-memory generation token for the current folder; New, messages,
  commands, events paging/jump, search, media, and stream requests must echo it.
  A stale or malformed generation is rejected before replacement-Life data can
  be read or mutated.

## User workflow

```mermaid
flowchart TD
    A[Standard Sessions mode] --> B{Touch starts within<br/>56 px of right edge?}
    A -- Tap edge leaf --> H
    B -- No --> A
    B -- Yes --> C[Current page tracks the drag;<br/>reveal Life underneath]
    C --> D{8 px axis lock}
    D -- Vertical --> E[Release gesture;<br/>allow normal page scrolling]
    D -- Horizontal left --> F{Crossed 22% or will<br/>flick inertia project across it?}
    F -- No --> G[Ease current page back<br/>and stay in Sessions]
    F -- Yes --> H[Settle current page left with balanced easing]
    H --> H2[Page fully covered;<br/>POST /api/life-session]
    H2 --> I{Singleton exists?}
    I -- No --> J[Create web:life with a<br/>new empty session folder]
    I -- Yes --> K[Restore web:life and clear<br/>model/cwd overrides]
    J --> L[Load newest Life history]
    K --> L
    L --> M[Open Life SSE stream]
    M --> N[Crossfade underlay into<br/>Sessions / Life<br/>and save piweb.mode=life]
    N --> O{Next action}
    O -- Send message --> P[Run one Life turn using<br/>fresh Pi runtime defaults]
    P --> N
    O -- New Life session --> S[Re-key current Life as a standard session<br/>with its transcript, media, and Pi folder]
    S --> T[Create a new empty web:life<br/>with a fresh folder]
    T --> N
    O -- Reload or notification --> H
    O -- Tap Sessions or swipe back --> Q[Settle right over Sessions underlay,<br/>restore destination, then crossfade]
    Q --> A
    H -. API/history failure .-> R[Restore last standard or newest fallback,<br/>or truthful empty state]
    R --> A
```

The right-edge water-drop leaf is both a swipe affordance and an accessible
**Open Life** button; tapping it uses the same inert, cancellable page-settlement
Swipe gestures are disabled above 768 px (where the water-drop button remains
available to open Life directly on click), while Life is already active or settling, and while a menu, sheet, or
lightbox owns the foreground. Cancelling settlement—or crossing the desktop
breakpoint while it is pending—invalidates navigation and preview ownership,
restores standard mode, and ignores any delayed Life response.

## Software architecture

```mermaid
flowchart LR
    subgraph Phone[Phone browser]
        Gesture[Right-edge gesture]
        LifeUI[Life presentation state]
        Composer[Composer and attachments]
        Transcript[History and live transcript]
    end

    subgraph Web[Piweb web tier in Docker]
        LifeAPI[POST /api/life-session]
        NewLifeAPI[POST /api/life-session/new]
        MsgAPI[POST /api/sessions/:jid/messages]
        HistoryAPI[events / search / stream APIs]
        Guards[Life management guards]
    end

    subgraph SQLite[Shared SQLite in WAL mode]
        Channels[(channels<br/>kind + unique Life index)]
        MessageQueue[(message_queue)]
        WebEvents[(web_events)]
    end

    subgraph Worker[Piweb worker on host]
        Queue[Per-channel queue loop]
        Resolver[Life runtime-default resolver]
        SessionRunner[Persistent RPC or<br/>one-shot fallback]
        Transport[Web event transport]
    end

    subgraph PiRuntime[Configured Pi runtime]
        Probe[Ephemeral PI_BIN<br/>--mode rpc --no-session<br/>get_state]
        LifeSession[Persistent Life<br/>session folder]
    end

    Gesture --> LifeAPI
    LifeAPI --> Channels
    NewLifeAPI --> Channels
    Channels --> LifeUI
    Composer --> MsgAPI
    MsgAPI --> WebEvents
    MsgAPI --> MessageQueue
    MessageQueue --> Queue
    Queue --> Resolver
    Resolver --> Probe
    Probe -->|provider/model| Resolver
    Resolver --> SessionRunner
    SessionRunner --> LifeSession
    LifeSession --> SessionRunner
    SessionRunner --> Transport
    Transport --> WebEvents
    HistoryAPI --> WebEvents
    WebEvents -->|SSE resumed by rowid| Transcript
    Guards --> Channels
```

The web container never starts Pi. It authenticates the Life endpoint, persists
browser-visible state, and writes queue rows. The host worker owns Pi process
execution and runtime-default probing. SQLite is the only coordination channel
between the two processes.

## One Life turn

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant UI as Browser UI
    participant Web as Piweb web tier
    participant DB as SQLite
    participant Worker as Host worker
    participant Probe as Ephemeral PI_BIN probe
    participant Pi as Persistent Life session

    User->>UI: Send text or an attachment
    UI->>Web: POST /api/sessions/web:life/messages
    Web->>DB: Append user web_event
    Web->>DB: Insert pending message_queue row
    Web-->>UI: 200 OK
    Worker->>DB: Claim next web:life message
    opt No cached answer for Pi's current settings files
        Worker->>Probe: --mode rpc --no-session + get_state
        Note over Worker,Probe: Same PI_BIN, PI_CWD, PI_MODEL, PI_THINKING,<br/>extra flags, environment, trust hooks, providers, and auth
        Probe-->>Worker: Exact provider/model
    end
    Note over Worker: Thinking = override or low,<br/>clamped to the model
    Worker->>Pi: Prompt the parked warm process (lease it again),<br/>or start one with explicit model, thinking, and PI_CWD
    loop Thinking, tool, result, and final events
        Pi-->>Worker: Structured event
        Worker->>DB: Append web_event
        DB-->>UI: SSE event after current rowid
    end
    Worker->>DB: Mark queue row done
```

The worker keeps the probe's answer (`resolveLifeRuntimeDefaults`) while the
Pi invocation (`PI_BIN`, `PI_MODEL`, `PI_THINKING`, extra flags, `PI_CWD`) and
Pi's `settings.json`, `models.json` and `auth.json` (mtime + size) are
unchanged, so a Life turn normally starts no probe; a probe starts a whole Pi
(~0.7 s). Any change to those makes the next turn probe again before it starts
(switch-qwen-model is picked up at once). An answer older than ten minutes is
used once more while a background probe refreshes it; a failed refresh drops it,
so the next turn probes and fails closed itself.

The probe sends no prompt and creates no conversation history. It has a
15-second timeout and follows the turn's abort signal. Success, timeout, abort,
and parse/error completion first send SIGTERM, wait up to one second, then send
SIGKILL if necessary; the caller resolves or rejects only after the child exits.
Missing or unauthenticated runtime defaults fail closed instead of silently
resuming the Life session with stale settings.

Text-only turns normally use a warm, steerable RPC session. Attachments and the
until-done path use a one-shot Pi process that writes the same session files;
Piweb closes any idle RPC instance first, so the next RPC turn reloads those
one-shot additions instead of continuing from a stale branch.

### Idle RPC ownership and New Life session

A finished queue row or a cleared UI busy indicator alone does not prove that
Life is safe to rotate: the RPC process can still own a durable lease while an
autonomous follow-up or asynchronous child is active. After work settles, Life
uses a roughly one-second grace instead of the standard warm-session idle
timeout. The grace waits for the queue's response/typing cleanup and rechecks
streaming, compaction and child ownership; the last child-widget clear re-arms
the check even when no further `agent_settled` event arrives. Manual compaction
success or failure also re-arms it, since a long compaction can consume the
earlier check. Standard sessions retain their configured warm-session policy.

### Resident Life process (`LIFE_RPC_RESIDENT`, default on)

Starting Pi costs about 1.2 s (module load, extensions, the extension
fingerprint), and the default probe another 0.7 s, so Life keeps one warm Pi
RPC process for its current folder instead of starting one per turn:

- **Parked between turns.** Where Life used to retire its process (right after
  a turn settles, and after the grace above), it now *parks* it
  (`RpcSession.park()`): the process stays, its durable channel lease is
  released, so New Life is never blocked by an idle Life. A parked process
  only watches, once a second, that its channel generation is still current
  (`isChannelGenerationCurrent`).
- **Leased again before any work.** A prompt, a compaction, or a turn an
  extension starts on its own first takes a new lease
  (`beginChannelOperation`); if that fails the process is retired instead of
  working. The idle grace parks it again afterwards.
- **Retired when its folder is replaced.** After New Life commits, the watch
  sees `web:life` pointing at another folder (or the archive quarantine) and
  retires the parked process within about a second. The archived conversation
  keeps its folder; its next message starts its own process.
- **Started ahead of time.** While Life has no queued or running work, the
  queue loop (`keepRpcWarm`, every 2 s) makes sure a parked process exists
  for the current Life folder with the current model/thinking
  (`warmRpcSession`): after worker start, after New Life, after a settings
  change (the old process is retired, a new one started on the next check), and
  after the parked process is recycled. Starting holds the lease for the ~1.2 s
  Pi needs to answer `get_state`; a start that fails waits a minute before the
  next try. The loop stands back while anything else owns the channel
  (`channelHasOtherOwners`: a request or upload lease, a pending or running
  control), so a `pi new` or New Life in progress never finds a lease it did
  not expect.
- **Recycled.** A process parked for `RPC_IDLE_TIMEOUT_MS` (10 min) is retired
  and a fresh one started, so a rebuilt Pi or a changed extension is picked up
  as for standard sessions.
- Stop still retires the Life parent once Pi settles (`retireWhenSettled`); the
  queue loop starts a new one afterwards.

Measured end to end on an isolated worker with a fake model (8 messages each,
2026-12-12): enqueue → model request median 2.14 s before, 0.054 s resident.
`LIFE_RPC_RESIDENT=false` restores a fresh process for every Life turn.

#### More than one session (`RPC_WARM_SESSIONS`, default 3)

The same loop keeps a Pi process ready for the standard sessions most likely
to get the next message: the most recently messaged ones in the last day
(`recentlyMessagedStandardChannels`), on a Pi model, up to
`RPC_WARM_SESSIONS`. Sessions on agy or Claude Code are skipped (they have
their own processes) and do not use up a slot; a session whose Pi is working
counts toward the cap.

- A standard warm process is **not parked**: it keeps its lease and the
  ordinary idle timeout, exactly as it does for 10 minutes after any turn.
  Nothing new can be blocked by it: `pi new` closes it first, delete/purge
  revoke its lease, and the loop does not start one while a control or a
  request owns the session.
- At most one process is started per check (2 s), Life first, so starts never
  pile up on the CPU. After the idle timeout a process is retired and, while
  the session is still among the most recent, started again.
- An idle Pi is about 190 MB and makes no model request (no slot, no KV
  change); with the default that is Life + 3 ≈ 0.75 GB.
- Messages with attachments and until-done still use the one-shot process
  (the warm one is closed first), as before.
- `RPC_WARM_SESSIONS=0` keeps only what a turn leaves warm.

`test/rpc-session-ownership.test.ts` verifies both autonomous follow-ups and
children: New stays blocked until delivery is released, then the RPC exits,
releases its lease and allows archive/new. Held-compaction regressions verify
that both success and failure release the idle Life lease afterward, while a
standard session keeps its configured warm timeout. The archive generation/fence checks
are unchanged; this is not a bypass of active or queued work. Deploying this
backend change requires the approved worker/web deployment procedure, not just
refreshing the browser. See [final-delivery verification](final-delivery-verification.md)
for the separately hot-patched frontend and its evidence limits.

## Persistence and invariants

```mermaid
erDiagram
    CHANNELS ||--o{ MESSAGE_QUEUE : owns
    CHANNELS ||--o{ WEB_EVENTS : owns

    CHANNELS {
        string jid PK "web:life"
        string folder "random on first creation"
        string kind "life"
        string model_override "always cleared"
        string thinking_override "optional override"
        string cwd_override "always cleared"
        datetime deleted_at "always restored"
    }

    MESSAGE_QUEUE {
        integer rowid PK
        string channel_jid FK
        string status
        string content
    }

    WEB_EVENTS {
        integer rowid PK
        string channel_jid FK
        string kind
        string role
        string content
    }
```

Database and API rules:

1. `idx_channels_single_life` is a partial unique index on
   `channels(kind) where kind='life'`.
2. `getOrCreateLifeChannel()` runs transactionally. First creation atomically
   reserves an absent, empty folder and skips any orphaned candidate path, so it
   does not enqueue an asynchronous `pi new` that could race the first message
   or inherit filesystem history. If an unrelated standard row already owns the reserved
   `web:life` JID, creation fails closed rather than inheriting its Pi history.
3. Standard live/trash queries filter Life out; direct Life history and message
   routes remain valid.
4. Every authenticated `POST /api/life-session` restores the singleton and
   clears all overrides before returning it.
5. `archiveLifeSessionAndStartNew()` takes an expected folder-generation token
   and an immediate SQLite write lock. It fails closed if that generation has
   already been replaced, refuses pending/processing message work, recent
   controls, and active request/worker leases, and re-keys every
   conversation-owned row (including scheduled tasks) to a new standard JID.
   Before changing ownership it requires both archived media/upload destinations
   to be absent; a collision fails closed with the original JID, generation,
   source directories, and DB rows untouched. The same commit inserts a fresh
   `web:life` row and a durable `life_archive_moves` intent. Session-folder
   creation and media/upload renames happen only after commit. Each move is
   idempotent (including crash-after-rename before journal update), and
   `initDb()` resumes pending work at startup. A genuine post-commit failure
   never rolls back the DB re-key or deletes/repoints the new Life folder;
   quarantine stays active until recovery completes.
6. Life message and command requests echo the generation captured when their
   draft started, then acquire a short-lived lease for that exact channel folder
   after reading their request body and before staging uploads or mutating
   SQLite. The message worker acquires the same persisted ownership before it
   starts a Life turn, heartbeats long runs, and releases only after delayed
   stream buffers and typing state are cleared—even when the queue row became
   terminal earlier. A crashed worker lease expires after one hour. Every worker
   output/state write also carries the captured folder generation and commits
   through a SQLite compare-and-write fence. If a suspended worker resumes after
   expiry and rotation, its heartbeat aborts the run and its stale stream,
   transcript, file, partial, and busy writes are rejected; archive clears the
   expired generation's transient partial/busy mirrors. Archive and request-start
   serialize through immediate write transactions, so an old request or final
   worker write cannot spill into the replacement. Browser uploads use
   operation-unique subdirectories, heartbeat across file I/O, then commit the
   user event and queue row together only while that operation/folder still owns
   Life. Processing controls remain authoritative regardless of heartbeat age,
   so a suspended command blocks New rather than resuming across generations;
   worker startup fails unfinished controls instead of replaying non-idempotent
   work. Owner/folder checks additionally fence asynchronous command mutation
   points and output. The UI busy flag is not authoritative.
7. While a `life_archive_moves` row remains pending, its authoritative DB
   barrier quarantines both the fresh Life generation and the archived standard
   JID. Session APIs and direct media reads fail early with 503 before reading a
   request body, staging files, or mutating state; the pending standard owner is
   omitted from the normal session list. Queue/control/event and worker output
   writes are rejected. A due scheduled task re-resolves its DB owner, defers
   without changing `last_run_at`, `next_run_at`, or `enabled`, does not consume
   the scheduler's per-tick concurrency budget or starve unrelated due tasks,
   and resumes only after recovery removes the journal row. Life events
   paging/jump, search,
   media, and stream requests otherwise require the selected generation.
   Missing/malformed values return 400 and stale values return 409; SSE checks
   the generation before polling rows and closes on replacement.
8. API guards enforce the simplified contract even when an old or hand-written
   client calls hidden management routes. A typed `pi new` remains the
   lower-level exception that rotates only the internal Pi context; the header
   action uses `/api/life-session/new` so the visible conversation is preserved
   in Sessions.

## Frontend ownership and race protection

Life changes the active transcript while session polling, history requests, SSE,
and notification messages can still be in flight. The frontend uses explicit
ownership generations rather than relying on response order:

| Guard | Protects |
| --- | --- |
| `lifeNavigationGeneration` | Every Life, standard, trash-preview, restore, delete-fallback, jump-to-live, and initial boot route has explicit ownership, so late completions cannot mix modes. |
| `sessionSelectionGeneration` | History/search/SSE results belong only to the selection that started them. |
| `searchOwnershipGeneration` | Closing or abandoning Life invalidates delayed search results. |
| `mediaOwnershipGeneration` | A delayed Life gallery cannot overwrite a later standard-session gallery. |
| `sessionsLoadGeneration` | An older session-list poll cannot replace a newer list. |
| Captured destination/operation ownership | Composer sends and Life commands carry the captured Life generation; standard new-session creation, Life archive/new selection, clean completion, and trash loads cannot mutate a newer destination. Submitted attachments detach synchronously so later pastes remain with the newer draft. A failed or lost New response always re-enters canonical Life, reconciling whichever generation actually committed. |
| Life generation metadata + guarded reads | Initial history, older/newer pages, search jumps, search, media, and SSE all send the selected generation. The server returns a conflict before reading replacement data; the stream emits its generation before rows and closes with the replacement generation after a cross-tab rotation, forcing canonical re-entry before fresh events can mix into an old transcript. |

A notification target is consumed from the URL before boot's asynchronous API
loads begin. Piweb removes its session query parameter immediately, so even a
newer navigation that supersedes boot cannot let a later reload undo the user's
subsequent mode choice. Because a background tab's session list may be stale,
the events response also returns channel JID/kind/deleted metadata: Life, live
standard, and trash-preview selections must exactly match their requested
identity and state before becoming active. While validation is pending, Piweb
keeps the composer, Search, Media, rename, stream reopening, and management
controls unavailable and does not commit the candidate as `activeJid`. The Life
endpoint itself must also return the canonical `web:life`/`kind='life'` identity.
Only a confirmed live standard target becomes the
remembered return destination. A missing or
trashed remembered target retries the current standard list, then clears to the
truthful empty shell if every candidate fails. The no-standard-session rollback
additionally clears the active JID before restoring standard chrome, so the
shared composer cannot retain Life as an invisible destination.

## Component map

| Concern | Implementation |
| --- | --- |
| Schema, migration, singleton transaction | `src/db.ts` |
| Channel discriminator and thinking levels | `src/types.ts` |
| Authenticated endpoint and management guards | `src/web/server.ts` |
| Exact Pi runtime-default probe (cached) | `src/agent/channel-settings.ts` |
| Resident Life process: park, lease again, start ahead | `src/agent/rpc-session.ts`, `keepRpcWarm` in `src/agent/queue.ts` |
| Per-turn dispatch, RPC/one-shot continuity | `src/agent/queue.ts`, `src/agent/rpc-session.ts` |
| Gesture, mode state, navigation ownership | `public/app.js` |
| Life chrome and edge affordance | `public/index.html`, `public/app.css` |
| Database/API/default-resolution tests | `test/life-*.test.ts` |
| Mobile gesture and navigation E2E | `test/e2e/life-mode.spec.ts` |

## Verification workflow

```mermaid
flowchart LR
    Unit[Vitest Life DB/API/default/UI tests] --> Types[TypeScript typecheck]
    Types --> Lint[ESLint and formatting]
    Lint --> E2E[Playwright 390x844 mobile E2E]
    E2E --> Vision[Inspect edge hint, partial/flick inertia,<br/>Life archive/new, reload, and return screenshots]
    Vision --> Build[Production build]
    Build --> Deploy[Restart-service Piweb deployment]
    Deploy --> Live[Public HTTP + live mobile verification]
```

Focused commands:

```bash
npm test -- --run test/life-session-db.test.ts \
  test/life-session-api.test.ts \
  test/life-default-settings.test.ts \
  test/life-mode-ui.test.ts
npx playwright test test/e2e/life-mode.spec.ts
npm run lint
./node_modules/.bin/tsc --noEmit
npm run build
git diff --check
```

The Playwright fixture proves deterministic browser behavior; it does not prove a
live model response. Deployment verification must separately exercise the real
web container, shared database, host worker, configured `PI_BIN`, and public
HTTPS path.
