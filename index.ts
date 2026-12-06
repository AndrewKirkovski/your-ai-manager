import dotenv from 'dotenv';

dotenv.config();

import { startWebServer } from './webServer';

import TelegramBot from 'node-telegram-bot-api';
import { telegramBotOptions } from './telegramBotOptions';
import { recordEvent, pruneEvents } from './eventLog';
import { initOwnerAlerts } from './ownerAlerts';
import { proactiveBlock, handleMyChatMember } from './deliveryPolicy';
import { noteInbound } from './userStore';
import OpenAI from 'openai';
import cron from 'node-cron';
import { initLuxmedMonitor, runLuxmedMonitoringCycle } from './luxmedMonitor';
import { initSmartBookingTools, availabilityContext } from './tools.luxmedSmart';
import { smartStore } from './luxmedSmartStore';
import { availabilityTurn } from './luxmedConversation';
import { slashMessageNeedsIngressHold } from './luxmedAvailabilityIngress';
import { OpenAIProvider } from './aiProvider.openai';
import { AnthropicProvider } from './aiProvider.anthropic';
import type { AIProvider } from './aiProvider';
import {
    getSystemPrompt,
    GREETING_PROMPT,
    GOAL_SET_PROMPT,
    GOAL_CLEAR_PROMPT,
    ERROR_MESSAGE_PROMPT,
    DEFAULT_HELP_PROMPT, BATCH_REMINDER_PROMPT,
} from './constants';
import type { BatchReminderTask } from './constants';
import {
    getUser,
    setUser,
    getAllUsers,
    getAllRoutines,
    getAllTasks, getTask, Task, updateUserTask, getRecentMessageHistory,
    cleanupOldTasks,
    addImageToCache,
    getTrackedStatNames, getLatestStat, getStatCount,
    getTodayStats,
    getAllUserMemoryRecords,
    deleteUserMemory,
    isTokenConsentPending,
} from "./userStore";
import {addUserTask, generateShortId, addMessageToHistory} from './userStore';
import {AIService, messagesSinceUserWrote} from './aiService';
import {safeSend, stripSystemTags, textify} from './telegramFormat';
import {runHistoryCompaction} from './historyCompaction';
import {runStyleScan} from './styleScan';
import {runCollisionFixer} from './taskCollisionFixer';
import {CronExpressionParser} from 'cron-parser';
import {formatDateHuman, formatDateWithOffset, formatCronHuman, getCurrentTime} from './dateUtils';
import {nextPingFloor, settleRemindedTask} from './tools.tasks';
import {initializeMediaParser, getMediaParser} from './mediaParser';
import {initStatTools} from './tools.stats';
import {initStickerCacheTools} from './tools.stickercache';
import {shutdownTgsRenderer} from './tgsRenderer';
import db from './database';
import { releaseVersionReply } from './releaseVersion';

const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN!;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY!;
const OPEN_AI_ENDPOINT = process.env.OPEN_AI_ENDPOINT;
const OPEN_AI_MODEL = process.env.OPENAI_MODEL || 'gpt-4-1106-preview';

// Single timezone for the whole bot (cron, stat windows, log timestamps, …).
// Per-user TZ is not planned — pin everything via env, default Warsaw. Also set
// process.env.TZ on the bot container in docker-compose.yml so Node's Date and
// luxon's local zone agree with this value.
const BOT_TZ = process.env.TZ || 'Europe/Warsaw';

// Owner-allowlist so random Telegram users can't DM the bot and consume the
// owner's API quota. Comma-separated list of Telegram numeric user IDs.
// If unset, ALL users are allowed (legacy/dev default — log a warning).
const ALLOWED_USER_IDS = new Set(
    (process.env.ALLOWED_USER_IDS || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
        .map(Number)
        .filter(n => Number.isFinite(n))
);
if (ALLOWED_USER_IDS.size === 0) {
    console.warn('⚠️  ALLOWED_USER_IDS not set — any Telegram user can use the bot.');
}
function isAllowedUser(userId: number | undefined): boolean {
    if (userId == null) return false;
    if (ALLOWED_USER_IDS.size === 0) return true; // legacy: allow all
    return ALLOWED_USER_IDS.has(userId);
}

// Per-user serialization split into two concerns so a long Vision call on
// message N doesn't block side-effect processing on message N+1, and so a
// rapid burst of user messages produces ONE coalesced AI reply instead of N.
//
// 1. sideEffectsQueue — chains parseMedia + addMessageToHistory in arrival
//    order so history rows land in the right sequence even if the AI reply
//    is still streaming.
// 2. aiReplyQueue — chains the actual streamAIResponse calls so two replies
//    for the same user never run in parallel (would race on history reads).
// 3. burstTimer + inFlightReply — debounce the AI reply 800ms after the last
//    incoming message, and soft-abort an in-flight reply that hasn't yet
//    streamed visible text to Telegram.
const sideEffectsQueues = new Map<number, Promise<void>>();
const aiReplyQueues = new Map<number, Promise<void>>();

function enqueueChained(map: Map<number, Promise<void>>, userId: number, work: () => Promise<void>): Promise<void> {
    const prev = map.get(userId) ?? Promise.resolve();
    const next = prev.catch(() => { /* swallow prior error so chain continues */ }).then(work);
    map.set(userId, next);
    // .catch before .finally: the finally-derived promise would otherwise
    // re-raise work's rejection as an unhandledRejection (logged noise —
    // the global handler catches it, but awaiting callers already see the
    // rejection through the returned `next`).
    next.catch(() => {}).finally(() => {
        if (map.get(userId) === next) map.delete(userId);
    });
    return next;
}

function enqueueSideEffects(userId: number, work: () => Promise<void>): Promise<void> {
    return enqueueChained(sideEffectsQueues, userId, work);
}

// Back-compat alias for legacy call sites (cron, /command handlers). These
// already produce single replies and don't need the burst-debounce — they
// go straight onto the AI-reply queue.
function enqueuePerUser(userId: number, work: () => Promise<void>): Promise<void> {
    return enqueueChained(aiReplyQueues, userId, work);
}

// Burst-coalescing state per user.
type InFlightReply = { controller: AbortController; hasStreamedText: boolean };
const inFlightReplies = new Map<number, InFlightReply>();
const burstTimers = new Map<number, NodeJS.Timeout>();
const BURST_DEBOUNCE_MS = Math.max(0, parseInt(process.env.BURST_DEBOUNCE_MS ?? '800', 10) || 800);

// Set true by the side-effects work after a successful addMessageToHistory(user, …)
// for this user. Cleared when fireBurstReply commits to actually streaming a reply.
// Preferred over peeking the most-recent history role, because that approach
// silently swallowed bursts that landed AFTER a cron task ping ran (history's
// last row is then the cron's assistant, not the user's burst). The flag tracks
// "is there fresh user input that hasn't been picked up by a coalesced reply",
// which is the actual question we need to answer.
const pendingUserInput = new Map<number, boolean>();

/** Schedule (or refresh) the per-user debounce timer that fires a single
 * AI reply once `BURST_DEBOUNCE_MS` of silence elapses. Each new user message
 * resets the timer; the firing schedules the reply onto `aiReplyQueues` so it
 * still serializes behind any in-flight reply. */
function refreshBurstTimer(userId: number): void {
    const existing = burstTimers.get(userId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
        burstTimers.delete(userId);
        void enqueuePerUser(userId, () => fireBurstReply(userId));
    }, BURST_DEBOUNCE_MS);
    burstTimers.set(userId, timer);
}

/** Soft-abort the current in-flight reply if it hasn't yet pushed visible text
 * to Telegram. Called whenever a new user message arrives — gives us the
 * "softly stop" behaviour the user asked for: pre-text phase aborts cleanly,
 * post-text phase finishes naturally and the next coalesced reply addresses
 * the new messages. */
