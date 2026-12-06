let currentUser = null;
let tokenState = { scope: 'global', days: 7, model: '', knownModels: [] };
let stickerState = { kind: '', q: '', limit: 24, offset: 0, total: 0, entries: [], loading: false, error: null };
// Sticker editor collapses to a one-line header while a user is selected —
// the full grid otherwise pushes the user sections a screen-height down.
let stickerCollapsed = false;

// Load users on page load
async function loadUsers() {
    try {
        const res = await api('/api/users');
        const users = await res.json();
        const select = document.getElementById('userSelect');
        select.innerHTML = '<option value="">Select user...</option>';
        users.forEach(u => {
            const opt = document.createElement('option');
            opt.value = u.userId;
            opt.textContent = `${u.userId} (${u.taskCount} tasks, ${u.routineCount} routines)`;
            select.appendChild(opt);
        });
    } catch (e) {
        console.error('Failed to load users:', e);
    }
}

// ── Token usage ─────────────────────────────────────────────────────

function fmt(n) {
    if (n == null) return '0';
    return Number(n).toLocaleString();
}

function fmtUsd(n) {
    if (n == null || !Number.isFinite(n)) return '$0.00';
    // 4 decimals when sub-cent so small amounts don't all collapse to $0.00
    const abs = Math.abs(n);
    const decimals = abs > 0 && abs < 0.01 ? 4 : 2;
    return '$' + Number(n).toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function tokenScopeBaseParams() {
    const userId = document.getElementById('userSelect').value;
    if (tokenState.scope === 'me' && !userId) tokenState.scope = 'global';
    const params = new URLSearchParams({
        scope: tokenState.scope,
        days: String(tokenState.days),
    });
    if (tokenState.scope === 'me') params.set('user_id', userId);
    return params;
}

async function loadKnownModels() {
    const params = tokenScopeBaseParams();
    try {
        const res = await api(`/api/token-usage/models?${params}`);
        if (!res.ok) return;
        const data = await res.json();
        if (Array.isArray(data.models)) tokenState.knownModels = data.models;
    } catch (e) {
        console.error('Failed to load token-usage model list:', e);
    }
}

async function loadTokenUsage() {
    const params = tokenScopeBaseParams();
    if (tokenState.model) params.set('model', tokenState.model);
    try {
        const res = await api(`/api/token-usage?${params}`);
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            renderTokenUsage(null, err.error || `HTTP ${res.status}`);
            return;
        }
        const report = await res.json();
        // Only refresh the dropdown when no model filter is active — otherwise
        // by_model would only contain the filtered model and the dropdown would
        // collapse to one option.
        if (!tokenState.model) {
            const seen = new Set([
                ...Object.keys(report.by_model || {}),
                ...tokenState.knownModels,
            ]);
            seen.delete('unknown');
            tokenState.knownModels = [...seen].sort();
            if (Object.keys(report.by_model || {}).includes('unknown')) {
                tokenState.knownModels.push('unknown');
            }
        }
        renderTokenUsage(report, null);
    } catch (e) {
        console.error('Failed to load token usage:', e);
        renderTokenUsage(null, e.message || 'fetch failed');
    }
}

