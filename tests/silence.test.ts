import test from 'node:test';
import assert from 'node:assert/strict';
import { DateTime } from 'luxon';
import { blankUser, fakeBot, scriptedProvider, textTurn } from './ai-fixture.ts';
import { callback } from './index-fixture.ts';

process.env.DB_PATH = ':memory:';
delete process.env.OWNER_USER_ID;
const store = await import('../userStore.ts');
const silence = await import('../tools.silence.ts');
const { proactiveBlock } = await import('../deliveryPolicy.ts');
const { safeSend } = await import('../telegramFormat.ts');
const { fireDueRoutine } = await import('../routineSchedule.ts');
const { settleRemindedTask } = await import('../tools.tasks.ts');
const { deliverReminderBatch } = await import('../reminderDelivery.ts');
const { runCollisionFixer } = await import('../taskCollisionFixer.ts');
const { AIService } = await import('../aiService.ts');
const { initOwnerAlerts, notifyOwner } = await import('../ownerAlerts.ts');
const { SmartBookingStore } = await import('../luxmedSmartStore.ts');
const db = (await import('../database.ts')).default;
let next = 22000;
const NOW = new Date('2026-12-06T08:00:20Z');

async function setup() {
    const userId = next++;
    await store.setUser({ ...blankUser(userId), chatId: userId });
    const routine = { id: `r${userId}`, name: 'Проверка', cron: '0 9 * * *', defaultAnnoyance: 'low' as const,
        requiresAction: true, isActive: true, stats: { completed: 0, failed: 0 }, createdAt: NOW };
    await store.addUserRoutine(userId, routine);
    return { userId, routine };
}

async function addTask(userId: number, routineId?: string, status: 'pending' | 'needs_replanning' = 'pending') {
    const task = { id: `${userId}-${routineId ?? 'oneoff'}-${status}`, name: 'Задача', routineId, requiresAction: true,
        status, annoyance: 'low' as const, pingAt: NOW, postponeCount: 0, createdAt: NOW };
    await store.addUserTask(userId, task);
    return task;
}

test('registered silence tool sets and clears columns, cancels routine tasks only and throttles owner alerts', async () => {
    const { userId, routine } = await setup();
    const owner = await setup();
    process.env.OWNER_USER_ID = String(owner.userId);
    const {bot, sent} = fakeBot(); initOwnerAlerts(bot);
    const { executeTool } = await import('../tools.ts');
    try {
        const tasks = [await addTask(userId, routine.id), await addTask(userId, routine.id, 'needs_replanning')];
        const oneoff = await addTask(userId);
        await executeTool('SetProactiveSilence', JSON.stringify({silent: true, reason: 'не пиши'}), userId);
        await executeTool('SetProactiveSilence', JSON.stringify({silent: true, reason: 'не пиши'}), userId);
        assert.equal(proactiveBlock(userId), 'silenced');
        assert.equal(store.proactiveSilence(userId)?.reason, 'не пиши');
        assert.ok(Number.isFinite(Date.parse(store.proactiveSilence(userId)!.silencedAt)));
        assert.equal(sent.length, 1);
        for (const task of tasks) assert.equal((await store.getTask(userId, task.id))?.closedReason, 'silenced');
        assert.equal((await store.getTask(userId, oneoff.id))?.status, 'pending');
        store.noteInbound(userId);
        assert.equal(proactiveBlock(userId), 'silenced');
        await executeTool('SetProactiveSilence', JSON.stringify({silent: false, reason: 'пиши снова'}), userId);
        assert.equal(proactiveBlock(userId), null);
        assert.deepEqual(db.prepare('SELECT silenced_at,silence_reason FROM users WHERE user_id=?').get(userId), {silenced_at: null, silence_reason: null});
    } finally { delete process.env.OWNER_USER_ID; }
});

test('real /stop and /resume command handler works without a model', async () => {
    const { userId } = await setup();
    const {bot, sent} = fakeBot();
    const handler = callback('bot.onText', /^\/(stop|resume)(?:@\w+)?\s*$/i.toString(), {
        serialTextHandler: (fn: unknown) => fn, SetProactiveSilence: silence.SetProactiveSilence,
        safeSend, bot, SILENCE_REPLY: silence.SILENCE_REPLY, RESUME_REPLY: silence.RESUME_REPLY,
    });
    const message = (text: string) => ({from: {id: userId}, chat: {id: userId}, text});
    await handler(message('/stop'), ['/stop', 'stop']);
    assert.equal(proactiveBlock(userId), 'silenced'); assert.match(sent[0], /\/resume/);
    await handler(message('/resume'), ['/resume', 'resume']);
    assert.equal(proactiveBlock(userId), null); assert.equal(sent.length, 2);
});

