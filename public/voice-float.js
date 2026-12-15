// The voice draft while the chat is read full screen (DESIGN.md "Voice input:
// the draft in full-screen reading"). Full screen puts the composer away, so
// what is being dictated could not be seen: it floats over the transcript's
// lower corner instead, the newest words last. A finger on it brings the
// composer back, where it is edited as always. As soon as a sentence said
// there has landed (heard and cleaned up), the draft sends itself (Settings →
// 全螢幕自動送出). There was a 3 s wait with a filling line at first; the owner
// asked for none the same day (2026-12-15: 「好了就直接送出就好」).
//
// It only shows the composer's text (voice-ime.js writes it); it keeps none.

/** How long a landed draft waits before it sends itself: not at all. The send
 *  still runs on its own turn of the event loop, never inside voice input's
 *  own update (it takes the draft back out of the box). */
export const AUTO_SEND_MS = 0;

/** How long after a finger on the card a click landing where it was is ignored. */
export const GHOST_CLICK_MS = 500;

/**
 * What the draft is doing, from what voice input says of it:
 * - `visible`: full screen, voice input writing this chat's box, something in it;
 * - `counting`: also something was said since full screen began, nothing is
 *   being heard or cleaned up, and sending by itself is on: it is about to go.
 */
export function floatState({ fullscreen, voice, input, spoken, autoSend }) {
  const mine = Boolean(fullscreen && voice?.on && voice.target === input);
  const value = mine ? `${voice.text}${voice.live}` : '';
  const visible = Boolean(value.trim());
  const settled = visible && !voice.live && !voice.busy && Boolean(voice.text.trim());
  return { visible, counting: Boolean(settled && spoken && autoSend) };
}

