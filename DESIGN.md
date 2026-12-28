# PiWeb design specification

## Scope and foundations

Phone-first chat UI. `public/app.css` is the source of truth for shared tokens;
feature styles reuse these tokens rather than introducing separate palettes.
This document currently specifies the shared viewer foundation, Subagents
navigation and Settings motion. It does not change Life or browser-native
navigation.

| Token      | Dark      | Light     |
| ---------- | --------- | --------- |
| `--bg`     | `#313338` | `#ffffff` |
| `--bg-alt` | `#2b2d31` | `#fbfaf7` |
| `--border` | `#3f4147` | `#dedbd3` |
| `--text`   | `#dbdee1` | `#35332f` |
| `--text-2` | `#b5bac1` | `#56534d` |
| `--accent` | `#5865f2` | `#3f5f6f` |

Text is the size the CSS sets, in either orientation: `html` has
`-webkit-text-size-adjust: 100%`. Turned sideways, Safari on the iPhone otherwise
enlarges text in wide blocks only, so two wide Dashboard panes read ~17px beside 13px
narrow ones (iPhone screenshot 2026-11-26, 「字體沒有統一」).

Subagents uses the inherited system font, a 20px/650-weight heading, 15px card
names and 12–13px metadata. Use 16px horizontal content spacing, 12px card gaps
and visible keyboard focus. Header buttons are at least 44×44px.

A page opened with `showModal()` (Settings, Subagents, 背景命令)
focuses its title (`<h2 tabindex="-1" autofocus>`, no outline), never its back
or close button: iOS Safari draws its focus ring round whatever button
`showModal()` focuses, so opening Settings by touch boxed the back button
(iPhone, 2026-11-01). Tab from the title reaches the controls, which keep
their focus ring.

## Viewer layout

- Mobile (below 768px; primary test viewport 390×844): Subagents occupies the
  full viewport, `100dvh`, without outer border or radius. Header and bottom
  padding respect safe-area insets. Only the body scrolls.
- Tablet/desktop (768px and above; desktop reference 1280px): retain the existing
  centered, bounded Subagents shell (maximum width 720px and height 860px).
- Commands reuse the header/theme but use their own edge-to-edge shell.
  The swipe navigation specified below applies to **Subagents**, not Commands.

## Subagents navigation contract

Hierarchy: **main chat → Subagents list → child transcript**. Nested native
children remain selectable transcript entries; the viewer exposes one detail
level rather than a separate navigation stack per runner depth.

| Action                                      | Destination      | Motion                                                             |
| ------------------------------------------- | ---------------- | ------------------------------------------------------------------ |
| Open Subagents                              | List             | Shell enters from the right, moving left to rest                   |
| Select a child                              | Child transcript | Content enters from the right, moving left                         |
| Right drag in a child transcript            | Subagents list   | Foreground follows the finger right, revealing the list underneath |
| Right swipe in the list                     | Main chat        | Shell exits to the right                                           |
| Back button                                 | List             | Same as child right swipe                                          |
| Close, Escape or desktop backdrop dismissal | Main chat        | Shell exits to the right                                           |

Opening uses 220ms and child navigation 200ms with
`cubic-bezier(.2,.8,.2,1)`; closing uses 140ms ease-in. Travel uses horizontal
`translateX` only, with no vertical slide or scale transition. Rapid navigation
cancels superseded animations and requests. Programmatic session invalidation
closes immediately rather than animating obsolete content.

### Gesture recognition and exclusions

Navigation uses a **finger-following right drag** on both the list and child
transcript. After 12px of rightward, horizontally dominant movement (1.5× the
vertical distance), the entire foreground surface tracks the finger 1:1, clamped
to the viewer width. There is no hold timeout: keeping a finger down does not
navigate or snap back automatically.

For iOS scroll arbitration, cancel the first clearly rightward touchmove even
below the 12px visual threshold. Waiting until the visual threshold can let
Safari claim native scrolling first. Vertical-first movement remains uncancelled.
The regression checks a 4px rightward event separately from vertical movement;
Chromium CDP coverage is not physical iPhone Safari verification.

Validation record: the user reported that dragging did not work on iPhone before
this early-touch cancellation fix, then gave positive feedback after deployment.
Treat that as user-reported confirmation, not an automated real-device test matrix;
the iOS version and Safari/PWA launch mode were not recorded. Keep the small-move
regression: cancel a 4px rightward move, but do not cancel a vertical-first move.

- In a child transcript, an inert snapshot of the saved list is revealed below
  the moving surface. It cannot receive focus, clicks or screen-reader navigation.
- In the list, the moving surface reveals the actual main chat. The native
  dialog retains input ownership until the return animation has finished.
- Release at 28% of viewer width commits one level back. A faster flick can
  commit from 60px when smoothed rightward velocity is at least 0.5px/ms and
  the 180ms projected distance reaches that same threshold.
- Velocity expires after 100ms without movement; reversing direction cancels
  a fling. Short drags, touch cancellation and multi-touch settle back to zero.
- Release animates from the **current finger position**, not from the start of
  the page: 120–280ms, based on remaining distance and velocity, with
  `cubic-bezier(.2,.8,.2,1)`. Input is blocked during settlement.
- Both the viewer generation and selected child must still match on completion;
  closing or switching sessions cancels pending settlement callbacks.

Vertical-dominant movement beyond 12px cancels recognition before horizontal
lock. Leftward motion never commits navigation.
Navigation cards participate in list swipes; their ordinary taps still open
child transcripts. Do not capture gestures starting on other buttons, links,
form controls, editable content, disclosure summaries, code/preformatted text
or horizontally scrollable containers. An active text selection also disables swipe navigation. These
exclusions preserve native scrolling, selection and tool-output interactions.

### Accessibility and state

- Back and Close remain usable without touch; swipe is never the only exit.
- `prefers-reduced-motion: reduce` skips autonomous opening/settling animations;
  direct finger-following movement remains under the user's control.
- Returning to the list restores its scroll position and the selected card's
  focus once; later polling must not steal focus or move the list.
- Closing invalidates in-flight responses and timers, so delayed child output
  cannot reopen the viewer or populate a different session.
- While any native dialog is open, global Life and Sessions-drawer gestures
  cannot begin. A swipe inside Subagents must never open Life underneath it.

## Image viewer

The picture has the whole screen (`.lb-stage` spans every row, no padding,
square corners): as large as the screen allows, edge to edge on the axis it
fills. The top bar (counter, pencil, download, open, ✕), the prev/next arrows
and the filmstrip lie over it, each on a soft black shade (bar fading down,
strip fading up) so the white icons read on a light picture and the shade is
invisible over the backdrop.

- **A tap on the picture fades the controls away** (opacity over 240ms, then
  `visibility: hidden`, so they take no touches and the picture gets them);
  another tap brings them back. While they are hidden there is no ✕, so a tap
  anywhere (picture, backdrop, video) brings them back rather than closing.
  With them showing, a tap on the backdrop still closes the viewer.
- The tap waits 300ms for a second one: a double tap zooms and leaves the
  controls as they were. A swipe, pinch or pan is not a tap; neither is a
  mouse drag that panned a zoomed picture.
- Opening the viewer always shows the controls; paging keeps their state.
  Reduced motion switches at once.
- Drawing (below) needs the tools out of the way: once the canvas is up, the
  hidden photo takes the middle row again and the tools keep their own rows.

iPhone, 2026-11-24 (landscape, filmstrip circled):
「把這個設計成可以蓋到圖片，但是點一下中間的圖片他會消失（淡淡的消失），儘量滿版」.
`test/e2e/lightbox-chrome.spec.ts` (390×844 and 844×390, both themes).

## Image annotation

The image lightbox exposes a pencil action for writable main conversations. Drawing happens in the viewer itself, never in a second window: the picture turns into the canvas at the same spot and zoom, the viewer's top bar becomes Cancel (left) / Confirm (right), and the filmstrip row becomes the tools (one row when it fits, colours over the edit tools on a phone). The canvas glides from the photo's rect to its new fit, and Cancel hands the zoom back to the viewer. Cancel/Confirm, colour swatches, brush width, Undo and Clear have at least 44px targets. Actions reuse the image viewer’s transparent monochrome outline-icon buttons (no accent-filled Confirm or boxed text actions); brush width uses a dark capsule and colour selection uses a circular white ring. Icon actions retain accessible names and tooltips. The canvas takes the viewer photo's own fit and owns pointer gestures; the viewer's paging, dismiss and backdrop tap stand down while drawing. Single-pointer input draws; two fingers pinch from 1× to 8× and pan within image bounds. Switching to a pinch removes its unfinished initial stroke; drawing resumes only after all gesture fingers lift. Zoom is view-only: the PNG always contains the complete image, not just the visible crop. Confirm adds a flattened PNG to the existing composer, preserves the draft and never sends automatically. Annotating an image that is still a pending composer attachment replaces that attachment in place (same position, old object URL revoked), so re-editing never leaves the old copy behind; an image from the transcript is added as a new attachment. See [image annotation](docs/image-annotation.md) for limits and browser regression coverage.

## Text selection and quoting

A long press (300ms) on transcript text starts a custom selection
(`public/text-selection.js`) with two drag handles and a quote/copy pill; the
same rules hold in the chat and in a Dashboard pane.

- **One bubble, not line boxes.** The selection is drawn as a single rounded,
  translucent outline around the selected text (`public/selection-bubble.js`,
  `.sel-bubble`): lines on one visual row merge, neighbouring lines fuse edge to
  edge (paragraph gaps up to 48px stay in the same bubble, the next message gets
  its own), 5px/2px padding, 11px radius. The outline follows the finger on a
  slightly under-damped spring (stiffness 340, damping 25), so it flows and
  settles instead of jumping box to box. Line rects come from the selected text
  nodes only; Chrome's per-paragraph-break boxes drew stray tabs.
- **The spring runs at the display's rate.** It plays on the compositor, as in
  "Viewer motion" below. A `requestAnimationFrame` loop redrawing the outline was
  held to iOS's 60Hz page rate; the user reported "這個沒有120hz" (2026-11-09).
- **Every frame of the spring is the exact outline.** A compositor animation
  can only move and scale a drawing, so the bubble is built from parts that
  each keep one shape (2026-11-11, "120fps 泡泡看起來有點瑕疵"; the first cut
  moved strips of the finished drawing and showed seams, a missing rim and glow
  where a strip was cut, squashed ends and corners shaped for where the line
  would rest):
  - straight pieces of fill and rim, which stretch along their length only;
  - rounded corners, outer ones and the inner fillets where lines of different
    widths meet, which only move and grow or shrink evenly;
  - each line's glow (shadow 0 6px 16px): two fixed blurred ends and a
    stretching middle, fading as the line thins or narrows.
  - Every 120Hz frame is worked out as the outline would be drawn whole, the
    parts are placed on it, and each moving part (parts that move alike share
    one) plays `transform` keyframes, a frame left out only where the
    compositor's straight line is within 0.1px of the spring. Parts that hold
    still are one outline per group.
  - A moving part is drawn at its biggest in the motion and only scaled down:
    scaled up, its soft edges and the runs that tuck its ends under its
    neighbours grew with it.
  - Parts overlap instead of touching edge to edge (that shows a hairline).
    Translucent, every overlap would show darker, so the fill and the rim are
    each drawn opaque and made translucent once, as a group, by a mask with the
    alpha they always had, top to bottom.
  - Every change restarts every moving part, all in the same update: parts
    fit only while their animations share a clock, and one kept playing from
    an earlier change could drift from a neighbour started now (the outline
    broke into steps, 「覺得泡泡沒有以前來的順暢…變成階梯」). A drag points
    the bubble at the selection once a frame, in `requestAnimationFrame`.
  - Only a motion of at most two lines (`MAX_MOVING_LINES`) plays as parts. A
    finger sweeping down a long selection sets many lines moving at once, and
    planning all their parts on every move cost 17ms a move on desktop
    (「現在無敵卡」, 2026-11-11): such a motion is drawn frame by frame as one
    outline from the same springs (60Hz on iOS), each line's glow drawn once
    and only moved and faded. A glow's strength is its opacity, so a bubble
    that grows does not repaint every line's glow.
  - At rest the bubble looks as before (within antialiasing).
    `test/e2e/selection-bubble-frames.spec.ts` freezes the spring on 120Hz
    frames and compares every one with the outline drawn whole (parts and
    frame by frame), caps the parts in motion on a sweep, and checks that
    moving parts share one start;
    `test/e2e/selection-bubble-motion.spec.ts`, `test/selection-bubble.test.ts`.
- **The pill steps aside while the finger drags.** Long-press swipe or handle:
  the quote/copy pill hides and the composer's quote waits; both come back with
  the whole selection on the lift, as on iOS. Re-quoting on every move cost
  several forced layouts per touchmove and moved the glass pill under the
  finger. A mouse dragging out a selection in a transcript (or a Dashboard
  pane) is the same: pill and quote come on the button's release. Shown on
  every move, the pill hopped after the pointer, went away and came back, and
  a pane's quote card scrolled the pane while it was still being dragged
  (「這個會閃爍」, 2026-11-12).
- **Lines in motion never cut each other.** A new line pours out of its
  neighbour's edge moving as that edge moves (it takes the edge's speed), so on
  the shared spring the gap between them only ever opens; poured from a still
  edge, it was overrun by a neighbour still growing. Where bands still overlap,
  the outline is their union: a line wholly inside the band above is left out,
  two bands meet halfway across their gap or overlap (no jump where a gap
  closes), and a deep overlap goes to the band that spans the other sideways.
  Cut at the lower line's top, the band above lost its lower part and a dark
  slit flashed through the bubble. `selection-bubble-frames.spec.ts` checks
  that every line is inside the outline on every frame of a fast drag down and
  back (`bubble.linesAt`).
- **A mouse selection looks the same.** On a computer the transcript keeps the
  browser's own selection (drag, double/triple click, shift-click, ⌘C, and the
  pill), drawn as the same bubble following the pointer: transcript text has no
  `::selection` tint (`[data-selection-bubble]`, set once the bubble layer
  exists), and every selected line of it gets the outline. No handles: a mouse
  extends a selection by dragging or shift-clicking. The bubble layer is clipped
  to the transcript, so text scrolled under the header or the message box is not
  drawn over them. `test/e2e/mouse-selection-bubble.spec.ts`.
- **Handles stay on the line under the finger.** A dragged handle resolves only
  to drawn text; LobeHub's `"\n"` text nodes between blocks used to resolve
  above the whole list and flip the selection upward. The fallback picks the
  nearest line box and character, never the nearest parent element.
  - KaTeX's hidden MathML copy of a formula (`.katex-mathml`, clipped to 1px,
    ahead of the drawn glyphs) is not drawn text: WebKit's caret lookup lands in
    it, and a handle dragged down a formula jumped above its anchor, so the
    selection grew up the screen (iPhone, 2026-11-15, 「往下的時候會變成往上」).
    It is never a point and never quoted (a quote across a formula held it
    twice, plus its TeX source).
  - What the caret lookup answers is taken only where it is drawn within about
    a line of the finger (24px or the line's height); anything farther (the
    same recording reached the reply above) falls back to the block under the
    finger. `test/e2e/selection-katex.spec.ts`.
- **The quote/copy pill** is a larger glass bubble that pops in. A finished
  selection quotes itself, in the chat and in a Dashboard pane alike; the user
  did not want to wait for 引用. In a pane the input card comes to that pane
  carrying the quote, without focus (so no keyboard).
- **A tap on a composer card goes through the selection backdrop.** The
  full-screen backdrop that dismisses a selection would also swallow the first
  tap on the card the selection just quoted itself into. The chat's card stacks
  above it, a Dashboard pane's cannot, so the backdrop passes a tap that lands on
  a `.composer-wrap` on to it (×, Send, chips, the box; a still finger, focus from
  `touchend` so iOS raises the keyboard). Elsewhere a tap only dismisses.
- **Lifting a long press never presses what is under the finger.** The pill opens
  while the finger is still down and can open right under it; the `touchend` that
  finishes a long press cancels its default, so the lift is not a click on 引用.
  A short tap still clicks.

## On-screen keyboard (iOS)

While a text field has focus and the keyboard covers the layout viewport, the
shell is pinned to the visual viewport (`public/viewport-shell.js`,
`html.keyboard-shell`; full rules in the Dashboard section below).

- **Send stays under the finger.** Tapping Send blurs the box before iOS lowers
  the keyboard. The shell keeps following the visual viewport for 650ms after
  typing focus leaves, all the way down, so Send does not move between
  `mousedown` and `mouseup` and the topbar does not shoot off the top.
- **Whole-keyboard jumps ease.** When iOS reports the full keyboard move at once
  it is still animating its pan; the shell eases along curves fitted to a
  recording (opening 190ms `cubic-bezier(0.3, 0.2, 0.6, 0.95)`, closing 320ms
  `cubic-bezier(0.25, 0.4, 0, 1)`) instead of showing a keyboard-tall blank band.
- **Send mid-composition** commits the IME text before reading the box, so marked
  text is sent rather than left behind.
- **A viewport that shrinks after Send is not the keyboard.** Once typing focus
  has left, the keyboard only goes down and what is visible only grows. With
  the iPhone turned sideways iOS reported a visual viewport a few dozen px tall
  instead; the shell then stops following and eases back to its resting place,
  so the screen never goes blank (iPhone recording 2026-11-28).
- **Sheets and menus measure the layout viewport unless the keyboard is up.**
  `--sheet-max`, the autocomplete cap and the session row menu read the visual
  viewport only while `html.keyboard-shell` is set (`visibleHeight()` in
  `app.js`). A short reading with no keyboard up must not shrink the Model or
  Thinking sheet to its title.

## Login details (🔑)