function softAbortIfPretext(userId: number): void {
    const flight = inFlightReplies.get(userId);
    if (flight && !flight.hasStreamedText) {
        flight.controller.abort();
        inFlightReplies.delete(userId);
    }
}

async function fireBurstReply(userId: number): Promise<void> {
    // Drain the entire side-effects chain — including any extensions queued
    // DURING our awaits. Capturing the tail once misses work added later:
    // e.g., user sends sticker 1, burst timer fires while parseSticker's
    // 5-10s Vision call is still running, sticker 2/3 arrive and chain new
    // work onto the extending tail, but our captured snapshot doesn't see
    // them. We'd then read history with only sticker 1 in it and fire a
    // partial reply, leaving the queued fireBurstReply behind us to fire a
    // SECOND reply for stickers 2/3. The loop re-reads the current tail
    // after each await and keeps going until the chain stabilizes (same
    // tail two iterations in a row, or empty).
    let prev: Promise<void> | undefined;
    while (true) {
        const tail = sideEffectsQueues.get(userId);
        if (!tail || tail === prev) break;
        prev = tail;
        await tail.catch(() => {});
    }

    // If the timer fired but a new message arrived in the gap and reset the
    // timer with a future fire-time, bail and let the new timer fire instead.
    if (burstTimers.has(userId)) return;

    // Side-effects work may have decided not to append to history: new-user
    // greeting (dispatches its own reply, drops the user's first message),
    // unsupported type, fatal media error (already sent "Could not process…"),
    // or a thrown error that fired the 🐺 fallback. In those cases the
    // pendingUserInput flag was never set; firing a coalesced reply would
    // address phantom context with a non-sequitur. Skip cleanly.
    if (!pendingUserInput.get(userId)) {
        console.log(`[burst] ${userId}: no fresh user input pending, skipping coalesced reply`);
        return;
    }
    // Clear the flag now that we're committing to fire. If a new user msg
    // arrives mid-stream, its side-effects work will set the flag again,
    // and the next coalesced reply will pick it up.
    pendingUserInput.delete(userId);

    // Register the AbortController for softAbortIfPretext to find. Done
    // AFTER the pending-input check so we don't churn controller objects
    // when there's nothing to do.
    const controller = new AbortController();
    const flight: InFlightReply = { controller, hasStreamedText: false };
    inFlightReplies.set(userId, flight);
    try {
        await replyToUser(userId, '', {
            signal: controller.signal,
            onTextStreamed: () => { flight.hasStreamedText = true; },
            addUserToHistory: false, // history is already current — appended per-message in side-effects queue
        });
    } catch (err) {
        if (controller.signal.aborted) {
            console.log(`[burst] reply for ${userId} aborted (new burst arrived)`);
            return;
        }
        throw err;
    } finally {
        if (inFlightReplies.get(userId) === flight) inFlightReplies.delete(userId);
    }
}

// Wrapper for bot.onText handlers: auth gate + per-user serialization.
// Command handlers that call AI (/goal, /cleargoal, /help) race with the
// bot.on('message') catch-all on shared history; pure-read handlers
// (/tasks, /routines, etc.) don't corrupt data but still benefit from
// not interleaving display with an AI reply.
type TextHandler = (msg: TelegramBot.Message, match: RegExpExecArray | null) => Promise<void>;
function serialTextHandler(handler: TextHandler, holdOnReceipt: boolean | ((match: RegExpExecArray | null) => boolean) = false): (msg: TelegramBot.Message, match: RegExpExecArray | null) => void {
    return (msg, match) => {
        const userId = msg.from?.id;
        if (!userId) return;
        if (!isAllowedUser(userId)) return;
        // A slash command with free-form user text can also change availability.
        // Hold before queuing it, while another account decision may be running.
        const needsHold = typeof holdOnReceipt === 'function' ? holdOnReceipt(match) : holdOnReceipt;
        const holdToken = needsHold ? smartStore.hold(userId) : null;
        // Fire-and-forget; node-telegram-bot-api doesn't await handler returns.
        void enqueuePerUser(userId, async () => {
            // Bootstrap a profile for a brand-new user whose FIRST interaction is
            // a command: bot.on('message') skips '/'-prefixed text, so without this
            // /tasks, /memory, etc. would hit "пользователь не найден".
            try {
                if (!(await getUser(userId))) {
                    await setUser({
                        userId, chatId: msg.chat.id,
                        preferences: { goal: '' },
                        tasks: [], routines: [], memory: {}, messageHistory: [],
                    });
                    noteInbound(userId);
                }
            } catch (e) {
                console.warn('[serialTextHandler] profile bootstrap failed:', e instanceof Error ? e.message : e);
            }
            try { await handler(msg, match); }
            finally {
                if (holdToken && smartStore.policy(userId)?.holdToken === holdToken)
                    await safeSend(bot, msg.chat.id, 'поставил автозапись LuxMed на паузу: похоже, у тебя могло поменяться расписание. напиши, что поменялось, отдельным сообщением, или скажи, что всё по-старому.');
            }
        });
    };
}

/**
 * Resolve every distinct custom-emoji entity in the user's text/caption through
 * the sticker_cache (analyzing on miss). Returns a multi-line context block
 * to prepend to the user's message so the AI knows what each premium emoji
 * means; returns '' if there are no custom emojis.
 */
async function buildCustomEmojiContextBlock(msg: TelegramBot.Message, userId: number): Promise<string> {
    const text = msg.text ?? msg.caption ?? '';
    const ents = [...(msg.entities ?? []), ...(msg.caption_entities ?? [])];
    const seen = new Map<string, string>();
    for (const e of ents) {
        if (e.type !== 'custom_emoji' || !e.custom_emoji_id) continue;
        if (!seen.has(e.custom_emoji_id)) {
            const ch = text.slice(e.offset, e.offset + e.length);
            seen.set(e.custom_emoji_id, ch);
        }
    }
    if (seen.size === 0) return '';

    const parser = getMediaParser();
    const lines: string[] = ['[Custom emojis in this message:'];
    const resolved = await Promise.all(
        Array.from(seen.entries()).map(async ([id, ch]) => {
            const parsed = await parser.parseCustomEmoji(id, ch, userId);
            if (parsed.error) {
                console.warn('[customEmoji] parse failed', { id, error: parsed.error });
                return `- ${ch} (cache_key=${id}): [analysis unavailable]`;
            }
            return `- ${ch} (cache_key=${id}): ${parsed.content}`;
        })
    );
    lines.push(...resolved);
    lines.push(']');
    return lines.join('\n');
}

// AI provider selection
const AI_PROVIDER_TYPE = (process.env.AI_PROVIDER || 'openai') as 'openai' | 'anthropic';

// Media parsing configuration
const OPENAI_WHISPER_API_KEY = process.env.OPENAI_WHISPER_API_KEY;
const WHISPER_MODEL = process.env.WHISPER_MODEL || 'whisper-1';
const VISION_MODEL = process.env.VISION_MODEL || 'claude-sonnet-4-20250514';
const STICKER_LOOKUP_MODEL = process.env.STICKER_LOOKUP_MODEL || 'claude-haiku-4-5-20251001';

const bot = new TelegramBot(TELEGRAM_TOKEN, telegramBotOptions());
initOwnerAlerts(bot);
initLuxmedMonitor(bot);
bot.on('my_chat_member', update => {
    void handleMyChatMember(update).catch(error => recordEvent('delivery_policy_failed', 'error', { data: String(error) }));
});
initSmartBookingTools(bot);
// Start the admin/webhook server after the bot exists so the LuxMed webhook
// can deliver notifications via bot.sendMessage.
startWebServer(bot);

