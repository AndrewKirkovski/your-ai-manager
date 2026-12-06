let dashboardActive = true;
let dashboardLoading = false;
let eventCursor = null;
let eventPageBeforeId = null;
let eventRequestSequence = 0;
const dashboardTime = value => dashboardEscape(value == null ? 'Unknown' : new Date(value).toLocaleString('en-GB', {timeZone: 'Europe/Warsaw'}));
const dashboardEscape = value => escapeHtml(String(value ?? ''));
const dashTable = (headers, rows) => `<div class="overflow-x-auto"><table class="w-full text-sm"><thead><tr>${headers.map(h => `<th class="p-2 text-left">${h}</th>`).join('')}</tr></thead><tbody>${rows.join('') || `<tr><td class="p-2" colspan="${headers.length}">No data</td></tr>`}</tbody></table></div>`;
const dashRow = values => `<tr class="border-b border-dark-border">${values.map(v => `<td class="p-2">${v}</td>`).join('')}</tr>`;

async function loadDashboard() {
    if (!dashboardActive || document.visibilityState === 'hidden' || dashboardLoading || document.getElementById('loginPanel').hidden === false) return;
    dashboardLoading = true;
    try {
        const [health, spend, reminders, users, history] = await Promise.all(['health', 'spend?days=30', 'reminders?days=14', 'users', 'history'].map(async path => (await api(`/api/dash/${path}`)).json()));
        const bytes = value => value === null ? 'Unknown' : `${(value / 1024 / 1024).toFixed(1)} MiB`;
        const tile = (title, state, text) => `<article class="bg-dark-card p-4 rounded"><h3>${title} <span class="health-${state}">${state.toUpperCase()}</span></h3><p>${text}</p><p class="text-dark-muted text-xs">Checked ${dashboardTime(health.checkedAt)} Warsaw</p></article>`;
        const pollAge = health.telegram.lastUpdateAt ? Date.now() - Date.parse(health.telegram.lastUpdateAt) : Infinity;
        const integrityAge = health.integrity ? Date.now() - Date.parse(health.integrity.checkedAt) : Infinity;
        document.getElementById('dashHealth').innerHTML = [
            tile('AI provider', health.provider.down ? 'fail' : health.provider.lastSuccessAt ? 'ok' : 'warn', health.provider.down ? `Down since ${dashboardTime(health.provider.downSince)}` : `Last success: ${dashboardTime(health.provider.lastSuccessAt)}`),
            tile('Telegram polling', health.telegram.pollingErrorsLastHour ? 'fail' : pollAge > 10 * 60000 ? 'warn' : 'ok', `Last update: ${dashboardTime(health.telegram.lastUpdateAt)}. Errors in last hour: ${dashboardEscape(health.telegram.pollingErrorsLastHour)}`),
            tile('LuxMed sidecar', health.luxmed.reachable ? 'ok' : 'fail', `${health.luxmed.reachable ? 'Reachable' : 'Unreachable'}, ${dashboardEscape(health.luxmed.latencyMs)} ms`),
            tile('Disk', health.disk.error ? 'fail' : health.disk.freeBytes < 1024 ** 3 ? 'warn' : 'ok', `${bytes(health.disk.freeBytes)} free`),
            tile('Database', health.database.error ? 'fail' : 'ok', `${bytes(health.database.bytes)} including WAL`),
            tile('Database integrity', !health.integrity ? 'warn' : health.integrity.result !== 'ok' ? 'fail' : integrityAge > 36 * 3600000 ? 'warn' : 'ok', health.integrity ? `${dashboardEscape(health.integrity.result)} at ${dashboardTime(health.integrity.checkedAt)}` : 'Waiting for the 04:30 Warsaw check'),
        ].join('');
        if (health.provider.lastError) document.getElementById('dashHealth').firstElementChild.insertAdjacentHTML('beforeend', `<p>Last error: ${dashboardEscape(health.provider.lastError.kind)}, ${dashboardTime(health.provider.lastError.at)}</p>`);
        document.getElementById('dashSpendTotals').textContent = `Today ${fmtUsd(spend.totals.today)}, 7 days ${fmtUsd(spend.totals.days7)}, 30 days ${fmtUsd(spend.totals.days30)}. All days use Europe/Warsaw.${spend.global.unpriced_tokens ? ` ${fmt(spend.global.unpriced_tokens)} tokens have no known price.` : ''}`;
        const userKeys = Object.keys(spend.users);
        document.getElementById('dashSpend').innerHTML = wolfCharts.stackedBar('Daily estimated spend in USD', spend.series.map(day => ({day: day.day, ...Object.fromEntries(userKeys.map(id => [`User ${id}`, day.users[id]?.cost_usd || 0])), System: day.system.cost_usd})), [...userKeys.map(id => `User ${id}`), 'System']);
        document.getElementById('dashReminders').innerHTML = wolfCharts.stackedBar('Reminder outcomes per Warsaw day', reminders.series, ['reminder_delivered', 'reminder_undelivered', 'reminder_held', 'reminder_minimal', 'reminder_cap']);
        document.getElementById('dashOpenTasks').textContent = `Open tasks: ${reminders.openTasks.map(t => `${t.status} ${t.count}`).join(', ') || '0'}`;
        document.getElementById('dashUsers').innerHTML = dashTable(['User', 'Last inbound (Warsaw)', 'Silence', 'Reachability', 'Open tasks', 'Active routines'], users.users.map(user => dashRow([
            dashboardEscape(user.name), dashboardTime(user.lastInboundAt),
            user.silencedAt ? `${dashboardTime(user.silencedAt)}: ${dashboardEscape(user.silenceReason)} <button class="bg-blue-600 px-3 py-1 rounded" data-resume="${dashboardEscape(user.userId)}">Resume</button>` : 'Off',
            user.unreachableAt ? `${dashboardTime(user.unreachableAt)}: ${dashboardEscape(user.unreachableReason)}` : 'Reachable', dashboardEscape(user.openTasks),
            user.routines.map(r => `${dashboardEscape(r.name)}: unanswered ${dashboardEscape(r.unansweredStreak)}; backoff ${dashboardTime(r.backoffUntil)}; last delivered ${dashboardTime(r.lastDeliveredAt)}`).join('<br>') || 'None',
        ])));
        document.getElementById('dashHistory').innerHTML = dashTable(['User', 'Rows', 'Compacted rows', 'Last compaction (Warsaw)', 'Daily rows'], history.users.map(user => dashRow([dashboardEscape(user.userId), dashboardEscape(user.rows), dashboardEscape(user.compactedRows), `${dashboardTime(user.lastCompactionAt)} ${dashboardEscape(user.lastCompaction?.data?.outcome ?? '')}`, wolfCharts.sparkline(`History rows for user ${user.userId}`, history.series.filter(row => row.userId === user.userId))])));
        document.getElementById('dashError').textContent = '';
        if (eventPageBeforeId === null) await loadDashboardEvents(false);
    } catch (error) {
        document.getElementById('dashError').textContent = `Dashboard refresh failed: ${error.message}`;
    } finally { dashboardLoading = false; }
}

