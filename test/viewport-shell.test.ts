import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindViewportShell } from '../public/viewport-shell.js';

function setup() {
  vi.useFakeTimers();
  const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  const win = Object.assign(new EventTarget(), {
    innerHeight: 844,
    scrollY: 0,
    scrollTo: vi.fn(),
    visualViewport: viewport,
    requestAnimationFrame: (fn: () => void) => setTimeout(fn, 16),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setTimeout, clearTimeout,
  });
  // The composer has focus unless a test says otherwise: no focus, no keyboard.
  const doc = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    activeElement: { tagName: 'TEXTAREA', readOnly: false, disabled: false } as any,
    documentElement: {
      clientHeight: 844,
      style: { setProperty: vi.fn(), removeProperty: vi.fn() },
      classList: { add: vi.fn(), remove: vi.fn() },
    },
  });
  // Calls in order, to tell what the shell did before and after an eased move.
  const log: string[] = [];
  doc.documentElement.style.setProperty.mockImplementation((k: string, v: string) => log.push(`${k}=${v}`));
  doc.documentElement.classList.add.mockImplementation((...c: string[]) => log.push(`+${c.join(' +')}`));
  doc.documentElement.classList.remove.mockImplementation((...c: string[]) => log.push(`-${c.join(' -')}`));
  const onChange = vi.fn();
  const dispose = bindViewportShell(win, doc, onChange);
  return { win, doc, viewport, dispose, onChange, log };
}

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('viewport shell', () => {
  it('pins the shell to the panned visual viewport while the keyboard is up', () => {
    const { viewport, doc } = setup();
    const root = doc.documentElement;
    viewport.height = 480;
    viewport.offsetTop = 364;
    viewport.dispatchEvent(new Event('resize'));
    expect(root.classList.add).toHaveBeenCalledWith('keyboard-shell');
    expect(root.style.setProperty).toHaveBeenCalledWith('--keyboard-shell-top', '364px');
    expect(root.style.setProperty).toHaveBeenCalledWith('--keyboard-shell-height', '480px');
    // iOS keeps panning after the resize; the shell follows the pan, not just the height.
    viewport.offsetTop = 300;
    viewport.dispatchEvent(new Event('scroll'));
    expect(root.style.setProperty).toHaveBeenLastCalledWith('--keyboard-shell-height', '480px');
    expect(root.style.setProperty).toHaveBeenCalledWith('--keyboard-shell-top', '300px');
    const writes = root.style.setProperty.mock.calls.length;
    vi.advanceTimersByTime(1000); // settling samples of an unchanged viewport write nothing
    expect(root.style.setProperty).toHaveBeenCalledTimes(writes);
  });

  it('eases a keyboard that iOS reports all at once along its pan', () => {
    const { viewport, log, onChange } = setup();
    // Opening: iOS reports the final viewport at once and animates its pan
    // after. The shell starts from its resting place and eases to the pin.
    viewport.height = 480;
    viewport.offsetTop = 364;
    viewport.dispatchEvent(new Event('resize'));
    expect(log).toEqual([
      '--keyboard-shell-top=0px', '--keyboard-shell-height=844px', '+keyboard-shell',
      '--keyboard-shell-ease=190ms cubic-bezier(0.3, 0.2, 0.6, 0.95)', '+keyboard-shell-easing',
      '--keyboard-shell-top=364px', '--keyboard-shell-height=480px', '+keyboard-shell',
    ]);
    // The composer re-anchors on every frame of the move, then easing ends.
    onChange.mockClear();
    vi.advanceTimersByTime(260);
    expect(onChange.mock.calls.length).toBeGreaterThanOrEqual(12);
    expect(log.at(-1)).toBe('-keyboard-shell-easing');
    // A small follow-up move is a pan, followed as is.
    log.length = 0;
    viewport.offsetTop = 300;
    viewport.dispatchEvent(new Event('scroll'));
    expect(log).toEqual(['--keyboard-shell-top=300px', '--keyboard-shell-height=480px', '+keyboard-shell']);
  });

  it('snaps instead of easing for reduced motion', () => {
    const { win, viewport, log } = setup();
    (win as any).matchMedia = () => ({ matches: true });
    viewport.height = 480;
    viewport.offsetTop = 364;
    viewport.dispatchEvent(new Event('resize'));
    expect(log).toEqual(['--keyboard-shell-top=364px', '--keyboard-shell-height=480px', '+keyboard-shell']);
  });

  it('releases the pin and any leftover page pan when the keyboard closes', () => {
    const { win, viewport, doc, log } = setup();
    const root = doc.documentElement;
    viewport.height = 480;
    viewport.offsetTop = 364;
    viewport.dispatchEvent(new Event('resize'));
    vi.advanceTimersByTime(300);
    win.scrollY = 59;
    viewport.height = 844;
    viewport.offsetTop = 0;
    log.length = 0;
    viewport.dispatchEvent(new Event('resize'));
    // All at once: ease back to the resting place, then let go.
    expect(log).toContain('+keyboard-shell-leaving');
    expect(log).toContain('--keyboard-shell-top=0px');
    expect(root.classList.remove).not.toHaveBeenCalledWith('keyboard-shell', 'keyboard-shell-leaving');
    vi.advanceTimersByTime(320);
    expect(root.classList.remove).toHaveBeenCalledWith('keyboard-shell', 'keyboard-shell-leaving');
    expect(root.style.removeProperty).toHaveBeenCalledWith('--keyboard-shell-top');
    expect(win.scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it('follows the keyboard down after a tap on Send blurs the box', () => {
    const { viewport, doc, log } = setup();
    const root = doc.documentElement;
    viewport.height = 480;
    viewport.offsetTop = 364;
    viewport.dispatchEvent(new Event('resize'));
    vi.advanceTimersByTime(300);
    log.length = 0;
    // The tap blurs the box before iOS lowers the keyboard: the shell (and
    // Send under the finger) stays where it is.
    doc.activeElement = { tagName: 'BODY' };
    doc.dispatchEvent(new Event('focusout'));
    expect(log).toEqual([]);
    // iOS then reports the viewport frame by frame; the shell follows it.
    for (const [height, offsetTop] of [[560, 284], [700, 144], [800, 44]]) {
      viewport.height = height;
      viewport.offsetTop = offsetTop;
      viewport.dispatchEvent(new Event('resize'));
      expect(log.slice(-3)).toEqual([`--keyboard-shell-top=${offsetTop}px`, `--keyboard-shell-height=${height}px`, '+keyboard-shell']);
    }
    viewport.height = 844;
    viewport.offsetTop = 0;
    viewport.dispatchEvent(new Event('resize'));
    expect(root.classList.remove).toHaveBeenLastCalledWith('keyboard-shell', 'keyboard-shell-leaving');
    expect(log.join()).not.toContain('easing');
  });

  it('stops following a viewport that shrinks after Send and eases back to rest (sideways iPhone)', () => {
    const { win, viewport, doc, log } = setup();
    const root = doc.documentElement;
    // iPhone turned sideways: 669px tall, the keyboard leaves ~330px.
    win.innerHeight = 669;
    root.clientHeight = 669;
    viewport.height = 330;
    viewport.offsetTop = 339;
    viewport.dispatchEvent(new Event('resize'));
    vi.advanceTimersByTime(300);
    expect(log).toContain('--keyboard-shell-height=330px');
    // Send blurs the box; iOS lowers the keyboard but reports a viewport a few
    // dozen px tall (iPhone recording 2026-11-28), then keeps reporting it.
    doc.activeElement = { tagName: 'BODY' };
    doc.dispatchEvent(new Event('focusout'));
    log.length = 0;
    viewport.height = 40;
    viewport.offsetTop = 0;
    viewport.dispatchEvent(new Event('resize'));
    // The shell is never squeezed to the bogus height: it eases back to rest.
    expect(log.join()).not.toContain('--keyboard-shell-height=40px');
    expect(log).toContain('+keyboard-shell-leaving');
    expect(log).toContain('--keyboard-shell-height=669px');
    vi.advanceTimersByTime(320);
    expect(root.classList.remove).toHaveBeenCalledWith('keyboard-shell', 'keyboard-shell-leaving');
    // Later reports of the same short viewport inside the follow window do not pin it again.
    root.classList.add.mockClear();
    viewport.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(700);
    expect(root.classList.add).not.toHaveBeenCalled();
  });

  it('a viewport that shrinks while typing is still the keyboard (candidate bar)', () => {
    const { viewport, log } = setup();
    viewport.height = 480;
    viewport.offsetTop = 364;
    viewport.dispatchEvent(new Event('resize'));
    vi.advanceTimersByTime(300);
    log.length = 0;
    viewport.height = 436;
    viewport.offsetTop = 408;
    viewport.dispatchEvent(new Event('resize'));
    expect(log).toEqual(['--keyboard-shell-top=408px', '--keyboard-shell-height=436px', '+keyboard-shell']);
  });

  it('releases the pin when typing focus goes, even if iOS 26 leaves the viewport short', () => {
    const { viewport, doc } = setup();
    const root = doc.documentElement;
    viewport.height = 480;
    viewport.offsetTop = 364;
    viewport.dispatchEvent(new Event('resize'));
    expect(root.classList.add).toHaveBeenCalledWith('keyboard-shell');
    // Keyboard dismissed: focus leaves the textarea, the viewport stays 480 (WebKit 301857).
    doc.activeElement = { tagName: 'BODY' };
    doc.dispatchEvent(new Event('focusout'));
    vi.advanceTimersByTime(1100); // the follow window, then easing back
    expect(root.classList.remove).toHaveBeenCalledWith('keyboard-shell', 'keyboard-shell-leaving');
    expect(root.style.removeProperty).toHaveBeenCalledWith('--keyboard-shell-height');
    // A later viewport event with the stale height does not pin it again.
    root.classList.add.mockClear();
    viewport.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(1000);
    expect(root.classList.add).not.toHaveBeenCalled();
    // Focus back in a text field with the keyboard up: pinned again.
    doc.activeElement = { tagName: 'INPUT', type: 'search' };
    doc.dispatchEvent(new Event('focusin'));
    expect(root.classList.add).toHaveBeenCalledWith('keyboard-shell');
  });

  it('a button or checkbox with focus is not a keyboard', () => {
    const { viewport, doc } = setup();
    for (const el of [{ tagName: 'BUTTON' }, { tagName: 'INPUT', type: 'checkbox' }, { tagName: 'TEXTAREA', readOnly: true }]) {
      doc.activeElement = el;
      viewport.height = 480;
      viewport.dispatchEvent(new Event('resize'));
    }
    vi.advanceTimersByTime(1000);
    expect(doc.documentElement.classList.add).not.toHaveBeenCalled();
  });

  it('ignores browser-toolbar size changes and pinch zoom', () => {
    const { viewport, doc } = setup();
    viewport.height = 760; // Safari toolbar, not a keyboard
    viewport.dispatchEvent(new Event('resize'));
    viewport.height = 400;
    viewport.scale = 2; // pinch zoom
    viewport.dispatchEvent(new Event('resize'));
    vi.advanceTimersByTime(1000);
    expect(doc.documentElement.classList.add).not.toHaveBeenCalled();
    expect(doc.documentElement.style.setProperty).not.toHaveBeenCalled();
  });

  it('notifies immediately and again over the WebKit settling window', () => {
    const { win, onChange } = setup();
    win.dispatchEvent(new Event('orientationchange'));
    expect(onChange).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(onChange).toHaveBeenCalledTimes(5); // now, rAF, 120, 350, 700ms
  });

  it('restarts the settling window on a newer event instead of stacking samples', () => {
    const { viewport, onChange } = setup();
    viewport.dispatchEvent(new Event('resize'));
    vi.advanceTimersByTime(100);
    viewport.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(1000);
    expect(onChange).toHaveBeenCalledTimes(2 + 5); // first burst cut after now+rAF
  });

  it('resynchronizes on page restoration and visibility, but not while hidden', () => {
    const { win, doc, onChange } = setup();
    win.dispatchEvent(new Event('pageshow'));
    expect(onChange).toHaveBeenCalledTimes(1);
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(1000);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('works without VisualViewport and cleans up listeners and deferred samples', () => {
    const { win, doc, dispose } = setup();
    dispose();
    win.visualViewport = null as any;
    const onChange = vi.fn();
    const cleanup = bindViewportShell(win, doc, onChange);
    win.dispatchEvent(new Event('resize'));
    cleanup();
    vi.advanceTimersByTime(1000);
    win.dispatchEvent(new Event('resize'));
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

/**
 * iPhone Duo held sideways as a Home Screen app: 867×669, and every so often
 * 867×588 with an ~81px blank band under the whole page (screenshots
 * 2026-12-07). No focus unless a test says so.
 */
function setupHomeScreen({ height = 669, width = 867, saved = null as string | null, standalone = true } = {}) {
  vi.useFakeTimers();
  const stored = new Map<string, string>();
  if (saved !== null) stored.set('piweb.pageHeights.v1', saved);
  const localStorage = {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: vi.fn((k: string, v: string) => { stored.set(k, v); }),
  };
  const viewport = Object.assign(new EventTarget(), { height, offsetTop: 0, scale: 1 });
  const win = Object.assign(new EventTarget(), {
    innerWidth: width,
    innerHeight: height,
    scrollY: 0,
    scrollTo: vi.fn(),
    visualViewport: viewport,
    navigator: { standalone },
    localStorage,
    requestAnimationFrame: (fn: () => void) => setTimeout(fn, 16),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setTimeout, clearTimeout,
  });
  const doc = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    activeElement: { tagName: 'BODY' } as any,
    documentElement: {
      clientHeight: height,
      style: { setProperty: vi.fn(), removeProperty: vi.fn() },
      classList: { add: vi.fn(), remove: vi.fn() },
    },
  });
  const root = doc.documentElement;
  // iOS lays the page out `h` tall at width `w` (a resize event follows).
  const layOut = (h: number, w = win.innerWidth) => {
    win.innerWidth = w;
    win.innerHeight = h;
    root.clientHeight = h;
    viewport.height = h;
    win.dispatchEvent(new Event('resize'));
  };
  const stretches = () => root.style.setProperty.mock.calls.filter(([k]: [string]) => k === 'min-height').map(([, v]: [string, string]) => v);
  const unstretches = () => root.style.removeProperty.mock.calls.filter(([k]: [string]) => k === 'min-height').length;
  const dispose = bindViewportShell(win, doc, () => {});
  return { win, doc, root, viewport, localStorage, stored, layOut, stretches, unstretches, dispose };
}

describe('a page laid out a status bar short (Home Screen app)', () => {
  it('stretches the page to the height it had at this width, and keeps it once iOS gives it back', () => {
    const { layOut, stretches, unstretches, stored } = setupHomeScreen();
    vi.advanceTimersByTime(1000);
    expect(JSON.parse(stored.get('piweb.pageHeights.v1')!)).toEqual({ 867: 669 });
    expect(stretches()).toEqual([]);
    // The keyboard moved around, then iOS lays the page out 588 tall.
    layOut(588);
    expect(stretches()).toEqual(['669px']);
    // Made screen-tall, the page gets its full viewport back.
    layOut(669);
    vi.advanceTimersByTime(5000);
    expect(unstretches()).toBe(0);
    expect(stretches()).toEqual(['669px']);
  });

  it('undoes a stretch that did not help, so the page never scrolls, and does not retry the same reading', () => {
    const { win, layOut, stretches, unstretches } = setupHomeScreen({ height: 588, saved: '{"867":669}' });
    // A launch already laid out short is stretched at once.
    expect(stretches()).toEqual(['669px']);
    win.scrollY = 40;
    vi.advanceTimersByTime(700);
    expect(unstretches()).toBe(1);
    expect(win.scrollTo).toHaveBeenCalledWith(0, 0);
    // Later events with the same reading change nothing.
    layOut(588);
    vi.advanceTimersByTime(2000);
    expect(stretches()).toEqual(['669px']);
    // After a full-height layout, a new short one is tried again.
    layOut(669);
    vi.advanceTimersByTime(1000);
    layOut(588);
    expect(stretches()).toEqual(['669px', '669px']);
  });

  it('lets go when the width changes (turned to portrait)', () => {
    const { layOut, stretches, unstretches } = setupHomeScreen({ height: 588, saved: '{"867":669}' });
    expect(stretches()).toEqual(['669px']);
    layOut(951, 669);
    expect(unstretches()).toBe(1);
    vi.advanceTimersByTime(2000);
    expect(stretches()).toEqual(['669px']);
  });

  it('leaves a browser tab, typing, a keyboard-sized gap and a small one alone', () => {
    const tab = setupHomeScreen({ height: 588, saved: '{"867":669}', standalone: false });
    vi.advanceTimersByTime(1000);
    tab.layOut(588);
    expect(tab.stretches()).toEqual([]);
    tab.dispose();

    const typing = setupHomeScreen({ saved: '{"867":669}' });
    typing.doc.activeElement = { tagName: 'TEXTAREA', readOnly: false, disabled: false };
    typing.layOut(588);
    vi.advanceTimersByTime(1000);
    expect(typing.stretches()).toEqual([]);
    typing.dispose();

    const sizes = setupHomeScreen({ saved: '{"867":669}' });
    sizes.layOut(369); // 300px short: a window resize, not a status bar
    sizes.layOut(649); // 20px short
    vi.advanceTimersByTime(1000);
    expect(sizes.stretches()).toEqual([]);
  });

  it('works without storage', () => {
    const { win, layOut, stretches } = setupHomeScreen();
    win.localStorage.setItem.mockImplementation(() => { throw new Error('QuotaExceededError'); });
    layOut(700); // a taller height is still remembered for this launch
    layOut(620);
    expect(stretches()).toEqual(['700px']);
  });
});
