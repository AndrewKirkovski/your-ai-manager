import { DateTime } from 'luxon';
import type { LuxmedTerm } from './luxmedAdapter';
import type { FeasibleSlot, TravelEstimate } from './luxmedAvailability';
import { escapeHtml } from './telegramFormat';

const modes: Record<string, string> = {
    TRAM: 'трамвай', BUS: 'автобус', TROLLEYBUS: 'троллейбус', SUBWAY: 'метро',
    METRO_RAIL: 'метро', RAIL: 'поезд', HEAVY_RAIL: 'поезд', COMMUTER_TRAIN: 'электричка',
    HIGH_SPEED_TRAIN: 'поезд', FERRY: 'паром', WALK: 'пешком', OTHER: 'транспорт',
};
const time = (at: number) => DateTime.fromMillis(at, { zone: 'Europe/Warsaw' }).toFormat('HH:mm');
function routeText(route: TravelEstimate): string {
    if (route.query.mode === 'taxi') return 'такси';
    if (route.transitLegs?.length) return route.transitLegs
        .map(leg => `${modes[leg.mode] || 'транспорт'}${leg.line ? ` ${leg.line}` : ''}`).join(' → ');
    return route.distanceMeters === 0 ? 'без поездки' : 'общественный транспорт (линии не указаны)';
}

export function bookingDetails(service: string, term: LuxmedTerm | undefined, journey: FeasibleSlot): string {
    const doctor = term?.term.doctor;
    const name = doctor?.name || [doctor?.academicTitle, doctor?.firstName, doctor?.lastName].filter(Boolean).join(' ') || 'врач не указан';
    const address = journey.slot.telemedicine ? null : journey.legs[0]?.query.to.address;
    const lines = [
        `Услуга: ${service}. Врач: ${name}.`,
        `Клиника: ${term?.term.clinic || (journey.slot.telemedicine ? 'телемедицина' : 'название не указано')}${address ? `. Адрес: ${address}` : ''}.`,
        `Когда: ${DateTime.fromMillis(journey.slot.start, { zone: 'Europe/Warsaw' }).setLocale('ru').toFormat('cccc dd.MM.yyyy HH:mm')} (Варшава).`,
        journey.slot.telemedicine ? `Подключиться не позже ${time(journey.slot.start)}.` : `Выходить не позже ${time(journey.leaveAt)}.`,
        `Туда: ${journey.legs[0] ? routeText(journey.legs[0]) : 'маршрут не указан'}.`,
    ].map(escapeHtml);
    if (journey.legs[1] && Number.isFinite(journey.returnAt)) {
        lines.push(escapeHtml(`Обратно: ${time(journey.returnAt)}. Маршрут: ${routeText(journey.legs[1])}.`));
    }
    if (address) {
        const url = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
        lines.push(`<a href="${escapeHtml(url)}">Клиника на Google Maps</a>`);
    }
    return lines.join('\n');
}
