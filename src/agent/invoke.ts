import { execFile, execSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve as pathResolve } from 'node:path';
import { promisify } from 'node:util';
import { type AttachmentMeta } from '../discord/attachments.js';
import { config } from '../config.js';
import { piDefaultModelRef } from './pi-default-model.js';
import { piLifeMemorySpawn } from './life-memory.js';
import { piReplyFormatSpawn } from './reply-format.js';
import { piSecretSpawn } from './secret-handoff.js';
import { publishParent } from '../session/parent-publication.js';
import { logger } from '../logger.js';
import { downloadAttachments } from '../session/media.js';
import { appendVoiceTranscriptions, transcribeVoiceFiles } from '../discord/voice-asr.js';
import {
  readSessionCreatedAt,
  repairSessionForContinue,
  resolveChannelSessionDir,
  resolveLatestChannelSessionFile,
} from '../session/path.js';
import type { AgentResult } from '../types.js';

/**
 * Sentinel that the `/until goal …` slash command prepends to a queued
 * message's content. invokeAgent detects it and launches pi's pi-until-done
 * autonomous loop via the `--until-done` flag instead of sending the text as a
 * plain prompt. Uses SOH control chars so it can never collide with real input.
 */
export const UNTIL_DONE_MARKER = 'UNTIL_DONE_GOAL';

// pi's CLI expands non-image @files into the model prompt. Restrict @file to
// image formats so uploaded documents do not consume the context window before
// the agent decides whether it needs to inspect them.
const PI_INLINE_IMAGE_EXTENSIONS = new Set(['bmp', 'gif', 'jpeg', 'jpg', 'png']);
const BINARY_MEDIA_EXTENSIONS = new Set([
  'aac',
  'avi',
  'flac',
  'm4a',
  'mkv',
  'mov',
  'mp3',
  'mp4',
  'mpeg',
  'mpg',
  'ogg',
  'wav',
  'webm',
]);

function fileExtension(filePath: string): string {
  return filePath.split('.').pop()?.toLowerCase() ?? '';
}

function canPiInlineImage(filePath: string): boolean {
  return PI_INLINE_IMAGE_EXTENSIONS.has(fileExtension(filePath));
}

function localFileReference(filePath: string): string {
  if (BINARY_MEDIA_EXTENSIONS.has(fileExtension(filePath))) {
    return (
      `[Binary attachment: ${filePath}]\n` +
      'Do not use the read tool on this binary file; it only supports text and images and will corrupt the model context. ' +
      'Use bash with ffprobe/ffmpeg or another format-aware command-line tool to inspect or convert it.'
    );
  }
  return (
    `[Uploaded file: ${filePath}]\n` +
    'The file is stored at this exact local path. Use the read tool when it supports the format, ' +
    'or an appropriate local command-line tool when it does not.'
  );
}

export interface RpcImageAttachment {
  type: 'image';
  mimeType: string;
  data: string;
}

const execFileAsync = promisify(execFile);
const MAX_RPC_IMAGE_DIM = 2000;
const MAX_RPC_IMAGE_BYTES = 4_500_000;

function detectImageMime(bytes: Buffer, filePath: string): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg';
  if (bytes.length >= 6) {
    const hdr = bytes.subarray(0, 6).toString('ascii');
    if (hdr === 'GIF87a' || hdr === 'GIF89a') return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  switch (fileExtension(filePath)) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'bmp':
      return 'image/bmp';
    default:
      return null;
  }
}

function probeImageDimensions(
  bytes: Buffer,
  mimeType: string,
): { width: number; height: number } | null {
  if (mimeType === 'image/png' && bytes.length >= 24) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (mimeType === 'image/gif' && bytes.length >= 10) {
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  }
  if (mimeType === 'image/jpeg' && bytes.length >= 4) {
    let i = 2;
    while (i + 3 < bytes.length) {
      if (bytes[i] !== 0xff) break;
      while (i < bytes.length && bytes[i] === 0xff) i += 1;
      if (i >= bytes.length) break;
      const marker = bytes[i++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker >= 0xd0 && marker <= 0xd8) continue;
      if (i + 1 >= bytes.length) break;
      const segLen = bytes.readUInt16BE(i);
      if (segLen < 2 || i + segLen > bytes.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        return {
          height: bytes.readUInt16BE(i + 3),
          width: bytes.readUInt16BE(i + 5),
        };
      }
      i += segLen;
    }
  }
  return null;
}