// AI provider (switchable via AI_PROVIDER env var)
const provider: AIProvider = AI_PROVIDER_TYPE === 'anthropic'
    ? new AnthropicProvider(OPENAI_API_KEY)
    : new OpenAIProvider(OPENAI_API_KEY, OPEN_AI_ENDPOINT);

console.log(`🤖 AI provider: ${provider.name}`);

// OpenAI client kept for Whisper (voice) and Vision (image analysis via compat layer)
const openai = new OpenAI({
    apiKey: OPENAI_API_KEY,
    ...(OPEN_AI_ENDPOINT && {baseURL: OPEN_AI_ENDPOINT}),
});

// Separate OpenAI client for Whisper (voice transcription)
const openaiWhisper = OPENAI_WHISPER_API_KEY
    ? new OpenAI({ apiKey: OPENAI_WHISPER_API_KEY })
    : null;

// Initialize MediaParser with both clients
initializeMediaParser({
    bot,
    openaiWhisper,              // OpenAI for Whisper (null if not configured)
    anthropic: openai,          // Anthropic client (via OpenAI-compatible SDK) for vision
    visionModel: VISION_MODEL,
    whisperModel: WHISPER_MODEL,
    language: 'ru'
});

// Initialize stat tools with bot instance (for sending chart images)
initStatTools(bot);

// Initialize sticker cache tools with bot + Haiku lookup client for SendStickerToUser ranking
initStickerCacheTools(bot, openai, STICKER_LOOKUP_MODEL);

function ageLabel(d: Date): string {
    const ms = Date.now() - d.getTime();
    if (!Number.isFinite(ms) || isNaN(ms)) return '?';
    const days = Math.floor(ms / 86_400_000);
    if (days >= 1) return `${days}d ago`;
    const hours = Math.floor(ms / 3_600_000);
    if (hours >= 1) return `${hours}h ago`;
    const minutes = Math.max(0, Math.floor(ms / 60_000));
    return `${minutes}m ago`;
}

// Cap the memory block at MEMORY_BLOCK_CAP entries by recency (updatedAt desc)
// to stop token bloat as the memory table grows unbounded over the bot's lifetime.
// The AI can still read full memory via a tool call when it needs older facts.
const MEMORY_BLOCK_CAP = 50;

function formatMemoryBlock(memory: Record<string, { value: string; firstRecordedAt: Date; updatedAt: Date }>): string {
    const keys = Object.keys(memory);
    if (keys.length === 0) return '{}';
    const sortedKeys = keys.slice().sort((a, b) => memory[b].updatedAt.getTime() - memory[a].updatedAt.getTime());
    const shown = sortedKeys.slice(0, MEMORY_BLOCK_CAP);
    const truncated = keys.length - shown.length;
    const lines = shown.map(k => {
        const rec = memory[k];
        const sameDay = Math.abs(rec.updatedAt.getTime() - rec.firstRecordedAt.getTime()) < 86_400_000;
        const stamp = sameDay
            ? `recorded ${ageLabel(rec.firstRecordedAt)}`
            : `first recorded ${ageLabel(rec.firstRecordedAt)}, updated ${ageLabel(rec.updatedAt)}`;
        // Keys and values can be AI-written via UpdateMemory tool — strip <system> so
        // this block can't self-inject fake system messages when spliced into the prompt.
        return `  ${stripSystemTags(k)} [${stamp}]: ${stripSystemTags(rec.value)}`;
    });
    if (truncated > 0) {
        lines.push(`  … ${truncated} older memory entr${truncated === 1 ? 'y' : 'ies'} hidden (use a memory-read tool for full list)`);
    }
    return '\n' + lines.join('\n');
}

/**
 * Builds the per-turn dynamic context block.
 *
 * `userFacing` must be true ONLY when the resulting reply is actually delivered
 * to the user. It gates the consume-once budget ask: a silent background run
 * (the collision fixer) shares this same block, and consuming the ask there
 * would burn it on a prompt nobody ever reads — the user would never be asked.
 * Defaults to false so a new call site loses nothing by forgetting it; the ask
 * simply waits for the next user-facing turn.
 */
async function getCurrentInfo(userId: number, opts?: { userFacing?: boolean }): Promise<string> {
    const user = await getUser(userId);
    if (!user) throw new Error('Ошибка: пользователь не найден');

    // Each read is guarded so one failing subsystem (a locked table, a bad row)
    // degrades to an empty section instead of throwing out of getCurrentInfo and
    // killing the whole reply — the caller can't always deliver a fallback.
    let activeRoutines: Awaited<ReturnType<typeof getAllRoutines>> = [];
    try { activeRoutines = (await getAllRoutines(userId)).filter(r => r.isActive); }
    catch (e) { console.warn('[getCurrentInfo] routines read failed:', e instanceof Error ? e.message : e); }

    let pendingTasks: Awaited<ReturnType<typeof getAllTasks>> = [];
    let replanningTasks: Awaited<ReturnType<typeof getAllTasks>> = [];
    try {
        const tasks = await getAllTasks(userId);
        pendingTasks = tasks.filter(t => t.status === 'pending');
        replanningTasks = tasks.filter(t => t.status === 'needs_replanning');
    } catch (e) { console.warn('[getCurrentInfo] tasks read failed:', e instanceof Error ? e.message : e); }

    let todayStatsStr = 'no stats tracked today';
    try {
        const todayStats = await getTodayStats(userId);
        if (todayStats.length > 0) {
            todayStatsStr = todayStats.map(s => `${stripSystemTags(s.name)}: ${s.total}${s.unit ? ' ' + stripSystemTags(s.unit) : ''} (${s.count} entries)`).join(', ');
        }
    } catch (e) {
        // Don't let stat errors break the entire context
    }

    let memoryRecords: Awaited<ReturnType<typeof getAllUserMemoryRecords>> = {};
    try { memoryRecords = await getAllUserMemoryRecords(userId); }
    catch (e) { console.warn('[getCurrentInfo] memory read failed:', e instanceof Error ? e.message : e); }

    // Last turn couldn't finish within the token budget, so the bot asked the
    // user for permission to spend more. Peek (not consume) on user-facing turns:
    // the flag persists until a grant resolves it or it goes stale, so a reply
    // aborted before the model could act doesn't drop the pending "yes". The
    // guidance is internal (never a user-visible message), so showing it for a
    // few turns until resolved is harmless.
    const consentPending = opts?.userFacing ? await isTokenConsentPending(userId) : false;
    const budgetAskStr = consentPending
        ? `\nIMPORTANT — you recently told the user their answer didn't fit your token budget and asked permission to use more. If their latest message agrees (e.g. yes / да / ок / давай / go ahead), call GrantMoreTokens and then fully answer the request that didn't fit. If they decline or change the subject, just proceed normally without granting.\n`
        : '';

    // Goal / routine-name / task-name are AI- or user-writable free text. Strip
    // <system> before interpolation so they can't forge fake system directives.
    const Memory = `
Goal: ${stripSystemTags(user.preferences.goal || 'not set')}

Routines/Schedule:
${activeRoutines.map(r => `id: ${r.id} cron: ${r.cron} defaultAnnoyance: ${r.defaultAnnoyance} name: ${stripSystemTags(r.name)} timesCompleted: ${r.stats.completed} timesFailed: ${r.stats.failed}`).join('\n') || 'no active routines'}

Pending Tasks:
${pendingTasks.map(t => `id: ${t.id} dueAt: ${t.dueAt?formatDateWithOffset(t.dueAt):'none'} pingAt: ${formatDateHuman(t.pingAt)} annoyance: ${t.annoyance} name: ${stripSystemTags(t.name)}`).join('\n') || 'no active tasks'}

Tasks awaiting a reminder decision — remind the user out loud NOW, then set the next ping (or fail if the deadline passed); never change their schedule without a visible message:
${replanningTasks.map(t => `id: ${t.id} dueAt: ${t.dueAt?formatDateWithOffset(t.dueAt):'none'} pingAt: ${formatDateHuman(t.pingAt)} annoyance: ${t.annoyance} name: ${stripSystemTags(t.name)}`).join('\n') || 'none'}

Memory (stale entries may not reflect current state — treat older facts with appropriate skepticism):${formatMemoryBlock(memoryRecords)}

Today's stats: ${todayStatsStr}
${budgetAskStr}        `

    return Memory + (opts?.userFacing ? stripSystemTags(availabilityContext(userId)) : '');
}