test('whole-message Russian and Polish phrases match with case, spaces and end punctuation only', () => {
    for (const phrase of ['не пиши', 'ничего не пиши', 'не пиши мне', 'nic nie pisz', 'nie pisz', '  NIC NIE PISZ!!!  ', 'Не Пиши Мне…']) assert.equal(silence.isSilencePhrase(phrase), true, phrase);
    for (const phrase of ['не пиши мне про работу', 'stop', 'nie piszę teraz', 'пожалуйста не пиши', 'не  пиши']) assert.equal(silence.isSilencePhrase(phrase), false, phrase);
});

async function incoming(userId: number, text: string, down: boolean) {
    const {bot, sent} = fakeBot();
    const pending = new Map<number, boolean>([[userId, true]]);
    let work: Promise<void> = Promise.resolve();
    const handler = callback('bot.on', 'message', {
        isAllowedUser: () => true, noteInbound: store.noteInbound, noteTelegramUpdate: store.noteTelegramUpdate, smartStore: {hold: () => null}, bot,
        setProactiveSilence: store.setProactiveSilence,
        enqueueSideEffects: (_id: number, fn: () => Promise<void>) => { work = fn(); return work; },
        getUser: store.getUser, setUser: store.setUser, isSilencePhrase: silence.isSilencePhrase,
        SetProactiveSilence: silence.SetProactiveSilence, addMessageToHistory: store.addMessageToHistory,
        notifyOwner,
        stripSystemTags: (s: string) => s, SILENCE_NOTE: silence.SILENCE_NOTE,
        SILENCE_REPLY: silence.SILENCE_REPLY, safeSend, isProviderDown: () => down,
        processIncomingMessage: async () => ({content: text, logIndicator: 'text'}), pendingUserInput: pending,
        softAbortIfPretext: () => {}, refreshBurstTimer: () => {},
        enqueuePerUser: () => { throw new Error('phrase must not start a separate fallback or greeting'); },
    });
    handler({from: {id: userId}, chat: {id: userId}, text});
    await work;
    assert.equal(proactiveBlock(userId), 'silenced');
    const history = await store.getRecentMessageHistory(userId, 10);
    assert.match(history.at(-1)!.content, /<system>Proactive silence is now on/);
    return {sent, pending};
}

test('phrase ingress keeps the normal model turn and adds a system note', async () => {
    const {userId} = await setup();
    const {sent, pending} = await incoming(userId, 'Nic nie pisz', false);
    assert.deepEqual(sent, []); assert.equal(pending.get(userId), true);
});

test('phrase ingress gives a fixed /resume reply during an outage, including for a new user', async () => {
    const existing = await setup();
    for (const userId of [existing.userId, next++]) {
        const {sent, pending} = await incoming(userId, 'не пиши', true);
        assert.equal(sent.length, 1); assert.match(sent[0], /\/resume/); assert.equal(pending.has(userId), false);
    }
});

test('stop commands and phrases apply silence before queued work can run', async () => {
    for (const text of ['/stop', 'не пиши']) {
        const {userId, routine} = await setup();
        const task = await addTask(userId, routine.id);
        let queued = 0;
        const handler = callback('bot.on', 'message', {
            isAllowedUser: () => true, noteInbound: store.noteInbound, noteTelegramUpdate: store.noteTelegramUpdate,
            isSilencePhrase: silence.isSilencePhrase, setProactiveSilence: store.setProactiveSilence,
            slashMessageNeedsIngressHold: () => false,
            smartStore: {hold: () => null}, bot: fakeBot().bot,
            enqueueSideEffects: () => { queued++; }, softAbortIfPretext: () => {}, refreshBurstTimer: () => {},
        });
        handler({from: {id: userId}, chat: {id: userId}, text});
        assert.equal(proactiveBlock(userId), 'silenced');
        assert.equal((await store.getTask(userId, task.id))?.closedReason, 'silenced');
        assert.equal(queued, text === '/stop' ? 0 : 1);
    }
});