function renderTokenUsage(report, errMsg) {
    const userId = document.getElementById('userSelect').value;
    const periods = [
        { label: 'Today', days: 1 },
        { label: '7d', days: 7 },
        { label: '30d', days: 30 },
        { label: '1y', days: 365 },
    ];
    const periodBtns = periods.map(p => `
        <button data-token-days="${escapeHtml(p.days)}"
            class="px-3 py-1 rounded text-xs ${tokenState.days === p.days ? 'bg-blue-600' : 'bg-dark-bg border border-dark-border hover:bg-dark-border'}">
            ${escapeHtml(p.label)}
        </button>
    `).join('');

    const scopeBtns = `
        <button data-token-scope="global"
            class="px-3 py-1 rounded text-xs ${tokenState.scope === 'global' ? 'bg-blue-600' : 'bg-dark-bg border border-dark-border hover:bg-dark-border'}">
            Global
        </button>
        <button data-token-scope="me"
            ${userId ? '' : 'disabled'}
            class="px-3 py-1 rounded text-xs ${tokenState.scope === 'me' ? 'bg-blue-600' : 'bg-dark-bg border border-dark-border hover:bg-dark-border'} ${userId ? '' : 'opacity-50 cursor-not-allowed'}">
            User${userId ? ` ${escapeHtml(userId)}` : ''}
        </button>
    `;

    const modelOptions = ['<option value="">All models</option>']
        .concat(tokenState.knownModels.map(m => `<option value="${escapeHtml(m)}" ${tokenState.model === m ? 'selected' : ''}>${escapeHtml(m)}</option>`))
        .join('');
    const modelSelect = `
        <select data-token-model
            class="bg-dark-bg border border-dark-border rounded px-2 py-1 text-xs">
            ${modelOptions}
        </select>
    `;

    let body;
    if (errMsg) {
        body = `<p class="text-red-400 text-sm">${escapeHtml(errMsg)}</p>`;
    } else if (!report) {
        body = `<p class="text-dark-muted text-sm">Loading…</p>`;
    } else {
        const purposeRows = Object.entries(report.by_purpose || {})
            .sort(([, a], [, b]) => (b.input + b.output) - (a.input + a.output))
            .map(([name, v]) => `
                <tr class="border-b border-dark-border">
                    <td class="py-1 px-2 font-mono text-xs">${escapeHtml(name)}</td>
                    <td class="py-1 px-2 text-right">${escapeHtml(fmt(v.input))}</td>
                    <td class="py-1 px-2 text-right">${escapeHtml(fmt(v.output))}</td>
                    <td class="py-1 px-2 text-right">${escapeHtml(fmt(v.input + v.output))}</td>
                    <td class="py-1 px-2 text-right text-green-400">${escapeHtml(fmtUsd(v.cost_usd))}</td>
                    <td class="py-1 px-2 text-right text-dark-muted">${escapeHtml(fmt(v.count))}</td>
                </tr>
            `).join('');

        const modelRows = Object.entries(report.by_model || {})
            .sort(([, a], [, b]) => (b.input + b.output) - (a.input + a.output))
            .map(([name, v]) => `
                <tr class="border-b border-dark-border">
                    <td class="py-1 px-2 font-mono text-xs">
                        ${escapeHtml(name)}
                        ${v.priced ? '' : '<span class="ml-1 text-yellow-400 text-xs" title="No price entry in pricing.ts — cost = 0">⚠</span>'}
                    </td>
                    <td class="py-1 px-2 text-right">${escapeHtml(fmt(v.input))}</td>
                    <td class="py-1 px-2 text-right">${escapeHtml(fmt(v.output))}</td>
                    <td class="py-1 px-2 text-right">${escapeHtml(fmt(v.input + v.output))}</td>
                    <td class="py-1 px-2 text-right text-green-400">${escapeHtml(fmtUsd(v.cost_usd))}</td>
                    <td class="py-1 px-2 text-right text-dark-muted">${escapeHtml(fmt(v.count))}</td>
                </tr>
            `).join('');

        // Per-day bars: only meaningful for >1 day windows
        let daySection = '';
        if (tokenState.days > 1 && report.by_day && report.by_day.length) {
            const maxTotal = Math.max(1, ...report.by_day.map(d => d.input + d.output));
            const dayBars = report.by_day.map(d => {
                const total = d.input + d.output;
                const inPct = (d.input / maxTotal) * 100;
                const outPct = (d.output / maxTotal) * 100;
                return `
                    <div class="flex items-center gap-2 text-xs">
                        <span class="font-mono text-dark-muted w-20 shrink-0">${escapeHtml(d.date)}</span>
                        <div class="flex-1 h-4 bg-dark-bg rounded overflow-hidden flex">
                            <div class="bg-blue-500" data-width="${escapeHtml(inPct)}" title="in: ${escapeHtml(fmt(d.input))}"></div>
                            <div class="bg-purple-500" data-width="${escapeHtml(outPct)}" title="out: ${escapeHtml(fmt(d.output))}"></div>
                        </div>
                        <span class="font-mono w-24 text-right shrink-0">${escapeHtml(fmt(total))}</span>
                        <span class="font-mono w-12 text-right text-dark-muted shrink-0">${escapeHtml(fmt(d.count))}</span>
                    </div>
                `;
            }).join('');
            daySection = `
                <div class="mt-4">
                    <div class="text-xs text-dark-muted mb-2 flex items-center gap-3">
                        <span>Per day</span>
                        <span class="flex items-center gap-1"><span class="inline-block w-2 h-2 bg-blue-500 rounded"></span>input</span>
                        <span class="flex items-center gap-1"><span class="inline-block w-2 h-2 bg-purple-500 rounded"></span>output</span>
                    </div>
                    <div class="space-y-1">${dayBars}</div>
                </div>
            `;
        }

        body = `
            <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3 mb-4">
                <div class="bg-dark-bg rounded p-3">
                    <div class="text-xs text-dark-muted">Input</div>
                    <div class="text-lg font-semibold text-blue-400">${escapeHtml(fmt(report.input_tokens))}</div>
                </div>
                <div class="bg-dark-bg rounded p-3">
                    <div class="text-xs text-dark-muted">Output</div>
                    <div class="text-lg font-semibold text-purple-400">${escapeHtml(fmt(report.output_tokens))}</div>
                </div>
                <div class="bg-dark-bg rounded p-3">
                    <div class="text-xs text-dark-muted">Total</div>
                    <div class="text-lg font-semibold">${escapeHtml(fmt(report.total_tokens))}</div>
                </div>
                <div class="bg-dark-bg rounded p-3">
                    <div class="text-xs text-dark-muted">Cost (≈)</div>
                    <div class="text-lg font-semibold text-green-400">${escapeHtml(fmtUsd(report.cost_usd))}</div>
                </div>
                <div class="bg-dark-bg rounded p-3">
                    <div class="text-xs text-dark-muted">Requests</div>
                    <div class="text-lg font-semibold">${escapeHtml(fmt(report.request_count))}</div>
                </div>
            </div>
            ${purposeRows ? `
                <div class="overflow-x-auto mb-4">
                    <div class="text-xs text-dark-muted mb-1">By purpose</div>
                    <table class="w-full text-sm">
                        <thead>
                            <tr class="text-left text-dark-muted border-b border-dark-border">
                                <th class="py-1 px-2">Purpose</th>
                                <th class="py-1 px-2 text-right">Input</th>
                                <th class="py-1 px-2 text-right">Output</th>
                                <th class="py-1 px-2 text-right">Total</th>
                                <th class="py-1 px-2 text-right w-24">Cost</th>
                                <th class="py-1 px-2 text-right w-16">Reqs</th>
                            </tr>
                        </thead>
                        <tbody>${purposeRows}</tbody>
                    </table>
                </div>
            ` : '<p class="text-dark-muted text-sm">No token usage in this window.</p>'}
            ${modelRows ? `
                <div class="overflow-x-auto">
                    <div class="text-xs text-dark-muted mb-1">By model <span class="text-yellow-400">⚠</span> = unpriced (no entry in pricing.ts)</div>
                    <table class="w-full text-sm">
                        <thead>
                            <tr class="text-left text-dark-muted border-b border-dark-border">
                                <th class="py-1 px-2">Model</th>
                                <th class="py-1 px-2 text-right">Input</th>
                                <th class="py-1 px-2 text-right">Output</th>
                                <th class="py-1 px-2 text-right">Total</th>
                                <th class="py-1 px-2 text-right w-24">Cost</th>
                                <th class="py-1 px-2 text-right w-16">Reqs</th>
                            </tr>
                        </thead>
                        <tbody>${modelRows}</tbody>
                    </table>
                </div>
            ` : ''}
            ${daySection}
        `;
    }

    document.getElementById('tokenUsage').innerHTML = `
        <div class="bg-dark-card border border-dark-border rounded-lg p-4">
            <div class="flex flex-wrap items-center justify-between gap-3 mb-3">
                <h2 class="text-lg font-semibold">🔥 Token Usage</h2>
                <div class="flex flex-wrap items-center gap-2">
                    <div class="flex gap-1">${scopeBtns}</div>
                    <div class="flex gap-1">${periodBtns}</div>
                    ${modelSelect}
                </div>
            </div>
            ${body}
        </div>
    `;
}

async function setTokenPeriod(days) {
    tokenState.days = days;
    // Period change can change which models exist in the window — refresh dropdown.
    await loadKnownModels();
    loadTokenUsage();
}

async function setTokenScope(scope) {
    const userId = document.getElementById('userSelect').value;
    if (scope === 'me' && !userId) return;
    tokenState.scope = scope;
    await loadKnownModels();
    loadTokenUsage();
}

function setTokenModel(model) {
    tokenState.model = model || '';
    loadTokenUsage();
}

// ── Sticker / emoji editor ──────────────────────────────────────────

