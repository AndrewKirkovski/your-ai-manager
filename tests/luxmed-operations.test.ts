import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DateTime } from 'luxon';
import type { Request, Response as ExpressResponse } from 'express';
import type { CancellationReviewBody, LuxmedCancellationReceipt, LuxmedEvent, LuxmedTerm } from '../luxmedAdapter.ts';
import Database from 'better-sqlite3';
import { applySmartHoldMigrations, SMART_SCHEMA_SQL } from '../luxmedSmartSchema.ts';
import { BOOKING_ZONE, evaluateSlot, zonedTime, type AvailabilityPolicy, type Slot } from '../luxmedAvailability.ts';
import { applyColumnMigrations } from '../schema.ts';

process.env.DB_PATH = ':memory:';
const db = (await import('../database.ts')).default;
const { smartStore, digest } = await import('../luxmedSmartStore.ts');
const { createLuxmedMonitoring, saveLuxmedAccount } = await import('../userStore.ts');
const { runLuxmedMonitoringCycle, initLuxmedMonitor } = await import('../luxmedMonitor.ts');
const { smartBooking, SmartBookingCoordinator, smartDependencies, monitorRulesFingerprint } = await import('../luxmedSmartBooking.ts');
const { luxmedGetReserved, luxmedCancellationReceipts, luxmedLogin, luxmedCancelVisit, luxmedHealthCheck, LuxmedApiError } = await import('../luxmedAdapter.ts');
const { LuxmedUsage, usageEndpoint } = await import('../luxmedUsage.ts');
const { luxmedStatus, luxmedStatusText } = await import('../luxmedStatus.ts');
const { queueLuxmedCallback } = await import('../luxmedWebhook.ts');
const { initOwnerAlerts } = await import('../ownerAlerts.ts');
const { slashMessageNeedsIngressHold } = await import('../luxmedAvailabilityIngress.ts');
const realNow = Date.now;
const realFetch = globalThis.fetch;
let clock = Date.UTC(2027, 0, 1);

function reset() {
    globalThis.fetch = async () => { throw new Error('Test request must be mocked'); };
    db.pragma('foreign_keys=OFF');
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'luxmed_%'").all() as { name: string }[])
        db.prepare(`DELETE FROM ${name}`).run();
    db.prepare('DELETE FROM bot_state').run();
    db.pragma('foreign_keys=ON');
    clock += 2 * 86400000;
    Date.now = () => clock;
}
function monitor(id = 'test-monitor', userId = 1, accountId = 1, rangeDays = 6) {
    db.prepare('INSERT OR IGNORE INTO users(user_id,chat_id) VALUES (?,?)').run(userId, userId);
    saveLuxmedAccount(userId, accountId, 'fixture');
    const config = createLuxmedMonitoring({ id, userId, accountId, serviceId: 6, serviceName: `Приём ${userId}`,
        cityId: 1, cityName: 'Warszawa', clinicIds: null, doctorIds: null, englishOnly: false,
        dateFrom: new Date(clock).toISOString().slice(0, 10), dateTo: new Date(clock + rangeDays * 86400000).toISOString().slice(0, 10),
        timeFrom: '08:00', timeTo: '20:00', autobook: true, rebookIfExists: false });
    smartStore.enroll(id, userId);
    db.prepare("UPDATE luxmed_smart_monitors SET state='active',confirmed_fingerprint=? WHERE monitoring_id=?")
        .run(monitorRulesFingerprint(config), id);
    db.prepare(`INSERT OR REPLACE INTO luxmed_availability(user_id,revision,policy,state,updated_at)
        VALUES (?,1,?,'confirmed',?)`).run(userId, JSON.stringify({}), clock);
    return config;
}
const caps = ['smart-booking-attempts-v3', 'cancellation-receipts-v3', 'legacy-booking-barrier-v2'];
function fakeSidecar(calls: Map<string, number[]>) {
    globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        const endpoint = usageEndpoint(init?.method || 'GET', path);
        const times = calls.get(endpoint) || []; times.push(clock); calls.set(endpoint, times);
        const data = path.endsWith('/capabilities') ? caps : path.endsWith('/legacy-booking-barrier') ? { state: 'clear' } : [];
        return new Response(JSON.stringify({ success: true, data }));
    };
}
async function ticks(hours: number) {
    const end = clock + hours * 3600000;
    while (clock < end) { await runLuxmedMonitoringCycle(); clock += 5000; }
}
function restore() { Date.now = realNow; globalThis.fetch = realFetch; }

test('health checks keep their result and three-second timeout without recording API usage', async t => {
    reset();
    const timeouts: number[] = [];
    t.mock.method(AbortSignal, 'timeout', (ms: number) => {
        timeouts.push(ms);
        return new AbortController().signal;
    });
    t.mock.method(console, 'error', () => {});
    let requests = 0;
    globalThis.fetch = async (url, options) => {
        requests++;
        assert.equal(new URL(String(url)).pathname, '/api/v1/health');
        assert.equal(options?.method, 'GET');
        return new Response(JSON.stringify({success: true, data: 'ok'}));
    };
    try {
        assert.equal(await luxmedHealthCheck(), true);
        globalThis.fetch = async () => { requests++; throw new Error('fixture health failure'); };
        assert.equal(await luxmedHealthCheck(), false);
        assert.equal(requests, 2);
        assert.deepEqual(timeouts, [3000, 3000]);
        assert.equal((db.prepare('SELECT COUNT(*) AS n FROM luxmed_api_usage').get() as {n: number}).n, 0);
    } finally { restore(); }
});

test('twenty cold slots check twelve, then resume after two minutes within the account search budget', async () => {
    reset(); const config = monitor('twelve-slots', 950, 950);
    config.autobook = false;
    const day = new Date(clock + 2 * 86400000).toISOString().slice(0, 10);
    const policy: AvailabilityPolicy = { version: 1, timezone: 'Europe/Warsaw', originLocationId: 'home',
        windows: [{ date: day, from: '08:00', to: '20:00' }], commitments: [], unresolved: [], softPreferences: [],
        maxTransitMinutes: 45, maxTaxiMinutes: 30, preparationConfirmed: false };
    const home = smartStore.place(950, 'home', 'Home', 52, 21);
    smartStore.verifyLocation(950, home.id, home.revision);
    const clinic = smartStore.place(950, 'clinic:1:2', 'Testowa 2, Warszawa', 52.1, 21.1,
        [{ long_name: 'Testowa', types: ['route'] }, { long_name: '2', types: ['street_number'] }]);
    smartStore.verifyClinic(950, clinic.id, 'Clinic - Testowa 2', clinic.revision);
    smartStore.draft(950, policy); const confirmation = smartStore.confirmation(950);
    assert.ok(smartStore.confirm(950, confirmation.token, confirmation.revision));
    db.prepare('UPDATE luxmed_smart_monitors SET desired_autobook=0,confirmed_fingerprint=?,confirmed_provider_fingerprint=? WHERE monitoring_id=?')
        .run(monitorRulesFingerprint(config), digest([6, config.serviceName, 1, 'Warszawa', []]), config.id);
    const terms: LuxmedTerm[] = Array.from({ length: 20 }, (_, i) => {
        const start = DateTime.fromISO(`${day}T09:00:00`, { zone: 'Europe/Warsaw' }).plus({ minutes: i * 30 });
        return { additionalData: { isPreparationRequired: false, preparationItems: [] }, term: { clinicId: 2, clinicGroupId: 2,
            clinic: 'Clinic - Testowa 2', dateTimeFrom: { dateTimeLocal: start.toFormat("yyyy-MM-dd'T'HH:mm:ss") },
            dateTimeTo: { dateTimeLocal: start.plus({ minutes: 30 }).toFormat("yyyy-MM-dd'T'HH:mm:ss") },
            doctor: { id: 3, name: 'Doctor' }, isTelemedicine: false, isAdditional: false, isImpediment: false,
            roomId: 4, scheduleId: 100 + i, serviceId: 6 } };
    });
    const coordinator = new SmartBookingCoordinator(smartStore, { ...smartDependencies,
        capabilities: async () => caps,
        reserved: async () => [], cities: async () => [{ id: 1, name: 'Warszawa' }],
        services: async () => [{ id: 6, name: config.serviceName }], cancellations: async () => [],
        legacyBarrier: async () => ({ state: 'clear' as const }) }, () => null);
    coordinator.readiness = async () => null;
    let routeCalls = 0;
    coordinator.cache = () => ({ warm: () => {}, previous: () => null, prepared: () => null,
        lookup: async (q: any) => { routeCalls++;
            const departure = q.kind === 'arrive' ? q.at - 15 * 60000 : q.at;
            return { query: q, status: 'ok', departure, arrival: departure + 15 * 60000,
                durationSeconds: 900, distanceMeters: 2000, fetchedAt: clock, cached: false }; },
    } as any);
    const previous = { process: smartBooking.process, readiness: smartBooking.readiness, reconcile: smartBooking.reconcile,
        refreshActive: smartBooking.refreshActiveReservations };
    smartBooking.process = coordinator.process.bind(coordinator); smartBooking.readiness = async () => null;
    smartBooking.reconcile = async () => {}; smartBooking.refreshActiveReservations = async () => {};
    const searches: number[] = [];
    globalThis.fetch = async (url) => {
        assert.match(String(url), /\/terms\/search$/); searches.push(clock);
        return new Response(JSON.stringify({ success: true, data: terms }));
    };
    try {
        const started = clock;
        await runLuxmedMonitoringCycle();
        assert.equal(routeCalls, 24, 'two legs for twelve candidates');
        assert.equal(searches.length, 1);
        assert.equal(smartStore.enrollment(config.id)!.next_check, started + 120000);
        assert.deepEqual(luxmedStatus(950).monitors[0].lastResult, { slots: 20, fitting: 12, reasons: { pending_routes: 8 } });
        clock += 119999; await runLuxmedMonitoringCycle();
        assert.equal(routeCalls, 24); assert.equal(searches.length, 1);
        clock++; await runLuxmedMonitoringCycle();
        assert.equal(routeCalls, 40, 'the remaining eight candidates are checked once');
        assert.deepEqual(searches, [started, started + 120000]);
        assert.deepEqual(luxmedStatus(950).monitors[0].lastResult, { slots: 20, fitting: 20, reasons: {} });
        assert.equal(smartStore.enrollment(config.id)!.issue, null);
        assert.ok(smartStore.enrollment(config.id)!.next_check >= clock + 600000);
    } finally {
        smartBooking.process = previous.process; smartBooking.readiness = previous.readiness; smartBooking.reconcile = previous.reconcile;
        smartBooking.refreshActiveReservations = previous.refreshActive; restore();
    }
});