test('silenced minute ticks claim routine slots without changing due one-off tasks or recording held events', async () => {
    const {userId, routine} = await setup();
    const task = await addTask(userId);
    store.setProactiveSilence(userId, true, 'test');
    const before = db.prepare('SELECT * FROM tasks WHERE user_id=? AND id=?').get(userId, task.id);
    let queued = 0;
    let now = NOW;
    const tick = callback('cron.schedule', '* * * * *', {
        routineTickRunning: false, getCurrentTime: () => DateTime.fromJSDate(now),
        alertProviderDown: async () => {}, getAllUsers: async () => [await store.getUser(userId)],
        fireDueRoutine, getAllTasks: store.getAllTasks, isProviderDown: () => false,
        updateUserTask: store.updateUserTask, proactiveBlock, settleRemindedTask,
        enqueuePerUser: () => { queued++; },
    });
    for (let minute = 0; minute < 4; minute++) {
        now = new Date(NOW.getTime() + minute * 60000);
        await tick();
    }
    assert.equal(queued, 0);
    assert.deepEqual(db.prepare('SELECT * FROM tasks WHERE user_id=? AND id=?').get(userId, task.id), before);
    assert.equal(db.prepare("SELECT 1 FROM bot_events WHERE type='reminder_held' AND user_id=?").get(userId), undefined);
    assert.equal((await store.getRoutine(userId, routine.id))?.lastFiredAt?.toISOString(), '2026-12-06T08:00:00.000Z');
});

test('a delayed silence phrase cannot restore silence after the resume command', async () => {
    const {userId} = await setup();
    const {bot, sent} = fakeBot();
    const queued: (() => Promise<void>)[] = [];
    let alerts = 0;
    const ingress = callback('bot.on', 'message', {
        isAllowedUser: () => true, noteInbound: store.noteInbound, noteTelegramUpdate: store.noteTelegramUpdate, smartStore: {hold: () => null}, bot,
        setProactiveSilence: store.setProactiveSilence, isSilencePhrase: silence.isSilencePhrase,
        enqueueSideEffects: (_id: number, fn: () => Promise<void>) => { queued.push(fn); },
        getUser: store.getUser, setUser: store.setUser, SetProactiveSilence: silence.SetProactiveSilence,
        notifyOwner: async () => { alerts++; }, isProviderDown: () => false,
        processIncomingMessage: async () => ({content: 'не пиши', logIndicator: 'text'}),
        SILENCE_NOTE: silence.SILENCE_NOTE, addMessageToHistory: store.addMessageToHistory,
        pendingUserInput: new Map(), softAbortIfPretext: () => {}, refreshBurstTimer: () => {},
        enqueuePerUser: () => { assert.fail('phrase processing must not fail'); },
    });
    const command = callback('bot.onText', /^\/(stop|resume)(?:@\w+)?\s*$/i.toString(), {
        serialTextHandler: (fn: unknown) => fn, SetProactiveSilence: silence.SetProactiveSilence,
        safeSend, bot, SILENCE_REPLY: silence.SILENCE_REPLY, RESUME_REPLY: silence.RESUME_REPLY,
    });
    const message = (text: string) => ({from: {id: userId}, chat: {id: userId}, text});
    ingress(message('не пиши'));
    assert.equal(proactiveBlock(userId), 'silenced');
    assert.equal(queued.length, 1);
    await command(message('/resume'), ['/resume', 'resume']);
    assert.equal(proactiveBlock(userId), null);
    assert.equal(sent.length, 1);
    await queued[0]();
    assert.equal(proactiveBlock(userId), null);
    assert.equal(alerts, 1);
});

test('an expired legacy LuxMed monitor sends no notification to a silenced user', async t => {
    const {userId} = await setup();
    const {bot, sent} = fakeBot();
    const {smartBooking} = await import('../luxmedSmartBooking.ts');
    t.mock.method(smartBooking, 'reconcile', async () => {});
    t.mock.method(smartBooking, 'refreshActiveReservations', async () => {});
    const {initLuxmedMonitor, runLuxmedMonitoringCycle} = await import('../luxmedMonitor.ts');
    initLuxmedMonitor(bot);
    store.saveLuxmedAccount(userId, userId, 'fixture');
    store.createLuxmedMonitoring({id: `expired-${userId}`, userId, accountId: userId,
        serviceId: 1, serviceName: 'Fixture', cityId: 1, cityName: 'Warszawa',
        clinicIds: null, doctorIds: null, englishOnly: false,
        dateFrom: '2000-01-01', dateTo: '2000-01-02', timeFrom: '00:00', timeTo: '23:59',
        autobook: false, rebookIfExists: false});
    store.setProactiveSilence(userId, true, 'test');
    await runLuxmedMonitoringCycle();
    assert.deepEqual(sent, []);
    assert.deepEqual(store.getActiveLuxmedMonitoringsByUser(userId), []);
});

