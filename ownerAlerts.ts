import type TelegramBot from 'node-telegram-bot-api';
import { getBotState, setBotState, isUserUnreachable } from './userStore';
import { recordEvent } from './eventLog';
import { safeSend } from './telegramFormat';

let botInstance: TelegramBot | null = null;
const sending = new Set<string>();

export function initOwnerAlerts(bot: TelegramBot): void {
    botInstance = bot;
}

export async function notifyOwner(key: string, text: string, minIntervalMs: number, now = Date.now()): Promise<boolean> {
    try {
        const ownerId = Number(process.env.OWNER_USER_ID);
        if (!Number.isSafeInteger(ownerId) || ownerId <= 0 || !botInstance || isUserUnreachable(ownerId)) {
            recordEvent('owner_alert_skipped', 'warn', { ref: key, data: { reason: !ownerId ? 'owner_unset' : !botInstance ? 'bot_unset' : 'owner_unavailable' } });
            return false;
        }
        const stateKey = `owner_alert:${key}`;
        const last = getBotState(stateKey);
        if (sending.has(key) || (last !== null && now - Number(last) < minIntervalMs)) return false;
        sending.add(key);
        try {
            // Reserve the interval before sending, including failed attempts.
            setBotState(stateKey, String(now));
            const sent = await safeSend(botInstance, ownerId, text, { parse_mode: undefined });
            if (!sent) recordEvent('owner_alert_failed', 'warn', { userId: ownerId, ref: key });
            return !!sent;
        } finally {
            sending.delete(key);
        }
    } catch (error) {
        recordEvent('owner_alert_failed', 'error', { ref: key, data: { error: error instanceof Error ? error.message : String(error) } });
        return false;
    }
}