async function encodeRpcImage(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ attachment: RpcImageAttachment; hints: string[] } | null> {
  const fileStats = await stat(filePath);
  if (fileStats.size === 0) return null;

  let bytes: Buffer = await readFile(filePath);
  let mimeType = detectImageMime(bytes, filePath);
  if (!mimeType) return null;

  const originalDims = probeImageDimensions(bytes, mimeType);
  const hints: string[] = [];
  const needsConvert = mimeType === 'image/bmp';
  const needsResize =
    bytes.length > MAX_RPC_IMAGE_BYTES ||
    (originalDims !== null &&
      (originalDims.width > MAX_RPC_IMAGE_DIM || originalDims.height > MAX_RPC_IMAGE_DIM));

  if (needsConvert || needsResize) {
    const outFormat = mimeType === 'image/png' || needsConvert ? 'png' : 'jpeg';
    const buildArgs = (dim: number, format: 'png' | 'jpeg', quality?: number) => [
      `${filePath}[0]`,
      '-auto-orient',
      '-resize',
      `${dim}x${dim}>`,
      ...(quality ? ['-quality', String(quality)] : []),
      `${format}:-`,
    ];

    try {
      const targetFmt: 'png' | 'jpeg' = outFormat;
      let converted = (
        await execFileAsync(
          'magick',
          buildArgs(MAX_RPC_IMAGE_DIM, targetFmt, targetFmt === 'jpeg' ? 85 : undefined),
          { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, signal },
        )
      ).stdout as unknown as Buffer;
      let nextMime = targetFmt === 'png' ? 'image/png' : 'image/jpeg';

      if (converted.length > MAX_RPC_IMAGE_BYTES) {
        converted = (
          await execFileAsync('magick', buildArgs(MAX_RPC_IMAGE_DIM, 'jpeg', 80), {
            encoding: 'buffer',
            maxBuffer: 32 * 1024 * 1024,
            signal,
          })
        ).stdout as unknown as Buffer;
        nextMime = 'image/jpeg';
      }
      if (converted.length > MAX_RPC_IMAGE_BYTES) {
        converted = (
          await execFileAsync('magick', buildArgs(1568, 'jpeg', 72), {
            encoding: 'buffer',
            maxBuffer: 32 * 1024 * 1024,
            signal,
          })
        ).stdout as unknown as Buffer;
        nextMime = 'image/jpeg';
      }

      if (needsConvert) hints.push(`[Image converted from ${mimeType} to ${nextMime}.]`);
      const newDims = probeImageDimensions(converted, nextMime);
      if (
        originalDims &&
        newDims &&
        (newDims.width !== originalDims.width || newDims.height !== originalDims.height)
      ) {
        const scale = (originalDims.width / newDims.width).toFixed(2);
        hints.push(
          `[Image: original ${originalDims.width}x${originalDims.height}, displayed at ${newDims.width}x${newDims.height}. Multiply coordinates by ${scale} to map to original image.]`,
        );
      }
      bytes = converted;
      mimeType = nextMime;
    } catch (err: any) {
      if (needsConvert) {
        logger.warn({ filePath, err: err?.message }, 'Failed to convert BMP image for RPC');
        return null;
      }
      logger.warn(
        { filePath, err: err?.message },
        'Image resize failed for RPC; falling back to original bytes',
      );
    }
  }

  return {
    attachment: {
      type: 'image',
      mimeType,
      data: bytes.toString('base64'),
    },
    hints,
  };
}