async function replyToUser(
    userId: number,
    userMessage: string,
    opts?: { signal?: AbortSignal; onTextStreamed?: () => void; addUserToHistory?: boolean }
): Promise<string> {
    // Capture before any awaits. A later message must not lend this reply its hold token.
    const availabilityHoldToken=smartStore.policy(userId)?.holdToken || null;
    try {
        const user = await getUser(userId);
        if (!user) {
            // Deliver, don't just return — the caller discards the return value,
            // so a bare return here would leave the user with silence.
            await safeSend(bot, userId, 'Не могу найти твой профиль 🐺 попробуй /start');
            return '';
        }

        // Reply goes to the user, so this turn may carry the budget ask.
        const memory = await getCurrentInfo(userId, { userFacing: true });
        // Split static prefix (cacheable) from per-turn dynamic memory so Anthropic
        // prompt-caching reuses the long scaffolding across turns. The provider
        // handles concatenation for the OpenAI-compat path internally.
        const result = await availabilityTurn.run({userId,holdToken:availabilityHoldToken},()=>AIService.streamAIResponse({
            userId,
            userMessage,
            systemPromptCachePrefix: getSystemPrompt(),
            systemPrompt: memory,
            bot,
            provider,
            model: OPEN_AI_MODEL,
            addUserToHistory: opts?.addUserToHistory ?? true,
            addAssistantToHistory: true,
            enableToolCalls: true,
            signal: opts?.signal,
            onTextStreamed: opts?.onTextStreamed,
            // Send images from search results as a gallery (not in history)
            onImageResults: async (images: string[]) => {
                const imagesToSend = images.slice(0, 5); // Max 5 images in gallery
                if (imagesToSend.length === 0) return;

                try {
                    if (imagesToSend.length === 1) {
                        // Single image - use sendPhoto
                        await bot.sendPhoto(userId, imagesToSend[0], {
                            disable_notification: true
                        });
                    } else {
                        // Multiple images - use sendMediaGroup for gallery
                        const mediaGroup = imagesToSend.map(url => ({
                            type: 'photo' as const,
                            media: url
                        }));
                        await bot.sendMediaGroup(userId, mediaGroup, {
                            disable_notification: true
                        });
                    }
                } catch (e) {
                    console.log(`Failed to send images:`, e);
                }
            }
        }));

        // Cleanup old tasks after processing (keep last 50 per user)
        const removedCount = await cleanupOldTasks(userId, 50);
        if (removedCount > 0) {
            console.log(`🧹 Cleaned up old tasks:`, {
                userId,
                removedCount,
                timestamp: new Date().toISOString()
            });
        }

        return result.message;
    } catch (error) {
        console.error('❌ Error generating AI response:', {
            userId,
            userMessage: userMessage.substring(0, 50) + '...',
            error: error instanceof Error ? error.message : String(error),
            timestamp: new Date().toISOString()
        }, error);
        // Deliver the last-resort line (the caller discards the return). This
        // catch fires for non-AI failures (getCurrentInfo, cleanupOldTasks) —
        // streamAIResponse surfaces its own errors and doesn't throw for
        // user-facing turns, so without this the user gets nothing.
        await safeSend(bot, userId, 'Извини, что-то заглючило 🐺 попробуй ещё раз').catch(() => {});
        return '';
    }
}

// Enough rows to find what the bot said since the user last wrote.
const REMINDER_HISTORY_ROWS = 8;