test('auth, hold and sidecar issues stay separate from the last completed search result', async () => {
    reset(); const config = monitor('check-issues', 951, 951);
    const previous = { readiness: smartBooking.readiness, reconcile: smartBooking.reconcile, refresh: smartBooking.refreshActiveReservations,
        legacy: smartBooking.legacyMonitorIssue };
    smartBooking.reconcile = async () => {}; smartBooking.refreshActiveReservations = async () => {};
    smartBooking.readiness = async () => null; smartBooking.legacyMonitorIssue = async () => null;
    const result = { slots: 0, fitting: 0, reasons: {} };
    smartStore.searchResult(config.id, result);
    globalThis.fetch = async () => new Response(JSON.stringify({ success: false, error: { code: 'AUTH_FAILED', message: 'Invalid login' } }), { status: 401 });
    try {
        clock += 120000; const checkedAt = clock;
        await runLuxmedMonitoringCycle();
        const status = luxmedStatus(951).monitors[0];
        assert.equal(status.lastCheckAt, checkedAt);
        assert.deepEqual(status.lastResult, result);
        assert.match(status.issue!, /авторизации/);
        assert.match(luxmedStatusText(951), /LuxMed показал 0 слотов\.[\s\S]*Проблема:.*авторизации/);
        smartStore.portalHealth(951);
        smartStore.hold(951);
        await runLuxmedMonitoringCycle();
        assert.match(luxmedStatus(951).monitors[0].issue!, /Расписание/);
        smartStore.release(951, smartStore.policy(951)!.holdToken!);
        db.prepare('UPDATE luxmed_smart_monitors SET next_check=0 WHERE monitoring_id=?').run(config.id);
        smartBooking.readiness = async () => { throw new LuxmedApiError('Sidecar offline', 'SIDECAR_UNAVAILABLE'); };
        await runLuxmedMonitoringCycle();
        assert.match(luxmedStatus(951).monitors[0].issue!, /Сервис LuxMed недоступен/);
        assert.deepEqual(luxmedStatus(951).monitors[0].lastResult, result);
    } finally {
        smartBooking.readiness = previous.readiness; smartBooking.reconcile = previous.reconcile;
        smartBooking.refreshActiveReservations = previous.refresh; smartBooking.legacyMonitorIssue = previous.legacy; restore();
    }
});

test('monitor preserves decision errors and distinguishes preflight errors from search outages', async t => {
    for (const source of ['decision', 'preflight', 'search-api', 'search-network'] as const) await t.test(source, async () => {
        reset(); const config = monitor(`issue-${source}`, 952, 952);
        const previous = { process: smartBooking.process, readiness: smartBooking.readiness, reconcile: smartBooking.reconcile,
            refresh: smartBooking.refreshActiveReservations, legacy: smartBooking.legacyMonitorIssue };
        const reason = 'Appointment preparation changed before submission.';
        const coordinator = new SmartBookingCoordinator(smartStore, smartDependencies, () => null);
        coordinator.readiness = async () => { throw new Error(reason); };
        smartBooking.process = coordinator.process.bind(coordinator);
        smartBooking.readiness = async () => { if (source === 'preflight') throw new Error(reason); return null; };
        smartBooking.reconcile = async () => {}; smartBooking.refreshActiveReservations = async () => {};
        smartBooking.legacyMonitorIssue = async () => null;
        smartStore.issue(config.id, 'Предыдущая проблема.');
        let searches = 0;
        globalThis.fetch = async url => {
            assert.match(String(url), /\/terms\/search$/); searches++;
            if (source === 'search-network') throw new TypeError('fetch failed');
            return new Response(JSON.stringify(source === 'search-api'
                ? { success: false, error: { code: 'SIDECAR_UNAVAILABLE', message: 'Sidecar offline' } }
                : { success: true, data: [] }));
        };
        try {
            await runLuxmedMonitoringCycle();
            assert.equal(searches, source === 'preflight' ? 0 : 1);
            assert.equal(smartStore.enrollment(config.id)!.issue, source.startsWith('search')
                ? 'Сервис LuxMed недоступен. Повторю проверку позже.' : reason);
            assert.equal(smartStore.enrollment(config.id)!.failures, 1);
            assert.ok(smartStore.enrollment(config.id)!.next_check > clock);
        } finally {
            smartBooking.process = previous.process; smartBooking.readiness = previous.readiness; smartBooking.reconcile = previous.reconcile;
            smartBooking.refreshActiveReservations = previous.refresh; smartBooking.legacyMonitorIssue = previous.legacy; restore();
        }
    });
});

test('24 hours of idle five-second ticks make zero sidecar requests and still deliver the outbox', async () => {
    reset(); const calls = new Map<string, number[]>(); fakeSidecar(calls);
    let deliveries = 0;
    initLuxmedMonitor({ sendMessage: async () => { deliveries++; return { message_id: 1 }; } } as any);
    smartStore.notify('idle', 1, 'Тест');
    try { await ticks(24); assert.equal(calls.size, 0); assert.equal(deliveries, 1); }
    finally { restore(); }
});

test('AI outage queues one hold button after 15 minutes, respects silence, and releases only its token', async () => {
    reset(); monitor('outage-hold', 901, 901);
    const { setBotState, setProactiveSilence } = await import('../userStore.ts');
    const { initSmartBookingTools } = await import('../tools.luxmedSmart.ts');
    const reconcile = smartBooking.reconcile, accounts = smartStore.workAccounts;
    smartBooking.reconcile = async () => {};
    smartStore.workAccounts = () => [];
    globalThis.fetch = async () => { throw new Error('Hold pass must use database only'); };
    const deliveries: { text: string; options: any }[] = [], removed: number[] = [], answers: string[] = [];
    let callback: (query: any) => void = () => {}, finish: () => void = () => {};
    const bot = { on: (_event: string, handler: any) => { callback = handler; },
        sendMessage: async (_id: number, text: string, options: any) => { deliveries.push({ text, options }); return { message_id: deliveries.length }; },
        editMessageReplyMarkup: async (markup: any, options: any) => { assert.deepEqual(markup, { inline_keyboard: [] }); removed.push(options.message_id); },
        answerCallbackQuery: async (_id: string, options: any) => { answers.push(options.text); finish(); } } as any;
    initLuxmedMonitor(bot); initSmartBookingTools(bot);
    const token = smartStore.hold(901)!;
    setBotState('provider_health', JSON.stringify({ since: clock, kind: 'credits' }));
    const query = { id: 'hold-query', from: { id: 901 }, message: { message_id: 1, chat: { id: 901, type: 'private' } }, data: `luxhold:${token}` };
    const click = async (value: any) => { const answered = new Promise<void>(resolve => { finish = resolve; }); callback(value); await answered; };
    try {
        clock += 15 * 60000 - 1;
        await runLuxmedMonitoringCycle(); assert.equal(deliveries.length, 0);
        clock++;
        setProactiveSilence(901, true, 'fixture');
        await runLuxmedMonitoringCycle(); await runLuxmedMonitoringCycle();
        assert.equal(deliveries.length, 0);
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM luxmed_notification_outbox WHERE id LIKE 'hold:%'").get().n, 1);
        setProactiveSilence(901, false, 'fixture');
        await runLuxmedMonitoringCycle(); await runLuxmedMonitoringCycle();
        assert.equal(deliveries.length, 1);
        assert.equal(deliveries[0].text, 'поиск LuxMed на паузе, пока я не разберу твоё последнее сообщение. если расписание не менялось, нажми кнопку.');
        assert.deepEqual(deliveries[0].options.reply_markup.inline_keyboard, [[{ text: 'расписание не менялось', callback_data: `luxhold:${token}` }]]);
        assert.equal(smartStore.policy(901)!.holdToken, token);
        await click({ ...query, from: { id: 902 } }); assert.equal(smartStore.policy(901)!.holdToken, token);
        await click(query); assert.equal(smartStore.policy(901)!.holdToken, null);
        assert.equal(smartStore.policy(901)!.holdAt, null);
        const newer = smartStore.hold(901)!;
        await click(query); assert.equal(smartStore.policy(901)!.holdToken, newer);
        assert.equal(answers.at(-1), 'кнопка устарела');
        assert.deepEqual(removed, [1, 1]);
        db.prepare("UPDATE luxmed_monitorings SET active=0 WHERE id='outage-hold'").run();
        clock += 16 * 60000; await runLuxmedMonitoringCycle();
        assert.equal(deliveries.length, 1);
    } finally {
        setProactiveSilence(901, false, 'fixture'); smartBooking.reconcile = reconcile; smartStore.workAccounts = accounts;
        setBotState('provider_health', 'null'); restore();
    }
});

