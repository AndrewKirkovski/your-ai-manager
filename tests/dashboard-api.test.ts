import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {serve, jsonPost, cookieFrom} from './web-fixture.ts';
import {blankUser} from './ai-fixture.ts';

process.env.DB_PATH = ':memory:';
process.env.WEB_AUTH_TOKEN = 'fixture-api-token';
const {createApp} = await import('../webServer.ts');
const store = await import('../userStore.ts');
const {recordEvent} = await import('../eventLog.ts');
const {settleRemindedTask} = await import('../tools.tasks.ts');
const db = (await import('../database.ts')).default;
const now = Date.now();

test('dashboard routes expose health, spend, reminders, routines, history and filtered paged events', async () => {
    await store.setUser(blankUser(42));
    await store.addMessageToHistory(42, 'assistant', '<system>Compacted summary of old messages');
    await store.addMessageToHistory(42, 'user', 'hello');
    await store.addUserRoutine(42, {id: 'routine1', name: 'Walk', cron: '0 10 * * *', defaultAnnoyance: 'low', requiresAction: true, isActive: true, stats: {completed: 0, failed: 0}, createdAt: new Date(now)});
    await store.addUserTask(42, {id: 'task1', name: 'Walk', routineId: 'routine1', requiresAction: true, status: 'pending', annoyance: 'low', pingAt: new Date(now), createdAt: new Date(now), postponeCount: 0});
    store.noteInbound(42);
    db.prepare('UPDATE routines SET unanswered_streak=3,backoff_until=?,last_delivered_at=? WHERE id=?')
        .run(new Date(now + 60000).toISOString(), new Date(now).toISOString(), 'routine1');
    store.noteTelegramUpdate(now);
    store.noteTelegramUpdate(now + 1000);
    assert.equal(store.getBotState('telegram_last_update'), new Date(now).toISOString());
    store.setProactiveSilence(42, true, 'requested');
    store.setUserUnreachable(42, 'blocked');
    store.insertBotEvent(new Date(now).toISOString(), 'history_compaction', 'info', 42, undefined, '{}');
    store.insertBotEvent(new Date(now).toISOString(), 'polling_error', 'error', undefined, undefined, '{"count":3}');
    for (const type of ['reminder_delivered', 'reminder_undelivered', 'reminder_held', 'reminder_minimal', 'reminder_cap']) store.insertBotEvent(new Date(now).toISOString(), type, 'info', 42, 'task1', '{}');
    store.snapshotHistory(now);
    store.snapshotHistory(now);
    store.runDatabaseQuickCheck(now);
    const client = await serve(createApp({now: () => now, sidecarHealth: async () => true}));
    try {
        const cookie = cookieFrom(await client.request('/api/login', jsonPost({token: process.env.WEB_AUTH_TOKEN})));
        const get = async (path: string) => {
            const response = await client.request('/api/dash/'+path, {headers: {cookie}});
            assert.equal(response.status, 200, path);
            return response.json();
        };
        const health = await get('health');
        assert.equal(health.luxmed.reachable, true);
        assert.ok(health.luxmed.latencyMs >= 0);
        assert.equal(health.provider.down, false);
        assert.equal(health.telegram.pollingErrorsLastHour, 3);
        assert.equal(health.telegram.lastUpdateAt, new Date(now).toISOString());
        assert.ok(health.disk.freeBytes > 0);
        assert.equal(health.database.bytes, 0);
        assert.equal(health.integrity.result, 'ok');
        const spend = await get('spend');
        assert.equal(spend.series.length, 30);
        assert.equal(spend.global.cost_usd, 0);
        const reminders = await get('reminders');
        assert.equal(reminders.series.length, 14);
        assert.equal(reminders.series.at(-1).reminder_delivered, 1);
        assert.equal(reminders.series.at(-1).reminder_cap, 1);
        const users = await get('users');
        assert.equal(users.users.length, 1);
        assert.equal(users.users[0].silenceReason, 'requested');
        assert.equal(users.users[0].unreachableReason, 'blocked');
        assert.equal(users.users[0].routines.length, 1);
        assert.equal(users.users[0].routines[0].lastDeliveredAt, new Date(now).toISOString());
        assert.equal(users.users[0].routines[0].unansweredStreak, 3);
        assert.equal(users.users[0].routines[0].backoffUntil, new Date(now + 60000).toISOString());
        const history = await get('history');
        assert.equal(history.users[0].rows, 2);
        assert.equal(history.users[0].compactedRows, 1);
        assert.equal(history.users[0].lastCompactionAt, new Date(now).toISOString());
        assert.equal(history.users[0].lastCompaction.type, 'history_compaction');
        assert.equal(history.series.length, 1);
        for (let i = 0; i < 5; i++) recordEvent('fixture_page', 'warn', {userId: 42, data: {i}});
        const page1 = await get('events?type=fixture_page&level=warn&user_id=42&limit=2');
        assert.equal(page1.events.length, 2);
        assert.ok(page1.events[0].id > page1.events[1].id);
        const page2 = await get('events?type=fixture_page&limit=2&before_id='+page1.nextBeforeId);
        assert.ok(page2.events.every((event: {id: number}) => event.id < page1.nextBeforeId));
        const page3 = await get('events?type=fixture_page&limit=2&before_id='+page2.nextBeforeId);
        assert.equal(page3.events.length, 1);
        assert.equal(page3.nextBeforeId, null);
        assert.ok((await get('events?type=&level=&user_id=&before_id=&limit=100')).events.length > 0);
        const resume = await client.request('/api/dash/users/42/resume', {method: 'POST', headers: {cookie}});
        assert.equal(resume.status, 200);
        assert.equal(store.proactiveSilence(42), null);
        assert.equal((await client.request('/api/dash/users/nope/resume', {method: 'POST', headers: {cookie}})).status, 400);
        assert.equal((await client.request('/api/dash/events?before_id=bad', {headers: {cookie}})).status, 400);
    } finally { await client.close(); }
});

