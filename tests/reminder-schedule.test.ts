import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import { blankUser, fakeBot, scriptedProvider, textTurn, toolTurn } from './ai-fixture.ts';

process.env.DB_PATH = ':memory:';
const { AIService, messagesSinceUserWrote } = await import('../aiService.ts');
const { BATCH_REMINDER_PROMPT, HISTORY_COMPACTION_PROMPT } = await import('../constants.ts');
const { nextPingFloor, settleRemindedTask, UpdateTask } = await import('../tools.tasks.ts');
const { addMessageToHistory, addUserTask, getTask, setUser, updateUserTask, noteInbound } = await import('../userStore.ts');

const DAY_MS = 24 * 60 * 60_000;
const NOW = new Date('2026-11-05T10:00:00Z');

type TaskFields = Partial<Parameters<typeof addUserTask>[1]>;
let nextId = 0;
async function task(fields: TaskFields = {}) {
    const userId = 5000 + nextId++;
    await setUser(blankUser(userId));
    const id = `t${userId}`;
    await addUserTask(userId, {
        id, name: 'Медобзвон', requiresAction: true, status: 'pending', annoyance: 'low',
        pingAt: new Date(NOW.getTime() + 3_600_000), postponeCount: 91, createdAt: NOW, ...fields,
    });
    return { userId, id };
}

test('tasks with no deadline wait 7 days on low and 1 day on med', () => {
    assert.equal(nextPingFloor({ annoyance: 'low' }, NOW)?.getTime(), NOW.getTime() + 7 * DAY_MS);
    assert.equal(nextPingFloor({ annoyance: 'med' }, NOW)?.getTime(), NOW.getTime() + DAY_MS);
});

test('high tasks, deadlines and routines keep their own spacing', () => {
    assert.equal(nextPingFloor({ annoyance: 'high' }, NOW), null);
    assert.equal(nextPingFloor({ annoyance: 'low', dueAt: new Date(NOW.getTime() + DAY_MS) }, NOW), null);
    assert.equal(nextPingFloor({ annoyance: 'low', routineId: 'r1' }, NOW), null);
});

test('a too-early ping after a reminder moves out to the floor', async () => {
    const { userId, id } = await task();
    await settleRemindedTask(userId, id, NOW);
    assert.equal((await getTask(userId, id))?.pingAt.getTime(), NOW.getTime() + 7 * DAY_MS);
});

test('a ping past the floor stays where the model put it', async () => {
    const chosen = new Date(NOW.getTime() + 10 * DAY_MS);
    const { userId, id } = await task({ pingAt: chosen });
    await settleRemindedTask(userId, id, NOW);
    assert.equal((await getTask(userId, id))?.pingAt.getTime(), chosen.getTime());
});

test('a task the model left unscheduled goes back to pending at the floor', async () => {
    const { userId, id } = await task({ status: 'needs_replanning' });
    await settleRemindedTask(userId, id, NOW);
    const settled = await getTask(userId, id);
    assert.equal(settled?.status, 'pending');
    assert.equal(settled?.pingAt.getTime(), NOW.getTime() + 7 * DAY_MS);
});

test('a high task the model left unscheduled doubles its first gap', async () => {
    const { userId, id } = await task({ status: 'needs_replanning', annoyance: 'high' });
    await settleRemindedTask(userId, id, NOW);
    assert.equal((await getTask(userId, id))?.pingAt.getTime(), NOW.getTime() + 8 * 60_000);
});

test('a reminder that never reached the user retries soon, with no floor', async () => {
    const { userId, id } = await task({ status: 'needs_replanning' });
    await settleRemindedTask(userId, id, NOW, 'undelivered');
    const settled = await getTask(userId, id);
    assert.equal(settled?.status, 'pending');
    assert.equal(settled?.pingAt.getTime(), NOW.getTime() + 150 * 60_000);
});

