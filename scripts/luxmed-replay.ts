import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Socket } from 'node:net';
import { Socket as DatagramSocket } from 'node:dgram';
import type TelegramBot from 'node-telegram-bot-api';

export interface ReplayColumn {
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
    hidden: number;
}
export type ReplaySchema = Record<string, {
    columns: ReplayColumn[];
    uniqueIndexes: string[];
    triggers: string[];
    foreignKeys: string[];
    checks: string[];
}>;
interface Snapshot {
    integrity: string[];
    schema: ReplaySchema;
    rows: Record<string, number>;
}
interface PollingReport {
    cycles: number;
    idle: boolean;
    sidecarCalls: Record<string, number>;
    telegramSends: number;
    cycleErrors: number;
    budgets: string[];
}
interface WorkerReport {
    snapshot: Snapshot;
    failures: string[];
    ended?: number;
    polling?: PollingReport;
    changes: StartupChanges;
}
type StartupChanges = Record<'tasks' | 'routines', string[]>;
interface ReplayOptions {
    previous?: string;
    workerTimeoutMs?: number;
}
export interface ReplayResult {
    passed: boolean;
    failures: string[];
    workDirectory?: string;
    before?: Snapshot;
    migrations: Snapshot[];
    ended: number;
    polling?: PollingReport;
    startupChanges: StartupChanges[];
    previousChecked: boolean;
}

const scriptPath = fileURLToPath(import.meta.url);
const root = dirname(dirname(scriptPath));
const sidecarOrigin = 'http://luxmed-replay.invalid';
const hourMs = 3600000;
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const message = (error: unknown) => String(error instanceof Error ? error.message : error).replace(/[\r\n]+/g, ' ');

function errorReason(error: unknown): string {
    const detail = error as { name?: unknown; code?: unknown; message?: unknown } | null;
    const name = typeof detail?.name === 'string' ? detail.name : 'Error';
    return name === 'SqliteError' || (typeof detail?.code === 'string' && detail.code.startsWith('SQLITE_'))
        ? `${name}: ${message(detail?.message || '').slice(0, 300)}` : name;
}

function checkExpressions(sql: string): string[] {
    // Keep quoted tokens intact so their parentheses cannot affect expression balancing.
    const tokens = (sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\r\n]*|\/\*[\s\S]*?\*\/|\w+|->>|->|>=|<=|<>|!=|==|\|\||<<|>>|[^\s]/g) || [])
        .filter(token => !token.startsWith('--') && !token.startsWith('/*'));
    const checks: string[] = [];
    for (let index = 0; index < tokens.length; index++) {
        if (tokens[index].toUpperCase() !== 'CHECK' || tokens[index + 1] !== '(') continue;
        const expression: string[] = [];
        let depth = 1;
        for (index += 2; index < tokens.length; index++) {
            const token = tokens[index];
            if (token === '(') depth++;
            if (token === ')' && --depth === 0) break;
            expression.push(/^(?:'|"|`|\[)/.test(token) ? token : token.toLowerCase());
        }
        checks.push(expression.join(' '));
    }
    return checks;
}

export function countCheckConstraints(sql: string): number {
    return checkExpressions(sql).length;
}

export function snapshot(db: Database.Database): Snapshot {
    const schema: ReplaySchema = Object.create(null);
    const rows: Record<string, number> = Object.create(null);
    const tables = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string; sql: string }[];
    for (const { name, sql } of tables) {
        const indexes = db.prepare(`PRAGMA index_list(${quote(name)})`).all() as { name: string; unique: number; partial: number }[];
        schema[name] = {
            columns: db.prepare(`PRAGMA table_xinfo(${quote(name)})`).all() as ReplayColumn[],
            uniqueIndexes: indexes.filter(index => index.unique).map(index => JSON.stringify([
                index.name, index.partial, db.prepare(`PRAGMA index_xinfo(${quote(index.name)})`).all(),
                db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(index.name),
            ])),
            triggers: (db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name")
                .all(name)).map(row => JSON.stringify(row)),
            foreignKeys: db.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all().map(row => JSON.stringify(row)),
            checks: checkExpressions(sql || ''),
        };
        rows[name] = (db.prepare(`SELECT COUNT(*) AS n FROM ${quote(name)}`).get() as { n: number }).n;
    }
    const integrity = (db.pragma('integrity_check') as { integrity_check: string }[]).map(row => row.integrity_check);
    return { integrity, schema, rows };
}