test('dashboard last delivery survives routine backoff and an inbound reply', async () => {
    await store.setUser(blankUser(43));
    const slot = new Date(now - 60000);
    await store.addUserRoutine(43, {id: 'routine2', name: 'Walk', cron: '0 10 * * *', defaultAnnoyance: 'low', requiresAction: true, isActive: true, stats: {completed: 0, failed: 0}, createdAt: slot});
    const policy = {baseInterval: () => 86400000, blocked: false, taskName: 'Walk'};
    const task = store.fireRoutineSlot(43, 'routine2', slot, slot, policy)!;
    assert.ok(task);
    await settleRemindedTask(43, task.id, new Date(now));
    const delivered = store.readDashboardEvents({type: 'reminder_delivered', userId: 43, limit: 1})[0];
    assert.equal(delivered.ref, task.id);
    store.insertBotEvent(new Date(now - 86400000).toISOString(), 'reminder_delivered', 'info', 43, task.id, null);
    store.insertBotEvent(new Date(now + 60000).toISOString(), 'reminder_undelivered', 'warn', 43, task.id, null);
    store.insertBotEvent(new Date(now + 60000).toISOString(), 'reminder_delivered', 'info', 42, task.id, null);
    const client = await serve(createApp({now: () => now, sidecarHealth: async () => true}));
    try {
        const cookie = cookieFrom(await client.request('/api/login', jsonPost({token: process.env.WEB_AUTH_TOKEN})));
        const routine = async () => {
            const response = await client.request('/api/dash/users', {headers: {cookie}});
            assert.equal(response.status, 200);
            const data = await response.json();
            return data.users.find((user: {userId: number}) => user.userId === 43).routines[0];
        };
        assert.equal((await routine()).lastDeliveredAt, delivered.ts);
        const nextSlot = new Date(slot.getTime() + 86400000);
        store.fireRoutineSlot(43, 'routine2', nextSlot, nextSlot, policy);
        assert.equal((await routine()).lastDeliveredAt, delivered.ts);
        assert.equal((await routine()).unansweredStreak, 1);
        store.noteInbound(43);
        const afterReply = await routine();
        assert.equal(afterReply.lastDeliveredAt, delivered.ts);
        assert.equal(afterReply.unansweredStreak, 0);
        assert.equal(afterReply.backoffUntil, null);
        assert.equal((await store.getRoutine(43, 'routine2'))!.lastDeliveredAt, undefined);
    } finally { await client.close(); }
});

