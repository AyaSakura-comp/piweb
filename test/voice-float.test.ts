import { describe, expect, it } from 'vitest';
import { AUTO_SEND_MS, GHOST_CLICK_MS, createVoiceFloat, floatState } from '../public/voice-float.js';

// 2026-12-15 (iPhone, voice): 「全螢幕模式的時候語音輸入的文字可以稍微飄在旁邊讓我看一下…
// 用手指去撥它一下，然後就可以做編輯，就跟我平常的輸入框一樣」, then 「然後它可以自動送出」, and after
// seeing a 3 s wait with a filling line: 「好了就直接送出就好」 (no wait).

/** As much of an element as voice-float.js uses. */
function fakeElement() {
  const classes = new Set<string>();
  const listeners = new Map<string, Array<(event: any) => void>>();
  const el: any = {
    className: '',
    textContent: '',
    hidden: false,
    tabIndex: 0,
    title: '',
    scrollHeight: 0,
    clientHeight: 0,
    offsetWidth: 0,
    children: [] as any[],
    attrs: {} as Record<string, string>,
    style: { props: {} as Record<string, string>, setProperty(k: string, v: string) { this.props[k] = v; } },
    classList: {
      add: (c: string) => void classes.add(c),
      remove: (c: string) => void classes.delete(c),
      contains: (c: string) => classes.has(c),
      toggle: (c: string, on: boolean) => void (on ? classes.add(c) : classes.delete(c)),
    },
    setAttribute(k: string, v: string) { this.attrs[k] = v; },
    append(...nodes: any[]) { this.children.push(...nodes); },
    remove() { this.removed = true; },
    contains: () => false,
    getBoundingClientRect: () => ({ left: 228, right: 378, top: 788, bottom: 832 }),
    addEventListener(type: string, fn: (event: any) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    removeEventListener() {},
    /** Fires a cancelable event; returns it, so a test can see what was done to it. */
    fire(type: string, event: any = {}) {
      const sent = {
        cancelable: true,
        defaultPrevented: false,
        stopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopImmediatePropagation() { this.stopped = true; },
        ...event,
      };
      for (const fn of listeners.get(type) ?? []) fn(sent);
      return sent;
    },
  };
  return el;
}

function harness({ autoSend = true } = {}) {
  const input = {};
  const voice = { on: true, listening: true, target: input as unknown, text: '', live: '', busy: false };
  const watchers = new Set<(state: typeof voice) => void>();
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const made: any[] = [];
  const host = fakeElement();
  const state = { fullscreen: false, autoSend, sent: [] as string[], pokes: 0, heights: [] as number[], now: 1000 };
  const page = fakeElement();
  const float = createVoiceFloat({
    host,
    input,
    voiceIme: {
      get state() { return { ...voice }; },
      watch(fn: any) { watchers.add(fn); return () => watchers.delete(fn); },
    },
    isFullscreen: () => state.fullscreen,
    autoSend: () => state.autoSend,
    onPoke: () => { state.pokes++; state.fullscreen = false; },
    onHeight: (height: number) => void state.heights.push(height),
    send: () => {
      // What the composer's submit does: take the draft, clear the box.
      state.sent.push(voice.text);
      say({ text: '' });
    },
    doc: {
      createElement: () => { const el = fakeElement(); made.push(el); return el; },
      addEventListener: page.addEventListener,
      removeEventListener: page.removeEventListener,
    } as any,
    now: () => state.now,
    setTimer: (fn: () => void, ms: number) => timers.push({ fn, ms, live: true }),
    clearTimer: (id: number) => { if (timers[id - 1]) timers[id - 1].live = false; },
  });
  function say(next: Partial<typeof voice>) {
    Object.assign(voice, next);
    for (const fn of watchers) fn({ ...voice });
  }
  const el = made[0];
  return {
    float, el, page, state, voice, say, timers,
    text: () => `${made[2].textContent}${made[3].hidden ? '' : made[3].textContent}`,
    enter() { state.fullscreen = true; float.update(); },
    leave() { state.fullscreen = false; float.update(); },
    /** Let the pause run out. */
    elapse() {
      const timer = timers.filter((t) => t.live).at(-1);
      if (!timer) return false;
      timer.live = false;
      timer.fn();
      return true;
    },
    pending: () => timers.filter((t) => t.live).length,
  };
}

describe('the voice draft in full-screen reading', () => {
  it('shows only in full screen, for the chat box voice is writing, when there is something to show', () => {
    const input = {};
    const voice = { on: true, target: input, text: '今天開會。', live: '', busy: false };
    const base = { voice, input, spoken: true, autoSend: true };
    expect(floatState({ ...base, fullscreen: false })).toEqual({ visible: false, counting: false });
    expect(floatState({ ...base, fullscreen: true })).toEqual({ visible: true, counting: true });
    expect(floatState({ ...base, fullscreen: true, voice: { ...voice, on: false } }).visible).toBe(false);
    expect(floatState({ ...base, fullscreen: true, voice: { ...voice, target: {} } }).visible).toBe(false);
    expect(floatState({ ...base, fullscreen: true, voice: { ...voice, text: '  ' } }).visible).toBe(false);
    // A sentence being heard or cleaned up shows, and is waited for.
    expect(floatState({ ...base, fullscreen: true, voice: { ...voice, live: '記得' } })).toEqual({ visible: true, counting: false });
    expect(floatState({ ...base, fullscreen: true, voice: { ...voice, busy: true } })).toEqual({ visible: true, counting: false });
    expect(floatState({ ...base, fullscreen: true, voice: { ...voice, text: '', live: '記得' } })).toEqual({ visible: true, counting: false });
    expect(floatState({ ...base, fullscreen: true, spoken: false }).counting).toBe(false);
    expect(floatState({ ...base, fullscreen: true, autoSend: false }).counting).toBe(false);
  });

  it('a draft that was in the box before full screen floats, and is not sent by itself', () => {
    const h = harness();
    h.say({ text: '先打好的草稿' });
    expect(h.el.classList.contains('visible')).toBe(false);
    h.enter();
    expect(h.el.classList.contains('visible')).toBe(true);
    expect(h.text()).toBe('先打好的草稿');
    expect(h.el.attrs['aria-label']).toBe('語音草稿，在全螢幕說完就自動送出；點一下回到輸入框編輯');
    expect(h.float.counting).toBe(false);
    expect(h.pending()).toBe(0);
    expect(h.state.sent).toEqual([]);
  });

  it('what is said in full screen sends itself as soon as it has landed, once, and not inside voice input\'s own update', () => {
    const h = harness();
    h.enter();
    expect(h.el.classList.contains('visible')).toBe(false);
    // Being heard: shown, not counted.
    h.say({ live: '今天下午', busy: true });
    expect(h.el.classList.contains('visible')).toBe(true);
    expect(h.text()).toBe('今天下午');
    expect(h.pending()).toBe(0);
    // Heard, waiting for the clean-up.
    h.say({ live: '', text: '今天下午三點開會', busy: true });
    expect(h.pending()).toBe(0);
    // Cleaned up: it goes at once (no wait), on its own turn of the event loop.
    h.say({ text: '今天下午三點開會。', busy: false });
    expect(AUTO_SEND_MS).toBe(0);
    expect(h.float.counting).toBe(true);
    expect(h.timers.at(-1)).toMatchObject({ ms: 0, live: true });
    expect(h.state.sent).toEqual([]);
    expect(h.elapse()).toBe(true);
    expect(h.state.sent).toEqual(['今天下午三點開會。']);
    // Sent: the box is empty, the draft is gone, nothing else is waiting.
    expect(h.el.classList.contains('visible')).toBe(false);
    expect(h.float.counting).toBe(false);
    expect(h.pending()).toBe(0);
    // The next thing said is its own send.
    h.say({ text: '記得帶筆電。' });
    expect(h.float.counting).toBe(true);
    h.elapse();
    expect(h.state.sent).toEqual(['今天下午三點開會。', '記得帶筆電。']);
  });

  // With no wait before the send, an edit made in full screen went out at once
  // (test/e2e/voice-ime.spec.ts: words circled and deleted after a tap on the
  // transcript). Only a sentence that was heard counts as said.
  it('a draft only edited in full screen (words taken out or changed) is not sent; the next sentence said sends it', () => {
    const h = harness();
    h.say({ text: '明天下午三點開會。' });
    h.enter();
    h.say({ text: '明天三點開會。' });
    expect(h.float.counting).toBe(false);
    h.say({ text: '後天三點開會。' });
    expect(h.float.counting).toBe(false);
    expect(h.elapse()).toBe(false);
    expect(h.state.sent).toEqual([]);

    h.say({ live: '記得', busy: true });
    h.say({ live: '', text: '後天三點開會。記得帶筆電。', busy: false });
    expect(h.elapse()).toBe(true);
    expect(h.state.sent).toEqual(['後天三點開會。記得帶筆電。']);
  });

  it('a sentence said before full screen whose clean-up lands after it began is not sent; the next one said there sends both', () => {
    const h = harness();
    h.say({ text: '今天下午三點開會', busy: true });
    h.enter();
    h.say({ text: '今天下午三點開會', busy: true });
    h.say({ text: '今天下午三點開會。', busy: false });
    expect(h.float.counting).toBe(false);
    expect(h.elapse()).toBe(false);
    expect(h.state.sent).toEqual([]);

    h.say({ live: '記得帶' });
    h.say({ live: '', text: '今天下午三點開會。記得帶筆電', busy: true });
    expect(h.float.counting).toBe(false);
    h.say({ text: '今天下午三點開會。記得帶筆電。', busy: false });
    expect(h.elapse()).toBe(true);
    expect(h.state.sent).toEqual(['今天下午三點開會。記得帶筆電。']);
  });

  it('speaking again before it went holds it back until that sentence has landed too', () => {
    const h = harness();
    h.enter();
    h.say({ text: '今天下午三點開會。' });
    expect(h.pending()).toBe(1);
    h.say({ live: '記得', busy: true });
    expect(h.pending()).toBe(0);
    expect(h.float.counting).toBe(false);
    expect(h.state.sent).toEqual([]);
    h.say({ live: '', text: '今天下午三點開會。記得帶筆電。', busy: false });
    expect(h.pending()).toBe(1);
    expect(h.timers).toHaveLength(2);
    h.elapse();
    expect(h.state.sent).toEqual(['今天下午三點開會。記得帶筆電。']);
  });

  it('a finger on it (tap or flick) brings the composer back and nothing is sent; the draft stays', () => {
    const h = harness();
    h.enter();
    // While the sentence is still being heard (once it has landed it is sent at once).
    h.say({ text: '今天下午三點開會。', live: '記得', busy: true });
    expect(h.pending()).toBe(0);
    h.el.fire('pointerdown', { pointerType: 'touch' });
    h.el.fire('pointerup', { pointerType: 'touch' });
    h.el.fire('click'); // the click the browser adds after the touch
    expect(h.state.pokes).toBe(1);
    expect(h.pending()).toBe(0);
    expect(h.el.classList.contains('visible')).toBe(false);
    expect(h.voice.text).toBe('今天下午三點開會。');
    // The sentence lands in the composer: back there, nothing sends itself.
    h.say({ text: '今天下午三點開會。記得帶筆電。', live: '', busy: false });
    expect(h.pending()).toBe(0);
    expect(h.state.sent).toEqual([]);
    // Edited, then read full screen again: still not sent until voice adds to it.
    h.say({ text: '今天下午四點開會。' });
    h.enter();
    expect(h.el.classList.contains('visible')).toBe(true);
    expect(h.pending()).toBe(0);
    // A mouse click and Enter do the same.
    h.el.fire('click');
    expect(h.state.pokes).toBe(2);
    h.enter();
    h.el.fire('keydown', { key: 'Enter' });
    expect(h.state.pokes).toBe(3);
  });

  // 2026-12-15 (iPhone): 「語音輸入按下輸入訊息筐會亂飛」. The finger acts on pointerup and the
  // card is gone at once; iOS then makes its click by asking again what is under the finger,
  // which is the composer sliding back: Send or the mic. No click is made for a touch whose
  // start and end are cancelled, and one made anyway is taken out where the card was.
  it('a finger on it makes no click, and a click that still lands where it was reaches nothing under it', () => {
    const h = harness();
    h.enter();
    h.say({ text: '今天下午三點開會。', live: '記得', busy: true });
    expect(h.el.fire('touchstart').defaultPrevented).toBe(true);
    h.el.fire('pointerdown', { pointerType: 'touch' });
    h.el.fire('pointerup', { pointerType: 'touch' });
    expect(h.el.fire('touchend').defaultPrevented).toBe(true);
    expect(h.state.pokes).toBe(1);

    const send = {};
    for (const type of ['mousedown', 'mouseup', 'click']) {
      const ghost = h.page.fire(type, { target: send, clientX: 356, clientY: 813 });
      expect([type, ghost.defaultPrevented, ghost.stopped]).toEqual([type, true, true]);
    }
    // A tap anywhere else, and one there later, are the user's own.
    const elsewhere = h.page.fire('click', { target: send, clientX: 100, clientY: 400 });
    expect([elsewhere.defaultPrevented, elsewhere.stopped]).toEqual([false, false]);
    h.state.now += GHOST_CLICK_MS + 1;
    const later = h.page.fire('click', { target: send, clientX: 356, clientY: 813 });
    expect([later.defaultPrevented, later.stopped]).toEqual([false, false]);
  });

  it('a mouse click on it guards nothing: the click after it is a real one', () => {
    const h = harness();
    h.enter();
    h.say({ text: '今天下午三點開會。', live: '記得', busy: true });
    h.el.fire('pointerdown', { pointerType: 'mouse' });
    h.el.fire('click');
    expect(h.state.pokes).toBe(1);
    const next = h.page.fire('click', { target: {}, clientX: 356, clientY: 813 });
    expect([next.defaultPrevented, next.stopped]).toEqual([false, false]);
  });

  it('leaving full screen before it went keeps it; with 全螢幕自動送出 off it only floats', () => {
    const h = harness();
    h.enter();
    h.say({ text: '今天下午三點開會。' });
    expect(h.pending()).toBe(1);
    h.leave();
    expect(h.pending()).toBe(0);
    expect(h.el.classList.contains('visible')).toBe(false);
    expect(h.state.sent).toEqual([]);

    const off = harness({ autoSend: false });
    off.enter();
    off.say({ text: '今天下午三點開會。' });
    expect(off.el.classList.contains('visible')).toBe(true);
    expect(off.float.counting).toBe(false);
    expect(off.el.attrs['aria-label']).toBe('語音草稿，點一下回到輸入框編輯');
    expect(off.pending()).toBe(0);
    // Turned on in Settings while it floats: it goes.
    off.state.autoSend = true;
    off.float.update();
    expect(off.pending()).toBe(1);
  });

  it('says how much of the transcript\'s foot it covers, and when it no longer does', () => {
    const h = harness();
    h.el.offsetHeight = 44;
    h.enter();
    expect(h.state.heights).toEqual([]);
    h.say({ text: '今天下午三點開會。' });
    expect(h.state.heights).toEqual([44]);
    h.el.offsetHeight = 64; // a second line
    h.say({ text: '今天下午三點開會。記得帶筆電，還有上次說的那份報告。' });
    expect(h.state.heights).toEqual([44, 64]);
    h.elapse(); // sent
    expect(h.state.heights).toEqual([44, 64, 0]);
  });

  it('a draft longer than three lines fades out at the top', () => {
    const h = harness();
    h.enter();
    const body = h.el.children[0];
    body.scrollHeight = 120;
    body.clientHeight = 59;
    h.say({ text: '很長的草稿'.repeat(30) });
    expect(h.el.classList.contains('clipped')).toBe(true);
    body.scrollHeight = 20;
    body.clientHeight = 20;
    h.say({ text: '短的' });
    expect(h.el.classList.contains('clipped')).toBe(false);
  });
});