async function loadStickers(reset) {
    if (reset) stickerState.offset = 0;
    stickerState.loading = true;
    renderStickerEditor();
    const params = new URLSearchParams({
        limit: String(stickerState.limit),
        offset: String(stickerState.offset),
    });
    if (stickerState.kind) params.set('kind', stickerState.kind);
    if (stickerState.q) params.set('q', stickerState.q);
    try {
        const res = await api(`/api/stickers?${params}`);
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            stickerState.entries = [];
            stickerState.total = 0;
            stickerState.loading = false;
            stickerState.error = err.error || `HTTP ${res.status}`;
            renderStickerEditor();
            return;
        }
        const data = await res.json();
        stickerState.entries = data.entries || [];
        stickerState.total = data.total || 0;
        stickerState.loading = false;
        stickerState.error = null;
        renderStickerEditor();
    } catch (e) {
        console.error('Failed to load stickers:', e);
        stickerState.entries = [];
        stickerState.total = 0;
        stickerState.loading = false;
        stickerState.error = e.message || 'fetch failed';
        renderStickerEditor();
    }
}

function setStickerKind(kind) {
    stickerState.kind = kind || '';
    loadStickers(true);
}

function setStickerSearch(q) {
    stickerState.q = q || '';
    loadStickers(true);
}

function stickerPrev() {
    if (stickerState.offset === 0) return;
    stickerState.offset = Math.max(0, stickerState.offset - stickerState.limit);
    loadStickers(false);
}

function stickerNext() {
    if (stickerState.offset + stickerState.limit >= stickerState.total) return;
    stickerState.offset += stickerState.limit;
    loadStickers(false);
}

// Pre-condense original description per cacheKey. "Shorter"/"Longer"
// refines send the TRUE original alongside the current suggestion so the
// model can pull nuance back in, not just paraphrase the paraphrase.
// Transient by design (page-lifetime); survives grid re-renders.
const condenseOriginals = new Map();
// Last AI suggestion per cacheKey — lets plain Condense distinguish a
// re-roll (textarea still holds our own suggestion → keep the true
// original) from a hand-rewritten description (→ becomes the new original).
// Also drives refine-button visibility (a suggestion provably exists).
const lastSuggestions = new Map();
// In-flight condense/refine requests by cacheKey. A module-level Set —
// NOT DOM state — because grid re-renders (collapse, Hide/Show) replace
// the card and would otherwise silently re-arm its buttons mid-request.
const condenseInFlight = new Set();

/** Write a status line onto the LIVE card for this cacheKey (the grid
 * may have re-rendered mid-request, detaching the captured span — an
 * error written there would vanish silently). Falls back to the
 * captured span when no live card exists (grid collapsed). */
function setCondenseStatus(cacheKey, capturedStatus, text, cls) {
    const liveCard = document.getElementById(`sticker-${cssEscape(cacheKey)}`);
    const el = (liveCard && liveCard.querySelector('[data-field="status"]')) || capturedStatus;
    if (!el) return;
    el.textContent = text;
    el.className = cls;
}

/** Write a condense/refine result into a card: textarea value + re-fit,
 * status line with length arrow, and reveal the Shorter/Longer buttons.
 * `card` may be the originally captured card or a re-rendered live one. */
function applyCondenseResult(card, condensed, prevLen) {
    const ta = card.querySelector('textarea[data-field="description"]');
    const status = card.querySelector('[data-field="status"]');
    const refineSpan = card.querySelector('[data-field="refine"]');
    if (ta) {
        ta.value = condensed;
        ta.style.height = 'auto';
        ta.style.height = Math.min(ta.scrollHeight, 192) + 'px';
    }
    if (status) {
        const arrow = condensed.length < prevLen ? '↓' : condensed.length > prevLen ? '↑' : '→';
        status.textContent = `${arrow} ${prevLen} → ${condensed.length} chars (review & Save)`;
        status.className = 'text-xs text-green-400';
    }
    if (refineSpan) {
        refineSpan.classList.remove('hidden');
        refineSpan.classList.add('inline-flex');
    }
}

async function condenseSticker(cacheKey, btn, direction) {
    const card = document.getElementById(`sticker-${cssEscape(cacheKey)}`);
    if (!card) return;
    const ta = card.querySelector('textarea[data-field="description"]');
    const status = card.querySelector('[data-field="status"]');
    const refineSpan = card.querySelector('[data-field="refine"]');
    if (!ta) return;
    // In-flight guard, keyed by cacheKey so it survives grid re-renders —
    // a second request (Condense during a refine or vice versa) would
    // race two responses (last-writer-wins on the textarea) and clobber
    // the originals map.
    if (condenseInFlight.has(cacheKey)) return;
    const taValue = ta.value;
    if (!taValue.trim()) {
        status.textContent = 'nothing to condense';
        status.className = 'text-xs text-yellow-400';
        return;
    }

    // Plain condense: current textarea text IS the original — remember it,
    // UNLESS it's just our own previous suggestion (re-roll): overwriting
    // then would make later "Longer" pull nuance from a paraphrase instead
    // of the true original. A hand-rewritten description (differs from the
    // last suggestion) legitimately becomes the new original.
    // Refine: send the remembered original + the current suggestion.
    // (Fallback to taValue covers a refine whose original was never mapped.)
    let body;
    if (direction) {
        body = { description: condenseOriginals.get(cacheKey) ?? taValue, current: taValue, direction };
    } else {
        if (taValue !== lastSuggestions.get(cacheKey)) {
            condenseOriginals.set(cacheKey, taValue);
        }
        body = { description: condenseOriginals.get(cacheKey) ?? taValue };
    }

    // Disable ALL condense-family buttons on this card + the textarea
    // while we wait (UI mirror of the Set — a re-rendered card gets the
    // same disabled state from renderStickerCard via condenseInFlight).
    const condenseButtons = [btn, ...card.querySelectorAll('[data-field="condense"], [data-field="refine"] button')]
        .filter((b, i, arr) => arr.indexOf(b) === i);
    condenseButtons.forEach(b => { b.disabled = true; });
    const btnLabel = btn.textContent;
    btn.textContent = '…';
    ta.disabled = true;
    status.textContent = direction ? `asking for ${direction}…` : 'condensing…';
    status.className = 'text-xs text-dark-muted';
    // Added LAST before try so no statement can throw between add and
    // the finally's delete — a leaked key would disable the card's
    // controls on every re-render for the page lifetime.
    condenseInFlight.add(cacheKey);
    try {
        const res = await api(`/api/stickers/${encodeURIComponent(cacheKey)}/condense`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            setCondenseStatus(cacheKey, status, '✗ ' + (err.error || `HTTP ${res.status}`), 'text-xs text-red-400');
            return;
        }
        const data = await res.json();
        lastSuggestions.set(cacheKey, data.condensed);
        // The grid may have been re-rendered while we waited (collapse on
        // user select, Hide/Show) — the captured card is then detached and
        // writing into it silently discards the paid-for condensation.
        const liveCard = document.getElementById(`sticker-${cssEscape(cacheKey)}`);
        if (liveCard !== card) {
            if (liveCard) {
                // A re-rendered card is visible: write into IT, not just
                // state — otherwise the next syncStickerEditsToState would
                // copy its stale textarea back over the state entry and
                // revert the result before it was ever displayed.
                applyCondenseResult(liveCard, data.condensed, taValue.length);
            } else {
                // Grid collapsed: state is the only place; the next
                // expanded render shows it.
                const idx = stickerState.entries.findIndex(e => e.cacheKey === cacheKey);
                if (idx >= 0) stickerState.entries[idx].description = data.condensed;
            }
            return;
        }
        applyCondenseResult(card, data.condensed, taValue.length);
    } catch (e) {
        console.error('Failed to condense sticker:', e);
        setCondenseStatus(cacheKey, status, '✗ ' + (e.message || 'fetch failed'), 'text-xs text-red-400');
    } finally {
        condenseInFlight.delete(cacheKey);
        condenseButtons.forEach(b => { b.disabled = false; });
        btn.textContent = btnLabel;
        ta.disabled = false;
        // A card re-rendered mid-request was TEMPLATED disabled (via
        // condenseInFlight) — the captured references above point at the
        // detached old card, so re-enable the live one explicitly.
        const nowCard = document.getElementById(`sticker-${cssEscape(cacheKey)}`);
        if (nowCard && nowCard !== card) {
            nowCard.querySelectorAll('[data-field="condense"], [data-field="refine"] button').forEach(b => { b.disabled = false; });
            const nowTa = nowCard.querySelector('textarea[data-field="description"]');
            if (nowTa) nowTa.disabled = false;
        }
    }
}