test('dashboard deliveries use the newest event per routine and user', async () => {
    for (const userId of [44, 45]) await store.setUser(blankUser(userId));
    for (const [userId, id] of [[44, 'delivery-a'], [44, 'delivery-b'], [44, 'null'], [45, 'delivery-c']] as const) {
        await store.addUserRoutine(userId, {id, name: id, cron: '0 10 * * *', defaultAnnoyance: 'low', requiresAction: true, isActive: true, stats: {completed: 0, failed: 0}, createdAt: new Date(now)});
    }
    for (const [userId, id, routineId] of [[44, 'delivery-task-a1', 'delivery-a'], [44, 'delivery-task-a2', 'delivery-a'],
        [44, 'delivery-task-b', 'delivery-b'], [45, 'delivery-task-c', 'delivery-c'], [45, 'delivery-task-wrong-user', 'delivery-b'],
        [44, 'delivery-task-standalone', undefined]] as const) {
        await store.addUserTask(userId, {id, routineId, name: id, requiresAction: true, status: 'pending', annoyance: 'low', pingAt: new Date(now), createdAt: new Date(now), postponeCount: 0});
    }
    const latest = new Date(now - 1000).toISOString();
    const earlier = new Date(now - 60000).toISOString();
    const future = new Date(now + 60000).toISOString();
    store.insertBotEvent(latest, 'reminder_delivered', 'info', 44, 'delivery-task-a2', null);
    store.insertBotEvent(earlier, 'reminder_delivered', 'info', 44, 'delivery-task-a1', null);
    store.insertBotEvent(earlier, 'reminder_delivered', 'info', 45, 'delivery-task-c', null);
    store.insertBotEvent(future, 'reminder_undelivered', 'warn', 44, 'delivery-task-b', null);
    store.insertBotEvent(future, 'reminder_delivered', 'info', 45, 'delivery-task-a1', null);
    store.insertBotEvent(future, 'reminder_delivered', 'info', 45, 'delivery-task-wrong-user', null);
    store.insertBotEvent(future, 'reminder_delivered', 'info', 44, 'delivery-task-standalone', null);
    const users = store.readDashboardUsers();
    const routines = (userId: number) => users.find(user => user.userId === userId)!.routines;
    assert.deepEqual(routines(44).map(routine => [routine.id, routine.lastDeliveredAt]), [['delivery-a', latest], ['delivery-b', null], ['null', null]]);
    assert.deepEqual(routines(45).map(routine => [routine.id, routine.lastDeliveredAt]), [['delivery-c', earlier]]);
});