test('queued reminder batches recheck silence and settle as held without model calls', async () => {
    const {userId} = await setup();
    const task = await addTask(userId, undefined, 'needs_replanning');
    store.setProactiveSilence(userId, true, 'test');
    const fixture = scriptedProvider([]); const {bot, sent} = fakeBot();
    await deliverReminderBatch({userId, tasks: [task], bot, provider: fixture.provider, model: 'fixture', getCurrentInfo: async () => ''});
    assert.equal(fixture.requests.length, 0); assert.deepEqual(sent, []);
    assert.equal((await store.getTask(userId, task.id))?.status, 'pending');
});

test('collision fixer skips silence at scan time and rechecks inside the queue', async () => {
    for (const silenceInQueue of [false, true]) {
        const {userId} = await setup();
        const at = new Date(Date.now() + 3600000);
        const first = await addTask(userId);
        await store.updateUserTask(userId, first.id, t => { t.pingAt = at; });
        await store.addUserTask(userId, {...first, id: `${first.id}-second`, pingAt: new Date(at.getTime() + 60000)});
        if (!silenceInQueue) store.setProactiveSilence(userId, true, 'test');
        const fixture = scriptedProvider([]); let queued = 0;
        await runCollisionFixer({bot: fakeBot().bot, provider: fixture.provider, model: 'fixture',
            enqueue: async (_id, work) => { queued++; store.setProactiveSilence(userId, true, 'test'); await work(); },
            getCurrentInfo: async () => '', isUserAllowed: id => id === userId});
        assert.equal(fixture.requests.length, 0); assert.equal(queued, silenceInQueue ? 1 : 0);
    }
});

test('held LuxMed outbox rows remain byte-for-byte unchanged and resume only after silence is lifted', async () => {
    const {userId} = await setup(); const outbox = new SmartBookingStore(db);
    const id = `notice-${userId}`; outbox.notify(id, userId, 'notice');
    store.setProactiveSilence(userId, true, 'test');
    const row = () => db.prepare('SELECT * FROM luxmed_notification_outbox WHERE id=?').get(id);
    const before = row(); let attempts = 0;
    const send = async () => { attempts++; return {message_id: 1}; };
    await outbox.deliver(send, id => proactiveBlock(id) === null);
    store.noteInbound(userId);
    await outbox.deliver(send, id => proactiveBlock(id) === null);
    assert.equal(attempts, 0); assert.deepEqual(row(), before);
    store.setProactiveSilence(userId, false, 'resume');
    await outbox.deliver(send, id => proactiveBlock(id) === null);
    assert.equal(attempts, 1);
});

test('safeSend suppresses proactive sends with an event, allows replies, and prioritizes unreachability', async () => {
    const {userId} = await setup(); store.setProactiveSilence(userId, true, 'test');
    const {bot, sent} = fakeBot();
    assert.equal(await safeSend(bot, userId, 'reminder', undefined, {proactive: true}), null);
    assert.equal(sent.length, 0);
    const event = db.prepare("SELECT data FROM bot_events WHERE type='send_suppressed' AND user_id=?").get(userId) as {data: string};
    assert.equal(JSON.parse(event.data).reason, 'silenced');
    assert.ok(await safeSend(bot, userId, 'reply'));
    store.setUserUnreachable(userId, 'test');
    assert.equal(proactiveBlock(userId), 'unreachable');
    assert.equal(await safeSend(bot, userId, 'reminder', undefined, {proactive: true}), null);
    assert.equal(sent.length, 1);
});

test('AI proactive turns pass suppression metadata to final sends', async () => {
    const {userId} = await setup(); const {bot, sent} = fakeBot();
    const fixture = scriptedProvider([() => { store.setProactiveSilence(userId, true, 'mid-turn'); return textTurn('Проверка'); }]);
    await AIService.streamAIResponse({userId, userMessage: 'remind', systemPrompt: '', bot, provider: fixture.provider,
        model: 'fixture', proactive: true, addUserToHistory: false, addAssistantToHistory: false});
    assert.deepEqual(sent, []);
});

test('owner alerts ignore silence and still respect unreachability', async () => {
    const {userId} = await setup(); process.env.OWNER_USER_ID = String(userId);
    const {bot, sent} = fakeBot(); initOwnerAlerts(bot);
    try {
        store.setProactiveSilence(userId, true, 'test');
        await notifyOwner(`silenced-owner-${userId}`, 'owner alert', 0);
        assert.equal(sent.length, 1);
        store.setUserUnreachable(userId, 'test');
        await notifyOwner(`unreachable-owner-${userId}`, 'owner alert', 0);
        assert.equal(sent.length, 1);
    } finally { delete process.env.OWNER_USER_ID; }
});
