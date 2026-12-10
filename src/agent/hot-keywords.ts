/**
 * Hot keywords: the words the user typed most in standard sessions over the
 * last week, shown as multi-select chips above the composer. Pure counting —
 * no language model: `Intl.Segmenter` splits Chinese and English into words,
 * each message counts a word once, filler words are dropped.
 */

export const HOT_KEYWORD_COUNT = 10;
export const HOT_KEYWORD_WINDOW_DAYS = 1;
export const SUPPORTED_HOT_KEYWORD_WINDOWS = [1, 3, 7, 14, 30] as const;

// Function words and filler that rank high in any chat but say nothing about
// what the user works on. Tuned on the user's own month of prompts.
const STOP_WORDS = new Set(
  `的 了 是 我 你 他 她 它 嗎 吗 呢 吧 啊 喔 哦 嗯 在 有 和 跟 與 及 就 都 也 還 要 會 能 可以 可不可以
   一下 這個 那個 這 那 這樣 那樣 這些 那些 什麼 怎麼 怎樣 為什麼 幫 幫我 請 請問 看 看看 一個 一些
   現在 然後 如果 但是 可是 因為 所以 沒有 不是 不要 不 沒 好 好的 對 直接 還是 時候 就是 已經 應該
   需要 可能 一直 其實 還有 或是 或者 這邊 那邊 這裡 那裡 他們 我們 你們 自己 東西 為 把 被 讓 給 從
   到 用 去 來 做 說 想 知道 覺得 比較 一樣 多少 哪 哪裡 哪個 之後 之前 以後 以前 時間 問題 地方 部分
   方式 而且 並且 只 才 再 又 很 太 更 最 非常 真的 一定 先 後 中 上 下 裡 個 次 種 些 點 下來 起來
   出來 一次 兩個 三個 目前 剛剛 剛才 等等 之類 有沒有 他的 想要 我的 我要 我想 你有 另外 你的 一起
   不用 這次 是不是 能不能 要不要 看到 還沒 只有 所有 每個 之前的
   the a an to and or of for in on at is it its this that these those i you me my we our be been
   with do does did can could would should will please what how why when where which who are was
   were not no yes ok okay if then so but just also from as by about into there here have has had
   get got let make use using hello`.split(/\s+/u),
);

const words = new Intl.Segmenter('zh-Hant', { granularity: 'word' });
const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });
const graphemeLength = (value: string) => [...graphemes.segment(value)].length;

/** Quoted text ("↪ 引用：「…」") is someone else's words; leave it out. */
function ownText(content: string): string {
  return content.replace(/↪ 引用：「[\s\S]*?」\n?/gu, '').toLowerCase();
}

/** The distinct keywords of one message. */
export function messageKeywords(content: string): Set<string> {
  const text = ownText(content).trim();
  const found = new Set<string>();
  if (!text || text.startsWith('/')) return found;
  for (const part of words.segment(text)) {
    const word = part.segment;
    if (!part.isWordLike || STOP_WORDS.has(word) || /^\d+$/u.test(word)) continue;
    // English needs 3+ letters ("pi" and "ok" are noise); Chinese 2+ characters.
    if (/[a-z]/u.test(word) ? word.length < 3 : graphemeLength(word) < 2) continue;
    found.add(word);
  }
  return found;
}

export interface HotKeyword {
  word: string;
  /** Messages that used it. */
  count: number;
}

/** Top keywords by the number of messages using them (ties: alphabetical, for stable chips). */
export function rankHotKeywords(messages: string[], count = HOT_KEYWORD_COUNT): HotKeyword[] {
  const counts = new Map<string, number>();
  for (const message of messages) {
    for (const word of messageKeywords(message)) counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts]
    .filter(([, uses]) => uses >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, count)
    .map(([word, uses]) => ({ word, count: uses }));
}