test('dashboard refresh preserves older event pages, including the final page', async () => {
    const elements = new Map<string, {hidden: boolean; innerHTML: string; textContent: string; disabled: boolean; addEventListener: () => void}>();
    const element = (id: string) => {
        if (!elements.has(id)) elements.set(id, {hidden: true, innerHTML: '', textContent: '', disabled: false, addEventListener() {}});
        return elements.get(id)!;
    };
    const eventRequests: (string | null)[] = [];
    const responses: Record<string, unknown> = {
        health: {telegram: {}, provider: {}, luxmed: {}, disk: {}, database: {}},
        spend: {users: {}, totals: {}, global: {}, series: []}, reminders: {series: [], openTasks: []},
        users: {users: []}, history: {users: [], series: []},
    };
    let refresh = () => {};
    const context = vm.createContext({
        document: {visibilityState: 'visible', getElementById: element, querySelectorAll: () => [], addEventListener() {}},
        URLSearchParams, FormData: class { *[Symbol.iterator]() {} },
        escapeHtml: String, fmtUsd: String, fmt: String,
        wolfCharts: {stackedBar: () => '', sparkline: () => ''},
        setInterval: (callback: () => void) => {refresh = callback;},
        api: async (path: string) => {
            const url = new URL(path, 'http://localhost');
            let result = responses[url.pathname.split('/').at(-1)!];
            if (url.pathname.endsWith('/events')) {
                const before = url.searchParams.get('before_id');
                eventRequests.push(before);
                const id = before === null ? 30 : Number(before) - 10;
                result = {events: [{id}], nextBeforeId: id === 10 ? null : id};
            }
            return {json: async () => result};
        },
    });
    vm.runInContext(await readFile(new URL('../web/dashboard.js', import.meta.url), 'utf8'), context);
    await vm.runInContext('loadDashboard()', context);
    assert.deepEqual(eventRequests, [null]);
    assert.match(element('dashEvents').innerHTML, /#30 /);
    for (const id of [20, 10]) {
        await vm.runInContext('loadDashboardEvents(true)', context);
        assert.match(element('dashEvents').innerHTML, new RegExp(`#${id} `));
        const requestCount = eventRequests.length;
        refresh();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(element('dashError').textContent, '');
        assert.equal(eventRequests.length, requestCount);
        assert.match(element('dashEvents').innerHTML, new RegExp(`#${id} `));
    }
    assert.equal(element('dashEventsOlder').disabled, true);
    await vm.runInContext('loadDashboardEvents(false)', context);
    assert.match(element('dashEvents').innerHTML, /#30 /);
    const requestCount = eventRequests.length;
    refresh();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(eventRequests.length, requestCount + 1);
    assert.equal(eventRequests.at(-1), null);
    assert.equal(element('dashError').textContent, '');
});

for (const action of ['older', 'newest', 'filter'] as const) {
    for (const staleFirst of [false, true]) {
        test(`dashboard ${action} ignores a superseded events response finishing ${staleFirst ? 'first' : 'last'}`, async () => {
            type Listener = (event: {preventDefault: () => void}) => void;
            const elements = new Map<string, {innerHTML: string; textContent: string; disabled: boolean; listeners: Map<string, Listener>; addEventListener: (type: string, listener: Listener) => void}>();
            const element = (id: string) => {
                if (!elements.has(id)) elements.set(id, {innerHTML: '', textContent: '', disabled: false, listeners: new Map(),
                    addEventListener(type, listener) {this.listeners.set(type, listener);},
                });
                return elements.get(id)!;
            };
            type Page = {events: {id: number}[]; nextBeforeId: number | null};
            const requests: {url: URL; resolve: (page: Page) => void; reject: (error: Error) => void}[] = [];
            let filters: [string, string][] = [];
            const context = vm.createContext({
                document: {getElementById: element, querySelectorAll: () => [], addEventListener() {}},
                URLSearchParams, FormData: class { *[Symbol.iterator]() {yield* filters;} },
                escapeHtml: String, setInterval() {},
                api: (path: string) => {
                    const body = new Promise<Page>((resolve, reject) => requests.push({url: new URL(path, 'http://localhost'), resolve, reject}));
                    return {json: () => body};
                },
            });
            vm.runInContext(await readFile(new URL('../web/dashboard.js', import.meta.url), 'utf8'), context);
            const initial = vm.runInContext('loadDashboardEvents(false)', context);
            requests[0].resolve({events: [{id: 30}], nextBeforeId: 30});
            await initial;
            const superseded = vm.runInContext('loadDashboardEvents(false)', context);
            let prevented = false;
            if (action === 'filter') filters = [['type', 'polling_error']];
            const [control, eventType] = action === 'filter' ? ['dashEventFilters', 'submit']
                : [action === 'older' ? 'dashEventsOlder' : 'dashEventsNewest', 'click'];
            element(control).listeners.get(eventType)!({preventDefault: () => {prevented = true;}});
            assert.equal(requests.length, 3);
            assert.equal(requests[2].url.searchParams.get('before_id'), action === 'older' ? '30' : null);
            assert.equal(requests[2].url.searchParams.get('type'), action === 'filter' ? 'polling_error' : null);
            assert.equal(prevented, action === 'filter');
            if (staleFirst) {
                requests[1].resolve({events: [{id: 99}], nextBeforeId: 99});
                await superseded;
                assert.match(element('dashEvents').innerHTML, /#30 /);
            }
            requests[2].resolve({events: [{id: 20}], nextBeforeId: null});
            await new Promise(resolve => setImmediate(resolve));
            if (!staleFirst) {
                requests[1].resolve({events: [{id: 99}], nextBeforeId: 99});
                await superseded;
            }
            assert.match(element('dashEvents').innerHTML, /#20 /);
            assert.equal(element('dashEventsOlder').disabled, true);
            assert.equal(vm.runInContext('eventCursor', context), null);
            assert.equal(vm.runInContext('eventPageBeforeId', context), action === 'older' ? 30 : null);
            assert.equal(element('dashError').textContent, '');

            const failed = vm.runInContext('loadDashboardEvents(false)', context);
            const newest = vm.runInContext('loadDashboardEvents(false)', context);
            requests[4].resolve({events: [{id: 40}], nextBeforeId: 40});
            await newest;
            requests[3].reject(new Error('superseded request failed'));
            await failed;
            assert.match(element('dashEvents').innerHTML, /#40 /);
            assert.equal(element('dashError').textContent, '');
            const currentFailure = vm.runInContext('loadDashboardEvents(false)', context);
            requests[5].reject(new Error('current request failed'));
            await currentFailure;
            assert.equal(element('dashError').textContent, 'Events failed: current request failed');
        });
    }
}