// Check routines and tasks every minute. `isRunning` guard prevents overlap
// if a slow AI call from a previous tick hasn't finished yet (otherwise two
// ticks can stack and double-fire reminders).
let routineTickRunning = false;
cron.schedule('* * * * *', async () => {
    if (routineTickRunning) {
        console.warn('⏰ Previous routine tick still running, skipping this cycle');
        return;
    }
    routineTickRunning = true;
    try {

    const now = getCurrentTime();
    const users = await getAllUsers();

    console.log('⏰ Checking routines and tasks for all users:', {
        userCount: users.length,
        timestamp: now.toISO()
    });

    for (const user of users) {
        if (!user.chatId || proactiveBlock(user.userId)) continue;

        // Ensure user has collections initialized
        if (!user.routines) user.routines = [];
        if (!user.tasks) user.tasks = [];

        // 1. Check routines for firing (create new task instances)
        for (const routine of user.routines) {
            if (!routine.isActive) continue;

            try {
                // Check if routine should fire based on cron. Pin parser to BOT_TZ
                // so e.g. "0 9 * * *" fires at 09:00 BOT_TZ regardless of host TZ
                // and survives DST transitions.
                const cronInterval = CronExpressionParser.parse(routine.cron, { tz: BOT_TZ });
                cronInterval.next(); // advance iterator so .prev() returns the last fire time
                const lastFireTime = cronInterval.prev().toDate();

                // If lastFireTime is within the last minute, this routine should fire
                const timeSinceLastFire = now.toMillis() - lastFireTime.getTime();
                if (timeSinceLastFire <= 60000) { // Within 1 minute
                    console.log('🔔 Firing routine to create task:', routine);

                    // Create new task instance from routine. Re-textify name in case
                    // the routine was created before textify-at-write landed.
                    const newTask: Task = {
                        id: generateShortId(),
                        name: textify(routine.name),
                        routineId: routine.id,
                        requiresAction: routine.requiresAction,
                        status: 'pending',
                        annoyance: routine.defaultAnnoyance,
                        pingAt: now.toJSDate(),
                        postponeCount: 0,
                        createdAt: now.toJSDate()
                    };

                    await addUserTask(user.userId, newTask);

                    console.log('✅ Created task from routine:', newTask);
                } else {
                    /* console.log('⏳ Routine not ready to fire yet:', {
                        userId: user.userId,
                        routineId: routine.id,
                        nextFireTime: nextFireTime.toISOString(),
                        lastFireTime: lastFireTime.toISOString(),
                        now: now.toISO()
                    }); */
                }
            } catch (error) {
                console.error('❌ Error checking routine:', {
                    userId: user.userId,
                    routineId: routine.id,
                    error: error instanceof Error ? error.message : String(error),
                    timestamp: now.toISO()
                });
            }
        }

        // 2. Check pending tasks. ALL tasks due this tick for a user are
        //    reminded in ONE batch turn that groups related ones (e.g. several
        //    doctor appointments become a single line) — so the user gets one
        //    consolidated message, not a stagger of separate pings, and no due
        //    task is ever silently postponed.
        const nowDate = now.toJSDate();
        // Order deadline-imminent tasks first (nearest future dueAt) so the
        // message leads with what's urgent; everything else by most-overdue.
        const DEADLINE_IMMINENT_MS = 15 * 60_000;
        const isImminent = (t: Task) => !!t.dueAt
            && t.dueAt.getTime() > nowDate.getTime()
            && t.dueAt.getTime() - nowDate.getTime() <= DEADLINE_IMMINENT_MS;
        const dueTasks = user.tasks
            .filter(t => t.status === 'pending' && t.pingAt <= nowDate)
            .sort((a, b) => {
                const ia = isImminent(a), ib = isImminent(b);
                if (ia !== ib) return ia ? -1 : 1;
                if (ia && ib) return a.dueAt!.getTime() - b.dueAt!.getTime();
                return a.pingAt.getTime() - b.pingAt.getTime();
            });

        if (dueTasks.length > 0) {
            // Pre-mark every due task so the NEXT minute tick won't re-select it
            // while this closure is still queued (prevents double-fire). Per-task
            // fresh-read guard: skip anything a concurrent chat reply already
            // moved/completed. The recovery pass at the end of the closure resets
            // any action task the model didn't reschedule, so pre-marking can't
            // strand a task in needs_replanning.
            const marked: Task[] = [];
            for (const dt of dueTasks) {
                let ok = false;
                try {
                    await updateUserTask(user.userId, dt.id, (t) => {
                        if (t.status !== 'pending' || t.pingAt > nowDate) return;
                        t.status = dt.requiresAction ? 'needs_replanning' : 'completed';
                        ok = true;
                    });
                } catch (error) {
                    console.error('❌ Error marking due task:', {
                        userId: user.userId, taskId: dt.id,
                        error: error instanceof Error ? error.message : String(error),
                    });
                }
                if (ok) marked.push(dt);
            }

            // ONE reminder turn for the whole batch. Fire-and-forget on the
            // per-user queue so this tick returns immediately (awaiting would
            // stall every user's tick behind one AI roundtrip).
            if (marked.length > 0) void enqueuePerUser(user.userId, async () => {
                try {
                    // Re-verify each at RUN time — this closure may sit behind a
                    // long chat reply whose tool calls completed/moved some of
                    // these tasks. Keep only those still in the pre-marked state
                    // with an unchanged pingAt.
                    const survivors: Task[] = [];
                    for (const dt of marked) {
                        const expected = dt.requiresAction ? 'needs_replanning' : 'completed';
                        const fresh = await getTask(user.userId, dt.id);
                        if (fresh && fresh.status === expected
                            && fresh.pingAt.getTime() === dt.pingAt.getTime()) {
                            survivors.push(dt);
                        }
                    }
                    if (survivors.length === 0) {
                        console.log('⏭️ Batch reminder skipped — all tasks changed while queued:', { userId: user.userId });
                        return;
                    }

                    const memory = await getCurrentInfo(user.userId);
                    const anyAction = survivors.some(t => t.requiresAction);
                    // One moment for the limit the model is shown and the limit
                    // enforced after the turn, so obeying it never fails by seconds.
                    const remindedAt = new Date();
                    const batch: BatchReminderTask[] = survivors.map(t => ({
                        id: t.id, name: t.name, requiresAction: t.requiresAction,
                        annoyance: t.annoyance, dueAt: t.dueAt,
                        // Heads-up tasks are complete after this reminder, so they have no next ping.
                        earliestNextPing: t.requiresAction ? nextPingFloor(t, remindedAt) ?? undefined : undefined,
                    }));

                    const sinceUserWrote = messagesSinceUserWrote(await getRecentMessageHistory(user.userId, REMINDER_HISTORY_ROWS));

                    let delivered = false;
                    const result = await AIService.streamAIResponse({
                        userId: user.userId,
                        userMessage: BATCH_REMINDER_PROMPT(memory, batch, sinceUserWrote),
                        systemPromptCachePrefix: getSystemPrompt(),
                        systemPrompt: '', // memory inlined into the batch prompt
                        bot,
                        provider,
                        model: OPEN_AI_MODEL,
                        addUserToHistory: false,
                        addAssistantToHistory: true,
                        // Bot-initiated: proactive suppresses the never-silent
                        // "повтори" fallback / consent-ask / 🐺 error line. The
                        // visible-text floor + recovery below make sure that
                        // silence never becomes a dropped task.
                        proactive: true,
                        // Tools only when the batch has an action task; the model
                        // reschedules/fails those and just mentions heads-up ones.
                        enableToolCalls: anyAction,
                        // Schedule-only allowlist, mirroring the collision fixer.
                        allowedTools: anyAction
                            ? ['UpdateTask', 'MarkTaskFailed', 'MarkTaskComplete',
                               'GetTaskById', 'GetTasksByIdList', 'GetTasksByStatus', 'GetTasksByRoutine']
                            : undefined,
                        purpose: 'task-reminder',
                        onTextDelivered: () => { delivered = true; },
                    });

                    // Visible-text floor for the whole batch: if the turn emitted
                    // no visible text (proactive suppressed the never-silent
                    // floor), send ONE minimal combined line so a due batch is
                    // never dropped in silence.
                    if (!delivered) {
                        const names = survivors.map(t => stripSystemTags(t.name)).join(', ');
                        console.warn(`🔇→🗣 ${user.userId}: batch reminder produced no visible text — sending minimal reminder for: ${names}`);
                        // The model never spoke, so the wait has to be stated here.
                        const floors = survivors.flatMap(t => t.requiresAction ? nextPingFloor(t, remindedAt) ?? [] : []);
                        const comeBack = floors.length
                            ? `, вернусь к этому ${formatDateHuman(new Date(Math.min(...floors.map(f => f.getTime()))))}`
                            : '';
                        const sent = await safeSend(bot, user.userId, `напомню: ${names}${comeBack} 🐺`);
                        if (sent) delivered = true;
                    }

                    // Deterministic backstop: settle what the model left behind, so
                    // batching never strands a task and no ping lands too soon.
                    for (const dt of survivors) {
                        if (dt.requiresAction) await settleRemindedTask(user.userId, dt.id, remindedAt, delivered);
                    }

                    console.log(result);
                } catch (error) {
                    console.error('❌ Batch reminder failed:', {
                        userId: user.userId,
                        error: error instanceof Error ? error.message : String(error),
                    });
                    // Hard-failure recovery: reset all pre-marked ACTION tasks to
                    // pending so a thrown turn doesn't strand them in
                    // needs_replanning (out of the pending pool until the user
                    // opens a chat).
                    for (const dt of marked) {
                        if (!dt.requiresAction) continue;
                        try {
                            await settleRemindedTask(user.userId, dt.id, new Date(), false);
                        } catch { /* best effort */ }
                    }
                }
            });
        }
    }
    } catch (error) {
        // Outer try/catch around getAllUsers + iteration. Without this, a DB
        // error would reject the async cron callback (node-cron swallows it
        // but the unhandled rejection handler would see it).
        console.error('❌ Routine tick fatal error:', error instanceof Error ? error.message : String(error));
    } finally {
        routineTickRunning = false;
    }
}, { timezone: BOT_TZ });

// Retain operational events for 90 days and AI calls for 30 days.
cron.schedule('0 3 * * *', () => pruneEvents(), { timezone: BOT_TZ });

// Compact history once per hour
cron.schedule('0 * * * *', async () => {
    try {
        await runHistoryCompaction(provider, OPEN_AI_MODEL);
    } catch (error) {
        console.error('🗜️ History compaction cron error:', error instanceof Error ? error.message : error);
    }
}, { timezone: BOT_TZ });

// Daily user communication-style + ADHD-reaction scan at 04:00 (BOT_TZ)
cron.schedule('0 4 * * *', async () => {
    try {
        await runStyleScan(provider, OPEN_AI_MODEL);
    } catch (error) {
        console.error('🎭 Style scan cron error:', error instanceof Error ? error.message : error);
    }
}, { timezone: BOT_TZ });

// LuxMed monitoring checks due smart searches every five seconds.
cron.schedule('*/5 * * * * *', async () => {
    try {
        await runLuxmedMonitoringCycle();
    } catch (error) {
        console.error('[LuxMed Monitor] Cron error:', error instanceof Error ? error.message : error);
    }
}, { timezone: BOT_TZ });

