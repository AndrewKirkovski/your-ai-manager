import { DateTime } from 'luxon';
import { smartStore, type SmartBookingStore, type SearchResult } from './luxmedSmartStore';

export function luxmedStatus(userId?: number, store: SmartBookingStore = smartStore) {
    const monitors = store.db.prepare(`SELECT m.id,m.user_id AS user,m.service_name AS service,m.city_name AS city,
        m.date_from AS dateFrom,m.date_to AS dateTo,m.active,s.state AS smartState,m.last_check AS lastCheck,
        s.status AS lastStatus,COALESCE(s.failures,0) AS failures,s.last_check_at AS lastCheckAt,s.last_result AS lastResult,s.issue,
        CASE WHEN m.active=0 THEN NULL WHEN s.monitoring_id IS NOT NULL THEN s.next_check
            WHEN m.last_check IS NOT NULL THEN CAST(strftime('%s',m.last_check) AS INTEGER)*1000+600000 ELSE 0 END AS nextCheck
        FROM luxmed_monitorings m LEFT JOIN luxmed_smart_monitors s ON s.monitoring_id=m.id
        ${userId === undefined ? '' : 'WHERE m.user_id=?'} ORDER BY m.active DESC,m.created_at DESC`)
        .all(...(userId === undefined ? [] : [userId])) as {
            id: string; user: number; service: string; city: string; dateFrom: string; dateTo: string; active: number;
            smartState: string | null; lastCheck: string | null; lastStatus: string | null; failures: number; nextCheck: number | null;
            lastCheckAt: number | null; lastResult: string | null; issue: string | null;
        }[];
    const accounts = store.db.prepare(`SELECT a.account_id AS id,a.user_id AS user,COALESCE(h.state,'unknown') AS state,
        h.last_ok_at AS lastOkAt,h.last_error_at AS lastErrorAt,h.last_error AS lastError,COALESCE(h.failures,0) AS failures
        FROM luxmed_accounts a LEFT JOIN luxmed_account_health h ON h.account_id=a.account_id
        ${userId === undefined ? '' : 'WHERE a.user_id=?'}`).all(...(userId === undefined ? [] : [userId])) as {
            id: number; user: number; state: string; lastOkAt: string | null; lastErrorAt: string | null; lastError: string | null; failures: number;
        }[];
    const usage = store.db.prepare(`SELECT endpoint,SUM(calls) AS calls,SUM(errors) AS errors FROM luxmed_api_usage
        WHERE hour>=? ${userId === undefined ? '' : 'AND account_id IN (SELECT account_id FROM luxmed_accounts WHERE user_id=?)'}
        GROUP BY endpoint ORDER BY endpoint`).all(new Date(Date.now() - 24 * 3600000).toISOString().slice(0, 13),
            ...(userId === undefined ? [] : [userId])) as { endpoint: string; calls: number; errors: number }[];
    const lastAttempt = store.db.prepare(`SELECT id,created_at AS time,updated_at AS updatedAt,state AS result FROM luxmed_booking_attempts
        ${userId === undefined ? '' : 'WHERE user_id=?'} ORDER BY created_at DESC LIMIT 1`)
        .get(...(userId === undefined ? [] : [userId])) as { id: string; time: number; updatedAt: number; result: string } | undefined;
    return { monitors: monitors.map(m => ({ ...m, active: !!m.active, lastResult: m.lastResult ? JSON.parse(m.lastResult) as SearchResult : null })), accounts, usage, lastAttempt: lastAttempt || null };
}

const states: Record<string, string> = { active: 'активен', waiting: 'ожидает', draft: 'черновик', paused: 'на паузе',
    booked: 'записан', expired: 'истёк', stopped: 'остановлен', abandoned: 'черновик закрыт', unknown: 'нет данных',
    ok: 'в порядке', error: 'ошибка', auth_error: 'нужен вход', pending: 'проверяется', succeeded: 'успех', failed: 'ошибка', cancelled: 'отменена' };
