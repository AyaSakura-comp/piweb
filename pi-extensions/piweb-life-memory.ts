/**
 * Life conversational memory & fast bounded compaction for PiWeb's Life channel.
 *
 * Coding sessions benefit from lossless file-path/function-name compaction.
 * Life (`web:life`) is a long-lived daily/travel conversation that runs across
 * weeks and dozens of compactions: the default coding compaction prompt
 * ("PRESERVE all existing information" + "Include previously done items")
 * snowballs to 20k+ chars (~8,000 output tokens, 70-90s decode per compaction)
 * and keeps getting interrupted during fluid back-and-forth chat.
 *
 * Active ONLY when `PIWEB_LIFE_MODE=1` (set by piweb exclusively for Life
 * channels, never for standard/coding sessions):
 *
 * 1. `session_before_compact`: replaces coding compaction with a single-pass,
 *    bounded conversational rolling memory (~1,200-1,800 tokens target, hard
 *    cap 3,200 tokens, no split-turn second call, no coding `<read-files>`
 *    boilerplate, aggressive pruning of stale resolved topics). On local
 *    llama.cpp / OpenAI-compatible endpoints, disables prompt caching
 *    (`cache_prompt: false`) and thinking so Buffer A's live KV slot is never
 *    disturbed and Stage 1 finishes in ~15-25s.
 * 2. `recall_life_history`: read-only search over THIS Life session's own full
 *    JSONL branch (`ctx.sessionManager.getBranch()`) so pruned older details
 *    can still be retrieved accurately on demand without bloating active context.
 */

const LIFE_SYSTEM_GUIDANCE =
  'Life memory: older finished topics in this long-running chat are pruned from the rolling summary to keep conversation fast. ' +
  'If the user asks about a specific detail from earlier in this Life session that is not in the visible summary or recent turns, ' +
  'call `recall_life_history` to look it up from this session before guessing.';

const LIFE_COMPACTION_SYSTEM_PROMPT = `You maintain a compact, high-signal rolling memory for a long-running personal assistant conversation ("Life").

Do NOT continue the conversation. Do NOT answer user questions. ONLY output the updated structured memory in markdown.`;

const LIFE_INITIAL_PROMPT = `Summarize the conversation above into a concise rolling memory so the assistant can continue naturally and fluently.

Use this EXACT 4-section format and keep the ENTIRE summary under 1,600 tokens (~4,500 characters):

## User Profile & Preferences
- Concise standing facts: language/tone preferences, assistant persona rules, key user constraints and recurring habits (max 8 bullets, no repetition).

## Current Context & Active Threads
- Today's date, current location/trip/schedule, open questions, and active ongoing threads with the concrete facts needed right now.

## Recent Highlights (Last 24-48h)
- Key recommendations, places, choices, and concrete details from recent turns that may come up in follow-up chat.

## Earlier Topics Index
- At most 10 one-line entries for older finished topics (omit minutiae; full history remains searchable via recall_life_history).

Be concise, natural, and conversational. Do NOT list file paths, code diffs, or exhaustive logs of old resolved chores.`;

const LIFE_UPDATE_PROMPT = `Merge the NEW conversation messages above into <previous-summary> to produce a fresh, slim rolling memory.

STRICT BUDGET & PRUNING RULES:
- Keep the ENTIRE output concise — target 1,000-1,600 tokens (under ~4,500 characters). NEVER let the summary grow unbounded.
- DEDUPLICATE preferences and profile rules (max 8 short bullets).
- KEEP active threads, today's plans/location, open questions, and concrete recent details (last 24-48h) sharp and accurate.
- PRUNE stale/finished old topics: collapse resolved topics from earlier days into at most 10 one-line bullets in "Earlier Topics Index", and DROP superseded logistics, one-off past lookups, or redundant completed items (the full verbatim transcript stays searchable via recall_life_history).
- Do NOT include coding boilerplate, exhaustive Done checklists, or <read-files>/<modified-files> tags.

Use this EXACT 4-section format:

## User Profile & Preferences
- ...

## Current Context & Active Threads
- ...

## Recent Highlights (Last 24-48h)
- ...

## Earlier Topics Index
- ...`;

const LIFE_TOOL_RESULT_MAX_CHARS = 800;
const LIFE_SUMMARY_MAX_TOKENS = 3200;
const LIFE_MAX_HISTORY_INPUT_CHARS = 120_000;
const RECALL_DEFAULT_LIMIT = 5;
const RECALL_MAX_LIMIT = 10;
const RECALL_EXCERPT_CHARS = 700;