test('held and undelivered reminders preserve completed, failed, cancelled and rescheduled tasks', async () => {
    const db = (await import('../database.ts')).default;
    for (const outcome of ['held', 'undelivered'] as const) {
        for (const status of ['completed', 'failed', 'cancelled', 'pending'] as const) {
            const {userId, id} = await task({status: 'needs_replanning', undeliveredCount: 2, unansweredPings: 4});
            const original = (await getTask(userId, id))!.pingAt;
            await updateUserTask(userId, id, t => {
                t.status = status;
                t.pingAt = new Date(NOW.getTime() + 2 * DAY_MS);
            });
            const before = await getTask(userId, id);
            await settleRemindedTask(userId, id, NOW, outcome, original);
            assert.deepEqual(await getTask(userId, id), before, `${outcome}: ${status}`);
            assert.deepEqual(db.prepare('SELECT type FROM bot_events WHERE ref=?').all(id), []);
        }
    }
});

test('an unknown annoyance value still settles', async () => {
    const { userId, id } = await task({ status: 'needs_replanning', annoyance: 'medium' as never });
    await settleRemindedTask(userId, id, NOW, 'undelivered');
    assert.equal((await getTask(userId, id))?.pingAt.getTime(), NOW.getTime() + 45 * 60_000);
});

test('a deadline task keeps the ping the model chose', async () => {
    const chosen = new Date(NOW.getTime() + 3_600_000);
    const { userId, id } = await task({ pingAt: chosen, dueAt: new Date(NOW.getTime() + 5 * DAY_MS) });
    await settleRemindedTask(userId, id, NOW);
    assert.equal((await getTask(userId, id))?.pingAt.getTime(), chosen.getTime());
});

test('undelivered reminders back off and cancel on the third failed delivery', async () => {
    const {userId, id} = await task({status: 'needs_replanning', annoyance: 'high'});
    let now = NOW;
    for (let n = 1; n <= 3; n++) {
        await updateUserTask(userId, id, t => { t.status = 'needs_replanning'; });
        await settleRemindedTask(userId, id, now, 'undelivered');
        const fresh = (await getTask(userId, id))!;
        assert.equal(fresh.undeliveredCount, n);
        assert.equal(fresh.unansweredPings, 0);
        if (n < 3) {
            assert.equal(fresh.status, 'pending');
            assert.equal(fresh.pingAt.getTime() - now.getTime(), 4 * 60_000 * 2 ** (n - 1));
            now = fresh.pingAt;
        } else {
            assert.equal(fresh.status, 'cancelled');
            assert.equal(fresh.closedReason, 'undelivered_cap');
        }
    }
    const db = (await import('../database.ts')).default;
    const events = db.prepare('SELECT type FROM bot_events WHERE ref=? ORDER BY id').all(id) as {type: string}[];
    assert.deepEqual(events.map(e => e.type), ['reminder_undelivered', 'reminder_undelivered', 'reminder_undelivered', 'reminder_cap']);
});

test('held reminders keep their original ping and count nothing', async () => {
    const original = new Date(NOW.getTime() - 1000);
    const {userId, id} = await task({status: 'needs_replanning', pingAt: original, undeliveredCount: 2, unansweredPings: 4});
    await updateUserTask(userId, id, t => { t.pingAt = new Date(NOW.getTime() + DAY_MS); });
    await settleRemindedTask(userId, id, NOW, 'held', original);
    const fresh = (await getTask(userId, id))!;
    assert.equal(fresh.status, 'pending');
    assert.equal(fresh.pingAt.getTime(), original.getTime());
    assert.equal(fresh.undeliveredCount, 2);
    assert.equal(fresh.unansweredPings, 4);
});

