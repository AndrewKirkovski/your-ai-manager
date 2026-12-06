import type TelegramBot from 'node-telegram-bot-api';
import { isUserUnreachable, setUserUnreachable, markReachable, proactiveSilence } from './userStore';
import { recordEvent } from './eventLog';
import { notifyOwner } from './ownerAlerts';

export function proactiveBlock(userId: number): 'unreachable' | 'silenced' | null {
    return isUserUnreachable(userId) ? 'unreachable' : proactiveSilence(userId) ? 'silenced' : null;
}

export async function markUnreachable(userId: number, reason: string): Promise<void> {
    try {
        if (!setUserUnreachable(userId, reason)) return;
        recordEvent('user_unreachable', 'warn', { userId, data: { reason } });
        await notifyOwner(`unreachable:${userId}`, `Telegram user ${userId} is unreachable: ${reason}`, 24 * 3600000);
    } catch (error) {
        recordEvent('delivery_policy_failed', 'error', { userId, data: { error: error instanceof Error ? error.message : String(error) } });
    }
}

/** Telegram API errors may carry a structured body or only ETELEGRAM text. */
export async function noteDeliveryError(chatId: number | string, error: unknown): Promise<boolean> {
    const userId = Number(chatId);
    if (!Number.isSafeInteger(userId) || userId <= 0) return false;
    const err = error as { response?: { body?: { error_code?: number; description?: string } }; message?: string } | null;
    const body = err?.response?.body;
    const message = err?.message ?? String(error);
    const code = body?.error_code ?? Number(message.match(/ETELEGRAM:\s*(\d{3})\b/i)?.[1]);
    const reason = body?.description ?? message;
    const permanent = (code === 403 && /blocked|deactivated|kicked|can't initiate conversation/i.test(reason))
        || (code === 400 && /\bchat not found\b/i.test(reason));
    if (permanent) await markUnreachable(userId, reason);
    return permanent;
}

export async function handleMyChatMember(update: TelegramBot.ChatMemberUpdated): Promise<void> {
    if (update.chat.type !== 'private') return;
    if (update.new_chat_member.status === 'kicked') await markUnreachable(update.chat.id, 'Telegram private chat membership: kicked');
    else if (update.new_chat_member.status === 'member') markReachable(update.chat.id);
}
