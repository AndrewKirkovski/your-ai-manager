import type { Tool } from './tool.types';
import { setProactiveSilence } from './userStore';
import { notifyOwner } from './ownerAlerts';

export const SILENCE_REPLY = 'молчу, первым писать не буду 🐺 захочешь вернуть напоминания — /resume';
export const RESUME_REPLY = 'снова буду напоминать 🐺';
export const SILENCE_NOTE = '<system>Proactive silence is now on. Do not turn it off unless the user clearly asks you to write again.</system>';

export function isSilencePhrase(text: string): boolean {
    const phrase = text.trim().replace(/[\p{P}\s]+$/u, '').toLowerCase();
    return ['не пиши', 'ничего не пиши', 'не пиши мне', 'nic nie pisz', 'nie pisz'].includes(phrase);
}

export const SetProactiveSilence: Tool = {
    name: 'SetProactiveSilence',
    description: 'Turn proactive silence on when the user asks the bot to stop writing first. Turn it off only when the user clearly asks the bot to write again. Ordinary user messages do not lift silence.',
    parameters: {
        type: 'object',
        properties: {
            silent: { type: 'boolean', description: 'Whether proactive messages are silenced' },
            reason: { type: 'string', description: 'The user request for silence or resuming' },
        },
        required: ['silent', 'reason'],
    },
    execute: async ({ userId, silent, reason }: { userId: number; silent: boolean; reason: string }) => {
        if (typeof silent !== 'boolean' || typeof reason !== 'string') throw new Error('silent must be a boolean and reason must be a string');
        setProactiveSilence(userId, silent, reason);
        if (silent) await notifyOwner(`silenced:${userId}`, `Telegram user ${userId} enabled proactive silence: ${reason}`, 24 * 3600000);
        return { success: true, silent };
    },
};
