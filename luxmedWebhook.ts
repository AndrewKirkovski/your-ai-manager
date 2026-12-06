import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { smartStore } from './luxmedSmartStore';

export function queueLuxmedCallback(req: Request, res: Response): void {
    const { chatId, message } = req.body || {};
    if (typeof chatId !== 'string' || !/^-?\d+$/.test(chatId) || !Number.isSafeInteger(Number(chatId))
        || typeof message !== 'string' || !message.trim() || message.length > 20000) {
        res.status(400).json({ error: 'Invalid chatId or message' });
        return;
    }
    const user = smartStore.db.prepare('SELECT user_id FROM users WHERE chat_id=? OR user_id=? ORDER BY chat_id IS NULL LIMIT 1')
        .get(Number(chatId), Number(chatId)) as { user_id: number } | undefined;
    if (!user) {
        res.status(400).json({ error: 'Unknown chatId' });
        return;
    }
    smartStore.notify(`callback:${randomUUID()}`, user.user_id, message);
    res.json({ success: true });
}
