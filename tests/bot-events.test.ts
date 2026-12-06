import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { SCHEMA_SQL, INDEXES_SQL, applyColumnMigrations } from '../schema.ts';
import { blankUser, fakeBot, scriptedProvider } from './ai-fixture.ts';

process.env.DB_PATH = ':memory:';
const { recordEvent, pruneEvents } = await import('../eventLog.ts');
const { getBotState, setBotState } = await import('../userStore.ts');
const db = (await import('../database.ts')).default;

test('events retain metadata without a user foreign key and bot state survives replacement', () => {
    db.exec('DELETE FROM bot_events');
    recordEvent('fixture', 'warn', { userId: 9999, ref: 'ref', data: { count: 2 } });
    const row = db.prepare('SELECT * FROM bot_events').get() as any;
    assert.equal(row.type, 'fixture');
    assert.equal(row.level, 'warn');
    assert.equal(row.user_id, 9999);
    assert.equal(row.ref, 'ref');
    assert.deepEqual(JSON.parse(row.data), { count: 2 });
    assert.ok(Number.isFinite(Date.parse(row.ts)));
    assert.equal(getBotState('fixture'), null);
    setBotState('fixture', 'one'); setBotState('fixture', 'two');
    assert.equal(getBotState('fixture'), 'two');
});

test('event data stays valid JSON within 2 KB including Unicode and escaping', () => {
    db.exec('DELETE FROM bot_events');
    for (const data of [{ text: '🐺'.repeat(3000) }, '"\\\n'.repeat(3000), ['x'.repeat(3000)]]) {
        recordEvent('large', 'info', { data });
    }
    const rows = db.prepare('SELECT data FROM bot_events').all() as { data: string }[];
    assert.equal(rows.length, 3);
    for (const row of rows) {
        assert.ok(Buffer.byteLength(row.data) <= 2048);
        assert.equal(JSON.parse(row.data).truncated, true);
        assert.ok(!JSON.parse(row.data).preview.includes('\uFFFD'));
    }
});

test('polling errors are counted once per minute and a later minute gets a new row', () => {
    db.exec('DELETE FROM bot_events');
    const original = Date.now;
    let clock = Date.parse('2026-12-06T10:00:30Z');
    Date.now = () => clock;
    try {
        for (let i = 0; i < 12; i++) recordEvent('polling_error', 'error', { data: { error: 'network' } });
        clock += 59999;
        recordEvent('polling_error', 'error');
        let rows = db.prepare('SELECT data FROM bot_events').all() as { data: string }[];
        assert.equal(rows.length, 1);
        assert.equal(JSON.parse(rows[0].data).count, 13);
        clock++;
        recordEvent('polling_error', 'error');
        rows = db.prepare('SELECT data FROM bot_events ORDER BY id').all() as { data: string }[];
        assert.equal(rows.length, 2);
        assert.equal(JSON.parse(rows[1].data).count, 1);
    } finally { Date.now = original; }
});

test('prune applies 90 day retention and the shorter 30 day AI retention', () => {
    db.exec('DELETE FROM bot_events');
    const now = Date.parse('2026-12-06T12:00:00Z');
    const insert = db.prepare('INSERT INTO bot_events(ts,level,type,ref) VALUES (?,\'info\',?,?)');
    for (const [type, age] of [['fixture', 91], ['fixture', 90], ['fixture', 40], ['ai_call', 31], ['ai_call', 30], ['ai_call', 0]] as const) {
        insert.run(new Date(now - age * 86400000).toISOString(), type, `${type}:${age}`);
    }
    pruneEvents(now);
    assert.deepEqual((db.prepare('SELECT ref FROM bot_events ORDER BY id').all() as { ref: string }[]).map(r => r.ref),
        ['fixture:90', 'fixture:40', 'ai_call:30', 'ai_call:0']);
});