test('a hold queues one button after 15 minutes while the provider is up', async () => {
    reset(); monitor('healthy-hold', 903, 903);
    const {isProviderDown} = await import('../providerHealth.ts');
    const reconcile = smartBooking.reconcile, accounts = smartStore.workAccounts;
    smartBooking.reconcile = async () => {};
    smartStore.workAccounts = () => [];
    globalThis.fetch = async () => { throw new Error('Hold pass must use database only'); };
    const deliveries: {text: string; options: any}[] = [];
    initLuxmedMonitor({sendMessage: async (_id: number, text: string, options: any) => {
        deliveries.push({text, options}); return {message_id: deliveries.length};
    }} as any);
    const token = smartStore.hold(903)!;
    try {
        assert.equal(isProviderDown(), false);
        clock += 15 * 60000 - 1;
        await runLuxmedMonitoringCycle(); assert.equal(deliveries.length, 0);
        clock++;
        await runLuxmedMonitoringCycle(); await runLuxmedMonitoringCycle();
        assert.equal(deliveries.length, 1);
        assert.deepEqual(deliveries[0].options.reply_markup.inline_keyboard,
            [[{text: 'расписание не менялось', callback_data: `luxhold:${token}`}]]);
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM luxmed_notification_outbox WHERE id LIKE 'hold:%'").get().n, 1);
    } finally { smartBooking.reconcile = reconcile; smartStore.workAccounts = accounts; restore(); }
});

test('a new hold deletes the previous undelivered hold button row', () => {
    reset(); monitor('replaced-hold', 904, 904);
    try {
        const first = smartStore.hold(904)!;
        clock += 15 * 60000;
        smartStore.queueAvailabilityHoldReminders();
        assert.ok(db.prepare('SELECT 1 FROM luxmed_notification_outbox WHERE id=? AND delivered_at IS NULL').get(`hold:${first}`));
        smartStore.notify('unrelated-notice', 904, 'сообщение');
        const second = smartStore.hold(904)!;
        assert.notEqual(first, second);
        assert.equal(smartStore.policy(904)!.holdToken, second);
        assert.equal(db.prepare('SELECT 1 FROM luxmed_notification_outbox WHERE id=?').get(`hold:${first}`), undefined);
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM luxmed_notification_outbox WHERE user_id=904 AND id LIKE 'hold:%' AND delivered_at IS NULL").get().n, 0);
        assert.ok(db.prepare("SELECT 1 FROM luxmed_notification_outbox WHERE id='unrelated-notice'").get());
    } finally { restore(); }
});

for (const staleReason of ['inactive monitor', 'replaced token'] as const) {
    test(`delivery deletes a queued hold with ${staleReason} after silence ends`, async () => {
        reset(); monitor('stale-hold', 905, 905);
        const { setProactiveSilence } = await import('../userStore.ts');
        const { proactiveBlock } = await import('../deliveryPolicy.ts');
        const sent: string[] = [];
        const send = async (_userId: number, message: string) => { sent.push(message); return { message_id: 1 }; };
        const canDeliver = (userId: number) => proactiveBlock(userId) === null;
        try {
            setProactiveSilence(905, true, 'fixture');
            const token = smartStore.hold(905)!;
            clock += 15 * 60000;
            smartStore.queueAvailabilityHoldReminders();
            await smartStore.deliver(send, canDeliver);
            assert.deepEqual(sent, []);
            assert.ok(db.prepare('SELECT 1 FROM luxmed_notification_outbox WHERE id=? AND delivered_at IS NULL').get(`hold:${token}`));

            if (staleReason === 'inactive monitor') {
                db.prepare("UPDATE luxmed_monitorings SET active=0 WHERE id='stale-hold'").run();
            } else {
                // Leave the stale row in place to exercise delivery's own cleanup.
                db.prepare("UPDATE luxmed_availability SET hold_token='replacement' WHERE user_id=905").run();
            }
            setProactiveSilence(905, false, 'fixture');
            await smartStore.deliver(send, canDeliver);
            assert.deepEqual(sent, []);
            assert.equal(db.prepare('SELECT 1 FROM luxmed_notification_outbox WHERE id=?').get(`hold:${token}`), undefined);

            smartStore.notify('ordinary-notice', 905, 'ordinary notification');
            await smartStore.deliver(send, canDeliver);
            assert.deepEqual(sent, ['ordinary notification']);
        } finally { setProactiveSilence(905, false, 'fixture'); restore(); }
    });
}

test('an active monitor stays within search, reservation, receipt, barrier and capability budgets for 24 hours', async () => {
    reset(); monitor();
    const calls = new Map<string, number[]>(); fakeSidecar(calls);
    const ready = smartBooking.readiness, log = console.log, random = Math.random;
    smartBooking.readiness = async () => null; console.log = () => {}; Math.random = () => 0;
    try {
        await ticks(24);
        for (const [endpoint, minGap, maximum] of [
            ['POST /accounts/:id/terms/search', 600000, 144],
            ['GET /accounts/:id/visits/reserved/verified', 600000, 144],
            ['GET /accounts/:id/visits/cancellation-receipts', 900000, 96],
            ['GET /accounts/:id/legacy-booking-barrier', 1800000, 48],
            ['GET /capabilities', 600000, 144],
        ] as const) {
            const times = calls.get(endpoint) || [];
            assert.ok(times.length > 0 && times.length <= maximum, `${endpoint}: ${times.length}`);
            for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= minGap, endpoint);
        }
    } finally { smartBooking.readiness = ready; console.log = log; Math.random = random; restore(); }
});

test('long date ranges and two monitors share at most one HTTP search per account every two minutes', async () => {
    reset(); monitor('long-a', 2, 2, 33); monitor('long-b', 2, 2, 33);
    const calls = new Map<string, number[]>(); fakeSidecar(calls);
    const ready = smartBooking.readiness, log = console.log;
    smartBooking.readiness = async () => null; console.log = () => {};
    try {
        await ticks(1);
        const searches = calls.get('POST /accounts/:id/terms/search')!;
        assert.ok(searches.length >= 6);
        for (let i = 1; i < searches.length; i++) assert.ok(searches[i] - searches[i - 1] >= 120000);
        assert.ok(smartStore.enrollment('long-a')!.failures === 0);
        assert.ok(db.prepare("SELECT last_check FROM luxmed_monitorings WHERE id='long-a'").get().last_check);
    } finally { smartBooking.readiness = ready; console.log = log; restore(); }
});

test('requests count calls, errors and duration per UTC hour and normalized endpoint, then prune after fourteen days', async () => {
    reset(); const usage = new LuxmedUsage(db);
    try {
        let failed = false;
        globalThis.fetch = async () => { clock += 25; if (failed) throw new TypeError('network');
            return new Response(JSON.stringify({ success: true, data: [] })); };
        await luxmedGetReserved(300);
        failed = true;
        await assert.rejects(luxmedGetReserved(300));
        let rows = db.prepare('SELECT * FROM luxmed_api_usage').all() as any[];
        assert.equal(rows.length, 1); assert.equal(rows[0].calls, 2); assert.equal(rows[0].errors, 1); assert.equal(rows[0].total_ms, 50);
        clock += 3600000; failed = false;
        await luxmedCancellationReceipts(300);
        rows = db.prepare('SELECT * FROM luxmed_api_usage ORDER BY hour').all() as any[];
        assert.equal(rows.length, 2); assert.notEqual(rows[0].hour, rows[1].hour);
        assert.equal(rows[1].endpoint, 'GET /accounts/:id/visits/cancellation-receipts');
        usage.prune(clock + 14 * 86400000); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM luxmed_api_usage').get().n, 1);
        usage.prune(clock + 15 * 86400000); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM luxmed_api_usage').get().n, 0);
    } finally { restore(); }
});

