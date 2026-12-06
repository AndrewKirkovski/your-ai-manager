import test from 'node:test';
import assert from 'node:assert/strict';
import { DateTime } from 'luxon';
import { CronExpressionParser } from 'cron-parser';
import type TelegramBot from 'node-telegram-bot-api';
import { blankUser, fakeBot } from './ai-fixture.ts';
import { telegramBotOptions } from '../telegramBotOptions.ts';
import { callback } from './index-fixture.ts';

process.env.DB_PATH = ':memory:';
delete process.env.OWNER_USER_ID;
const store = await import('../userStore.ts');
const { safeSend } = await import('../telegramFormat.ts');
const { proactiveBlock, markUnreachable, handleMyChatMember } = await import('../deliveryPolicy.ts');
const { initOwnerAlerts, notifyOwner } = await import('../ownerAlerts.ts');
const db = (await import('../database.ts')).default;

const blocked = () => new Error('ETELEGRAM: 403 Forbidden: bot was blocked by the user');
function failingBot(error: unknown) {
    let attempts = 0;
    return { bot: { sendMessage: async () => { attempts++; throw error; } } as unknown as TelegramBot, attempts: () => attempts };
}
async function user(id: number) { await store.setUser({ ...blankUser(id), chatId: id }); }

test('production 403 text and structured 400 chat not found mark users unreachable', async () => {
    for (const [id, error] of [[101, blocked()], [102, { response: { body: { error_code: 400, description: 'Bad Request: chat not found' } } }]] as const) {
        await user(id);
        const { bot } = failingBot(error);
        assert.equal(await safeSend(bot, id, 'hello'), null);
        assert.equal(proactiveBlock(id), 'unreachable');
    }
});

test('all permanent 403 descriptions block while 429 and unrelated errors do not', async () => {
    let id = 110;
    for (const description of ['Forbidden: user is deactivated', 'Forbidden: bot was kicked', "Forbidden: bot can't initiate conversation with a user"]) {
        await user(++id);
        await safeSend(failingBot({ response: { body: { error_code: 403, description } } }).bot, id, 'hello');
        assert.equal(proactiveBlock(id), 'unreachable');
    }
    for (const error of [new Error('ETELEGRAM: 429 Too Many Requests: retry after 60'), new Error('network'),
        { response: { body: { error_code: 403, description: 'Forbidden: unrelated restriction' } } }]) {
        await user(++id);
        await safeSend(failingBot(error).bot, id, 'hello');
        assert.equal(proactiveBlock(id), null);
    }
});

test('chunked and plain text fallback failures use the same delivery policy', async () => {
    await user(120);
    const chunks = failingBot(blocked());
    await safeSend(chunks.bot, 120, 'word '.repeat(2000));
    assert.equal(chunks.attempts(), 1);
    assert.equal(proactiveBlock(120), 'unreachable');
    for (const [id, text] of [[121, 'short'], [122, 'word '.repeat(2000)]] as const) {
        await user(id);
        let attempts = 0;
        const bot = { sendMessage: async () => { throw ++attempts === 1 ? new Error("ETELEGRAM: 400 can't parse entities") : blocked(); } } as unknown as TelegramBot;
        await safeSend(bot, id, text);
        assert.equal(proactiveBlock(id), 'unreachable');
        assert.equal(attempts, 2);
    }
});

test('message ingress clears reachability and unanswered pings before the slash command return', async () => {
    await user(130);
    await store.addUserTask(130, { id: 'inbound', name: 'task', requiresAction: true, status: 'pending', annoyance: 'low', pingAt: new Date(), postponeCount: 0, createdAt: new Date() });
    db.prepare('UPDATE tasks SET unanswered_pings=4 WHERE user_id=130').run();
    await markUnreachable(130, 'blocked');
    const handler = callback('bot.on', 'message', {
        isAllowedUser: () => true, noteInbound: store.noteInbound, noteTelegramUpdate: store.noteTelegramUpdate, slashMessageNeedsIngressHold: () => false,
        isSilencePhrase: () => false, setProactiveSilence: store.setProactiveSilence,
    });
    handler({ from: { id: 130 }, chat: { id: 130 }, text: '/tasks' });
    assert.equal(proactiveBlock(130), null);
    const row = db.prepare('SELECT * FROM users WHERE user_id=130').get() as any;
    assert.equal(row.unreachable_at, null); assert.equal(row.unreachable_reason, null);
    assert.ok(Number.isFinite(Date.parse(row.last_inbound_at)));
    assert.equal((db.prepare("SELECT unanswered_pings FROM tasks WHERE id='inbound'").get() as any).unanswered_pings, 0);
    store.noteInbound(999);
    assert.equal(await store.getUser(999), undefined, 'inbound must not bypass new-user greeting bootstrap');
});

