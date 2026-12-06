import {Router} from 'express';
import {getProviderHealth} from './providerHealth';
import {luxmedHealthCheck} from './luxmedAdapter';
import {getBotState, getPollingErrorCount, setProactiveSilence} from './userStore';
import {getDashboardSpend, getDashboardReminders, getDashboardUsers, getDashboardHistory, getDashboardEvents, getDiskSpace, getDatabaseSize} from './dashboardStore';

export type DashboardOptions = {now?: () => number; sidecarHealth?: () => Promise<boolean>};

export function createDashboardRouter(options: DashboardOptions = {}) {
    const router = Router();
    const now = options.now ?? Date.now;
    const days = (value: unknown, fallback: number) => Math.min(365, Math.max(1, Number.parseInt(String(value), 10) || fallback));
    router.get('/health', async (_req, res) => {
        const checkedAt = new Date(now()).toISOString();
        const started = Date.now();
        const reachable = await (options.sidecarHealth ?? luxmedHealthCheck)().catch(() => false);
        const latencyMs = Date.now() - started;
        let disk: {freeBytes: number | null; totalBytes: number | null; error?: string} = {freeBytes: null, totalBytes: null};
        let database: {bytes: number | null; error?: string} = {bytes: null};
        try {
            disk = await getDiskSpace();
        } catch { disk.error = 'Disk space unavailable'; }
        try { database.bytes = await getDatabaseSize(); }
        catch { database.error = 'Database size unavailable'; }
        const integrity = getBotState('database_quick_check');
        res.json({checkedAt, provider: getProviderHealth(), telegram: {
            lastUpdateAt: getBotState('telegram_last_update'), pollingErrorsLastHour: getPollingErrorCount(now()),
        }, luxmed: {reachable, latencyMs}, disk, database,
        integrity: integrity ? JSON.parse(integrity) : null});
    });
    router.get('/spend', (req, res) => res.json(getDashboardSpend(days(req.query.days, 30), now())));
    router.get('/reminders', (req, res) => res.json(getDashboardReminders(days(req.query.days, 14), now())));
    router.get('/users', (_req, res) => res.json({users: getDashboardUsers()}));
    router.post('/users/:id/resume', (req, res) => {
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({error: 'Invalid user id'});
        if (!getDashboardUsers().some(user => user.userId === id)) return res.status(404).json({error: 'User not found'});
        setProactiveSilence(id, false, '/resume');
        res.json({ok: true});
    });
    router.get('/history', (_req, res) => res.json(getDashboardHistory()));
    router.get('/events', (req, res) => {
        const integer = (value: unknown) => typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
        const beforeId = integer(req.query.before_id), userId = integer(req.query.user_id);
        if ((req.query.before_id !== undefined && req.query.before_id !== '' && (beforeId === undefined || beforeId <= 0))
            || (req.query.user_id !== undefined && req.query.user_id !== '' && userId === undefined)
            || (req.query.level !== undefined && req.query.level !== '' && !['info', 'warn', 'error'].includes(String(req.query.level)))) {
            return res.status(400).json({error: 'Invalid event filter'});
        }
        const limit = Math.min(100, days(req.query.limit, 100));
        const events = getDashboardEvents({beforeId, userId, limit,
            type: typeof req.query.type === 'string' ? req.query.type : undefined,
            level: typeof req.query.level === 'string' ? req.query.level : undefined});
        res.json({events, nextBeforeId: events.length === limit ? events.at(-1)!.id : null});
    });
    return router;
}