async function loadDashboardEvents(older) {
    const beforeId = older ? eventCursor : null;
    if (older && beforeId === null) return;
    const requestSequence = ++eventRequestSequence;
    try {
        const params = new URLSearchParams(new FormData(document.getElementById('dashEventFilters')));
        for (const [key, value] of [...params]) if (!value) params.delete(key);
        if (beforeId !== null) params.set('before_id', beforeId);
        const result = await (await api(`/api/dash/events?${params}`)).json();
        if (requestSequence !== eventRequestSequence) return;
        eventPageBeforeId = beforeId;
        eventCursor = result.nextBeforeId;
        document.getElementById('dashEventsOlder').disabled = result.nextBeforeId === null;
        const html = result.events.map(event => `<li class="border-b border-dark-border py-2"><span class="text-dark-muted">#${dashboardEscape(event.id)} ${dashboardTime(event.ts)}</span> ${dashboardEscape(event.level)} ${dashboardEscape(event.type)} user ${dashboardEscape(event.userId ?? 'system')}<pre class="event-data">${dashboardEscape(JSON.stringify(event.data))}</pre></li>`).join('');
        document.getElementById('dashEvents').innerHTML = html || '<li>No events</li>';
    } catch (error) {
        if (requestSequence === eventRequestSequence) document.getElementById('dashError').textContent = `Events failed: ${error.message}`;
    }
}

document.getElementById('dashEventFilters').addEventListener('submit', event => {event.preventDefault(); void loadDashboardEvents(false);});
document.getElementById('dashEventsOlder').addEventListener('click', () => {void loadDashboardEvents(true);});
document.getElementById('dashEventsNewest').addEventListener('click', () => {void loadDashboardEvents(false);});
document.getElementById('dashUsers').addEventListener('click', async event => {
    const button = event.target.closest('[data-resume]');
    if (!button) return;
    button.disabled = true;
    try { await api(`/api/dash/users/${button.dataset.resume}/resume`, {method: 'POST'}); await loadDashboard(); }
    catch (error) { document.getElementById('dashError').textContent = error.message; }
    finally { button.disabled = false; }
});
document.querySelectorAll('[data-tab]').forEach(button => button.addEventListener('click', () => {
    dashboardActive = button.dataset.tab === 'dashboard';
    document.getElementById('dashboard').hidden = !dashboardActive;
    document.getElementById('existingAdmin').hidden = dashboardActive;
    document.querySelectorAll('[data-tab]').forEach(tab => tab.setAttribute('aria-selected', String(tab === button)));
    if (dashboardActive) void loadDashboard();
}));
document.addEventListener('visibilitychange', () => {if (document.visibilityState === 'visible') void loadDashboard();});
setInterval(() => {void loadDashboard();}, 30000);
