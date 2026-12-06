import test from 'node:test';
import assert from 'node:assert/strict';
import { DateTime } from 'luxon';
import { blankUser } from './ai-fixture.ts';
import { callback } from './index-fixture.ts';

process.env.DB_PATH = ':memory:';
const store = await import('../userStore.ts');
const { UpdateRoutine } = await import('../tools.routines.ts');
const schedule = await import('../routineSchedule.ts');
const { proactiveBlock } = await import('../deliveryPolicy.ts');
const { settleRemindedTask } = await import('../tools.tasks.ts');
const db = (await import('../database.ts')).default;
let next = 20000;
const NOW = new Date('2026-12-06T08:00:20Z');

async function setup(active = true) {
    const userId = next++;
    await store.setUser({ ...blankUser(userId), chatId: userId });
    const routine = { id: `routine-${userId}`, name: 'Зарядка', cron: '0 9 * * *', defaultAnnoyance: 'low' as const,
        requiresAction: true, isActive: active, stats: { completed: 0, failed: 0 }, createdAt: NOW };
    await store.addUserRoutine(userId, routine);
    for (const status of ['pending', 'needs_replanning', 'completed'] as const) await store.addUserTask(userId, {
        id: `${userId}-${status}`, name: 'old', routineId: routine.id, requiresAction: true, status,
        annoyance: 'low', pingAt: NOW, postponeCount: 0, createdAt: NOW,
    });
    await store.addUserTask(userId, { id: `${userId}-oneoff`, name: 'one-off', requiresAction: true,
        status: 'pending', annoyance: 'low', pingAt: NOW, postponeCount: 0, createdAt: NOW });
    return { userId, routine };
}

test('switching a routine off and deleting it cancel both open statuses, preserving terminal and one-off tasks', async () => {
    for (const operation of ['off', 'delete']) {
        const { userId, routine } = await setup();
        if (operation === 'off') await UpdateRoutine.execute({ userId: String(userId), routine_id: routine.id, is_active: false });
        else await store.removeUserRoutine(userId, routine.id);
        for (const status of ['pending', 'needs_replanning']) {
            const task = await store.getTask(userId, `${userId}-${status}`);
            assert.equal(task?.status, 'cancelled');
            assert.equal(task?.closedReason, 'routine_inactive');
        }
        assert.equal((await store.getTask(userId, `${userId}-completed`))?.status, 'completed');
        assert.equal((await store.getTask(userId, `${userId}-oneoff`))?.status, 'pending');
    }
});

test('a new fire supersedes all old open routine tasks', async () => {
    const { userId, routine } = await setup();
    const fresh = schedule.fireDueRoutine(userId, routine, NOW);
    assert.ok(fresh);
    const tasks = await store.getAllTasks(userId);
    assert.equal(tasks.filter(t => t.routineId === routine.id && ['pending', 'needs_replanning'].includes(t.status)).length, 1);
    for (const status of ['pending', 'needs_replanning']) assert.equal((await store.getTask(userId, `${userId}-${status}`))?.closedReason, 'superseded');
});

test('real minute ticks and a fresh scheduler instance create only one task per slot', async () => {
    const { userId, routine } = await setup();
    const makeTick = () => callback('cron.schedule', '* * * * *', {
        routineTickRunning: false, getCurrentTime: () => DateTime.fromJSDate(NOW),
        alertProviderDown: async () => {}, getAllUsers: async () => [await store.getUser(userId)],
        getAllTasks: store.getAllTasks, fireDueRoutine: schedule.fireDueRoutine,
        isProviderDown: () => false, proactiveBlock, updateUserTask: store.updateUserTask,
        enqueuePerUser: () => Promise.resolve(), settleRemindedTask,
    });
    const tick = makeTick();
    await tick(); await tick(); await makeTick()();
    const modulePath = '../routineSchedule.ts?restart';
    const restarted = await import(modulePath);
    assert.equal(restarted.fireDueRoutine(userId, routine, new Date('2026-12-06T08:00:59Z')), null);
    assert.equal((await store.getAllTasks(userId)).filter(t => t.routineId === routine.id).length, 4);
    assert.equal((await store.getRoutine(userId, routine.id))?.lastFiredAt?.toISOString(), '2026-12-06T08:00:00.000Z');
    assert.equal(schedule.fireDueRoutine(userId, routine, new Date('2026-12-06T08:01:00Z')), null);
});

test('a cron with seconds fires once per minute and records delivery against the minute slot', async () => {
    const {userId, routine} = await setup();
    routine.cron = '30 0 9 * * *';
    await store.updateUserRoutine(userId, routine.id, r => { r.cron = routine.cron; });
    const task = schedule.fireDueRoutine(userId, routine, NOW);
    assert.ok(task);
    assert.equal(schedule.fireDueRoutine(userId, routine, new Date('2026-12-06T08:00:59Z')), null);
    assert.equal(schedule.fireDueRoutine(userId, routine, new Date('2026-12-06T08:01:00Z')), null);
    const state = (await store.getRoutine(userId, routine.id))!;
    assert.equal(state.lastFiredAt?.toISOString(), '2026-12-06T08:00:00.000Z');
    assert.equal(state.lastSentSlot?.toISOString(), '2026-12-06T08:00:00.000Z');
    await settleRemindedTask(userId, task.id, NOW, 'delivered');
    assert.equal((await store.getRoutine(userId, routine.id))?.lastDeliveredAt?.getTime(), NOW.getTime());
});

test('one-time cleanup cancels inactive and deleted routine tasks and records exactly one count event', async () => {
    const inactive = await setup(false);
    const active = await setup();
    const deleted = await setup();
    db.prepare('UPDATE routines SET is_deleted=1 WHERE id=?').run(deleted.routine.id);
    schedule.migrateInactiveRoutineTasks();
    for (const { userId } of [inactive, deleted]) assert.equal((await store.getTask(userId, `${userId}-pending`))?.closedReason, 'routine_inactive');
    assert.equal((await store.getTask(active.userId, `${active.userId}-pending`))?.status, 'pending');
    await store.addUserTask(inactive.userId, { id: 'after-migration', name: 'later', routineId: inactive.routine.id,
        requiresAction: true, status: 'pending', annoyance: 'low', pingAt: NOW, postponeCount: 0, createdAt: NOW });
    schedule.migrateInactiveRoutineTasks();
    assert.equal((await store.getTask(inactive.userId, 'after-migration'))?.status, 'pending');
    const events = db.prepare("SELECT data FROM bot_events WHERE type='routine_inactive_cleanup'").all() as {data: string}[];
    assert.equal(events.length, 1);
    assert.equal(JSON.parse(events[0].data).count, 4);
});