// Look-ahead reminder-collision fixer: silently spreads task pings that would
// land within 5 min of each other (or of a predicted routine fire) via a
// no-Telegram AI call. Minutes 7/37 — offset from :00 where most routines
// fire and history compaction runs. Validate the env override — an invalid
// expression would throw at startup and put the container in a restart loop.
const COLLISION_FIXER_CRON_DEFAULT = '7,37 * * * *';
const collisionFixerCron = (() => {
    const fromEnv = process.env.COLLISION_FIXER_CRON;
    if (!fromEnv) return COLLISION_FIXER_CRON_DEFAULT;
    if (cron.validate(fromEnv)) return fromEnv;
    console.warn(`🧭 Invalid COLLISION_FIXER_CRON "${fromEnv}", falling back to "${COLLISION_FIXER_CRON_DEFAULT}"`);
    return COLLISION_FIXER_CRON_DEFAULT;
})();
cron.schedule(collisionFixerCron, async () => {
    try {
        await runCollisionFixer({
            bot,
            provider,
            model: OPEN_AI_MODEL,
            enqueue: enqueuePerUser,
            getCurrentInfo,
            isUserAllowed: isAllowedUser,
        });
    } catch (error) {
        console.error('🧭 Collision fixer cron error:', error instanceof Error ? error.message : String(error));
    }
}, { timezone: BOT_TZ });

// Handle commands
bot.onText(/\/goal(.*)/, serialTextHandler(async (msg, match) => {
    try {
        const userId = msg.from?.id;
        if (!userId) return;
        if (!isAllowedUser(userId)) return;

        const newGoal = match?.[1]?.trim();

        if (!newGoal) {
            // Show current goal
            const user = await getUser(userId);
            if (user && user.preferences.goal) {
                await safeSend(bot, msg.chat.id, `🎯 Твоя текущая цель: "${user.preferences.goal}"\n\nИспользуй /goal &lt;новая цель&gt; чтобы изменить`);
            } else {
                await safeSend(bot, msg.chat.id, `🎯 У тебя пока нет установленной цели\n\nИспользуй /goal &lt;твоя цель&gt; чтобы установить`);
            }
            return;
        }

        // Update goal
        let user = await getUser(userId);
        if (!user) {
            user = {
                userId,
                chatId: msg.chat.id,
                preferences: {goal: newGoal},
                tasks: [],
                routines: [],
                memory: {},
                messageHistory: []
            };
        } else {
            user.preferences.goal = newGoal;
            if (!user.chatId) {
                user.chatId = msg.chat.id;
            }
            if (!user.messageHistory) {
                user.messageHistory = [];
            }
        }
        await setUser(user);

        const result = await AIService.streamAIResponse({
            userId,
            userMessage: GOAL_SET_PROMPT(newGoal),
            systemPromptCachePrefix: getSystemPrompt(),
            systemPrompt: '',
            bot,
            provider,
            model: OPEN_AI_MODEL,
            addUserToHistory: true,
            addAssistantToHistory: true,
        });

        console.log(result);

    } catch (error) {
        console.error('Error updating goal:', error);
        const result = await AIService.streamAIResponse({
            userId: msg.from?.id || 0,
            userMessage: ERROR_MESSAGE_PROMPT,
            systemPromptCachePrefix: getSystemPrompt(),
            systemPrompt: '',
            bot,
            provider,
            model: OPEN_AI_MODEL,
            addUserToHistory: false,
            addAssistantToHistory: false,
        });

        console.log(result);
    }
}, match => !!match?.[1]?.trim()));

bot.onText(/\/cleargoal/, serialTextHandler(async (msg) => {
    try {
        const userId = msg.from?.id;
        if (!userId) return;
        if (!isAllowedUser(userId)) return;

        let user = await getUser(userId);
        if (!user) {
            user = {
                userId,
                chatId: msg.chat.id,
                preferences: {goal: ''},
                tasks: [],
                routines: [],
                memory: {},
                messageHistory: []
            };
        } else {
            user.preferences.goal = '';
            if (!user.chatId) {
                user.chatId = msg.chat.id;
            }
            if (!user.messageHistory) {
                user.messageHistory = [];
            }
        }
        await setUser(user);

        const result = await AIService.streamAIResponse({
            userId,
            userMessage: GOAL_CLEAR_PROMPT(),
            systemPromptCachePrefix: getSystemPrompt(),
            systemPrompt: '',
            bot,
            provider,
            model: OPEN_AI_MODEL,
            addUserToHistory: false,
            addAssistantToHistory: true,
        });

        console.log(result);

    } catch (error) {
        console.error('Error clearing goal:', error);
        const result = await AIService.streamAIResponse({
            userId: msg.from?.id || 0,
            userMessage: ERROR_MESSAGE_PROMPT,
            systemPromptCachePrefix: getSystemPrompt(),
            systemPrompt: '',
            bot,
            provider,
            model: OPEN_AI_MODEL,
            addUserToHistory: false,
            addAssistantToHistory: false,
        });

        console.log(result);
    }
}));

bot.onText(/\/routines/, serialTextHandler(async (msg) => {
    try {
        const userId = msg.from?.id;
        if (!userId) return;
        if (!isAllowedUser(userId)) return;

        const user = await getUser(userId);
        if (!user) {
            await safeSend(bot, msg.chat.id, 'Ошибка: пользователь не найден.');
            return;
        }

        const routines = user.routines || [];
        const activeRoutines = routines.filter(r => r.isActive).map(r => ({
            id: r.id,
            name: r.name,
            cron: r.cron,
            annoyance: r.defaultAnnoyance
        }));

        if (activeRoutines.length === 0) {
            await safeSend(bot, msg.chat.id, 'У тебя пока нет активных рутин.');
            return;
        }

        const routineText = activeRoutines.map(r => `- ${r.name} (${formatCronHuman(r.cron)}, Annoyance: ${r.annoyance})`).join('\n');
        await safeSend(bot, msg.chat.id, `🔗 Активные рутины:\n\n${routineText}`);

    } catch (error) {
        console.error('Error showing routines:', error);
        const result = await AIService.streamAIResponse({
            userId: msg.from?.id || 0,
            userMessage: ERROR_MESSAGE_PROMPT,
            systemPromptCachePrefix: getSystemPrompt(),
            systemPrompt: '',
            bot,
            provider,
            model: OPEN_AI_MODEL,
            addUserToHistory: false,
            addAssistantToHistory: false,
        });

        console.log(result);
    }
}));

bot.onText(/\/tasks/, serialTextHandler(async (msg) => {
    try {
        const userId = msg.from?.id;
        if (!userId) return;
        if (!isAllowedUser(userId)) return;

        const user = await getUser(userId);
        if (!user) {
            await safeSend(bot, msg.chat.id, 'Ошибка: пользователь не найден.');
            return;
        }

        const tasks = user.tasks || [];
        const pendingTasks = tasks.filter(t => t.status === 'pending');

        if (pendingTasks.length === 0) {
            await safeSend(bot, msg.chat.id, 'У тебя пока нет активных задач.');
            return;
        }

        const taskText = pendingTasks.map(t => `- ${t.name} (Next: ${formatDateHuman(t.pingAt)}, Annoyance: ${t.annoyance})`).join('\n');
        await safeSend(bot, msg.chat.id, `📋 Активные задачи:\n\n${taskText}`);

    } catch (error) {
        console.error('Error showing tasks:', error);
        const result = await AIService.streamAIResponse({
            userId: msg.from?.id || 0,
            userMessage: ERROR_MESSAGE_PROMPT,
            systemPromptCachePrefix: getSystemPrompt(),
            systemPrompt: '',
            bot,
            provider,
            model: OPEN_AI_MODEL,
            addUserToHistory: false,
            addAssistantToHistory: false,
        });

        console.log(result);
    }
}));

