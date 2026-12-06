import {DateTime} from 'luxon';
import {getDashboardHistory, getDashboardSpend, getDiskSpace} from './dashboardStore';
import {getBotState, setBotState, consumeBotState, readOwnerEvents, readOwnerLuxmed, readReminderCaps} from './userStore';
import {notifyOwner} from './ownerAlerts';
import {recordEvent} from './eventLog';
import {luxmedHealthCheck} from './luxmedAdapter';
import {WARSAW, warsawDay} from './warsawDay';

const HOUR = 3600000, GB = 1e9;
export type DiskSample = {day: string; freeBytes: number};
export type OwnerWatchOptions = {diskSpace?: typeof getDiskSpace; sidecarHealth?: () => Promise<boolean>};

export function getDiskSamples(): DiskSample[] {
    return JSON.parse(getBotState('owner_watch:disk_samples') ?? '[]');
}

export function diskWeekChange(freeBytes: number, now: number, samples = getDiskSamples()): number | null {
    const day = DateTime.fromMillis(now).setZone(WARSAW).minus({days: 7}).toISODate()!;
    const old = samples.find(sample => sample.day === day);
    return old ? freeBytes - old.freeBytes : null;
}

let running = false;

/** Reads local health only. Each check has its own failure boundary. */
export async function runOwnerWatch(now = Date.now(), options: OwnerWatchOptions = {}): Promise<void> {
    if (running) return;
    running = true;
    const day = warsawDay(now);
    const alert = async (key: string, text: string, interval: number) => {
        const sent = await notifyOwner(key, text.slice(0, 4000), interval, now);
        if (sent) recordEvent('watch_alert', 'warn', {ref: key, data: {text}});
        return sent;
    };
    const check = async (name: string, work: () => void | Promise<void>) => {
        try { await work(); }
        catch (error) {
            recordEvent('watch_check_failed', 'error', {ref: name, data: {error: error instanceof Error ? error.message : String(error)}});
            console.error(`[ownerWatch] ${name} failed:`, error instanceof Error ? error.message : String(error));
        }
    };
    try {
        await check('retry_caps', async () => {
            const rows = readReminderCaps(Number(getBotState('owner_watch:cap_cursor') ?? 0), now);
            if (!rows.length) return;
            const affected = [...new Set(rows.map(row => `${row.userId ?? 'unknown'}/${row.ref ?? 'unknown'}`))];
            if (await alert('watch_retry_caps', `Reminder retry caps: ${rows.length}. User/task: ${affected.join(', ')}.`, HOUR))
                setBotState('owner_watch:cap_cursor', String(rows.at(-1)!.id));
        });
        await check('telegram', async () => {
            const rows = readOwnerEvents(now - HOUR, now).filter(row => row.type === 'polling_error');
            if (!rows.length || now - Date.parse(rows.at(-1)!.ts) > 2 * 60000) return;
            let since = Date.parse(rows.at(-1)!.ts);
            for (let i = rows.length - 2; i >= 0; i--) {
                const time = Date.parse(rows[i].ts);
                if (since - time > 2 * 60000) break;
                since = time;
            }
            const lastUpdate = getBotState('telegram_last_update');
            if (now - Math.max(since, lastUpdate ? Date.parse(lastUpdate) : since) > 10 * 60000)
                await alert('watch_telegram', 'Telegram polling has failed for over 10 minutes with no updates.', 6 * HOUR);
        });
        await check('luxmed', async () => {
            const {hasConfiguration} = readOwnerLuxmed(now, now);
            const key = 'owner_watch:sidecar_failed_since';
            if (!hasConfiguration) {
                const prior = getBotState(key);
                if (prior !== null) consumeBotState(key, prior);
                return;
            }
            const healthy = await (options.sidecarHealth ?? luxmedHealthCheck)().catch(() => false);
            const first = getBotState(key);
            if (healthy) { if (first !== null) consumeBotState(key, first); return; }
            if (first === null) { setBotState(key, String(now)); return; }
            if (now - Number(first) > 30 * 60000)
                await alert('watch_luxmed', 'LuxMed sidecar has been unavailable for over 30 minutes.', 6 * HOUR);
        });
        await check('disk', async () => {
            const {freeBytes} = await (options.diskSpace ?? getDiskSpace)();
            const samples = getDiskSamples();
            const change = diskWeekChange(freeBytes, now, samples);
            if (!samples.some(sample => sample.day === day)) {
                const cutoff = DateTime.fromMillis(now).setZone(WARSAW).minus({days: 13}).toISODate()!;
                setBotState('owner_watch:disk_samples', JSON.stringify([...samples, {day, freeBytes}]
                    .filter(sample => sample.day >= cutoff && sample.day <= day).sort((a, b) => a.day.localeCompare(b.day))));
            }
            const daysLeft = change !== null && change < 0 ? freeBytes / (-change / 7) : Infinity;
            if (freeBytes < 15 * GB || daysLeft <= 14)
                await alert(`watch_disk:${day}`, `Disk free: ${(freeBytes / GB).toFixed(1)} GB.${daysLeft <= 14 ? ` Full in about ${Math.ceil(daysLeft)} days at the 7-day rate.` : ''}`, Infinity);
        });
        await check('integrity', async () => {
            const raw = getBotState('database_quick_check');
            if (!raw || getBotState('owner_watch:integrity_result') === raw) return;
            const result = JSON.parse(raw) as {result: string; checkedAt: string};
            if (result.result !== 'ok' && await alert('watch_integrity', `Database quick_check failed (${result.checkedAt}): ${result.result}`, 0))
                setBotState('owner_watch:integrity_result', raw);
        });
        await check('spend', async () => {
            const configured = Number(process.env.OWNER_DAILY_SPEND_USD ?? 10);
            const limit = Number.isFinite(configured) && configured >= 0 ? configured : 10;
            const spend = getDashboardSpend(1, now).global.cost_usd;
            if (spend > limit)
                await alert(`watch_spend:${day}`, `Today's AI spend is $${spend.toFixed(2)}, over the $${limit.toFixed(2)} limit.`, Infinity);
        });
        await check('errors', async () => {
            const rows = readOwnerEvents(now - HOUR, now).filter(row => row.level === 'error');
            if (rows.length <= 20) return;
            const counts = new Map<string, number>();
            for (const row of rows) counts.set(row.type, (counts.get(row.type) ?? 0) + 1);
            const top = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3);
            await alert('watch_errors', `${rows.length} errors in the last hour. Top types: ${top.map(([type, count]) => `${type}: ${count}`).join(', ')}.`, HOUR);
        });
        await check('history', async () => {
            for (const user of getDashboardHistory().users) await check(`history:${user.userId}`, async () => {
                const key = `owner_watch:history:${user.userId}`;
                const old = getBotState(key);
                if (old !== null && user.userRows < Number(old) && user.rows < 4900) {
                    const sent = await alert(`watch_history:${user.userId}:${day}`, `History loss for user ${user.userId}: user messages fell from ${old} to ${user.userRows} (${user.rows} total rows).`, Infinity);
                    if (!sent) return;
                }
                setBotState(key, String(user.userRows));
            });
        });
    } finally { running = false; }
}