test('expiry and abandoned drafts end once, queue one message each and send one owner summary', async () => {
    reset(); monitor('expired'); monitor('draft', 2, 2);
    db.prepare("UPDATE luxmed_monitorings SET date_to=? WHERE id='expired'").run(new Date(clock - 86400000).toISOString().slice(0, 10));
    db.prepare("UPDATE luxmed_monitorings SET created_at=? WHERE id='draft'").run(new Date(clock - 8 * 86400000).toISOString());
    db.prepare("UPDATE luxmed_smart_monitors SET state='draft' WHERE monitoring_id='draft'").run();
    const previousOwner = process.env.OWNER_USER_ID; process.env.OWNER_USER_ID = '999';
    let summaries = 0;
    initOwnerAlerts({ sendMessage: async () => { summaries++; return { message_id: 1 }; } } as any);
    globalThis.fetch = async () => { throw new Error('Idle lifecycle must not call sidecar'); };
    try {
        await runLuxmedMonitoringCycle(); await runLuxmedMonitoringCycle();
        assert.equal(smartStore.enrollment('expired')!.state, 'expired');
        assert.equal(smartStore.enrollment('draft')!.state, 'abandoned');
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM luxmed_monitorings WHERE active=1').get().n, 0);
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM luxmed_notification_outbox WHERE id LIKE 'ended:%'").get().n, 2);
        assert.equal(summaries, 1);
    } finally { if (previousOwner === undefined) delete process.env.OWNER_USER_ID; else process.env.OWNER_USER_ID = previousOwner; restore(); }
});

test('auth failures wait without deactivation, database reads preserve backoff, and a portal success resumes monitors', async () => {
    reset(); monitor('auth', 4, 400);
    let calls = 0;
    globalThis.fetch = async url => { calls++;
        return new Response(JSON.stringify(String(url).includes('cancellation-receipts') ? { success: true, data: [] }
            : { success: false, error: { code: 'AUTH_FAILED', message: 'Invalid login' } }), { status: String(url).includes('cancellation-receipts') ? 200 : 401 }); };
    try {
        await assert.rejects(luxmedGetReserved(400)); await assert.rejects(luxmedGetReserved(400));
        assert.equal(smartStore.enrollment('auth')!.state, 'waiting');
        assert.equal(db.prepare("SELECT active FROM luxmed_monitorings WHERE id='auth'").get().active, 1);
        await luxmedCancellationReceipts(400);
        const before = calls;
        await assert.rejects(luxmedGetReserved(400), /waiting/); assert.equal(calls, before);
        clock += 120000;
        globalThis.fetch = async () => new Response(JSON.stringify({ success: true, data: [] }));
        await luxmedGetReserved(400);
        assert.equal(smartStore.enrollment('auth')!.state, 'active');
        assert.equal(db.prepare('SELECT state,failures FROM luxmed_account_health WHERE account_id=400').get().state, 'ok');
        assert.equal(db.prepare('SELECT failures FROM luxmed_account_health WHERE account_id=400').get().failures, 0);
    } finally { restore(); }
});

test('monitor failures double the interval to one hour and notify once at five until success', async () => {
    reset(); monitor();
    try {
        for (let n = 1; n <= 7; n++) {
            smartStore.monitorFailure('test-monitor', 'Ошибка', 600000);
            assert.equal(smartStore.enrollment('test-monitor')!.next_check - clock, Math.min(3600000, 600000 * 2 ** n));
        }
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM luxmed_notification_outbox WHERE id LIKE 'failures:%'").get().n, 1);
        await smartStore.deliver(async () => ({ message_id: 1 }));
        smartStore.monitorSuccess('test-monitor'); assert.equal(smartStore.enrollment('test-monitor')!.failures, 0);
        for (let n = 0; n < 5; n++) smartStore.monitorFailure('test-monitor', 'Ошибка', 600000);
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM luxmed_notification_outbox WHERE delivered_at IS NULL AND id LIKE 'failures:%'").get().n, 1);
    } finally { restore(); }
});

test('callback returns 200 after queuing; failed Telegram delivery stays queued and is retried', async () => {
    reset(); monitor();
    let status = 200, body: unknown;
    const res = { status(code: number) { status = code; return this; }, json(value: unknown) { body = value; } } as ExpressResponse;
    try {
        queueLuxmedCallback({ body: { chatId: '1', message: 'Слот найден' } } as Request, res);
        assert.equal(status, 200); assert.deepEqual(body, { success: true });
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM luxmed_notification_outbox').get().n, 1);
        await smartStore.deliver(async () => { throw new Error('Telegram offline'); });
        assert.equal(db.prepare('SELECT delivered_at FROM luxmed_notification_outbox').get().delivered_at, null);
        clock += 60000; await smartStore.deliver(async () => ({ message_id: 1 }));
        assert.equal(db.prepare('SELECT delivered_at FROM luxmed_notification_outbox').get().delivered_at, clock);
    } finally { restore(); }
});

test('unknown attempts follow durable 5s, 30s, 2m, 10m, 30m, then hourly reconciliation retries', async () => {
    reset(); monitor();
    const attempt = smartStore.begin(1, 1, null, 1, 'retry', { slot: { start: clock + 86400000, end: clock + 86500000 }, baseline: [] });
    smartStore.outcome(attempt.id, 'unknown');
    let lookups = 0;
    const api = { ...smartDependencies, capabilities: async () => [], attempt: async () => { lookups++; return { state: 'unknown' as const }; }, reserved: async () => [] };
    let coordinator = new SmartBookingCoordinator(smartStore, api, () => null);
    try {
        for (const delay of [5000,30000,120000,600000,1800000,3600000,3600000]) {
            clock += delay - 1; await coordinator.reconcile(); const before = lookups;
            clock++; await coordinator.reconcile(); assert.equal(lookups, before + 1);
            coordinator = new SmartBookingCoordinator(smartStore, api, () => null);
        }
        assert.equal(lookups, 7);
    } finally { restore(); }
});

test('/luxmed scopes monitors, accounts, API usage and last booking attempt to the sender', () => {
    reset(); monitor('mine', 10, 10); monitor('private-other', 20, 20);
    new LuxmedUsage(db).record('GET', '/api/v1/accounts/20/visits/reserved', false, 1, clock);
    smartStore.begin(20, 20, null, 1, 'private', {});
    try {
        const status = luxmedStatus(10), text = luxmedStatusText(10);
        assert.deepEqual(status.monitors.map(m => m.id), ['mine']); assert.deepEqual(status.accounts.map(a => a.id), [10]);
        assert.equal(status.usage.length, 0); assert.equal(status.lastAttempt, null);
        assert.match(text, /mine/); assert.doesNotMatch(text, /private-other|Приём 20|Аккаунт 20/);
        assert.equal(slashMessageNeedsIngressHold('/luxmed'), false);
        assert.equal(slashMessageNeedsIngressHold('/luxmed@fixture'), false);
    } finally { restore(); }
});

test('a cancellation with an unknown result leaves a durable review so idle polling can resolve it', async () => {
    reset(); const start = clock + 86400000;
    globalThis.fetch = async () => { throw new TypeError('lost cancellation response'); };
    try {
        await assert.rejects(luxmedCancelVisit(700, 77, start)); assert.deepEqual(smartStore.workAccounts(), [700]);
        let receipts: LuxmedCancellationReceipt[] = [];
        const api = { ...smartDependencies, capabilities: async () => ['cancellation-receipts-v3'], cancellations: async () => receipts };
        await new SmartBookingCoordinator(smartStore, api, () => null).reconcile();
        assert.deepEqual(smartStore.workAccounts(), [700]);
        clock += 15 * 60000;
        receipts = [{ accountId: 700, reservationId: 77, startAt: start, state: 'confirmed', confirmedAt: clock,
            reviewedAt: clock, reviewedBy: 'fixture', reviewReason: 'Checked visit', reviewAction: 'confirmed_cancelled' }];
        await new SmartBookingCoordinator(smartStore, api, () => null).reconcile();
        assert.deepEqual(smartStore.workAccounts(), []);
    }
    finally { restore(); }
});