async function preparePiAttachments(
  channelFolder: string,
  userText: string,
  attachmentsJson: string,
  opts?: { signal?: AbortSignal },
): Promise<{ promptText: string; inlineImagePaths: string[] }> {
  let promptText = userText;
  const inlineImagePaths: string[] = [];

  try {
    const metas: AttachmentMeta[] = JSON.parse(attachmentsJson);
    const messageId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const downloaded = await downloadAttachments(metas, channelFolder, messageId, opts?.signal);
    let transcriptions: Awaited<ReturnType<typeof transcribeVoiceFiles>> = [];

    // Piweb uploads follow the path-only contract for every non-image file;
    // keep automatic voice transcription only for Discord-delivered audio.
    if (config.voiceAsrEnabled && !channelFolder.startsWith('web_') && downloaded.length > 0) {
      try {
        transcriptions = await transcribeVoiceFiles(downloaded, {
          endpoint: config.voiceAsrUrl,
          timeoutMs: config.voiceAsrTimeoutMs,
          retries: config.voiceAsrRetries,
          retryDelayMs: config.voiceAsrRetryDelayMs,
          signal: opts?.signal,
        });
        promptText = appendVoiceTranscriptions(promptText, transcriptions);
        if (transcriptions.length > 0) {
          logger.info(
            { channelFolder, count: transcriptions.length },
            'Transcribed Discord voice attachments with Breeze ASR',
          );
        }
      } catch (err: any) {
        logger.warn({ channelFolder, err: err.message }, 'Voice ASR transcription failed');
      }
    }

    const transcribedAudioPaths = new Set(transcriptions.map((item) => item.filePath));
    let referencedCount = 0;
    for (const file of downloaded) {
      if (transcribedAudioPaths.has(file.filePath)) continue;
      if (canPiInlineImage(file.filePath)) {
        inlineImagePaths.push(file.filePath);
      } else {
        promptText += `\n${localFileReference(file.filePath)}`;
        referencedCount += 1;
      }
    }
    if (inlineImagePaths.length > 0 || referencedCount > 0) {
      logger.info(
        { channelFolder, inlinedCount: inlineImagePaths.length, referencedCount },
        'Attached files for pi',
      );
    }
  } catch (err: any) {
    logger.warn({ err: err.message }, 'Failed to process attachments');
  }

  return { promptText, inlineImagePaths };
}

/**
 * Prepare attachments for a persistent Pi RPC session: inline supported images
 * as RPC `ImageContent` (matching `pi -p @file` `<file name="...">` references)
 * and pass non-image uploads by local path without restarting the RPC process.
 */
export async function preparePiAttachmentsForRpc(
  channelFolder: string,
  userText: string,
  attachmentsJson: string,
  opts?: { signal?: AbortSignal },
): Promise<{ promptText: string; images: RpcImageAttachment[] }> {
  const { promptText: basePrompt, inlineImagePaths } = await preparePiAttachments(
    channelFolder,
    userText,
    attachmentsJson,
    opts,
  );
  let filePrefix = '';
  let promptText = basePrompt;
  const images: RpcImageAttachment[] = [];

  for (const filePath of inlineImagePaths) {
    try {
      const encoded = await encodeRpcImage(filePath, opts?.signal);
      if (!encoded) {
        promptText += `\n${localFileReference(filePath)}`;
        continue;
      }
      images.push(encoded.attachment);
      filePrefix +=
        encoded.hints.length > 0
          ? `<file name="${filePath}">${encoded.hints.join('\n')}</file>\n`
          : `<file name="${filePath}"></file>\n`;
    } catch (err: any) {
      if (opts?.signal?.aborted) throw err;
      logger.warn({ filePath, err: err?.message }, 'Failed to inline image for RPC; referencing path');
      promptText += `\n${localFileReference(filePath)}`;
    }
  }

  return { promptText: filePrefix + promptText, images };
}

/**
 * Turn a pi in-stream error string into a concise, user-facing message.
 * Special-cases the ChatGPT/Codex `usage_limit_reached` 429 (the common one) into
 * a readable "額度用完，約 HH:MM 重置" line; otherwise returns the trimmed raw text.
 */