test('unanswered high-annoyance gaps double until the seven-day cap', async () => {
    const {userId, id} = await task({status: 'needs_replanning', annoyance: 'high'});
    let now = NOW;
    for (let n = 1; n <= 14; n++) {
        await updateUserTask(userId, id, t => { t.status = 'needs_replanning'; });
        await settleRemindedTask(userId, id, now, 'delivered');
        const fresh = (await getTask(userId, id))!;
        assert.equal(fresh.unansweredPings, n);
        assert.equal(fresh.pingAt.getTime() - now.getTime(), Math.min(7 * DAY_MS, 4 * 60_000 * 2 ** n));
        now = fresh.pingAt;
    }
    noteInbound(userId);
    await updateUserTask(userId, id, t => { t.status = 'needs_replanning'; });
    await settleRemindedTask(userId, id, now, 'delivered');
    assert.equal((await getTask(userId, id))!.pingAt.getTime() - now.getTime(), 8 * 60_000);
});

test('delivered reminders reset failed deliveries', async () => {
    const {userId, id} = await task({status: 'needs_replanning', undeliveredCount: 2});
    await settleRemindedTask(userId, id, NOW, 'delivered');
    assert.equal((await getTask(userId, id))!.undeliveredCount, 0);
    assert.equal((await getTask(userId, id))!.unansweredPings, 1);
});

test('a ping set from chat is not held to the floor', async () => {
    const { userId, id } = await task();
    const inAnHour = new Date(Date.now() + 3_600_000);
    await UpdateTask.execute({ userId: String(userId), task_id: id, ping_at: inAnHour.toISOString() });
    assert.equal((await getTask(userId, id))?.pingAt.getTime(), inAnHour.getTime());
});

test('task tool results show the model real dates and no postpone count', async () => {
    const { userId, id } = await task();
    await addMessageToHistory(userId, 'user', 'привет');
    const { provider, requests } = scriptedProvider([toolTurn('GetTaskById', { task_id: id }), textTurn('ок')]);

    await AIService.streamAIResponse({
        userId, userMessage: '', systemPrompt: '', bot: fakeBot().bot, provider, model: 'fixture',
        addUserToHistory: false, addAssistantToHistory: true, enableToolCalls: true,
    });

    const toolResult = requests[1].messages.at(-1);
    assert.equal(toolResult?.role, 'tool_result');
    assert.doesNotMatch(toolResult!.content, /postponeCount/);
    assert.match(toolResult!.content, /"pingAt":"2026-11-05T11:00:00\.000Z"/);
});

test('the reminder prompt names the earliest next ping and gives no count', () => {
    const prompt = BATCH_REMINDER_PROMPT('memory', [{
        id: 'x', name: 'Медобзвон', requiresAction: true, annoyance: 'low',
        earliestNextPing: new Date('2026-11-12T10:00:00Z'),
    }]);
    assert.match(prompt, /earliest next ping: 2026-11-12T11:00\+01:00/);
    assert.doesNotMatch(prompt, /postponeCount/);
    assert.doesNotMatch(prompt, /low: 2-3h/);
});

test('the floor is a whole minute, as the model sees and picks it', () => {
    const floor = nextPingFloor({ annoyance: 'low' }, new Date('2026-11-05T10:00:37.500Z'));
    assert.equal(floor?.toISOString(), '2026-11-12T10:00:00.000Z');
});

test('only what the bot said after the user last wrote counts as unanswered', () => {
    const history = [
        { role: 'assistant', content: 'старое' },
        { role: 'user', content: 'привет' },
        { role: 'assistant', content: 'первое\n\n[Tool: UpdateTask]\nInput: {}\nOutput: {}\n' },
        { role: 'assistant', content: 'второе' },
    ];
    assert.deepEqual(messagesSinceUserWrote(history), ['первое', 'второе']);
    assert.deepEqual(messagesSinceUserWrote([...history, { role: 'user', content: 'ок' }]), []);
});

test('at most the newest three unanswered messages are kept', () => {
    const history = ['а', 'б', 'в', 'г'].map(content => ({ role: 'assistant', content }));
    assert.deepEqual(messagesSinceUserWrote(history), ['б', 'в', 'г']);
});

