import type TelegramBot from 'node-telegram-bot-api';
import type {AIProvider} from './aiProvider';
import {AIService, messagesSinceUserWrote} from './aiService';
import {BATCH_REMINDER_PROMPT, getSystemPrompt} from './constants';
import {proactiveBlock} from './deliveryPolicy';
import {isProviderDown} from './providerHealth';
import {getTask, getRecentMessageHistory} from './userStore';
import type {Task} from './userStore';
import {nextPingFloor, settleRemindedTask} from './tools.tasks';
import {safeSend, stripSystemTags} from './telegramFormat';
import {formatDateHuman} from './dateUtils';
import {recordEvent} from './eventLog';

type ReminderDeps = {
    userId: number;
    tasks: Task[];
    bot: TelegramBot;
    provider: AIProvider;
    model: string;
    getCurrentInfo: (userId: number) => Promise<string>;
};

/** Called inside the per-user queue, after the minute tick pre-marks the batch. */
export async function deliverReminderBatch(deps: ReminderDeps): Promise<void> {
    const {userId, tasks, bot, provider, model} = deps;
    const survivors: Task[] = [];
    for (const task of tasks) {
        const fresh = await getTask(userId, task.id);
        if (fresh?.status === 'needs_replanning' && fresh.pingAt.getTime() === task.pingAt.getTime()) survivors.push(task);
    }
    if (!survivors.length) return;
    const settle = async (outcome: 'delivered' | 'undelivered' | 'held', now = new Date()) => {
        for (const task of survivors) await settleRemindedTask(userId, task.id, now, outcome, task.pingAt);
    };
    // The user or provider may have become unavailable while the callback waited.
    if (proactiveBlock(userId) || isProviderDown()) {
        await settle('held');
        return;
    }

    try {
        const memory = await deps.getCurrentInfo(userId);
        const anyAction = survivors.some(t => t.requiresAction);
        const remindedAt = new Date();
        const batch = survivors.map(t => ({
            id: t.id, name: t.name, requiresAction: t.requiresAction,
            annoyance: t.annoyance, dueAt: t.dueAt,
            earliestNextPing: t.requiresAction ? nextPingFloor(t, remindedAt) ?? undefined : undefined,
        }));
        const sinceUserWrote = messagesSinceUserWrote(await getRecentMessageHistory(userId, 8));
        let delivered = false;
        const result = await AIService.streamAIResponse({
            userId, userMessage: BATCH_REMINDER_PROMPT(memory, batch, sinceUserWrote),
            systemPromptCachePrefix: getSystemPrompt(), systemPrompt: '',
            bot, provider, model, addUserToHistory: false, addAssistantToHistory: true,
            proactive: true, enableToolCalls: anyAction,
            allowedTools: anyAction
                ? ['UpdateTask', 'MarkTaskFailed', 'MarkTaskComplete',
                   'GetTaskById', 'GetTasksByIdList', 'GetTasksByStatus', 'GetTasksByRoutine']
                : undefined,
            purpose: 'task-reminder', onTextDelivered: () => { delivered = true; },
        });
        if (result.providerError === 'credits' || result.providerError === 'auth'
            || isProviderDown() || proactiveBlock(userId)) {
            await settle('held', remindedAt);
            return;
        }
        if (!delivered) {
            const names = survivors.map(t => stripSystemTags(t.name)).join(', ');
            const floors = survivors.flatMap(t => t.requiresAction ? nextPingFloor(t, remindedAt) ?? [] : []);
            const comeBack = floors.length
                ? `, вернусь к этому ${formatDateHuman(new Date(Math.min(...floors.map(f => f.getTime()))))}`
                : '';
            const sent = await safeSend(bot, userId, `напомню: ${names}${comeBack} 🐺`, undefined, { proactive: true });
            if (sent) {
                delivered = true;
                for (const task of survivors) recordEvent('reminder_minimal', 'info', {userId, ref: task.id});
            }
        }
        await settle(isProviderDown() || proactiveBlock(userId) ? 'held' : delivered ? 'delivered' : 'undelivered', remindedAt);
    } catch (error) {
        console.error('❌ Batch reminder failed:', {userId, error: error instanceof Error ? error.message : String(error)});
        await settle(isProviderDown() || proactiveBlock(userId) ? 'held' : 'undelivered');
    }
}
