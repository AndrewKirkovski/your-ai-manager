import {DateTime} from 'luxon';

export const WARSAW = 'Europe/Warsaw';

/** SQL hours are UTC. Convert before choosing a calendar day, including DST. */
export function warsawDay(value: string | Date | number): string {
    const date = typeof value === 'string' ? DateTime.fromISO(value, {zone: 'UTC'})
        : typeof value === 'number' ? DateTime.fromMillis(value) : DateTime.fromJSDate(value);
    return date.setZone(WARSAW).toISODate()!;
}

export function dashboardWindow(days: number, now = Date.now()): {from: Date; to: Date; days: string[]} {
    const today = DateTime.fromMillis(now).setZone(WARSAW).startOf('day');
    const start = today.minus({days: days - 1});
    return {from: start.toJSDate(), to: new Date(now),
        days: Array.from({length: days}, (_, i) => start.plus({days: i}).toISODate()!)};
}