/** Restrictions on new tables cannot break older queries against existing tables. */
export function checkRollbackSafety(before: ReplaySchema, after: ReplaySchema): string[] {
    const failures: string[] = [];
    for (const [table, previous] of Object.entries(before)) {
        if (!Object.hasOwn(after, table)) {
            failures.push(`rollback: table dropped or renamed: ${table}`);
            continue;
        }
        const columns = previous.columns;
        const nextTable = after[table];
        for (const column of columns) {
            const next = nextTable.columns.find(next => next.name === column.name);
            if (!next)
                failures.push(`rollback: column dropped or renamed: ${table}.${column.name}`);
            else if (['type', 'notnull', 'dflt_value', 'pk', 'hidden'].some(key => column[key as keyof ReplayColumn] !== next[key as keyof ReplayColumn]))
                failures.push(`rollback: column definition changed: ${table}.${column.name}`);
        }
        for (const column of nextTable.columns) {
            const missingDefault = column.dflt_value === null || /^\(*\s*NULL\s*\)*$/i.test(column.dflt_value);
            if (!columns.some(previous => previous.name === column.name) && column.notnull && missingDefault)
                failures.push(`rollback: NOT NULL column has no default: ${table}.${column.name}`);
        }
        for (const [key, label] of [['uniqueIndexes', 'UNIQUE index or constraint'], ['triggers', 'trigger'], ['foreignKeys', 'foreign key']] as const) {
            if (nextTable[key].some(value => !previous[key].includes(value)))
                failures.push(`rollback: new ${label}: ${table}`);
        }
        if (nextTable.checks.some(check => !previous.checks.includes(check))) failures.push(`rollback: new CHECK constraint: ${table}`);
    }
    return failures;
}

function checkSnapshot(before: Snapshot, after: Snapshot, label: string): string[] {
    const failures = checkRollbackSafety(before.schema, after.schema).map(failure => `${label}: ${failure}`);
    if (after.integrity.length !== 1 || after.integrity[0] !== 'ok') failures.push(`${label}: integrity_check: ${after.integrity.join(', ')}`);
    for (const [table, count] of Object.entries(before.rows)) {
        if (Object.hasOwn(after.rows, table) && after.rows[table] < count)
            failures.push(`${label}: row count decreased: ${table} (${count} -> ${after.rows[table]})`);
    }
    return failures;
}

function workerEnvironment(workPath: string): NodeJS.ProcessEnv {
    // Do not inherit credentials, proxy settings, NODE_OPTIONS, or dotenv preload options.
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    return { ...env, DB_PATH: workPath, TZ: 'Europe/Warsaw', LUXMED_SIDECAR_URL: sidecarOrigin,
        GOOGLE_MAPS_API_KEY: 'replay-fake-key', GOOGLE_ROUTES_CACHE_PERMITTED: 'true',
        GOOGLE_GEOCODING_CACHE_PERMITTED: 'true' };
}

async function runWorker(workPath: string, mode: 'migrate' | 'replay' | 'previous', now: number,
    timeoutMs = 600000, previous = ''): Promise<WorkerReport> {
    return new Promise((resolveWorker, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', scriptPath, '--worker', mode, workPath, String(now), previous], {
            cwd: root, env: workerEnvironment(workPath), stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
        });
        let report: WorkerReport | undefined;
        let reason: string | undefined;
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
        child.on('message', value => {
            const received = value as WorkerReport | { error: string };
            if ('error' in received) reason = received.error;
            else report = received;
        });
        child.on('error', error => { clearTimeout(timer); reject(error); });
        child.on('close', code => {
            clearTimeout(timer);
            // Wait for close before cleanup so SQLite no longer holds the work copy open.
            if (timedOut) reject(new Error(`worker timed out after ${timeoutMs / 1000} s`));
            else if (reason) reject(new Error(`${mode} worker failed: ${reason}`));
            else if (code !== 0 || !report) reject(new Error(`${mode} worker exited ${code}`));
            else resolveWorker(report);
        });
    });
}