export function formatStreamError(raw: string): string {
  // pi formats provider errors as: `Codex error: { ...json... }`
  const jsonStart = raw.indexOf('{');
  if (jsonStart !== -1) {
    try {
      const obj = JSON.parse(raw.slice(jsonStart));
      const err = obj?.error ?? obj;
      if (err?.type === 'usage_limit_reached') {
        const plan = err.plan_type ? ` (方案: ${err.plan_type})` : '';
        let when = '';
        if (typeof err.resets_at === 'number') {
          const t = new Date(err.resets_at * 1000).toLocaleString('zh-TW', {
            timeZone: 'Asia/Taipei',
            hour12: false,
          });
          when = `，約 ${t} (台灣時間) 重置`;
        } else if (typeof err.resets_in_seconds === 'number') {
          when = `，約 ${Math.round(err.resets_in_seconds / 60)} 分鐘後重置`;
        }
        return `⏳ ChatGPT/Codex 用量已達上限${plan}${when}。可改用較省的模型 (gpt-5.4-mini) 或本機 qwen，或用 /gpt-usage 查額度。`;
      }
      if (err?.message) return `${err.type ? err.type + ': ' : ''}${err.message}`.slice(0, 400);
    } catch {
      // fall through to raw
    }
  }
  return raw.slice(0, 400);
}

export interface SessionTokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface SessionContextUsage {
  tokens: number | null;
  contextWindow: number | null;
  percent: number | null;
}

export interface ChannelSessionStatus {
  sessionFile?: string;
  createdAt?: string;
  tokens?: SessionTokenUsage;
  contextUsage?: SessionContextUsage;
  statsSource: 'rpc' | 'jsonl' | 'none';
}

/**
 * Invoke pi agent as a subprocess.
 *
 * Each channel gets its own session directory so conversation history persists.
 * Uses `pi --session-dir <dir> --continue -p <message>` (print mode, no TUI).
 */
