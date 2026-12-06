/* Local SVG charts. All labels and values are escaped before entering markup. */
window.wolfCharts = (() => {
    const colors = ['#60a5fa', '#c084fc', '#4ade80', '#fbbf24', '#fb7185', '#2dd4bf', '#94a3b8'];
    const esc = value => String(value).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
    function stackedBar(title, rows, keys) {
        const width = Math.max(640, rows.length * 18 + 80), height = 220;
        const sums = rows.map(row => keys.reduce((sum, key) => sum + Math.max(0, Number(row[key]) || 0), 0));
        const max = Math.max(...sums, 0.000001), step = (width - 80) / Math.max(rows.length, 1);
        const labelStep = Math.max(1, Math.ceil(rows.length / 8));
        let marks = `<text x="8" y="20">${esc(max < 1 ? max.toFixed(4) : max.toFixed(1))}</text><text x="30" y="181">0</text>`;
        rows.forEach((row, i) => {
            let y = 175;
            keys.forEach((key, j) => {
                const value = Number(row[key]) || 0, barHeight = Math.max(0, value) / max * 145;
                y -= barHeight;
                marks += `<rect x="${65 + i * step}" y="${y}" width="${Math.max(1, step - 5)}" height="${barHeight}" fill="${colors[j % colors.length]}"><title>${esc(row.day)}: ${esc(key)} ${esc(value.toFixed(6))}</title></rect>`;
            });
            if (i === 0 || (i % labelStep === 0 && i < rows.length - labelStep) || i === rows.length - 1)
                marks += `<text x="${65 + i * step}" y="202">${esc(row.day.slice(5))}</text>`;
        });
        return `<div class="chart-scroll"><svg role="img" width="${width}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg"><title>${esc(title)}</title><g fill="#e2e8f0" font-size="12" font-family="system-ui,sans-serif">${marks}</g></svg></div><div class="chart-legend">${keys.map((key, i) => `<span><svg width="12" height="12" aria-hidden="true"><rect width="12" height="12" fill="${colors[i % colors.length]}"/></svg> ${esc(key)}</span>`).join('')}</div>`;
    }
    function sparkline(title, rows) {
        if (!rows.length) return '<span class="text-dark-muted">No snapshots yet</span>';
        const max = Math.max(1, ...rows.map(row => row.rows));
        const points = rows.map((row, i) => `${8 + i / Math.max(1, rows.length - 1) * 180},${42 - row.rows / max * 32}`).join(' ');
        return `<svg role="img" width="200" height="70" viewBox="0 0 200 70"><title>${esc(title)}: ${rows.map(r => `${esc(r.day)} ${r.rows}`).join(', ')}</title><polyline points="${points}" fill="none" stroke="#60a5fa" stroke-width="2"/><circle cx="${8 + (rows.length === 1 ? 0 : 180)}" cy="${42 - rows.at(-1).rows / max * 32}" r="3" fill="#60a5fa"/><g fill="#e2e8f0" font-size="12"><text x="8" y="62">${esc(rows[0].day.slice(5))}</text><text x="140" y="62">${esc(rows.at(-1).day.slice(5))}</text></g></svg>`;
    }
    return {stackedBar, bar: (title, rows, key) => stackedBar(title, rows, [key]), sparkline};
})();