test('cancellation reviews close on pre-dispatch and 4xx failures but keep uncertain outcomes', async t => {
    for (const [name, status, code, staysOpen] of [
        ['pre-dispatch', 0, 'ECONNREFUSED', false],
        ['rejected', 400, '', false],
        ['unauthorized', 401, '', false],
        ['not found', 404, '', false],
        ['rate limited', 429, '', false],
        ['non-JSON rejection', 403, '', false],
        ['server failure', 500, '', true],
        ['timeout', 0, 'TimeoutError', true],
    ] as const) await t.test(name, async () => {
        reset(); const start = clock + 86400000;
        const accountId = 710 + status;
        let dispatched = false;
        smartStore.cancellationReview(accountId, 88, start, true);
        globalThis.fetch = async (_url, init) => {
            dispatched = true;
            assert.equal(init?.method, 'DELETE');
            assert.ok(db.prepare('SELECT 1 FROM luxmed_cancellation_reviews WHERE account_id=? AND reservation_id=77 AND start_at=?')
                .get(accountId, start));
            if (code === 'ECONNREFUSED') throw new TypeError('fetch failed', { cause: { code } });
            if (code === 'TimeoutError') throw Object.assign(new Error('timeout'), { name: code });
            return new Response(status === 403 ? 'Forbidden' : JSON.stringify({ success: false, error: 'Rejected' }), { status });
        };
        try {
            await assert.rejects(luxmedCancelVisit(accountId, 77, start));
            assert.equal(dispatched, true);
            assert.equal(!!db.prepare('SELECT 1 FROM luxmed_cancellation_reviews WHERE account_id=? AND reservation_id=77 AND start_at=?')
                .get(accountId, start), staysOpen);
            assert.ok(db.prepare('SELECT 1 FROM luxmed_cancellation_reviews WHERE account_id=? AND reservation_id=88').get(accountId));
        } finally { restore(); }
    });
});

test('cancellation receipts resolve only the same account, reservation and start, and pending receipts keep the hold', async () => {
    reset(); const start = clock + 2 * 86400000;
    smartStore.cancellationReview(720, 77, start, true);
    smartStore.cancellationReview(720, 77, start + 3600000, true);
    smartStore.cancellationReview(720, 88, start, true);
    smartStore.cancellationReview(721, 77, start, true);
    const confirmed = (reservationId: number, startAt: number): LuxmedCancellationReceipt => ({
        accountId: 720, reservationId, startAt, state: 'confirmed', confirmedAt: clock,
        reviewedAt: clock, reviewedBy: 'fixture', reviewReason: 'Checked visit', reviewAction: 'confirmed_cancelled',
    });
    let receipts: LuxmedCancellationReceipt[] = [confirmed(99, start), { ...confirmed(77, start - 3600000),
        state: 'verified_still_reserved', reviewAction: 'verified_still_reserved' }];
    const api = { ...smartDependencies, cancellations: async () => receipts, reserved: async () => [], reviewCancellation: async () => {} };
    const coordinator = new SmartBookingCoordinator(smartStore, api, () => null);
    const hold = 'An earlier LuxMed cancellation outcome needs verification. Smart booking is on hold.';
    try {
        assert.equal(await coordinator['syncCancellationReceipts'](720), hold);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM luxmed_cancellation_reviews').get().n, 4);
        receipts = [confirmed(77, start), { accountId: 720, reservationId: 77, startAt: start + 3600000, state: 'pending' }];
        assert.equal(await coordinator['syncCancellationReceipts'](720), hold);
        assert.deepEqual(db.prepare('SELECT account_id,reservation_id,start_at FROM luxmed_cancellation_reviews ORDER BY account_id,reservation_id').all(), [
            { account_id: 720, reservation_id: 77, start_at: start + 3600000 },
            { account_id: 720, reservation_id: 88, start_at: start },
            { account_id: 721, reservation_id: 77, start_at: start },
        ]);
        smartStore.cancellationReview(720, 88, start, false);
        clock += 86400000;
        assert.equal(await coordinator['syncCancellationReceipts'](720), hold);
        assert.ok(db.prepare('SELECT 1 FROM luxmed_cancellation_reviews WHERE account_id=720').get());
        assert.deepEqual(smartStore.workAccounts(), [720, 721]);
    } finally { restore(); }
});

test('a cancellation without a matching receipt expires after 24 hours and alerts the owner once', async () => {
    reset(); const opened = clock, start = clock + 2 * 86400000;
    smartStore.cancellationReview(730, 77, start, true);
    const api = { ...smartDependencies, cancellations: async () => [] };
    const coordinator = new SmartBookingCoordinator(smartStore, api, () => null);
    const previousOwner = process.env.OWNER_USER_ID; process.env.OWNER_USER_ID = '999';
    const alerts: string[] = [];
    initOwnerAlerts({ sendMessage: async (_id: number, message: string) => { alerts.push(message); return { message_id: 1 }; } } as any);
    try {
        clock = opened + 86400000 - 1;
        smartStore.cancellationReview(730, 77, start, true);
        assert.equal(db.prepare('SELECT opened_at FROM luxmed_cancellation_reviews').get().opened_at, opened);
        assert.ok(await coordinator['syncCancellationReceipts'](730));
        assert.deepEqual(smartStore.workAccounts(), [730]); assert.equal(alerts.length, 0);
        clock++;
        assert.equal(await coordinator['syncCancellationReceipts'](730), null);
        assert.deepEqual(smartStore.workAccounts(), []);
        await coordinator['syncCancellationReceipts'](730);
        assert.equal(alerts.length, 1);
        assert.match(alerts[0], /730/); assert.match(alerts[0], /77/);
        assert.ok(alerts[0].includes(new Date(start).toISOString()));
    } finally { if (previousOwner === undefined) delete process.env.OWNER_USER_ID; else process.env.OWNER_USER_ID = previousOwner; restore(); }
});

test('an acknowledged booking still gets schedule conflict warnings when no account has work, at most every five minutes', async () => {
    reset(); monitor('finished', 74, 740);
    const day = new Date(clock + 2 * 86400000).toISOString().slice(0, 10);
    const policy: AvailabilityPolicy = { version: 1, timezone: 'Europe/Warsaw', originLocationId: 'home',
        windows: [{ date: day, from: '08:00', to: '20:00' }], commitments: [], unresolved: [], softPreferences: [],
        maxTransitMinutes: 45, maxTaxiMinutes: 30, preparationConfirmed: false };
    smartStore.draft(74, policy);
    const home = smartStore.place(74, 'home', 'Home', 52, 21);
    smartStore.verifyLocation(74, home.id, home.revision);
    const slot: Slot = { id: 'booked', start: zonedTime(`${day}T12:00:00`), end: zonedTime(`${day}T12:30:00`),
        telemedicine: true, preparationRequired: false };
    const journey = await evaluateSlot(slot, policy, smartStore.places(74), [], async () => null);
    assert.ok(journey);
    smartStore.saveSnapshot(740, [], { from: slot.start - 86400000, to: slot.end + 86400000 });
    const attempt = smartStore.begin(74, 740, 'finished', smartStore.policy(74)!.revision, 'booked',
        { slot, journey, cityId: 1, reservationRevision: smartStore.snapshot(740)!.revision });
    smartStore.succeed(attempt.id, 77, { id: 'reservation:77', start: slot.start, end: slot.end, locationId: 'home' }, 'Booked');
    smartStore.acknowledge(attempt.id, 77);
    assert.deepEqual(smartStore.workAccounts(), []);
    let calls = 0;
    globalThis.fetch = async () => { calls++; throw new Error('Journey review must use saved facts'); };
    const warnings = () => db.prepare("SELECT COUNT(*) AS n FROM luxmed_notification_outbox WHERE id LIKE 'travel-conflict:%'").get().n;
    try {
        await runLuxmedMonitoringCycle(); assert.equal(warnings(), 0);
        smartStore.setScheduleAppointment(74, { id: 'conflict', name: 'Call', date: day, from: '12:00', to: '12:30', locationId: 'home' });
        clock += 5 * 60000 - 1; await runLuxmedMonitoringCycle(); assert.equal(warnings(), 0);
        clock++; await runLuxmedMonitoringCycle(); assert.equal(warnings(), 1);
        smartStore.setScheduleAppointment(74, { id: 'conflict', name: 'Updated call', date: day, from: '12:00', to: '12:30', locationId: 'home' });
        await runLuxmedMonitoringCycle(); assert.equal(warnings(), 1);
        clock += 5 * 60000; await runLuxmedMonitoringCycle(); assert.equal(warnings(), 2);
        assert.equal(calls, 0);
    } finally { restore(); }
});

