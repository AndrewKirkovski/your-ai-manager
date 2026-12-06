import test from 'node:test';
import assert from 'node:assert/strict';
import {blankUser} from './ai-fixture.ts';

process.env.DB_PATH = ':memory:';
const {getDashboardSpend} = await import('../dashboardStore.ts');
const {setUser, addStatEntry, getTokenUsageStats} = await import('../userStore.ts');
const {estimateCostUsd, estimateCacheCostUsd} = await import('../pricing.ts');
const db = (await import('../database.ts')).default;
const model = 'claude-sonnet-4-6';
const close = (left: number, right: number) => assert.ok(Math.abs(left - right) < 1e-10, `${left} != ${right}`);

test('global uses only user 0, and per-user plus system equals global, including cache cost', async () => {
    await setUser(blankUser(1)); await setUser(blankUser(2));
    const timestamp = new Date('2026-11-15T12:00:00Z');
    for (const id of [1, 2, 0]) {
        for (const [name, value] of [['ai_tokens_in', id === 0 ? 300 : 100], ['ai_tokens_out', id === 0 ? 60 : 20], ['ai_tokens_cache_read', id === 0 ? 30 : 10], ['ai_tokens_cache_write', id === 0 ? 15 : 5]] as const)
            await addStatEntry(id, name, value, 'tokens', 'reply', timestamp, model);
    }
    const report = getDashboardSpend(30, Date.parse('2026-11-15T15:00:00Z'));
    assert.equal(report.global.input, 300);
    assert.equal(report.global.output, 60);
    assert.equal(report.system.input, 100);
    close(report.global.cost_usd, estimateCostUsd(model, 300, 60) + estimateCacheCostUsd(model, 30, 15));
    close(Object.values(report.users).reduce((sum, user) => sum + user.cost_usd, 0) + report.system.cost_usd, report.global.cost_usd);
    close(report.totals.today, report.global.cost_usd);
});

for (const [name, times, expected, now] of [
    ['March', ['2026-03-28T22:59:59Z', '2026-03-28T23:00:00Z', '2026-03-29T00:59:59Z', '2026-03-29T01:00:00Z', '2026-03-29T21:59:59Z', '2026-03-29T22:00:00Z'], {'2026-03-28': 1, '2026-03-29': 4, '2026-03-30': 1}, '2026-03-30T12:00:00Z'],
    ['October', ['2026-10-24T21:59:59Z', '2026-10-24T22:00:00Z', '2026-10-25T00:59:59Z', '2026-10-25T01:00:00Z', '2026-10-25T22:59:59Z', '2026-10-25T23:00:00Z'], {'2026-10-24': 1, '2026-10-25': 4, '2026-10-26': 1}, '2026-10-26T12:00:00Z'],
] as const) test(`${name} DST uses Warsaw midnight in both reports`, async () => {
    db.prepare('DELETE FROM stat_entries').run();
    for (const time of times) await addStatEntry(0, 'ai_tokens_in', 1, 'tokens', 'reply', new Date(time), model);
    const dashboard = getDashboardSpend(3, Date.parse(now));
    assert.deepEqual(Object.fromEntries(dashboard.series.map(day => [day.day, day.global.input])), expected);
    const usage = getTokenUsageStats({scope: 'global', from: new Date(times[0]), to: new Date(now)});
    assert.deepEqual(Object.fromEntries(usage.by_day.map(day => [day.date, day.input])), expected);
    close(usage.cost_usd, dashboard.global.cost_usd);
});
