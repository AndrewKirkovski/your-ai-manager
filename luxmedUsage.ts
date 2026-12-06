import type Database from 'better-sqlite3';
import db from './database';

export function usageEndpoint(method: string, path: string): string {
    return `${method} ${path.split('?')[0].replace(/^\/api\/v1/, '')
        .replace(/(\/accounts\/)[^/]+/g, '$1:id')
        .replace(/(\/booking-attempts\/)(?!v4(?:\/|$))[^/]+/g, '$1:id')
        .replace(/(\/(?:visits|monitorings|cancellation-receipts)\/)(\d+)/g, '$1:id')}`;
}

export class LuxmedUsage {
    private hour: string | null = null;
    constructor(private db: Database.Database) { }
    flush(now = Date.now()): void {
        const hour = new Date(now).toISOString().slice(0, 13);
        if (this.hour && hour <= this.hour) return;
        if (this.hour && this.hour !== hour) {
            const rows = this.db.prepare(`SELECT endpoint,SUM(calls) AS calls,SUM(errors) AS errors,SUM(total_ms) AS total_ms
                FROM luxmed_api_usage WHERE hour=? GROUP BY endpoint`).all(this.hour);
            for (const row of rows) console.log('[LuxMed API] Hourly usage', { hour: this.hour, ...row as object });
        }
        this.hour = hour;
    }
    record(method: string, path: string, failed: boolean, durationMs: number, now = Date.now()): void {
        this.flush(now);
        const accountId = Number(/\/accounts\/(\d+)(?:\/|$)/.exec(path)?.[1] || 0);
        this.db.prepare(`INSERT INTO luxmed_api_usage(hour,endpoint,account_id,calls,errors,total_ms) VALUES (?,?,?,1,?,?)
            ON CONFLICT(hour,endpoint,account_id) DO UPDATE SET calls=calls+1,errors=errors+excluded.errors,total_ms=total_ms+excluded.total_ms`)
            .run(new Date(now).toISOString().slice(0, 13), usageEndpoint(method, path), accountId, failed ? 1 : 0, Math.max(0, Math.round(durationMs)));
    }
    prune(now = Date.now()): void {
        this.db.prepare('DELETE FROM luxmed_api_usage WHERE hour<?').run(new Date(now - 14 * 86400000).toISOString().slice(0, 13));
    }
}

export const luxmedUsage = new LuxmedUsage(db);