test('auth failures never enroll legacy monitors, including after the startup migration', async () => {
    reset(); monitor('legacy-auth', 75, 750); monitor('smart-auth', 75, 750);
    db.prepare("DELETE FROM luxmed_smart_monitors WHERE monitoring_id='legacy-auth'").run();
    db.prepare("UPDATE luxmed_monitorings SET autobook=1 WHERE id='legacy-auth'").run();
    globalThis.fetch = async () => new Response(JSON.stringify({ success: false, error: { code: 'AUTH_FAILED', message: 'Invalid login' } }), { status: 401 });
    try {
        await assert.rejects(luxmedGetReserved(750));
        assert.equal(smartStore.authError(750), true);
        assert.equal(smartStore.enrollment('legacy-auth'), null);
        assert.equal(smartStore.enrollment('smart-auth')!.state, 'waiting');
        applyColumnMigrations(db);
        assert.equal(smartStore.enrollment('legacy-auth'), null);
        assert.deepEqual(db.prepare("SELECT active,autobook FROM luxmed_monitorings WHERE id='legacy-auth'").get(), { active: 1, autobook: 1 });
        smartStore.portalHealth(750, 'SIDECAR_UNAVAILABLE');
        assert.equal(smartStore.authError(750), true);
        clock += 3600000;
        globalThis.fetch = async () => new Response(JSON.stringify({ success: true, data: [] }));
        await luxmedGetReserved(750);
        assert.equal(smartStore.authError(750), false);
        assert.equal(smartStore.enrollment('smart-auth')!.state, 'active');
        assert.equal(smartStore.enrollment('legacy-auth'), null);
    } finally { restore(); }
});

test('failed login searches are limited to one hourly probe per account for both legacy and smart monitors, then resume', async t => {
    for (const kind of ['legacy', 'smart'] as const) await t.test(kind, async () => {
        reset(); const userId = kind === 'legacy' ? 76 : 77, accountId = userId * 10;
        for (const id of [`${kind}-auth-a`, `${kind}-auth-b`]) {
            monitor(id, userId, accountId);
            if (kind === 'legacy') {
                db.prepare('DELETE FROM luxmed_smart_monitors WHERE monitoring_id=?').run(id);
                db.prepare('UPDATE luxmed_monitorings SET autobook=1 WHERE id=?').run(id);
            }
        }
        const calls = new Map<string, number[]>(), searches: number[] = [];
        let reject = true;
        fakeSidecar(calls); const success = globalThis.fetch;
        globalThis.fetch = async (url, init) => {
            const path = new URL(String(url)).pathname;
            if (path.endsWith('/terms/search') || path.endsWith('/reserved/verified')) {
                if (path.endsWith('/terms/search')) searches.push(clock);
                if (reject) return new Response(JSON.stringify({ success: false, error: { code: 'AUTH_FAILED', message: 'Invalid login' } }), { status: 401 });
            }
            return success(url, init);
        };
        const ready = smartBooking.readiness, log = console.log, warn = console.warn, error = console.error, random = Math.random;
        smartBooking.readiness = async () => null; console.log = () => {}; console.warn = () => {}; console.error = () => {}; Math.random = () => 0;
        try {
            await ticks(24);
            assert.ok(searches.length > 0 && searches.length <= 24, `${kind}: ${searches.length} failed searches`);
            for (let i = 1; i < searches.length; i++) assert.ok(searches[i] - searches[i - 1] >= 3600000);
            assert.equal(smartStore.authError(accountId), true);
            assert.equal(db.prepare('SELECT COUNT(*) AS n FROM luxmed_monitorings WHERE account_id=? AND active=1').get(accountId).n, 2);
            if (kind === 'legacy') assert.equal(db.prepare('SELECT COUNT(*) AS n FROM luxmed_smart_monitors').get().n, 0);
            const before = searches.length;
            reject = false; await ticks(2);
            assert.equal(smartStore.authError(accountId), false);
            assert.ok(searches.length > before + 2, 'successful probe restores normal search intervals');
            assert.ok(searches.some((at, i) => i > before && at - searches[i - 1] < 3600000));
        } finally { smartBooking.readiness = ready; console.log = log; console.warn = warn; console.error = error; Math.random = random; restore(); }
    });
});

test('a rejected login waits and a successful login resumes the linked account', async () => {
    reset(); monitor('login', 9, 900);
    let reject = true;
    globalThis.fetch = async () => new Response(JSON.stringify(reject
        ? { success: false, error: { code: 'AUTH_FAILED', message: 'Invalid login' } }
        : { success: true, data: { userId: 9, accountId: 900, username: 'fixture' } }), { status: reject ? 401 : 200 });
    try {
        await assert.rejects(luxmedLogin('fixture', 'never-log-this-password', '9'));
        assert.equal(smartStore.enrollment('login')!.state, 'waiting');
        db.prepare("UPDATE luxmed_smart_monitors SET next_check=? WHERE monitoring_id='login'").run(clock + 3600000);
        reject = false; await luxmedLogin('fixture', 'never-log-this-password', '9');
        assert.equal(smartStore.enrollment('login')!.state, 'active');
        assert.equal(smartStore.enrollment('login')!.next_check, 0);
    } finally { restore(); }
});

test('hourly summaries log once per endpoint and failures never log response bodies or tokens', async () => {
    reset(); const usage = new LuxmedUsage(db);
    const log = console.log, error = console.error, messages: unknown[][] = [];
    console.log = (...args) => { messages.push(args); }; console.error = (...args) => { messages.push(args); };
    try {
        usage.record('GET', '/api/v1/accounts/901/visits/cancellation-receipts', false, 10, clock);
        usage.record('GET', '/api/v1/accounts/902/visits/cancellation-receipts', true, 30, clock);
        assert.equal(messages.length, 0);
        clock += 3600000; usage.flush(clock); usage.flush(clock);
        assert.equal(messages.length, 1);
        assert.deepEqual(messages[0][1], { hour: new Date(clock - 3600000).toISOString().slice(0, 13),
            endpoint: 'GET /accounts/:id/visits/cancellation-receipts', calls: 2, errors: 1, total_ms: 40 });
        globalThis.fetch = async () => new Response(JSON.stringify({ success: false, error: 'private-response-token' }), { status: 500 });
        await assert.rejects(luxmedGetReserved(903));
        assert.doesNotMatch(JSON.stringify(messages), /private-response-token/);
        assert.equal(db.prepare('SELECT errors FROM luxmed_api_usage WHERE account_id=903').get().errors, 1);
        assert.equal(usageEndpoint('POST', '/api/v1/accounts/901/visits/cancellation-receipts/77/acknowledge-move'),
            'POST /accounts/:id/visits/cancellation-receipts/:id/acknowledge-move');
    } finally { console.log = log; console.error = error; restore(); }
});

test('ending a monitor is atomic and idempotent for stop, account change and successful booking', async () => {
    reset(); monitor('stop', 51, 51); monitor('switch', 52, 52); monitor('book', 53, 53);
    const { LuxmedStopMonitoring } = await import('../tools.luxmed.ts');
    try {
        assert.equal((await LuxmedStopMonitoring.execute({ userId: 52, monitoring_id: 'stop' })).success, false);
        assert.equal((await LuxmedStopMonitoring.execute({ userId: 51, monitoring_id: 'stop' })).success, true);
        assert.equal((await LuxmedStopMonitoring.execute({ userId: 51, monitoring_id: 'stop' })).success, false);
        saveLuxmedAccount(52, 520, 'new-account'); saveLuxmedAccount(52, 520, 'new-account');
        const attempt = smartStore.begin(53, 53, 'book', 1, 'slot', { slot: { start: clock + 86400000 } });
        smartStore.succeed(attempt.id, 77, { id: 'reservation:77', start: clock, end: clock + 10000 }, 'Записал тебя.');
        smartStore.succeed(attempt.id, 77, { id: 'reservation:77', start: clock, end: clock + 10000 }, 'Записал тебя.');
        assert.deepEqual(['stop','switch','book'].map(id => smartStore.enrollment(id)!.state), ['stopped','stopped','booked']);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM luxmed_monitorings WHERE active=1').get().n, 0);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM luxmed_notification_outbox').get().n, 3);
    } finally { restore(); }
});

function cancellationFixture() {
    reset();
    const accountId = 950, reservationId = 77, startAt = clock + 2 * 86400000;
    const fixture = {
        accountId, reservationId, startAt, openedAt: clock, fetches: [] as number[], posts: [] as CancellationReviewBody[],
        visits: [] as LuxmedEvent[], receipts: [{ accountId, reservationId, startAt, state: 'pending' }] as LuxmedCancellationReceipt[],
        incomplete: false, reject: false,
        visit: (start = startAt): LuxmedEvent => ({ eventId: reservationId, date: new Date(start).toISOString(),
            dateTo: new Date(start + 1800000).toISOString(), eventType: 'Telemedicine', status: 'reserved', title: 'Приём' }),
        row: () => db.prepare('SELECT * FROM luxmed_cancellation_reviews WHERE account_id=? AND reservation_id=? AND start_at=?')
            .get(accountId, reservationId, startAt),
    };
    smartStore.cancellationReview(accountId, reservationId, startAt, true);
    globalThis.fetch = async (url, init) => {
        const parsed = new URL(String(url));
        let data: unknown;
        if (parsed.pathname.endsWith('/cancellation-receipts')) data = fixture.receipts;
        else if (parsed.pathname.endsWith('/reserved/verified')) {
            assert.ok(Date.parse(parsed.searchParams.get('from')!) <= startAt);
            assert.ok(Date.parse(parsed.searchParams.get('to')!) > startAt);
            fixture.fetches.push(clock);
            data = fixture.incomplete ? { complete: false } : fixture.visits;
        } else if (parsed.pathname.endsWith(`/cancellation-receipts/${reservationId}/review`)) {
            assert.equal(init?.method, 'POST');
            fixture.posts.push(JSON.parse(init!.body as string));
            if (fixture.reject) return new Response(JSON.stringify({ success: false,
                error: { code: 'RESERVATION_STILL_PRESENT', message: 'Reservation is still present' } }), { status: 409 });
        } else throw new Error(`Unexpected fixture request: ${parsed.pathname}`);
        return new Response(JSON.stringify({ success: true, data }));
    };
    const coordinator = new SmartBookingCoordinator(smartStore,
        { ...smartDependencies, capabilities: async () => ['cancellation-receipts-v3'] }, () => null);
    return { ...fixture, coordinator, state: fixture, sync: () => coordinator['syncCancellationReceipts'](accountId) };
}

