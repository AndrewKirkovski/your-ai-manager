import type {AIProvider} from './aiProvider';
import {classifyProviderError, isAbortLikeError} from './providerErrors';
import {getBotState, setBotState, getHeldProviderTasks, recordAITokens} from './userStore';
import {recordEvent} from './eventLog';
import {notifyOwner} from './ownerAlerts';

const STATE_KEY = 'provider_health';
const DAY_MS = 24 * 3600000;
type Outage = { since: number; kind: 'credits' | 'auth'; alertedAt?: number };

export const PROVIDER_DOWN_REPLY = 'Сейчас голова не работает 🐺 Сообщение сохранил, отвечу позже, когда смогу снова думать.';

function outage(): Outage | null {
    const state = getBotState(STATE_KEY);
    return state ? JSON.parse(state) as Outage | null : null;
}

export function isProviderDown(): boolean {
    return outage() !== null;
}

export function providerDownKind(): 'credits' | 'auth' | undefined {
    return outage()?.kind;
}

/** Also called by the minute tick, so a quiet outage still gets a daily alert. */
export async function alertProviderDown(now = Date.now()): Promise<void> {
    const down = outage();
    if (!down || (down.alertedAt !== undefined && now - down.alertedAt < DAY_MS)) return;
    // Reserve before awaiting Telegram so concurrent failures send one alert.
    setBotState(STATE_KEY, JSON.stringify({...down, alertedAt: now}));
    const tasks = getHeldProviderTasks(now);
    const urgent = tasks.filter(t => t.dueAt && Date.parse(t.dueAt) >= now && Date.parse(t.dueAt) <= now + DAY_MS);
    const deadlines = urgent.map(t => `- ${t.name} (${t.id}, user ${t.userId}), deadline ${t.dueAt}`).join('\n');
    await notifyOwner(`provider_down:${down.since}`, `AI provider down (${down.kind}) since ${new Date(down.since).toISOString()}. Held tasks: ${tasks.length}.\nDeadlines in the next 24 hours:\n${deadlines || 'none'}`, 0);
}

/** Vision uses the same state as the chat provider. Aborts never change it. */
export async function reportProviderError(error: unknown, now = Date.now()): Promise<void> {
    if (isAbortLikeError(error)) return;
    const kind = classifyProviderError(error);
    setBotState('provider_last_error', JSON.stringify({kind, at: now}));
    if (kind !== 'credits' && kind !== 'auth') return;
    if (!outage()) {
        setBotState(STATE_KEY, JSON.stringify({since: now, kind}));
        recordEvent('provider_down', 'error', {data: {kind, since: now}});
    }
    await alertProviderDown(now);
}

export async function markProviderUp(now = Date.now(), startedAt = now): Promise<void> {
    setBotState('provider_last_success', new Date(now).toISOString());
    const down = outage();
    if (!down || startedAt < down.since) return;
    const heldTasks = getHeldProviderTasks(now).length;
    const downtimeMs = Math.max(0, now - down.since);
    setBotState(STATE_KEY, 'null');
    recordEvent('provider_up', 'info', {data: {downtimeMs, heldTasks}});
    await notifyOwner(`provider_up:${down.since}`, `AI provider recovered. Downtime: ${Math.round(downtimeMs / 60000)} minutes. Held tasks: ${heldTasks}.`, 0);
}

export function withProviderHealth(provider: AIProvider, now: () => number = Date.now): AIProvider {
    return {
        name: provider.name,
        async *streamChat(request) {
            const started = now();
            try {
                yield* provider.streamChat(request);
                // SDK iterators can end cleanly after an abort.
                if (!request.signal?.aborted) await markProviderUp(now(), started);
            } catch (error) {
                if (!request.signal?.aborted) await reportProviderError(error, now());
                throw error;
            }
        },
        async completeChat(request) {
            const started = now();
            let finished: number | undefined;
            let stopReason = 'error';
            try {
                const text = await provider.completeChat({...request, onUsage: usage => {
                    stopReason = usage.stop_reason ?? 'completed';
                    request.onUsage?.(usage);
                }});
                finished = now();
                if (stopReason === 'error') stopReason = 'completed';
                await markProviderUp(now(), started);
                return text;
            } catch (error) {
                finished = now();
                await reportProviderError(error, now());
                throw error;
            } finally {
                recordEvent('ai_call', 'info', {userId: request.userId, data: {
                    purpose: request.purpose ?? 'completion', model: request.model,
                    durationMs: Math.max(0, (finished ?? now()) - started), stopReason,
                }});
            }
        },
    };
}

let probing = false;
export async function probeProvider(provider: AIProvider, now: () => number = Date.now): Promise<void> {
    if (!isProviderDown() || probing) return;
    probing = true;
    const started = now();
    let responded = false;
    try {
        await alertProviderDown(now());
        await provider.completeChat({
            model: process.env.PROBE_MODEL || 'claude-haiku-5-5', maxTokens: 16,
            messages: [{role: 'user', content: 'Reply OK.'}], purpose: 'provider-probe',
            onUsage: usage => {
                responded = true;
                void recordAITokens(0, usage.input_tokens, usage.output_tokens, 'provider-probe', process.env.PROBE_MODEL || 'claude-haiku-5-5', usage.cache_read_tokens, usage.cache_creation_tokens)
                    .catch(error => console.warn('[provider-probe] token accounting failed:', error));
            },
        });
    } catch (error) {
        if (!responded) recordEvent('provider_probe_failed', 'warn', {data: {kind: classifyProviderError(error)}});
    } finally {
        probing = false;
        if (responded) await markProviderUp(now(), started);
    }
}

export function getProviderHealth() {
    const down = outage();
    const last = getBotState('provider_last_error');
    return {down: down !== null, downSince: down ? new Date(down.since).toISOString() : null,
        lastSuccessAt: getBotState('provider_last_success'),
        lastError: last ? JSON.parse(last) as {kind: string; at: number} : null};
}