interface ContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

interface MessageLike {
  role?: string;
  content?: string | ContentBlock[];
  toolName?: string;
  timestamp?: number;
  stopReason?: string;
  usage?: unknown;
}

interface SessionEntryLike {
  type?: string;
  id?: string;
  timestamp?: string;
  message?: MessageLike;
}

interface ModelLike {
  id: string;
  provider: string;
  api?: string;
  baseUrl?: string;
  maxTokens?: number;
}

interface ExtensionContextLike {
  model?: ModelLike;
  sessionManager: {
    getBranch(): SessionEntryLike[];
  };
  modelRegistry: {
    complete(
      model: ModelLike,
      context: { systemPrompt?: string; messages: Array<Record<string, unknown>> },
      options?: Record<string, unknown>,
    ): Promise<{
      content?: ContentBlock[];
      stopReason?: string;
      usage?: unknown;
    }>;
  };
}

interface BeforeCompactEventLike {
  preparation: {
    firstKeptEntryId: string;
    messagesToSummarize: MessageLike[];
    turnPrefixMessages: MessageLike[];
    tokensBefore: number;
    previousSummary?: string;
  };
  customInstructions?: string;
  signal: AbortSignal;
}

interface ExtensionApiLike {
  on(event: 'before_agent_start', handler: (event: { systemPrompt: string }) => { systemPrompt: string } | undefined): void;
  on(
    event: 'session_before_compact',
    handler: (
      event: BeforeCompactEventLike,
      ctx: ExtensionContextLike,
    ) => Promise<
      | {
          compaction?: {
            summary: string;
            firstKeptEntryId: string;
            tokensBefore: number;
            usage?: unknown;
            details?: unknown;
          };
        }
      | undefined
    >,
  ): void;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: ExtensionContextLike,
    ) => Promise<{ content: Array<{ type: 'text'; text: string }>; details?: Record<string, unknown> }>;
  }): void;
}

