import {dashboardWindow, warsawDay} from './warsawDay';
import {readDashboardTokenHours, readDashboardReminders, readDashboardUsers, readDashboardHistory,
    readDashboardEvents, snapshotHistory, runDatabaseQuickCheck} from './userStore';
import {estimateCostUsd, estimateCacheCostUsd, pricingFor} from './pricing';

type SpendBucket = {input: number; output: number; cache_read: number; cache_write: number; cost_usd: number; unpriced_tokens: number};
const empty = (): SpendBucket => ({input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0, unpriced_tokens: 0});

export function getDashboardSpend(days = 30, now = Date.now()) {
    const window = dashboardWindow(days, now);
    const series = window.days.map(day => ({day, global: empty(), users: {} as Record<string, SpendBucket>, system: empty()}));
    const byDay = new Map(series.map(day => [day.day, day]));
    for (const row of readDashboardTokenHours(window.from, window.to)) {
        const day = byDay.get(warsawDay(row.hour));
        if (!day) continue;
        const bucket = row.userId === 0 ? day.global : (day.users[row.userId] ??= empty());
        const field = row.name === 'ai_tokens_in' ? 'input' : row.name === 'ai_tokens_out' ? 'output'
            : row.name === 'ai_tokens_cache_read' ? 'cache_read' : 'cache_write';
        bucket[field] += row.total;
        bucket.cost_usd += estimateCostUsd(row.model, field === 'input' ? row.total : 0, field === 'output' ? row.total : 0)
            + estimateCacheCostUsd(row.model, field === 'cache_read' ? row.total : 0, field === 'cache_write' ? row.total : 0);
        if (!pricingFor(row.model)) bucket.unpriced_tokens += row.total;
    }
    const global = empty(), users: Record<string, SpendBucket> = {}, system = empty();
    for (const day of series) {
        for (const field of Object.keys(global) as (keyof SpendBucket)[]) {
            day.system[field] = day.global[field] - Object.values(day.users).reduce((sum, user) => sum + user[field], 0);
            global[field] += day.global[field];
            system[field] += day.system[field];
            for (const [id, user] of Object.entries(day.users)) (users[id] ??= empty())[field] += user[field];
        }
    }
    const total = (count: number) => series.slice(-count).reduce((sum, day) => sum + day.global.cost_usd, 0);
    return {series, global, users, system, totals: {today: total(1), days7: total(7), days30: total(30)}};
}

export function getDashboardReminders(days = 14, now = Date.now()) {
    const window = dashboardWindow(days, now);
    const rows = readDashboardReminders(window.from, window.to);
    const series = window.days.map(day => ({day, reminder_delivered: 0, reminder_undelivered: 0,
        reminder_held: 0, reminder_minimal: 0, reminder_cap: 0}));
    for (const row of rows.outcomes) {
        const day = series.find(day => day.day === warsawDay(row.hour));
        if (day && row.type in day) (day as unknown as Record<string, number>)[row.type] += row.count;
    }
    return {series, openTasks: rows.openTasks};
}

export {readDashboardUsers as getDashboardUsers, readDashboardHistory as getDashboardHistory,
    readDashboardEvents as getDashboardEvents, snapshotHistory, runDatabaseQuickCheck};