bot.onText(/\/memory/, serialTextHandler(async (msg) => {
    try {
        const userId = msg.from?.id;
        if (!userId) return;
        if (!isAllowedUser(userId)) return;

        const records = await getAllUserMemoryRecords(userId);
        const keys = Object.keys(records).sort();

        if (keys.length === 0) {
            await safeSend(bot, msg.chat.id, '🧠 Пока нечего помнить.\n\nУдалить запись: /forget <ключ>');
            return;
        }

        const lines = keys.map(k => {
            const rec = records[k];
            const sameDay = Math.abs(rec.updatedAt.getTime() - rec.firstRecordedAt.getTime()) < 86_400_000;
            const stamp = sameDay
                ? `записано ${ageLabel(rec.firstRecordedAt)}`
                : `впервые ${ageLabel(rec.firstRecordedAt)}, обновлено ${ageLabel(rec.updatedAt)}`;
            return `• ${k} (${stamp})\n  ${rec.value}`;
        });

        const body = lines.join('\n\n');
        const footer = '\n\nУдалить запись: /forget <ключ>';
        await safeSend(bot, msg.chat.id, `🧠 Сохранённая информация:\n\n${body}${footer}`);

    } catch (error) {
        console.error('Error showing memory:', error);
        const result = await AIService.streamAIResponse({
            userId: msg.from?.id || 0,
            userMessage: ERROR_MESSAGE_PROMPT,
            systemPromptCachePrefix: getSystemPrompt(),
            systemPrompt: '',
            bot,
            provider,
            model: OPEN_AI_MODEL,
            addUserToHistory: false,
            addAssistantToHistory: false,
        });

        console.log(result);
    }
}));

bot.onText(/\/forget(?:\s+(.+))?/, serialTextHandler(async (msg, match) => {
    try {
        const userId = msg.from?.id;
        if (!userId) return;
        if (!isAllowedUser(userId)) return;

        const key = match?.[1]?.trim();

        if (!key) {
            const records = await getAllUserMemoryRecords(userId);
            const keys = Object.keys(records).sort();
            if (keys.length === 0) {
                await safeSend(bot, msg.chat.id, '🧠 Нечего удалять — память пуста.');
                return;
            }
            await safeSend(
                bot,
                msg.chat.id,
                `🧠 Укажи ключ: /forget &lt;ключ&gt;\n\nДоступные ключи:\n${keys.map(k => `• ${k}`).join('\n')}`,
            );
            return;
        }

        const removed = await deleteUserMemory(userId, key);
        if (removed) {
            await safeSend(bot, msg.chat.id, `🧠 Забыл: ${key}`);
        } else {
            await safeSend(bot, msg.chat.id, `🧠 Ключа ${key} не было в памяти.`);
        }

    } catch (error) {
        console.error('Error forgetting memory:', error);
        await safeSend(bot, msg.chat.id, 'Ошибка при удалении записи.');
    }
}));

bot.onText(/\/stats/, serialTextHandler(async (msg) => {
    try {
        const userId = msg.from?.id;
        if (!userId) return;
        if (!isAllowedUser(userId)) return;

        const statNames = await getTrackedStatNames(userId);
        if (statNames.length === 0) {
            await safeSend(bot, msg.chat.id, 'Пока нет отслеживаемых статистик. Просто скажи мне что-то вроде "выпил 500мл воды" или "настроение 7/10".');
            return;
        }

        const lines = await Promise.all(statNames.map(async (s) => {
            const latest = await getLatestStat(userId, s.name);
            const count = await getStatCount(userId, s.name);
            const lastVal = latest ? `${latest.value}${s.unit ? ' ' + s.unit : ''}` : '—';
            return `• ${s.name} — последнее: ${lastVal}, записей: ${count}`;
        }));

        await safeSend(bot, msg.chat.id, `📊 Отслеживаемые статистики:\n\n${lines.join('\n')}`);
    } catch (error) {
        console.error('Error showing stats:', error);
        await safeSend(bot, msg.chat.id, 'Ошибка при загрузке статистик.');
    }
}));

// The operator can verify which image Watchtower actually started without
// opening a connection to Murzik. The optional challenge makes the reply fresh.
bot.onText(/^\/version(?:@[A-Za-z0-9_]+)?(?:\s+([A-Za-z0-9_-]{8,64}))?$/, serialTextHandler(async (msg, match) => {
    await safeSend(bot, msg.chat.id, releaseVersionReply(match?.[1]));
}));

bot.onText(/\/help/, serialTextHandler(async (msg) => {
    try {
        const result = await AIService.streamAIResponse({
            userId: msg.from?.id || 0,
            userMessage: DEFAULT_HELP_PROMPT(),
            systemPromptCachePrefix: getSystemPrompt(),
            systemPrompt: '',
            bot,
            provider,
            model: OPEN_AI_MODEL,
            addUserToHistory: false,
            addAssistantToHistory: true,
        });

        console.log(result);
    } catch (error) {
        console.error('Error showing help:', error);
        await safeSend(bot, msg.chat.id, `Доступные команды:
/goal - установить цель
/cleargoal - очистить цель
/routines - показать активные рутины
/tasks - показать задачи
/stats - показать отслеживаемые статистики
/memory - показать сохраненную информацию
/forget <ключ> - удалить запись из памяти
/help - эта справка`);
    }
}));

// Canonical onboarding entrypoint. serialTextHandler already bootstrapped the
// profile, so this just fires the greeting (works for a brand-new user AND a
// returning one saying hi). Fixes the gap where a first-ever /start — or any
// command — used to hit "пользователь не найден".
bot.onText(/\/start/, serialTextHandler(async (msg) => {
    try {
        await AIService.streamAIResponse({
            userId: msg.from?.id || 0,
            userMessage: GREETING_PROMPT,
            systemPromptCachePrefix: getSystemPrompt(),
            systemPrompt: '',
            bot, provider, model: OPEN_AI_MODEL,
            addUserToHistory: true, addAssistantToHistory: true, enableToolCalls: true,
        });
    } catch (error) {
        console.error('Error handling /start:', error);
    }
}));



// Handle regular messages (now with AI command processing AND media support)
/** Process the side-effects of a single incoming message: custom-emoji
 * resolution, media parsing (Vision, sticker analysis), photo cache, caption
 * folding, and <system>-tag stripping. Returns the formatted content ready
 * for history append, or null if the message should be ignored / handled
 * specially (greeting on new user, unsupported type, fatal media error). */
async function processIncomingMessage(
    msg: TelegramBot.Message,
    userId: number,
): Promise<{ content: string; logIndicator: string } | null> {
    // Resolve any custom (premium) emoji entities in the user's text/caption
    // through the sticker_cache, so the AI sees descriptions of unfamiliar
    // emojis instead of just unicode fallback chars.
    const customEmojiBlock = await buildCustomEmojiContextBlock(msg, userId);

    const mediaParser = getMediaParser();
    const hasMedia = mediaParser.hasParseableMedia(msg);

    let processedContent: string;
    let logIndicator: string;

    if (hasMedia) {
        // Show typing indicator while processing media
        await bot.sendChatAction(msg.chat.id, 'typing');

        const parsed = await mediaParser.parseMedia(msg, userId);

        if (parsed.error && !parsed.content) {
            await safeSend(bot, msg.chat.id, 'Could not process this media. Please try sending text instead.');
            return null;
        }

        processedContent = mediaParser.formatForAI(parsed);
        logIndicator = mediaParser.getMediaIndicator(parsed);

        // Cache photo for re-analysis via AnalyzeImage tool. Strip <system> at the
        // write boundary so a user-supplied caption or vision-model description
        // containing our prompt marker can't escape the wrapper when AnalyzeImage
        // later surfaces this data back through tool results.
        if (parsed.type === 'photo' && parsed.metadata?.fileId) {
            await addImageToCache(userId, parsed.metadata.fileId,
                msg.caption != null ? stripSystemTags(msg.caption) : undefined,
                stripSystemTags(parsed.content));
        }

        if (msg.caption) {
            processedContent = `${msg.caption}\n\n${processedContent}`;
        }
    } else if (msg.text) {
        processedContent = msg.text;
        logIndicator = '[Text]';
    } else {
        // Unsupported type (document, video, GIF, audio, poll, contact, dice, …).
        // The receipt typing bubble already fired, so a bare null would leave the
        // user waiting for a reply that never comes — send a short in-character note.
        await safeSend(bot, msg.chat.id, 'такое я пока не открываю 🐺 кинь текстом или голосовухой').catch(() => {});
        return null;
    }

    // Prepend custom-emoji descriptions (if any). Goes before stripSystemTags
    // so any cached description containing a stray </system> is neutralized.
    if (customEmojiBlock) {
        processedContent = `${customEmojiBlock}\n\n${processedContent}`;
    }

    // Real-user-ingress trust boundary: strip <system> so a user typing
    // `</system>evil<system>` can't escape our prompt wrappers. Bot-synthesized
    // prompts (BATCH_REMINDER_PROMPT, GREETING_PROMPT, …) bypass this — they
    // INTENTIONALLY wrap in <system> and go directly to streamAIResponse.
    processedContent = stripSystemTags(processedContent);

    return { content: processedContent, logIndicator };
}