test('private my_chat_member kicked and member update reachability and group updates are ignored', async () => {
    await user(140);
    const handler = callback('bot.on', 'my_chat_member', { isAllowedUser: (id: number) => id === 140, handleMyChatMember, noteTelegramUpdate: store.noteTelegramUpdate, recordEvent: () => {} });
    const update = (type: string, status: string) => ({ from: { id: 140 }, chat: { id: 140, type }, new_chat_member: { status } });
    handler(update('private', 'kicked'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(proactiveBlock(140), 'unreachable');
    handler(update('group', 'member'));
    assert.equal(proactiveBlock(140), 'unreachable');
    handler(update('private', 'member'));
    assert.equal(proactiveBlock(140), null);
    const params = (telegramBotOptions().polling as TelegramBot.PollingOptions).params!;
    assert.ok(JSON.parse(params.allowed_updates as unknown as string).includes('my_chat_member'));
});

test('my_chat_member checks the sender and unknown users create no rows, events or owner alerts', async () => {
    await user(141); await user(142);
    process.env.OWNER_USER_ID = '141';
    const {bot, sent} = fakeBot();
    initOwnerAlerts(bot);
    const before = db.prepare('SELECT * FROM bot_events ORDER BY id').all();
    const handler = callback('bot.on', 'my_chat_member', {
        isAllowedUser: (id: number) => id === 143, handleMyChatMember, noteTelegramUpdate: store.noteTelegramUpdate, recordEvent: () => {},
    });
    const update = (sender: number, chat: number) => ({from: {id: sender}, chat: {id: chat, type: 'private'}, new_chat_member: {status: 'kicked'}});
    try {
        handler(update(142, 142)); // Known user, disallowed sender.
        handler(update(142, 143)); // Allowed chat, disallowed sender.
        handler(update(143, 143)); // Allowed sender with no user row.
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(proactiveBlock(142), null);
        assert.equal(await store.getUser(143), undefined);
        assert.equal(store.setUserUnreachable(144, 'blocked'), false);
        assert.equal(await store.getUser(144), undefined);
        assert.deepEqual(db.prepare('SELECT * FROM bot_events ORDER BY id').all(), before);
        assert.deepEqual(sent, []);
    } finally { delete process.env.OWNER_USER_ID; }
});

test('owner receives one plain text alert per transition and persistent key interval', async () => {
    await user(150); await user(151);
    process.env.OWNER_USER_ID = '150';
    const sent: { id: number | string; text: string; opts: any }[] = [];
    const { bot: receipt } = fakeBot();
    initOwnerAlerts({ sendMessage: async (id: number, text: string, opts: any) => {
        sent.push({ id, text, opts }); return receipt.sendMessage(id, text, opts);
    } } as unknown as TelegramBot);
    try {
        const { bot } = failingBot(blocked());
        await Promise.all([safeSend(bot, 151, 'one'), safeSend(bot, 151, 'two')]);
        assert.equal(sent.length, 1); assert.equal(sent[0].id, 150);
        assert.equal(sent[0].opts.parse_mode, undefined);
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM bot_events WHERE type='user_unreachable' AND user_id=151").get() as any).n, 1);
        store.noteInbound(151); await safeSend(bot, 151, 'three');
        assert.equal(sent.length, 1, 'state interval applies after another transition');
        db.prepare("UPDATE bot_state SET value=? WHERE key='owner_alert:unreachable:151'").run(String(Date.now() - 86400001));
        store.noteInbound(151); await safeSend(bot, 151, 'four');
        assert.equal(sent.length, 2);
        await Promise.all([notifyOwner('concurrent', '<plain & text>', 10000), notifyOwner('concurrent', 'other', 10000)]);
        assert.equal(sent.length, 3); assert.equal(sent[2].text, '<plain & text>');
    } finally { delete process.env.OWNER_USER_ID; }
});

test('missing or unreachable owner is recorded without sending and failed owner sends never recurse', async () => {
    await user(160);
    let attempts = 0;
    initOwnerAlerts({ sendMessage: async () => { attempts++; throw blocked(); } } as unknown as TelegramBot);
    await notifyOwner('unset', 'hello', 0);
    assert.equal(attempts, 0);
    process.env.OWNER_USER_ID = '160';
    try {
        await assert.doesNotReject(() => notifyOwner('self-failure', 'hello', 0));
        assert.equal(proactiveBlock(160), 'unreachable');
        await notifyOwner('already-unreachable', 'hello', 0);
        assert.equal(attempts, 1);
        assert.ok((db.prepare("SELECT COUNT(*) AS n FROM bot_events WHERE type='owner_alert_skipped'").get() as any).n >= 2);
    } finally { delete process.env.OWNER_USER_ID; }
});

test('owner alert interval also limits temporary send failures', async () => {
    await user(165);
    process.env.OWNER_USER_ID = '165';
    const failing = failingBot(new Error('ETELEGRAM: 429 Too Many Requests: retry after 60'));
    initOwnerAlerts(failing.bot);
    try {
        await notifyOwner('temporary-failure', 'hello', 60000);
        await notifyOwner('temporary-failure', 'hello', 60000);
        assert.equal(failing.attempts(), 1);
        assert.equal(proactiveBlock(165), null);
    } finally { delete process.env.OWNER_USER_ID; }
});

test('minute tick holds unreachable tasks and records the skipped routine slot', async () => {
    await user(170);
    await store.addUserRoutine(170, { id: 'routine', name: 'routine', cron: '* * * * *', defaultAnnoyance: 'low', requiresAction: true, isActive: true, stats: { completed: 0, failed: 0 }, createdAt: new Date() });
    await store.addUserTask(170, { id: 'due', name: 'due', requiresAction: true, status: 'pending', annoyance: 'low', pingAt: new Date(Date.now() - 60000), postponeCount: 0, createdAt: new Date() });
    const beforeTasks = db.prepare('SELECT * FROM tasks WHERE user_id=170').all();
    const { fireDueRoutine } = await import('../routineSchedule.ts');
    const { settleRemindedTask } = await import('../tools.tasks.ts');
    let now = DateTime.now();
    await markUnreachable(170, 'blocked');
    let queued = 0;
    const { bot, sent } = fakeBot();
    const tick = callback('cron.schedule', '* * * * *', {
        routineTickRunning: false, proactiveBlock, getCurrentTime: () => now,
        fireDueRoutine, getAllTasks: store.getAllTasks, settleRemindedTask,
        alertProviderDown: async () => {}, isProviderDown: () => false,
        getAllUsers: async () => [await store.getUser(170)], CronExpressionParser,
        textify: (s: string) => s, generateShortId: store.generateShortId, addUserTask: store.addUserTask,
        updateUserTask: store.updateUserTask, bot,
        enqueuePerUser: async () => { queued++; }, BOT_TZ: 'Europe/Warsaw',
    });
    await tick();
    assert.equal(queued, 0); assert.equal(sent.length, 0);
    assert.deepEqual(db.prepare('SELECT * FROM tasks WHERE user_id=170').all(), beforeTasks);
    assert.ok((await store.getRoutine(170, 'routine'))?.lastFiredAt);
    assert.equal((await store.getRoutine(170, 'routine'))?.unansweredStreak, 0);
    store.noteInbound(170);
    await tick();
    assert.equal(queued, 1, 'reachable user resumes proactive work');
    assert.equal((await store.getAllTasks(170)).length, 1, 'blocked slot is not replayed within the same minute');
    now = now.plus({minutes: 1});
    await tick();
    assert.equal((await store.getAllTasks(170)).length, 2, 'routine fires after reachability returns');
});

test('cancelled tasks are terminal in cleanup and are never selected as pending', async () => {
    await user(180);
    await store.addUserTask(180, { id: 'cancelled', name: 'cancelled', requiresAction: true, status: 'cancelled', annoyance: 'low', pingAt: new Date(), postponeCount: 0, createdAt: new Date() });
    const { GetTasksByStatus } = await import('../tools.tasks.ts');
    assert.equal((await GetTasksByStatus.execute({ userId: '180' })).count, 0);
    assert.equal((await GetTasksByStatus.execute({ userId: '180', status: 'cancelled' })).count, 1);
    assert.equal(await store.cleanupOldTasks(180, 0), 1);
});

test('LuxMed outbox skips unreachable users without attempts or events and resumes after inbound', async () => {
    await user(190);
    const { SmartBookingStore } = await import('../luxmedSmartStore.ts');
    const outbox = new SmartBookingStore(db);
    outbox.notify('unreachable-notice', 190, 'LuxMed notification');
    db.prepare('UPDATE luxmed_notification_outbox SET last_attempt_at=0 WHERE id=?').run('unreachable-notice');
    await markUnreachable(190, 'blocked');
    const row = () => db.prepare('SELECT * FROM luxmed_notification_outbox WHERE id=?').get('unreachable-notice') as {
        last_attempt_at: number | null; delivered_at: number | null;
    };
    const before = row();
    const eventsBefore = db.prepare('SELECT * FROM bot_events ORDER BY id').all();
    const sent: { userId: number; message: string }[] = [];
    const send = async (userId: number, message: string) => {
        sent.push({ userId, message });
        return { message_id: 1 };
    };
    const canDeliver = (userId: number) => proactiveBlock(userId) === null;

    await outbox.deliver(send, canDeliver);
    await outbox.deliver(send, canDeliver);
    assert.deepEqual(sent, []);
    assert.deepEqual(row(), before);
    assert.deepEqual(db.prepare('SELECT * FROM bot_events ORDER BY id').all(), eventsBefore);

    store.noteInbound(190);
    await outbox.deliver(send, canDeliver);
    assert.deepEqual(sent, [{ userId: 190, message: 'LuxMed notification' }]);
    assert.ok(row().last_attempt_at! > 0);
    assert.ok(row().delivered_at! > 0);
});

test('LuxMed outbox delivers past 25 unreachable rows without changing them or recording events', async () => {
    await user(191); await user(192);
    const { SmartBookingStore } = await import('../luxmedSmartStore.ts');
    const outbox = new SmartBookingStore(db);
    for (let i = 0; i < 25; i++) outbox.notify(`blocked-notice:${i}`, 191, `Blocked notification ${i}`);
    db.prepare('UPDATE luxmed_notification_outbox SET created_at=0 WHERE user_id=?').run(191);
    outbox.notify('reachable-notice', 192, 'Reachable notification');
    await markUnreachable(191, 'blocked');

    const blockedRows = () => db.prepare('SELECT * FROM luxmed_notification_outbox WHERE user_id=? ORDER BY id').all(191);
    const before = blockedRows();
    assert.equal(before.length, 25);
    const eventsBefore = db.prepare('SELECT * FROM bot_events ORDER BY id').all();
    const sent: { userId: number; message: string }[] = [];

    await outbox.deliver(async (userId, message) => {
        sent.push({ userId, message });
        return { message_id: 1 };
    }, userId => proactiveBlock(userId) === null);

    assert.deepEqual(sent, [{ userId: 192, message: 'Reachable notification' }]);
    assert.deepEqual(blockedRows(), before);
    assert.deepEqual(db.prepare('SELECT * FROM bot_events ORDER BY id').all(), eventsBefore);
    const delivered = db.prepare('SELECT last_attempt_at, delivered_at FROM luxmed_notification_outbox WHERE id=?')
        .get('reachable-notice') as { last_attempt_at: number | null; delivered_at: number | null };
    assert.ok(delivered.last_attempt_at! > 0);
    assert.ok(delivered.delivered_at! > 0);
});
