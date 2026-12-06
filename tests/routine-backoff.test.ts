import test from 'node:test';
import assert from 'node:assert/strict';
import { DateTime } from 'luxon';
import { CronExpressionParser } from 'cron-parser';
import { blankUser } from './ai-fixture.ts';

process.env.DB_PATH = ':memory:';
const store = await import('../userStore.ts');
const { fireDueRoutine, routineBaseInterval } = await import('../routineSchedule.ts');
const { settleRemindedTask } = await import('../tools.tasks.ts');
let next = 21000;
const TZ = 'Europe/Warsaw';
const local = (iso: string) => DateTime.fromISO(iso, { zone: TZ }).toJSDate();

test('high-frequency unrestricted cron uses its parsed slot count', () => {
    assert.equal(routineBaseInterval('* * * * *', local('2026-11-01T09:00')), 60000);
    assert.equal(routineBaseInterval('*/15 * * * *', local('2026-11-01T09:00')), 15 * 60000);
});

async function setup(cron = '0 9 * * *') {
    const userId = next++;
    await store.setUser(blankUser(userId));
    const routine = { id: `r${userId}`, name: 'Проверка', cron, defaultAnnoyance: 'low' as const,
        requiresAction: false, isActive: true, stats: { completed: 0, failed: 0 }, createdAt: new Date() };
    await store.addUserRoutine(userId, routine);
    return { userId, routine };
}

test('daily unanswered fires wait 2, 4, 7, 7 days', async () => {
    const { userId, routine } = await setup();
    const fires: number[] = [];
    for (let day = 0; day <= 20; day++) {
        const slot = DateTime.fromISO('2026-11-01T09:00', { zone: TZ }).plus({ days: day }).toJSDate();
        const task = fireDueRoutine(userId, routine, slot);
        if (task) { fires.push(day); await settleRemindedTask(userId, task.id, slot, 'delivered'); }
    }
    assert.deepEqual(fires, [0, 2, 6, 13, 20]);
    assert.equal((await store.getRoutine(userId, routine.id))?.unansweredStreak, 4);
});

test('Sun/Tue/Thu averages 7/3 days, backs off about 4.7 days, then caps at a week', async () => {
    const { userId, routine } = await setup('0 9 * * 0,2,4');
    const start = local('2026-11-01T09:00');
    assert.equal(routineBaseInterval(routine.cron, start), 7 * 86400000 / 3);
    const iterator = CronExpressionParser.parse(routine.cron, { tz: TZ, currentDate: new Date(start.getTime() - 1) });
    const fires: string[] = [];
    for (let i = 0; i < 13; i++) {
        const slot = iterator.next().toDate();
        const task = fireDueRoutine(userId, routine, slot);
        if (task) { fires.push(DateTime.fromJSDate(slot, {zone: TZ}).toISODate()!); await settleRemindedTask(userId, task.id, slot); }
        if (i === 1) {
            const state = (await store.getRoutine(userId, routine.id))!;
            assert.equal(state.backoffUntil!.getTime() - start.getTime(), 14 * 86400000 / 3);
        }
    }
    assert.deepEqual(fires, ['2026-11-01', '2026-11-08', '2026-11-15', '2026-11-22', '2026-11-29']);
});

for (const start of ['2026-02-01T09:00', '2026-03-22T09:00', '2026-10-18T09:00']) {
    test(`weekly routine keeps every slot around ${start}`, async () => {
        const { userId, routine } = await setup('0 9 * * 0');
        for (let week = 0; week < 5; week++) {
            const slot = DateTime.fromJSDate(local(start), {zone: TZ}).plus({weeks: week}).toJSDate();
            assert.equal(routineBaseInterval(routine.cron, slot), 7 * 86400000);
            const task = fireDueRoutine(userId, routine, slot);
            assert.ok(task, `week ${week}`);
            await settleRemindedTask(userId, task.id, slot);
        }
    });
}

test('yearly routines have no weekly base and still fire every year', async () => {
    const { userId, routine } = await setup('0 9 1 1 *');
    for (const year of [2026, 2027, 2028]) {
        const slot = local(`${year}-01-01T09:00`);
        assert.equal(routineBaseInterval(routine.cron, slot), null);
        const task = fireDueRoutine(userId, routine, slot);
        assert.ok(task);
        await settleRemindedTask(userId, task.id, slot);
        const state = (await store.getRoutine(userId, routine.id))!;
        assert.equal(state.unansweredStreak, 0); assert.equal(state.backoffUntil, undefined);
    }
});

