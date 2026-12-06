import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { SCHEMA_SQL, INDEXES_SQL, applyColumnMigrations } from '../schema.ts';
import { checkPollingBudgets, checkPollingCycle, checkRollbackSafety, countCheckConstraints,
    formatReplaySummary, openWorkAccounts, replayLuxmed, snapshot, type ReplayCall } from '../scripts/luxmed-replay.ts';

async function fixture() {
    const temporaryRoot = resolve('.local/tmp');
    await mkdir(temporaryRoot, { recursive: true });
    const directory = await mkdtemp(join(temporaryRoot, 'tmp-luxmed-replay-test-'));
    const path = join(directory, 'backup.sqlite');
    const db = new Database(path);
    db.exec(SCHEMA_SQL);
    applyColumnMigrations(db);
    db.exec(INDEXES_SQL);
    db.prepare('INSERT INTO users(user_id,chat_id) VALUES (1,1)').run();
    db.prepare('INSERT INTO luxmed_accounts(user_id,account_id,username,created_at) VALUES (1,1,?,?)')
        .run('fixture', new Date(Date.now()).toISOString());
    db.prepare(`INSERT INTO luxmed_monitorings(id,user_id,account_id,service_id,service_name,city_id,city_name,date_from,date_to,created_at)
        VALUES ('expired',1,1,6,'Fixture service',1,'Warszawa','2000-01-01','2000-01-02','2000-01-01')`).run();
    return { directory, path, db };
}