export async function invokeAgent(
  channelFolder: string,
  userText: string,
  opts?: {
    channelJid?: string;
    model?: string;
    thinking?: string;
    cwd?: string;
    signal?: AbortSignal;
    attachments?: string | null;
    /**
     * Called for each JSON event emitted by `pi --mode json` as it streams.
     * Use this to forward intermediate events (thinking blocks, tool calls,
     * tool results, etc.) somewhere live. The final assistant text is still
     * returned in `AgentResult.text` for the caller's normal delivery path.
     */
    onEvent?: (event: any) => void | Promise<void>;
    parentOwner?: string;
  },
): Promise<AgentResult> {
  const sessionDir = resolveChannelSessionDir(channelFolder);
  mkdirSync(sessionDir, { recursive: true });
  const effectiveCwd = opts?.cwd || config.piCwd;

  // A previous run interrupted mid-tool-loop leaves the session non-continuable
  // ("Cannot continue from message role: assistant"). Heal it before pi reads
  // it. Safe here: the per-channel serial lock means no pi is writing this
  // session's file right now.
  repairSessionForContinue(channelFolder);

  // `--session` expects a session *file* path. We want a dedicated directory per
  // Discord channel and to keep reusing the most recent session inside it.
  const secretSpawn = piSecretSpawn(channelFolder);
  const formatSpawn = piReplyFormatSpawn();
  const lifeMemorySpawn = piLifeMemorySpawn(opts?.channelJid === 'web:life');
  const args: string[] = [
    '--session-dir',
    sessionDir,
    '--continue',
    ...secretSpawn.args,
    ...formatSpawn.args,
    ...lifeMemorySpawn.args,
  ];

  // Model
  // No override: Pi's default as it is now, not the model saved in the session
  // file that `--continue` would restore (see pi-default-model.ts).
  const model = opts?.model || config.piModel || piDefaultModelRef();
  if (model) args.push('--model', model);

  // Thinking
  const thinking = opts?.thinking || config.piThinking;
  if (thinking) args.push('--thinking', thinking);

  // Extra flags
  if (config.piExtraFlags) {
    args.push(...config.piExtraFlags.split(/\s+/).filter(Boolean));
  }

  let promptText = userText;

  // Download attachments. Images go through pi's native @file image handling;
  // non-images are referenced by path so they are not expanded into the prompt.
  // Discord voice messages are also transcribed locally with Breeze ASR and
  // injected as text so pi can respond naturally without needing to decode audio.
  if (opts?.attachments) {
    const prepared = await preparePiAttachments(channelFolder, promptText, opts.attachments, {
      signal: opts.signal,
    });
    promptText = prepared.promptText;
    for (const filePath of prepared.inlineImagePaths) {
      args.push(`@${filePath}`);
    }
  }

  if (opts?.signal?.aborted) {
    return {
      ok: false,
      text: '',
      error: 'Agent invocation aborted during shutdown',
    };
  }

  // JSON mode: pi will dump every session event to stdout as one JSON object
  // per line (text/thinking deltas, tool calls/results, turn boundaries, …).
  // We parse them live and feed each event to opts.onEvent, while still
  // returning the final assistant text in AgentResult so the caller's outbox
  // marker / attachment path keeps working unchanged.
  args.push('--mode', 'json');

  // pi-until-done launcher: a message enqueued by the `/until goal` slash
  // command carries UNTIL_DONE_MARKER followed by the goal text. When present,
  // start pi's autonomous goal loop with `--until-done <goal>` and a kickoff
  // prompt that nudges autopilot so the loop doesn't stall on the (UI-less)
  // contract-approval dialog. Otherwise send the message text as a normal prompt.
  const markerIdx = promptText.indexOf(UNTIL_DONE_MARKER);
  const untilDoneGoal =
    markerIdx !== -1 ? promptText.slice(markerIdx + UNTIL_DONE_MARKER.length).trim() : '';
  if (untilDoneGoal) {
    args.push('--until-done', untilDoneGoal);
    args.push(
      '-p',
      'Begin now. Operate in autopilot mode — do not pause for contract approval. ' +
        'Keep working until the goal is done and verified, then give a brief summary.',
    );
  } else {
    // Prompt (must be last)
    args.push('-p', promptText);
  }

  const { bin: effectiveBin, args: effectiveArgs } = resolvePiSpawn(config.piBin, args);

  logger.debug(
    { bin: effectiveBin, args: effectiveArgs.slice(0, -1), channelFolder, cwd: effectiveCwd },
    'Spawning pi',
  );

  return new Promise<AgentResult>((resolve, reject) => {
    const publication = opts?.parentOwner
      ? publishParent(sessionDir, opts.parentOwner, effectiveCwd)
      : undefined;
    const proc = spawn(effectiveBin, effectiveArgs, {
      cwd: effectiveCwd,
      env: {
        ...process.env,
        PIWEB_CHANNEL_JID: opts?.channelJid ?? '',
        PIWEB_CHANNEL_FOLDER: channelFolder,
        ...secretSpawn.env,
        ...formatSpawn.env,
        ...lifeMemorySpawn.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const errChunks: Buffer[] = [];

    // JSON-mode line buffer + accumulator for the final assistant message.
    // pi emits one event per line; we forward each event to onEvent() and
    // track the most recent assistant turn's text content for the return value.
    let lineBuf = '';
    let lastAssistantText = '';
    // Displayed extension messages (e.g. finance previews/receipts) are the
    // user-facing reply when a turn ends without assistant text.
    let displayedText = '';
    let currentAssistantText = '';
    let inAssistantMessage = false;
    // Capture provider/model errors that pi reports in-stream but otherwise
    // swallows into an empty turn (e.g. ChatGPT/Codex 429 usage_limit_reached).
    // Without this the gateway would send "(empty response)" instead of the error.
    let lastErrorMessage = '';

    const handleEvent = (event: any) => {
      if (event?.type === 'session' && typeof event.id === 'string')
        publication?.select({ id: event.id });
      try {
        // Record any in-stream error message (message_end/turn_end/agent_end carry
        // message.stopReason==='error' + message.errorMessage; auto_retry_start carries
        // errorMessage too). Keep the latest so a final empty turn can surface it.
        const errMsg = event?.message?.errorMessage ?? event?.errorMessage;
        if (typeof errMsg === 'string' && errMsg) {
          lastErrorMessage = errMsg;
        }
        // Track assistant text by accumulating text_delta within the current
        // assistant message; flip the "last" on message_end so multi-turn
        // runs only surface the final turn's text to AgentResult (matches the
        // prior text-mode behavior).
        if (event?.type === 'message_end' && event.message?.role === 'custom' && event.message.display) {
          const c = event.message.content;
          const text = typeof c === 'string' ? c : (c || []).filter((x: any) => x?.type === 'text').map((x: any) => x.text).join('\n');
          if (text) displayedText = displayedText ? `${displayedText}\n\n${text}` : text;
        }
        if (event?.type === 'message_start' && event.message?.role === 'assistant') {
          inAssistantMessage = true;
          currentAssistantText = '';
        } else if (event?.type === 'message_end' && inAssistantMessage) {
          // Prefer the authoritative final message.content[type=text] over our
          // delta accumulator (the message has the canonical complete string).
          const fromMessage = (event.message?.content ?? [])
            .filter((c: any) => c?.type === 'text')
            .map((c: any) => c.text || '')
            .join('');
          lastAssistantText = (fromMessage || currentAssistantText).trim();
          inAssistantMessage = false;
        } else if (event?.type === 'message_update' && inAssistantMessage) {
          const ev = event.assistantMessageEvent;
          if (ev?.type === 'text_delta' && typeof ev.delta === 'string') {
            currentAssistantText += ev.delta;
          }
        }
      } catch (err: any) {
        logger.warn({ err: err.message }, 'invoke: assistant-text accumulator error');
      }

      if (opts?.onEvent) {
        try {
          const r = opts.onEvent(event);
          // Fire-and-forget; we don't await here because back-pressuring pi
          // on a slow Discord send would stall the whole inference.
          if (r && typeof (r as any).then === 'function') {
            (r as Promise<void>).catch((err) =>
              logger.warn({ err: err?.message }, 'invoke: onEvent rejected'),
            );
          }
        } catch (err: any) {
          logger.warn({ err: err.message }, 'invoke: onEvent threw');
        }
      }
    };

    const flushLines = (final = false) => {
      let nl = lineBuf.indexOf('\n');
      while (nl !== -1) {
        const raw = lineBuf.slice(0, nl).replace(/\r$/, '').trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (raw) {
          try {
            handleEvent(JSON.parse(raw));
          } catch {
            // Non-JSON line on stdout (shouldn't happen in --mode json but be
            // defensive — log to debug rather than crashing the whole turn).
            logger.debug({ line: raw.slice(0, 200) }, 'invoke: non-JSON stdout line');
          }
        }
        nl = lineBuf.indexOf('\n');
      }
      if (final && lineBuf.trim()) {
        try {
          handleEvent(JSON.parse(lineBuf.trim()));
        } catch {
          logger.debug({ line: lineBuf.slice(0, 200) }, 'invoke: non-JSON trailing line');
        }
        lineBuf = '';
      }
    };

    proc.stdout.on('data', (c: Buffer) => {
      lineBuf += c.toString('utf-8');
      flushLines();
    });
    proc.stderr.on('data', (c: Buffer) => errChunks.push(c));

    // Abort support
    if (opts?.signal) {
      const onAbort = () => {
        if (process.platform === 'win32') {
          proc.kill();
        } else {
          proc.kill('SIGTERM');
          setTimeout(() => proc.kill('SIGKILL'), 5000);
        }
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });
      proc.on('close', () => opts.signal!.removeEventListener('abort', onAbort));
    }

    proc.on('close', (code) => {
      flushLines(true);
      publication?.close();
      const stderr = Buffer.concat(errChunks).toString('utf-8').trim();

      if (code !== 0) {
        // pi's `--until-done` autonomous loop in print mode can exit non-zero
        // even after completing the work and emitting a final summary. If we
        // captured assistant text in that mode, surface it instead of an error.
        if (untilDoneGoal && lastAssistantText) {
          logger.warn(
            { code, channelFolder },
            'pi exited non-zero in until-done mode but produced output; returning text',
          );
          resolve({ ok: true, text: lastAssistantText });
          return;
        }
        logger.warn({ code, stderr: stderr.slice(0, 500), channelFolder }, 'pi exited with error');
        resolve({
          ok: false,
          text: '',
          error: stderr.slice(0, 600) || `pi exited with code ${code}`,
        });
        return;
      }

      // No assistant text but pi reported an in-stream error → surface it as an
      // error to Discord instead of a useless "(empty response)".
      if (!lastAssistantText && !displayedText && lastErrorMessage) {
        const friendly = formatStreamError(lastErrorMessage);
        logger.warn(
          { channelFolder, error: lastErrorMessage.slice(0, 300) },
          'pi turn produced no text but reported an error',
        );
        resolve({ ok: false, text: '', error: friendly });
        return;
      }

      resolve({ ok: true, text: lastAssistantText || displayedText || '(empty response)' });
    });

    proc.on('error', (err) => {
      publication?.close();
      logger.error({ err: err.message }, 'Failed to spawn pi');
      reject(err);
    });
  });
}

export async function getChannelSessionStatus(
  channelFolder: string,
  cwd = config.piCwd,
): Promise<ChannelSessionStatus> {
  const sessionFile = resolveLatestChannelSessionFile(channelFolder);
  if (!sessionFile) {
    return { statsSource: 'none' };
  }

  const createdAt = readSessionCreatedAt(sessionFile);

  try {
    const stats = await getSessionStatsViaRpc(sessionFile, cwd);
    return {
      sessionFile,
      createdAt,
      tokens: stats.tokens,
      contextUsage: stats.contextUsage,
      statsSource: 'rpc',
    };
  } catch (err: any) {
    logger.warn(
      { err: err.message, sessionFile },
      'Failed to query pi session stats via RPC; falling back to session JSONL',
    );

    return {
      sessionFile,
      createdAt,
      tokens: readSessionTokensFromJsonl(sessionFile),
      statsSource: 'jsonl',
    };
  }
}

interface RpcSessionStatsResponse {
  type: 'response';
  command: 'get_session_stats';
  success: boolean;
  data?: {
    tokens?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      total?: number;
    };
    contextUsage?: {
      tokens?: number | null;
      contextWindow?: number | null;
      percent?: number | null;
    };
  };
  error?: string;
}

async function getSessionStatsViaRpc(
  sessionFile: string,
  cwd: string,
): Promise<{ tokens: SessionTokenUsage; contextUsage?: SessionContextUsage }> {
  const args = ['--mode', 'rpc', '--session', sessionFile];
  const { bin: rpcBin, args: rpcArgs } = resolvePiSpawn(config.piBin, args);

  return new Promise((resolve, reject) => {
    const proc = spawn(rpcBin, rpcArgs, {
      cwd,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const errChunks: Buffer[] = [];
    let stdout = '';
    let response: RpcSessionStatsResponse | undefined;
    let finished = false;

    const finish = (err?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      if (err) {
        reject(err);
        return;
      }

      if (!response?.success || !response.data?.tokens) {
        reject(new Error(response?.error || 'pi did not return session stats'));
        return;
      }

      resolve({
        tokens: {
          input: toNumber(response.data.tokens.input),
          output: toNumber(response.data.tokens.output),
          cacheRead: toNumber(response.data.tokens.cacheRead),
          cacheWrite: toNumber(response.data.tokens.cacheWrite),
          total: toNumber(response.data.tokens.total),
        },
        contextUsage: response.data.contextUsage
          ? {
              tokens: toNullableNumber(response.data.contextUsage.tokens),
              contextWindow: toNullableNumber(response.data.contextUsage.contextWindow),
              percent: toNullableNumber(response.data.contextUsage.percent),
            }
          : undefined,
      });
    };

    const timeout = setTimeout(() => {
      if (process.platform === 'win32') {
        proc.kill();
      } else {
        proc.kill('SIGTERM');
        setTimeout(() => proc.kill('SIGKILL'), 1000);
      }
      finish(new Error('Timed out waiting for pi session stats'));
    }, 2500);

    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf-8');

      let newlineIndex = stdout.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = stdout.slice(0, newlineIndex).replace(/\r$/, '').trim();
        stdout = stdout.slice(newlineIndex + 1);

        if (line) {
          try {
            const message = JSON.parse(line) as RpcSessionStatsResponse | { type?: string };
            if (
              message.type === 'response' &&
              (message as RpcSessionStatsResponse).command === 'get_session_stats'
            ) {
              response = message as RpcSessionStatsResponse;
            }
          } catch {
            // Ignore non-JSON or partial lines from stdout.
          }
        }

        newlineIndex = stdout.indexOf('\n');
      }
    });

    proc.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    proc.on('error', (err) => finish(err));
    proc.on('close', (code) => {
      const trailingLine = stdout.trim();
      if (trailingLine) {
        try {
          const message = JSON.parse(trailingLine) as RpcSessionStatsResponse | { type?: string };
          if (
            message.type === 'response' &&
            (message as RpcSessionStatsResponse).command === 'get_session_stats'
          ) {
            response = message as RpcSessionStatsResponse;
          }
        } catch {
          // Ignore malformed trailing output on shutdown.
        }
      }

      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString('utf-8').trim();
        finish(new Error(stderr || `pi exited with code ${code}`));
        return;
      }

      finish();
    });

    proc.stdin.end('{"type":"get_session_stats"}\n');
  });
}