test('migrations are idempotent and preserve old rows with nullable or defaulted additions', () => {
    const legacy = new Database(':memory:');
    try {
        legacy.exec(SCHEMA_SQL);
        legacy.exec("INSERT INTO users(user_id) VALUES (10); INSERT INTO tasks(id,user_id,name,ping_at,created_at) VALUES ('old',10,'old','2026-12-06','2026-12-06')");
        applyColumnMigrations(legacy); applyColumnMigrations(legacy); legacy.exec(INDEXES_SQL);
        const user = legacy.prepare('SELECT * FROM users WHERE user_id=10').get() as any;
        const task = legacy.prepare("SELECT * FROM tasks WHERE id='old'").get() as any;
        assert.equal(user.unreachable_at, null); assert.equal(user.unreachable_reason, null); assert.equal(user.last_inbound_at, null);
        assert.equal(task.undelivered_count, 0); assert.equal(task.unanswered_pings, 0); assert.equal(task.closed_reason, null);
        const indexes = legacy.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='bot_events'").all();
        assert.equal(indexes.length, 3);
    } finally { legacy.close(); }
});

test('history compaction emits one event per skipped, done and failed run with counts', async () => {
    const { runHistoryCompaction } = await import('../historyCompaction.ts');
    const { setUser, addMessageToHistory } = await import('../userStore.ts');
    await setUser(blankUser(201));
    const { provider } = scriptedProvider([], () => 'A useful summary.');
    const outcome = async (expected: string) => {
        db.exec('DELETE FROM bot_events');
        await runHistoryCompaction(provider, 'fixture');
        const rows = db.prepare("SELECT data FROM bot_events WHERE type='history_compaction' AND user_id IS NULL").all() as { data: string }[];
        assert.equal(rows.length, 1);
        const data = JSON.parse(rows[0].data);
        assert.equal(data.outcome, expected);
        return data;
    };
    assert.ok((await outcome('skipped')).skipped >= 1);
    for (let i = 0; i < 5; i++) await addMessageToHistory(201, 'assistant', `Reminder ${i}`);
    assert.equal((await outcome('done')).done, 1);
    await setUser(blankUser(202));
    for (let i = 0; i < 5; i++) await addMessageToHistory(202, 'assistant', `Reminder ${i}`);
    provider.completeChat = async () => { throw new Error('fixture provider failure'); };
    assert.equal((await outcome('failed')).failed, 1);
});

test('style scan and collision fixer record skipped and failed run outcomes', async () => {
    const { runStyleScan } = await import('../styleScan.ts');
    const { runCollisionFixer } = await import('../taskCollisionFixer.ts');
    const { setUser, addMessageToHistory } = await import('../userStore.ts');
    const { provider } = scriptedProvider([], () => { throw new Error('fixture provider failure'); });
    db.exec('DELETE FROM bot_events');
    await runStyleScan(provider, 'fixture');
    let rows = db.prepare("SELECT data FROM bot_events WHERE type='style_scan'").all() as { data: string }[];
    assert.equal(rows.length, 1); assert.equal(JSON.parse(rows[0].data).outcome, 'skipped');
    await setUser(blankUser(203));
    for (let i = 0; i < 20; i++) await addMessageToHistory(203, 'user', 'A long sample of user writing that exceeds the minimum sample size for the daily communication style scan.');
    db.exec('DELETE FROM bot_events');
    await runStyleScan(provider, 'fixture');
    rows = db.prepare("SELECT data FROM bot_events WHERE type='style_scan'").all() as { data: string }[];
    assert.equal(rows.length, 1); assert.equal(JSON.parse(rows[0].data).failed, 1);
    await runCollisionFixer({ bot: fakeBot().bot, provider, model: 'fixture', enqueue: async (_id, work) => work(),
        getCurrentInfo: async () => '', isUserAllowed: () => true });
    rows = db.prepare("SELECT data FROM bot_events WHERE type='task_collision_fixer'").all() as { data: string }[];
    assert.equal(rows.length, 1); assert.equal(JSON.parse(rows[0].data).outcome, 'skipped');
    assert.ok(JSON.parse(rows[0].data).skipped >= 1);
});

test('recordEvent never throws for unserializable data, a broken table, or a closed database', () => {
    const original = console.error;
    const lines: unknown[][] = [];
    console.error = (...args) => { lines.push(args); };
    try {
        const circular: any = {}; circular.self = circular;
        assert.doesNotThrow(() => recordEvent('circular', 'error', { data: circular }));
        db.exec('DROP TABLE bot_events');
        assert.doesNotThrow(() => recordEvent('broken', 'error'));
        db.close();
        assert.doesNotThrow(() => recordEvent('closed', 'error'));
        assert.equal(lines.length, 3);
        assert.ok(lines.every(args => args.length === 1 && !String(args[0]).includes('\n')));
    } finally { console.error = original; }
});
