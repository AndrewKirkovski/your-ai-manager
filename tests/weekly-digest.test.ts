import test, {beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {blankUser, fakeBot, scriptedProvider} from './ai-fixture.ts';
import {callback} from './index-fixture.ts';
import {slashMessageNeedsIngressHold} from '../luxmedAvailabilityIngress.ts';

process.env.DB_PATH = ':memory:';
process.env.OWNER_USER_ID = '9000';
const {buildWeeklyDigest, handleDigestCommand, sendWeeklyDigest} = await import('../weeklyDigest.ts');
const {setUser, addStatEntry, insertBotEvent, setBotState} = await import('../userStore.ts');
const {initOwnerAlerts} = await import('../ownerAlerts.ts');
const db = (await import('../database.ts')).default;
const NOW = Date.parse('2026-12-06T09:00:00Z'), GB = 1e9;
const FROM = Date.parse('2026-11-29T09:00:00Z');
const diskSpace = async () => ({freeBytes: 80 * GB, totalBytes: 200 * GB});
const digest = () => buildWeeklyDigest(NOW, {diskSpace});
const event = (type: string, time: number, data?: unknown, userId?: number) =>
    insertBotEvent(new Date(time).toISOString(), type, 'info', userId, undefined, data ? JSON.stringify(data) : null);
const tokens = async (id: number, count: number, time: number) =>
    addStatEntry(id, 'ai_tokens_in', count, 'tokens', 'reply', new Date(time), 'claude-sonnet-4-6');

beforeEach(async t => {
    db.exec('DELETE FROM luxmed_booking_attempts; DELETE FROM users WHERE user_id!=0; DELETE FROM stat_entries; DELETE FROM bot_events; DELETE FROM bot_state; DELETE FROM luxmed_api_usage');
    t.mock.method(Date, 'now', () => NOW);
    await setUser(blankUser(1)); await setUser(blankUser(2));
});

test('fixture digest includes every section, reminder outcome, and per-user status', async () => {
    for (const id of [1, 2]) {
        db.prepare("INSERT INTO message_history(user_id,role,content,timestamp) VALUES (?,'user','fixture',?)").run(id, new Date(NOW).toISOString());
    }
    db.prepare("INSERT INTO message_history(user_id,role,content,timestamp) VALUES (1,'assistant','fixture',?)").run(new Date(NOW).toISOString());
    for (const type of ['delivered', 'undelivered', 'held', 'minimal', 'cap']) event(`reminder_${type}`, NOW);
    db.prepare("UPDATE users SET silenced_at=?,unreachable_at=? WHERE user_id=1").run(new Date(NOW).toISOString(), new Date(NOW).toISOString());
    db.prepare("INSERT INTO routines(id,user_id,name,cron,created_at,backoff_until) VALUES ('routine',1,'fixture','0 8 * * *',?,?)")
        .run(new Date(FROM).toISOString(), new Date(NOW + 3600000).toISOString());
    event('history_compaction', NOW, {outcome: 'done', rowsCompacted: 15}, 1);
    event('history_compaction', NOW, {outcome: 'done', done: 1});
    event('provider_down', NOW - 60 * 60000);
    event('provider_up', NOW - 15 * 60000);
    setBotState('owner_watch:disk_samples', JSON.stringify([{day: '2026-11-29', freeBytes: 100 * GB}]));
    db.prepare("INSERT INTO luxmed_monitorings(id,user_id,account_id,service_id,service_name,city_id,city_name,date_from,date_to,created_at) VALUES ('monitor',1,1,1,'fixture',1,'Warsaw','2026-12-06','2026-12-20',?)")
        .run(new Date(NOW).toISOString());
    for (const [id, state] of [['one', 'succeeded'], ['two', 'failed']])
        db.prepare("INSERT INTO luxmed_booking_attempts(id,user_id,account_id,fingerprint,state,policy_revision,payload,created_at,updated_at) VALUES (?,1,1,'fixture',?,1,'{}',?,?)").run(id, state, NOW, NOW);
    db.prepare("INSERT INTO luxmed_api_usage(hour,endpoint,account_id,calls,errors,total_ms) VALUES ('2026-12-05T23','fixture',1,12,0,10)").run();
    const text = await digest();
    for (const section of ['Weekly digest: 2026-11-29 10:00 to 2026-12-06 10:00', 'AI spend:', 'previous 7 days:', 'User messages: 2',
        'Reminders: delivered 1, undelivered 1, held 1, minimal 1, cap 1',
        'Routines in backoff: 1. Silenced users: 1. Unreachable users: 1', 'Compactions: 1; rows compacted: 15',
        'Free disk: 80.0 GB; 7-day change: -20.0 GB', 'AI downtime: 45 minutes',
        'LuxMed: 1 active monitors; booking attempts: 2 (failed: 1, succeeded: 1)',
        'Sidecar calls per day:', '2026-12-06: 12', 'User 1:', '1 messages; 1 routines in backoff; silenced, unreachable'])
        assert.ok(text.includes(section), `${section}\n${text}`);
    assert.ok(text.length <= 4000);
});

test('spend compares disjoint Warsaw weeks and counts user-0 rows only once', async () => {
    // User 0 duplicates each user's usage for global accounting. Multiple global rows are real calls.
    await tokens(0, 1000000, FROM); await tokens(1, 1000000, FROM);
    await tokens(0, 1000000, FROM + 1); await tokens(1, 1000000, FROM + 1);
    await tokens(0, 2000000, NOW); await tokens(2, 2000000, NOW);
    await tokens(0, 9000000, NOW + 1); // Future usage is outside the report.
    await tokens(0, 9000000, Date.parse('2026-11-22T08:59:59Z')); // Before the previous week.
    const text = await digest();
    assert.match(text, /AI spend: \$9.00; previous 7 days: \$3.00; change: \$6.00/);
    assert.match(text, /User 1: \$3.00 \(previous \$3.00\)/);
    assert.match(text, /User 2: \$6.00 \(previous \$0.00\)/);
});

test('Warsaw calendar windows follow DST rather than subtracting seven 24-hour days', async () => {
    const now = Date.parse('2026-10-25T09:00:00Z');
    const start = Date.parse('2026-10-18T08:00:00Z'); // Sunday 10:00 Warsaw in summer time.
    await tokens(0, 1000000, start);
    await tokens(0, 2000000, start + 1);
    const text = await buildWeeklyDigest(now, {diskSpace});
    assert.match(text, /2026-10-18 10:00 to 2026-10-25 10:00/);
    assert.match(text, /AI spend: \$6.00; previous 7 days: \$3.00/);
});

test('Sunday afternoon is covered once across consecutive weekly reports', async () => {
    await tokens(0, 1000000, NOW - 7 * 86400000 + 4 * 3600000);
    await tokens(0, 2000000, NOW);
    await tokens(0, 4000000, NOW + 4 * 3600000);
    const first = await digest();
    assert.match(first, /AI spend: \$9.00; previous 7 days: \$0.00/);
    const next = await buildWeeklyDigest(NOW + 7 * 86400000, {diskSpace});
    // The exact boundary stays in the first report; later Sunday usage is in the next.
    assert.match(next, /AI spend: \$12.00; previous 7 days: \$9.00/);
});

test('downtime clips an existing outage at the start and an ongoing outage at the end', async () => {
    event('provider_down', FROM - 86400000);
    event('provider_up', FROM + 10 * 60000);
    event('provider_down', NOW - 30 * 60000);
    assert.match(await digest(), /AI downtime: 40 minutes/);
    setBotState('provider_health', JSON.stringify({since: NOW - 30 * 60000, kind: 'credits'}));
    assert.match(await digest(), /AI downtime: 40 minutes/);
});

test('history message counts exclude assistant rows and dates outside the current week', async () => {
    const insert = db.prepare('INSERT INTO message_history(user_id,role,content,timestamp) VALUES (1,?,?,?)');
    for (const [role, time] of [['user', FROM], ['user', FROM + 1], ['user', NOW], ['user', NOW + 1], ['assistant', NOW]] as const)
        insert.run(role, 'fixture', new Date(time).toISOString());
    const text = await digest();
    assert.match(text, /User messages: 2/);
    assert.match(text, /User 1: .*; 2 messages/);
});

test('many users preserve every summary section in one message of at most 4000 characters', async () => {
    const insert = db.prepare('INSERT INTO users(user_id) VALUES (?)');
    db.transaction(() => { for (let id = 100; id < 600; id++) insert.run(id); })();
    const text = await digest();
    assert.ok(text.length <= 4000);
    assert.match(text, /user details omitted\.$/);
    for (const section of ['AI spend:', 'User messages:', 'Reminders:', 'Routines in backoff:', 'Compactions:', 'Free disk:', 'AI downtime:', 'LuxMed:', 'Sidecar calls per day:'])
        assert.ok(text.includes(section), section);
    const {bot, sent} = fakeBot();
    await handleDigestCommand(bot, {from: {id: 9000}, chat: {id: 9000, type: 'private'}} as any, NOW);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].length <= 4000);
    assert.match(sent[0], /user details omitted\.$/);
});