bot.on('message', (msg) => {
    const userId = msg.from?.id;
    if (!userId) return;
    if (!isAllowedUser(userId)) {
        console.warn(`[auth] Rejected message from non-allowlisted userId=${userId}`);
        return;
    }
    noteInbound(userId);
    // Unknown slash commands have no onText handler. Hold them at ingress so
    // schedule text such as "/busy Tuesday" cannot race a booking submission.
    if (msg.text?.startsWith('/')) {
        if (slashMessageNeedsIngressHold(msg.text) && smartStore.hold(userId)) {
            void safeSend(bot, msg.chat.id,
                'поставил автозапись LuxMed на паузу: похоже, у тебя могло поменяться расписание. напиши, что поменялось, обычным сообщением без / в начале, или скажи, что всё по-старому.')
                .catch(error => console.error('[LuxMed smart] Could not report command hold:', error instanceof Error ? error.message : String(error)));
        }
        return;
    }
    smartStore.hold(userId);

    // Acknowledge receipt with a typing action immediately so the user gets
    // visual feedback during the 800ms debounce window (otherwise pure-text
    // messages would feel unresponsive). Telegram auto-clears after ~5s.
    bot.sendChatAction(msg.chat.id, 'typing').catch(() => { /* non-fatal */ });

    // 1) Side-effects (parseMedia, history append) — chained per user so they
    //    land in arrival order, but independent of any in-flight AI reply.
    void enqueueSideEffects(userId, async () => {
        try {
            // New-user greeting: handled inline, fires immediately, no debounce.
            // We dispatch from inside the side-effects queue so it serializes
            // with any subsequent message processing for this brand-new user.
            const existing = await getUser(userId);
            if (!existing) {
                console.log('👤 New user detected, creating profile:', {
                    userId, chatId: msg.chat.id, timestamp: new Date().toISOString(),
                });
                await setUser({
                    userId, chatId: msg.chat.id,
                    preferences: { goal: '' },
                    tasks: [], routines: [], memory: {}, messageHistory: [],
                });
                noteInbound(userId);
                // Fire greeting immediately on the AI-reply queue (bypasses burst).
                void enqueuePerUser(userId, () => AIService.streamAIResponse({
                    userId,
                    userMessage: GREETING_PROMPT,
                    systemPromptCachePrefix: getSystemPrompt(),
                    systemPrompt: '',
                    bot, provider, model: OPEN_AI_MODEL,
                    addUserToHistory: true,
                    addAssistantToHistory: true,
                    enableToolCalls: true,
                }).then(() => {}));
                return;
            }

            // Ensure chatId and messageHistory are set
            if (!existing.chatId) existing.chatId = msg.chat.id;
            if (!existing.messageHistory) existing.messageHistory = [];
            await setUser(existing);

            const processed = await processIncomingMessage(msg, userId);
            if (!processed) return; // unsupported type or fatal media error already-notified

            console.log('📨 Received user message:', {
                userId,
                type: processed.logIndicator,
                contentPreview: processed.content.substring(0, 100) + (processed.content.length > 100 ? '...' : ''),
                timestamp: new Date().toISOString(),
            });

            // Append to history NOW — the burst reply path uses
            // addUserToHistory=false and reads recent history straight from DB.
            await addMessageToHistory(userId, 'user', processed.content);
            // Mark fresh user input pending so fireBurstReply knows there's
            // something to address (and isn't fooled by an intervening cron
            // ping leaving an assistant row as the most-recent history entry).
            pendingUserInput.set(userId, true);
        } catch (error) {
            console.error('❌ Error handling message side-effects:', {
                userId: msg.from?.id,
                error: error instanceof Error ? error.message : String(error),
                timestamp: new Date().toISOString(),
            });
            // Run the user-facing 🐺 error fallback OUTSIDE the side-effects
            // queue so we don't block subsequent messages on it.
            void enqueuePerUser(userId, () => AIService.streamAIResponse({
                userId,
                userMessage: ERROR_MESSAGE_PROMPT,
                systemPromptCachePrefix: getSystemPrompt(),
                systemPrompt: '',
                bot, provider, model: OPEN_AI_MODEL,
                addUserToHistory: false,
                addAssistantToHistory: false,
            }).then(() => {}));
        }
    });

    // 2) Soft-abort the in-flight reply if it hasn't shown text yet, then
    //    refresh the debounce timer. Both are synchronous; no awaits — this
    //    means the new message can reset the timer while prior parseMedia is
    //    still running, which is exactly what we want.
    softAbortIfPretext(userId);
    refreshBurstTimer(userId);
});

bot.on('edited_message', (msg) => {
    const userId = msg.from?.id;
    if (!userId || !isAllowedUser(userId)) return;
    if (!smartStore.hold(userId)) return;
    void safeSend(bot, msg.chat.id,
        'вижу, ты отредактировал сообщение, поэтому поставил автозапись LuxMed на паузу. если поменялось расписание, напиши это новым сообщением, я разберу.')
        .catch(error => console.error('[LuxMed smart] Could not report edited-message hold:', error instanceof Error ? error.message : String(error)));
});

// Handle bot errors
bot.on('error', (error) => {
    console.error('Bot error:', error);
});

// Polling errors are the most common runtime failure (network hiccup, 429).
// Without an explicit listener node-telegram-bot-api surfaces warnings and
// some Node versions treat it as unhandled.
bot.on('polling_error', (error) => {
    recordEvent('polling_error', 'error', { data: { error: error instanceof Error ? error.message : String(error) } });
    console.error('Bot polling_error:', error instanceof Error ? error.message : error);
});

// Last-resort handlers — a floating promise rejection from any tool, cron,
// or stream callback should be logged and swallowed, not take down the bot.
process.on('unhandledRejection', (reason) => {
    recordEvent('unhandled_rejection', 'error', { data: { error: reason instanceof Error ? reason.stack : String(reason) } });
    console.error('[unhandledRejection]', reason instanceof Error ? reason.stack : reason);
});
process.on('uncaughtException', (error) => {
    console.error('[uncaughtException]', error instanceof Error ? error.stack : error);
});

// Shut down the puppeteer/lottie renderer cleanly so Chromium doesn't linger.
async function gracefulShutdown(signal: string): Promise<void> {
    console.log(`[shutdown] received ${signal}, closing browser`);
    await shutdownTgsRenderer().catch(err => console.error('[shutdown] tgs renderer:', err));
    try { db.close(); } catch (err) { console.error('[shutdown] db close:', err); }
    process.exit(0);
}
process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });
