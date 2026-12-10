# Hot keywords

Standard sessions show up to ten chips above the composer: the words the user
typed most in the last 7 days. They are multi-select: a tap toggles a chip and
adds or removes its word in the message box (appended after any draft); nothing
is sent. A tap leaves the iPhone keyboard as it was — open stays open, closed
stays closed: the chip acts on `touchend` and cancels its default, so focus
never moves to the chip, and the box is never focused. A finger that moved
more than 10px is a sideways scroll of the row, not a tap. A chip is released when its word leaves the box — edited away, or the
box emptied by sending. More chips than fit scroll sideways in the same row.
Life keeps its own quick tags in that spot, and BTW hides the row.

## Command phrases (2026-12-10)

「Piweb 這邊有沒有 merge back to main 的功能？我看他少了一些」: "merge back to main"
had been sent 1–5 times a week since September, yet never showed, because the
chips are single words over a short window (by default one day). The row now
starts with up to three **command phrases**, the same in every window:

- 2–5 Latin words in a row, no punctuation between them, not beginning or
  ending with filler (`messagePhrases()` in `src/agent/hot-keywords.ts`);
- used in at least three messages over the last 30 days (`HOT_PHRASE_WINDOW_DAYS`,
  fixed: a habit, not the day's topic);
- leading a message or a line in at least half of those uses: what a command
  looks like. Topics that recur mid-sentence ("decode tps", "pi agent") stay out;
- of a phrase and a longer one holding it in at least 75% as many messages, the
  longer one (`merge back to main`, not `merge back`);
- most used first, ties alphabetical (`rankHotPhrases()`).

On the owner's month of prompts this gives `merge back to main` (10),
`deploy push` (7), `pull merge` (7). The worker publishes them as `phrases`
(`[{word, count}]`, `word` holding the phrase) with `phraseWindowDays: 30` in
the same file; the page puts them in front of the window's words (a chip's
tooltip says 30 天內), and a tap adds or removes the whole phrase, matched on
word boundaries like a Latin word. Chinese runs are left out: there the
segmenter mostly splits a word in two (回測 → 回 + 測), which is a separate
problem from phrases.

## How the ranking works

No language model. `src/agent/hot-keywords.ts` (pure, unit-tested):

1. Take the user messages of standard sessions from the last 7 days
   (`web_events`), drop slash commands and quoted text (`↪ 引用：「…」`).
2. Split into words with `Intl.Segmenter('zh-Hant', { granularity: 'word' })`
   (ICU's dictionary segmentation handles Chinese; no dependency).
3. Drop filler (a stop list of function words and chat filler tuned on the
   user's own prompts: 有沒有, 可以, 直接, 還是, the, please…), numbers, one-character
   Chinese words and English words under 3 letters.
4. Count each word once per message, keep words used in at least 2 messages,
   rank by count (ties alphabetical, so chips do not shuffle), take ten.

`src/worker/hot-keywords-job.ts` recounts whenever a web event was added
(checked every 30 s; a week of prompts takes ~35 ms) and publishes
`{generatedAt, windowDays, items:[{word, count}]}` to
`<WEB_MEDIA_DIR>/piweb-shared/hot-keywords.json` (atomic rename). The web tier
already serves that directory at `/media/` behind the same auth, so the feature
needs no web route and no image rebuild.

`public/hot-keywords.js` fetches the file when the page loads, every time it
becomes visible again (iOS suspends background tabs, so that is a reconnect),
and when the browser comes back online.

## Tests

- `test/hot-keywords.test.ts`: segmentation, filler/quote/command/number
  filtering, once-per-message counting, ranking, the ten-word cap.
- `test/e2e/hot-keywords.spec.ts`: chips above the composer, sideways scroll,
  multi-select add/remove, release on edit and on send, never sends by itself,
  hidden in Life, no empty row without a file, refetch on visibility.