/** Copy an offline db.backup() file; never open the input with SQLite. */
export async function replayLuxmed(inputPath: string, options: ReplayOptions = {}): Promise<ReplayResult> {
    const result: ReplayResult = { passed: false, failures: [], migrations: [], ended: 0, startupChanges: [], previousChecked: false };
    let stage = 'input';
    try {
        const source = resolve(inputPath);
        if (!(await stat(source)).isFile()) throw new Error('Input is not a database file');
        let previous: string | undefined;
        if (options.previous) {
            previous = await realpath(resolve(options.previous));
            const path = relative(await realpath(root), previous);
            if (isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`))
                throw new Error('Previous checkout must be inside this repository folder');
            if (!(await stat(join(previous, 'database.ts'))).isFile()) throw new Error('Previous database.ts is not a file');
        }
        const temporaryRoot = join(root, '.local', 'tmp');
        await mkdir(temporaryRoot, { recursive: true });
        result.workDirectory = await mkdtemp(join(temporaryRoot, 'tmp-luxmed-replay-'));
        const workPath = join(result.workDirectory, 'work.sqlite');
        stage = 'copy';
        for (const suffix of ['', '-wal', '-shm']) {
            try { await copyFile(source + suffix, workPath + suffix); }
            catch (error) {
                if (!suffix || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
        }
        stage = 'baseline';
        const baseline = new Database(workPath, { fileMustExist: true });
        try { result.before = snapshot(baseline); }
        finally { baseline.close(); }
        if (result.before.integrity.length !== 1 || result.before.integrity[0] !== 'ok')
            result.failures.push(`baseline: integrity_check: ${result.before.integrity.join(', ')}`);
        const now = Date.now();
        for (const [index, mode] of (['migrate', 'replay'] as const).entries()) {
            stage = `startup ${index + 1}`;
            const report = await runWorker(workPath, mode, now, options.workerTimeoutMs);
            const previous = result.migrations.at(-1) || result.before;
            result.failures.push(...checkSnapshot(result.before, report.snapshot, stage), ...report.failures);
            // Also catch a second startup removing rows or columns added by the first.
            if (index) result.failures.push(...checkSnapshot(previous, report.snapshot, 'startup 2 versus startup 1'));
            result.migrations.push(report.snapshot);
            result.startupChanges.push(report.changes);
            result.ended = report.ended ?? result.ended;
            result.polling = report.polling ?? result.polling;
        }
        if (previous) {
            stage = 'previous code';
            result.previousChecked = true;
            const db = new Database(workPath, { fileMustExist: true });
            let before: Snapshot;
            try { before = snapshot(db); }
            finally { db.close(); }
            const report = await runWorker(workPath, 'previous', now, options.workerTimeoutMs, previous);
            result.failures.push(...checkSnapshot(before, report.snapshot, stage), ...report.failures);
        }
    } catch (error) {
        result.failures.push(`${stage}: ${message(error)}`);
    } finally {
        if (result.workDirectory) {
            try { await rm(result.workDirectory, { recursive: true, force: true }); }
            catch (error) { result.failures.push(`cleanup: ${message(error)}`); }
        }
    }
    result.failures = [...new Set(result.failures)];
    result.passed = result.failures.length === 0;
    return result;
}

export function openWorkAccounts(db: Database.Database): number[] {
    return (db.prepare(`SELECT DISTINCT account_id FROM (
        SELECT account_id FROM luxmed_monitorings WHERE active=1
        UNION ALL SELECT account_id FROM luxmed_booking_attempts
            WHERE state IN ('pending','unknown') OR
                (state IN ('succeeded','cancelled') AND reservation_id IS NOT NULL AND acknowledged_at IS NULL)
        UNION ALL SELECT account_id FROM luxmed_cancellation_reviews
    ) ORDER BY account_id`).all() as { account_id: number }[]).map(row => row.account_id);
}

export function checkPollingCycle(accounts: number[], reported: number[], callCount: number): string[] {
    const failures: string[] = [];
    if (JSON.stringify([...accounts].sort((a, b) => a - b)) !== JSON.stringify([...reported].sort((a, b) => a - b)))
        failures.push('polling: workAccounts() disagrees with open work rows');
    if (!accounts.length && callCount) failures.push('polling: sidecar calls with no work');
    return failures;
}

export interface ReplayCall {
    endpoint: string;
    account: string;
    hour: number;
    monitors: string[];
}

export function checkPollingBudgets(calls: ReplayCall[], idle: boolean): { failures: string[]; budgets: string[] } {
    const failures: string[] = [];
    const hourlyCalls = new Map<string, { category: string; resource: string; hour: number; count: number }>();
    for (const call of calls) {
        const category = call.endpoint === 'GET /api/v1/capabilities' ? 'capabilities'
            : call.endpoint.endsWith('/terms/search') ? 'search'
            : /\/visits\/reserved(?:\/verified)?$/.test(call.endpoint) ? 'reservations'
            : call.endpoint.endsWith('/visits/cancellation-receipts') ? 'receipts'
            : call.endpoint.endsWith('/legacy-booking-barrier') ? 'barrier' : null;
        if (category === 'search' && !call.monitors.length) failures.push('polling: search has no matching active monitor');
        if (!category) continue;
        const resource = category === 'capabilities' ? 'global' : `account ${call.account}`;
        const key = JSON.stringify([category, resource, call.hour]);
        const group = hourlyCalls.get(key) || { category, resource, hour: call.hour, count: 0 };
        group.count++; hourlyCalls.set(key, group);
    }
    if (idle && calls.length) failures.push(`polling: idle database made ${calls.length} sidecar calls`);
    const rates = [['capabilities', 6], ['search', 30], ['reservations', 6], ['receipts', 4], ['barrier', 2]] as const;
    const budgets: string[] = [];
    for (const [category, rate] of rates) {
        let observed = 0, allowed = 0;
        for (const group of hourlyCalls.values()) {
            if (group.category !== category) continue;
            const limit = idle ? 0 : rate + 1;
            observed += group.count; allowed += limit;
            if (group.count > limit)
                failures.push(`polling budget: ${category}, ${group.resource}, hour ${group.hour + 1}: ${group.count} > ${limit}`);
        }
        budgets.push(`${category}: ${observed} calls; ${rate}/hour/${category === 'capabilities' ? 'global' : 'account'} + 1/hour tolerance (checked allowance ${allowed})`);
    }
    return { failures, budgets };
}

function startupRows(db: Database.Database): Record<'tasks' | 'routines', Map<string, Record<string, unknown>>> {
    const read = (table: string) => {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) return new Map<string, Record<string, unknown>>();
        return new Map((db.prepare(`SELECT * FROM ${quote(table)}`).all() as Record<string, unknown>[])
            .map(row => [String(row.id), row]));
    };
    return { tasks: read('tasks'), routines: read('routines') };
}

function changedRows(before: ReturnType<typeof startupRows>, after: ReturnType<typeof startupRows>): StartupChanges {
    const changed = (table: 'tasks' | 'routines') => [...new Set([...before[table].keys(), ...after[table].keys()])]
        .filter(id => {
            const previous = before[table].get(id), next = after[table].get(id);
            return !previous || !next || Object.keys(previous).some(column => JSON.stringify(previous[column]) !== JSON.stringify(next[column]));
        }).sort();
    return { tasks: changed('tasks'), routines: changed('routines') };
}

async function replayWorker(mode: string, now: number, previous?: string): Promise<WorkerReport> {
    let clock = now;
    Date.now = () => clock;
    Math.random = () => 0.5;
    const calls: ReplayCall[] = [];
    const failures: string[] = [];
    let phase = mode === 'previous' ? 'previous code' : 'startup';
    let cycleProblem = false;
    let cycleErrors = 0;
    const capabilities = ['smart-booking-v1', 'reservation-end-times-v1', 'smart-booking-attempts-v3',
        'smart-booking-attempts-v4', 'smart-booking-lockterm-review-v1', 'monitor-quiesce-v1',
        'reservation-range-complete-v1', 'legacy-monitor-fence-v1', 'legacy-booking-barrier-v2',
        'smart-booking-enrollment-fence-v2', 'smart-booking-identity-fence-v1', 'cancellation-receipts-v3'];
    const blockNetwork = () => {
        failures.push(`${phase}: network blocked`);
        throw new Error('Replay blocked an unexpected network request');
    };
    Socket.prototype.connect = blockNetwork;
    DatagramSocket.prototype.send = blockNetwork;
    globalThis.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== sidecarOrigin || phase !== 'polling') {
            return blockNetwork();
        }
        const method = init?.method || (input instanceof Request ? input.method : 'GET');
        const path = url.pathname;
        const endpoint = `${method} ${path.replace(/\/accounts\/[^/]+/, '/accounts/:id')
            .replace(/(\/booking-attempts\/)[^/]+/, '$1:id')}`;
        const account = /\/accounts\/([^/]+)/.exec(path)?.[1] || 'global';
        let monitors: string[] = [];
        if (method === 'POST' && path.endsWith('/terms/search')) {
            const params = JSON.parse(String(init?.body)) as { cityId: number; serviceId: number; dateFrom: string;
                dateTo: string; timeFrom: string; timeTo: string };
            // Match active monitors to reject stray searches; budget each request once per account.
            monitors = (db.prepare(`SELECT id FROM luxmed_monitorings WHERE active=1 AND account_id=?
                AND city_id=? AND service_id=? AND time_from=? AND time_to=?
                AND substr(date_from,1,10)<=? AND substr(date_to,1,10)>=?`).all(account, params.cityId, params.serviceId,
                params.timeFrom, params.timeTo, params.dateFrom.slice(0, 10), params.dateTo.slice(0, 10)) as { id: string }[]).map(row => row.id);
            if (!monitors.length) failures.push('polling: search has no matching active monitor');
        }
        calls.push({ endpoint, account, hour: Math.floor((clock - now) / hourMs), monitors });
        let data: unknown;
        if (method === 'GET' && path === '/api/v1/capabilities') data = capabilities;
        else if (method === 'GET' && /^\/api\/v1\/accounts\/[^/]+\/legacy-booking-barrier$/.test(path)) data = { state: 'clear' };
        else if (method === 'GET' && /\/booking-attempts\/[^/]+$/.test(path)) data = { state: 'failed', errorCode: 'BOOKING_NOT_SUBMITTED' };
        else if (method === 'POST' && /\/booking-attempts\/[^/]+\/acknowledge$/.test(path)) data = {};
        else if ((method === 'POST' && /\/terms\/search$/.test(path))
            || (method === 'GET' && /\/(visits\/reserved(?:\/verified)?|visits\/cancellation-receipts|monitorings|cities|services|doctors)$/.test(path))) data = [];
        else {
            failures.push(`fake sidecar: unsupported endpoint ${endpoint}`);
            throw new Error(`Unsupported fake sidecar endpoint: ${endpoint}`);
        }
        return new Response(JSON.stringify({ success: true, data }));
    };
    // App logging can contain patient data. Return named check failures through IPC instead.
    console.log = () => {};
    console.warn = console.error = () => {
        cycleProblem = true;
        if (failures.length < 20) failures.push(`${phase}: app diagnostic`);
    };
    const baseline = new Database(process.env.DB_PATH!, { fileMustExist: true, readonly: true });
    let before: ReturnType<typeof startupRows>;
    try { before = startupRows(baseline); }
    finally { baseline.close(); }
    const checkout = mode === 'previous' ? previous! : root;
    const { default: db } = await import(pathToFileURL(join(checkout, 'database.ts')).href);
    try {
        const routinePath = join(checkout, 'routineSchedule.ts');
        // A previous release may predate this module or export.
        const hasRoutine = await stat(routinePath).then(() => true, error => {
            if (mode === 'previous' && error.code === 'ENOENT') return false;
            throw error;
        });
        if (hasRoutine) {
            const routine = await import(pathToFileURL(routinePath).href);
            if (mode !== 'previous' || typeof routine.migrateInactiveRoutineTasks === 'function')
                await routine.migrateInactiveRoutineTasks();
        }
        const report: WorkerReport = { snapshot: snapshot(db), failures, changes: changedRows(before, startupRows(db)) };
        if (mode !== 'replay') return report;
        const { smartStore } = await import('../luxmedSmartStore.ts');
        phase = 'lifecycle';
        const outboxBefore = new Set((db.prepare('SELECT id FROM luxmed_notification_outbox').all() as { id: string }[]).map(row => row.id));
        const ended = smartStore.lifecycle();
        report.ended = ended.length;
        const newNotices = (db.prepare('SELECT id FROM luxmed_notification_outbox').all() as { id: string }[])
            .filter(row => !outboxBefore.has(row.id));
        for (const ending of ended) {
            const id = ending.slice(0, ending.lastIndexOf(': '));
            if (newNotices.filter(row => row.id === `ended:${id}`).length !== 1)
                failures.push(`lifecycle: monitor ${id} did not get exactly one new outbox row`);
        }
        if (newNotices.length !== ended.length) failures.push('lifecycle: outbox row delta differs from monitors ended');
        const noticesAfter = db.prepare('SELECT * FROM luxmed_notification_outbox ORDER BY id').all();
        if (smartStore.lifecycle().length) failures.push('lifecycle: second pass ended monitors');
        if (JSON.stringify(noticesAfter) !== JSON.stringify(db.prepare('SELECT * FROM luxmed_notification_outbox ORDER BY id').all()))
            failures.push('lifecycle: second pass changed the outbox');

        phase = 'polling';
        const idle = openWorkAccounts(db).length === 0;
        const { runLuxmedMonitoringCycle, initLuxmedMonitor } = await import('../luxmedMonitor.ts');
        let telegramSends = 0;
        const bot = { sendMessage: async () => { telegramSends++; return { message_id: telegramSends }; } } as unknown as TelegramBot;
        initLuxmedMonitor(bot);
        const eventStart = (db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM bot_events').get() as { id: number }).id;
        for (let tick = 0; tick < 17280; tick++) {
            clock = now + tick * 5000;
            const callStart = calls.length;
            const accounts = openWorkAccounts(db);
            const reported = smartStore.workAccounts();
            cycleProblem = false;
            try { await runLuxmedMonitoringCycle(); }
            catch (error) { cycleProblem = true; failures.push(`polling: cycle threw: ${errorReason(error)}`); }
            if (cycleProblem) cycleErrors++;
            failures.push(...checkPollingCycle(accounts, reported, calls.length - callStart));
        }
        const eventErrors = (db.prepare("SELECT COUNT(*) AS n FROM bot_events WHERE id>? AND type='luxmed_monitor_failed'")
            .get(eventStart) as { n: number }).n;
        cycleErrors = Math.max(cycleErrors, eventErrors);
        if (cycleErrors) failures.push(`polling: ${cycleErrors} cycle errors`);
        const sidecarCalls: Record<string, number> = {};
        for (const call of calls)
            sidecarCalls[call.endpoint] = (sidecarCalls[call.endpoint] || 0) + 1;
        const { budgets, failures: budgetFailures } = checkPollingBudgets(calls, idle);
        failures.push(...budgetFailures);
        report.polling = { cycles: 17280, idle, sidecarCalls, telegramSends, cycleErrors, budgets };
        return report;
    } finally { db.close(); }
}

export function formatReplaySummary(result: ReplayResult): string {
    const lines = [`LuxMed replay: ${result.passed ? 'PASS' : 'FAIL'}`];
    if (result.before) {
        lines.push(`Before migrations: integrity_check=${result.before.integrity.join(', ')}`);
        lines.push(`Tables and rows: ${Object.entries(result.before.rows).map(([table, rows]) => `${table}=${rows}`).join(', ')}`);
        for (const [index, after] of result.migrations.entries()) {
            const before = index ? result.migrations[index - 1] : result.before;
            const tables = Object.keys(after.schema).filter(table => !Object.hasOwn(before.schema, table));
            const columns = Object.entries(after.schema).flatMap(([table, info]) => Object.hasOwn(before.schema, table)
                ? info.columns.filter(col => !before.schema[table].columns.some(old => old.name === col.name)).map(col => `${table}.${col.name}`) : []);
            lines.push(`Startup ${index + 1}: integrity_check=${after.integrity.join(', ')}; new tables: ${tables.join(', ') || 'none'}; new columns: ${columns.join(', ') || 'none'}`);
            for (const table of ['tasks', 'routines'] as const) {
                const ids = result.startupChanges[index][table];
                lines.push(`Startup ${index + 1} ${table}: ${ids.length} changed rows; ids=${JSON.stringify(ids)}`);
            }
        }
    }
    if (result.migrations.length === 2)
        lines.push(`Rollback and row preservation: ${result.failures.some(failure => /rollback:|row count decreased:/.test(failure)) ? 'FAIL' : 'PASS'}`);
    lines.push(`Previous code: ${result.previousChecked ? `checked (${result.failures.some(failure => failure.startsWith('previous code:')) ? 'FAIL' : 'PASS'})` : 'not checked'}`);
    lines.push(result.polling ? `Lifecycle: ${result.ended} monitors ended; outbox and second pass checks: ${result.failures.some(failure => failure.startsWith('lifecycle:')) ? 'FAIL' : 'PASS'}` : 'Lifecycle: not completed');
    if (result.polling) {
        lines.push(`Polling: ${result.polling.cycles} cycles; Telegram sends=${result.polling.telegramSends}; cycle errors=${result.polling.cycleErrors}; idle=${result.polling.idle}`);
        lines.push(`Sidecar calls: ${Object.entries(result.polling.sidecarCalls).map(([endpoint, count]) => `${endpoint}=${count}`).join(', ') || 'none'}`);
        lines.push(...result.polling.budgets);
    }
    lines.push(...result.failures.map(failure => `FAIL: ${failure}`));
    return lines.join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
    if (process.argv[2] === '--worker' && process.send) {
        try {
            const report = await replayWorker(process.argv[3], Number(process.argv[5]), process.argv[6]);
            process.send(report);
            process.disconnect();
        } catch (error) {
            process.send({ error: errorReason(error) });
            process.exitCode = 1;
            process.disconnect();
        }
    } else if (!process.argv[2] || (process.argv.length !== 3 &&
        (process.argv.length !== 5 || process.argv[3] !== '--previous'))) {
        console.error('Usage: yarn test:luxmed:replay <path-to-database-backup> [--previous <dir>]');
        process.exitCode = 1;
    } else {
        const result = await replayLuxmed(process.argv[2], { previous: process.argv[4] });
        if (result.failures.some(failure => failure.startsWith('input:')))
            console.error('Usage: yarn test:luxmed:replay <path-to-database-backup> [--previous <dir>]');
        console.log(formatReplaySummary(result));
        process.exitCode = result.passed ? 0 : 1;
    }
}