test('missing usage table and unavailable disk are reported without losing the digest', async () => {
    db.exec('ALTER TABLE luxmed_api_usage RENAME TO fixture_usage');
    try {
        const text = await buildWeeklyDigest(NOW, {diskSpace: async () => { throw new Error('fixture disk unavailable'); }});
        assert.match(text, /Free disk: unavailable/);
        assert.match(text, /Sidecar calls per day: unavailable/);
        assert.match(text, /LuxMed:/);
    } finally { db.exec('ALTER TABLE fixture_usage RENAME TO luxmed_api_usage'); }
});

test('older compaction events identify missing row counts rather than inventing them', async () => {
    event('history_compaction', NOW, {outcome: 'done'}, 1);
    assert.match(await digest(), /Compactions: 1; rows compacted: 0 \(1 older compactions have no row count\)/);
});

test('real compaction records the source row count for the digest without counting its run summary twice', async () => {
    const {addMessageToHistory} = await import('../userStore.ts');
    const {runHistoryCompaction} = await import('../historyCompaction.ts');
    for (let i = 0; i < 5; i++) await addMessageToHistory(1, 'assistant', `Fixture reminder ${i}`);
    const {provider} = scriptedProvider([], () => 'Fixture summary.');
    assert.equal(await runHistoryCompaction(provider, 'fixture'), 1);
    assert.match(await digest(), /Compactions: 1; rows compacted: 2\./);
});