test('cancellation review migration preserves L1 rows and is idempotent', () => {
    const legacy = new Database(':memory:');
    try {
        legacy.exec(SMART_SCHEMA_SQL);
        legacy.exec(`DROP TABLE luxmed_cancellation_reviews;
            CREATE TABLE luxmed_cancellation_reviews(account_id INTEGER NOT NULL,reservation_id INTEGER NOT NULL,
                start_at INTEGER NOT NULL,opened_at INTEGER NOT NULL,PRIMARY KEY(account_id,reservation_id,start_at));
            INSERT INTO luxmed_cancellation_reviews VALUES (1,77,123,456)`);
        applySmartHoldMigrations(legacy); applySmartHoldMigrations(legacy);
        assert.deepEqual(legacy.prepare('SELECT * FROM luxmed_cancellation_reviews').get(), {
            account_id: 1, reservation_id: 77, start_at: 123, opened_at: 456, first_missing_at: null,
            last_present_at: null, checks: 0, outcome: null, outcome_at: null, last_error: null,
            error_count: 0, first_error_at: null,
        });
    } finally { legacy.close(); }
});

test('two complete missing fetches ten minutes apart confirm once with audit details and usage', async () => {
    const f = cancellationFixture();
    try {
        // A retained booking must not turn a missing raw reservation into a present observation.
        smartStore.saveSnapshot(f.accountId, [f.visit()], { from: clock, to: f.startAt + 86400000 }, clock - 60001);
        await f.coordinator.reconcile();
        assert.equal(f.posts.length, 0); assert.equal(f.row().checks, 1);
        assert.equal(f.row().first_missing_at, f.openedAt);
        clock += 10 * 60000 - 1;
        await f.sync(); assert.equal(f.posts.length, 0); assert.equal(f.fetches.length, 1);
        clock++;
        await f.sync();
        assert.deepEqual(f.posts, [{ expectedStartAt: f.startAt, action: 'confirmed_cancelled', operator: 'bot:auto',
            providerRequestSettled: true, cancellationStatusVerified: true,
            reason: `Reservation absent in verified fetches at ${new Date(f.openedAt).toISOString()} and ${new Date(clock).toISOString()}.` }]);
        assert.equal(f.row().checks, 2); assert.equal(f.row().outcome, 'confirmed_cancelled');
        assert.equal(f.row().outcome_at, clock);
        clock += 10 * 60000;
        await new SmartBookingCoordinator(smartStore, { ...smartDependencies,
            capabilities: async () => ['cancellation-receipts-v3'] }, () => null).reconcile();
        assert.equal(f.posts.length, 1);
        assert.equal(db.prepare(`SELECT calls,errors FROM luxmed_api_usage WHERE account_id=?
            AND endpoint='POST /accounts/:id/visits/cancellation-receipts/:id/review'`).get(f.accountId).calls, 1);
        f.state.receipts = [{ ...f.state.receipts[0], state: 'confirmed', reviewAction: 'confirmed_cancelled',
            confirmedAt: clock, reviewedAt: clock, reviewedBy: 'bot:auto', reviewReason: f.posts[0].reason }];
        assert.equal(await f.sync(), null);
        assert.equal(f.row(), undefined); assert.equal(smartStore.wasCancelled(f.accountId, f.reservationId, f.startAt), true);
    } finally { restore(); }
});

test('incomplete reservation fetches do not count as cancellation evidence', async () => {
    const f = cancellationFixture();
    try {
        f.state.incomplete = true;
        await f.sync(); assert.equal(f.row().checks, 0); assert.equal(f.row().first_missing_at, null);
        assert.equal(f.row().outcome, 'error'); assert.match(f.row().last_error, /snapshot requires/);
        clock += 10 * 60000; f.state.incomplete = false;
        await f.sync(); assert.equal(f.posts.length, 0); assert.equal(f.row().checks, 1);
        assert.equal(f.row().first_missing_at, clock);
        clock += 10 * 60000; await f.sync(); assert.equal(f.posts.length, 1);
    } finally { restore(); }
});

test('fetch completion times less than ten minutes apart cannot confirm cancellation', async () => {
    const f = cancellationFixture(), fetch = globalThis.fetch;
    let first = true;
    globalThis.fetch = async (url, init) => {
        if (String(url).includes('/reserved/verified') && first) { first = false; clock += 30000; }
        return fetch(url, init);
    };
    try {
        await f.sync(); assert.equal(f.row().first_missing_at, f.openedAt + 30000);
        clock = f.openedAt + 10 * 60000;
        await f.sync(); assert.equal(f.fetches.length, 2); assert.equal(f.posts.length, 0);
        assert.equal(f.row().checks, 2);
        clock += 10 * 60000; await f.sync(); assert.equal(f.posts.length, 1);
    } finally { restore(); }
});

test('a present reservation resets missing evidence before another pair can confirm cancellation', async () => {
    const f = cancellationFixture();
    try {
        await f.sync(); clock += 10 * 60000;
        f.state.visits = [f.visit()]; await f.sync();
        assert.equal(f.row().first_missing_at, null); assert.equal(f.row().last_present_at, clock);
        clock += 10 * 60000; f.state.visits = []; await f.sync(); assert.equal(f.posts.length, 0);
        clock += 10 * 60000; await f.sync(); assert.equal(f.posts.length, 1);
    } finally { restore(); }
});

test('a still-reserved visit is reviewed after six hours and alerts the owner once', async () => {
    const f = cancellationFixture(), previousOwner = process.env.OWNER_USER_ID;
    process.env.OWNER_USER_ID = '999'; const alerts: string[] = [];
    initOwnerAlerts({ sendMessage: async (_id: number, message: string) => { alerts.push(message); return { message_id: 1 }; } } as any);
    try {
        f.state.visits = [f.visit()];
        clock += 6 * 3600000 - 10 * 60000;
        await f.sync(); assert.equal(f.posts.length, 0); assert.equal(alerts.length, 0);
        clock += 10 * 60000; await f.sync();
        assert.equal(f.posts.length, 1); assert.equal(f.posts[0].action, 'verified_still_reserved');
        assert.equal(f.posts[0].operator, 'bot:auto'); assert.equal(f.posts[0].expectedStartAt, f.startAt);
        assert.equal(f.posts[0].providerRequestSettled, true); assert.equal(f.posts[0].cancellationStatusVerified, true);
        assert.equal(f.row().first_missing_at, null); assert.equal(f.row().last_present_at, clock);
        clock += 10 * 60000; await f.sync();
        assert.equal(f.posts.length, 1); assert.equal(alerts.length, 1);
        assert.ok(alerts[0].includes(DateTime.fromMillis(f.startAt, { zone: BOOKING_ZONE }).toFormat('dd.MM.yyyy HH:mm')));
        f.state.receipts = [{ ...f.state.receipts[0], state: 'verified_still_reserved', reviewedAt: clock,
            reviewedBy: 'bot:auto', reviewReason: f.posts[0].reason, reviewAction: 'verified_still_reserved' }];
        assert.equal(await f.sync(), null); assert.equal(f.row(), undefined);
    } finally { if (previousOwner === undefined) delete process.env.OWNER_USER_ID; else process.env.OWNER_USER_ID = previousOwner; restore(); }
});

