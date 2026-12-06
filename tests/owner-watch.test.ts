import test, {beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {blankUser, fakeBot} from './ai-fixture.ts';
import {callback} from './index-fixture.ts';

process.env.DB_PATH = ':memory:';
process.env.OWNER_USER_ID = '9000';
const {runOwnerWatch} = await import('../ownerWatch.ts');
const {initOwnerAlerts} = await import('../ownerAlerts.ts');
const {setUser, getBotState, setBotState, insertBotEvent, addStatEntry, noteTelegramUpdate} = await import('../userStore.ts');
const db = (await import('../database.ts')).default;
const NOW = Date.parse('2026-12-06T09:00:00Z'), HOUR = 3600000, GB = 1e9;
let clock = NOW;
let fixture = fakeBot();
const healthyDisk = async () => ({freeBytes: 100 * GB, totalBytes: 200 * GB});
const watch = (options = {}) => runOwnerWatch(clock, {diskSpace: healthyDisk, sidecarHealth: async () => true, ...options});
const event = (type: string, time = clock, level = 'warn', userId = 1, ref = 'task-1') =>
    insertBotEvent(new Date(time).toISOString(), type, level, userId, ref, null);
const alerts = () => db.prepare("SELECT ref FROM bot_events WHERE type='watch_alert'").all() as {ref: string}[];

beforeEach(async t => {
    db.exec('DELETE FROM users WHERE user_id!=0; DELETE FROM stat_entries; DELETE FROM bot_events; DELETE FROM bot_state');
    clock = NOW;
    t.mock.method(Date, 'now', () => clock);
    process.env.OWNER_DAILY_SPEND_USD = '10';
    await setUser(blankUser(1));
    fixture = fakeBot();
    initOwnerAlerts(fixture.bot);
});

test('all healthy checks send nothing, and history and disk baselines persist', async () => {
    setBotState('database_quick_check', JSON.stringify({checkedAt: new Date(clock).toISOString(), result: 'ok'}));
    await watch(); await watch();
    assert.deepEqual(fixture.sent, []);
    assert.deepEqual(alerts(), []);
    assert.equal(getBotState('owner_watch:history:1'), '0');
    assert.equal(JSON.parse(getBotState('owner_watch:disk_samples')!).length, 1);
});

test('failed cap and integrity alerts stay pending, reserve the interval, and retry', async t => {
    t.mock.method(console, 'error', () => {});
    event('reminder_cap');
    const raw = JSON.stringify({checkedAt: new Date(clock).toISOString(), result: 'broken page'});
    setBotState('database_quick_check', raw);
    let attempts = 0;
    const failing = fakeBot(() => { attempts++; throw new Error('ETELEGRAM: 429 Too Many Requests'); });
    initOwnerAlerts(failing.bot);
    await watch();
    assert.equal(attempts, 2);
    assert.equal(getBotState('owner_watch:cap_cursor'), null);
    assert.equal(getBotState('owner_watch:integrity_result'), null);
    assert.equal(getBotState('owner_alert:watch_retry_caps'), String(clock));
    assert.deepEqual(alerts(), []);
    initOwnerAlerts(fixture.bot);
    clock += HOUR - 1;
    await watch();
    assert.equal(getBotState('owner_watch:cap_cursor'), null);
    assert.equal(getBotState('owner_watch:integrity_result'), raw);
    assert.equal(fixture.sent.length, 1);
    clock++;
    await watch();
    assert.notEqual(getBotState('owner_watch:cap_cursor'), null);
    assert.equal(fixture.sent.length, 2);
    assert.match(fixture.sent[1], /Reminder retry caps/);
    await watch();
    assert.equal(fixture.sent.length, 2);
});

test('long retry-cap alerts stay in one message and keep the cursor pending on failure', async t => {
    t.mock.method(console, 'error', () => {});
    event('reminder_cap', clock, 'warn', 1, 'task-'.repeat(1000));
    const cursor = String((db.prepare("SELECT id FROM bot_events WHERE type='reminder_cap'").get() as {id: number}).id);
    let attempts = 0;
    const failingFirst = fakeBot(() => {
        if (++attempts === 1) throw new Error('ETELEGRAM: 429 Too Many Requests');
    });
    initOwnerAlerts(failingFirst.bot);
    await watch();
    assert.equal(attempts, 1);
    assert.equal(failingFirst.sent[0].length, 4000);
    assert.equal(getBotState('owner_watch:cap_cursor'), null);
    assert.deepEqual(alerts(), []);

    initOwnerAlerts(fixture.bot);
    clock += HOUR;
    await watch();
    assert.equal(fixture.sent.length, 1);
    assert.equal(fixture.sent[0].length, 4000);
    assert.equal(getBotState('owner_watch:cap_cursor'), cursor);
    assert.equal(alerts().length, 1);
});

test('retry caps include affected users/tasks, retain suppressed events, and rearm after an hour', async () => {
    event('reminder_cap'); event('reminder_cap', clock, 'warn', 2, 'task-2');
    await watch(); await watch();
    assert.equal(fixture.sent.length, 1);
    assert.match(fixture.sent[0], /caps: 2.*1\/task-1, 2\/task-2/);
    event('reminder_cap', ++clock, 'warn', 3, 'task-3');
    await watch();
    assert.equal(fixture.sent.length, 1);
    clock = NOW + HOUR;
    await watch(); await watch();
    assert.equal(fixture.sent.length, 2);
    assert.match(fixture.sent[1], /caps: 1.*3\/task-3/);
    assert.equal(alerts().length, 2);
});

function polling(minutes = 11) {
    for (let i = minutes; i >= 0; i--) event('polling_error', clock - i * 60000);
}

test('continuous polling failure alerts once per six hours with no updates', async () => {
    polling();
    await watch(); await watch();
    assert.equal(fixture.sent.length, 1);
    assert.match(fixture.sent[0], /Telegram polling/);
    clock += 5 * HOUR;
    polling(); await watch();
    assert.equal(fixture.sent.length, 1);
    clock += HOUR;
    polling(); await watch(); await watch();
    assert.equal(fixture.sent.length, 2);
    assert.equal(alerts().length, 2);
});

test('polling does not alert for ten minutes, recent updates, gaps, or stale errors', async () => {
    polling(10); await watch();
    assert.equal(fixture.sent.length, 0);
    db.exec('DELETE FROM bot_events'); polling();
    setBotState('telegram_last_update', new Date(clock - 60000).toISOString());
    await watch();
    assert.equal(fixture.sent.length, 0);
    db.exec("DELETE FROM bot_state WHERE key='telegram_last_update'; DELETE FROM bot_events");
    event('polling_error', clock - 11 * 60000); event('polling_error');
    await watch();
    assert.equal(fixture.sent.length, 0);
    db.exec('DELETE FROM bot_events'); polling(); clock += 3 * 60000;
    await watch();
    assert.equal(fixture.sent.length, 0);
});

for (const type of ['callback_query', 'my_chat_member', 'edited_message'])
    test(`${type} receipt prevents a false polling alert before the sender is filtered`, async () => {
        polling();
        const handler = callback('bot.on', type, {noteTelegramUpdate, isAllowedUser: () => false});
        handler({from: {id: 999}});
        assert.equal(getBotState('telegram_last_update'), new Date(clock).toISOString());
        await watch();
        assert.equal(fixture.sent.length, 0);
    });

test('sidecar needs an account or monitor and 30 minutes of failures, and clears on success', async () => {
    let calls = 0;
    const failing = {sidecarHealth: async () => { calls++; throw new Error('fixture sidecar down'); }};
    await watch(failing);
    assert.equal(calls, 0);
    db.prepare("INSERT INTO luxmed_accounts(user_id,account_id,username,created_at) VALUES (1,1,'fixture',?)").run(new Date(clock).toISOString());
    await watch(failing);
    clock += 30 * 60000; await watch(failing);
    assert.equal(fixture.sent.length, 0);
    clock++; await watch(failing); await watch(failing);
    assert.equal(fixture.sent.length, 1);
    assert.match(fixture.sent[0], /LuxMed sidecar/);
    assert.equal(getBotState('owner_watch:sidecar_failed_since'), String(NOW));
    clock += 6 * HOUR;
    await watch(failing); await watch(failing);
    assert.equal(fixture.sent.length, 2);
    await watch();
    assert.equal(getBotState('owner_watch:sidecar_failed_since'), null);
    await watch(failing);
    assert.equal(getBotState('owner_watch:sidecar_failed_since'), String(clock));
    assert.equal(alerts().length, 2);
});

test('low disk alerts once per Warsaw day, including the 25-hour DST day', async () => {
    clock = Date.parse('2026-10-24T22:01:00Z');
    const options = {diskSpace: async () => ({freeBytes: 14 * GB, totalBytes: 200 * GB})};
    await watch(options); await watch(options);
    clock += 24 * HOUR; await watch(options);
    assert.equal(fixture.sent.length, 1);
    clock = Date.parse('2026-10-25T23:01:00Z'); await watch(options);
    assert.equal(fixture.sent.length, 2);
    assert.match(fixture.sent[0], /14.0 GB/);
    assert.equal(alerts().length, 2);
});

test('a saved monitor enables the sidecar check even without a saved account', async () => {
    db.prepare("INSERT INTO luxmed_monitorings(id,user_id,account_id,service_id,service_name,city_id,city_name,date_from,date_to,created_at,active) VALUES ('old-monitor',1,1,1,'fixture',1,'Warsaw','2026-12-06','2026-12-20',?,0)")
        .run(new Date(clock).toISOString());
    await watch({sidecarHealth: async () => false});
    assert.equal(getBotState('owner_watch:sidecar_failed_since'), String(clock));
    clock += 31 * 60000;
    await watch({sidecarHealth: async () => false});
    assert.equal(fixture.sent.length, 1);
    assert.match(fixture.sent[0], /LuxMed sidecar/);
});

test('seven-day disk decline alerts before the low-space threshold and retains only fourteen days', async () => {
    setBotState('owner_watch:disk_samples', JSON.stringify([
        {day: '2026-11-15', freeBytes: 300 * GB}, {day: '2026-11-29', freeBytes: 60 * GB},
    ]));
    const options = {diskSpace: async () => ({freeBytes: 20 * GB, totalBytes: 200 * GB})};
    await watch(options); await watch(options);
    assert.equal(fixture.sent.length, 1);
    assert.match(fixture.sent[0], /Full in about 4 days/);
    assert.deepEqual(JSON.parse(getBotState('owner_watch:disk_samples')!).map((sample: any) => sample.day), ['2026-11-29', '2026-12-06']);
});

test('integrity alerts once per stored nightly result and once again for a new result', async () => {
    const result = (checkedAt: number) => JSON.stringify({checkedAt: new Date(checkedAt).toISOString(), result: 'broken page'});
    setBotState('database_quick_check', result(clock));
    await watch(); await watch();
    assert.equal(fixture.sent.length, 1);
    clock += 86400000;
    await watch();
    assert.equal(fixture.sent.length, 1);
    setBotState('database_quick_check', result(clock));
    await watch(); await watch();
    assert.equal(fixture.sent.length, 2);
    assert.match(fixture.sent[0], /quick_check failed/);
    assert.equal(alerts().length, 2);
});

test('spend uses only global rows and alerts once per Warsaw day above the configured limit', async () => {
    for (const id of [0, 1]) await addStatEntry(id, 'ai_tokens_in', 4000000, 'tokens', 'reply', new Date(clock), 'claude-sonnet-4-6');
    await watch(); await watch();
    assert.equal(fixture.sent.length, 1);
    assert.match(fixture.sent[0], /\$12.00.*\$10.00/);
    assert.equal(alerts().length, 1);
});

test('spend does not alert at the threshold or for user rows without global spend', async () => {
    await addStatEntry(1, 'ai_tokens_in', 4000000, 'tokens', 'reply', new Date(clock), 'claude-sonnet-4-6');
    await watch();
    assert.equal(fixture.sent.length, 0);
    process.env.OWNER_DAILY_SPEND_USD = '12';
    await addStatEntry(0, 'ai_tokens_in', 4000000, 'tokens', 'reply', new Date(clock), 'claude-sonnet-4-6');
    await watch();
    assert.equal(fixture.sent.length, 0);
});

test('error bursts need more than twenty rows, include the top three types, and rearm hourly', async () => {
    for (let i = 0; i < 20; i++) event(i < 12 ? 'first' : i < 17 ? 'second' : 'third', clock, 'error');
    await watch(); assert.equal(fixture.sent.length, 0);
    event('fourth', clock, 'error');
    await watch(); await watch();
    assert.equal(fixture.sent.length, 1);
    assert.match(fixture.sent[0], /21 errors.*first: 12, second: 5, third: 3/);
    clock += HOUR;
    await watch(); await watch();
    assert.equal(fixture.sent.length, 2);
    assert.equal(alerts().length, 2);
});

function history(userRows: number, assistantRows: number) {
    db.prepare('DELETE FROM message_history WHERE user_id=1').run();
    const insert = db.prepare('INSERT INTO message_history(user_id,role,content,timestamp) VALUES (1,?,?,?)');
    db.transaction(() => {
        for (const [role, count] of [['user', userRows], ['assistant', assistantRows]] as const)
            for (let i = 0; i < count; i++) insert.run(role, 'fixture', new Date(clock).toISOString());
    })();
}

test('history loss detects user-row drops even when total rows grow, once per user per day', async () => {
    history(10, 0); await watch();
    history(9, 20); await watch(); await watch();
    assert.equal(fixture.sent.length, 1);
    assert.match(fixture.sent[0], /user 1.*10 to 9/);
    history(8, 20); await watch();
    assert.equal(fixture.sent.length, 1);
    clock += 86400000;
    history(7, 20); await watch();
    assert.equal(fixture.sent.length, 2);
    assert.match(fixture.sent[1], /9 to 7/);
    assert.equal(alerts().length, 2);
});

test('an unsent history loss preserves its baseline until the alert can be sent', async t => {
    t.mock.method(console, 'error', () => {});
    history(10, 0); await watch();
    const failing = fakeBot(() => { throw new Error('ETELEGRAM: 429 Too Many Requests'); });
    initOwnerAlerts(failing.bot);
    history(9, 0); await watch();
    assert.equal(getBotState('owner_watch:history:1'), '10');
    assert.deepEqual(alerts(), []);
    initOwnerAlerts(fixture.bot);
    await watch(); // The failed send still reserved today's key.
    assert.equal(getBotState('owner_watch:history:1'), '10');
    assert.equal(fixture.sent.length, 0);
    clock += 86400000;
    await watch();
    assert.equal(getBotState('owner_watch:history:1'), '9');
    assert.match(fixture.sent[0], /10 to 9/);
});

test('an unreachable owner leaves history loss pending and growth updates the baseline', async () => {
    await setUser(blankUser(9000));
    history(10, 0); await watch();
    db.prepare('UPDATE users SET unreachable_at=? WHERE user_id=9000').run(new Date(clock).toISOString());
    history(9, 0); await watch();
    assert.equal(getBotState('owner_watch:history:1'), '10');
    assert.equal(fixture.sent.length, 0);
    db.prepare('UPDATE users SET unreachable_at=NULL WHERE user_id=9000').run();
    await watch();
    assert.match(fixture.sent[0], /10 to 9/);
    history(11, 0); await watch();
    assert.equal(getBotState('owner_watch:history:1'), '11');
    await watch();
    assert.equal(getBotState('owner_watch:history:1'), '11');
});

test('normal trim at the cap is ignored but a later drop under 4900 is detected', async () => {
    history(2500, 2500); await watch();
    history(2499, 2501); await watch();
    assert.equal(fixture.sent.length, 0);
    history(2498, 2402); await watch();
    assert.equal(fixture.sent.length, 0);
    history(2497, 2402); await watch();
    assert.equal(fixture.sent.length, 1);
    assert.match(fixture.sent[0], /2498 to 2497.*4899 total/);
});

test('compacting only assistant rows does not report history loss', async () => {
    history(10, 10); await watch();
    history(10, 1); await watch();
    assert.equal(fixture.sent.length, 0);
});

test('a broken check is recorded and never stops subsequent checks', async t => {
    setBotState('database_quick_check', '{broken JSON');
    history(10, 0); await watch();
    history(1, 0);
    const errors: unknown[][] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => errors.push(args));
    await watch({diskSpace: async () => { throw new Error('fixture disk failure'); }});
    assert.equal(fixture.sent.length, 1);
    assert.match(fixture.sent[0], /History loss/);
    const failures = db.prepare("SELECT ref FROM bot_events WHERE type='watch_check_failed'").all() as {ref: string}[];
    assert.ok(failures.some(row => row.ref === 'disk'));
    assert.ok(failures.some(row => row.ref === 'integrity'));
    assert.ok(errors.length >= 2);
});
