import type TelegramBot from 'node-telegram-bot-api';
import {DateTime} from 'luxon';
import {getDashboardSpend, getDashboardReminders, getDashboardUsers, getDiskSpace} from './dashboardStore';
import {readOwnerEvents, readOwnerMessageCounts, readOwnerLuxmed, readProviderTransitionBefore, getBotState} from './userStore';
import {dashboardWindow, warsawDay, WARSAW} from './warsawDay';
import {diskWeekChange} from './ownerWatch';
import {notifyOwner} from './ownerAlerts';
import {safeSend} from './telegramFormat';
import {recordEvent} from './eventLog';

const DAY = 86400000, GB = 1e9;
type DigestOptions = {diskSpace?: typeof getDiskSpace};

/** Seven Warsaw calendar days ending at the run, including DST changes. No AI calls. */
export async function buildWeeklyDigest(now = Date.now(), options: DigestOptions = {}): Promise<string> {
    const end = DateTime.fromMillis(now).setZone(WARSAW);
    const start = end.minus({days: 7});
    // Include the run time and exclude the previous run time so adjacent reports do not overlap.
    const from = start.toMillis() + 1;
    const window = {...dashboardWindow(8, now), from: new Date(from)};
    const spend = getDashboardSpend(8, now, window.from);
    const previousSpend = getDashboardSpend(8, from - 1, new Date(start.minus({days: 7}).toMillis() + 1));
    const previous = previousSpend.series, current = spend.series;
    const cost = (days: typeof current, userId?: string) => days.reduce((sum, day) => sum +
        (userId === undefined ? day.global.cost_usd : day.users[userId]?.cost_usd ?? 0), 0);
    const dollars = (value: number) => `$${value.toFixed(2)}`;
    const events = readOwnerEvents(from, now);
    const users = getDashboardUsers();
    const messages = new Map(readOwnerMessageCounts(window.from, window.to).map(row => [String(row.userId), row.count]));
    const reminders = getDashboardReminders(8, now, window.from).series;
    const outcome = (name: keyof typeof reminders[number]) => reminders.reduce((sum, day) => sum + Number(day[name]), 0);
    const compactions = events.filter(event => event.type === 'history_compaction' && event.userId !== null)
        .map(event => JSON.parse(event.data ?? '{}') as {outcome?: string; rowsCompacted?: number}).filter(data => data.outcome === 'done');
    const rowsCompacted = compactions.reduce((sum, data) => sum + (data.rowsCompacted ?? 0), 0);
    const unknownRows = compactions.filter(data => data.rowsCompacted === undefined).length;
    let downSince: number | null = readProviderTransitionBefore(from)?.type === 'provider_down' ? from : null;
    const health = JSON.parse(getBotState('provider_health') ?? 'null') as {since: number} | null;
    if (health && health.since < from) downSince = from;
    let downtime = 0;
    for (const event of events) {
        if (event.type === 'provider_down' && downSince === null) downSince = Date.parse(event.ts);
        if (event.type === 'provider_up' && downSince !== null) {
            downtime += Date.parse(event.ts) - downSince;
            downSince = null;
        }
    }
    if (downSince !== null) downtime += now - downSince;
    let disk = 'Free disk: unavailable.';
    try {
        const {freeBytes} = await (options.diskSpace ?? getDiskSpace)();
        const change = diskWeekChange(freeBytes, now);
        disk = `Free disk: ${(freeBytes / GB).toFixed(1)} GB; 7-day change: ${change === null ? 'unavailable' : `${change >= 0 ? '+' : ''}${(change / GB).toFixed(1)} GB`}.`;
    } catch (error) {
        recordEvent('digest_disk_failed', 'warn', {data: {error: error instanceof Error ? error.message : String(error)}});
    }
    const luxmed = readOwnerLuxmed(from, now);
    const calls = new Map(window.days.map(day => [day, 0]));
    for (const row of luxmed.usage ?? []) {
        const day = warsawDay(`${row.hour}:00:00Z`);
        if (calls.has(day)) calls.set(day, calls.get(day)! + row.calls);
    }
    const backoff = users.flatMap(user => user.routines).filter(routine => routine.backoffUntil && Date.parse(routine.backoffUntil) > now).length;
    const silenced = users.filter(user => user.silencedAt).length;
    const unreachable = users.filter(user => user.unreachableAt).length;
    const core = [
        `Weekly digest: ${start.toFormat('yyyy-MM-dd HH:mm')} to ${end.toFormat('yyyy-MM-dd HH:mm')} (Warsaw).`,
        `AI spend: ${dollars(cost(current))}; previous 7 days: ${dollars(cost(previous))}; change: ${dollars(cost(current) - cost(previous))}.`,
        `User messages: ${[...messages.values()].reduce((sum, count) => sum + count, 0)}.`,
        `Reminders: delivered ${outcome('reminder_delivered')}, undelivered ${outcome('reminder_undelivered')}, held ${outcome('reminder_held')}, minimal ${outcome('reminder_minimal')}, cap ${outcome('reminder_cap')}.`,
        `Routines in backoff: ${backoff}. Silenced users: ${silenced}. Unreachable users: ${unreachable}.`,
        `Compactions: ${compactions.length}; rows compacted: ${rowsCompacted}${unknownRows ? ` (${unknownRows} older compactions have no row count)` : ''}.`,
        disk,
        `AI downtime: ${Math.round(downtime / 60000)} minutes.`,
        `LuxMed: ${luxmed.monitors} active monitors; booking attempts: ${luxmed.attempts.reduce((sum, row) => sum + row.count, 0)} (${luxmed.attempts.map(row => `${row.state}: ${row.count}`).join(', ') || 'none'}).`,
        `Sidecar calls per day: ${luxmed.usage === null ? 'unavailable' : [...calls].map(([day, count]) => `${day}: ${count}`).join(', ')}.`,
    ];
    const userIds = new Set([...users.map(user => String(user.userId)), ...Object.keys(spend.users), ...Object.keys(previousSpend.users), ...messages.keys()]);
    const details = [...userIds].sort((a, b) => Number(a) - Number(b)).map(id => {
        const user = users.find(user => String(user.userId) === id);
        const flags = [user?.silencedAt ? 'silenced' : '', user?.unreachableAt ? 'unreachable' : ''].filter(Boolean);
        const backedOff = user?.routines.filter(routine => routine.backoffUntil && Date.parse(routine.backoffUntil) > now).length ?? 0;
        return `User ${id}: ${dollars(cost(current, id))} (previous ${dollars(cost(previous, id))}); ${messages.get(id) ?? 0} messages${backedOff ? `; ${backedOff} routines in backoff` : ''}${flags.length ? `; ${flags.join(', ')}` : ''}.`;
    });
    // Reserve room for the omission count before adding any user details.
    let text = core.join('\n');
    let included = 0;
    for (const detail of details) {
        if (text.length + detail.length + 80 > 4000) break;
        text += `\n${detail}`;
        included++;
    }
    if (included < details.length) text += `\n${details.length - included} user details omitted.`;
    return text.slice(0, 4000);
}

export async function sendWeeklyDigest(now = Date.now()): Promise<void> {
    try { await notifyOwner('weekly_digest', await buildWeeklyDigest(now), 6 * DAY, now); }
    catch (error) { recordEvent('weekly_digest_failed', 'error', {data: {error: error instanceof Error ? error.message : String(error)}}); }
}

export async function handleDigestCommand(bot: TelegramBot, msg: TelegramBot.Message, now = Date.now()): Promise<void> {
    if (msg.chat.type !== 'private') return;
    const ownerId = Number(process.env.OWNER_USER_ID);
    if (!Number.isSafeInteger(ownerId) || ownerId <= 0 || msg.from?.id !== ownerId) return;
    await safeSend(bot, msg.chat.id, await buildWeeklyDigest(now), {parse_mode: undefined});
}