function readSessionTokensFromJsonl(sessionFile: string): SessionTokenUsage {
  const totals: SessionTokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const lines = readFileSync(sessionFile, 'utf-8').split(/\r?\n/u);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    try {
      const entry = JSON.parse(trimmed) as {
        type?: string;
        message?: {
          role?: string;
          usage?: {
            input?: number;
            output?: number;
            cacheRead?: number;
            cacheWrite?: number;
            totalTokens?: number;
          };
        };
      };

      if (entry.type !== 'message' || entry.message?.role !== 'assistant' || !entry.message.usage) {
        continue;
      }

      const input = toNumber(entry.message.usage.input);
      const output = toNumber(entry.message.usage.output);
      const cacheRead = toNumber(entry.message.usage.cacheRead);
      const cacheWrite = toNumber(entry.message.usage.cacheWrite);

      totals.input += input;
      totals.output += output;
      totals.cacheRead += cacheRead;
      totals.cacheWrite += cacheWrite;
      totals.total +=
        toNumber(entry.message.usage.totalTokens) || input + output + cacheRead + cacheWrite;
    } catch {
      // Ignore incomplete or malformed trailing JSONL lines.
    }
  }

  return totals;
}

export function resolvePiSpawn(piBin: string, args: string[]): { bin: string; args: string[] } {
  if (process.platform !== 'win32') {
    return { bin: piBin, args };
  }

  try {
    const shimPath = execSync(`where ${piBin}`, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
      .split(/\r?\n/)
      .find((line) => line.trim().endsWith('.cmd'));

    if (shimPath) {
      const content = readFileSync(shimPath.trim(), 'utf8');
      const jsMatch = content.match(/"([^"]+\.js)"/);
      if (jsMatch) {
        const jsPath = pathResolve(dirname(shimPath.trim()), jsMatch[1]);
        if (existsSync(jsPath)) {
          return { bin: process.execPath, args: [jsPath, ...args] };
        }
      }
    }
  } catch {
    // Fall through to original.
  }

  return { bin: piBin, args };
}

function toNumber(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function toNullableNumber(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