test('/digest callback sends only to the owner in a private chat without pausing LuxMed', async () => {
    const {bot, sent} = fakeBot();
    const handler = callback('bot.onText', '/^\\/digest(?:@\\w+)?\\s*$/', {bot, handleDigestCommand, recordEvent: () => { throw new Error('unexpected command failure'); }});
    await handler({from: {id: 1}, chat: {id: 1, type: 'private'}});
    assert.equal(sent.length, 0);
    for (const type of ['group', 'supergroup', 'channel']) {
        await handler({from: {id: 9000}, chat: {id: -123, type}});
        assert.equal(sent.length, 0, `digest must stay out of ${type} chats`);
    }
    await handler({from: {id: 9000}, chat: {id: 9000, type: 'private'}});
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Weekly digest:/);
    assert.equal(slashMessageNeedsIngressHold('/digest'), false);
    assert.equal(slashMessageNeedsIngressHold('/digest@wolf_bot'), false);
});

test('scheduled digest uses the six-day owner interval and manual requests do not consume it', async () => {
    const {bot, sent} = fakeBot();
    initOwnerAlerts(bot);
    await handleDigestCommand(bot, {from: {id: 9000}, chat: {id: 9000, type: 'private'}} as any, NOW);
    await sendWeeklyDigest(NOW); await sendWeeklyDigest(NOW + 5 * 86400000);
    assert.equal(sent.length, 2);
    await sendWeeklyDigest(NOW + 6 * 86400000);
    assert.equal(sent.length, 3);
});