test('replay migrates twice, ends an expired monitor once, stays idle and preserves the backup', async () => {
    const { directory, path, db } = await fixture();
    db.close();
    const before = await readFile(path);
    try {
        const result = await replayLuxmed(path);
        assert.equal(result.passed, true, formatReplaySummary(result));
        assert.equal(result.migrations.length, 2);
        assert.equal(result.ended, 1);
        assert.equal(result.polling?.cycles, 17280);
        assert.equal(result.polling?.telegramSends, 1);
        assert.equal(result.polling?.cycleErrors, 0);
        assert.equal(result.polling?.idle, true);
        assert.deepEqual(result.polling?.sidecarCalls, {});
        assert.deepEqual(await readFile(path), before);
        assert.deepEqual(await readdir(directory), ['backup.sqlite']);
        assert.ok(result.workDirectory);
        await assert.rejects(readdir(result.workDirectory), { code: 'ENOENT' });
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('replay copies WAL data and removes work files after a row preservation failure', async () => {
    const { directory, path, db } = await fixture();
    db.pragma('journal_mode=WAL');
    // Startup clinic normalization cannot retain both identities. The replay must report the lost row.
    db.prepare('DROP INDEX idx_luxmed_clinics_name_city').run();
    db.prepare('INSERT INTO luxmed_clinics(name,city_id) VALUES (?,1)').run('Clinic');
    db.prepare('INSERT INTO luxmed_clinics(name,city_id) VALUES (?,1)').run('clinic');
    const before = await Promise.all(['', '-wal', '-shm'].map(suffix => readFile(path + suffix)));
    try {
        const result = await replayLuxmed(path);
        assert.equal(result.passed, false);
        assert.ok(result.failures.some(failure => failure.includes('row count decreased: luxmed_clinics')), formatReplaySummary(result));
        assert.deepEqual(await Promise.all(['', '-wal', '-shm'].map(suffix => readFile(path + suffix))), before);
        assert.ok(result.workDirectory);
        await assert.rejects(readdir(result.workDirectory), { code: 'ENOENT' });
    } finally { db.close(); await rm(directory, { recursive: true, force: true }); }
});

test('replay counts active monitoring requests against hourly polling budgets', async () => {
    const { directory, path, db } = await fixture();
    const from = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    const to = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
    db.prepare("UPDATE luxmed_monitorings SET date_from=?,date_to=?,autobook=0 WHERE id='expired'").run(from, to);
    db.prepare(`INSERT INTO luxmed_smart_monitors(monitoring_id,user_id,state,desired_autobook,
        confirmed_fingerprint,confirmed_provider_fingerprint) VALUES ('expired',1,'active',0,'fixture','fixture')`).run();
    db.prepare(`INSERT INTO luxmed_availability(user_id,revision,policy,state,updated_at)
        VALUES (1,1,'{}','confirmed',?)`).run(Date.now());
    db.close();
    const before = await readFile(path);
    try {
        const result = await replayLuxmed(path);
        assert.equal(result.passed, true, formatReplaySummary(result));
        assert.equal(result.polling?.idle, false);
        assert.equal(result.polling?.cycleErrors, 0);
        assert.ok(result.polling!.sidecarCalls['POST /api/v1/accounts/:id/terms/search'] > 0);
        const reservations = result.polling!.sidecarCalls['GET /api/v1/accounts/:id/visits/reserved/verified'];
        assert.ok(reservations >= 140 && reservations <= 145, String(reservations));
        assert.equal(result.polling!.sidecarCalls['GET /api/v1/accounts/:id/visits/cancellation-receipts'], 96);
        assert.equal(result.polling!.sidecarCalls['GET /api/v1/accounts/:id/legacy-booking-barrier'], 48);
        assert.deepEqual(await readFile(path), before);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('replay removes work files when startup throws and reports missing inputs', async () => {
    const { directory, path, db } = await fixture();
    db.exec('DROP TABLE memory; CREATE TABLE memory (unexpected TEXT)');
    db.close();
    const before = await readFile(path);
    try {
        const result = await replayLuxmed(path);
        assert.equal(result.passed, false);
        assert.ok(result.failures.some(failure => failure.startsWith('startup 1:')), formatReplaySummary(result));
        assert.deepEqual(await readFile(path), before);
        assert.ok(result.workDirectory);
        await assert.rejects(readdir(result.workDirectory), { code: 'ENOENT' });
        const missing = await replayLuxmed(join(directory, 'missing.sqlite'));
        assert.equal(missing.passed, false);
        assert.equal(missing.workDirectory, undefined);
        assert.ok(missing.failures[0].startsWith('input:'));
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('idle oracle reads each kind of open work independently and ignores history', async () => {
    const { directory, db } = await fixture();
    try {
        assert.deepEqual(openWorkAccounts(db), [1]);
        db.exec('UPDATE luxmed_monitorings SET active=0');
        assert.deepEqual(openWorkAccounts(db), []);
        const insert = db.prepare(`INSERT INTO luxmed_booking_attempts
            (id,user_id,account_id,fingerprint,state,policy_revision,payload,reservation_id,acknowledged_at,created_at,updated_at)
            VALUES (?,?,?,?,?,1,'{}',?,?,0,0)`);
        for (const [index, state] of ['pending', 'unknown', 'succeeded', 'cancelled'].entries()) {
            const account = index + 10;
            insert.run(state, account, account, 'fixture', state, index >= 2 ? 77 : null, null);
            assert.ok(openWorkAccounts(db).includes(account), state);
        }
        db.exec('INSERT INTO luxmed_cancellation_reviews(account_id,reservation_id,start_at,opened_at) VALUES (20,77,0,0)');
        assert.deepEqual(openWorkAccounts(db), [10, 11, 12, 13, 20]);
        db.exec("DELETE FROM luxmed_booking_attempts WHERE state IN ('pending','unknown'); UPDATE luxmed_booking_attempts SET acknowledged_at=1");
        db.exec('DELETE FROM luxmed_cancellation_reviews');
        insert.run('failed', 30, 30, 'fixture', 'failed', null, null);
        insert.run('no-reservation', 31, 31, 'fixture', 'succeeded', null, null);
        assert.deepEqual(openWorkAccounts(db), []);
        assert.deepEqual(checkPollingCycle(openWorkAccounts(db), [1], 1), [
            'polling: workAccounts() disagrees with open work rows', 'polling: sidecar calls with no work',
        ]);
        assert.deepEqual(checkPollingCycle([1], [], 0), ['polling: workAccounts() disagrees with open work rows']);
        assert.deepEqual(checkPollingCycle([2, 1], [1, 2], 1), []);
    } finally { db.close(); await rm(directory, { recursive: true, force: true }); }
});

function calls(endpoint: string, count: number, account = '1'): ReplayCall[] {
    return Array.from({ length: count }, (_, index) => ({
        endpoint, account, hour: 0, monitors: [`monitor-${index % 7}`],
    }));
}

test('capabilities have one global hourly budget, and no idle allowance', () => {
    const endpoint = 'GET /api/v1/capabilities';
    assert.deepEqual(checkPollingBudgets(calls(endpoint, 7), false).failures, []);
    assert.match(checkPollingBudgets([...calls(endpoint, 4), ...calls(endpoint, 4, '2')], false).failures.join('\n'),
        /capabilities, global, hour 1: 8 > 7/);
    assert.match(checkPollingBudgets(calls(endpoint, 1), true).failures.join('\n'), /capabilities, global, hour 1: 1 > 0/);
    assert.deepEqual(checkPollingBudgets([], true).failures, []);
});

test('search budgets count requests per account across seven monitors', () => {
    const endpoint = 'POST /api/v1/accounts/:id/terms/search';
    assert.match(checkPollingBudgets(calls(endpoint, 42), false).failures.join('\n'), /search, account 1, hour 1: 42 > 31/);
    assert.deepEqual(checkPollingBudgets(calls(endpoint, 31), false).failures, []);
    assert.deepEqual(checkPollingBudgets([...calls(endpoint, 31), ...calls(endpoint, 31, '2')], false).failures, []);
    assert.deepEqual(checkPollingBudgets(calls(endpoint, 31).map(call => ({ ...call, monitors: ['a', 'b', 'c'] })), false).failures, []);
    assert.match(checkPollingBudgets([{ ...calls(endpoint, 1)[0], monitors: [] }], false).failures.join('\n'), /no matching active monitor/);
    assert.deepEqual(checkPollingBudgets([...calls(endpoint, 31), ...calls(endpoint, 31).map(call => ({ ...call, hour: 1 }))], false).failures, []);
});

test('startup runs inactive routine cleanup and reports changed row ids without row values', async () => {
    const { directory, path, db } = await fixture();
    db.exec(`INSERT INTO routines(id,user_id,name,cron,is_active,created_at)
        VALUES ('inactive-routine',1,'private routine name','0 8 * * *',0,'2000-01-01');
        INSERT INTO tasks(id,user_id,name,routine_id,ping_at,created_at)
        VALUES ('open-task',1,'private task name','inactive-routine','2000-01-01','2000-01-01');
        INSERT INTO tasks(id,user_id,name,ping_at,created_at)
        VALUES ('unchanged-task',1,'private unchanged task name','2000-01-01','2000-01-01');
        ALTER TABLE tasks DROP COLUMN undelivered_count`);
    db.close();
    const before = await readFile(path);
    try {
        const result = await replayLuxmed(path);
        const summary = formatReplaySummary(result);
        assert.equal(result.passed, true, summary);
        assert.deepEqual(result.startupChanges, [{ tasks: ['open-task'], routines: [] }, { tasks: [], routines: [] }]);
        assert.match(summary, /new columns: tasks.undelivered_count/);
        assert.match(summary, /Startup 1 tasks: 1 changed rows; ids=\["open-task"\]/);
        assert.match(summary, /Startup 2 tasks: 0 changed rows/);
        assert.match(summary, /Previous code: not checked/);
        assert.doesNotMatch(summary, /private routine name|private task name|Fixture service/);
        assert.deepEqual(await readFile(path), before);
        await assert.rejects(readdir(result.workDirectory!), { code: 'ENOENT' });
    } finally { await rm(directory, { recursive: true, force: true }); }
});

function structureChanges(sql: string, initial = 'CREATE TABLE records(id INTEGER PRIMARY KEY, value TEXT)'): string[] {
    const db = new Database(':memory:');
    try {
        db.exec(`CREATE TABLE parent(id INTEGER PRIMARY KEY); ${initial}`);
        const before = snapshot(db).schema;
        db.exec(sql);
        return checkRollbackSafety(before, snapshot(db).schema);
    } finally { db.close(); }
}

test('rollback safety rejects new restrictions on existing tables', () => {
    const cases = [
        ['CREATE UNIQUE INDEX unique_value ON records(value)', 'UNIQUE index or constraint'],
        ['CREATE UNIQUE INDEX unique_value ON records(value) WHERE value IS NOT NULL', 'UNIQUE index or constraint'],
        ['DROP TABLE records; CREATE TABLE records(id INTEGER PRIMARY KEY, value TEXT UNIQUE)', 'UNIQUE index or constraint'],
        ['CREATE TRIGGER record_insert AFTER INSERT ON records BEGIN SELECT 1; END', 'trigger'],
        ['ALTER TABLE records ADD COLUMN checked INTEGER CHECK(checked>0)', 'CHECK constraint'],
        ['ALTER TABLE records ADD COLUMN parent_id INTEGER REFERENCES parent(id)', 'foreign key'],
        ['DROP TABLE records; CREATE TABLE records(id INTEGER PRIMARY KEY, value INTEGER)', 'column definition changed'],
        ['DROP TABLE records; CREATE TABLE records(id INTEGER PRIMARY KEY, value TEXT NOT NULL)', 'column definition changed'],
        ["DROP TABLE records; CREATE TABLE records(id INTEGER PRIMARY KEY, value TEXT DEFAULT '')", 'column definition changed'],
        ['DROP TABLE records; CREATE TABLE records(id INTEGER, value TEXT)', 'column definition changed'],
        ["DROP TABLE records; CREATE TABLE records(id INTEGER PRIMARY KEY, value TEXT GENERATED ALWAYS AS (id || '') VIRTUAL)", 'column definition changed'],
        ["DROP TABLE records; CREATE TABLE records(id INTEGER PRIMARY KEY, value TEXT GENERATED ALWAYS AS (id || '') STORED)", 'column definition changed'],
        ['ALTER TABLE records ADD COLUMN required TEXT NOT NULL', 'NOT NULL column has no default'],
        ['ALTER TABLE records ADD COLUMN required TEXT NOT NULL DEFAULT (NULL)', 'NOT NULL column has no default'],
        ['DROP TABLE records', 'table dropped or renamed'],
        ['ALTER TABLE records DROP COLUMN value', 'column dropped or renamed'],
    ];
    for (const [sql, failure] of cases) assert.ok(structureChanges(sql).some(value => value.includes(failure)), sql);
});

test('rollback safety allows nullable/defaulted columns and arbitrary restrictions on new tables', () => {
    for (const sql of [
        'ALTER TABLE records ADD COLUMN optional TEXT',
        'ALTER TABLE records ADD COLUMN defaulted INTEGER NOT NULL DEFAULT 0',
        `CREATE TABLE new_records(id INTEGER PRIMARY KEY, value INTEGER NOT NULL UNIQUE CHECK(value>0),
            parent_id INTEGER REFERENCES parent(id));
            CREATE UNIQUE INDEX unique_new_value ON new_records(value) WHERE value>1;
            CREATE TRIGGER new_insert AFTER INSERT ON new_records BEGIN SELECT 1; END`,
    ]) assert.deepEqual(structureChanges(sql), [], sql);
});

test('CHECK counting ignores strings, quoted names and comments', () => {
    assert.equal(countCheckConstraints(`CREATE TABLE records("CHECK(foo)" TEXT DEFAULT 'CHECK(''x'')',
        value INTEGER CHECK /* CHECK(false) */ (value>0), other TEXT CHECK(other != 'CHECK(')) -- CHECK(x)
        /* CHECK(x) */`), 2);
    assert.deepEqual(structureChanges("ALTER TABLE records ADD COLUMN example TEXT DEFAULT 'CHECK(x)' /* CHECK(x) */"), []);
});

test('rollback safety compares CHECK expressions with balanced parentheses and ignores formatting', () => {
    const initial = `CREATE TABLE records(id INTEGER PRIMARY KEY, value TEXT CHECK(value>=0),
        CHECK(length(value) > 0 AND value != 'CHECK(''x'')'))`;
    for (const expression of ['value>0', 'value>=1']) {
        const failures = structureChanges(`DROP TABLE records;
            ${initial.replace('value>=0', expression)}`, initial);
        assert.deepEqual(failures, ['rollback: new CHECK constraint: records']);
    }
    assert.deepEqual(structureChanges(`DROP TABLE records;
        CREATE TABLE records(id INTEGER PRIMARY KEY, value TEXT check /* CHECK(false) */ ( VALUE >= 0 ),
            check ( LENGTH ( VALUE ) > 0 and VALUE != 'CHECK(''x'')' -- unmatched ) CHECK(false)
            ))`, initial), []);
    assert.deepEqual(structureChanges(`DROP TABLE records;
        ${initial.replace("'CHECK(''x'')'", "'check(''x'')'")}`, initial), ['rollback: new CHECK constraint: records']);
});

async function previousCheckout(directory: string, source?: string): Promise<string> {
    const checkout = join(directory, 'previous');
    await mkdir(checkout);
    for (const file of ['database.ts', 'schema.ts', 'luxmedSmartSchema.ts']) await copyFile(resolve(file), join(checkout, file));
    if (source !== undefined) await writeFile(join(checkout, 'database.ts'), source, 'utf8');
    return checkout;
}

test('previous checkout runs its older queries and optional routine migration on the migrated copy', async () => {
    const { directory, path, db } = await fixture();
    db.close();
    const before = await readFile(path);
    try {
        const previous = await previousCheckout(directory);
        await writeFile(join(previous, 'routineSchedule.ts'), `import db from './database';
            export function migrateInactiveRoutineTasks() {
                db.prepare('SELECT closed_reason FROM tasks').all();
                db.prepare("INSERT INTO bot_state(key,value,updated_at) VALUES ('previous-migration-ran','yes','2000-01-01')").run();
            }`, 'utf8');
        const result = await replayLuxmed(path, { previous });
        assert.equal(result.passed, true, formatReplaySummary(result));
        assert.equal(result.previousChecked, true);
        assert.match(formatReplaySummary(result), /Previous code: checked \(PASS\)/);
        assert.deepEqual(await readFile(path), before);
        await assert.rejects(readdir(result.workDirectory!), { code: 'ENOENT' });
        assert.deepEqual((await readdir(directory)).sort(), ['backup.sqlite', 'previous']);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('previous checkout missing a queried column fails by name and removes work files', async () => {
    const { directory, path, db } = await fixture();
    db.close();
    try {
        const previous = await previousCheckout(directory, `import Database from 'better-sqlite3';
            const db = new Database(process.env.DB_PATH!);
            db.prepare('SELECT nonexistent_previous_column FROM tasks').all();
            export default db;`);
        const result = await replayLuxmed(path, { previous });
        assert.equal(result.passed, false);
        assert.deepEqual(result.failures, ['previous code: previous worker failed: SqliteError: no such column: nonexistent_previous_column']);
        assert.match(formatReplaySummary(result), /Previous code: checked \(FAIL\)/);
        await assert.rejects(readdir(result.workDirectory!), { code: 'ENOENT' });
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('previous releases without a routine migration remain compatible', async () => {
    const { directory, path, db } = await fixture();
    db.close();
    try {
        const previous = await previousCheckout(directory);
        const absentModule = await replayLuxmed(path, { previous });
        assert.equal(absentModule.passed, true, formatReplaySummary(absentModule));
        await assert.rejects(readdir(absentModule.workDirectory!), { code: 'ENOENT' });
        await writeFile(join(previous, 'routineSchedule.ts'), 'export const previousRelease = true;', 'utf8');
        const absentExport = await replayLuxmed(path, { previous });
        assert.equal(absentExport.passed, true, formatReplaySummary(absentExport));
        await assert.rejects(readdir(absentExport.workDirectory!), { code: 'ENOENT' });
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('previous routine migration fails on diagnostics, row loss or network attempts', async t => {
    for (const [source, failure] of [
        ["console.error('private diagnostic text');", 'app diagnostic'],
        ["throw Object.assign(new TypeError('private diagnostic text'), { code: 123 });", 'worker failed: TypeError'],
        ["throw Object.assign(new Error('x'.repeat(350)), { name: 'SqliteError' });", `worker failed: SqliteError: ${'x'.repeat(300)}`],
        ["throw Object.assign(new Error('coded SQLite failure'), { code: 'SQLITE_ERROR' });", 'worker failed: Error: coded SQLite failure'],
        ["db.prepare('DELETE FROM users WHERE user_id=0').run();", 'row count decreased: users'],
        ["await fetch('http://luxmed-replay.invalid/api/v1/capabilities').catch(() => {});", 'network blocked'],
    ]) await t.test(failure, async () => {
        const { directory, path, db } = await fixture();
        db.close();
        try {
            const previous = await previousCheckout(directory);
            await writeFile(join(previous, 'routineSchedule.ts'), `import db from './database';
                export async function migrateInactiveRoutineTasks() { ${source} }`, 'utf8');
            const result = await replayLuxmed(path, { previous });
            const summary = formatReplaySummary(result);
            assert.equal(result.passed, false, summary);
            assert.ok(result.failures.some(value => value.startsWith('previous code:') && value.includes(failure)), summary);
            if (failure.startsWith('worker failed:')) assert.deepEqual(result.failures, [`previous code: previous ${failure}`]);
            assert.match(summary, /Previous code: checked \(FAIL\)/);
            assert.doesNotMatch(summary, /private diagnostic text/);
            await assert.rejects(readdir(result.workDirectory!), { code: 'ENOENT' });
        } finally { await rm(directory, { recursive: true, force: true }); }
    });
});

test('a worker that never finishes times out and releases its work directory', async () => {
    const { directory, path, db } = await fixture();
    db.close();
    try {
        const previous = await previousCheckout(directory, `await new Promise(() => setInterval(() => {}, 1000));`);
        const result = await replayLuxmed(path, { previous, workerTimeoutMs: 10000 });
        assert.equal(result.passed, false);
        assert.deepEqual(result.failures, ['previous code: worker timed out after 10 s']);
        await assert.rejects(readdir(result.workDirectory!), { code: 'ENOENT' });
    } finally { await rm(directory, { recursive: true, force: true }); }
});
