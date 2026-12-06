import { DateTime } from 'luxon';
import { BOOKING_ZONE, compareFeasible, type FeasibleSlot } from './luxmedAvailability';

const MODEL = 'typesafe/jev-1.13';
let rulesOnlyRecorded = false;
const preferenceCodes = new Map<string, string>([
    ['morning', 'morning'], ['prefer morning', 'morning'], ['rano', 'morning'],
    ['утром', 'morning'], ['предпочитаю утром', 'morning'], ['лучше утром', 'morning'],
    ['утро', 'morning'], ['предпочитаю утро', 'morning'], ['по утрам', 'morning'],
    ['afternoon', 'afternoon'], ['prefer afternoon', 'afternoon'], ['po południu', 'afternoon'],
    ['после обеда', 'afternoon'], ['предпочитаю после обеда', 'afternoon'], ['лучше после обеда', 'afternoon'],
    ['днем', 'afternoon'], ['днём', 'afternoon'], ['во второй половине дня', 'afternoon'],
    ['evening', 'evening'], ['prefer evening', 'evening'], ['wieczorem', 'evening'],
    ['вечером', 'evening'], ['предпочитаю вечером', 'evening'], ['лучше вечером', 'evening'],
    ['вечер', 'evening'], ['предпочитаю вечер', 'evening'], ['по вечерам', 'evening'],
    ['shortest journey', 'short_journey'], ['prefer shortest journey', 'short_journey'],
    ['prefer a short journey', 'short_journey'],
    ['короткая дорога', 'short_journey'], ['предпочитаю короткую дорогу', 'short_journey'],
    ['more time between commitments', 'more_buffer'], ['prefer more buffer', 'more_buffer'],
    ['больше времени между делами', 'more_buffer'], ['больше запаса времени', 'more_buffer'],
]);
export function jevPreferenceCodes(preferences: string[]): string[] {
    // Only these fixed categories leave the bot. Free-form schedule or medical
    // prose stays local and deterministic fallback still applies.
    return [...new Set(preferences.map(p => preferenceCodes.get(p.trim().toLocaleLowerCase())).filter((v): v is string => !!v))];
}
export async function rankWithJev(candidates: FeasibleSlot[], preferences: string[], _revision: number, options: { key?: string; fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<{ candidate: FeasibleSlot; source: 'jev' | 'rules' } | null> {
    const sorted = [...candidates].sort(compareFeasible);
    if (!sorted.length) return null;
    const group = sorted.filter(c => c.day === sorted[0].day && c.taxiLegs === sorted[0].taxiLegs).slice(0, 5);
    const fallback = { candidate: sorted[0], source: 'rules' as const };
    const key = options.key ?? process.env.OPENROUTER_API_KEY;
    if (!key && !rulesOnlyRecorded) {
        // Keep this standalone ranker from opening the database on import.
        const { recordEvent } = await import('./eventLog');
        if (!rulesOnlyRecorded) recordEvent('luxmed_jev_rules_only', 'info');
        rulesOnlyRecorded = true;
    }
    const safePreferences = jevPreferenceCodes(preferences);
    if (!key || group.length === 1 || !safePreferences.length) return fallback;
    const facts = group.map((c, i) => ({
        id: `c${i}`, time: DateTime.fromMillis(c.slot.start, { zone: BOOKING_ZONE }).toFormat('HH:mm'),
        travelMinutes: Math.ceil(c.travelSeconds / 60), taxiLegs: c.taxiLegs,
        spareMinutes: Math.floor((c.slot.start - c.leaveAt) / 60000), telemedicine: c.slot.telemedicine
    }));
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const result = await Promise.race([
            (async () => {
                const response = await (options.fetch || fetch)('https://openrouter.ai/api/alpha/decisions', {
                    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, signal: controller.signal,
                    body: JSON.stringify({ model: MODEL, state: { preferences: safePreferences, candidates: facts }, questions: Object.fromEntries(facts.map(c => [c.id, { type: 'score', instructions: `Rate how well candidate ${c.id} matches the user's soft preferences. All candidates already satisfy the hard rules.`, criteria: ['Poor match', 'Somewhat poor match', 'Neutral match', 'Good match', 'Best match'] }])) }),
                });
                if (!response.ok) throw new Error(`Jev HTTP ${response.status}`);
                return await response.json() as any;
            })(),
            new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('Jev deadline')); }, options.timeoutMs ?? 800); }),
        ]);
        if (typeof result.model !== 'string' || !/^typesafe\/jev-1\.13(?:-|$)/.test(result.model))
            throw new Error('Unexpected Jev model');
        const scores = facts.map(c => {
            const a = result.answers?.[c.id];
            const keys = Object.keys(a?.probabilities || {});
            const probabilities = keys.map(key => a.probabilities[key]) as number[];
            if (a?.type !== 'score' || !Number.isFinite(a.score) || a.score < 0 || a.score > 4 || !Number.isFinite(a.confidence) || a.confidence < 0.6 || a.confidence > 1
                || keys.length !== 5 || ['0', '1', '2', '3', '4'].some(key => !keys.includes(key))
                || probabilities.some(p => !Number.isFinite(p) || p < 0 || p > 1) || Math.abs(probabilities.reduce((a, b) => a + b, 0) - 1) > 0.02) throw new Error('Invalid Jev ranking');
            return { id: c.id, score: a.score as number };
        }).sort((a, b) => b.score - a.score);
        return { candidate: group[Number(scores[0].id.slice(1))], source: 'jev' };
    } catch { console.warn('[LuxMed Jev] Ranking unavailable; using confirmed rules'); return fallback; }
    finally { if (timer) clearTimeout(timer); }
}