/*
 * Command phrases: the few-word commands the user sends again and again,
 * shown as chips in front of the words. 2026-12-10: 「Piweb 這邊有沒有 merge back
 * to main 的功能？我看他少了一些」. "merge back to main" had been sent 1–5 times a
 * week since September, but the chips are single words over a short window, so
 * it never showed (only "merge", and only in the 30-day window).
 *
 * A phrase is 2–5 Latin words in a row (no punctuation between them) that does
 * not begin or end with filler, used in at least three messages over the last
 * 30 days — a habit, not the day's topic, so the window is fixed. It must lead
 * a message or a line in at least half of those uses: that is what a command
 * looks like, and it leaves out topics that recur mid-sentence ("decode tps",
 * "pi agent"). Of a phrase and a longer one holding it in nearly as many
 * messages, the longer one is kept ("merge back to main", not "merge back").
 */
export const HOT_PHRASE_WINDOW_DAYS = 30;
export const HOT_PHRASE_COUNT = 3;
const PHRASE_MIN_USES = 3;
const PHRASE_LONGEST = 5;
/** A longer phrase replaces a shorter one it holds when used in this share of its messages. */
const PHRASE_COVER = 0.75;
const LATIN_WORD = /^[a-z0-9][a-z0-9._-]*$/u;

interface PhraseUse {
  text: string;
  leads: boolean;
}

/** The distinct phrases of one message, each with how it was written and whether it led a line. */
export function messagePhrases(content: string): Map<string, PhraseUse> {
  const text = ownText(content).trim();
  const found = new Map<string, PhraseUse>();
  if (!text || text.startsWith('/')) return found;
  let run: Array<{ word: string; start: number; end: number }> = [];
  let runLeads = true;
  const flush = () => {
    for (let length = 2; length <= PHRASE_LONGEST; length++) {
      for (let i = 0; i + length <= run.length; i++) {
        const part = run.slice(i, i + length);
        const [first, last] = [part[0].word, part[length - 1].word];
        if (STOP_WORDS.has(first) || STOP_WORDS.has(last) || /^\d/u.test(first) || /^\d+$/u.test(last)) continue;
        if (!part.every(({ word }) => LATIN_WORD.test(word))) continue;
        const key = part.map(({ word }) => word).join(' ');
        const leads = runLeads && i === 0;
        const seen = found.get(key);
        if (seen) seen.leads ||= leads;
        else found.set(key, { text: text.slice(part[0].start, part[length - 1].end).replace(/\s+/gu, ' '), leads });
      }
    }
    run = [];
  };
  for (const part of words.segment(text)) {
    if (part.isWordLike) run.push({ word: part.segment, start: part.index, end: part.index + part.segment.length });
    else if (!/^[ \t]+$/u.test(part.segment)) {
      // Punctuation ends a phrase; a new line starts one that can lead.
      flush();
      runLeads = /\n/u.test(part.segment);
    }
  }
  flush();
  return found;
}

/** The user's command phrases, most used first (ties alphabetical). `word` holds the phrase. */
export function rankHotPhrases(messages: string[], count = HOT_PHRASE_COUNT): HotKeyword[] {
  const uses = new Map<string, { count: number; leads: number; text: string }>();
  for (const message of messages) {
    for (const [key, use] of messagePhrases(message)) {
      const entry = uses.get(key) ?? { count: 0, leads: 0, text: use.text };
      entry.count += 1;
      if (use.leads) entry.leads += 1;
      uses.set(key, entry);
    }
  }
  const frequent = [...uses].filter(([, entry]) => entry.count >= PHRASE_MIN_USES);
  // Longest first, so a phrase is checked against every longer one kept before it.
  frequent.sort((a, b) => b[0].split(' ').length - a[0].split(' ').length);
  const kept: Array<[string, { count: number; leads: number; text: string }]> = [];
  for (const [key, entry] of frequent) {
    const covered = kept.some(
      ([longer, other]) => ` ${longer} `.includes(` ${key} `) && other.count >= PHRASE_COVER * entry.count,
    );
    if (!covered) kept.push([key, entry]);
  }
  return kept
    .filter(([, entry]) => entry.leads * 2 >= entry.count)
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, count)
    .map(([, entry]) => ({ word: entry.text, count: entry.count }));
}
