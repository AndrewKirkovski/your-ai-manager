import test, {beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import type {AIProvider} from '../aiProvider.ts';
import {blankUser, fakeBot, scriptedProvider, silentTurn, textTurn} from './ai-fixture.ts';
import {callback} from './index-fixture.ts';
import {DateTime} from 'luxon';

process.env.DB_PATH = ':memory:';
process.env.OWNER_USER_ID = '9000';
const {withProviderHealth, isProviderDown, reportProviderError, alertProviderDown, probeProvider, PROVIDER_DOWN_REPLY} = await import('../providerHealth.ts');
const {initOwnerAlerts} = await import('../ownerAlerts.ts');
const {AIService} = await import('../aiService.ts');
const {deliverReminderBatch} = await import('../reminderDelivery.ts');
const {runHistoryCompaction} = await import('../historyCompaction.ts');
const {runStyleScan} = await import('../styleScan.ts');
const {runCollisionFixer} = await import('../taskCollisionFixer.ts');
const {setUser, getUser, addUserTask, getTask, getBotState, setBotState, addMessageToHistory, getMessageHistoryWithIds, setUserUnreachable} = await import('../userStore.ts');
const db = (await import('../database.ts')).default;
const CREDIT_ERROR = new Error('Your credit balance is too low');
const NOW = Date.parse('2026-12-06T10:00:00Z');
const DAY_MS = 86400000;
let id = 9100;

beforeEach(async () => {
    db.exec('DELETE FROM tasks; DELETE FROM bot_state; DELETE FROM bot_events');
    await setUser(blankUser(9000));
    initOwnerAlerts(fakeBot().bot);
});

async function dueTask(requiresAction = true) {
    const userId = id++;
    await setUser({...blankUser(userId), chatId: userId});
    const task = {
        id: `outage-${userId}`, name: `Urgent doctor ${userId}`, requiresAction,
        status: 'needs_replanning' as const, annoyance: 'high' as const,
        pingAt: new Date(NOW - 60000), dueAt: new Date(NOW + 3600000),
        postponeCount: 0, createdAt: new Date(NOW),
    };
    await addUserTask(userId, task);
    return {userId, task};
}

const collect = async (provider: AIProvider, signal?: AbortSignal) => {
    for await (const _chunk of provider.streamChat({model: 'fixture', maxTokens: 16, messages: [], systemPrompt: '', signal})) { /* consume */ }
};

test('a credits error persists the outage and alerts once per day with urgent task names', async () => {
    const {task} = await dueTask();
    const {bot, sent} = fakeBot();
    initOwnerAlerts(bot);
    let clock = NOW;
    const {provider} = scriptedProvider([], () => { throw CREDIT_ERROR; });
    const healthy = withProviderHealth(provider, () => clock);
    const fail = () => healthy.completeChat({model: 'fixture', maxTokens: 16, messages: []});
    await assert.rejects(fail(), /credit balance/);
    assert.equal(isProviderDown(), true);
    assert.deepEqual(JSON.parse(getBotState('provider_health')!), {since: NOW, kind: 'credits', alertedAt: NOW});
    assert.equal(sent.length, 1);
    assert.match(sent[0], new RegExp(task.name));
    await assert.rejects(fail());
    clock += DAY_MS - 1;
    await alertProviderDown(clock);
    assert.equal(sent.length, 1);
    clock++;
    await alertProviderDown(clock);
    await alertProviderDown(clock);
    assert.equal(sent.length, 2);
});

test('stream credits and auth errors mark down, while aborts never change health', async () => {
    const fixture = scriptedProvider([() => { throw CREDIT_ERROR; }]);
    await assert.rejects(collect(withProviderHealth(fixture.provider)), /credit balance/);
    assert.equal(isProviderDown(), true);
    setBotState('provider_health', 'null');
    const auth = scriptedProvider([], () => { throw Object.assign(new Error('invalid API key'), {status: 401}); });
    await assert.rejects(withProviderHealth(auth.provider).completeChat({model: 'fixture', messages: [], maxTokens: 16}));
    assert.equal(JSON.parse(getBotState('provider_health')!).kind, 'auth');
    const aborted = Object.assign(new Error('credit balance request aborted'), {name: 'AbortError'});
    const down = getBotState('provider_health');
    await reportProviderError(aborted);
    assert.equal(getBotState('provider_health'), down);
    setBotState('provider_health', 'null');
    const fixtureAbort = scriptedProvider([() => { throw aborted; }]);
    await assert.rejects(collect(withProviderHealth(fixtureAbort.provider)));
    assert.equal(isProviderDown(), false);
});

test('an aborted stream that exits cleanly cannot recover the provider', async () => {
    await reportProviderError(CREDIT_ERROR);
    const controller = new AbortController();
    const fixture = scriptedProvider([() => { controller.abort(); return textTurn('partial'); }]);
    await collect(withProviderHealth(fixture.provider), controller.signal);
    assert.equal(isProviderDown(), true);
});

test('an outage during a reminder sends no minimal line and holds the original ping', async () => {
    for (const requiresAction of [true, false]) {
        setBotState('provider_health', 'null');
        const {userId, task} = await dueTask(requiresAction);
        const {bot, sent} = fakeBot();
        const fixture = scriptedProvider([() => { throw CREDIT_ERROR; }]);
        await deliverReminderBatch({userId, tasks: [task], bot, provider: withProviderHealth(fixture.provider), model: 'fixture', getCurrentInfo: async () => ''});
        assert.deepEqual(sent, []);
        assert.equal(fixture.requests.length, 1);
        const fresh = (await getTask(userId, task.id))!;
        assert.equal(fresh.status, 'pending');
        assert.equal(fresh.pingAt.getTime(), task.pingAt.getTime());
        assert.equal(fresh.undeliveredCount, 0);
        assert.equal(fresh.unansweredPings, 0);
    }
});

test('queued reminders recheck both provider health and user reachability before calling AI', async () => {
    for (const reason of ['provider', 'user']) {
        setBotState('provider_health', 'null');
        const {userId, task} = await dueTask();
        if (reason === 'provider') await reportProviderError(CREDIT_ERROR);
        else setUserUnreachable(userId, 'blocked');
        const fixture = scriptedProvider([]);
        const {bot, sent} = fakeBot();
        await deliverReminderBatch({userId, tasks: [task], bot, provider: fixture.provider, model: 'fixture',
            getCurrentInfo: async () => { throw new Error('held reminder must not build an AI prompt'); }});
        assert.equal(fixture.requests.length, 0);
        assert.deepEqual(sent, []);
        assert.equal((await getTask(userId, task.id))!.pingAt.getTime(), task.pingAt.getTime());
        assert.equal((await getTask(userId, task.id))!.status, 'pending');
    }
});

test('a task the user moved while the reminder was queued keeps the chat schedule', async () => {
    const {userId, task} = await dueTask();
    const {updateUserTask} = await import('../userStore.ts');
    const chosen = new Date(NOW + 3600000);
    await updateUserTask(userId, task.id, t => { t.status = 'pending'; t.pingAt = chosen; });
    const fixture = scriptedProvider([]);
    const {bot, sent} = fakeBot();
    await deliverReminderBatch({userId, tasks: [task], bot, provider: fixture.provider, model: 'fixture', getCurrentInfo: async () => ''});
    assert.equal(fixture.requests.length, 0);
    assert.deepEqual(sent, []);
    const fresh = (await getTask(userId, task.id))!;
    assert.equal(fresh.pingAt.getTime(), chosen.getTime());
    assert.equal(fresh.undeliveredCount, 0);
    assert.equal(fresh.unansweredPings, 0);
});

test('compaction, style scans and collision fixing skip without provider calls during an outage', async () => {
    const {userId} = await dueTask();
    for (let i = 0; i < 20; i++) await addMessageToHistory(userId, 'user', 'Длинное сообщение про планы, задачи, работу и расписание, чтобы выборки хватило для проверки стиля.');
    for (let i = 0; i < 8; i++) await addMessageToHistory(userId, 'assistant', `Reminder ${i}`);
    const before = await getMessageHistoryWithIds(userId);
    await reportProviderError(CREDIT_ERROR);
    const fixture = scriptedProvider([]);
    assert.equal(await runHistoryCompaction(fixture.provider, 'fixture'), 0);
    assert.equal(await runStyleScan(fixture.provider, 'fixture'), 0);
    await runCollisionFixer({bot: fakeBot().bot, provider: fixture.provider, model: 'fixture',
        enqueue: async () => { throw new Error('should not queue'); }, getCurrentInfo: async () => '', isUserAllowed: () => true});
    assert.equal(fixture.completions.length, 0);
    assert.equal(fixture.requests.length, 0);
    assert.deepEqual(await getMessageHistoryWithIds(userId), before);
});

test('the real minute tick leaves due tasks untouched while the provider is down', async () => {
    const {userId, task} = await dueTask();
    const {updateUserTask} = await import('../userStore.ts');
    await updateUserTask(userId, task.id, t => { t.status = 'pending'; });
    const before = await getTask(userId, task.id);
    await reportProviderError(CREDIT_ERROR);
    let queued = 0;
    const tick = callback('cron.schedule', '* * * * *', {
        routineTickRunning: false, proactiveBlock: () => null, isProviderDown, alertProviderDown,
        getCurrentTime: () => DateTime.fromMillis(NOW),
        getAllUsers: async () => [(await getUser(userId))!],
        getAllTasks: (await import('../userStore.ts')).getAllTasks,
        enqueuePerUser: async () => { queued++; }, updateUserTask,
    });
    await tick();
    assert.equal(queued, 0);
    assert.deepEqual(await getTask(userId, task.id), before);
});

test('a successful 16-token probe recovers health and sends one downtime and held-task alert', async () => {
    await dueTask();
    const {bot, sent} = fakeBot();
    initOwnerAlerts(bot);
    let clock = NOW;
    await reportProviderError(CREDIT_ERROR, clock);
    clock += 25 * 60000;
    const fixture = scriptedProvider([], () => 'OK');
    const provider = withProviderHealth(fixture.provider, () => clock);
    await probeProvider(provider, () => clock);
    assert.equal(isProviderDown(), false);
    assert.equal(fixture.completions.length, 1);
    assert.equal(fixture.completions[0].maxTokens, 16);
    assert.equal(fixture.completions[0].model, process.env.PROBE_MODEL || 'claude-haiku-5-5');
    assert.equal(sent.length, 2);
    assert.match(sent[1], /Downtime: 25 minutes/);
    assert.match(sent[1], /Held tasks: 1/);
    await probeProvider(provider, () => clock);
    assert.equal(fixture.completions.length, 1);
    assert.equal(sent.length, 2);
});

test('a probe recovers from a thinking-only response even when completion text is unusable', async () => {
    const {bot, sent} = fakeBot();
    initOwnerAlerts(bot);
    await reportProviderError(CREDIT_ERROR, NOW);
    const fixture = scriptedProvider([], request => {
        request.onUsage?.({input_tokens: 4, output_tokens: 16, stop_reason: 'max_tokens'});
        throw new Error('Completion unusable: max_tokens');
    });
    await probeProvider(withProviderHealth(fixture.provider, () => NOW + 1000), () => NOW + 1000);
    assert.equal(isProviderDown(), false);
    assert.equal(sent.length, 2);
    assert.match(sent[1], /recovered/);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM bot_events WHERE type='provider_probe_failed'").get() as {n: number}).n, 0);
});

test('credits and auth probe failures without usage keep the outage', async () => {
    for (const error of [CREDIT_ERROR, Object.assign(new Error('invalid API key'), {status: 401})]) {
        setBotState('provider_health', 'null');
        await reportProviderError(error, NOW);
        const before = getBotState('provider_health');
        const fixture = scriptedProvider([], () => { throw error; });
        await probeProvider(withProviderHealth(fixture.provider, () => NOW + 1000), () => NOW + 1000);
        assert.equal(getBotState('provider_health'), before);
    }
});

test('requests started before an outage cannot recover it when they finish later', async () => {
    for (const mode of ['stream', 'completion'] as const) {
        setBotState('provider_health', 'null');
        const {bot, sent} = fakeBot();
        initOwnerAlerts(bot);
        let clock = NOW;
        let release!: () => void;
        const pending = new Promise<void>(resolve => { release = resolve; });
        let signalStarted!: () => void;
        const started = new Promise<void>(resolve => { signalStarted = resolve; });
        const provider: AIProvider = {
            name: 'deferred',
            async *streamChat() { signalStarted(); await pending; yield* textTurn('ok'); },
            async completeChat() { signalStarted(); await pending; return 'ok'; },
        };
        const healthy = withProviderHealth(provider, () => clock);
        const request = mode === 'stream' ? collect(healthy)
            : healthy.completeChat({model: 'fixture', maxTokens: 16, messages: []});
        await started;
        clock += 1000;
        await reportProviderError(CREDIT_ERROR, clock);
        const before = getBotState('provider_health');
        clock += 1000;
        release();
        await request;
        assert.equal(getBotState('provider_health'), before, mode);
        assert.equal(sent.length, 1, mode);
        const fresh = withProviderHealth(scriptedProvider([textTurn('ok')], () => 'ok').provider, () => clock);
        if (mode === 'stream') await collect(fresh);
        else await fresh.completeChat({model: 'fixture', maxTokens: 16, messages: []});
        assert.equal(isProviderDown(), false, mode);
        assert.equal(sent.length, 2, mode);
    }
});

test('the first successful stream also recovers the provider', async () => {
    await reportProviderError(CREDIT_ERROR);
    const fixture = scriptedProvider([textTurn('ok')]);
    await collect(withProviderHealth(fixture.provider));
    assert.equal(isProviderDown(), false);
});

test('a user message during an outage is stored and gets the fixed reply without a provider call', async () => {
    const userId = id++;
    await setUser(blankUser(userId));
    await reportProviderError(CREDIT_ERROR);
    const fixture = scriptedProvider([]);
    const {bot, sent} = fakeBot();
    const result = await AIService.streamAIResponse({userId, userMessage: 'позвони врачу завтра', systemPrompt: '', bot, provider: fixture.provider, model: 'fixture'});
    assert.equal(result.providerError, 'credits');
    assert.deepEqual(sent, [PROVIDER_DOWN_REPLY]);
    assert.equal(fixture.requests.length, 0);
    assert.deepEqual((await getMessageHistoryWithIds(userId)).map(m => [m.role, m.content]), [['user', 'позвони врачу завтра']]);
});

test('a transient user reply failure keeps the availability hold until a successful reply', async () => {
    const {smartStore} = await import('../luxmedSmartStore.ts');
    const {availabilityReplyTurn} = await import('../luxmedConversation.ts');
    const userId = id++;
    await setUser(blankUser(userId));
    smartStore.draft(userId, {version: 1, timezone: 'Europe/Warsaw', originLocationId: 'home',
        windows: [{weekdays: [1, 2, 3, 4, 5], from: '08:00', to: '20:00'}], commitments: [],
        unresolved: [], softPreferences: [], maxTransitMinutes: 45, maxTaxiMinutes: 30, preparationConfirmed: false});
    const token = smartStore.hold(userId)!;
    const fail = () => { throw Object.assign(new Error('Overloaded'), {status: 529}); };
    const fixture = scriptedProvider([fail, fail, fail, textTurn('понял')]);
    const {bot, sent} = fakeBot();
    const options = {userId, systemPrompt: '', bot, provider: withProviderHealth(fixture.provider), model: 'fixture', enableToolCalls: false};
    const failed = await availabilityReplyTurn(userId, token, () => AIService.streamAIResponse({...options, userMessage: 'в четверг я занят'}));
    assert.equal(failed.providerError, 'transient');
    assert.equal(fixture.requests.length, 3);
    assert.equal(sent.length, 1);
    assert.equal(isProviderDown(), false);
    assert.equal(smartStore.policy(userId)!.holdToken, token);
    const succeeded = await availabilityReplyTurn(userId, token, () => AIService.streamAIResponse({...options, userMessage: 'расписание не менялось'}));
    assert.equal(succeeded.providerError, undefined);
    assert.equal(smartStore.policy(userId)!.holdToken, null);
});

test('vision credits failures report to the same persisted state', async () => {
    const {MediaParser} = await import('../mediaParser.ts');
    const parser = new MediaParser({bot: fakeBot().bot, openaiWhisper: null, visionModel: 'fixture',
        anthropic: {chat: {completions: {create: async () => { throw CREDIT_ERROR; }}}} as any});
    await assert.rejects((parser as any).analyzeImageBase64('fixture', 'describe', 9000), /credit balance/);
    assert.equal(isProviderDown(), true);
});

test('minimal reminders keep their delivered outcome and record one minimal event per task', async () => {
    const {userId, task} = await dueTask();
    const fixture = scriptedProvider([silentTurn()]);
    const {bot, sent} = fakeBot();
    await deliverReminderBatch({userId, tasks: [task], bot, provider: fixture.provider, model: 'fixture', getCurrentInfo: async () => ''});
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^напомню:/);
    const events = db.prepare('SELECT type FROM bot_events WHERE ref=?').all(task.id) as {type: string}[];
    assert.deepEqual(events.map(e => e.type), ['reminder_minimal', 'reminder_delivered']);
});

test('a permanent failure of the minimal send holds the task without counting a failed delivery', async () => {
    const {userId, task} = await dueTask();
    const fixture = scriptedProvider([silentTurn()]);
    const bot = {sendChatAction: async () => {}, sendMessage: async () => {
        throw new Error('ETELEGRAM: 403 Forbidden: bot was blocked by the user');
    }} as any;
    await deliverReminderBatch({userId, tasks: [task], bot, provider: fixture.provider, model: 'fixture', getCurrentInfo: async () => ''});
    const fresh = (await getTask(userId, task.id))!;
    assert.equal(fresh.status, 'pending');
    assert.equal(fresh.pingAt.getTime(), task.pingAt.getTime());
    assert.equal(fresh.undeliveredCount, 0);
});
