import db from './database';
import {warsawDay} from './warsawDay';
import { smartStore } from './luxmedSmartStore';
import {DateTime} from 'luxon';
import { validBookingTimeRange } from './luxmedAvailability';
import {estimateCacheCostUsd, estimateCostUsd, pricingFor} from './pricing';

// Generate shorter IDs (8 characters)
function generateShortId(): string {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let result = '';
    for (let i = 0; i < 8; i++) {
        result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
}

export {generateShortId};

export function getBotState(key: string): string | null {
    return (db.prepare('SELECT value FROM bot_state WHERE key=?').get(key) as { value: string } | undefined)?.value ?? null;
}

export function setBotState(key: string, value: string): void {
    db.prepare(`INSERT INTO bot_state(key,value,updated_at) VALUES (?,?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
        .run(key, value, new Date(Date.now()).toISOString());
}

/** Tasks whose reminder cannot run during a provider outage. */
export function getHeldProviderTasks(now: number): { userId: number; id: string; name: string; dueAt: string | null }[] {
    return db.prepare(`SELECT user_id AS userId, id, name, due_at AS dueAt FROM tasks
        WHERE (status='pending' AND ping_at<=?) OR status='needs_replanning' ORDER BY due_at, ping_at`)
        .all(new Date(now).toISOString()) as { userId: number; id: string; name: string; dueAt: string | null }[];
}

export function isUserUnreachable(userId: number): boolean {
    return !!(db.prepare('SELECT unreachable_at FROM users WHERE user_id=?').get(userId) as { unreachable_at: string | null } | undefined)?.unreachable_at;
}

/** Returns true only for the first failure after the user was reachable. */
export function setUserUnreachable(userId: number, reason: string): boolean {
    return db.transaction(() => {
        return db.prepare(`UPDATE users SET unreachable_at=?,unreachable_reason=?
            WHERE user_id=? AND unreachable_at IS NULL`).run(new Date(Date.now()).toISOString(), reason, userId).changes === 1;
    })();
}

export function markReachable(userId: number): void {
    db.prepare('UPDATE users SET unreachable_at=NULL,unreachable_reason=NULL WHERE user_id=?').run(userId);
}

export function noteInbound(userId: number): void {
    db.transaction(() => {
        db.prepare('UPDATE users SET unreachable_at=NULL,unreachable_reason=NULL,last_inbound_at=? WHERE user_id=?')
            .run(new Date(Date.now()).toISOString(), userId);
        db.prepare('UPDATE tasks SET unanswered_pings=0 WHERE user_id=?').run(userId);
        db.prepare('UPDATE routines SET unanswered_streak=0,backoff_until=NULL,last_delivered_at=NULL WHERE user_id=?').run(userId);
    })();
}

export function insertBotEvent(ts: string, type: string, level: string, userId: number | undefined, ref: string | undefined, data: string | null): void {
    db.prepare('INSERT INTO bot_events(ts,type,level,user_id,ref,data) VALUES (?,?,?,?,?,?)')
        .run(ts, type, level, userId ?? null, ref ?? null, data);
}

export function recentPollingEvent(since: string): { id: number; data: string } | undefined {
    return db.prepare("SELECT id,data FROM bot_events WHERE type='polling_error' AND ts>? ORDER BY id DESC LIMIT 1")
        .get(since) as { id: number; data: string } | undefined;
}

export function updateBotEventData(id: number, data: string): void {
    db.prepare('UPDATE bot_events SET data=? WHERE id=?').run(data, id);
}

export function pruneBotEvents(now = Date.now()): number {
    return db.prepare("DELETE FROM bot_events WHERE ts<? OR (type='ai_call' AND ts<?)")
        .run(new Date(now - 90 * 86400000).toISOString(), new Date(now - 30 * 86400000).toISOString()).changes;
}

export type MessageHistory = {
    id: number;
    role: 'user' | 'assistant';
    content: string;
    timestamp: Date;
};

export type AnnoyanceLevel = 'low' | 'med' | 'high';

export type Routine = {
    id: string;
    name: string;
    cron: string;
    defaultAnnoyance: AnnoyanceLevel;
    requiresAction: boolean;
    isActive: boolean;
    lastFiredAt?: Date;
    lastSentSlot?: Date;
    lastDeliveredAt?: Date;
    backoffUntil?: Date;
    unansweredStreak?: number;
    stats: { completed: number; failed: number };
    createdAt: Date;
};

export type TaskStatus = 'pending' | 'completed' | 'failed' | 'needs_replanning' | 'cancelled';
export type Task = {
    id: string;
    name: string;
    routineId?: string;
    dueAt?: Date;
    requiresAction: boolean;
    status: TaskStatus;
    annoyance: AnnoyanceLevel;
    pingAt: Date;
    postponeCount: number;
    undeliveredCount?: number;
    unansweredPings?: number;
    closedReason?: string;
    createdAt: Date;
};

export type UserData = {
    userId: number;
    chatId?: number;
    preferences: {
        goal: string;
        timezone?: string;
    };
    routines: Routine[];
    tasks: Task[];
    memory: Record<string, string>;
    messageHistory: MessageHistory[];
};

// ============== SQLite ROW TYPES ==============

interface UserRow {
    user_id: number;
    chat_id: number | null;
    goal: string;
    timezone: string | null;
}

interface RoutineRow {
    id: string;
    user_id: number;
    name: string;
    cron: string;
    default_annoyance: string;
    requires_action: number;
    is_active: number;
    is_deleted: number;
    last_fired_at: string | null;
    last_sent_slot: string | null;
    last_delivered_at: string | null;
    backoff_until: string | null;
    unanswered_streak: number;
    stats_completed: number;
    stats_failed: number;
    created_at: string;
}

interface TaskRow {
    id: string;
    user_id: number;
    name: string;
    routine_id: string | null;
    due_at: string | null;
    requires_action: number;
    status: string;
    annoyance: string;
    ping_at: string;
    postpone_count: number;
    undelivered_count: number;
    unanswered_pings: number;
    closed_reason: string | null;
    created_at: string;
}

interface MessageRow {
    id: number;
    user_id: number;
    role: string;
    content: string;
    timestamp: string;
}

interface MemoryRow {
    key: string;
    value: string;
    first_recorded_at: string;
    updated_at: string;
}

export type MemoryRecord = {
    value: string;
    firstRecordedAt: Date;
    updatedAt: Date;
};

interface CountRow {
    count: number;
}

interface ImageRow {
    id: number;
    user_id: number;
    file_id: string;
    caption: string | null;
    description: string | null;
    timestamp: string;
}

interface StickerCacheRow {
    cache_key: string;
    kind: string;
    emojis: string;
    set_name: string | null;
    description: string;
    short_tag: string;
    file_id: string | null;
    analyzed_at: string;
    updated_at: string;
    user_corrected: number;
    used_count: number;
}

interface StatRow {
    id: number;
    user_id: number;
    name: string;
    value: number;
    unit: string | null;
    note: string | null;
    timestamp: string;
    model: string | null;
}

interface StatNameRow {
    name: string;
    unit: string | null;
}

interface TodayStatRow {
    name: string;
    total: number;
    count: number;
    unit: string | null;
}

// ============== ROW MAPPERS ==============

function rowToRoutine(row: RoutineRow): Routine {
    return {
        id: row.id,
        name: row.name,
        cron: row.cron,
        defaultAnnoyance: row.default_annoyance as AnnoyanceLevel,
        requiresAction: !!row.requires_action,
        isActive: !!row.is_active,
        lastFiredAt: row.last_fired_at ? new Date(row.last_fired_at) : undefined,
        lastSentSlot: row.last_sent_slot ? new Date(row.last_sent_slot) : undefined,
        lastDeliveredAt: row.last_delivered_at ? new Date(row.last_delivered_at) : undefined,
        backoffUntil: row.backoff_until ? new Date(row.backoff_until) : undefined,
        unansweredStreak: row.unanswered_streak,
        stats: { completed: row.stats_completed, failed: row.stats_failed },
        createdAt: new Date(row.created_at),
    };
}

function rowToTask(row: TaskRow): Task {
    return {
        id: row.id,
        name: row.name,
        routineId: row.routine_id ?? undefined,
        dueAt: row.due_at ? new Date(row.due_at) : undefined,
        requiresAction: !!row.requires_action,
        status: row.status as TaskStatus,
        annoyance: row.annoyance as AnnoyanceLevel,
        pingAt: new Date(row.ping_at),
        postponeCount: row.postpone_count,
        undeliveredCount: row.undelivered_count,
        unansweredPings: row.unanswered_pings,
        closedReason: row.closed_reason ?? undefined,
        createdAt: new Date(row.created_at),
    };
}

function rowToMessage(row: MessageRow): MessageHistory {
    return {
        id: row.id,
        role: row.role as 'user' | 'assistant',
        content: row.content,
        timestamp: new Date(row.timestamp),
    };
}

// ============== PREPARED STATEMENTS (typed via generics) ==============

const stmts = {
    // Users
    getUser: db.prepare<[number], UserRow>('SELECT * FROM users WHERE user_id = ?'),
    upsertUser: db.prepare(`
        INSERT INTO users (user_id, chat_id, goal, timezone)
        VALUES (@user_id, @chat_id, @goal, @timezone)
        ON CONFLICT(user_id) DO UPDATE SET
            chat_id = COALESCE(@chat_id, chat_id),
            goal = @goal,
            timezone = @timezone
    `),
    // user_id=0 is the synthetic system user used as the FK target for global
    // stat_entries aggregation rows. Hide it from normal iterations (cron, web admin)
    // so it never gets treated as a real user. Token-usage queries that need it
    // explicitly read from user_id=0 directly via getTokenUsageStats(scope='global').
    getAllUsers: db.prepare<[], UserRow>('SELECT * FROM users WHERE user_id != 0'),

    // Routines (is_deleted=0 filter on reads, soft delete on remove)
    getRoutinesByUser: db.prepare<[number], RoutineRow>('SELECT * FROM routines WHERE user_id = ? AND is_deleted = 0'),
    getRoutineById: db.prepare<[string, number], RoutineRow>('SELECT * FROM routines WHERE id = ? AND user_id = ? AND is_deleted = 0'),
    // Lookup including deleted — for FK integrity (task completion/failure updates routine stats)
    getRoutineByIdIncludeDeleted: db.prepare<[string, number], RoutineRow>('SELECT * FROM routines WHERE id = ? AND user_id = ?'),
    insertRoutine: db.prepare(`
        INSERT INTO routines (id, user_id, name, cron, default_annoyance, requires_action, is_active, stats_completed, stats_failed, created_at)
        VALUES (@id, @user_id, @name, @cron, @default_annoyance, @requires_action, @is_active, @stats_completed, @stats_failed, @created_at)
    `),
    updateRoutine: db.prepare(`
        UPDATE routines SET name=@name, cron=@cron, default_annoyance=@default_annoyance,
        requires_action=@requires_action, is_active=@is_active,
        stats_completed=@stats_completed, stats_failed=@stats_failed
        WHERE id=@id AND user_id=@user_id
    `),
    softDeleteRoutine: db.prepare('UPDATE routines SET is_deleted = 1, is_active = 0 WHERE id = ? AND user_id = ?'),

    // Tasks
    getTasksByUser: db.prepare<[number], TaskRow>('SELECT * FROM tasks WHERE user_id = ?'),
    getTaskById: db.prepare<[string, number], TaskRow>('SELECT * FROM tasks WHERE id = ? AND user_id = ?'),
    insertTask: db.prepare(`
        INSERT INTO tasks (id, user_id, name, routine_id, due_at, requires_action, status, annoyance, ping_at, postpone_count, created_at, undelivered_count, unanswered_pings, closed_reason)
        VALUES (@id, @user_id, @name, @routine_id, @due_at, @requires_action, @status, @annoyance, @ping_at, @postpone_count, @created_at, @undelivered_count, @unanswered_pings, @closed_reason)
    `),
    updateTask: db.prepare(`
        UPDATE tasks SET name=@name, routine_id=@routine_id, due_at=@due_at,
        requires_action=@requires_action, status=@status, annoyance=@annoyance,
        ping_at=@ping_at, postpone_count=@postpone_count,
        undelivered_count=@undelivered_count, unanswered_pings=@unanswered_pings, closed_reason=@closed_reason
        WHERE id=@id AND user_id=@user_id
    `),
    deleteTask: db.prepare('DELETE FROM tasks WHERE id = ? AND user_id = ?'),
    // Only terminal rows are eligible for deletion: a pending task is a live
    // scheduled reminder, and needs_replanning is a reminder IN FLIGHT (the
    // tick marks it, then an AI call processes it) — deleting either silently
    // drops a reminder the user never got, and nothing re-surfaces it.
    cleanupOldTasks: db.prepare(`DELETE FROM tasks WHERE user_id = ? AND status IN ('completed', 'failed', 'cancelled')
        AND id NOT IN (SELECT id FROM tasks WHERE user_id = ? ORDER BY created_at DESC LIMIT ?)`),

    // Memory
    getMemoryByUser: db.prepare<[number], MemoryRow>('SELECT key, value, first_recorded_at, updated_at FROM memory WHERE user_id = ?'),
    getMemoryByKey: db.prepare<[number, string], MemoryRow>('SELECT key, value, first_recorded_at, updated_at FROM memory WHERE user_id = ? AND key = ?'),
    upsertMemory: db.prepare(`
        INSERT INTO memory (user_id, key, value, first_recorded_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `),
    deleteMemory: db.prepare('DELETE FROM memory WHERE user_id = ? AND key = ?'),

    // Message History
    getRecentMessages: db.prepare<[number, number], MessageRow>('SELECT * FROM message_history WHERE user_id = ? ORDER BY id DESC LIMIT ?'),
    getUserMessagesSince: db.prepare<[number, string, number], MessageRow>(`SELECT * FROM message_history WHERE user_id = ? AND role = 'user' AND timestamp > ? ORDER BY id DESC LIMIT ?`),
    countUserMessagesSince: db.prepare<[number, string], CountRow>(`SELECT COUNT(*) as count FROM message_history WHERE user_id = ? AND role = 'user' AND timestamp > ?`),
    getAllMessages: db.prepare<[number], MessageRow>('SELECT * FROM message_history WHERE user_id = ? ORDER BY id ASC'),
    insertMessage: db.prepare('INSERT INTO message_history (user_id, role, content, timestamp) VALUES (?, ?, ?, ?)'),
    countMessages: db.prepare<[number], CountRow>('SELECT COUNT(*) as count FROM message_history WHERE user_id = ?'),
    deleteOldMessages: db.prepare('DELETE FROM message_history WHERE user_id = ? AND id NOT IN (SELECT id FROM message_history WHERE user_id = ? ORDER BY id DESC LIMIT ?)'),
    updateMessageContent: db.prepare('UPDATE message_history SET content = ? WHERE id = ? AND user_id = ?'),
    deleteMessageRange: db.prepare('DELETE FROM message_history WHERE user_id = ? AND id BETWEEN ? AND ?'),

    // Image Cache
    insertImage: db.prepare('INSERT INTO image_cache (user_id, file_id, caption, description, timestamp) VALUES (?, ?, ?, ?, ?)'),
    getRecentImages: db.prepare<[number, number], ImageRow>('SELECT * FROM image_cache WHERE user_id = ? ORDER BY id DESC LIMIT ?'),
    pruneImages: db.prepare('DELETE FROM image_cache WHERE user_id = ? AND id NOT IN (SELECT id FROM image_cache WHERE user_id = ? ORDER BY id DESC LIMIT ?)'),

    // Sticker / Custom Emoji Cache (global, keyed by file_unique_id or custom_emoji_id)
    getStickerCache: db.prepare<[string], StickerCacheRow>('SELECT * FROM sticker_cache WHERE cache_key = ?'),
    upsertStickerCache: db.prepare(`
        INSERT INTO sticker_cache (cache_key, kind, emojis, set_name, description, short_tag, file_id, analyzed_at, updated_at, user_corrected)
        VALUES (@cache_key, @kind, @emojis, @set_name, @description, @short_tag, @file_id, @analyzed_at, @updated_at, @user_corrected)
        ON CONFLICT(cache_key) DO UPDATE SET
            kind = excluded.kind,
            emojis = excluded.emojis,
            set_name = COALESCE(excluded.set_name, set_name),
            description = excluded.description,
            short_tag = CASE WHEN excluded.short_tag != '' THEN excluded.short_tag ELSE short_tag END,
            file_id = COALESCE(excluded.file_id, file_id),
            updated_at = excluded.updated_at,
            user_corrected = excluded.user_corrected
    `),
    deleteStickerCache: db.prepare('DELETE FROM sticker_cache WHERE cache_key = ?'),
    refreshStickerCacheFileId: db.prepare('UPDATE sticker_cache SET file_id = ? WHERE cache_key = ?'),
    bumpStickerUsedCount: db.prepare('UPDATE sticker_cache SET used_count = used_count + 1 WHERE cache_key = ?'),
    setStickerShortTag: db.prepare('UPDATE sticker_cache SET short_tag = ? WHERE cache_key = ?'),
    getStickerCacheByIds: db.prepare<[string], StickerCacheRow>('SELECT * FROM sticker_cache WHERE cache_key = ?'),

    // Stat Entries
    insertStat: db.prepare('INSERT INTO stat_entries (user_id, name, value, unit, note, timestamp, model) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    getStatEntries: db.prepare<[number, string, string, string], StatRow>('SELECT * FROM stat_entries WHERE user_id = ? AND name = ? AND timestamp >= ? AND timestamp <= ? ORDER BY timestamp DESC'),
    getStatById: db.prepare<[number, number], StatRow>('SELECT * FROM stat_entries WHERE user_id = ? AND id = ?'),
    getStatNames: db.prepare<[number], StatNameRow>('SELECT DISTINCT name, unit FROM stat_entries WHERE user_id = ?'),
    getLatestStat: db.prepare<[number, string], StatRow>('SELECT * FROM stat_entries WHERE user_id = ? AND name = ? ORDER BY timestamp DESC, id DESC LIMIT 1'),
    countStatEntries: db.prepare<[number, string], CountRow>('SELECT COUNT(*) as count FROM stat_entries WHERE user_id = ? AND name = ?'),
    getTodayStats: db.prepare<[number, string], TodayStatRow>('SELECT name, SUM(value) as total, COUNT(*) as count, unit FROM stat_entries WHERE user_id = ? AND timestamp >= ? GROUP BY name'),
    deleteStatById: db.prepare('DELETE FROM stat_entries WHERE user_id = ? AND id = ?'),
    deleteStatRange: db.prepare('DELETE FROM stat_entries WHERE user_id = ? AND name = ? AND timestamp >= ? AND timestamp <= ?'),

    // LuxMed Accounts
    getLuxmedAccount: db.prepare<[number], { user_id: number; account_id: number; username: string; created_at: string }>('SELECT * FROM luxmed_accounts WHERE user_id = ?'),
    upsertLuxmedAccount: db.prepare('INSERT INTO luxmed_accounts (user_id, account_id, username, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET account_id = excluded.account_id, username = excluded.username'),

    // LuxMed Preferences
    getLuxmedPrefs: db.prepare<[number], { user_id: number; default_city_id: number | null; default_city_name: string | null; preferred_time_from: string | null; preferred_time_to: string | null; home_lat: number | null; home_lng: number | null; max_transit_minutes: number | null }>('SELECT * FROM luxmed_preferences WHERE user_id = ?'),
    upsertLuxmedPrefs: db.prepare(`
        INSERT INTO luxmed_preferences (user_id, default_city_id, default_city_name, preferred_time_from, preferred_time_to, home_lat, home_lng, max_transit_minutes)
        VALUES (@user_id, @default_city_id, @default_city_name, @preferred_time_from, @preferred_time_to, @home_lat, @home_lng, COALESCE(@max_transit_minutes, 30))
        ON CONFLICT(user_id) DO UPDATE SET
            default_city_id = COALESCE(@default_city_id, default_city_id),
            default_city_name = COALESCE(@default_city_name, default_city_name),
            preferred_time_from = COALESCE(@preferred_time_from, preferred_time_from),
            preferred_time_to = COALESCE(@preferred_time_to, preferred_time_to),
            home_lat = COALESCE(@home_lat, home_lat),
            home_lng = COALESCE(@home_lng, home_lng),
            max_transit_minutes = COALESCE(@max_transit_minutes, max_transit_minutes)
    `),

    // LuxMed Monitorings
    insertLuxmedMonitoring: db.prepare(`
        INSERT INTO luxmed_monitorings (id, user_id, account_id, service_id, service_name, city_id, city_name, clinic_ids, doctor_ids, english_only, date_from, date_to, time_from, time_to, autobook, rebook_if_exists, max_transit_minutes, active, created_at)
        VALUES (@id, @user_id, @account_id, @service_id, @service_name, @city_id, @city_name, @clinic_ids, @doctor_ids, @english_only, @date_from, @date_to, @time_from, @time_to, @autobook, @rebook_if_exists, @max_transit_minutes, 1, @created_at)
    `),
    getActiveLuxmedMonitorings: db.prepare<[], { id: string; user_id: number; account_id: number; service_id: number; service_name: string; city_id: number; city_name: string; clinic_ids: string | null; doctor_ids: string | null; english_only: number; date_from: string; date_to: string; time_from: string; time_to: string; autobook: number; smart_autobook: number | null; rebook_if_exists: number; max_transit_minutes: number | null; last_check: string | null; created_at: string }>('SELECT m.*,s.desired_autobook AS smart_autobook FROM luxmed_monitorings m LEFT JOIN luxmed_smart_monitors s ON s.monitoring_id=m.id WHERE m.active = 1'),
    getActiveLuxmedMonitoringsByUser: db.prepare<[number], { id: string; user_id: number; account_id: number; service_id: number; service_name: string; city_id: number; city_name: string; clinic_ids: string | null; doctor_ids: string | null; english_only: number; date_from: string; date_to: string; time_from: string; time_to: string; autobook: number; smart_autobook: number | null; rebook_if_exists: number; max_transit_minutes: number | null; last_check: string | null; created_at: string }>('SELECT m.*,s.desired_autobook AS smart_autobook FROM luxmed_monitorings m LEFT JOIN luxmed_smart_monitors s ON s.monitoring_id=m.id WHERE m.active = 1 AND m.user_id = ?'),
    deactivateLuxmedMonitoring: db.prepare('UPDATE luxmed_monitorings SET active = 0 WHERE id = ? AND user_id = ?'),
    updateLuxmedMonitoringLastCheck: db.prepare('UPDATE luxmed_monitorings SET last_check = ? WHERE id = ?'),

    // User Addresses
    upsertAddress: db.prepare(`INSERT INTO user_addresses (user_id, label, address, lat, lng, created_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, label) DO UPDATE SET address = excluded.address, lat = excluded.lat, lng = excluded.lng, created_at = excluded.created_at`),
    getAddressByLabel: db.prepare<[number, string], { id: number; user_id: number; label: string; address: string; lat: number; lng: number }>('SELECT * FROM user_addresses WHERE user_id = ? AND label = ?'),
    getAddressesByUser: db.prepare<[number], { id: number; label: string; address: string; lat: number; lng: number }>('SELECT id, label, address, lat, lng FROM user_addresses WHERE user_id = ?'),
    deleteAddress: db.prepare('DELETE FROM user_addresses WHERE user_id = ? AND label = ?'),
    clearLuxmedHomeCoordinates: db.prepare('UPDATE luxmed_preferences SET home_lat = NULL, home_lng = NULL WHERE user_id = ?'),

    // LuxMed Clinics
    upsertClinic: db.prepare(`INSERT INTO luxmed_clinics_by_city (name, address, lat, lng, city_id, geocoded_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(name, city_id) DO UPDATE SET address = excluded.address, lat = excluded.lat, lng = excluded.lng, geocoded_at = excluded.geocoded_at`),
    getClinic: db.prepare<[number], { id: number; name: string; address: string | null; lat: number | null; lng: number | null }>('SELECT * FROM luxmed_clinics_by_city WHERE id = ?'),
    getClinicsByCity: db.prepare<[number], { id: number; name: string; address: string | null; lat: number | null; lng: number | null }>('SELECT * FROM luxmed_clinics_by_city WHERE city_id = ?'),
    getClinicByName: db.prepare<[string], { id: number; name: string; address: string | null; lat: number | null; lng: number | null }>('SELECT * FROM luxmed_clinics_by_city WHERE name = ?'),
    getClinicByNameAndCity: db.prepare<[string, number], { id: number; name: string; address: string | null; lat: number | null; lng: number | null }>('SELECT * FROM luxmed_clinics_by_city WHERE name = ? AND city_id = ?'),
};

// ============== USER FUNCTIONS ==============

function assembleUser(userRow: UserRow): UserData {
    const userId = userRow.user_id;
    const routines = stmts.getRoutinesByUser.all(userId).map(rowToRoutine);
    const tasks = stmts.getTasksByUser.all(userId).map(rowToTask);

    const memoryRows = stmts.getMemoryByUser.all(userId);
    const memory: Record<string, string> = {};
    for (const row of memoryRows) {
        memory[row.key] = row.value;
    }

    const messageRows = stmts.getAllMessages.all(userId);
    const messageHistory = messageRows.map(rowToMessage);

    return {
        userId: userRow.user_id,
        chatId: userRow.chat_id ?? undefined,
        preferences: {
            goal: userRow.goal || '',
            timezone: userRow.timezone ?? undefined,
        },
        routines,
        tasks,
        memory,
        messageHistory,
    };
}

export async function getUser(userId: number): Promise<UserData | undefined> {
    const row = stmts.getUser.get(userId);
    if (!row) return undefined;
    return assembleUser(row);
}

export async function setUser(user: UserData): Promise<void> {
    stmts.upsertUser.run({
        user_id: user.userId,
        chat_id: user.chatId ?? null,
        goal: user.preferences.goal || '',
        timezone: user.preferences.timezone ?? null,
    });
}

export async function getAllUsers(): Promise<UserData[]> {
    return stmts.getAllUsers.all().map(assembleUser);
}

// ============== MESSAGE HISTORY ==============

const MAX_MESSAGES = 5000;

const addMessageTxn = db.transaction((userId: number, role: 'user' | 'assistant', content: string, ts: string) => {
    const result = stmts.insertMessage.run(userId, role, content, ts);
    const { count } = stmts.countMessages.get(userId)!;
    if (count > MAX_MESSAGES) {
        stmts.deleteOldMessages.run(userId, userId, MAX_MESSAGES);
    }
    return Number(result.lastInsertRowid);
});

export async function addMessageToHistory(userId: number, role: 'user' | 'assistant', content: string): Promise<number> {
    // Atomic insert + count + prune so concurrent cron/message calls can't
    // observe a stale count between insert and delete.
    return addMessageTxn(userId, role, content, new Date().toISOString());
}

export async function getUserMessageHistory(userId: number): Promise<MessageHistory[]> {
    return stmts.getAllMessages.all(userId).map(rowToMessage);
}

export async function getRecentMessageHistory(userId: number, limit: number): Promise<MessageHistory[]> {
    // Reverse because query is ORDER BY id DESC, but we want chronological
    return stmts.getRecentMessages.all(userId, limit).map(rowToMessage).reverse();
}

/** Count user-role messages strictly newer than the given ISO timestamp. */
export async function countUserMessagesSince(userId: number, sinceIso: string): Promise<number> {
    return stmts.countUserMessagesSince.get(userId, sinceIso)?.count ?? 0;
}

/** Fetch user-role messages strictly newer than the given ISO timestamp, chronological order. */
export async function getUserMessagesSince(userId: number, sinceIso: string, limit: number): Promise<MessageHistory[]> {
    return stmts.getUserMessagesSince.all(userId, sinceIso, limit).map(rowToMessage).reverse();
}

// History compaction helpers
export async function getMessageHistoryWithIds(userId: number): Promise<MessageHistory[]> {
    return stmts.getAllMessages.all(userId).map(rowToMessage);
}

export function compactMessages(userId: number, startId: number, endId: number, compactedContent: string, _timestamp: Date): void {
    // Keep the first message's row (preserves ID ordering), update its content,
    // then delete the rest of the run. This avoids creating a new high-ID row
    // that would break ORDER BY id DESC queries.
    // Compaction only ever rewrites the bot's own rows. Checked here as well as in the
    // caller, because a wrong range deletes history and nothing can bring it back.
    const userRows = db.prepare<[number, number, number], CountRow>(
        `SELECT COUNT(*) as count FROM message_history WHERE user_id = ? AND id >= ? AND id <= ? AND role != 'assistant'`
    ).get(userId, startId, endId)?.count ?? 0;
    if (userRows > 0) {
        throw new Error(`Refusing to compact ${startId}..${endId}: the range holds ${userRows} non-assistant rows`);
    }
    const compact = db.transaction(() => {
        stmts.updateMessageContent.run(compactedContent, startId, userId);
        if (startId < endId) {
            db.prepare(`DELETE FROM message_history WHERE user_id = ? AND id > ? AND id <= ? AND role = 'assistant'`)
                .run(userId, startId, endId);
        }
    });
    compact();
}

export function updateMessageById(userId: number, messageId: number, content: string): boolean {
    const result = stmts.updateMessageContent.run(content, messageId, userId);
    return result.changes > 0;
}

// ============== TASK CLEANUP ==============

export async function cleanupOldTasks(userId: number, keepCount: number = 50): Promise<number> {
    const result = stmts.cleanupOldTasks.run(userId, userId, keepCount);
    return result.changes;
}

// ============== ROUTINE HELPERS ==============

export const getAllRoutines = async (userId: number): Promise<Routine[]> => {
    return stmts.getRoutinesByUser.all(userId).map(rowToRoutine);
};

export const getAllTasks = async (userId: number): Promise<Task[]> => {
    return stmts.getTasksByUser.all(userId).map(rowToTask);
};

export const getRoutine = async (userId: number, routineId: string): Promise<Routine | undefined> => {
    const row = stmts.getRoutineById.get(routineId, userId);
    return row ? rowToRoutine(row) : undefined;
};

export const getTask = async (userId: number, taskId: string): Promise<Task | undefined> => {
    const row = stmts.getTaskById.get(taskId, userId);
    return row ? rowToTask(row) : undefined;
};

export async function addUserRoutine(userId: number, routine: Routine): Promise<void> {
    stmts.insertRoutine.run({
        id: routine.id,
        user_id: userId,
        name: routine.name,
        cron: routine.cron,
        default_annoyance: routine.defaultAnnoyance,
        requires_action: routine.requiresAction ? 1 : 0,
        is_active: routine.isActive ? 1 : 0,
        stats_completed: routine.stats.completed,
        stats_failed: routine.stats.failed,
        created_at: routine.createdAt.toISOString(),
    });
}

export async function updateUserRoutine(userId: number, routineId: string, updateFn: (r: Routine) => void): Promise<void> {
    // Use include-deleted lookup so task completions can still update stats on soft-deleted routines
    const row = stmts.getRoutineByIdIncludeDeleted.get(routineId, userId);
    if (!row) return;

    const routine = rowToRoutine(row);
    updateFn(routine);

    stmts.updateRoutine.run({
        id: routineId,
        user_id: userId,
        name: routine.name,
        cron: routine.cron,
        default_annoyance: routine.defaultAnnoyance,
        requires_action: routine.requiresAction ? 1 : 0,
        is_active: routine.isActive ? 1 : 0,
        stats_completed: routine.stats.completed,
        stats_failed: routine.stats.failed,
    });
}

export async function removeUserRoutine(userId: number, routineId: string): Promise<void> {
    db.transaction(() => {
        cancelOpenRoutineTasks(userId, routineId, 'routine_inactive');
        stmts.softDeleteRoutine.run(routineId, userId);
    })();
}

export async function addUserTask(userId: number, task: Task): Promise<void> {
    insertUserTask(userId, task);
}

function insertUserTask(userId: number, task: Task): void {
    stmts.insertTask.run({
        id: task.id,
        user_id: userId,
        name: task.name,
        routine_id: task.routineId ?? null,
        due_at: task.dueAt?.toISOString() ?? null,
        requires_action: task.requiresAction ? 1 : 0,
        status: task.status,
        annoyance: task.annoyance,
        ping_at: task.pingAt.toISOString(),
        postpone_count: task.postponeCount,
        created_at: task.createdAt.toISOString(),
        undelivered_count: task.undeliveredCount ?? 0,
        unanswered_pings: task.unansweredPings ?? 0,
        closed_reason: task.closedReason ?? null,
    });
}

export function cancelOpenRoutineTasks(userId: number, routineId: string, reason: string): number {
    return db.prepare(`UPDATE tasks SET status='cancelled',closed_reason=?
        WHERE user_id=? AND routine_id=? AND status IN ('pending','needs_replanning')`)
        .run(reason, userId, routineId).changes;
}

export function proactiveSilence(userId: number): { silencedAt: string; reason: string | null } | null {
    const row = db.prepare('SELECT silenced_at,silence_reason FROM users WHERE user_id=?')
        .get(userId) as { silenced_at: string | null; silence_reason: string | null } | undefined;
    return row?.silenced_at ? { silencedAt: row.silenced_at, reason: row.silence_reason } : null;
}

export function setProactiveSilence(userId: number, silent: boolean, reason: string): void {
    db.transaction(() => {
        db.prepare('UPDATE users SET silenced_at=?,silence_reason=? WHERE user_id=?')
            .run(silent ? new Date(Date.now()).toISOString() : null, silent ? reason : null, userId);
        if (silent) db.prepare(`UPDATE tasks SET status='cancelled',closed_reason='silenced'
            WHERE user_id=? AND routine_id IS NOT NULL AND status IN ('pending','needs_replanning')`).run(userId);
    })();
}

/** Returns null after the first run, including when that run cancelled no tasks. */
export function cancelInactiveRoutineTasksOnce(): number | null {
    return db.transaction(() => {
        const key = 'routine_inactive_cleanup_v1';
        if (getBotState(key) !== null) return null;
        const count = db.prepare(`UPDATE tasks SET status='cancelled',closed_reason='routine_inactive'
            WHERE status IN ('pending','needs_replanning') AND routine_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM routines r WHERE r.id=tasks.routine_id
                AND r.user_id=tasks.user_id AND r.is_active=1 AND r.is_deleted=0)`).run().changes;
        setBotState(key, String(count));
        return count;
    })();
}

/** Claim, back off and create atomically, including across process restarts. */
export function fireRoutineSlot(userId: number, routineId: string, slot: Date, now: Date,
    policy: { baseInterval: () => number | null; blocked: boolean; taskName: string }): Task | null {
    return db.transaction(() => {
        const row = stmts.getRoutineById.get(routineId, userId);
        const iso = slot.toISOString();
        if (!row?.is_active || row.last_fired_at === iso) return null;
        db.prepare('UPDATE routines SET last_fired_at=? WHERE id=? AND user_id=?').run(iso, routineId, userId);
        if (policy.blocked) return null;
        const baseMs = policy.baseInterval();
        let until = row.backoff_until ? Date.parse(row.backoff_until) : 0;
        if (baseMs !== null && row.last_delivered_at && row.last_sent_slot) {
            const streak = row.unanswered_streak + 1;
            const gap = Math.min(baseMs * 2 ** Math.min(streak, 32), Math.max(baseMs, 7 * 86400000));
            until = Date.parse(row.last_sent_slot) + gap;
            db.prepare(`UPDATE routines SET unanswered_streak=?,last_delivered_at=NULL,backoff_until=?
                WHERE id=? AND user_id=?`).run(streak, new Date(until).toISOString(), routineId, userId);
        }
        if (baseMs !== null && slot.getTime() < until - 2 * 3600000) return null;
        cancelOpenRoutineTasks(userId, routineId, 'superseded');
        const task: Task = {
            id: generateShortId(), name: policy.taskName, routineId, requiresAction: !!row.requires_action,
            status: 'pending', annoyance: row.default_annoyance as AnnoyanceLevel,
            pingAt: now, postponeCount: 0, createdAt: now,
        };
        insertUserTask(userId, task);
        db.prepare('UPDATE routines SET last_sent_slot=? WHERE id=? AND user_id=?').run(iso, routineId, userId);
        return task;
    })();
}

export function noteRoutineTaskDelivered(userId: number, taskId: string, now: Date): void {
    // Superseded or silenced tasks must not overwrite the current fire's state.
    db.prepare(`UPDATE routines SET last_delivered_at=? WHERE user_id=? AND id=(
        SELECT routine_id FROM tasks WHERE user_id=? AND id=? AND status!='cancelled'
            AND created_at>=routines.last_sent_slot)
        AND EXISTS (SELECT 1 FROM users WHERE user_id=routines.user_id
            AND (last_inbound_at IS NULL OR last_inbound_at<?))`)
        .run(now.toISOString(), userId, userId, taskId, now.toISOString());
}

export async function updateUserTask(userId: number, taskId: string, updateFn: (t: Task) => void): Promise<void> {
    const row = stmts.getTaskById.get(taskId, userId);
    if (!row) return;

    const task = rowToTask(row);
    updateFn(task);

    stmts.updateTask.run({
        id: taskId,
        user_id: userId,
        name: task.name,
        routine_id: task.routineId ?? null,
        due_at: task.dueAt?.toISOString() ?? null,
        requires_action: task.requiresAction ? 1 : 0,
        status: task.status,
        annoyance: task.annoyance,
        ping_at: task.pingAt.toISOString(),
        postpone_count: task.postponeCount,
        undelivered_count: task.undeliveredCount ?? 0,
        unanswered_pings: task.unansweredPings ?? 0,
        closed_reason: task.closedReason ?? null,
    });
}

export async function removeUserTask(userId: number, taskId: string): Promise<void> {
    stmts.deleteTask.run(taskId, userId);
}

// ============== MEMORY HELPERS ==============
// Keys are normalized to lowercase at storage/lookup boundary so AI-supplied
// keys like "Foo" and "foo" map to the same row. Prior: case-sensitive PK
// caused silent duplicate rows and getUserMemory('Foo') missing 'foo'.

function normalizeMemoryKey(key: string): string {
    return key.toLowerCase();
}

export async function updateUserMemory(userId: number, key: string, value: string): Promise<void> {
    const now = new Date().toISOString();
    stmts.upsertMemory.run(userId, normalizeMemoryKey(key), value, now, now);
}

export async function getUserMemory(userId: number, key: string): Promise<string | undefined> {
    const row = stmts.getMemoryByKey.get(userId, normalizeMemoryKey(key));
    return row?.value;
}

export async function getAllUserMemory(userId: number): Promise<Record<string, string>> {
    const rows = stmts.getMemoryByUser.all(userId);
    const memory: Record<string, string> = {};
    for (const row of rows) {
        memory[row.key] = row.value;
    }
    return memory;
}

export async function getUserMemoryRecord(userId: number, key: string): Promise<MemoryRecord | undefined> {
    const row = stmts.getMemoryByKey.get(userId, normalizeMemoryKey(key));
    if (!row) return undefined;
    return {
        value: row.value,
        firstRecordedAt: new Date(row.first_recorded_at),
        updatedAt: new Date(row.updated_at),
    };
}

export async function getAllUserMemoryRecords(userId: number): Promise<Record<string, MemoryRecord>> {
    const rows = stmts.getMemoryByUser.all(userId);
    const out: Record<string, MemoryRecord> = {};
    for (const row of rows) {
        out[row.key] = {
            value: row.value,
            firstRecordedAt: new Date(row.first_recorded_at),
            updatedAt: new Date(row.updated_at),
        };
    }
    return out;
}

export async function deleteUserMemory(userId: number, key: string): Promise<boolean> {
    const result = stmts.deleteMemory.run(userId, normalizeMemoryKey(key));
    return result.changes > 0;
}

// ============== GOAL HELPERS ==============

export async function setUserGoal(userId: number, goal: string): Promise<void> {
    db.prepare('UPDATE users SET goal = ? WHERE user_id = ?').run(goal, userId);
}

export async function getUserGoal(userId: number): Promise<string> {
    const row = stmts.getUser.get(userId);
    return row?.goal ?? '';
}

export async function clearUserGoal(userId: number): Promise<void> {
    db.prepare('UPDATE users SET goal = \'\' WHERE user_id = ?').run(userId);
}

// ============== REPLY TOKEN BUDGET ==============
// max_tokens bounds a turn's thinking AND its visible reply together, so a
// budget too small for the task yields a truncated answer — or, if thinking
// consumed all of it, no answer at all. When a turn can't finish, the bot asks
// the user for permission to use more (it does not silently escalate); on
// consent it opens a short elevated-budget WINDOW that covers the whole
// processing chain, tool-result recursion included.

/** The user's persistent reply budget, or null to use aiService's default. */
export async function getReplyMaxTokens(userId: number): Promise<number | null> {
    const row = db.prepare('SELECT reply_max_tokens FROM users WHERE user_id = ?')
        .get(userId) as { reply_max_tokens: number | null } | undefined;
    return row?.reply_max_tokens ?? null;
}

/** Persist a reply budget for this user. Pass null to fall back to the default. */
export async function setReplyMaxTokens(userId: number, maxTokens: number | null): Promise<void> {
    db.prepare('UPDATE users SET reply_max_tokens = ? WHERE user_id = ?').run(maxTokens, userId);
}

/** The elevated budget currently granted to this user, or null if no window is
 * active. ISO-8601 UTC strings compare lexicographically as times, so the
 * expiry check needs no Date parsing. */
export async function getActiveTokenGrant(userId: number): Promise<number | null> {
    const row = db.prepare('SELECT token_grant_until, token_grant_budget FROM users WHERE user_id = ?')
        .get(userId) as { token_grant_until: string | null; token_grant_budget: number | null } | undefined;
    if (!row?.token_grant_until || row.token_grant_budget == null) return null;
    return new Date().toISOString() < row.token_grant_until ? row.token_grant_budget : null;
}

/** Open (or refresh) an elevated-budget window that ends `minutes` from now.
 * Clears the pending-consent flag — the user just answered by granting. */
export async function grantTokenWindow(userId: number, budget: number, minutes: number): Promise<string> {
    const until = new Date(Date.now() + minutes * 60_000).toISOString();
    db.prepare('UPDATE users SET token_grant_budget = ?, token_grant_until = ?, token_consent_pending = NULL WHERE user_id = ?')
        .run(budget, until, userId);
    return until;
}

/** Mark that the bot has asked this user for a bigger budget, so the next turn
 * knows to act on a "yes". Stored as the ask time. */
export async function setTokenConsentPending(userId: number): Promise<void> {
    db.prepare('UPDATE users SET token_consent_pending = ? WHERE user_id = ?').run(new Date().toISOString(), userId);
}

/** Is a consent ask still outstanding for this user? Peek, NOT consume: the flag
 * stays set until it is actually resolved — grantTokenWindow clears it on a
 * grant — or until it goes stale here. Consuming it at prompt-assembly (the
 * earlier design) meant a reply that was soft-aborted before the model could act
 * silently dropped the user's pending "yes"; leaving it set lets the next
 * coalesced reply still see it. Returns true only while recent (within
 * `maxAgeMs`); a stale flag is cleared and reads false, so an old "yes" can't
 * unlock a budget much later. */
export async function isTokenConsentPending(userId: number, maxAgeMs = 15 * 60_000): Promise<boolean> {
    const row = db.prepare('SELECT token_consent_pending FROM users WHERE user_id = ?')
        .get(userId) as { token_consent_pending: string | null } | undefined;
    const asked = row?.token_consent_pending ?? null;
    if (asked === null) return false;
    if (Date.now() - Date.parse(asked) <= maxAgeMs) return true;
    db.prepare('UPDATE users SET token_consent_pending = NULL WHERE user_id = ?').run(userId);
    return false;
}

// ============== IMAGE CACHE ==============

export async function addImageToCache(userId: number, fileId: string, caption: string | undefined, description: string | undefined): Promise<void> {
    stmts.insertImage.run(userId, fileId, caption ?? null, description ?? null, new Date().toISOString());
    // Prune to keep last 10
    stmts.pruneImages.run(userId, userId, 10);
}

export async function getRecentImages(userId: number, limit: number = 10): Promise<Array<{ id: number; fileId: string; caption?: string; description?: string; timestamp: Date }>> {
    const rows = stmts.getRecentImages.all(userId, limit);
    return rows.map(row => ({
        id: row.id,
        fileId: row.file_id,
        caption: row.caption ?? undefined,
        description: row.description ?? undefined,
        timestamp: new Date(row.timestamp),
    }));
}

// ============== STICKER / CUSTOM-EMOJI CACHE ==============

export type StickerCacheKind = 'sticker' | 'animated_sticker' | 'video_sticker' | 'custom_emoji';

export type StickerCacheEntry = {
    cacheKey: string;
    kind: StickerCacheKind;
    emojis: string[];
    setName?: string;
    description: string;
    shortTag: string;
    fileId?: string;
    analyzedAt: Date;
    updatedAt: Date;
    userCorrected: boolean;
    usedCount: number;
};

function parseEmojis(json: string): string[] {
    try {
        const parsed = JSON.parse(json);
        return Array.isArray(parsed) ? parsed.filter(e => typeof e === 'string') : [];
    } catch {
        return [];
    }
}

function rowToStickerCache(row: StickerCacheRow): StickerCacheEntry {
    return {
        cacheKey: row.cache_key,
        kind: row.kind as StickerCacheKind,
        emojis: parseEmojis(row.emojis),
        setName: row.set_name ?? undefined,
        description: row.description,
        shortTag: row.short_tag ?? '',
        fileId: row.file_id ?? undefined,
        analyzedAt: new Date(row.analyzed_at),
        updatedAt: new Date(row.updated_at),
        userCorrected: !!row.user_corrected,
        usedCount: row.used_count ?? 0,
    };
}

export function getStickerCacheEntry(cacheKey: string): StickerCacheEntry | undefined {
    const row = stmts.getStickerCache.get(cacheKey);
    return row ? rowToStickerCache(row) : undefined;
}

export function upsertStickerCacheEntry(input: {
    cacheKey: string;
    kind: StickerCacheKind;
    emojis: string[];
    setName?: string;
    description: string;
    shortTag?: string;
    fileId?: string;
    userCorrected?: boolean;
}): void {
    const existing = stmts.getStickerCache.get(input.cacheKey);
    const now = new Date().toISOString();
    stmts.upsertStickerCache.run({
        cache_key: input.cacheKey,
        kind: input.kind,
        emojis: JSON.stringify(input.emojis),
        set_name: input.setName ?? null,
        description: input.description,
        short_tag: input.shortTag ?? '',
        file_id: input.fileId ?? null,
        analyzed_at: existing?.analyzed_at ?? now,
        updated_at: now,
        user_corrected: input.userCorrected ? 1 : (existing?.user_corrected ?? 0),
    });
}

/** Increment used_count when AI emits a sticker/emoji or user re-sends one.
 * Idempotent on missing rows (no-op). Used by aiService inline-tag scanner,
 * SendStickerById, and parseSticker's cache-hit branch. */
export function bumpStickerUsedCount(cacheKey: string): void {
    stmts.bumpStickerUsedCount.run(cacheKey);
}

/** Set short_tag without touching anything else. Used by the one-shot backfill
 * and by mediaParser when Vision returns a TAG: line in its analysis output. */
export function setStickerShortTag(cacheKey: string, shortTag: string): void {
    stmts.setStickerShortTag.run(shortTag, cacheKey);
}

export function deleteStickerCacheEntry(cacheKey: string): boolean {
    const result = stmts.deleteStickerCache.run(cacheKey);
    return result.changes > 0;
}

/** Update only the file_id of a cache entry (or null it to mark unsendable).
 * Targeted update — does NOT touch description, kind, emojis, user_corrected, or updated_at.
 * Used by parseSticker (refresh on cache hit when sticker.file_id rotates) and by
 * SendStickerToUser on Telegram-rejected file_id (clear so it stops being a candidate). */
export function refreshStickerCacheFileId(cacheKey: string, fileId: string | null): void {
    stmts.refreshStickerCacheFileId.run(fileId, cacheKey);
}

/** Paginated list for the dashboard editor. `q` is a free-text needle matched
 * against description, set_name, emojis, or short_tag (LIKE %q% on each). */
export function listStickerCacheEntries(filter: {
    kind?: StickerCacheKind;
    q?: string;
    limit?: number;
    offset?: number;
}): { entries: StickerCacheEntry[]; total: number } {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (filter.kind) {
        conds.push('kind = ?');
        params.push(filter.kind);
    }
    if (filter.q && filter.q.trim()) {
        const needle = `%${filter.q.trim()}%`;
        conds.push('(description LIKE ? OR set_name LIKE ? OR emojis LIKE ? OR short_tag LIKE ?)');
        params.push(needle, needle, needle, needle);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const totalRow = db.prepare<unknown[], { c: number }>(
        `SELECT COUNT(*) AS c FROM sticker_cache ${where}`
    ).get(...params);
    const total = totalRow?.c ?? 0;

    const limit = Math.max(1, Math.min(filter.limit ?? 30, 100));
    const offset = Math.max(0, filter.offset ?? 0);
    const sql = `SELECT * FROM sticker_cache ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`;
    const rows = db.prepare<unknown[], StickerCacheRow>(sql).all(...params, limit, offset);
    return { entries: rows.map(rowToStickerCache), total };
}

/** Manual edit from the admin dashboard. Updates description and/or short_tag,
 * always flags `user_corrected = 1` so future automated re-analysis can defer
 * to the human-reviewed value. Returns the updated entry, or undefined if the
 * cacheKey doesn't exist. */
export function updateStickerCacheText(
    cacheKey: string,
    patch: { description?: string; shortTag?: string }
): StickerCacheEntry | undefined {
    const existing = stmts.getStickerCache.get(cacheKey);
    if (!existing) return undefined;
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.description !== undefined) {
        sets.push('description = ?');
        params.push(patch.description);
    }
    if (patch.shortTag !== undefined) {
        sets.push('short_tag = ?');
        params.push(patch.shortTag);
    }
    if (sets.length === 0) {
        // Nothing to update — return the existing row unchanged.
        return rowToStickerCache(existing);
    }
    sets.push('user_corrected = 1');
    sets.push('updated_at = ?');
    params.push(new Date().toISOString());
    params.push(cacheKey);
    db.prepare(`UPDATE sticker_cache SET ${sets.join(', ')} WHERE cache_key = ?`).run(...params);
    const updated = stmts.getStickerCache.get(cacheKey);
    return updated ? rowToStickerCache(updated) : undefined;
}

export function findStickerCacheEntries(filter: {
    emojiContains?: string;
    descriptionContains?: string;
    packName?: string;
    kind?: StickerCacheKind;
    limit?: number;
}): StickerCacheEntry[] {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (filter.emojiContains) {
        conds.push('emojis LIKE ?');
        params.push(`%${filter.emojiContains}%`);
    }
    if (filter.descriptionContains) {
        conds.push('description LIKE ?');
        params.push(`%${filter.descriptionContains}%`);
    }
    if (filter.packName) {
        conds.push('set_name LIKE ?');
        params.push(`%${filter.packName}%`);
    }
    if (filter.kind) {
        conds.push('kind = ?');
        params.push(filter.kind);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(filter.limit ?? 10, 50));
    params.push(limit);
    const sql = `SELECT * FROM sticker_cache ${where} ORDER BY updated_at DESC LIMIT ?`;
    const rows = db.prepare<unknown[], StickerCacheRow>(sql).all(...params);
    return rows.map(rowToStickerCache);
}

/** All cached custom-emoji entries with a non-empty description.
 * Used by telegramFormat to merge into the dynamic tg-emoji prompt block + auto-upgrade map.
 * No limit — bounded by total custom emojis the bot has ever seen (small in practice). */
export function getAllAnalyzedCustomEmojis(): StickerCacheEntry[] {
    const rows = db.prepare<[], StickerCacheRow>(
        `SELECT * FROM sticker_cache WHERE kind = 'custom_emoji' AND description != '' ORDER BY used_count DESC, updated_at DESC`
    ).all();
    return rows.map(rowToStickerCache);
}

/** All sendable sticker rows (non-custom-emoji kinds) with a stored file_id.
 * Used by getExpressionVocabulary to populate the STICKERS section of the system prompt.
 * Sorted by used_count DESC so popular stickers float to the top of the prompt. */
export function getAllSendableStickers(): StickerCacheEntry[] {
    const rows = db.prepare<[], StickerCacheRow>(
        `SELECT * FROM sticker_cache WHERE kind != 'custom_emoji' AND file_id IS NOT NULL AND description != '' ORDER BY used_count DESC, updated_at DESC`
    ).all();
    return rows.map(rowToStickerCache);
}

// ============== STAT TRACKING ==============

// Stat names are AI-emitted free text. Without normalization the same metric
// silently splits across rows: "sleep hours", "Sleep Hours", " sleep_hours " all
// looked distinct before. Normalize at every read+write boundary so writes and
// reads agree on the canonical key. Display names (chart titles etc.) keep
// original casing — they're not used as lookup keys.
export function normalizeStatName(name: string): string {
    return name.trim().toLowerCase().replace(/\s+/g, '_');
}

export async function addStatEntry(userId: number, name: string, value: number, unit?: string, note?: string, timestamp?: Date, model?: string): Promise<number> {
    const result = stmts.insertStat.run(userId, normalizeStatName(name), value, unit ?? null, note ?? null, (timestamp ?? new Date()).toISOString(), model ?? null);
    return Number(result.lastInsertRowid);
}

export type StatEntry = { id: number; name: string; value: number; unit?: string; note?: string; timestamp: Date };

export async function addStatEntriesBatch(
    userId: number,
    entries: Array<{ name: string; value: number; unit?: string; note?: string; timestamp?: Date; model?: string }>
): Promise<Array<{ id: number; timestamp: string }>> {
    const inserted: Array<{ id: number; timestamp: string }> = [];
    const tx = db.transaction(() => {
        for (const e of entries) {
            const ts = (e.timestamp ?? new Date()).toISOString();
            const result = stmts.insertStat.run(
                userId,
                normalizeStatName(e.name),
                e.value,
                e.unit ?? null,
                e.note ?? null,
                ts,
                e.model ?? null
            );
            inserted.push({ id: Number(result.lastInsertRowid), timestamp: ts });
        }
    });
    tx();
    return inserted;
}

export async function getStatEntryById(userId: number, id: number): Promise<StatEntry | undefined> {
    const row = stmts.getStatById.get(userId, id);
    if (!row) return undefined;
    return {
        id: row.id,
        name: row.name,
        value: row.value,
        unit: row.unit ?? undefined,
        note: row.note ?? undefined,
        timestamp: new Date(row.timestamp),
    };
}

export async function updateStatEntry(
    userId: number,
    id: number,
    patch: { name?: string; value?: number; unit?: string | null; note?: string | null; timestamp?: Date }
): Promise<boolean> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.name !== undefined) { sets.push('name = ?'); params.push(normalizeStatName(patch.name)); }
    if (patch.value !== undefined) { sets.push('value = ?'); params.push(patch.value); }
    if (patch.unit !== undefined) { sets.push('unit = ?'); params.push(patch.unit); }
    if (patch.note !== undefined) { sets.push('note = ?'); params.push(patch.note); }
    if (patch.timestamp !== undefined) { sets.push('timestamp = ?'); params.push(patch.timestamp.toISOString()); }
    if (sets.length === 0) return false;
    params.push(userId, id);
    const result = db.prepare(`UPDATE stat_entries SET ${sets.join(', ')} WHERE user_id = ? AND id = ?`).run(...params);
    return result.changes > 0;
}

export async function deleteStatEntriesByIds(userId: number, ids: number[]): Promise<number> {
    let count = 0;
    const tx = db.transaction(() => {
        for (const id of ids) {
            const result = stmts.deleteStatById.run(userId, id);
            count += result.changes;
        }
    });
    tx();
    return count;
}

export async function deleteStatEntriesRange(userId: number, name: string, from: Date, to: Date): Promise<number> {
    const result = stmts.deleteStatRange.run(userId, normalizeStatName(name), from.toISOString(), to.toISOString());
    return result.changes;
}

export async function getStatEntries(userId: number, name: string, from?: Date, to?: Date): Promise<Array<{ id: number; name: string; value: number; unit?: string; note?: string; timestamp: Date }>> {
    const fromStr = (from ?? new Date('2000-01-01')).toISOString();
    const toStr = (to ?? new Date('2100-01-01')).toISOString();
    const rows = stmts.getStatEntries.all(userId, normalizeStatName(name), fromStr, toStr);
    return rows.map(row => ({
        id: row.id,
        name: row.name,
        value: row.value,
        unit: row.unit ?? undefined,
        note: row.note ?? undefined,
        timestamp: new Date(row.timestamp),
    }));
}

export async function getTrackedStatNames(userId: number): Promise<Array<{ name: string; unit?: string }>> {
    const rows = stmts.getStatNames.all(userId);
    return rows.map(row => ({
        name: row.name,
        unit: row.unit ?? undefined,
    }));
}

export async function getLatestStat(userId: number, name: string): Promise<{ value: number; unit?: string; timestamp: Date } | undefined> {
    const row = stmts.getLatestStat.get(userId, normalizeStatName(name));
    if (!row) return undefined;
    return {
        value: row.value,
        unit: row.unit ?? undefined,
        timestamp: new Date(row.timestamp),
    };
}

export async function getStatCount(userId: number, name: string): Promise<number> {
    const row = stmts.countStatEntries.get(userId, normalizeStatName(name));
    return row?.count ?? 0;
}

export async function getTodayStats(userId: number, timezone?: string): Promise<Array<{ name: string; total: number; count: number; unit?: string }>> {
    const todayStart = DateTime.now().setZone(timezone || 'Europe/Warsaw').startOf('day').toUTC().toISO()!;
    const rows = stmts.getTodayStats.all(userId, todayStart);
    return rows.map(row => ({
        name: row.name,
        total: row.total,
        count: row.count,
        unit: row.unit ?? undefined,
    }));
}

// ============== AI TOKEN USAGE STATS ==============

/** Record AI token usage for a request. Double-writes to (a) the actual user
 * and (b) user_id=0 as a denormalized global total. Every AI call is ultimately
 * triggered by or for some user — there are no truly "system" calls — so callers
 * always pass a real userId. The user_id=0 row is the global aggregate view that
 * lets queries skip per-user SUMs.
 *
 * `model` is the Anthropic model id (e.g. 'claude-sonnet-4-5-20250929'). Stored
 * on the row so cost can be computed at read time using pricing.ts. Required —
 * an empty string is allowed but will leave the row "unpriced".
 *
 * Fire-and-forget: failures never block the AI path.
 * No-op if both token counts are 0. */
export async function recordAITokens(userId: number, inputTokens: number, outputTokens: number, purpose: string, model: string, cacheReadTokens = 0, cacheWriteTokens = 0): Promise<void> {
    const m = model || undefined;
    // input_tokens leaves out cached tokens, so without these the report understates spend.
    for (const [name, value] of [['ai_tokens_cache_read', cacheReadTokens], ['ai_tokens_cache_write', cacheWriteTokens]] as const) {
        if (value <= 0) continue;
        for (const owner of userId === 0 ? [0] : [userId, 0]) {
            addStatEntry(owner, name, value, undefined, purpose, undefined, m).catch(err =>
                console.warn(`[token-stat] ${name} failed:`, err instanceof Error ? err.message : err));
        }
    }
    if (inputTokens > 0) {
        addStatEntry(userId, 'ai_tokens_in', inputTokens, undefined, purpose, undefined, m).catch(err =>
            console.warn('[token-stat] in (per-user) failed:', err instanceof Error ? err.message : err));
        if (userId !== 0) {
            addStatEntry(0, 'ai_tokens_in', inputTokens, undefined, purpose, undefined, m).catch(err =>
                console.warn('[token-stat] in (global) failed:', err instanceof Error ? err.message : err));
        }
    }
    if (outputTokens > 0) {
        addStatEntry(userId, 'ai_tokens_out', outputTokens, undefined, purpose, undefined, m).catch(err =>
            console.warn('[token-stat] out (per-user) failed:', err instanceof Error ? err.message : err));
        if (userId !== 0) {
            addStatEntry(0, 'ai_tokens_out', outputTokens, undefined, purpose, undefined, m).catch(err =>
                console.warn('[token-stat] out (global) failed:', err instanceof Error ? err.message : err));
        }
    }
}

export type TokenUsageScope = 'me' | 'global';

export type TokenBucket = { input: number; output: number; count: number; cost_usd: number };
export type TokenModelBucket = TokenBucket & { priced: boolean };

export type TokenUsageReport = {
    scope: TokenUsageScope;
    user_id?: number;
    date_from: string;
    date_to: string;
    model_filter?: string;
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    cost_usd: number;
    request_count: number;
    by_purpose: Record<string, TokenBucket>;
    by_model: Record<string, TokenModelBucket>;
    by_day: Array<{ date: string; input: number; output: number; count: number; cost_usd: number }>;
};

/** Aggregate ai_tokens_in / ai_tokens_out from stat_entries for a scope + date range.
 * Returns totals, per-purpose, per-model, and per-day series with USD cost. */
export function getTokenUsageStats(filter: {
    scope: TokenUsageScope;
    userId?: number;          // required if scope='me'
    from: Date;
    to: Date;
    model?: string;           // optional model filter; '' or undefined → all models
}): TokenUsageReport {
    // user_id=0 holds the denormalized global total (every per-user write also writes to 0).
    // 'me'     → filter to the specific user.
    // 'global' → read from the user_id=0 aggregate row (no SUM across users needed).
    let userClause = '';
    const params: unknown[] = [];
    if (filter.scope === 'me') {
        if (filter.userId == null) throw new Error("getTokenUsageStats: userId required for scope='me'");
        userClause = 'AND user_id = ?';
        params.push(filter.userId);
    } else {
        // global
        userClause = 'AND user_id = 0';
    }

    // 'unknown' is the bucket name we surface for NULL-model rows in by_model and
    // in getDistinctTokenModels(). When the dashboard or AI tool filters to that
    // sentinel, translate it to `model IS NULL` so legacy rows are reachable.
    // Any other value goes through as a literal equality match.
    let modelClause = '';
    if (filter.model === 'unknown') {
        modelClause = 'AND model IS NULL';
    } else if (filter.model) {
        modelClause = 'AND model = ?';
        params.push(filter.model);
    }

    const fromIso = filter.from.toISOString();
    const toIso = filter.to.toISOString();

    type Row = { name: string; note: string | null; model: string | null; day: string; total: number; cnt: number };
    const rows = db.prepare<unknown[], Row>(
        `SELECT name, note, model, strftime('%Y-%m-%dT%H:00:00Z', timestamp) AS day, SUM(value) AS total, COUNT(*) AS cnt
         FROM stat_entries
         WHERE name IN ('ai_tokens_in','ai_tokens_out','ai_tokens_cache_read','ai_tokens_cache_write') AND timestamp >= ? AND timestamp <= ? ${userClause} ${modelClause}
         GROUP BY name, note, model, day
         ORDER BY day ASC`
    ).all(fromIso, toIso, ...params);

    const report: TokenUsageReport = {
        scope: filter.scope,
        user_id: filter.scope === 'me' ? filter.userId : undefined,
        date_from: fromIso,
        date_to: toIso,
        model_filter: filter.model || undefined,
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        cost_usd: 0,
        request_count: 0,
        by_purpose: {},
        by_model: {},
        by_day: [],
    };

    const dayMap = new Map<string, { input: number; output: number; count: number; cost_usd: number }>();
    const purposeMap = new Map<string, TokenBucket>();
    const modelMap = new Map<string, TokenModelBucket>();

    // Track count by (purpose, model, day) and pick MAX(in_count, out_count) so two stat rows per AI call don't double-count.
    type CountKey = string; // `${purpose}|${model}|${day}`
    const inCount = new Map<CountKey, number>();
    const outCount = new Map<CountKey, number>();

    for (const r of rows) {
        const isIn = r.name === 'ai_tokens_in';
        // Cache traffic adds cost only: it isn't input or output, and its stat rows
        // aren't requests, so it stays out of the token and request counts.
        const isOut = r.name === 'ai_tokens_out';
        const purpose = r.note || 'unknown';
        const day = warsawDay(r.day);
        const modelKey = r.model || 'unknown';
        const cost = isIn || isOut
            ? estimateCostUsd(r.model, isIn ? r.total : 0, isIn ? 0 : r.total)
            : estimateCacheCostUsd(r.model, r.name === 'ai_tokens_cache_read' ? r.total : 0, r.name === 'ai_tokens_cache_write' ? r.total : 0);

        if (isIn) report.input_tokens += r.total;
        else if (isOut) report.output_tokens += r.total;
        report.cost_usd += cost;

        // by_day
        let d = dayMap.get(day);
        if (!d) { d = { input: 0, output: 0, count: 0, cost_usd: 0 }; dayMap.set(day, d); }
        if (isIn) d.input += r.total; else if (isOut) d.output += r.total;
        d.cost_usd += cost;

        // by_purpose
        let p = purposeMap.get(purpose);
        if (!p) { p = { input: 0, output: 0, count: 0, cost_usd: 0 }; purposeMap.set(purpose, p); }
        if (isIn) p.input += r.total; else if (isOut) p.output += r.total;
        p.cost_usd += cost;

        // by_model
        let m = modelMap.get(modelKey);
        if (!m) { m = { input: 0, output: 0, count: 0, cost_usd: 0, priced: pricingFor(r.model) !== null }; modelMap.set(modelKey, m); }
        if (isIn) m.input += r.total; else if (isOut) m.output += r.total;
        m.cost_usd += cost;

        // request count tracking
        const ck: CountKey = `${purpose}|${modelKey}|${day}`;
        if (isIn) inCount.set(ck, (inCount.get(ck) ?? 0) + r.cnt);
        else if (isOut) outCount.set(ck, (outCount.get(ck) ?? 0) + r.cnt);
    }

    // Reconcile per-day, per-purpose, and per-model request counts: max(in, out) per bucket.
    const allCountKeys = new Set([...inCount.keys(), ...outCount.keys()]);
    for (const ck of allCountKeys) {
        const [purpose, modelKey, day] = ck.split('|');
        const reqs = Math.max(inCount.get(ck) ?? 0, outCount.get(ck) ?? 0);
        report.request_count += reqs;
        const d = dayMap.get(day);
        if (d) d.count += reqs;
        const p = purposeMap.get(purpose);
        if (p) p.count += reqs;
        const m = modelMap.get(modelKey);
        if (m) m.count += reqs;
    }

    report.total_tokens = report.input_tokens + report.output_tokens;
    report.by_purpose = Object.fromEntries(purposeMap);
    report.by_model = Object.fromEntries(modelMap);
    report.by_day = [...dayMap.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, v]) => ({ date, input: v.input, output: v.output, count: v.count, cost_usd: v.cost_usd }));

    return report;
}

/** Distinct model ids that appear on token stat rows in the given period.
 * Used by the dashboard to populate the model filter dropdown without forcing
 * the caller to fetch the full report. */
export function getDistinctTokenModels(filter: {
    scope: TokenUsageScope;
    userId?: number;
    from: Date;
    to: Date;
}): string[] {
    let userClause = '';
    const params: unknown[] = [];
    if (filter.scope === 'me') {
        if (filter.userId == null) throw new Error("getDistinctTokenModels: userId required for scope='me'");
        userClause = 'AND user_id = ?';
        params.push(filter.userId);
    } else {
        userClause = 'AND user_id = 0';
    }
    const rows = db.prepare<unknown[], { model: string | null }>(
        `SELECT DISTINCT model FROM stat_entries
         WHERE name IN ('ai_tokens_in','ai_tokens_out') AND timestamp >= ? AND timestamp <= ? ${userClause}
         ORDER BY model ASC`
    ).all(filter.from.toISOString(), filter.to.toISOString(), ...params);
    return rows.map(r => r.model || 'unknown');
}

// ============== LUXMED FUNCTIONS ==============

export function getLuxmedAccountId(userId: number): number | null {
    const row = stmts.getLuxmedAccount.get(userId);
    return row?.account_id ?? null;
}

export function saveLuxmedAccount(userId: number, accountId: number, username: string): void {
    db.transaction(() => {
        const previous = getLuxmedAccountId(userId);
        if (previous !== null && previous !== accountId) {
            db.prepare("INSERT OR IGNORE INTO luxmed_account_transitions(user_id,old_account_id,status,updated_at) VALUES (?,?,'pending',?)")
                .run(userId, previous, Date.now());
        }
        stmts.upsertLuxmedAccount.run(userId, accountId, username, new Date().toISOString());
        if (previous !== null && previous !== accountId) {
            const monitors = db.prepare('SELECT id FROM luxmed_monitorings WHERE user_id=? AND account_id<>? AND active=1').all(userId, accountId) as { id: string }[];
            for (const monitor of monitors) smartStore.endMonitor(monitor.id, 'stopped', 'LuxMed: аккаунт изменился. Создай и подтверди новый мониторинг.');
            db.prepare("UPDATE luxmed_availability SET state='draft',revision=revision+1,confirmation_token=NULL,updated_at=? WHERE user_id=?").run(Date.now(), userId);
        }
    })();
}

export interface LuxmedPreferences {
    defaultCityId?: number;
    defaultCityName?: string;
    preferredTimeFrom?: string;
    preferredTimeTo?: string;
    homeLat?: number;
    homeLng?: number;
    maxTransitMinutes?: number;
}

export function getLuxmedPreferences(userId: number): LuxmedPreferences {
    const row = stmts.getLuxmedPrefs.get(userId);
    if (!row) return {};
    return {
        defaultCityId: row.default_city_id ?? undefined,
        defaultCityName: row.default_city_name ?? undefined,
        preferredTimeFrom: row.preferred_time_from ?? undefined,
        preferredTimeTo: row.preferred_time_to ?? undefined,
        homeLat: row.home_lat ?? undefined,
        homeLng: row.home_lng ?? undefined,
        maxTransitMinutes: row.max_transit_minutes ?? undefined,
    };
}

export function saveLuxmedPreferences(userId: number, prefs: LuxmedPreferences): void {
    if (prefs.maxTransitMinutes != null && (!Number.isFinite(prefs.maxTransitMinutes) || prefs.maxTransitMinutes < 0)) {
        throw new Error('maxTransitMinutes must be a finite non-negative number');
    }
    stmts.upsertLuxmedPrefs.run({
        user_id: userId,
        default_city_id: prefs.defaultCityId ?? null,
        default_city_name: prefs.defaultCityName ?? null,
        preferred_time_from: prefs.preferredTimeFrom ?? null,
        preferred_time_to: prefs.preferredTimeTo ?? null,
        home_lat: prefs.homeLat ?? null,
        home_lng: prefs.homeLng ?? null,
        max_transit_minutes: prefs.maxTransitMinutes ?? null,
    });
}

// ============== LUXMED MONITORING FUNCTIONS ==============

export interface LuxmedMonitoringConfig {
    id: string;
    userId: number;
    accountId: number;
    serviceId: number;
    serviceName: string;
    cityId: number;
    cityName: string;
    clinicIds: number[] | null;
    doctorIds: number[] | null;
    englishOnly: boolean;
    maxTransitMinutes?: number;
    dateFrom: string;
    dateTo: string;
    timeFrom: string;
    timeTo: string;
    autobook: boolean;
    rebookIfExists: boolean;
    lastCheck: string | null;
    createdAt: string;
}

export function rowToMonitoringConfig(row: any): LuxmedMonitoringConfig {
    return {
        id: row.id,
        userId: row.user_id,
        accountId: row.account_id,
        serviceId: row.service_id,
        serviceName: row.service_name,
        cityId: row.city_id,
        cityName: row.city_name,
        clinicIds: row.clinic_ids ? JSON.parse(row.clinic_ids) : null,
        doctorIds: row.doctor_ids ? JSON.parse(row.doctor_ids) : null,
        englishOnly: row.english_only === 1,
        maxTransitMinutes: row.max_transit_minutes ?? undefined,
        dateFrom: row.date_from,
        dateTo: row.date_to,
        timeFrom: row.time_from,
        timeTo: row.time_to,
        autobook: (row.smart_autobook ?? row.autobook) === 1,
        rebookIfExists: row.rebook_if_exists === 1,
        lastCheck: row.last_check,
        createdAt: row.created_at,
    };
}

export function createLuxmedMonitoring(config: Omit<LuxmedMonitoringConfig, 'lastCheck' | 'createdAt'>): LuxmedMonitoringConfig {
    if (!validBookingTimeRange(config.timeFrom, config.timeTo))
        throw new Error('Monitoring times must be valid HH:mm values in ascending order.');
    for (const ids of [config.clinicIds, config.doctorIds]) {
        if (ids !== null && (!Array.isArray(ids) || ids.length === 0
            || ids.some(id => !Number.isSafeInteger(id) || id <= 0)))
            throw new Error('Clinic and doctor filters must contain positive IDs or be omitted.');
    }
    if (config.maxTransitMinutes != null && (!Number.isFinite(config.maxTransitMinutes) || config.maxTransitMinutes < 0)) {
        throw new Error('maxTransitMinutes must be a finite non-negative number');
    }
    const now = new Date(Date.now()).toISOString();
    stmts.insertLuxmedMonitoring.run({
        id: config.id,
        user_id: config.userId,
        account_id: config.accountId,
        service_id: config.serviceId,
        service_name: config.serviceName,
        city_id: config.cityId,
        city_name: config.cityName,
        clinic_ids: config.clinicIds ? JSON.stringify(config.clinicIds) : null,
        doctor_ids: config.doctorIds ? JSON.stringify(config.doctorIds) : null,
        english_only: config.englishOnly ? 1 : 0,
        date_from: config.dateFrom,
        date_to: config.dateTo,
        time_from: config.timeFrom,
        time_to: config.timeTo,
        autobook: config.autobook ? 1 : 0,
        rebook_if_exists: config.rebookIfExists ? 1 : 0,
        max_transit_minutes: config.maxTransitMinutes ?? null,
        created_at: now,
    });
    return { ...config, lastCheck: null, createdAt: now };
}

export function getActiveLuxmedMonitorings(): LuxmedMonitoringConfig[] {
    return stmts.getActiveLuxmedMonitorings.all().map(rowToMonitoringConfig);
}

export function getActiveLuxmedMonitoringsByUser(userId: number): LuxmedMonitoringConfig[] {
    return stmts.getActiveLuxmedMonitoringsByUser.all(userId).map(rowToMonitoringConfig);
}

export function deactivateLuxmedMonitoring(id: string, userId: number): boolean {
    return stmts.deactivateLuxmedMonitoring.run(id, userId).changes > 0;
}

export function updateLuxmedMonitoringLastCheck(id: string): void {
    stmts.updateLuxmedMonitoringLastCheck.run(new Date(Date.now()).toISOString(), id);
}

// ============== USER ADDRESSES ==============

export interface UserAddress {
    label: string;
    address: string;
    lat: number;
    lng: number;
}

export function saveUserAddress(userId: number, label: string, address: string, lat: number, lng: number): void {
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        throw new Error('Invalid address coordinates');
    }
    const normalizedLabel = label.toLowerCase().trim();
    const createdAt = new Date().toISOString();
    const save = db.transaction(() => {
        const previous = stmts.getAddressByLabel.get(userId, normalizedLabel);
        stmts.upsertAddress.run(userId, normalizedLabel, address, lat, lng, createdAt);
        if (!previous || previous.address !== address || previous.lat !== lat || previous.lng !== lng) {
            if (smartStore.db.prepare('DELETE FROM luxmed_smart_places WHERE user_id=? AND id=?')
                .run(userId, `address:${normalizedLabel}`).changes) smartStore.pause(userId);
        }
        if (normalizedLabel === 'home') {
            // Keep the legacy LuxMed preference coordinates in sync with the
            // canonical address used by directions and travel filtering.
            stmts.upsertLuxmedPrefs.run({
                user_id: userId,
                default_city_id: null,
                default_city_name: null,
                preferred_time_from: null,
                preferred_time_to: null,
                home_lat: lat,
                home_lng: lng,
                max_transit_minutes: null,
            });
        }
    });
    save();
}

export function getUserAddress(userId: number, label: string): UserAddress | null {
    const row = stmts.getAddressByLabel.get(userId, label.toLowerCase().trim());
    return row ? { label: row.label, address: row.address, lat: row.lat, lng: row.lng } : null;
}

export function getUserAddresses(userId: number): UserAddress[] {
    return stmts.getAddressesByUser.all(userId).map(r => ({ label: r.label, address: r.address, lat: r.lat, lng: r.lng }));
}

export function deleteUserAddress(userId: number, label: string): void {
    const normalizedLabel = label.toLowerCase().trim();
    const remove = db.transaction(() => {
        stmts.deleteAddress.run(userId, normalizedLabel);
        if(smartStore.db.prepare('DELETE FROM luxmed_smart_places WHERE user_id=? AND id=?').run(userId,`address:${normalizedLabel}`).changes)smartStore.pause(userId);
        if (normalizedLabel === 'home') stmts.clearLuxmedHomeCoordinates.run(userId);
    });
    remove();
}

// ============== LUXMED CLINICS CACHE ==============
// Names normalized to lowercase so case changes map to the same row within
// each city. The old name-unique table remains only for rollback images.

function normalizeClinicName(name: string): string {
    return name.toLowerCase().trim();
}

export function saveLuxmedClinic(name: string, address: string | null, lat: number | null, lng: number | null, cityId: number): void {
    if (!Number.isSafeInteger(cityId) || cityId <= 0) throw new Error('A clinic cache entry needs a valid city ID.');
    stmts.upsertClinic.run(normalizeClinicName(name), address, lat, lng, cityId, new Date().toISOString());
}

export function getLuxmedClinicByName(name: string, cityId?: number): { id: number; name: string; lat: number; lng: number } | null {
    const row = cityId == null
        ? (() => { const matches = stmts.getClinicByName.all(normalizeClinicName(name)); return matches.length === 1 ? matches[0] : undefined; })()
        : stmts.getClinicByNameAndCity.get(normalizeClinicName(name), cityId);
    return row && row.lat != null && row.lng != null ? { id: row.id, name: row.name, lat: row.lat, lng: row.lng } : null;
}

export function getLuxmedClinicsByCity(cityId: number): { id: number; name: string; lat: number; lng: number }[] {
    return stmts.getClinicsByCity.all(cityId)
        .filter(r => r.lat != null && r.lng != null)
        .map(r => ({ id: r.id, name: r.name, lat: r.lat!, lng: r.lng! }));
}

// Dashboard SQL stays in the data layer. dashboardStore aggregates these small result sets.
export function consumeBotState(key: string, expected: string): boolean {
    return db.prepare('DELETE FROM bot_state WHERE key=? AND value=?').run(key, expected).changes === 1;
}

export function noteTelegramUpdate(now = Date.now()): void {
    const previous = getBotState('telegram_last_update');
    if (previous === null || now - Date.parse(previous) >= 60000)
        setBotState('telegram_last_update', new Date(now).toISOString());
}

export function getDatabasePath(): string { return db.name; }

export function getPollingErrorCount(now: number): number {
    const rows = db.prepare("SELECT data FROM bot_events WHERE type='polling_error' AND ts>=?")
        .all(new Date(now - 3600000).toISOString()) as {data: string | null}[];
    return rows.reduce((total, row) => total + (row.data ? Number(JSON.parse(row.data).count) || 1 : 1), 0);
}

export function readDashboardTokenHours(from: Date, to: Date) {
    return db.prepare(
        "SELECT user_id AS userId, name, model, strftime('%Y-%m-%dT%H:00:00Z',timestamp) AS hour, SUM(value) AS total " +
        "FROM stat_entries WHERE timestamp>=? AND timestamp<=? " +
        "AND name IN ('ai_tokens_in','ai_tokens_out','ai_tokens_cache_read','ai_tokens_cache_write') " +
        "GROUP BY user_id,name,model,hour ORDER BY hour"
    ).all(from.toISOString(), to.toISOString()) as {userId: number; name: string; model: string | null; hour: string; total: number}[];
}

export function readDashboardReminders(from: Date, to: Date) {
    const outcomes = db.prepare(
        "SELECT type,strftime('%Y-%m-%dT%H:00:00Z',ts) AS hour, COUNT(*) AS count FROM bot_events " +
        "WHERE ts>=? AND ts<=? AND type IN ('reminder_delivered','reminder_undelivered','reminder_held','reminder_minimal','reminder_cap') GROUP BY type,hour"
    ).all(from.toISOString(), to.toISOString()) as {type: string; hour: string; count: number}[];
    const openTasks = db.prepare("SELECT status,COUNT(*) AS count FROM tasks WHERE status IN ('pending','needs_replanning') GROUP BY status")
        .all() as {status: string; count: number}[];
    return {outcomes, openTasks};
}

export function readDashboardUsers() {
    const users = db.prepare(
        "SELECT user_id AS userId,last_inbound_at AS lastInboundAt,silenced_at AS silencedAt,silence_reason AS silenceReason," +
        "unreachable_at AS unreachableAt,unreachable_reason AS unreachableReason," +
        "(SELECT COUNT(*) FROM tasks t WHERE t.user_id=u.user_id AND status IN ('pending','needs_replanning')) AS openTasks " +
        "FROM users u WHERE user_id!=0 ORDER BY user_id"
    ).all() as {userId: number; lastInboundAt: string | null; silencedAt: string | null; silenceReason: string | null;
        unreachableAt: string | null; unreachableReason: string | null; openTasks: number}[];
    const routines = db.prepare(
        "SELECT id,user_id AS userId,name,unanswered_streak AS unansweredStreak,backoff_until AS backoffUntil " +
        "FROM routines r WHERE is_active=1 AND is_deleted=0 ORDER BY user_id,id"
    ).all() as {id: string; userId: number; name: string; unansweredStreak: number; backoffUntil: string | null}[];
    const deliveries = db.prepare(
        "SELECT t.routine_id AS routineId,t.user_id AS userId,MAX(e.ts) AS lastDeliveredAt " +
        "FROM bot_events e JOIN tasks t ON t.id=e.ref AND t.user_id=e.user_id " +
        "WHERE e.type='reminder_delivered' AND t.routine_id IS NOT NULL GROUP BY t.routine_id,t.user_id"
    ).all() as {routineId: string; userId: number; lastDeliveredAt: string}[];
    const lastDeliveredByRoutine = new Map(deliveries.map(row => [`${row.userId}:${row.routineId}`, row.lastDeliveredAt]));
    const dashboardRoutines = routines.map(routine => ({...routine,
        lastDeliveredAt: lastDeliveredByRoutine.get(`${routine.userId}:${routine.id}`) ?? null,
    }));
    return users.map(user => ({...user, name: String(user.userId), routines: dashboardRoutines.filter(r => r.userId === user.userId)}));
}

export type DashboardEventFilter = {type?: string; level?: string; userId?: number; beforeId?: number; limit: number};
export function readDashboardEvents(filter: DashboardEventFilter) {
    const conditions: string[] = [], params: (string | number)[] = [];
    for (const [column, value] of [['type', filter.type], ['level', filter.level], ['user_id', filter.userId]] as const) {
        if (value !== undefined && value !== '') { conditions.push(column + '=?'); params.push(value); }
    }
    if (filter.beforeId !== undefined) { conditions.push('id<?'); params.push(filter.beforeId); }
    const rows = db.prepare('SELECT id,ts,type,level,user_id AS userId,ref,data FROM bot_events ' +
        (conditions.length ? 'WHERE ' + conditions.join(' AND ') : '') + ' ORDER BY id DESC LIMIT ?')
        .all(...params, filter.limit) as {id: number; ts: string; type: string; level: string; userId: number | null; ref: string | null; data: string | null}[];
    return rows.map(row => ({...row, data: row.data ? JSON.parse(row.data) as unknown : null}));
}

export function readDashboardHistory() {
    const users = db.prepare(
        "SELECT user_id AS userId,(SELECT COUNT(*) FROM message_history m WHERE m.user_id=u.user_id) AS rows," +
        "(SELECT COUNT(*) FROM message_history m WHERE m.user_id=u.user_id AND role='user') AS userRows," +
        "(SELECT COUNT(*) FROM message_history m WHERE m.user_id=u.user_id AND substr(m.content,1,25)='<system>Compacted summary') AS compactedRows," +
        "(SELECT ts FROM bot_events e WHERE e.user_id=u.user_id AND type='history_compaction' ORDER BY id DESC LIMIT 1) AS lastCompactionAt " +
        "FROM users u WHERE user_id!=0 ORDER BY user_id"
    ).all() as {userId: number; rows: number; userRows: number; compactedRows: number; lastCompactionAt: string | null}[];
    const series = db.prepare('SELECT day,user_id AS userId,rows FROM history_snapshots ORDER BY day,user_id')
        .all() as {day: string; userId: number; rows: number}[];
    return {users: users.map(user => ({...user, lastCompaction: readDashboardEvents({
        type: 'history_compaction', userId: user.userId, limit: 1,
    })[0] ?? null})), series};
}

export function snapshotHistory(now = Date.now()): void {
    db.prepare('INSERT INTO history_snapshots(day,user_id,rows) ' +
        'SELECT ?,u.user_id,COUNT(m.id) FROM users u LEFT JOIN message_history m ON m.user_id=u.user_id WHERE u.user_id!=0 GROUP BY u.user_id ' +
        'ON CONFLICT(day,user_id) DO UPDATE SET rows=excluded.rows').run(warsawDay(now));
}

/** Called only by the nightly cron, never by a request handler. */
export function runDatabaseQuickCheck(now = Date.now()): void {
    let result: string;
    try { result = (db.pragma('quick_check') as {quick_check: string}[]).map(row => row.quick_check).join('; '); }
    catch (error) { result = error instanceof Error ? error.message : 'Integrity check failed'; }
    setBotState('database_quick_check', JSON.stringify({checkedAt: new Date(now).toISOString(), result}));
}

/** Time-bounded operational events. */
export function readOwnerEvents(from: number, to: number) {
    const rows = db.prepare('SELECT id,ts,type,level,user_id AS userId,ref,data FROM bot_events WHERE ts>=? AND ts<=? ORDER BY ts,id')
        .all(new Date(from).toISOString(), new Date(to).toISOString()) as {
            id: number; ts: string; type: string; level: string; userId: number | null; ref: string | null; data: string | null;
        }[];
    return rows;
}

export function readProviderTransitionBefore(from: number): {ts: string; type: string} | undefined {
    return db.prepare("SELECT ts,type FROM bot_events WHERE type IN ('provider_down','provider_up') AND ts<? ORDER BY ts DESC,id DESC LIMIT 1")
        .get(new Date(from).toISOString()) as {ts: string; type: string} | undefined;
}

export function readReminderCaps(afterId: number, now: number) {
    return db.prepare("SELECT id,user_id AS userId,ref FROM bot_events WHERE type='reminder_cap' AND id>? AND ts<=? ORDER BY id")
        .all(afterId, new Date(now).toISOString()) as {id: number; userId: number | null; ref: string | null}[];
}

export function readOwnerMessageCounts(from: Date, to: Date) {
    return db.prepare("SELECT user_id AS userId,COUNT(*) AS count FROM message_history WHERE role='user' AND timestamp>=? AND timestamp<=? GROUP BY user_id ORDER BY user_id")
        .all(from.toISOString(), to.toISOString()) as {userId: number; count: number}[];
}

export function readOwnerLuxmed(from: number, to: number) {
    const monitorCounts = db.prepare('SELECT COUNT(*) AS total,COALESCE(SUM(active=1),0) AS active FROM luxmed_monitorings')
        .get() as {total: number; active: number};
    const accounts = (db.prepare('SELECT COUNT(*) AS count FROM luxmed_accounts').get() as CountRow).count;
    const attempts = db.prepare('SELECT state,COUNT(*) AS count FROM luxmed_booking_attempts WHERE created_at>=? AND created_at<=? GROUP BY state ORDER BY state')
        .all(from, to) as {state: string; count: number}[];
    const hasUsage = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='luxmed_api_usage'").get();
    const usage = hasUsage ? db.prepare('SELECT hour,SUM(calls) AS calls FROM luxmed_api_usage WHERE hour>=? AND hour<=? GROUP BY hour ORDER BY hour')
        .all(new Date(from).toISOString().slice(0, 13), new Date(to).toISOString().slice(0, 13)) as {hour: string; calls: number}[] : null;
    return {monitors: monitorCounts.active, accounts, hasConfiguration: accounts > 0 || monitorCounts.total > 0, attempts, usage};
}