const ruState = (state: string) => states[state] || state;
const timeRu = (time: number | string | null) => time === null ? 'нет' :
    (typeof time === 'number' ? DateTime.fromMillis(time) : DateTime.fromISO(time)).setZone('Europe/Warsaw').toFormat('dd.MM HH:mm');
function statusRu(status: string): string {
    if (/[а-яё]/i.test(status)) return status;
    if (/booked and then cancelled/i.test(status)) return 'Бронь создана и затем отменена.';
    if (/cancellation|receipt/i.test(status)) return 'Отмена брони LuxMed ждёт проверки.';
    if (/auth|login/i.test(status)) return 'Ошибка авторизации LuxMed. Обнови логин и пароль.';
    if (/booked/i.test(status)) return 'Запись подтверждена.';
    if (/No verified slot fits/i.test(status)) return 'Ни один слот не подходит по расписанию и времени в пути.';
    if (/Checking.*routes/i.test(status)) return 'Проверяю маршруты оставшихся слотов.';
    if (/availability|schedule|confirm/i.test(status)) return 'Нужно проверить и подтвердить доступное время.';
    if (/update|sidecar/i.test(status)) return 'Ожидает обновления сервиса LuxMed.';
    if (/booking outcome|previous booking/i.test(status)) return 'Проверяю результат предыдущей записи.';
    return 'Нужна проверка настроек мониторинга.';
}

const reasons: Record<string, string> = {
    too_far: 'слишком далеко', outside_hours: 'вне доступных часов', conflict: 'конфликт с расписанием',
    route_unverified: 'маршрут не подтверждён', location_unverified: 'адрес не подтверждён',
    preparation: 'подготовка не подтверждена', invalid_slot: 'неверное или прошедшее время', filters: 'не подходят условия поиска',
    pending_routes: 'маршруты ещё проверяются', not_checked: 'ещё не проверены',
};
function resultText(result: SearchResult | null): string {
    if (!result) return 'Результата поиска ещё нет.';
    if (!result.slots) return 'LuxMed показал 0 слотов.';
    const pending = (result.reasons.pending_routes || 0) + (result.reasons.not_checked || 0);
    const details = Object.entries(result.reasons).map(([reason, count]) => `${count} ${reasons[reason] || reason}`).join(', ');
    return `LuxMed показал ${result.slots} слотов, ${result.fitting ? `подходят ${result.fitting}` : pending ? 'проверка не завершена' : 'ни один не подходит'}${details ? `: ${details}` : ''}.`;
}

export function luxmedStatusText(userId: number, store: SmartBookingStore = smartStore): string {
    const status = luxmedStatus(userId, store);
    const lines = ['LuxMed', ...status.monitors.map(m => `${m.id}: ${m.service}, ${m.city}, ${m.dateFrom} до ${m.dateTo}. ${ruState(m.smartState || (m.active ? 'active' : 'stopped'))}.
Проверка: ${timeRu(m.lastCheckAt ?? m.lastCheck)}. Ошибок: ${m.failures}. Следующая: ${m.nextCheck !== null && m.nextCheck <= Date.now() ? 'сейчас' : timeRu(m.nextCheck)}.${m.lastStatus ? ` ${statusRu(m.lastStatus)}` : ''}
${resultText(m.lastResult)}${m.issue ? `\nПроблема: ${statusRu(m.issue)}` : ''}`),
    ...status.accounts.map(a => `Аккаунт ${a.id}: ${ruState(a.state)}. Успех: ${timeRu(a.lastOkAt)}. Ошибок: ${a.failures}.${a.lastError && a.state !== 'ok' ? ` ${a.lastError}` : ''}`)];
    if (!status.monitors.length) lines.push('Мониторингов нет.');
    if (!status.accounts.length) lines.push('Аккаунтов нет.');
    lines.push(...status.usage.map(u => `${u.endpoint}: ${u.calls} вызовов, ${u.errors} ошибок за 24 часа.`));
    lines.push(status.lastAttempt ? `Последняя запись: ${timeRu(status.lastAttempt.time)}, ${ruState(status.lastAttempt.result)}.` : 'Попыток записи не было.');
    return lines.join('\n');
}