A borderless key button sits after 貼上 in the chat composer (38px like + and
貼上; Send and the mic keep their 44px). It is shown only when `/api/me` says the
host can seal details. It opens an inline card in the quote banner's place —
never a sheet: `--bg-alt`, 8px radius, a head row with 登入資料 (accent-light,
13px/700), a one-line note (加密保存，對話裡看不到) and the viewer's outline ✕
(取消) and ✓ (加入, accent stroke) at 44px, then 名稱 / 帳號 / 密碼 rows with
hairline separators in the Settings field style (borderless, transparent,
16px so iOS does not zoom; the focused row's hairline turns accent). Return
moves down the card and adds on 密碼; Escape cancels. A missing name or a row
with neither account nor password turns that row's label `--danger`, no
toast. 加入 empties the fields and adds a `🔑 <name>` chip beside the
attachment chips (× removes it). Details live in page memory only: never in
localStorage or the draft, cleared when you switch to another conversation,
put back if the send fails. The transcript shows `🔑 <name>` under the
message. The Dashboard pane composers do not have the key yet. See
[login details](docs/login-secrets.md).

## Voice input (Komorebi)

A borderless mic button sits before Send in the chat composer and in each
Dashboard pane composer (44px target on touch; accent when on, `--danger` after
an error). It is one app-wide switch that stays on until turned off. While on,
the composers set `inputmode="none"` (no iPhone/iPad keyboard), speech streams
into the visible composer as the cleaned-up draft plus the sentence being heard,
and the composer shows a listening ring on its edge: an inset 1–2px `--accent`
ring and a soft glow outside the box (up to 12px), following the microphone
level, brighter while a sentence is heard. Nothing is drawn over the text: an
inner glow did, once quiet iPhone speech moved it (2026-11-01). While nothing is
heard the ring breathes (accent 45% → 12%, 1.6s). It is a `box-shadow`, so it
takes no space (a pane's `overflow: hidden` cuts the outside glow at the top,
never the ring); reduced motion drops its 120ms easing and the breathing.
While listening the mic glyph turns into a meter in the same
44px button: five 3px `currentColor` (accent) bars, the newest level in the middle
and the two before it spreading out, so speech visibly moves them; while nothing
is heard they are dots that breathe (opacity 1 → 0.45, 1.6s), so an open but
quiet mic still reads as listening. Levels are on a dB scale (−58 to −32 dBFS):
an iPhone with call processing records speech around −50 dBFS. Reduced motion
keeps the bars (they are information) without their easing or the breathing. The clean-up shows as on the Komorebi IME page: a sentence
being spoken is `--text-dim` with a 1.5px accent underline and a blinking accent
caret; once heard it is normal text with a dotted accent underline until its
rewrite lands (no breathing: the clean-up can take seconds, and send never waits
more than 1.2s for it); when the rewrite lands, inserted
characters get a 34% `--accent` highlight that fades over 1.2s and removed ones
stay struck through in `--danger`, then fade and fold away. This is drawn in a
layer over the textarea (its text transparent, caret kept), only while there is
something to show. Status goes in the placeholder (語音輸入開啟中… / 語音服務啟動中… /
可說話，整理模型啟動中 / 說話即可輸入… / 點一下畫面開始收音… / 語音輸入：<error> /
語音辨識無法啟動（<reason>）), never a toast; it stays on one line, and a phone shows
about 11 characters of it, so what matters comes first and the mic's title has the rest.
A recognizer that cannot start turns the mic `--danger` like an error. Settings → 語音輸入（Komorebi） gives the server and
clean-up API URLs two-line rows (`.settings-field`, see "Settings layout"). A 整理草稿 switch (the standard `.settings-toggle`, on by default)
turns the clean-up off; while off the clean-up API rows are disabled at 45%
opacity. A 通話模式收音 switch (same toggle, on by default) turns the browser's
call-style mic processing off. While voice input is on, a sideways finger
stroke on the box circles whole words without a long press: the quote
selection's bubble (`.sel-bubble`, same spring and colours) drawn over the box,
and the quote pill's glass (`.selection-actions`) above the words, and above
any control it would cover (the hot keyword chips and BTW sit right over the
box, so a pill on them took a chip's tap), with 刪除 and
取消 (44px; a finger acts on `pointerup`, like the BTW link). The next sentence
spoken replaces the circled words; a tap elsewhere puts the circle away;
vertical strokes still scroll. While voice input is on the box handles touches
itself (no iOS edit menu or loupe: a tap places the caret), and a stroke stays on
its first line until the finger is a line away. See [voice input](docs/voice-input.md).

## Voice input: the draft in full-screen reading

Full-screen reading puts the composer away, so what is being dictated could not
be seen (iPhone, 2026-12-15: 「全螢幕模式的時候語音輸入的文字可以稍微飄在旁邊讓我看一下…用手指去撥它一下，
然後就可以做編輯，就跟我平常的輸入框一樣」, then 「然後它可以自動送出」, then, after a first version that waited
3 s, 「好了就直接送出就好」). While the chat is full screen, voice
input is on and this chat's box has text, that text floats over the transcript's
lower right corner (`public/voice-float.js`, `.voice-float` in `app.css`).

- **Surface**: the composer's own (`--bg-input`, 10px radius) with the
  listening ring (inset 1px, 45% `--accent`) and "Jump to present"'s shadow;
  12px from the right and bottom edges (safe areas added), at most
  `min(100% − 24px, 340px)` wide, at least 44px tall. 14px text, three lines
  at most with the newest words last; a longer draft fades out at its top. The
  sentence being heard is drawn as in the box (`.voice-preedit`: dim,
  underlined, blinking caret). It slides in and out with the chrome's curves
  (220ms in, 140ms out; none with reduced motion).
- **It covers nothing that is being read**: the transcript gets that much room
  at its foot, and one at its newest message stays there, so the last line
  sits above the draft. The card comes and goes with every sentence, so the
  room it took is kept until full screen ends (the tallest card so far): the
  transcript moves up once, never up and down per sentence. "Jump to present"
  keeps the foot's middle; the draft sits 48px higher while it shows, moved
  there on its own transform (a changed `bottom` jumped it in one frame).
- **A finger on it** (a tap or a flick alike; a click, Enter or Space too)
  leaves full screen: the composer slides back with the draft, which is edited
  there as always. It is the only control: no close button, no second editor.
  That touch makes no click (`touchstart`/`touchend` cancelled), and for
  `GHOST_CLICK_MS` (500 ms) a mouse press or click landing where the card was
  is taken out first: the card sits right over Send and the mic, the composer
  is back under the finger within a frame or two, and iOS makes a tap's click
  by asking again what is under it, so the same tap sent the draft
  (2026-12-15: 「語音輸入按下輸入訊息筐會亂飛」). Any control that acts on
  pointerup and vanishes over other controls needs the same.
- **It sends itself** (Settings → 語音輸入 → 全螢幕自動送出, on by default): once
  something was said in full screen and nothing is being heard or cleaned up
  any more, the draft is sent exactly as Send would, at once: no wait, no
  countdown line (`AUTO_SEND_MS` 0). So the card shows a sentence only while
  it is heard and cleaned up, and a finger on it in that time keeps the draft
  for editing (nothing is sent). Sentences said without a pause go as one
  message; a pause long enough for the clean-up to land ends the message. A
  draft that was already in the box when full screen began is not sent until
  voice adds to it. After the send the chat stays full screen. Off, the draft
  only floats.
- The main chat and Life, like full screen itself; not Dashboard panes.

## Composer: continue

A borderless ⏩ button (`#btn-continue`, two outline triangles, `--text-dim`
like the other composer icons, 44px target on touch) sits between the box and
the mic in the chat composer; Send stays last. One tap sends `continue` to the
open session's agent, exactly as if it had been typed and sent: the prompt
appears in the transcript and is placed like any sent prompt. The box, its
caret and any keyboard stay as they are (the button keeps focus where it is),
and a second tap while the first is on its way does nothing. It shows only
while there is nothing else to send: text in the box, a quote, attachments,
login details or a listening mic put it away, and the box takes its width back
(the voice status in the placeholder keeps its ~11 characters on a phone).
Life and BTW have no ⏩ (a side question must never reach the main agent).
Dashboard pane composers do not have it. (iPhone/iPad, 2026-11-25: 「Add
continue icon button, and it will send continue message to session agent」.)

## Place maps

A reply's ```map block (one place per line, `name | address`, or just one of
them) is drawn as one still map with a numbered pin per place and, over its
foot, a card per place (`public/place-map.js`, from `renderCode()` in
`public/markdown.js`, so assistant replies, other events and Dashboard panes
alike). The frame is 14px-rounded with a 1px `--border`, at most 560px wide.

- **Map** (one place 16:10, 200–320px; several 4:3 up to 360px; always the
  frame's full width, the height capped rather than the width narrowed: a
  560px frame sideways got a 480px map and an empty band, 2026-11-29): OpenFreeMap's
  vector map recoloured by `tone()` (「而且地圖顏色好怪」, 2026-11-28: fiord's blue
  land and teal labels clashed with the neutral greys; then 「至少道路顏色什麼的要
  可以區分吧？什麼都看不懂」: all-grey hid which line was a highway, a road or a
  river; then 「深色版的顏色要再多一點」). Land, buildings and labels in the app's
  neutrals; water blue, parks and woods green, motorways amber, main roads
  golden in dark mode and pale yellow in light, side streets grey or white.
  Dark mode is OpenFreeMap `dark` (land #2f3136, water #1d4f86, parks and woods
  #2b5c3c, side streets #62656f, main roads #b7a25f, motorways #f0a940, labels
  #e6e8eb on a #1e1f22 halo); its woods were a `wood-pattern` its sprite lacks
  (drawn as nothing), so patterns are dropped, and it has no park layer, so one
  is added; light mode `positron` on warm paper (land #f4f2ed, water
  #a9cbe5, parks #cde5c2, white side streets, main roads #fff1bd, motorways
  #f2b84b, labels #3b3935). Labels in the places' own names (臺南, not
  "Tainan 臺南") from the phone's own CJK font. The places are framed above
  the cards (66px from the top, so a pin's head stays under the credit chip at
  the top right; 26px above the cards), never past zoom 17, so two buildings on neighbouring
  streets (~50 m) stand as two pins; one place sits in the middle at zoom 14.
- **Pins** (「標記我想要改成2D圖針加上號碼」, 2026-11-28): flat 2D map pins,
  28×36 teardrops in `--accent` with a 2px white edge and a soft drop shadow,
  the white bold number (12px) in the head and the tip on the place; a 44px
  target. The place in front grows 1.2× up from its tip (`aria-pressed`) and
  the other pins step back to half opacity, so a
  swipe visibly moves the map to the next place (iPhone recording 2026-11-28,
  「他不會自己切」). A pin brings its card into view; it does not leave the app.
  When the card in front has no pin, a frosted chip at the map's top left says
  地圖上找不到這個地點 instead of the map just not changing.
- **Cards** (「重新設計這個東西」 of the list that used to hang under the map,
  2026-11-28): frosted (`--bg` at 84%, 14px blur), 12px-rounded, 56px tall,
  10px inside the frame's foot. The number (22px accent circle), the name
  (14px, 600, `--text-bright`) over the address (12px, `--text-2`), each on
  one line with an ellipsis, then a borderless 44px directions arrow in the
  accent. The card opens the place in Google Maps (the app on a phone); the
  arrow opens directions to it. One card is in view; several snap one at a time
  with the next peeking in 26px from the right, and the pins follow the swipe.
  Only the card the strip comes to rest on moves a map (no finger on it and no
  scroll for 140ms, or `scrollend`): a fling passes cards (their pins stand out
  in turn) without sending the map to each, and a swipe let go of, back on the
  same card, moves nothing (「他會亂移動」, iPhone recording 2026-11-29: the map
  set off to every place a fling passed and was left at one on the way, the
  card in front another's). A pin tapped scrolls the strip to its card without
  the cards passed coming to the front. The strip keeps its touches (`touchstart` stops there), so a swipe near the
  screen's edge moves the cards, not the drawer or Life. A place that could not
  be found keeps its card with an outline number and no pin; if none is found
  (or no map can be drawn) the cards stand alone one under another, hairline
  between, on `--bg-alt`.

**Moved where it is** (「我想操作這個，不影響效能下」, 2026-11-28, the map in a
reply circled): the map in the transcript moves under the fingers in place
(`bindMoves()`). A drag any way moves it and two fingers pinch it about their
middle; a finger on the map never scrolls the conversation
(`touch-action: none`; 「操作地圖的時候不要捲動整個chat」, the first cut let a
drag that started up or down scroll it), which scrolls from anywhere else. A
tap opens it full screen, as before (「點開地圖之後，放大的功能不要拔」: the first
cut had moved that to the expand mark alone and zoomed on a double tap). A
finger on a pin moves the map like the rest of it; only a tap picks the place.
A touch that stops a gliding map only stops it. With a mouse a drag moves it,
a click opens it (not the click a drag ends with), the wheel alone scrolls on,
and once the map is live (moved) a trackpad pinch (or ⌘/Ctrl and the wheel)
zooms it: its wheel listener, which must be able to cancel, is there only while the
map is live (as are MapLibre's own on its map), so a resting map never holds a
scroll for the main thread (its pointer listeners never hold one, its
`touchstart` is passive). Zoom stays within 2–19. Cards come to rest on a
place out of sight (above the cards, 14px in from the sides, 40px from the
top), or while the map is still on its way somewhere, and the map eases it
into the middle above the cards (450ms; reduced motion jumps); a map framing
every place makes nothing. Its touches stop at the map,
so the drawer and Life edge swipes and a Dashboard pane's pinch never start
from it, and a tap on it is not the transcript's tap for full-screen reading.

It costs nothing until moved: it stays the picture, and the first gesture
moves the picture itself at once (the pins with it) while a live MapLibre map
is made beneath it, kept to the picture's view, so what the gesture uncovers
is the map there once it has drawn (the land colour until then),
`interactive: false` (these gestures drive it, a release glides on as
MapLibre's own drag does). Between gestures, once that map shows the same view,
it takes over (~0.5 s on a desktop with OpenFreeMap; the two line up road for
road). One live map at a time, and only while used: off screen (an
IntersectionObserver), another map moved, the full-screen map opened, the app
in the background or 30 s untouched, its view is kept as the picture (drawn
and read in one task, so the canvas keeps no drawing buffer) and the WebGL map
is removed; scrolled back, the map is where it was left. A theme switch or a
new size frames every place again.

**Full screen** (「想要手指可以自由操作地圖」, 2026-11-28): a tap on the map (the
expand mark at its top left says so: a 28px frosted circle, a 44px target;
Enter on the focused map too) opens it as a live map
over everything (`openPlaceMapViewer()`, z-index 110, the map's own background):
one finger pans, two pinch, no rotation or tilt. The same pins and cards lie
over it (cards at the foot above the safe area, at most 600px wide); the card
the strip comes to rest on eases its place to the middle (450ms; reduced
motion jumps) with its Google card (below), so a fling moves nothing for the
places it passed; a pin tapped goes there at once. ✕ is a 44px
frosted circle at the top right, as the table and diagram viewers close there;
the credit chip moves to the top left. Escape or ✕ closes it and the live map
is thrown away; only one is open at a time. Its touches stop at the overlay, so
the drawer and Life edge swipes never start from it. The tap is not the
transcript's full-screen-reading tap (the map is `role="button"`); a map moved
in the transcript lets go of its live map as this one opens.

**Google's card** (「可以做成把一部分的Google map 資訊卡貼在這裡嗎」, 2026-11-29,
the space above the pin in front circled on the full-screen map): on the
full-screen map the place in front has Google Maps' card standing over its pin,
centred, 6px above the pressed pin's head, and moving with the map
(`placeInfoCard()`): frosted like the cards (`--bg` at 84%, 14px blur,
12px-rounded, 300px wide, or the screen less 32px). At its top, edge to edge,
up to three of Google's photos of the place side by side, 92px tall and
cropped to fill (asked of Google at their size on the screen, no referrer; one
that does not load leaves the others its room). Google's name for it (14px, 600,
`--text-bright`, so a different place found shows as one); the rating, five
stars filled as far as it goes (`--star`: the map's motorway amber #f0a940 in
dark mode, #d98a1c in light: no token has a star colour) and the count of
reviews, then its kind (12px, `--text-2`); Google's line on what it is
(12px, `--text`, one line); whether it is open, worded and
coloured as Google does (營業中 green, 即將開始營業 amber, 已打烊 red, each a
light and a dark colour from Google); under a hairline, borderless 44px
accent buttons for what it has: 撥號 (`tel:`), 網站, 評論 (Google's reviews),
and 更多 (chevron down; 收起, chevron up, once open). 更多
(「點開資訊可不可以多一點」, 2026-11-29) opens the rest between the card and its
buttons, under a hairline: Google's description of it, then rows of a 16px
`--text-dim` icon and 12px text: the address, the week's hours from today
(today 600 `--text-bright`, the others `--text-2`, a day's ranges one under
another, Google's 休息 for a closed day), up to three lines from reviews in
「」 (`--text-2`, no names), and what reviews mention most with how many
(`--text-dim` counts, plain text, not buttons). It is at most 300px tall, or
the screen less 470px, at least 120px, and scrolls inside the card under a
finger without moving the map (it keeps its touches only while it has more to
scroll). Opening moves the map until the whole card is in sight; once opened,
the next place's card comes open until 收起 (for the page's life). The card
opens the place in Google Maps. A tap on the map elsewhere puts it
away; the pin brings it back. A place brought to the front comes with its card
in one move (「這顯示有點lag」, 2026-11-29: the map stopped, the card came half
a second later, its photos after it, then the map moved again): a card
already here goes up first and the place eases to where pin and card stand
together centred between ✕ and the cards (the card's top never under ✕, the
pin never under the cards); a card not here yet has 85px of room guessed
below the middle, and the move changes course to that place once it comes. A
card shown otherwise (the map just opened, 更多 opened) that lands under ✕ or
past a side pans the map until it is in sight, unless a finger has moved the
map since. No pin, or nothing from Google, no card. The web tier reads the card
from Google's keyless map embed (`/api/place-info` → `src/web/place-info.ts`,
the ~4 KB page "Share → Embed a map" gives, which carries the card as data;
no API key): the name with its address (several found, up to five: the
likeliest, by its own embed, `cid=`; 「自己顯示不出來」, 2026-12-02: 伊豆榮 in 上野
is three restaurants to Google and had no card), and the name alone only when
what it finds is within 5 km of the pin; a street (no rating, kind, hours or
phone) has none. The photos, description, review lines and mentions come from the
place data Google Maps' own page loads (`/maps/preview/place`, asked by the
place's id from the embed, ~30 KB, ~0.2 s); when it does not answer, the card
is the embed's alone. Answers are kept 15 minutes (hours go stale), none at all for an
hour, at most three requests at once; the browser keeps them 15 minutes too.
As the full-screen map opens, every place's card is asked for, the one in
front first, then its neighbours, two at a time, and each card's photos are
fetched at the size it shows them, so a swipe or a pin finds its card, photos
and all, already here; each place is asked once. Only on the full-screen map: the transcript's
map has no room for it. piscord's live map (`/m/<id>`) asks piscord, which
answers with this same lookup for places on maps it drew, and nothing else
(the page has no login).

**Tabelog's part** (「如果是日本餐廳的話，可以多一些tabelog 的情報在資訊卡」,
2026-12-02): a restaurant in Japan that Tabelog lists has, under Google's part
and a hairline, Tabelog's (`tabelogBlock()`), 12px `--text-2`, a line each, cut
short with an ellipsis: **Tabelog** (600, `--text-bright`), a `--star` ★ and
the score to two places as Tabelog writes it (3.60, 600, `--text`), the count of
reviews and Tabelog's kind; its awards, the latest of each kind, short
(百名店 2026 · Award 2025 Bronze, 600 `--text`, an award icon in `--star`);
the dinner and lunch budgets, each after a 12px `--text-dim` moon or sun
(¥4,000–4,999, Tabelog's ranges); the nearest station and how far, and 公休日.
A line with nothing to say is left out (a restaurant new to Tabelog has no score
or budgets). The part is one link (at least 44px) to the restaurant on Tabelog's
Chinese pages. 更多 then adds Tabelog's rows after Google's, under a hairline and
the word Tabelog (11px, 600, `--text-dim`): how to get there, 訂位, payment
(cards, e-money, QR codes), seats and smoking, the awards in full, and the
titles of reviews on its page in 「」. The web tier finds it
(`src/web/place-info.ts`) only for a place Google puts in Japan (its address
says 日本, or its phone is +81) and of a kind Tabelog lists (not a temple, a
station, a hotel…): Tabelog's Traditional Chinese pages (`tabelog.com/tw/`;
its Japanese pages answer a script with Cloudflare's challenge) are searched
by the map's name, then Google's, in the prefecture the address names
(`?sw=`, a space written `+`: with `%20` Tabelog answered some names 429), and
the pages of Tabelog's first result and the likeliest by name are read until one
is the place: the same phone number within a kilometre (a chain may share
one), else nearly the same name within 200 m (its own Japanese name or its
Chinese one; 寿し and 壽司 count as the same, the branch 「大阪本店」 left off), or the
same name within a kilometre. A search starts as soon as the address is in
Japan, beside Google's, so the card waits ~0.3 s more (~1.3 s); it waits at
most 2.5 s after Google's part, and one that comes later is there the next
time the card is asked (that card is kept 30 s, not 15 minutes). Tabelog's
answers are kept a day, a place it does not have too; at most two requests
at once. Tabelog refuses a request now and then (429, the same address answered a
moment later): a refused request is asked once more after 0.8 s, a refused
search goes on to the next name, and after three refusals in a row Tabelog is
left alone for 5 minutes.

**In Discord** (「我想要讓discord 也可以操作…操作地圖」, 2026-11-28): piscord
posts a ```map block as a still drawn by `placeMapStill()` on its snapshot page
(640×400, the dark map): the same pins and colours, the card of the place in
front alone at the foot (no peeking neighbour: buttons, not a swipe, bring the
next), the credit chip at the top right, 地圖上找不到這個地點 at the top left
when the place in front has no pin. Its camera's centre is the middle of the map
above the card, so a place brought there stays in sight as the map zooms about
it. The buttons that move it, and the link to the live map, are piscord's
(`src/live-page/place-map.ts`).

The cards show at once; the map area says 定位中… until the pins are placed,
then fades in (240ms). In the transcript the map is drawn off screen by
MapLibre (`public/vendor/maplibre-gl-6.17.0/`, loaded only when a reply has a
map), kept as a picture and the WebGL map thrown away, one at a time, so a long
transcript never runs out of WebGL contexts; only a map being moved holds a
live one (above). It is redrawn when the theme switches or its size changes.

Places are found first by the page's server in Google's keyless embed
(`GET /api/place-point` → `locate()` in `src/web/place-info.ts`; piscord serves
the same for its maps): every place at once, about a third of a second each,
three at a time, the place Google shows for the name and address, or the
likeliest of up to five it found (a name with branches: 伊豆榮 in 上野 is three
restaurants). More than five is a kind of place (コンビニ), and a street or an
area is not a place: those, and anything when the server does not answer, go
to the OpenStreetMap lookups below as soon as Google has said so
(「另外他載入地圖太久了」, 2026-12-02: ten eel restaurants in Tokyo took 11 s,
Photon refusing 24 of the 30 lookups sent at once and Nominatim answering one
a second, each pinned on its district's middle; by Google 1.4 s, each on the
restaurant). The card the map shows later asks for the same embed page, kept on
the server. Google's answers are kept in this browser like the others
(`google:<name>\n<address>`).

The OpenStreetMap lookups run side by side
(「那個地圖要載入好久」, 2026-11-28: two factories took 8.8 s, 7.7 s of it one
Nominatim request a second, eight deep; seven places 12.4 s). Photon
(komoot, no per-second limit) gets every name at once (the name, without and
as its bracketed alias): it knows venues but not Chinese street names.
Nominatim, one request a second as its usage policy asks, works through the
streets meanwhile (the street without house number or 鄰, then without its
village, then the address as written; the first address when a line holds
several; OpenStreetMap rarely has Taiwan's house numbers), then the names
Photon did not know; a place Photon has found leaves its queue, and a name
Photon found wins over a street. A name lookup finds whatever in the world
bears that name (「這個標錯了」, 2026-11-28: 詹記麻辣鍋 in 台北市萬華區 was pinned at
a memorial in San Francisco that Nominatim's name search found while Photon
did not answer, and the map spread over the world), so a place found by its
name counts only near where its address is: within 80 km of the city its
address begins with (台北市, 東京都; for a comma address, all but its first part),
150 km of a county, 600 km of a state or province, looked up by Photon's
city/county/state/district layers at once, else by Nominatim when Photon does
not answer. An address that names no city: within 800 km of what is known of
two or more other places. A name found elsewhere is another place of that name:
the street is used, or the place has no pin. An address that is only a city
or county (「青花驕麻辣鍋 | 台北市」) is not looked up as an address: it would pin the
place on the city's centre; its name is. A Japanese address (one of the 47
prefectures first) counts by its city with the prefecture (`大阪市 大阪府`, 80 km),
not the prefecture, which Photon calls a state (600 km: a Namba yakiniku shop's
name found the chain's Shinjuku shop, 2026-12-01); it is looked up by its 丁目
(`千日前2-5-2` → `千日前2丁目`), then its district (`難波千日前`), since
OpenStreetMap knows no Japanese block numbers. The map's code and style load while the
places are looked up. Now ~1.9 s and ~3.2–3.8 s for those two maps (first
view, fresh browser). Every answer is kept in this browser (`localStorage`
`piweb.geocode.v1`, Photon's as `photon:<query>`; a miss is asked again after a
week). Nothing is looked up until the card has been on screen for 500ms, so
history looks up only the maps scrolled to and a streaming reply, which
re-renders the block as its lines arrive, never sends a half-written line.

Why not Google's embed (the first version, 2026-11-28, 「這個很醜，改好看一點」):
without a Maps API key the only embed that pins several places is a driving
route, covered by its stops panel, a route line and a drive-time bubble, and
its one-finger drags fight the transcript. Google Maps stays one tap away.

Only Pi sessions are asked for the block (`src/agent/reply-format.ts` →
`pi-extensions/piweb-reply-format.ts`, which adds the text to the system
prompt; Pi's `--append-system-prompt` would replace
`~/.pi/agent/APPEND_SYSTEM.md`). An answer written from `research` is asked
in research's own closing line instead, beside its `[[image: …]]` rule
(`~/src/pi-nodriver-browser` `PIWEB_MAP_RULE`, only when Pi was started by
piweb, i.e. `PIWEB_CHANNEL_JID` is set): the evidence's closing rules are read
after the system prompt and won, so Life answered 「民雄附近哪裡有觀光工廠」
with street addresses and no map (2026-11-28, 「這個為什麼沒有地圖？」 then
「不能只用 extension 的 prompt guide 他就好了嗎？像是圖片也是啊」). (2026-11-28: 「如果有偵測到地址，他就會
embedded google map pin 著，如果有多個地址就一起 pin in same map」, 「你可以用
system prompt drive agent 回覆的時候要滿足某種特別的格式」, 「Pi agent 就好」.)
**Nearby facilities (adaptive POIs)** (2026-12-28, 「Piweb 的地圖功能可不可以在瀏覽的附近載入各種設施？鐵路 飯店 旅遊景點 餐廳等等資訊…根據人類生活重要程度（或者資訊密集程度）決定放大到什麼程度顯示多少才不會太擠，做成 adaptive 的」): OpenFreeMap's `openmaptiles` vector tiles already carry `poi` (rail/ferry at z12–13; full facilities from z14+) and `aerodrome_label` (z8–14) inside the tiles the map already fetches, so nearby facilities cost zero extra network requests (`public/place-map-pois.js`). `tone()` appends invisible zero-opacity harvester layers (`ensurePoiHarvesterLayers()`) so MapLibre retains those source-layers, and `attachNearbyPois()` draws selected POIs onto a native WebGL symbol layer (`piweb-poi-layer`) with high-DPI category-coloured badges (rounded squares for transit, circles for landmarks, hotels, dining, shopping, parks, medical and civic; dark and light palettes) and crisp single-line haloed labels.

- **Importance tiers & noise filtering**: `classifyPoi()` ranks POIs into 5 tiers — Tier 1 transit (airports, rail/metro stations, ferry terminals, bus stations; multi-line same-name stations within 380 m deduplicated into one), Tier 2 major landmarks/museums/attractions/malls/department stores/universities/major hospitals & parks, Tier 3 hotels/ryokan/temples/shrines/theatres/supermarkets/libraries, Tier 4 restaurants/cafes/fast food/bakeries/convenience stores/pharmacies/post offices, Tier 5 bars/izakaya/specialty shops/bookstores/clinics/banks — discarding micro-noise (parking, bus stops, bollards, toilets, ATMs, offices, statues, unnamed nodes). Within each tier, multilingual names (`name:zh-Hant`, `name:en`, `name:zh`), non-indoor placement and OpenMapTiles `rank` break ties.
- **Density-adaptive zoom gating**: zoomed out (`z < 14`), only Tier 1 transit shows (stations/ferries from z11.5, airports from z9). From `z14+`, the viewport's geographic-normalized local POI density `D_geo` shifts the tier thresholds continuously (`[-0.70, +0.85]` zoom): hyper-dense urban centres (Shinjuku, Taipei Main) hold back restaurants until ~z15.9–16.2 while sparse scenic/rural areas (Hakone, Minxiong) surface hotels, attractions and restaurants by ~z14.5–15.0.
- **Zero-overlap placement**: candidates are placed greedily in priority order within a viewport-area budget (calmer for inline/Discord stills, richer full screen), reserving protected zones around the reply's own numbered pins and map chrome, trying right-of-icon then left-of-icon label placement, with stability hysteresis while panning.
- **Tap to inspect (like a map pin)**: tapping any nearby POI on the full-screen map (or on a live inline map, which opens full screen at the current camera directly onto that POI) pops a pressed 2D teardrop pin (`28×36`, `1.2×`, category-tinted with its white icon in the head, dimming the reply's numbered pins), switches the bottom frosted card to that POI (`‹` back button, category badge, name, address/kind, Google Maps tap, 44px directions arrow), shows an immediate compact card over the pin head (`-INFO_LIFT`) while smoothly easing pin and card to the middle (`bringInSight`), and queries `/api/place-info` using the nearest city + quarter from OpenFreeMap's `place` layer (falling back to city alone, and appending `駅` for Japanese rail stations) to upgrade in place to the full Google Maps + Tabelog `placeInfoCard()`. Tapping `‹`, empty map, or a reply pin restores the reply pins and cards strip. `test/place-map-pois.test.ts`, `test/e2e/place-map-pois.spec.ts`.

`test/e2e/place-map.spec.ts`, `test/place-info.test.ts`, `test/pi-reply-format-extension.test.ts`.

## Links in the Home Screen app

「每次點開連接都不知道怎麼返回piweb」 (2026-11-30). Installed on the Home
Screen, piweb has no tabs and no back button: a link handed to iOS opened over
it, and nothing said how to come back. In the Home Screen app (`display-mode:
standalone` or `navigator.standalone`) a link to another site opens in piweb's
own viewer (`public/link-viewer.js`), a modal `<dialog>` over everything (the
full-screen map too), and ✕ comes back to the chat exactly where it was.

- **What opens there.** A transcript link still copies on tap; the toast's Open
  opens the viewer. Links in Dashboard panes, Subagents, BTW and the map's
  Google card (網站) open it directly. Same-origin links, Settings' sign-in
  links, and links that open their site's own app on a phone (Google Maps and
  Google's reviews, YouTube, Facebook, Instagram, Threads, X, LINE, Spotify,
  the App Store, Apple Maps) go where they went before. In a browser tab every
  link opens a new tab as before: there the tab is the way back.
- **The bar.** One row on `--bg-alt` with a hairline: ‹ (only after following a
  link inside the page), the page's title over its site (12px `--text-dim`),
  ↗ (opens the page in the browser) and ✕. Each is a borderless 44px target.
  The title is focused on open, not a button (see Scope and foundations).
- **What it shows.** The web tier (`GET /api/link-view`, `src/web/link-view.ts`)
  fetches the link and says:
  - *frame*: the site lets other pages show it (no X-Frame-Options or CSP
    `frame-ancestors` refusing): the site itself, in a sandboxed frame that
    cannot navigate piweb away. It starts loading hidden at the tap while the
    answer comes, so the answer costs no time; a 2px accent line runs under the
    bar until it has loaded.
  - *page*: it refuses frames, but its page reads without scripts (200+
    characters of text; not a bot check): that page as the server fetched it,
    scripts, frames and refreshes taken out, links pointed back at the viewer,
    lazy pictures given their real address, in a frame that runs no script.
    A link tapped in it opens in the viewer and ‹ goes back.
  - *away*: neither (an app's shell, a login wall, a file): the page's picture,
    title, site and description, 「這個網站不能在 piweb 裡打開，要用瀏覽器看。」
    and 在瀏覽器開啟 (accent text, 44px).
  - The server not answering in 10 s: the site as the frame shows it, else
    「piweb 連不到這個網站，可以用瀏覽器試試。」 and 在瀏覽器開啟.
- **Closing.** ✕, Escape, or Android's Back. Opening fades and grows from 97%
  over 200ms; reduced motion opens at once and the loading line stands still.
- The server only fetches the public internet: every address a name resolves
  to is checked at every redirect; loopback, private, link-local and
  Tailscale addresses and ports other than 80/443 are refused (*away*).

Verified by `test/e2e/link-viewer.spec.ts` (Chromium and WebKit) and the
map card case in `test/e2e/place-map.spec.ts`; `test/link-view.test.ts`.

## Render-first replies

Live assistant/thinking replies use a reply-only React 19 island backed by
**`@lobehub/streamdown@1.4.0`**, not Vercel Streamdown. Use upstream's balanced
smoothing, character reveal and 180ms fade without a piweb animation overlay.
There are no piweb Highlight ranges, geometric masks, duplicate surfaces or
custom pacing. The package owns CommonMark parsing and incomplete-tail repair;
`remark-gfm`, `remark-math` and `rehype-katex` provide tables/tasks/math.
`remark-cjk-friendly` (plus its GFM strikethrough twin) relaxes the flanking
rule so `**品質：**perplexity` bolds the label: plain CommonMark leaves `**`
literal when the closer sits between full-width punctuation and a letter.
Existing highlighting, Mermaid controls, media/lightbox delegation and palette
remain leaf integrations. Fading controls are inert until their upstream fades
finish; selection excludes still-fading character spans, not readable prefixes.
Compatible EOF keeps the same React root/body and Streamdown instance. Upstream
may coalesce its temporary character spans; individual Text-node identity is
not a contract. Static assistant/thinking history and reduced motion use the
package's non-animated `CachedMarkdown`. User messages and other notices retain
the existing renderer. Late asset resize callbacks recheck reader ownership;
Send/scroll/attachment workflows are not converted to React.
This intentionally replaces the live parser instead of attempting another repair
to the old indented-fence scanner. Its legacy pure exports remain for compatibility,
not production reply parsing. New-parser tests and visual approval do not clear
the historical failed publication review. A document-context adapter preserves
blank-line display math and cross-block reference definitions through progressive
rendering and connected EOF; focused regressions verify agreement with history.
Cross-block footnotes and exhaustive nested constructs remain uncertified, and
the legacy animation E2E suite has not been fully migrated. Validation is not deployment approval,
GPT implementation parity, model TPS or physical-device/GPU-FPS proof.

Final replies reuse their compatible partial DOM rather than briefly duplicating
it, and expanded thinking stays expanded. Historical text does not replay; reduced
motion shows ready content immediately. Native EOF keeps the preview visible until
atomic durable delivery hands off its body; cancellation still clears it.
Settings → General → **自動捲動** defaults OFF, persists per browser, and uses a
54px outline-icon switch row with the existing capsule styling. OFF cancels
composer locks and disables browser scroll anchoring and automatic reply/asset
following; manual scrolling and Jump to present remain available. Normal Send is
explicit navigation: match the saved user event ID, align the question's outer row
with the transcript's clipping edge (rounding upward for fractional pixels), and
reserve the remaining visible turn through a blank block after the rows (the
transcript's `::after`, not padding: a box is never shorter than its padding). The
row's own padding keeps its contents inset; no part of the previous turn remains
visible above it. Send uses a cancellable 360ms cubic ease-in-out real-scroll
animation, not a translated clone. **With the keyboard up, Send is one upward motion
while the keyboard goes down** (iPhone 2026-11-11; it used to slide the history down
with the keyboard, pause, then scroll back up): from the tap until the prompt's row
arrives the history stays where the reader left it (the reservation holds that place
through the composer shrinking and the room the keyboard is about to free), and the
motion starts two layout frames after the row, without waiting for the keyboard.
Viewport changes do not pause or restart it; content above the prompt resizing shifts
its path with it. Jump to present stays hidden while it runs (the blank reserved
under the prompt is not "away"; it used to flash up for the whole motion).
Automatic reply-follow cannot compete during the transition.
Reduced motion places the prompt in one step as soon as its row is known; composer
refocus/reader gestures cancel the motion. Covered by deterministic Chromium
boundary tests, not physical Safari proof.
Typing alone does not move it. Replies fill that space without pushing OFF readers;
ON follows overflowing replies only while at the tail. Short replies retain blank
space; no per-message spacers accumulate. New sends replace the active anchor;
reader gestures release re-pinning and navigation/manual Jump removes reservation.
The reservation is sized for the viewport the prompt was held in: once released,
a taller viewport (full-screen reading, the keyboard going away) does not grow it
(it still grows when the reply shrinks, a disclosure folding, so nothing moves).
This applies to the main and Life transcripts; slash commands/BTW are excluded.
The existing palette and composer/viewer controls are unchanged. See
[render-first reply reveal](docs/render-reveal.md) for software architecture,
component/state ownership, the live-to-final workflow, buffering and evidence limits.

## Tables

A reply's table keeps its in-transcript form (13.5px, cells on one line,
scrolling sideways inside `.table-wrap`). It is drawn as a sheet, not a grid:
a rounded frame (`--radius`, 1px `--border`), hairline rules between rows and
none between columns (12px cell padding keeps them apart), tabular figures,
and a header row on a faint tint (5% of `--text`) in a quieter 12.5px
`--text-2`, so the rows read first. A command in a cell stays in one piece
(no break after its hyphen). The full-screen copy sits on `--bg` above the
card, with roomier rows (9px/10px, line height 1.45); there a value may wrap
so one long command does not starve the other columns, and the bar above it
is the card's own colour with a hairline, not a grey band. A tap on it opens it full screen in
the same pan/zoom viewer as Mermaid (`openTableViewer()` in
`public/markdown.js`): a copy, first shrunk to the viewer's width so every
column is in view (never below half size; a wider table pans), placed at its
top left. Pinch, pan, double-tap, the zoom buttons and Reset (back to that
first view) work as for diagrams; close with ×, the backdrop or Escape. Unlike
the always-dark Mermaid figure, the table viewer follows the light/dark
appearance. A link in a cell keeps its own tap (copy, with Open), a sideways swipe still
scrolls the table, and selecting its text (long press, or a mouse drag) is not
a tap. Same in Dashboard panes. How it moves is "Viewer motion" below.

## Viewer motion

The full-screen table and Mermaid viewer (`zoomViewer()` in `public/markdown.js`,
physics in `public/viewer-physics.js`) moves like a native photo viewer: what
you tap grows out of its place, a throw keeps going, edges give and pull back.
The user asked for "120fps + 物理慣性" after a recording (2026-10-31) showed it
cutting in and out with no motion and stopping dead under the finger.

- **How it runs at the display's rate.** While a finger is down the stage
  follows it 1:1, one `transform` write per touch event and nothing else (no
  layout reads, no CSS transition). Every motion after the finger lifts is
  computed up front as a function of time and played as Web Animations
  keyframes on `transform` (the card also on `opacity`), one keyframe per
  120Hz frame (`FRAME_MS` = 8.33ms), `easing: linear`. The browser runs those
  on its compositor at the screen's refresh rate (120Hz on ProMotion), and a
  long task on the main thread cannot stall them. No `requestAnimationFrame`
  loops: those are held to the page's frame rate. A finger landing mid-motion
  reads the position from the animation's `currentTime` and the motion's own
  function, never from `getComputedStyle`, and the stage stops exactly there.
- **Open.** The content (the table copy, the diagram) flies from the figure's
  visible part in the reply (scaled to its width) to its first view, on a
  slightly underdamped spring (`bouncyProgress`, ω 0.024/ms, ζ 0.8: about 1.5%
  overshoot, settled in ~360ms). The card around it grows from 94% about the
  figure's centre on the same spring and fades in over 120ms; the dimmed
  backdrop fades in over 240ms. A figure scrolled off screen: the card grows
  from 94% at the centre and the content starts in place.
- **Close** (×, backdrop, Escape). The reverse on a critically damped spring
  (ω 0.03/ms, ~300ms): the content flies back onto the figure from wherever it
  was panned or zoomed, the card shrinks to 94% and fades out as the content
  lands (from 55% to 95% of the way), the backdrop fades with it. It takes no
  taps on the way out.
- **Pan.** A throw keeps its speed (the last 100ms of movement; none if the
  finger held still 80ms before lifting; capped at 8px/ms) and slows by
  UIScrollView's normal rate, 0.998 per ms, stopping once under half a pixel
  is left. Reaching an edge it runs on past it and springs back onto it
  (critically damped, ω 0.02/ms).
- **Edges.** The content always covers the viewer when larger than it, and has
  exactly one place to rest along an axis where it fits: a table at the top
  and centred across, a diagram centred. Dragged past that, it gives way like a
  rubber band (iOS's `(1 − 1/(x·0.55/d + 1))·d`, d = the viewer's size), and
  coming back the finger is 1:1 again. Released past an edge, it springs back,
  with the throw.
- **Zoom.** Pinch between 0.2× and 6×; past a limit it gives way less and less
  (`limit · (raw/limit)^0.3`) and springs back to the limit about the fingers
  on release. Lifting one finger of two pans on from there. The zoom buttons
  (1.3× about the centre), double tap (2.2× about the tap, or back to the first
  view) and Reset move on a critically damped spring (ω 0.02/ms). Scale moves
  evenly in ratio and the content point the two views share stays put, so a
  zoom grows from where it is aimed (`viewBetween`). Every zoom ends inside the
  edges.
- **Reduced motion.** Opens and closes at once, a throw does not glide, zooms
  jump; the finger-following drag stays.
- **State hooks.** `data-motion` on `#mermaid-modal` is `opening` or `closing`
  while the card moves, and on `.mm-modal-stage` is `moving` while a glide or
  spring plays; both absent at rest. Tests wait on them before measuring.

Verified by `test/viewer-physics.test.ts` (glide distance and steady slowing,
the edge bounce, rubber band and its inverse, springs, the zoom fixed point,
keyframe sampling, release speed) and `test/e2e/viewer-motion.spec.ts` (real
CDP touches, every frame sampled: the opening starts over the reply's table and
grows without a jumped frame; keyframes on transform/opacity only, one per
120Hz frame; a throw gliding on and slowing inside the table; the rubber band
and spring back; a fitted table springing back to the top; closing back into
the table; a finger catching a glide; a pinch past 6×; reduced motion; frames
in both themes). Headless Chromium draws at 60Hz, so the 120Hz rate itself is
not measured there.

## Scrolling at the display's rate

Every list and transcript scrolls on the browser's compositor, at the screen's
own rate (120Hz on ProMotion), whatever the main thread is doing. So no
non-passive `touchstart`, `touchmove` or `wheel` listener goes on `window`,
`document`, `body` or anything above a scroller that does not need it: a
browser must run such a listener before it may scroll the touch, and a
streaming reply keeps the main thread busy. A gesture that must claim its touch
(`preventDefault`) listens on the element the touch starts in (a touch's moves
go there): the edge drags on `.main` and the scrim, the text selection on its
transcript and handles. The drawer's listener is passive and its sideways drag
needs no claim, as it has `touch-action: pan-y pinch-zoom`. A periodic refresh
leaves unchanged rows alone: the 5s session poll rebuilds the list only when
what it shows changed, and otherwise only refreshes the rows' hints. The user
reported "Session list scroll has no 120fps" (2026-11-03): six window listeners
from the text selection and two document ones from the edge drags held the
list. `test/e2e/session-list-scroll.spec.ts` checks the listeners, the
gestures and the poll.

## Full-screen reading

A tap on the chat's transcript gives the conversation the whole screen
(`public/session-fullscreen.js`, `.session-fullscreen` in `app.css`); another
tap brings everything back, and so does Escape. There is no button for it: the
tap is the gesture, as in a reader.

- **What goes**: the header, the pinned prompt, the search bar, the typing line
  with BTW ›, the chips and the composer (its draft, quote and attachments are
  kept). "Jump to present" stays, at the foot. The status bar keeps a `--bg`
  band (`safe-area-inset-top`) so text never runs under the clock, and the last
  line clears the home indicator.
- **Nothing under the finger moves.** Going full screen, the header and the
  composer turn into overlays, the transcript grows under them and its scroll
  offset is corrected in the same frame; then they slide off (header up,
  composer down, 140ms ease-in, the exit curve), uncovering more of it. Coming
  back they slide in over the transcript (220ms `cubic-bezier(.2,.8,.2,1)`) and
  the layout returns only once they cover its edges. A transcript at its newest
  message stays at its newest message instead: its last line rides down and up
  with the composer (not while a just-sent prompt is still held at the top;
  the tap that enters full screen releases it, so a turn that merely still
  exists does not count). Going full screen adds no blank under the newest
  message: the prompt turn's reserved space keeps to the chat's height (iPhone
  recording 2026-10-31: a band where the composer had been;
  `test/e2e/fullscreen-after-send.spec.ts`).
- **What is a tap**: a touch tap only (a mouse click selects or deselects).
  Anything with its own tap keeps it — links (copy), code (copy), tables
  (viewer), images, media, tool cards, buttons — and so do a long-press
  selection and the touch that ends one. A scroll, and a tap while typing in
  the composer, are not taps. A tap while the chrome is still moving is
  ignored, so a double tap is not two.
- The main chat and Life; not the BTW view or Dashboard panes. Switching
  sessions leaves full screen. Reduced motion switches at once.
- With voice input on, the draft floats over the lower corner meanwhile: see
  "Voice input: the draft in full-screen reading".
- Messages get their hover tint only with a real hover (`@media (hover:
  hover)`): iOS left it on the last tapped message.

## Pinned prompt

While reading a turn whose prompt has scrolled away, that prompt is pinned to
the top of the transcript, directly under the header (`public/prompt-pin.js`).

- **Which prompt**: the last user message whose first line of text is above
  the transcript's top edge, so it follows the reader turn by turn. Not its row
  edge: a just-sent prompt is placed flush with the edge (`prompt-turn-scroll`)
  and must not be covered by its own pin. Slash-command
  echoes (`/claude-usage`, `/pi model …`; not `/until <goal>`) are not prompts
  and are skipped. Recomputed (at most once per animation frame) on scroll,
  resize, any change inside the transcript (subtree mutations, image `load`,
  `details` toggle, font loading): rows also move without a scroll while
  replies render, and a pin computed only on scroll went stale.
- **Sticky-header hand-off**: the next prompt's own row (its top edge) pushes the bar up and
  out of its clip once it comes within the bar's height (the bar's bottom edge
  rides on the row's top edge), so scrolling up a prompt settles back into its
  original place while the previous prompt is pushed back down into the pin.
  The new prompt's own bar does not pop in: it slides down from the edge as
  that prompt's text scrolls above it (bar bottom = how far the text has gone
  past), fully in once the text is a bar's height past. It is scroll-linked,
  not timed, so it reverses exactly when scrolling back. The shadow is dropped while pushed, and a fully pushed-out bar is inert.
  When that prompt is on an older page that is not loaded (a long tool loop
  fills the newest page), the latest user message before the oldest loaded
  event is fetched through `/events?before=` (up to 5×200 events), once per
  page boundary.
- **Folded (default)**: one line, the prompt's first non-empty line with an
  ellipsis, on the `--bg` surface with a bottom border; 44px tall. It overlays
  the transcript instead of pushing it, so appearing never moves the reading
  position.
- **Expanded**: a tap shows the whole prompt with its line breaks, up to
  `min(40dvh, 320px)` and scrolling inside beyond that; a second tap folds it.
  The bar is a `role="button"` div (Enter/Space too), not a `<button>`, because
  iOS does not scroll content inside a native button. Reaching another turn's
  prompt folds it again.
- **Long press** (folded): jumps back to where the turn began. The prompt's
  own row is scrolled to the top edge (rounded up, so no sliver of the pin is
  left over it, the same rounding as a just-sent prompt) and flashes like a
  search hit (`jump-target`). A prompt on an older page that is not loaded is
  loaded around first (`/events?around=`, its row at the top). The click a
  hold ends with is swallowed, so it does not also expand. Expanded, a hold
  on the prompt's text selects it (to copy) instead.
- Pressed, the translucent `--bg-hover` tint is layered over `--bg`, never in
  place of it, so the transcript cannot show through a held bar. The clip sits
  on its own compositing layer (`translateZ(0)`) for iOS momentum scrolling.
- Hidden in the BTW view; it belongs to the main transcript.

## BTW side conversation

BTW reuses the main shell and the single composer; only the transcript and a
slim header change. Keyboard/screen-reader users get the same actions as touch.

- **Header (52px, directly under the topbar)**: same `--bg` surface and bottom
  border as the topbar — no `--bg-alt` slab. Left: `‹` back icon (回主對話).
  Centre: “BTW 側聊” at 15px/650 and one 12px `--text-2` status line with
  ellipsis (主對話執行中 · 不會加入主對話 / BTW 回答中… / 清除中… /
  不會加入主對話); a 6px accent dot marks live work. Right: trash icon
  (清除 BTW, with confirmation). Both actions are borderless 44×44px icon
  buttons with accessible names and tooltips; no boxed text buttons.
- **Typing line wording**: “pi is working…” while the agent works; “等待背景命令…”
  once its reply is in and only background commands it started keep the turn
  open (Claude Code / AGY). Same line, same dots, in the chat and in Dashboard panes.
- **Main view**: no recipient row. A quiet 12px “BTW ›” link sits at the right
  end of the typing line, directly above the composer, whenever the session can
  use BTW (Pi, Claude Code and AGY models; not Life or a read-only preview); it reads “BTW 回答中 ›” while a side answer
  is pending. Either opens BTW. In the BTW view the same spot reads “‹ 主對話”
  and returns to the main transcript, mirroring the header's back icon.
  The row stays 25px so it can share the typing line, but the link's touch
  target is 44px tall (`::after`). A touch switches on `pointerup` (≤10px of
  movement) and the click synthesized after it is ignored, because iOS Safari
  can withhold that click; the label is only rewritten when it changes, so a
  tap is never followed by a content change under the finger.
  The visually hidden `#btw-context-label` keeps the polite live announcement.
- **Composer**: placeholder “問 BTW…”; the isolation note lives in the header.
- **Coming back**: each view keeps its own place. A view left at its newest
  message comes back at its newest message, including what arrived while the
  other view was in front (never under “Jump to present”); one scrolled up to
  read comes back where it was.
- **Motion**: horizontal `translateX` only, no rebound. Enter BTW 220ms and
  return 140ms ease-in; a committed drag settles from the finger over 120–280ms
  with `cubic-bezier(.2,.8,.2,1)`. Drag commits at 28% of the width or by the
  same flick rule as Subagents (≥60px, ≥0.5px/ms, 180ms projection, velocity
  expires after 100ms). Reduced motion skips automatic animation.

## Settings layout

Every Settings section is one `.settings-group` (rounded `--bg-alt` card,
`--border` lines between rows), never a stack of separate cards. A row is
54px+: a 22px `--text-dim` outline icon, the label, and at the end a value, a
switch, a chevron or one borderless accent text action. Values are plain
`--text-dim` text (Appearance's Dark mode, the 熱門關鍵字 and 預設 thinking
selects, the refresh seconds), never a box inside the group; a select's chosen
value is right-aligned so values in one group end in the same column. A URL, or a model name (預設模型), too long for the row's end goes on a second
line under the label (`.settings-field`: 16px, `--text-dim`, no border, a select's value read from the start). Tapping
the row edits the value and the row takes the `--bg-hover` fill while it does.
Subscriptions are rows too: the provider glyph in the icon's place, the name
over its 12px status, Connect/Cancel/Disconnect at the end; the sign-in panel
opens inside the group under its row. Its actions (Open …, Submit) are
borderless accent text and the device code is large plain monospace text; only
the paste field keeps a box, being something to type into. Hover fills apply
under `@media (hover: hover)` only, since iOS keeps `:hover` on the last
tapped button. iPhone, 2026-11-01: separate bordered cards with boxed logos, a
boxed URL input inside a row, and a filled Disconnect were called ugly.

## Settings motion

Settings (`#settings-dialog`) is a pushed page on a phone and a centred card
from 700px up. All of its motion lives in `public/settings-motion.js` (Web
Animations API), not CSS keyframes, because a native `<dialog>` disappears the
moment `close()` runs; the exit has to finish before the dialog closes.
It follows the same motion language as Subagents and BTW.

| Action                                | Phone (< 700px)                                                                    | Card (≥ 700px)                                                           |
| ------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Open (drawer → Settings)              | Page enters from the right, `translateX(100%)→0`, 220ms `cubic-bezier(.2,.8,.2,1)` | Fades and lifts in from `translateY(10px) scale(.985)`, 220ms same curve |
| Close button, Escape, backdrop click  | Page exits to the right, 140ms `ease-in`, then `dialog.close()`                    | Fades and drops back out, 140ms `ease-in`                                |
| Right drag on the page                | Page follows the finger; release commits or settles back                           | No drag                                                                  |
| Logout, Preview from Recently deleted | Closes immediately (programmatic, not animated)                                    | Same                                                                     |
| Back from Recently deleted            | Settings is already underneath; no second entrance                                 | Same                                                                     |

- **Backdrop.** The 58% black dimming fades with the page (WAAPI on
  `::backdrop`, 220ms ease-out in / 140ms ease-in out). During a drag
  `--settings-reveal` (0→1 by distance / width) lightens it so the chat shows
  through; browsers that cannot animate `::backdrop` just show/hide it.
- **One surface moves at a time.** Opening from the drawer leaves the drawer
  still under the entering page and closes it only once Settings fully covers
  it (`settingsMotion.open()` resolves), so the drawer never slides left while
  Settings slides in from the right.
- **Interrupts.** Reopening during an exit picks the page up from its current
  offset (duration scaled to the distance left). A close during the entrance
  starts from where the page is. Every animation carries an epoch so a stale
  `finished` never closes or resets a newer state. The dialog is `inert` while
  it is leaving or settling.
- **Drag.** The Subagents rules: 12px of rightward movement that is 1.5× the
  vertical distance locks the drag (a clear rightward first move is claimed
  even below 12px so iOS cannot latch scrolling); vertical-first movement over
  12px is left to scrolling. The page tracks the finger 1:1, clamped to its
  width. Release commits at 28% of the width, or a ≥60px flick at ≥0.5px/ms
  whose 180ms projection reaches 28% (velocity expires after 100ms; reversing
  faster than −0.2px/ms never commits). Release settles from the finger over
  120–280ms with `cubic-bezier(.2,.8,.2,1)`. Settings rows are buttons and form
  most of the page, so they stay part of the drag surface (a drag never fires
  their tap); links, inputs, selects, the device code and horizontally
  scrollable content keep their own gestures. Multi-touch or `touchcancel`
  settles back.
- **Reduced motion.** `prefers-reduced-motion: reduce` opens and closes with no
  animation and settles a release instantly; the finger-following drag stays.
- **State hook.** `data-motion` on the dialog is `opening`, `dragging`,
  `settling` or `closing` while something moves, and absent at rest; tests and
  styles (`will-change`) key off it.
- **Not yet covered.** The Recently deleted sub-page still uses its older CSS
  entrance (`trash-page-enter`, 240ms) and closes without an exit.

Verified by `test/e2e/settings-motion.spec.ts`: a frozen mid-entrance frame,
close/Escape exits, a held drag at 130px then release closing, a short drag
settling back without toggling the row under the finger, vertical movement not
moving the page, reduced motion and the desktop card fade.

## Settings: subscriptions

Settings → Subscriptions has one card each for ChatGPT Plus / Pro (device code),
Claude Pro / Max and Antigravity (open a link, paste the code back). The card's
single action reads Connect, Cancel or Disconnect, a borderless accent text button
(transparent, hover fill, 44px tall, like Recently deleted's Select; see "Settings
layout" for the rows); status sits under the name
and errors show under the code field in the error colour, never as a toast. The
code or link panel scrolls into view when it opens.

- Claude signs in through Anthropic's own code page, not pi's localhost redirect,
  which never loads on a phone.
- The Claude card reads Connected when the host's Claude Code is signed in, since
  `claude-code/*` sessions run on it. Disconnect refuses to sign the host's Claude
  Code out and says where to do it instead.
- A mistyped or expired code, a pasted link, a declined consent, rate limits and
  network failures keep the sign-in waiting with the reason under the field (at
  most 5 tries); fatal problems end it with a specific, secret-free message.
- A worker that never claims the job shows "The host worker is not answering".

Flow, storage and error classes: [subscription sign-in](docs/subscription-sign-in.md).

## Usage reports

`/claude-usage`, `/gpt-usage` and `/agy-usage` replies are a card inside the
usual open notice, not the worker's monospace text (`public/usage-report.js`,
`.usage-*` in `public/app.css`). The worker still writes that text, which
Discord shows and history keeps; the page reads it back, so old reports draw
the same way.

- The summary names the report (`ⓘ Claude Code 用量`, `ChatGPT/Codex 用量`,
  `Antigravity 用量`), not the command; the account note or plan sits under it
  in 12px `--text-dim`. agy's groups get a 13px/600 `--text-2` heading.
- One row per window: its name (15px, `--text-bright`; GPT's window length
  beside it in 12px), `已用 N%` on the right with the number in 15px/650
  tabular figures, a 5px rounded meter (`role="meter"`), and under it
  `剩 N%` and `MM/DD HH:MM 重置 · 還有 …` in 12px `--text-dim`. A disabled agy
  window shows its reason instead of a meter.
- The meter is the upload progress track's shape: `--border` track, `--accent`
  fill, `--danger` from 90 % used. No emoji lights, no `█░` text bars, no
  monospace box in a box. DESIGN.md has no warning colour, so the old orange
  middle step is gone; the fill's length already says how far along it is.
- The query time and cache note close the card under a `--border` rule; extra
  credits and limit warnings are 12px lines (a warning in the danger colour).
- Anything the parser does not read whole (an error, an unknown line, a format
  change) keeps the notice's plain text, so a reading is never hidden.

## Research: the sites being read

While `research` runs, the reader sees which sites it is reading, as one line
that drifts by under the tool call (owner, 2026-12-14: 「爬過的網站…飄過去…讓人家知道
他其實已經正在爬這麼多網站」). `public/research-sites.js`, `.research-sites*`
in `public/app.css`; the rows come from `researchSitesText()` in
`src/transport/web.ts`.

- **One line of count, one line of sites.** Count first
  (`🌐 讀網站 9/15 · 搜尋 3/4`, tabular figures, `--text-2`), then the site
  names in the order they were opened, separated by a faint `·`. A site still
  loading is `--text`; read is `--text-dim`; one that failed is struck through.
  12px like every other step line, inside the `.tool-progress` block (2px
  `--tool` rule at the left). No buttons, nothing to tap.
- **It never wraps and never widens the page.** A line too long for its width
  fades out over the last 32px at the right.
- **A watched run drifts.** While the run is watched and the line does not fit,
  it moves left at 110px a second in a loop (the names twice over, both ends
  fading over 24px), so every site passes by: about one name a second, slow
  enough to read. A new row carries on from where the last one was; it never
  jumps back to the start. A line that still fits stands where it is and its
  new names fade in from 14px to the right, 45ms apart. One Web Animation on
  `transform`, linear; nothing on the main thread per frame. A run that never
  ends stops drifting after 60s.
- **Only the newest row of a run is drawn.** Each row is the whole picture so
  far, so the line appears to update in place; earlier rows of the run are
  hidden by CSS (`:has(+ .research-sites)`), not removed.
- **Finished and history stand still.** The last row reads
  `🌐 讀了 14 個網站 · 4 個搜尋（1 個沒讀到）`, starts from the first site and
  stays under the call as the record. Rows loaded from history, and every row
  under `prefers-reduced-motion: reduce`, are drawn without motion.
- Not an `.event`: the running-tool clock reads the last `.event` row as
  "finished".

`test/e2e/research-sites.spec.ts` (390px, both themes, every frame of the drift).

## Multi-session tiling dashboard (tablet & desktop)

On viewports `>= 768px`, the **Dashboard** workspace (`public/session-dashboard.js`,
`public/session-dashboard.css`) tiles 1 to 12 concurrent sessions in a 2D split-tree
grid (`horizontal`, `vertical`, or auto-balanced `grid` such as `2×2`, `3×2`, `3×3`,
`4×3`) with independent live SSE streams and composers per pane. Only one composer is
shown at a time: a card in its own row at the bottom of the pane last tapped, framed in
`--accent` so the pane in use is obvious. A tap on another pane flies the card there in an
arc while both transcripts ease to their new height (the newest message rides up with
the card); nothing ever scrolls behind it. On a touch screen that tap also opens the
keyboard; a finger scroll moves nothing.

- **Settings → General → Dashboard** (on by default, per browser): the standard 54px
  outline-icon switch row (four-squares icon, `.settings-toggle`) after 自動捲動, with a
  footnote. Off removes every way in rather than greying it out: the drawer's Dashboard
  entry, the topbar button and each row's tile button are not rendered, rows are not
  draggable, and an open Dashboard gives way to the chat. The tiled layout is kept, so
  turning it back on restores the panes.
- **Header (52px, directly in `.main`)**: same `--bg` surface and `1px solid var(--border)`
  bottom border as the topbar and BTW header — no `--bg-alt` slab. Left: “Session Dashboard” at 15px/650
  and a 12px `--text-2` counter (`N 個並排視窗`). Centre-right: dark capsule layout
  switcher (`border-radius: 999px`) with selection ring (`border-color: var(--text)`)
  for **水平 / 垂直 / 網格**. Between the two, the drawer's host readings
  (`#dashboard-host-metrics`, `mountMetricsStrip()` in `public/system-metrics.js`,
  painted from the drawer's own request): each a 13px/600 value over its 11px
  `--text-2` label, the same wording as the drawer, after a 1px `--border` divider.
  Shown only as far as there is room: GPU, CPU, Power, NPU power, NPU, RAM, GPU
  temp, CPU temp in that order (the NPU moved up 2026-11-01: last, the iPad's header
  had no room for it), dropped from the end, never cut off; none (and no
  divider) when even GPU does not fit or no sensor answers, and not at all on a
  phone. A reading keeps the widest width it has had at this header width, so one
  gaining a digit cannot make the last reading blink every second. The right end
  grows as much as the readings do, so the switcher keeps its place midway
  between the title and the right edge. Display only: no tap. (User request,
  2026-10-31: "有餘裕的情況下把這個資訊顯示在這".) Right: borderless 44×44px outline-icon buttons for
  **均分視窗大小** (`#btn-dashboard-equalize`) and **清空並排** (`#btn-dashboard-clear`);
  no boxed text buttons or accent-filled primary actions.
- **Pane headers, full single-session parity & native positions**: `--bg` surface with
  `1px solid var(--border)` bottom border. Every tiled pane provides full single-session
  feature parity in the exact native locations:
  - **Top header bar**: inline session rename, model badge, Status (`ℹ️`), Usage (`📊`),
    Model selector (`🤖`), Thinking level selector (`💡` with active level dot), per-pane
    `⋯` overflow menu (Search in pane, New pi session, BTW side chat, Subagents, Media
    gallery, Split horizontal/vertical, Focus single session, Delete session), plus
    direct Split, Expand, and Close (`×`) borderless outline-icon buttons (`36×36px`).
  - **Under header**: per-pane search bar (`🔍`), per-pane BTW side-chat ownership card
    (`BTW 側聊 · 不會加入主對話` with `‹` back and trash clear), and per-pane `createPromptPin`
    sticky prompt bar.
  - **Above composer**: per-pane typing indicator row + `BTW ›` / `‹ 主對話` quick toggle
    link, slash-command autocomplete popup (`/pi …`), upload progress bar, `引用` quote
    reply preview bar (with `❝` quote buttons on every message and text-selection quote),
    image/multimedia attachment thumbnail preview strip with lightbox + image editor (`✎`),
    image compression toggle (`壓縮圖片`), and `createHotKeywords` quick-input chip bar.
- **A tapped pane grows to reading size** (user request, 2026-11-12: 點 window 的時候自己展開
  寬度 ≥ 80 字元，高度 ≥ 160; again 2026-11-25: 點擊視窗會自己放大（不是放到最大，就是大一點，至少80字元寬140字元高）): a tap on a pane's window (its transcript, not a header
  control or the card) or on its session-list row, when the card comes to it, grows it to
  an 80-column reply line (`80ch` in the reply font, measured with a hidden `.msg-text`
  probe) and 140px of transcript in sight between the pinned prompt bar and the card
  (`fitPaneForReading()`; the bar over the transcript's top and the card's full height,
  which a squeezed pane had cut, are taken out first), and to at least 1.5× its own
  height, but never past 60% of the stage (`FIT_GROW_FACTOR`, `FIT_MAX_STAGE_SHARE`).
  2026-11-15, from iPhone recordings of seven stacked panes: a tap there grew a pane by
  ~20px, because its neighbours sat at the 95px a splitter keeps; zooming it to the whole
  stage instead was rejected (不是放大到最大). So a tap is always a visible step, the others stay on screen,
  and for a reading fit they give room down to the smallest size their density's CSS
  allows (65px — a header strip — with six or more panes), not the splitter's 95px. The room comes
  from the nearest split level first, then outer ones, and no neighbour goes below that
  minimum (nested splits summed), so on a stage too small it grows as far as it
  can. A zoomed pane (放大此視窗) always shows its 縮回並排 button, even at phone width where
  the header otherwise moves it into ⋯. It animates like any re-tiling, and the card flies to where the pane ends up. The
  next pane tapped first gives the earlier one its old size back, so tapping around never
  ratchets the layout; once a splitter, preset or pinch changes the layout by hand, that
  layout is kept. A pane already that big, a zoomed pane or a lone pane changes nothing.
  `test/e2e/dashboard-reading-fit.spec.ts`.
- **Session list while tiled**: a tap on a session row does not leave the Dashboard. The
  session joins the tiles (or keeps its place if already there), takes the input card
  (focused for a mouse, no keyboard on touch), and its pane flashes (`pane-locating`: an
  `--accent` wash and inset ring that pulse twice over 1.1s; reduced motion shows the
  frame only). Life still opens on its own.
- **Zoom inside the Dashboard**: the pane's expand button (`.pane-expand-btn`, or 放大此視窗
  in its `⋯` menu) or a double click / double tap on the header's bare space (not the name,
  which renames, nor a button) blows the pane up to the whole stage; the same again, or
  any re-tiling, adding or moving of panes, puts it back. The other panes are hidden, not
  closed: their streams keep running and their scroll comes back. Both directions are a
  FLIP transform on a spring (`solveSpringProgress(t, 0.6, 16)`, 620ms) that overshoots a
  little and settles; mid-flight the pane is drawn above its neighbours with a shadow.
  The button swaps to a collapse icon (`aria-pressed="true"`, 縮回並排) while zoomed.
  Two releases on the header within 350ms and 24px count as a double tap; a release
  that ends a header drag never does. Zoom needs at least two panes. Leaving the
  Dashboard unzooms instantly. Because groups clip their children (`overflow: hidden`,
  `translateZ(0)`), zoom is not a fixed overlay: panes and groups off the zoomed pane's
  path get `display: none` (`.has-zoom`, `.zoom-path`), and only during the flight do
  the path's groups stop clipping (`.zoom-moving`). In a pane under 460px wide the
  expand button folds into `⋯`, so a double tap is the quick way there.
- **Two-finger pane drag (touch)**: two fingers anywhere on a pane drag it like its header,
  with the same ghost and 5-way drop zones, from the pair's midpoint. It uses touch events
  with a cancelled `touchmove` so iOS does not turn the gesture into a scroll or a pinch.
  Both fingers must land on the same pane and at least two panes must be tiled. The first
  clear movement decides: the midpoint moving 10px (more than the fingers' spread changed)
  is a drag, the spread changing 14px (more than the midpoint moved) is a pinch. Lifting a
  finger drops; `touchcancel`, or a `touchmove` the browser will not let us cancel,
  abandons it. A second finger also cancels a pending long-press selection.
- **Pinch a pane (touch)**: the pane moves along a ladder of sizes, one step per gesture.
  A step multiplies its area by 1.7, shared out over every level of the split tree where it
  has neighbours (so in a grid it grows on both axes), each share kept between its own
  minimum size and what leaves every neighbour its minimum, at most 80%. The steps are not
  a fixed count: going up, a step that would cover 60% or more of the stage is the zoom
  instead (**fills the stage**, as the expand button), so a 2×2 grid has a step below,
  the tile, a step bigger and the whole stage, while two side-by-side panes go from the tile
  straight to the whole stage. Going down there is one step below the pane's own tile.
  Spreading past 1.18× the start spread goes a step up, past 2.1× straight to the zoom;
  pinching below 0.85× goes a step down, below 0.6× from above the tile straight back to it.
  The ratio counts from at least 100px, so fingers set down close together need a real
  spread. While the fingers are down the pane follows them (scale with the spread, move with
  the midpoint, rubber past the stage size), drawn over its neighbours, and a dashed outline
  without the drop wash shows where it lands with a label (放大一點 / 縮小一點 / 放到最大 /
  縮回並排 / 縮回原本大小 / 放回原本大小). On release it springs from where the fingers left it
  to that place; a spread too small to change anything springs back. A step is saved like a
  splitter change; the layout it steps from is kept in memory, so stepping back to the tile
  restores those weights exactly until anything else resizes the layout. Header taps within
  400ms of a two-finger gesture are its fingers lifting, not a double tap.
- **Splitter drags stay light in WebKit (120fps side to side)**: nothing in a pane is a
  CSS container. A container makes WebKit restyle its whole subtree on every size change;
  with nine long panes a splitter step took 73ms and the drag froze on the iPad
  (2026-10-25). The size steps are classes set by a `ResizeObserver` on each pane, its
  header and its dock (`.pane-short`, `.pane-w460`/`300`/`220`/`170` from the header's
  content width, `.pane-w240` from the dock's), so styles change only when a step is
  crossed; a narrow pane's `⋯` menu gets `.is-narrow` when it opens. While a splitter
  changes widths every transcript keeps the width it had (clipped, or with room to
  spare), so a step is 2–3ms of layout in WebKit (1ms for heights). On release each
  transcript eases to its new width alongside the 440ms bounce (cubic ease-out), so the
  text flows into its new lines instead of jumping; a transcript at the bottom stays
  there, and one scrolled up keeps the line at the top of its view at the same height
  while the text rewraps around it. Reduced motion rewraps at once. Hiding or showing
  the docked session list slides it out or in (260ms `cubic-bezier(.2,.8,.2,1)`, its
  `margin-left`), the panes widening or narrowing with it; their text holds its width
  during the slide and flows into the new one after (360ms), as after a splitter drag. During the drag one cover over the grid
  (`.resizing-active::after`) keeps taps and selection off the panes; inherited
  `pointer-events`/`user-select` on the panes restyled every transcript node at the
  start and end of each drag (65ms / 80ms).
- **Busy panes**: a running session shows a 13px spinner before its name and a 2px
  `--accent` light bar along the header's foot (`.pane-busy`; a still bar under reduced
  motion), so a busy pane is visible without opening the session list.
- **Unread panes**: the session list's three states, in the header before the name:
  spinner (working), the list's 9px `--tool` green dot (`.unread-dot`, `.pane-unread`:
  finished, not looked at on this device), neither (idle and read). Only the pane
  holding the input card counts as read when a reply lands, like the open chat; any
  other pane keeps its dot, across a reload too, until it is tapped (the card comes)
  or its transcript is scrolled or touched (the card stays). Same `piweb.seen` marks
  as the list, so its row clears with the pane. A reply that arrives while the app is
  in the background is read when the app is back on screen.
- **Selecting text in a pane** quotes it at once, as in the chat (see "Text selection
  and quoting"); a narrow pane keeps `⋯` in its header and folds Status, Usage, split and
  expand into that menu (at ≤460px; at ≤300px Model too).
- **Drag-and-swap & directional drop zones**: dragging a session from the sidebar or
  dragging any pane header over another pane highlights a 5-way drop target:
  dropping in the center (`20%..80%`) swaps the two panes in-place (`⇄ 交換視窗順序` for existing panes,
  or `➕ 加入此視窗旁` when dragged from sidebar), while dropping near the left/right/top/bottom edge splits along that axis
  (`← 水平並排（左側）`, `→ 水平並排（右側）`, `↑ 垂直並排（上方）`, `↓ 垂直並排（下方）`). Active dragging promotes pointer capture
  (`setPointerCapture`), isolates underlying panes and session list (`dashboard-pointer-dragging` with `pointer-events: none; overflow: hidden !important; touch-action: none !important`),
  enforces `touch-action: none` on `.session-item` to eliminate native scroll competition, and freezes `sessionList.scrollTop` throughout the gesture so the drawer never scrolls while dragging cards over to the dashboard.
- **120Hz+ zero-lag splitters, 28–36px touch hit-zones & true 120Hz GPU compositor spring physics**:
  visual splitters stay slim (`10px` desktop, `12px` coarse pointer) with a visible
  iPadOS Split-View style pill handle (`40–44px`), while an invisible `::before`
  hit-target expands the draggable touch zone to `28px` (`36px` on `@media (pointer: coarse)`).
  Dragging `.dashboard-splitter` processes high-rate `getCoalescedEvents()` samples
  synchronously with `.resizing-active`. Releasing a horizontal or vertical splitter
  executes an analytical damped harmonic oscillator solver (`solveSpringProgress`, `stiffness = 420, damping = 10.5`,
  rubber-band cushion down to `28px`, 35–68px overshoot, 3-stage elastic rebound) compiling 36-point linear keyframes via Web Animations API (WAAPI),
  driving `scale3d` and `translate3d` purely on GPU compositor layers (`will-change: transform`, `translateZ(0)`) with zero layout reflows during the 440ms bounce.
  Message scrolling runs at 120Hz ProMotion with Apple quartic ease-out (`smoothScrollTo`). Pane moves, swaps, layout switches, and equalization
  animate via a multi-stage FLIP spring collision bounce (`animatePaneLayoutTransition`).
- **Auto-scroll to latest & iPadOS virtual keyboard stability**: activating Dashboard
  or hydrating a pane automatically scrolls every tiled pane to the latest message and
  re-pins after lazy media layout. Background `/api/sessions` polls skip DOM
  reconstruction when the session signature is unchanged, dynamic index/JID lookup in
  splitter callbacks prevents resized weights from snapping back on poll, toolbar/pane
  buttons prevent focus theft on `pointerdown`, and touch inputs keep `font-size: 16px`
  and the shell stays on the layout viewport (`.app` `100dvh`) for both single
  chat and Dashboard at rest. While the keyboard is up it is pinned to the
  visual viewport (`html.keyboard-shell`: fixed at `visualViewport.offsetTop`,
  `visualViewport.height`), because iOS pans the page and a full-height shell
  shows a blank band above the keyboard; a shell shrunk without following that
  pan floats the composer at the top. The iOS 26 standalone short-viewport gap
  (WebKit 301108) is fixed by the `display-mode: standalone` `html` min-height
  rule in `app.css`, not by remeasuring, rotating, or a `display:none` remount.
  Where that rule does not reach (the iPhone Duo held sideways, laid out 588
  instead of 669 tall with an ~81px blank band under the whole page,
  screenshots 2026-12-07), the Home Screen app remembers the tallest layout
  height it has had at each width and, laid out 30–140px shorter with no
  keyboard up, sets `html` min-height to it (`viewport-shell.js`). A stretch
  iOS has not answered with the full height 600ms later is undone, so the page
  never scrolls; a browser tab is never stretched.
- **Dashboard keyboard: only the card moves, once.** The panes keep their places and
  the active card rises straight to 6px above the keyboard, never past it and back
  (its unlifted place comes from the layout, not its sliding rect). A card that clears
  the keyboard inside its own pane leaves the pane's clipping alone; only one that
  must go over the pane above switches the pane to `.kb-lifted`, and the transcripts
  are then held where the reader was (iOS reset the transcript's scroll on that
  switch). The reader's place never moves when the keyboard opens or closes (iPhone
  recording 2026-11-26, 「這個會亂跳」; `test/e2e/dashboard-keyboard-reading.spec.ts`).

## Provider badges

The model tag beside a session's name (`.provider-badge`, 10px bold caps) is
coloured by where the model runs, and the label still carries the meaning
without colour: Claude coral, LOCAL green (this machine), AGY and GEM Google
blue (Google's servers), the Codex variants their own hues, anything unknown
the neutral `--bg-input` / `--border` / `--text-dim`. In the light theme a
coloured text on the white chip reads as grey at that size, so the common
tags (Claude, LOCAL, AGY/GEM) also take a tinted fill and a rim in their hue.
`test/e2e/provider-badge-colors.spec.ts` checks the three read apart in both
themes.

## Verification

```sh
PIWEB_E2E_PORT=4191 npx playwright test \
  test/e2e/subagents.spec.ts \
  test/e2e/subagents-reconnect.spec.ts \
  test/e2e/subagents-ux.spec.ts \
  test/e2e/session-dashboard.spec.ts \
  test/e2e/session-dashboard-split.spec.ts \
  test/e2e/session-dashboard-mobile.spec.ts \
  test/e2e/session-dashboard-zoom.spec.ts \
  test/e2e/session-dashboard-unread.spec.ts \
  test/e2e/viewer-motion.spec.ts \
  test/e2e/dashboard-host-metrics.spec.ts \
  test/e2e/table-fullscreen.spec.ts \
  test/e2e/text-selection.spec.ts \
  test/e2e/session-fullscreen.spec.ts \
  test/e2e/keyboard-send.spec.ts \
  test/e2e/iphone-viewport-shell.spec.ts \
  test/e2e/settings-motion.spec.ts \
  test/e2e/usage-report-card.spec.ts
```

`session-dashboard-unread.spec.ts` covers the pane states (running, unread, read), a
reply in the pane in use, reload, tap, scroll, a reply only the session poll knew of, and
screenshots in both themes.

`session-dashboard-zoom.spec.ts` covers the session-list tap (tile + flash, staying in
the Dashboard), the zoom spring both ways (a mid-flight transform, stage size, hidden
neighbours, `aria-pressed`, the tile restored), header double click, unzoom on a list
tap, and a two-finger drag swap sent as real CDP touch points.

The main regression uses CDP touch input, verifies live translation while held
(including an 800ms hold), touchcancel snap-back and both right-swipe return levels,
rejects short/left/vertical/code-area swipes, and retains button navigation and
session isolation coverage. Other specs cover reconnect paging, stable polling,
light/dark themes and reduced motion. These UI tests use controlled API fixtures;
they are not new real-inference lifecycle verification.

See [Multi-session tiling dashboard](docs/session-dashboard.md) for full architecture, GPU spring solver, touch drag isolation, per-pane parity, and verification matrix.
See [Subagents documentation](docs/subagents.md) for data, ownership and backend constraints.
Generated video and screenshots stay under ignored `artifacts/`.
