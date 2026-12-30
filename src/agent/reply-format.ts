import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * What piweb asks of a Pi agent's replies.
 *
 * Places on a map (2026-11-28, 「如果有偵測到地址，他就會 embedded google map
 * pin 著，如果有多個地址就一起 pin in same map」 then 「你可以用 system prompt
 * drive agent 回覆的時候要滿足某種特別的格式，他就會把多個地址包起來」): the
 * agent lists the places it named in a ```map block, and public/place-map.js
 * draws that block as one map with a numbered pin per line.
 *
 * Pi agents only (「Pi agent 就好」): Claude Code and agy sessions are not asked.
 * Pi gets it through the extension below; Pi's own --append-system-prompt would
 * replace ~/.pi/agent/APPEND_SYSTEM.md instead of adding to it.
 */
export const PLACE_MAP_GUIDANCE =
  'Places on a map (optional — omit completely when there are no places): ONLY include a fenced `map` code ' +
  'block when THIS reply names concrete physical places the user may visit (venues, shops, restaurants, ' +
  'stations, event sites, street addresses). When THIS reply has no physical places to visit (e.g. ' +
  'accounting, expenses, chat, Q&A, accounts, prices, or follow-ups without new venues), DO NOT output any ' +
  '```map block at all — NEVER write an empty block or placeholders like `無` / `None` / `N/A`, and NEVER ' +
  'copy or repeat a map block from earlier turns. When THIS reply DOES name physical places, end with one ' +
  'fenced code block whose language is `map`, one place per line (up to 10) written as `name | address`: ' +
  'the place\'s own name (the venue, not the event), then its street address with city and district, e.g. ' +
  '`中埔穀倉農創園區 | 嘉義縣中埔鄉頂山門36號` (or just the name or address when that is all you know). ' +
  'Piweb draws the block as one map with a numbered pin per line, each opening in Google Maps. Keep naming ' +
  'the places in your text as usual; the block only adds the map.';

/**
 * The Pi extension that appends {@link PLACE_MAP_GUIDANCE} to the system
 * prompt. Loaded from this checkout's source (Pi compiles TypeScript
 * extensions itself), the same path from src/agent and from dist/agent.
 */
export const PI_REPLY_FORMAT_EXTENSION = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../pi-extensions/piweb-reply-format.ts',
);

/** What a Pi process is started with so its replies follow piweb's formats. */
export function piReplyFormatSpawn(): { args: string[]; env: Record<string, string> } {
  return {
    args: ['--extension', PI_REPLY_FORMAT_EXTENSION],
    env: { PIWEB_REPLY_GUIDANCE: PLACE_MAP_GUIDANCE },
  };
}
