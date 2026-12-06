import { CronExpressionParser } from 'cron-parser';
import { DateTime } from 'luxon';
import { fireRoutineSlot, cancelInactiveRoutineTasksOnce } from './userStore';
import type { Routine, Task } from './userStore';
import { proactiveBlock } from './deliveryPolicy';
import { recordEvent } from './eventLog';
import { textify } from './telegramFormat';

const TZ = 'Europe/Warsaw';
const WEEK_MS = 7 * 86400000;

/** Base spacing for enabled backoff over the next seven local calendar days. */
export function routineBaseInterval(cron: string, slot: Date): number | null {
    if (process.env.ROUTINE_BACKOFF !== 'on') return null;
    const start = DateTime.fromJSDate(slot, { zone: TZ });
    const end = start.plus({ days: 7 });
    const iterator = CronExpressionParser.parse(cron, { tz: TZ, currentDate: slot });
    const fields = iterator.fields;
    // Unrestricted days repeat exactly over a week without a clock change.
    // Count the parser's expanded fields instead of walking up to 604800 slots.
    if (fields.dayOfMonth.isWildcard && fields.dayOfWeek.isWildcard && fields.month.isWildcard
        && start.offset === end.offset) {
        return WEEK_MS / (7 * fields.hour.values.length * fields.minute.values.length * fields.second.values.length);
    }
    let count = 0;
    while (iterator.next().getTime() <= end.toMillis()) count++;
    return count ? WEEK_MS / count : null;
}

export function fireDueRoutine(userId: number, routine: Routine, now: Date): Task | null {
    if (!routine.isActive) return null;
    // Include slots anywhere in this minute and claim one shared minute value.
    const minute = Math.floor(now.getTime() / 60000) * 60000;
    const latestSlot = CronExpressionParser.parse(routine.cron, {
        tz: TZ, currentDate: new Date(minute + 60000),
    }).prev().toDate();
    if (latestSlot.getTime() < minute) return null;
    const slot = new Date(minute);
    return fireRoutineSlot(userId, routine.id, slot, now, {
        baseInterval: () => routineBaseInterval(routine.cron, slot),
        blocked: !!proactiveBlock(userId), taskName: textify(routine.name),
    });
}

export function migrateInactiveRoutineTasks(): void {
    const count = cancelInactiveRoutineTasksOnce();
    if (count !== null) recordEvent('routine_inactive_cleanup', 'info', { data: { count } });
}