test('a reply resets all routine streaks, backoff and delivery markers without lifting silence', async () => {
    const { userId, routine } = await setup();
    const task = fireDueRoutine(userId, routine, local('2026-11-01T09:00'))!;
    await settleRemindedTask(userId, task.id, local('2026-11-01T09:01'));
    assert.equal(fireDueRoutine(userId, routine, local('2026-11-02T09:00')), null);
    assert.equal((await store.getRoutine(userId, routine.id))?.unansweredStreak, 1);
    store.setProactiveSilence(userId, true, 'test');
    store.noteInbound(userId);
    let state = (await store.getRoutine(userId, routine.id))!;
    assert.equal(state.unansweredStreak, 0); assert.equal(state.backoffUntil, undefined); assert.equal(state.lastDeliveredAt, undefined);
    assert.ok(store.proactiveSilence(userId));
    store.setProactiveSilence(userId, false, 'resume');
    assert.ok(fireDueRoutine(userId, routine, local('2026-11-03T09:00')));
});

test('unreachable and silenced users consume slots without growing their streak', async () => {
    for (const reason of ['unreachable', 'silenced']) {
        const { userId, routine } = await setup();
        const task = fireDueRoutine(userId, routine, local('2026-11-01T09:00'))!;
        await settleRemindedTask(userId, task.id, local('2026-11-01T09:00'));
        if (reason === 'unreachable') store.setUserUnreachable(userId, 'blocked');
        else store.setProactiveSilence(userId, true, 'silence');
        assert.equal(fireDueRoutine(userId, routine, local('2026-11-02T09:00')), null);
        const state = (await store.getRoutine(userId, routine.id))!;
        assert.equal(state.unansweredStreak, 0); assert.equal(state.backoffUntil, undefined);
        assert.equal(state.lastFiredAt?.getTime(), local('2026-11-02T09:00').getTime());
    }
});

test('held and undelivered reminders never set the routine delivery marker', async () => {
    for (const outcome of ['held', 'undelivered'] as const) {
        const {userId, routine} = await setup();
        const task = fireDueRoutine(userId, routine, local('2026-11-01T09:00'))!;
        await store.updateUserTask(userId, task.id, t => { t.status = 'needs_replanning'; });
        await settleRemindedTask(userId, task.id, local('2026-11-01T09:00'), outcome);
        assert.equal((await store.getRoutine(userId, routine.id))?.lastDeliveredAt, undefined);
        assert.ok(fireDueRoutine(userId, routine, local('2026-11-02T09:00')));
    }
});

test('unanswered med routine tasks double their re-ping gaps to 90, 180 and 360 minutes', async () => {
    const {userId, routine} = await setup();
    await store.updateUserRoutine(userId, routine.id, r => {
        r.requiresAction = true;
        r.defaultAnnoyance = 'med';
    });
    const task = fireDueRoutine(userId, routine, local('2026-11-01T09:00'))!;
    let now = task.pingAt;
    for (const minutes of [90, 180, 360]) {
        await store.updateUserTask(userId, task.id, t => { t.status = 'needs_replanning'; });
        await settleRemindedTask(userId, task.id, now, 'delivered');
        const fresh = (await store.getTask(userId, task.id))!;
        assert.equal(fresh.status, 'pending');
        assert.equal(fresh.pingAt.getTime() - now.getTime(), minutes * 60000);
        now = fresh.pingAt;
    }
});

test('a reply during a reminder turn prevents settlement from restoring routine backoff', async t => {
    const {userId, routine} = await setup();
    const now = local('2026-11-01T09:00');
    const task = fireDueRoutine(userId, routine, now)!;
    t.mock.method(Date, 'now', () => now.getTime() + 1000);
    store.noteInbound(userId);
    await settleRemindedTask(userId, task.id, now, 'delivered');
    const state = (await store.getRoutine(userId, routine.id))!;
    assert.equal(state.lastDeliveredAt, undefined);
    assert.equal(state.unansweredStreak, 0);
    assert.ok(fireDueRoutine(userId, routine, local('2026-11-02T09:00')));
});