function extractText(content: string | ContentBlock[] | undefined): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const texts: string[] = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    }
  }
  return texts.join('\n');
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n[... ${omitted} chars omitted]`;
}

/** Serialize messages concisely for Life conversational compaction (no verbose thinking or huge crawl dumps). */
export function serializeLifeConversation(messages: MessageLike[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    if (!msg || typeof msg.role !== 'string') continue;
    if (msg.role === 'user') {
      const text = extractText(msg.content).trim();
      const hasImage = Array.isArray(msg.content) && msg.content.some((b) => b?.type === 'image');
      if (text || hasImage) {
        parts.push(`[User]: ${text}${hasImage ? (text ? ' [attached image]' : '[attached image]') : ''}`);
      }
    } else if (msg.role === 'assistant') {
      const text = extractText(msg.content).trim();
      const toolCalls: string[] = [];
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === 'toolCall' && typeof block.name === 'string') {
            const argSnippet = block.arguments ? truncateText(JSON.stringify(block.arguments), 160) : '';
            toolCalls.push(argSnippet ? `${block.name}(${argSnippet})` : `${block.name}()`);
          }
        }
      }
      if (toolCalls.length > 0) parts.push(`[Assistant tools]: ${toolCalls.join('; ')}`);
      if (text) parts.push(`[Assistant]: ${text}`);
    } else if (msg.role === 'toolResult') {
      const text = extractText(msg.content).trim();
      if (text) {
        const label = msg.toolName ? `[Tool ${msg.toolName}]` : '[Tool result]';
        parts.push(`${label}: ${truncateText(text, LIFE_TOOL_RESULT_MAX_CHARS)}`);
      }
    } else if (msg.role === 'custom') {
      const text = extractText(msg.content).trim();
      if (text) parts.push(`[Context]: ${truncateText(text, 400)}`);
    }
  }
  const joined = parts.join('\n\n');
  if (joined.length <= LIFE_MAX_HISTORY_INPUT_CHARS) return joined;
  // Keep the newer tail when an unusually huge history slice is compacted at once.
  return `[... earlier ${joined.length - LIFE_MAX_HISTORY_INPUT_CHARS} chars omitted]\n\n${joined.slice(-LIFE_MAX_HISTORY_INPUT_CHARS)}`;
}

function isLocalOpenAiCompletions(model: ModelLike): boolean {
  if (model.api !== 'openai-completions' || typeof model.baseUrl !== 'string') return false;
  try {
    const host = new URL(model.baseUrl).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

/** Tokenize multilingual (CJK + Latin/digit) query/text into searchable terms. */
export function extractSearchTerms(text: string): string[] {
  const lower = text.toLowerCase();
  const terms = new Set<string>();
  // Latin / numeric tokens (length >= 2)
  const words = lower.match(/[a-z0-9_.-]{2,}/g) ?? [];
  for (const w of words) terms.add(w);
  // CJK contiguous runs -> bigrams (and single char when run length === 1)
  const cjkRuns = lower.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      terms.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        terms.add(run.slice(i, i + 2));
      }
      if (run.length <= 6) terms.add(run);
    }
  }
  return [...terms];
}

export interface RecallHit {
  index: number;
  timestamp: string;
  role: string;
  score: number;
  excerpt: string;
  contextBefore?: string;
  contextAfter?: string;
}

/** Search the current session's branch entries by query terms and optional date filter. */
export function searchSessionHistory(
  entries: SessionEntryLike[],
  query: string,
  options?: { date?: string; limit?: number },
): RecallHit[] {
  const trimmedQuery = query.trim();
  const dateFilter = options?.date?.trim().toLowerCase() ?? '';
  const limit = Math.max(1, Math.min(RECALL_MAX_LIMIT, Math.floor(options?.limit ?? RECALL_DEFAULT_LIMIT)));
  const terms = extractSearchTerms(trimmedQuery);
  if (terms.length === 0 && !dateFilter) return [];

  const msgEntries: Array<{ idx: number; ts: string; role: string; text: string }> = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry?.type !== 'message' || !entry.message) continue;
    const role = entry.message.role ?? '';
    if (role !== 'user' && role !== 'assistant' && role !== 'toolResult') continue;
    const text = extractText(entry.message.content).trim();
    if (!text) continue;
    msgEntries.push({
      idx: i,
      ts: entry.timestamp ?? '',
      role: role === 'toolResult' && entry.message.toolName ? `tool:${entry.message.toolName}` : role,
      text,
    });
  }

  const scored: RecallHit[] = [];
  for (let pos = 0; pos < msgEntries.length; pos++) {
    const item = msgEntries[pos]!;
    if (dateFilter && !item.ts.toLowerCase().includes(dateFilter)) continue;

    const hay = item.text.toLowerCase();
    let matchedTerms = 0;
    let totalOccurrences = 0;
    let firstMatchPos = -1;

    if (terms.length === 0) {
      matchedTerms = 1;
      totalOccurrences = 1;
      firstMatchPos = 0;
    } else {
      for (const term of terms) {
        const at = hay.indexOf(term);
        if (at >= 0) {
          matchedTerms++;
          if (firstMatchPos < 0 || at < firstMatchPos) firstMatchPos = at;
          let scan = at;
          let count = 0;
          while (scan >= 0 && count < 5) {
            count++;
            scan = hay.indexOf(term, scan + term.length);
          }
          totalOccurrences += count;
        }
      }
      if (matchedTerms === 0) continue;
    }

    const exactPhraseBonus = trimmedQuery.length >= 2 && hay.includes(trimmedQuery.toLowerCase()) ? 4 : 0;
    const roleBonus = item.role === 'user' || item.role === 'assistant' ? 1.5 : 0.6;
    const coverage = matchedTerms / Math.max(1, terms.length);
    const score = (coverage * 10 + Math.min(totalOccurrences, 10) * 0.5 + exactPhraseBonus) * roleBonus;

    // Extract centered snippet around first match
    const start = Math.max(0, firstMatchPos - 140);
    const end = Math.min(item.text.length, start + RECALL_EXCERPT_CHARS);
    const snippet =
      (start > 0 ? '…' : '') + item.text.slice(start, end) + (end < item.text.length ? '…' : '');

    const prev = pos > 0 ? msgEntries[pos - 1] : undefined;
    const next = pos + 1 < msgEntries.length ? msgEntries[pos + 1] : undefined;

    scored.push({
      index: item.idx,
      timestamp: item.ts,
      role: item.role,
      score,
      excerpt: snippet,
      ...(prev && prev.role !== 'toolResult'
        ? { contextBefore: `[${prev.role}] ${truncateText(prev.text, 220)}` }
        : {}),
      ...(next && next.role !== 'toolResult'
        ? { contextAfter: `[${next.role}] ${truncateText(next.text, 220)}` }
        : {}),
    });
  }

  scored.sort((a, b) => b.score - a.score || b.index - a.index);
  return scored.slice(0, limit);
}

export default function piwebLifeMemory(pi: ExtensionApiLike): void {
  if (process.env.PIWEB_LIFE_MODE !== '1') return;

  pi.on('before_agent_start', (event) => {
    if (event.systemPrompt.includes('recall_life_history')) return undefined;
    return { systemPrompt: `${event.systemPrompt.trimEnd()}\n\n${LIFE_SYSTEM_GUIDANCE}` };
  });

  pi.registerTool({
    name: 'recall_life_history',
    label: 'Recall Life history',
    description:
      'Search earlier messages in THIS Life session (including older turns pruned from the rolling compaction summary) by keyword or date. Only searches the current Life session.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords, place name, shop name, or topic to search for in earlier turns of this session.',
        },
        date: {
          type: 'string',
          description: 'Optional ISO date substring filter (e.g. "2026-12-30" or "2027-01-01").',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of excerpts to return (default 5, max 10).',
        },
      },
      required: ['query'],
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const query = typeof params.query === 'string' ? params.query : '';
      const date = typeof params.date === 'string' ? params.date : undefined;
      const limit = typeof params.limit === 'number' ? params.limit : undefined;
      const entries = ctx.sessionManager.getBranch();
      const hits = searchSessionHistory(entries, query, { date, limit });

      if (hits.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: `No earlier turns in this Life session matched query=${JSON.stringify(query)}${date ? ` date=${JSON.stringify(date)}` : ''}.`,
            },
          ],
          details: { matches: 0 },
        };
      }

      const lines = hits.map((hit, idx) => {
        const header = `### Match ${idx + 1} (${hit.timestamp || 'unknown time'}, ${hit.role})`;
        const parts = [header];
        if (hit.contextBefore) parts.push(`Before: ${hit.contextBefore}`);
        parts.push(hit.excerpt);
        if (hit.contextAfter) parts.push(`After: ${hit.contextAfter}`);
        return parts.join('\n');
      });

      return {
        content: [{ type: 'text', text: lines.join('\n\n') }],
        details: { matches: hits.length },
      };
    },
  });

  pi.on('session_before_compact', async (event, ctx) => {
    const model = ctx.model;
    if (!model) return undefined;

    const { preparation, customInstructions, signal } = event;
    const allMessages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
    if (allMessages.length === 0) return undefined;

    const conversationText = serializeLifeConversation(allMessages);
    if (!conversationText.trim()) return undefined;

    let promptBody = `<conversation>\n${conversationText}\n</conversation>\n\n`;
    if (preparation.previousSummary?.trim()) {
      promptBody += `<previous-summary>\n${preparation.previousSummary.trim()}\n</previous-summary>\n\n`;
      promptBody += LIFE_UPDATE_PROMPT;
    } else {
      promptBody += LIFE_INITIAL_PROMPT;
    }
    if (customInstructions?.trim()) {
      promptBody += `\n\nAdditional user focus: ${customInstructions.trim()}`;
    }

    const maxTokens = Math.min(
      LIFE_SUMMARY_MAX_TOKENS,
      typeof model.maxTokens === 'number' && model.maxTokens > 0 ? model.maxTokens : LIFE_SUMMARY_MAX_TOKENS,
    );

    const isLocalLlama = isLocalOpenAiCompletions(model);
    const completeOptions: Record<string, unknown> = {
      maxTokens,
      signal,
      cacheRetention: 'none',
      ...(isLocalLlama
        ? {
            samplingParams: {
              cache_prompt: false,
              chat_template_kwargs: { enable_thinking: false },
            },
          }
        : {}),
    };

    try {
      const response = await ctx.modelRegistry.complete(
        model,
        {
          systemPrompt: LIFE_COMPACTION_SYSTEM_PROMPT,
          messages: [
            {
              role: 'user',
              content: [{ type: 'text', text: promptBody }],
              timestamp: Date.now(),
            },
          ],
        },
        completeOptions,
      );

      if (signal.aborted || response.stopReason === 'aborted') {
        return undefined;
      }
      if (response.stopReason === 'error' || response.stopReason === 'length') {
        return undefined;
      }

      const summary = extractText(response.content).trim();
      if (!summary) return undefined;

      return {
        compaction: {
          summary,
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
          usage: response.usage,
          details: { mode: 'life-rolling-memory' },
        },
      };
    } catch {
      // On abort, caller checks signal.aborted and pauses cleanly; on transient
      // error, fall back cleanly to Pi's default compaction path.
      return undefined;
    }
  });
}
