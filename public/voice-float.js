// The voice draft while the chat is read full screen (DESIGN.md "Voice input:
// the draft in full-screen reading"). Full screen puts the composer away, so
// what is being dictated could not be seen: it floats over the transcript's
// lower corner instead, the newest words last. A finger on it brings the
// composer back, where it is edited as always. A few seconds after the last
// sentence has landed, it sends itself (Settings → 全螢幕自動送出).
//
// It only shows the composer's text (voice-ime.js writes it); it keeps none.

/** The quiet after the last sentence (and its clean-up) before the draft sends itself. */
export const AUTO_SEND_MS = 3000;

/**
 * What the draft is doing, from what voice input says of it:
 * - `visible`: full screen, voice input writing this chat's box, something in it;
 * - `counting`: also something was said since full screen began, nothing is
 *   being heard or cleaned up, and sending by itself is on.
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
  const line = doc.createElement('i');
  line.className = 'voice-float-timer';
  line.setAttribute('aria-hidden', 'true');
  el.append(body, line);
  host.append(el);

  let fullscreen = false;
  // What the box held when full screen began, or at the last look: a draft
  // that was already there is not sent; one voice has added to since is.
  let seen = '';
  let spoken = false;
  let timer = 0;
  let counting = false;
  let height = 0;

  function stopCount() {
    if (timer) clearTimer(timer);
    timer = 0;
    if (!counting) return;
    counting = false;
    el.classList.remove('counting');
  }

  function startCount() {
    if (counting) return;
    counting = true;
    el.style.setProperty('--voice-float-ms', `${AUTO_SEND_MS}ms`);
    // Restart the line from empty, also right after a count that was stopped.
    el.classList.remove('counting');
    void el.offsetWidth;
    el.classList.add('counting');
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
    const value = voice.target === input ? `${voice.text}${voice.live}` : '';
    if (active !== fullscreen) {
      fullscreen = active;
      seen = value;
      spoken = false;
    } else if (fullscreen && value !== seen) {
      seen = value;
      if (value.trim()) spoken = true;
    }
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
    const label = state.counting
      ? `語音草稿，停頓 ${AUTO_SEND_MS / 1000} 秒後自動送出；點一下回到輸入框編輯`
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
    stopCount();
    spoken = false;
    onPoke();
    update();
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
      el.remove();
    },
  };
}