test('a moved reservation is never auto-reviewed and alerts the owner once with both times', async () => {
    const f = cancellationFixture(), previousOwner = process.env.OWNER_USER_ID;
    process.env.OWNER_USER_ID = '999'; const alerts: string[] = [];
    initOwnerAlerts({ sendMessage: async (_id: number, message: string) => { alerts.push(message); return { message_id: 1 }; } } as any);
    try {
        const movedStart = f.startAt + 3600000;
        f.state.visits = [f.visit(movedStart)];
        await f.sync(); clock += 10 * 60000; await f.sync();
        assert.equal(f.posts.length, 0); assert.equal(alerts.length, 1);
        assert.equal(f.row().outcome, 'moved'); assert.equal(f.row().first_missing_at, null);
        assert.ok(alerts[0].includes(DateTime.fromMillis(f.startAt, { zone: BOOKING_ZONE }).toFormat('dd.MM.yyyy HH:mm')));
        assert.ok(alerts[0].includes(DateTime.fromMillis(movedStart, { zone: BOOKING_ZONE }).toFormat('dd.MM.yyyy HH:mm')));
    } finally { if (previousOwner === undefined) delete process.env.OWNER_USER_ID; else process.env.OWNER_USER_ID = previousOwner; restore(); }
});

test('a 409 review conflict is saved as an event and does not stop receipt reconciliation', async () => {
    const f = cancellationFixture();
    try {
        await f.sync(); clock += 15 * 60000; f.state.reject = true;
        const otherStart = f.startAt + 86400000;
        smartStore.cancellationReview(f.accountId, 88, otherStart, true);
        f.state.receipts.push({ accountId: f.accountId, reservationId: 88, startAt: otherStart, state: 'confirmed',
            confirmedAt: clock, reviewedAt: clock, reviewedBy: 'operator', reviewReason: 'Checked visit', reviewAction: 'confirmed_cancelled' });
        await assert.doesNotReject(f.coordinator.reconcile());
        assert.match(f.row().last_error, /409 RESERVATION_STILL_PRESENT/); assert.equal(f.row().outcome, 'error');
        assert.equal(smartStore.wasCancelled(f.accountId, 88, otherStart), true);
        const event = db.prepare(`SELECT data FROM bot_events WHERE type='luxmed_cancellation_review' AND ref=?
            ORDER BY rowid DESC LIMIT 1`).get(`${f.accountId}:${f.reservationId}:${f.startAt}`);
        assert.equal(JSON.parse(event.data).outcome, 'error'); assert.match(JSON.parse(event.data).error, /RESERVATION_STILL_PRESENT/);
        assert.equal(db.prepare(`SELECT errors FROM luxmed_api_usage WHERE account_id=?
            AND endpoint='POST /accounts/:id/visits/cancellation-receipts/:id/review'`).get(f.accountId).errors, 1);
    } finally { restore(); }
});

test('three failed cancellation POSTs alert once per receipt and keep retrying across coordinators', async () => {
    clock = Date.UTC(2027, 5, 1, 7, 30);
    const f = cancellationFixture(), previousOwner = process.env.OWNER_USER_ID;
    process.env.OWNER_USER_ID = '999'; const alerts: string[] = [];
    initOwnerAlerts({ sendMessage: async (_id: number, message: string) => { alerts.push(message); return { message_id: 1 }; } } as any);
    try {
        await f.sync(); f.state.reject = true;
        for (let attempt = 1; attempt <= 5; attempt++) {
            clock += 10 * 60000;
            const coordinator = new SmartBookingCoordinator(smartStore, smartDependencies, () => null);
            assert.ok(await coordinator['syncCancellationReceipts'](f.accountId));
            assert.equal(f.posts.length, attempt); assert.equal(f.row().error_count, attempt);
            assert.equal(alerts.length, attempt < 3 ? 0 : 1);
        }
        for (const value of [`аккаунт ${f.accountId}`, `бронь ${f.reservationId}`, '05.06.2027 09:30', '409 RESERVATION_STILL_PRESENT'])
            assert.ok(alerts[0].includes(value), alerts[0]);
        assert.equal(f.row().first_error_at, f.openedAt + 10 * 60000);
        f.state.visits = [f.visit()]; clock += 10 * 60000; await f.sync();
        f.state.visits = []; clock += 10 * 60000; await f.sync();
        for (let attempt = 1; attempt <= 3; attempt++) { clock += 10 * 60000; await f.sync(); }
        assert.equal(f.posts.length, 8); assert.equal(alerts.length, 1);
        assert.equal(f.state.receipts[0].state, 'pending');
    } finally { if (previousOwner === undefined) delete process.env.OWNER_USER_ID; else process.env.OWNER_USER_ID = previousOwner; restore(); }
});

test('a successful cancellation review step resets both error streak thresholds', async () => {
    const f = cancellationFixture(), previousOwner = process.env.OWNER_USER_ID;
    process.env.OWNER_USER_ID = '999'; const alerts: string[] = [];
    initOwnerAlerts({ sendMessage: async (_id: number, message: string) => { alerts.push(message); return { message_id: 1 }; } } as any);
    try {
        await f.sync(); f.state.reject = true;
        for (let attempt = 1; attempt <= 2; attempt++) { clock += 10 * 60000; await f.sync(); }
        assert.equal(f.posts.length, 2); assert.equal(f.row().error_count, 2); assert.equal(alerts.length, 0);
        f.state.visits = [f.visit()]; clock += 10 * 60000; await f.sync();
        assert.equal(f.row().outcome, 'present'); assert.equal(f.row().last_error, null);
        assert.equal(f.row().error_count, 0); assert.equal(f.row().first_error_at, null);
        clock += 86400000; f.state.visits = []; await f.sync();
        for (let attempt = 1; attempt <= 3; attempt++) {
            clock += 10 * 60000; await f.sync();
            assert.equal(f.row().error_count, attempt); assert.equal(alerts.length, attempt < 3 ? 0 : 1);
        }
        assert.equal(f.posts.length, 5); assert.equal(f.row().first_error_at, clock - 20 * 60000);
    } finally { if (previousOwner === undefined) delete process.env.OWNER_USER_ID; else process.env.OWNER_USER_ID = previousOwner; restore(); }
});

test('cancellation errors alert after 24 hours from the first error rather than receipt opening', async () => {
    const f = cancellationFixture(), previousOwner = process.env.OWNER_USER_ID;
    process.env.OWNER_USER_ID = '999'; const alerts: string[] = [];
    initOwnerAlerts({ sendMessage: async (_id: number, message: string) => { alerts.push(message); return { message_id: 1 }; } } as any);
    try {
        f.state.visits = [f.visit()]; f.state.reject = true;
        clock += 25 * 3600000; await f.sync();
        const firstErrorAt = clock;
        assert.equal(f.posts.length, 1); assert.equal(alerts.length, 0);
        assert.equal(f.row().first_error_at, firstErrorAt);
        clock += 86400000; assert.ok(await f.sync());
        assert.equal(f.posts.length, 2); assert.equal(f.row().error_count, 2); assert.equal(alerts.length, 1);
        clock += 10 * 60000; await f.sync();
        assert.equal(f.posts.length, 3); assert.equal(alerts.length, 1);
    } finally { if (previousOwner === undefined) delete process.env.OWNER_USER_ID; else process.env.OWNER_USER_ID = previousOwner; restore(); }
});

test('a reviewed move that remains unverified for 24 hours stays open and alerts once', async () => {
    const f = cancellationFixture(), previousOwner = process.env.OWNER_USER_ID;
    process.env.OWNER_USER_ID = '999'; const alerts: string[] = [];
    initOwnerAlerts({ sendMessage: async (_id: number, message: string) => { alerts.push(message); return { message_id: 1 }; } } as any);
    try {
        const movedStart = f.startAt + 3600000;
        f.state.receipts = [{ ...f.state.receipts[0], state: 'verified_moved', reviewAction: 'verified_moved',
            reviewedAt: clock, reviewedBy: 'operator', reviewReason: 'Visit moved', movedStartAt: movedStart,
            movedEndAt: movedStart + 1800000, movedTelemedicine: true }];
        clock += 86400000 - 1; assert.ok(await f.sync()); assert.equal(alerts.length, 0);
        clock++; assert.ok(await f.sync()); assert.ok(f.row()); assert.equal(f.row().outcome, 'verified_move_pending');
        clock += 86400000; assert.ok(await f.sync());
        assert.equal(alerts.length, 1); assert.equal(f.posts.length, 0);
        for (const value of [String(f.accountId), String(f.reservationId),
            DateTime.fromMillis(f.startAt, { zone: BOOKING_ZONE }).toFormat('dd.MM.yyyy HH:mm'),
            DateTime.fromMillis(movedStart, { zone: BOOKING_ZONE }).toFormat('dd.MM.yyyy HH:mm')])
            assert.ok(alerts[0].includes(value));
    } finally { if (previousOwner === undefined) delete process.env.OWNER_USER_ID; else process.env.OWNER_USER_ID = previousOwner; restore(); }
});

test('no pending receipt triggers no reservation fetches or review POSTs', async () => {
    const f = cancellationFixture();
    try {
        f.state.receipts = [];
        await f.sync(); clock += 10 * 60000; await f.sync();
        assert.equal(f.fetches.length, 0); assert.equal(f.posts.length, 0); assert.equal(f.row().checks, 0);
    } finally { restore(); }
});