async function saveSticker(cacheKey) {
    const card = document.getElementById(`sticker-${cssEscape(cacheKey)}`);
    if (!card) return;
    const desc = card.querySelector('[data-field="description"]').value;
    const tag = card.querySelector('[data-field="shortTag"]').value;
    const status = card.querySelector('[data-field="status"]');
    status.textContent = 'saving…';
    status.className = 'text-xs text-dark-muted';
    try {
        const res = await api(`/api/stickers/${encodeURIComponent(cacheKey)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ description: desc, shortTag: tag }),
        });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            status.textContent = '✗ ' + (err.error || `HTTP ${res.status}`);
            status.className = 'text-xs text-red-400';
            return;
        }
        const updated = await res.json();
        // Update local state so the corrected badge appears immediately.
        const idx = stickerState.entries.findIndex(e => e.cacheKey === cacheKey);
        if (idx >= 0) stickerState.entries[idx] = updated;
        status.textContent = '✓ saved';
        status.className = 'text-xs text-green-400';
        // Update the corrected badge in-place without redrawing the image.
        const badge = card.querySelector('[data-field="corrected-badge"]');
        if (badge) badge.classList.remove('hidden');
    } catch (e) {
        console.error('Failed to save sticker:', e);
        status.textContent = '✗ ' + (e.message || 'fetch failed');
        status.className = 'text-xs text-red-400';
    }
}

// CSS-safe id slug for cacheKey (cacheKey may contain colons/slashes).
function cssEscape(s) {
    return String(s).replace(/[^a-zA-Z0-9_-]/g, c => '_' + c.charCodeAt(0).toString(16));
}

function stickerKindLabel(k) {
    return ({
        sticker: 'static',
        animated_sticker: 'animated',
        video_sticker: 'video',
        custom_emoji: 'emoji',
    })[k] || k;
}

function renderStickerCard(e) {
    const id = `sticker-${cssEscape(e.cacheKey)}`;
    // Thumbnail: ~64px square, sticker-thumb class scales it on hover.
    // Video kind embeds <video>; everything else uses <img>. Server
    // chooses the content type from magic bytes regardless of kind.
    const thumbBox = `w-16 h-16 object-contain bg-dark-bg rounded sticker-thumb`;
    const imgUrl = `/api/stickers/${encodeURIComponent(e.cacheKey)}/image`;
    let imageEl;
    if (!e.hasImage) {
        imageEl = `<div class="${thumbBox} flex items-center justify-center text-dark-muted text-[10px]">no file</div>`;
    } else if (e.kind === 'video_sticker') {
        imageEl = `<video src="${escapeHtml(imgUrl)}" class="${thumbBox}" autoplay loop muted playsinline></video>`;
    } else {
        // <img> handles PNG/WebP/JPEG/GIF and the server-rendered TGS-as-PNG.
        // Custom emojis can ALSO be WebM (animated) which <img> can't decode —
        // on error, swap to a <video> with the same src so all formats work.
        imageEl = `<img src="${escapeHtml(imgUrl)}" alt="" loading="lazy" class="${thumbBox}" data-video-fallback>`;
    }

    const emojiCell = (e.emojis || []).map(escapeHtml).join('') || '<span class="text-dark-muted text-[10px]">—</span>';
    const correctedBadge = `<span data-field="corrected-badge" class="px-1.5 rounded bg-yellow-700 text-yellow-100 text-[10px] ${e.userCorrected ? '' : 'hidden'}" title="user-corrected">✎</span>`;
    return `
        <div id="${escapeHtml(id)}" class="border-b border-dark-border py-2 flex gap-3 items-start">
            <!-- thumbnail column, hover-zooms in place -->
            <div class="shrink-0 w-16">${imageEl}</div>

            <!-- content column -->
            <div class="flex-1 min-w-0 flex flex-col gap-1">
                <!-- meta row: emojis, kind, pack, badges, used, condense, save -->
                <div class="flex items-center gap-2 text-xs flex-wrap">
                    <span class="text-base leading-none">${emojiCell}</span>
                    <span class="px-1.5 py-0.5 bg-dark-bg rounded text-dark-muted">${escapeHtml(stickerKindLabel(e.kind))}</span>
                    ${e.setName ? `<span class="text-dark-muted truncate max-w-[16rem]" title="${escapeHtml(e.setName)}">${escapeHtml(e.setName)}</span>` : ''}
                    ${correctedBadge}
                    <span class="text-dark-muted ml-auto">used ${escapeHtml(e.usedCount)}×</span>
                    <span data-field="status" class="text-dark-muted"></span>
                    <!-- refine buttons: hidden until a condense SUGGESTION exists
                         (lastSuggestions is set only on success — condenseOriginals
                         is set before the request and would show them on failure).
                         Map lookups run at template-build time, not in HTML.
                         inFlight mirrors the condenseInFlight lock across re-renders. -->
                    <span data-field="refine" class="${lastSuggestions.has(e.cacheKey) ? 'inline-flex' : 'hidden'} items-center gap-1">
                        <button data-condense="${escapeHtml(e.cacheKey)}" data-direction="shorter"
                            ${condenseInFlight.has(e.cacheKey) ? 'disabled' : ''}
                            title="Re-ask AI: make the suggestion shorter"
                            class="bg-purple-900 hover:bg-purple-800 px-2 py-0.5 rounded">Shorter</button>
                        <button data-condense="${escapeHtml(e.cacheKey)}" data-direction="longer"
                            ${condenseInFlight.has(e.cacheKey) ? 'disabled' : ''}
                            title="Re-ask AI: make the suggestion longer (pull nuance back from the original)"
                            class="bg-purple-900 hover:bg-purple-800 px-2 py-0.5 rounded">Longer</button>
                    </span>
                    <button data-field="condense" data-condense="${escapeHtml(e.cacheKey)}" data-direction=""
                        ${condenseInFlight.has(e.cacheKey) ? 'disabled' : ''}
                        title="AI-condense the description focusing on meaning, not visual detail"
                        class="bg-purple-700 hover:bg-purple-800 px-3 py-0.5 rounded">Condense</button>
                    <button data-save-sticker="${escapeHtml(e.cacheKey)}"
                        class="bg-blue-600 hover:bg-blue-700 px-3 py-0.5 rounded">Save</button>
                </div>
                <!-- description, full-width, 2 rows tall by default — auto-grows on input -->
                <textarea data-field="description" ${condenseInFlight.has(e.cacheKey) ? 'disabled' : ''}
                    class="bg-dark-bg border border-dark-border rounded px-2 py-1 text-xs w-full resize-y min-h-[2.25rem] max-h-48 overflow-y-auto"
                    rows="2" placeholder="description"
                    data-sticker-resize>${escapeTextified(e.description || '')}</textarea>
                <!-- short tag row -->
                <input data-field="shortTag" type="text" value="${escapeTextified(e.shortTag || '')}"
                    class="bg-dark-bg border border-dark-border rounded px-2 py-1 text-xs w-full"
                    placeholder="short tag">
            </div>
        </div>
    `;
}

function toggleStickerEditor() {
    stickerCollapsed = !stickerCollapsed;
    renderStickerEditor();
}

/** Copy unsaved description/shortTag edits from the live grid back into
 * stickerState.entries so an innerHTML re-render (collapse on user
 * select, Hide, pagination) doesn't silently destroy them — the next
 * expanded render rebuilds cards from entries. */
function syncStickerEditsToState() {
    document.querySelectorAll('#stickerEditor [id^="sticker-"]').forEach(card => {
        const desc = card.querySelector('textarea[data-field="description"]');
        const tag = card.querySelector('input[data-field="shortTag"]');
        if (!desc && !tag) return;
        const entry = stickerState.entries.find(e => `sticker-${cssEscape(e.cacheKey)}` === card.id);
        if (!entry) return; // page already flipped under this card
        if (desc) entry.description = desc.value;
        if (tag) entry.shortTag = tag.value;
    });
}

function renderStickerEditor() {
    syncStickerEditsToState();
    const errMsg = stickerState.error;
    if (stickerCollapsed) {
        const filterNote = (stickerState.q || stickerState.kind) ? ' matching' : '';
        const errChip = errMsg
            ? `<span class="text-xs text-red-400">load failed</span>`
            : `<span class="text-xs text-dark-muted font-normal">(${escapeHtml(stickerState.total)}${filterNote})</span>`;
        document.getElementById('stickerEditor').innerHTML = `
            <div class="bg-dark-card border border-dark-border rounded-lg px-4 py-2 flex items-center justify-between">
                <h2 class="text-lg font-semibold">🎴 Stickers &amp; Emoji ${errChip}</h2>
                <button data-action="toggleStickerEditor"
                    class="bg-dark-bg border border-dark-border rounded px-2 py-1 text-xs hover:bg-dark-border">Show</button>
            </div>
        `;
        return;
    }
    const kindOpts = [
        { value: '', label: 'All kinds' },
        { value: 'sticker', label: 'Static' },
        { value: 'animated_sticker', label: 'Animated' },
        { value: 'video_sticker', label: 'Video' },
        { value: 'custom_emoji', label: 'Custom emoji' },
    ];
    const kindSelect = `
        <select data-sticker-kind
            class="bg-dark-bg border border-dark-border rounded px-2 py-1 text-xs">
            ${kindOpts.map(o => `<option value="${escapeHtml(o.value)}" ${stickerState.kind === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
        </select>
    `;
    const searchInput = `
        <input type="text" id="stickerSearch" value="${escapeHtml(stickerState.q)}"
            placeholder="search description / pack / emoji…"
            class="bg-dark-bg border border-dark-border rounded px-2 py-1 text-xs w-64"
            data-sticker-search>
    `;

    const pageStart = stickerState.total === 0 ? 0 : stickerState.offset + 1;
    const pageEnd = Math.min(stickerState.total, stickerState.offset + stickerState.entries.length);
    const pager = `
        <div class="flex items-center gap-2 text-xs text-dark-muted">
            <span>${escapeHtml(pageStart)}–${escapeHtml(pageEnd)} of ${escapeHtml(stickerState.total)}</span>
            <button data-action="stickerPrev" ${stickerState.offset === 0 ? 'disabled' : ''}
                class="bg-dark-bg border border-dark-border rounded px-2 py-1 ${stickerState.offset === 0 ? 'opacity-50 cursor-not-allowed' : 'hover:bg-dark-border'}">←</button>
            <button data-action="stickerNext" ${(stickerState.offset + stickerState.limit) >= stickerState.total ? 'disabled' : ''}
                class="bg-dark-bg border border-dark-border rounded px-2 py-1 ${(stickerState.offset + stickerState.limit) >= stickerState.total ? 'opacity-50 cursor-not-allowed' : 'hover:bg-dark-border'}">→</button>
        </div>
    `;

    let body;
    if (errMsg) {
        body = `<p class="text-red-400 text-sm">${escapeHtml(errMsg)}</p>`;
    } else if (stickerState.loading && stickerState.entries.length === 0) {
        body = `<p class="text-dark-muted text-sm">Loading…</p>`;
    } else if (stickerState.entries.length === 0) {
        body = `<p class="text-dark-muted text-sm">No stickers match.</p>`;
    } else {
        body = `<div class="flex flex-col">${stickerState.entries.map(renderStickerCard).join('')}</div>`;
    }

    // Preserve search input focus + caret across re-renders.
    const prevSearch = document.getElementById('stickerSearch');
    const wasFocused = prevSearch && document.activeElement === prevSearch;
    const caret = wasFocused ? prevSearch.selectionStart : null;

    document.getElementById('stickerEditor').innerHTML = `
        <div class="bg-dark-card border border-dark-border rounded-lg p-4">
            <div class="flex flex-wrap items-center justify-between gap-3 mb-3">
                <h2 class="text-lg font-semibold">🎴 Stickers &amp; Emoji</h2>
                <div class="flex flex-wrap items-center gap-2">
                    ${kindSelect}
                    ${searchInput}
                    ${pager}
                    <button data-action="toggleStickerEditor"
                        class="bg-dark-bg border border-dark-border rounded px-2 py-1 text-xs hover:bg-dark-border">Hide</button>
                </div>
            </div>
            ${body}
        </div>
    `;

    if (wasFocused) {
        const newSearch = document.getElementById('stickerSearch');
        if (newSearch) {
            newSearch.focus();
            if (caret != null) newSearch.setSelectionRange(caret, caret);
        }
    }

    // Grow each description textarea to fit its content (capped at
    // max-h-48 so a runaway description can't blow up the page).
    // Defer to rAF so flex layout has settled before scrollHeight is
    // measured — measuring during the same tick as the innerHTML write
    // gives bogus heights because the column width hasn't computed yet.
    requestAnimationFrame(() => {
        document.querySelectorAll('#stickerEditor textarea[data-field="description"]').forEach(ta => {
            ta.style.height = 'auto';
            ta.style.height = Math.min(ta.scrollHeight, 192) + 'px';
        });
    });
}

// Load user data
async function loadUserData() {
    const userId = document.getElementById('userSelect').value;
    if (!userId) return;

    try {
        const res = await api(`/api/users/${userId}`);
        currentUser = await res.json();
        renderContent();
    } catch (e) {
        console.error('Failed to load user:', e);
    }
}

// Render all sections
function renderContent() {
    if (!currentUser) return;

    document.getElementById('content').innerHTML = `
        ${renderGoal()}
        ${renderTasks()}
        ${renderRoutines()}
        ${renderStats()}
        ${renderImages()}
        ${renderMemory()}
        ${renderMessages()}
    `;

    // Auto-resize textareas after render
    setTimeout(initTextareas, 0);
}

// Goal section
function renderGoal() {
    return `
        <div class="bg-dark-card border border-dark-border rounded-lg p-4">
            <h2 class="text-lg font-semibold mb-2">Goal</h2>
            <p class="text-dark-muted">${escapeTextified(currentUser.goal || 'No goal set')}</p>
        </div>
    `;
}

// Tasks section
function renderTasks() {
    if (!currentUser.tasks.length) {
        return `
            <div class="bg-dark-card border border-dark-border rounded-lg p-4">
                <h2 class="text-lg font-semibold mb-2">Tasks</h2>
                <p class="text-dark-muted">No tasks</p>
            </div>
        `;
    }

    const statusColors = {
        pending: 'bg-yellow-600',
        completed: 'bg-green-600',
        failed: 'bg-red-600',
        needs_replanning: 'bg-purple-600'
    };

    const rows = currentUser.tasks.map((t, i) => `
        <tr class="border-b border-dark-border" id="task-${escapeHtml(t.id)}">
            <td class="py-2 px-2">
                <span class="px-2 py-1 rounded text-xs ${escapeHtml(statusColors[t.status] || 'bg-gray-600')}">${escapeHtml(t.status)}</span>
            </td>
            <td class="py-2 px-2">
                <input type="text" value="${escapeTextified(t.name)}"
                    class="bg-transparent border-b border-transparent hover:border-dark-border focus:border-blue-500 outline-none w-full"
                    data-task-id="${escapeHtml(t.id)}" data-field="name" data-update-task="${escapeHtml(t.id)}" data-update-field="name">
            </td>
            <td class="py-2 px-2 text-sm text-dark-muted">
                ${escapeHtml(t.pingAt ? new Date(t.pingAt).toLocaleString('en-GB', {timeZone: 'Europe/Warsaw'}) : '-')}
            </td>
            <td class="py-2 px-2">
                <select class="bg-dark-bg border border-dark-border rounded px-2 py-1 text-xs"
                    data-update-task="${escapeHtml(t.id)}" data-update-field="status">
                    ${['pending', 'completed', 'failed', 'needs_replanning', 'cancelled'].map(s =>
                        `<option value="${escapeHtml(s)}" ${t.status === s ? 'selected' : ''}>${escapeHtml(s)}</option>`
                    ).join('')}
                </select>
            </td>
        </tr>
    `).join('');

    return `
        <div class="bg-dark-card border border-dark-border rounded-lg p-4">
            <h2 class="text-lg font-semibold mb-3">Tasks (${escapeHtml(currentUser.tasks.length)})</h2>
            <div class="overflow-x-auto">
                <table class="w-full text-sm">
                    <thead>
                        <tr class="text-left text-dark-muted border-b border-dark-border">
                            <th class="py-2 px-2 w-24">Status</th>
                            <th class="py-2 px-2">Name</th>
                            <th class="py-2 px-2 w-40">Ping At</th>
                            <th class="py-2 px-2 w-32">Change</th>
                        </tr>
                    </thead>
                    <tbody>${rows}</tbody>
                </table>
            </div>
        </div>
    `;
}

// Routines section (read-only)
function renderRoutines() {
    if (!currentUser.routines.length) {
        return `
            <div class="bg-dark-card border border-dark-border rounded-lg p-4">
                <h2 class="text-lg font-semibold mb-2">Routines</h2>
                <p class="text-dark-muted">No routines</p>
            </div>
        `;
    }

    const rows = currentUser.routines.map(r => `
        <tr class="border-b border-dark-border">
            <td class="py-2 px-2">
                <span class="px-2 py-1 rounded text-xs ${r.isActive ? 'bg-green-600' : 'bg-gray-600'}">
                    ${r.isActive ? 'active' : 'inactive'}
                </span>
            </td>
            <td class="py-2 px-2">${escapeTextified(r.name)}</td>
            <td class="py-2 px-2 text-dark-muted font-mono text-xs">${escapeHtml(r.cron)}</td>
            <td class="py-2 px-2 text-sm">
                <span class="text-green-400">${escapeHtml(r.stats?.completed || 0)}</span> /
                <span class="text-red-400">${escapeHtml(r.stats?.failed || 0)}</span>
            </td>
        </tr>
    `).join('');

    return `
        <div class="bg-dark-card border border-dark-border rounded-lg p-4">
            <h2 class="text-lg font-semibold mb-3">Routines (${escapeHtml(currentUser.routines.length)}) <span class="text-dark-muted text-sm font-normal">read-only</span></h2>
            <div class="overflow-x-auto">
                <table class="w-full text-sm">
                    <thead>
                        <tr class="text-left text-dark-muted border-b border-dark-border">
                            <th class="py-2 px-2 w-20">Status</th>
                            <th class="py-2 px-2">Name</th>
                            <th class="py-2 px-2 w-32">Cron</th>
                            <th class="py-2 px-2 w-20">Stats</th>
                        </tr>
                    </thead>
                    <tbody>${rows}</tbody>
                </table>
            </div>
        </div>
    `;
}

// Memory section
function renderMemory() {
    const entries = Object.entries(currentUser.memory || {});
    if (!entries.length) {
        return `
            <div class="bg-dark-card border border-dark-border rounded-lg p-4">
                <h2 class="text-lg font-semibold mb-2">Memory</h2>
                <p class="text-dark-muted">No memory entries</p>
            </div>
        `;
    }

    const rows = entries.map(([key, value]) => `
        <tr class="border-b border-dark-border">
            <td class="py-2 px-2 font-mono text-sm text-blue-400">${escapeTextified(key)}</td>
            <td class="py-2 px-2">
                <input type="text" value="${escapeTextified(value)}"
                    class="bg-transparent border-b border-transparent hover:border-dark-border focus:border-blue-500 outline-none w-full"
                    data-memory-key="${escapeHtml(key)}">
            </td>
        </tr>
    `).join('');

    return `
        <div class="bg-dark-card border border-dark-border rounded-lg p-4">
            <h2 class="text-lg font-semibold mb-3">Memory (${escapeHtml(entries.length)})</h2>
            <table class="w-full text-sm">
                <thead>
                    <tr class="text-left text-dark-muted border-b border-dark-border">
                        <th class="py-2 px-2 w-40">Key</th>
                        <th class="py-2 px-2">Value</th>
                    </tr>
                </thead>
                <tbody>${rows}</tbody>
            </table>
        </div>
    `;
}

// Stats section (read-only)
function renderStats() {
    if (!currentUser.stats || !currentUser.stats.length) {
        return `
            <div class="bg-dark-card border border-dark-border rounded-lg p-4">
                <h2 class="text-lg font-semibold mb-2">📊 Stats</h2>
                <p class="text-dark-muted">No stats tracked yet</p>
            </div>
        `;
    }

    const rows = currentUser.stats.map(s => `
        <tr class="border-b border-dark-border">
            <td class="py-2 px-2 font-medium">${escapeTextified(s.name)}</td>
            <td class="py-2 px-2">${escapeHtml(s.lastValue != null ? s.lastValue : '—')}${s.unit ? ' ' + escapeTextified(s.unit) : ''}</td>
            <td class="py-2 px-2 text-dark-muted">${escapeHtml(s.totalEntries)}</td>
            <td class="py-2 px-2 text-dark-muted text-xs">${escapeHtml(s.lastRecorded ? new Date(s.lastRecorded).toLocaleString('en-GB', {timeZone: 'Europe/Warsaw'}) : '—')}</td>
        </tr>
    `).join('');

    return `
        <div class="bg-dark-card border border-dark-border rounded-lg p-4">
            <h2 class="text-lg font-semibold mb-3">📊 Stats (${escapeHtml(currentUser.stats.length)}) <span class="text-dark-muted text-sm font-normal">read-only</span></h2>
            <table class="w-full text-sm">
                <thead>
                    <tr class="text-left text-dark-muted border-b border-dark-border">
                        <th class="py-2 px-2">Name</th>
                        <th class="py-2 px-2">Last Value</th>
                        <th class="py-2 px-2 w-20">Entries</th>
                        <th class="py-2 px-2 w-40">Last Recorded</th>
                    </tr>
                </thead>
                <tbody>${rows}</tbody>
            </table>
        </div>
    `;
}

// Image cache section (read-only)
function renderImages() {
    if (!currentUser.images || !currentUser.images.length) {
        return `
            <div class="bg-dark-card border border-dark-border rounded-lg p-4">
                <h2 class="text-lg font-semibold mb-2">🖼️ Recent Images</h2>
                <p class="text-dark-muted">No cached images</p>
            </div>
        `;
    }

    const rows = currentUser.images.map((img, i) => `
        <tr class="border-b border-dark-border">
            <td class="py-2 px-2 text-dark-muted">${escapeHtml(i)}</td>
            <td class="py-2 px-2 font-mono text-xs truncate max-w-[200px]">${escapeHtml(img.fileId)}</td>
            <td class="py-2 px-2 text-sm">${escapeHtml(img.caption) || '<span class="text-dark-muted">—</span>'}</td>
            <td class="py-2 px-2 text-sm truncate max-w-[250px]">${escapeHtml(img.description) || '—'}</td>
            <td class="py-2 px-2 text-dark-muted text-xs">${escapeHtml(new Date(img.timestamp).toLocaleString('en-GB', {timeZone: 'Europe/Warsaw'}))}</td>
        </tr>
    `).join('');

    return `
        <div class="bg-dark-card border border-dark-border rounded-lg p-4">
            <h2 class="text-lg font-semibold mb-3">🖼️ Recent Images (${escapeHtml(currentUser.images.length)}) <span class="text-dark-muted text-sm font-normal">read-only</span></h2>
            <div class="overflow-x-auto">
                <table class="w-full text-sm">
                    <thead>
                        <tr class="text-left text-dark-muted border-b border-dark-border">
                            <th class="py-2 px-2 w-10">#</th>
                            <th class="py-2 px-2">File ID</th>
                            <th class="py-2 px-2">Caption</th>
                            <th class="py-2 px-2">Description</th>
                            <th class="py-2 px-2 w-36">Time</th>
                        </tr>
                    </thead>
                    <tbody>${rows}</tbody>
                </table>
            </div>
        </div>
    `;
}

// Messages section (uses message IDs for editing)
function renderMessages() {
    if (!currentUser.messages.length) {
        return `
            <div class="bg-dark-card border border-dark-border rounded-lg p-4">
                <h2 class="text-lg font-semibold mb-2">Messages</h2>
                <p class="text-dark-muted">No messages</p>
            </div>
        `;
    }

    const rows = currentUser.messages.map(m => `
        <div class="border-b border-dark-border py-3" id="msg-${escapeHtml(m.id)}">
            <div class="flex items-start gap-3">
                <span class="px-2 py-1 rounded text-xs ${m.role === 'user' ? 'bg-blue-600' : 'bg-green-600'} shrink-0">
                    ${escapeHtml(m.role)}
                </span>
                <div class="flex-1 min-w-0">
                    <textarea
                        class="bg-transparent border border-transparent hover:border-dark-border focus:border-blue-500 outline-none w-full resize-none rounded p-1 overflow-hidden"
                        rows="1"
                        data-message-id="${escapeHtml(m.id)}"
                    >${escapeHtml(m.content)}</textarea>
                    <div class="text-xs text-dark-muted mt-1">
                        ${escapeHtml(m.timestamp ? new Date(m.timestamp).toLocaleString('en-GB', {timeZone: 'Europe/Warsaw'}) : '')}
                    </div>
                </div>
            </div>
        </div>
    `).join('');

    return `
        <div class="bg-dark-card border border-dark-border rounded-lg p-4">
            <h2 class="text-lg font-semibold mb-3">Messages (${escapeHtml(currentUser.messages.length)})</h2>
            <div>${rows}</div>
        </div>
    `;
}

// Update functions
async function updateTask(taskId, field, value) {
    const userId = document.getElementById('userSelect').value;
    try {
        await api(`/api/users/${userId}/tasks/${taskId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ [field]: value })
        });
        // Update local state
        const task = currentUser.tasks.find(t => t.id === taskId);
        if (task) task[field] = value;
        showSaved(`task-${taskId}`);
    } catch (e) {
        console.error('Failed to update task:', e);
    }
}

async function updateMemory(key, value) {
    const userId = document.getElementById('userSelect').value;
    try {
        await api(`/api/users/${userId}/memory/${encodeURIComponent(key)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ value })
        });
        currentUser.memory[key] = value;
    } catch (e) {
        console.error('Failed to update memory:', e);
    }
}

async function updateMessage(messageId, content) {
    const userId = document.getElementById('userSelect').value;
    try {
        await api(`/api/users/${userId}/messages/${messageId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content })
        });
        const msg = currentUser.messages.find(m => m.id === messageId);
        if (msg) msg.content = content;
        showSaved(`msg-${messageId}`);
    } catch (e) {
        console.error('Failed to update message:', e);
    }
}

function showSaved(elementId) {
    const el = document.getElementById(elementId);
    if (el) {
        el.classList.add('editing');
        setTimeout(() => el.classList.remove('editing'), 500);
    }
}

// textify stores escaped text. Decode one layer, then escape for the HTML context.
function escapeTextified(str) {
    return escapeHtml(String(str ?? '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&'));
}

function escapeHtml(str) {
    if (str == null) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function autoResize(textarea) {
    textarea.style.height = 'auto';
    textarea.style.height = textarea.scrollHeight + 'px';
}

// Auto-resize all textareas after render
function initTextareas() {
    document.querySelectorAll('textarea').forEach(ta => {
        autoResize(ta);
        ta.addEventListener('input', () => autoResize(ta));
    });
}

// Initialize
document.getElementById('userSelect').addEventListener('change', async () => {
    // Collapse the sticker grid while a user is selected so their data
    // (goal, tasks, history) isn't a full screen of scrolling away;
    // expand it back when the user is deselected.
    stickerCollapsed = !!document.getElementById('userSelect').value;
    renderStickerEditor();
    loadUserData();
    // Scope-affecting change → refresh model list + token report.
    await loadKnownModels();
    loadTokenUsage();
});


document.addEventListener('click', event => {
    const el = event.target.closest('button');
    if (!el || el.disabled) return;
    const actions = {loadUserData, toggleStickerEditor, stickerPrev, stickerNext};
    if (Object.hasOwn(actions, el.dataset.action)) void actions[el.dataset.action]();
    if (el.dataset.tokenDays) setTokenPeriod(Number(el.dataset.tokenDays));
    if (el.dataset.tokenScope) setTokenScope(el.dataset.tokenScope);
    if (el.dataset.condense) void condenseSticker(el.dataset.condense, el, el.dataset.direction || undefined);
    if (el.dataset.saveSticker) void saveSticker(el.dataset.saveSticker);
});
document.addEventListener('change', event => {
    const el = event.target;
    if (el.hasAttribute('data-token-model')) setTokenModel(el.value);
    if (el.hasAttribute('data-sticker-kind')) setStickerKind(el.value);
    if (el.hasAttribute('data-update-task')) void updateTask(el.dataset.updateTask, el.dataset.updateField, el.value);
    if (el.hasAttribute('data-memory-key')) void updateMemory(el.dataset.memoryKey, el.value);
    if (el.hasAttribute('data-message-id')) void updateMessage(Number(el.dataset.messageId), el.value);
});
document.addEventListener('input', event => {
    const el = event.target;
    if (el.hasAttribute('data-sticker-resize')) { el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, 192) + 'px'; }
    if (el.hasAttribute('data-sticker-search')) { clearTimeout(el._t); el._t = setTimeout(() => setStickerSearch(el.value), 250); }
});
document.addEventListener('error', event => {
    const el = event.target;
    if (!(el instanceof HTMLImageElement) || !el.hasAttribute('data-video-fallback')) return;
    const video = document.createElement('video');
    video.src = el.src; video.className = el.className;
    video.autoplay = true; video.loop = true; video.muted = true; video.playsInline = true;
    video.addEventListener('error', () => {
        const fallback = document.createElement('span'); fallback.className = el.className; fallback.textContent = 'Load failed'; video.replaceWith(fallback);
    });
    el.replaceWith(video);
}, true);
new MutationObserver(() => {
    document.querySelectorAll('[data-width]').forEach(el => {el.style.width = Number(el.dataset.width) + '%'; el.removeAttribute('data-width');});
}).observe(document.body, {subtree: true, childList: true});