test('the reminder prompt shows unanswered messages and asks for something new', () => {
    const task = { id: 'x', name: 'Медобзвон', requiresAction: true, annoyance: 'low' };
    const withHistory = BATCH_REMINDER_PROMPT('memory', [task], ['пора звонить врачу']);
    assert.match(withHistory, /YOUR MESSAGES SINCE THE USER LAST WROTE[\s\S]*- пора звонить врачу/);
    assert.match(withHistory, /one thing you haven't tried yet/);
    assert.doesNotMatch(BATCH_REMINDER_PROMPT('memory', [task]), /YOUR MESSAGES SINCE/);
});

test('the summarizer is no longer told to keep counts', () => {
    assert.doesNotMatch(HISTORY_COMPACTION_PROMPT('range', 'messages'), /N times/);
});

test('chat context asks for action reminders but leaves queued heads-up tasks to their reminder', async () => {
    const originalBackoff = process.env.ROUTINE_BACKOFF;
    process.env.ROUTINE_BACKOFF = 'on';
    try {
        const {userId, id} = await task({status: 'needs_replanning', name: 'action reminder'});
        await addUserTask(userId, {
            ...(await getTask(userId, id))!, id: 'queued-heads-up', name: 'heads-up reminder', requiresAction: false,
        });
        const source = ts.createSourceFile('index.ts', await readFile(new URL('../index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
        const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'getCurrentInfo');
        assert.ok(declaration);
        const code = ts.transpileModule(declaration.getText(source), {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText;
        const store = await import('../userStore.ts');
        const {fireDueRoutine, routineBaseInterval} = await import('../routineSchedule.ts');
        const routine = {id: 'context-routine', name: 'Проверка', cron: '0 9 * * *', defaultAnnoyance: 'low' as const,
            requiresAction: false, isActive: true, stats: {completed: 0, failed: 0}, createdAt: NOW};
        await store.addUserRoutine(userId, routine);
        const fired = fireDueRoutine(userId, routine, new Date('2026-11-05T08:00:00Z'))!;
        await settleRemindedTask(userId, fired.id, new Date('2026-11-05T08:00:00Z'));
        fireDueRoutine(userId, routine, new Date('2026-11-06T08:00:00Z'));
        store.setProactiveSilence(userId, true, 'test');
        const getCurrentInfo = vm.runInNewContext(`${code}\ngetCurrentInfo`, {
            console, getUser: store.getUser, getAllRoutines: store.getAllRoutines, getAllTasks: store.getAllTasks,
            proactiveSilence: store.proactiveSilence,
            routineBaseInterval,
            SILENCE_NOTE: (await import('../tools.silence.ts')).SILENCE_NOTE,
            getTodayStats: async () => [], getAllUserMemoryRecords: async () => ({}),
            stripSystemTags: (text: string) => text, formatMemoryBlock: () => '',
            formatDateHuman: (date: Date) => date.toISOString(), formatDateWithOffset: (date: Date) => date.toISOString(),
        });
        const context = await getCurrentInfo(userId);
        assert.match(context, /Tasks awaiting a reminder decision[\s\S]*name: action reminder/);
        assert.doesNotMatch(context, /heads-up reminder|queued-heads-up/);
        assert.match(context, /Proactive silence: ON/);
        assert.match(context, /currentInterval: 2 days unansweredStreak: 1/);
        const {SILENCE_NOTE} = await import('../tools.silence.ts');
        assert.ok(context.includes(SILENCE_NOTE));
        const fixture = scriptedProvider([textTurn('хорошо')]);
        await AIService.streamAIResponse({userId, userMessage: '', systemPrompt: context, bot: fakeBot().bot,
            provider: fixture.provider, model: 'fixture', addUserToHistory: false, addAssistantToHistory: false});
        assert.ok(fixture.requests[0].systemPrompt?.includes(SILENCE_NOTE));
        delete process.env.ROUTINE_BACKOFF;
        assert.match(await getCurrentInfo(userId), /currentInterval: every cron slot/);
    } finally {
        if (originalBackoff === undefined) delete process.env.ROUTINE_BACKOFF;
        else process.env.ROUTINE_BACKOFF = originalBackoff;
    }
});
