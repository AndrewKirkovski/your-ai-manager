import { insertBotEvent, recentPollingEvent, updateBotEventData, pruneBotEvents } from './userStore';

type EventOptions = { userId?: number; ref?: string; data?: unknown };

function reportFailure(operation: string, error: unknown): void {
    try {
        const message = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, ' ');
        console.error(`[eventLog] Could not ${operation}: ${message}`);
    } catch { /* Logging must never interrupt the caller. */ }
}

/** Keep valid JSON and cap UTF-8 bytes, including truncation metadata. */
function eventData(data: unknown): string | null {
    if (data === undefined) return null;
    const json = JSON.stringify(data);
    if (json === undefined) return null;
    if (Buffer.byteLength(json) <= 2048) return json;
    const chars = Array.from(json);
    let low = 0, high = Math.min(chars.length, 2048);
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (Buffer.byteLength(JSON.stringify({ truncated: true, preview: chars.slice(0, mid).join('') })) <= 2048) low = mid;
        else high = mid - 1;
    }
    return JSON.stringify({ truncated: true, preview: chars.slice(0, low).join('') });
}

export function recordEvent(type: string, level: 'info' | 'warn' | 'error', opts: EventOptions = {}): void {
    try {
        const now = Date.now();
        let data = opts.data;
        if (type === 'polling_error') {
            const prior = recentPollingEvent(new Date(now - 60000).toISOString());
            const count = prior ? Number(JSON.parse(prior.data).count) + 1 : 1;
            // Bound the detail separately so the aggregate always retains count.
            data = { count, detail: eventData(opts.data)?.slice(0, 400) };
            if (prior) {
                updateBotEventData(prior.id, eventData(data)!);
                return;
            }
        }
        insertBotEvent(new Date(now).toISOString(), type, level, opts.userId, opts.ref, eventData(data));
    } catch (error) {
        reportFailure('record event', error);
    }
}

export function pruneEvents(now = Date.now()): void {
    try {
        pruneBotEvents(now);
    } catch (error) {
        reportFailure('prune events', error);
    }
}