export function createVoiceFloat({
  host,
  input,
  voiceIme,
  isFullscreen,
  autoSend = () => true,
  onPoke,
  send,
  // The room it takes over the transcript's foot changed (0 when it is away).
  onHeight = () => {},
  doc = globalThis.document,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  now = () => Date.now(),
}) {
  const el = doc.createElement('div');
  el.className = 'voice-float';
  el.setAttribute('role', 'button');
  el.tabIndex = -1;
  el.setAttribute('aria-hidden', 'true');
  const body = doc.createElement('div');
  body.className = 'voice-float-text';
  const draft = doc.createElement('span');
  const live = doc.createElement('span');
  live.className = 'voice-preedit listening';
  body.append(draft, live);
  el.append(body);
  host.append(el);

  let fullscreen = false;
  // Said in full screen: a sentence was seen being heard or cleaned up there,
  // or the draft grew at its end. A draft that was already in the box is not
  // sent, and neither is one that was only edited there (words circled and
  // deleted: with no wait before the send, that edit went out at once).
  let seen = '';
  let spoken = false;
  // A sentence said before full screen whose clean-up had yet to land when it
  // began: part of the draft that was already there, so its landing is not sent.
  let carried = false;
  let timer = 0;
  let counting = false;
  let height = 0;

  function stopCount() {
    if (timer) clearTimer(timer);
    timer = 0;
    counting = false;
  }

  function startCount() {
    if (counting) return;
    counting = true;
    timer = setTimer(() => {
      timer = 0;
      const voice = voiceIme.state;
      const now = floatState({ fullscreen, voice, input, spoken, autoSend: autoSend() });
      stopCount();
      if (!now.counting) return;
      // One send per thing said: the next draft counts again once voice adds to it.
      spoken = false;
      send();
    }, AUTO_SEND_MS);
  }

  function update(voice = voiceIme.state) {
    const active = Boolean(isFullscreen());
    const mine = voice.target === input;
    const text = mine ? voice.text : '';
    if (active !== fullscreen) {
      fullscreen = active;
      spoken = false;
      carried = Boolean(active && mine && voice.busy);
    } else if (fullscreen && mine && voice.on) {
      if (voice.live) spoken = true;
      else if (carried) carried = Boolean(voice.busy);
      else if (voice.busy || (text.length > seen.length && text.startsWith(seen))) spoken = true;
    }
    seen = text;
    const state = floatState({ fullscreen, voice, input, spoken, autoSend: autoSend() });
    if (state.visible) {
      if (draft.textContent !== voice.text) draft.textContent = voice.text;
      if (live.textContent !== voice.live) live.textContent = voice.live;
      live.hidden = !voice.live;
      // Three lines at most, the newest last: a longer draft fades out at the top.
      el.classList.toggle('clipped', body.scrollHeight > body.clientHeight + 1);
    }
    el.classList.toggle('visible', state.visible);
    el.setAttribute('aria-hidden', String(!state.visible));
    el.tabIndex = state.visible ? 0 : -1;
    const label = autoSend()
      ? '語音草稿，在全螢幕說完就自動送出；點一下回到輸入框編輯'
      : '語音草稿，點一下回到輸入框編輯';
    el.setAttribute('aria-label', label);
    el.title = label;
    if (state.counting) startCount();
    else stopCount();
    const tall = state.visible ? el.offsetHeight : 0;
    if (tall !== height) {
      height = tall;
      onHeight(tall);
    }
  }

  /** A finger on it (a tap or a flick alike), a click or Enter: back to the box. */
  function poke(event) {
    if (!el.classList.contains('visible')) return;
    event?.preventDefault?.();
    const place = touched ? el.getBoundingClientRect?.() : null;
    stopCount();
    spoken = false;
    onPoke();
    update();
    if (place) guardGhostClick(place);
  }
  let touched = false;
  // Keep focus where it is, and the touch from becoming a selection or a scroll.
  el.addEventListener('pointerdown', (event) => {
    touched = event.pointerType !== 'mouse';
    if (touched) event.preventDefault();
  });
  el.addEventListener('pointerup', (event) => {
    if (touched) poke(event);
  });
  // The finger acts on pointerup, and the card is gone at once. iOS makes its
  // click after the lift by asking again what is under the finger: by then
  // that is the composer sliding back, and the card sits right over Send and
  // the mic, so the same tap sent the draft or turned voice input off
  // (2026-12-15: 「語音輸入按下輸入訊息筐會亂飛」). A touch whose start and end
  // are cancelled makes no click at all.
  const noClick = (event) => {
    if (event.cancelable) event.preventDefault();
  };
  el.addEventListener('touchstart', noClick, { passive: false });
  el.addEventListener('touchend', noClick, { passive: false });
  // Should a browser make that click anyway: for GHOST_CLICK_MS, a mouse press
  // or click that lands where the card was is taken out before anything under
  // it hears it.
  let ghostUntil = 0;
  let ghostPlace = null;
  const ghost = (event) => {
    if (!ghostPlace || now() > ghostUntil) return;
    if (event.target === el || el.contains?.(event.target)) return;
    const { clientX: x, clientY: y } = event;
    if (x < ghostPlace.left || x > ghostPlace.right || y < ghostPlace.top || y > ghostPlace.bottom) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  for (const type of ['mousedown', 'mouseup', 'click']) doc.addEventListener?.(type, ghost, true);
  function guardGhostClick(place) {
    ghostPlace = { left: place.left, right: place.right, top: place.top, bottom: place.bottom };
    ghostUntil = now() + GHOST_CLICK_MS;
  }
  el.addEventListener('pointercancel', () => (touched = false));
  el.addEventListener('click', (event) => {
    // The finger already acted on pointerup.
    if (touched) {
      touched = false;
      event.preventDefault();
      return;
    }
    poke(event);
  });
  el.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') poke(event);
  });

  const unwatch = voiceIme.watch(update);
  update();

  return {
    el,
    /** Full screen began or ended, or the setting changed. */
    update: () => update(),
    get counting() {
      return counting;
    },
    destroy() {
      stopCount();
      unwatch();
      for (const type of ['mousedown', 'mouseup', 'click']) doc.removeEventListener?.(type, ghost, true);
      el.remove();
    },
  };
}
