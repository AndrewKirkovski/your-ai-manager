import { DateTime } from 'luxon';
import { BOOKING_ZONE, busyIntervals, evaluateSlot, expandRule, usableEstimate, validBookingTimeRange, zonedTime, type BusyInterval, type FeasibleSlot, type Slot, type SlotRejection, type TravelQuery } from './luxmedAvailability';
import { smartStore, SmartBookingStore, digest, requiresPreparation, snapshotCovers, snapshotUsable, type BookingAttempt, type ReservationCoverage, type ReservationSnapshot, type SearchResult } from './luxmedSmartStore';
import { TravelCache, queueTravelRequest } from './luxmedTravel';
import { rankWithJev } from './luxmedJev';
import { providerStreetMatches, providerCityMatches, resolveStreetAddress } from './googleRoutes';
import { LuxmedApiError, luxmedCapabilities, luxmedGetReserved, luxmedGetDoctors, luxmedGetCities, luxmedGetServices, luxmedGetMonitorings, luxmedBookSlot, luxmedBookingAttempt, luxmedAcknowledgeBookingAttempt, luxmedLegacyBookingBarrier, luxmedAcknowledgeLegacyBooking, luxmedCancellationReceipts, luxmedReviewCancellation, luxmedAcknowledgeMovedVisit, type BookingOutcome, type BookingReservationFact, type LuxmedTerm, type LuxmedEvent, type LuxmedCancellationReceipt, type CancellationReviewBody } from './luxmedAdapter';
import { providerIdentityFingerprint, selectedDoctorNames, uniqueCityName, uniqueServiceName } from './luxmedProviderIdentity';
import { rowToMonitoringConfig, type LuxmedMonitoringConfig } from './userStore';
import { notifyOwner } from './ownerAlerts';
import { recordEvent } from './eventLog';
import { bookingDetails } from './luxmedBookingMessage';
import { escapeHtml } from './telegramFormat';

export const smartDependencies = {
    capabilities: luxmedCapabilities, reserved: luxmedGetReserved, doctors: luxmedGetDoctors, cities: luxmedGetCities, services: luxmedGetServices, monitorings: luxmedGetMonitorings,
    book: luxmedBookSlot, attempt: luxmedBookingAttempt, acknowledgeAttempt: luxmedAcknowledgeBookingAttempt,
    legacyBarrier: luxmedLegacyBookingBarrier,
    acknowledgeLegacy: luxmedAcknowledgeLegacyBooking, cancellations: luxmedCancellationReceipts,
    reviewCancellation: luxmedReviewCancellation,
    acknowledgeMove: luxmedAcknowledgeMovedVisit, resolve: resolveStreetAddress,
};
export function smartBookingTimezoneIssue(zone: string): string | null {
    return zone === 'Europe/Warsaw' ? null : 'Smart booking requires the bot timezone to be Europe/Warsaw because LuxMed terms use Warsaw local time.';
}
export function reservationBaselineFacts(events: LuxmedEvent[], candidateStart?: number): BookingReservationFact[] {
    const seen = new Set<number>();
    const day = candidateStart === undefined ? null : DateTime.fromMillis(candidateStart, { zone: BOOKING_ZONE }).startOf('day');
    if (day && !day.isValid) throw new Error('The booking date is invalid.');
    const from = day?.minus({ days: 1 }).toMillis();
    const to = day?.plus({ days: 2 }).toMillis();
    return events.map(event => {
        const startAt = zonedTime(event.date);
        const endAt = event.dateTo ? zonedTime(event.dateTo) : 0;
        if (!Number.isSafeInteger(event.eventId) || event.eventId <= 0 || seen.has(event.eventId)
            || !Number.isSafeInteger(startAt) || startAt <= 0)
            throw new Error('A LuxMed reservation has invalid or duplicate booking facts.');
        seen.add(event.eventId);
        return {
            reservationId: event.eventId, startAt,
            endAt: Number.isSafeInteger(endAt) && endAt > startAt ? endAt : 0,
            clinicId: Number.isSafeInteger(event.clinic?.id) && event.clinic!.id! > 0 ? event.clinic!.id! : null,
            telemedicine: event.eventType === 'Telemedicine',
            clinicAddress: event.clinic?.address?.trim() || null,
            clinicCity: event.clinic?.city?.trim() || null,
        };
    }).filter(fact => from === undefined || to === undefined || (fact.startAt >= from && fact.startAt < to))
        .sort((a, b) => a.reservationId - b.reservationId);
}
type Dependencies = typeof smartDependencies;
export function smartConfigurationIssue(): string | null {
    if (!process.env.GOOGLE_MAPS_API_KEY) return 'GOOGLE_MAPS_API_KEY is not configured.';
    if (process.env.GOOGLE_ROUTES_CACHE_PERMITTED !== 'true') return 'Confirm Google route caching permission before enabling stored travel profiles.';
    if (process.env.GOOGLE_GEOCODING_CACHE_PERMITTED !== 'true') return 'Confirm Google geocoding storage permission before enabling saved locations.';
    return null;
}
export function slotFromTerm(term: LuxmedTerm, cityId: number): Slot {
    const t = term.term;
    const instant = (date: { dateTimeTz?: string | null; dateTimeLocal?: string | null }): number => {
        if (date.dateTimeTz) {
            if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(date.dateTimeTz)) return NaN;
            const explicit = DateTime.fromISO(date.dateTimeTz, { setZone: true });
            if (!explicit.isValid) return NaN;
            const warsaw = explicit.setZone(BOOKING_ZONE);
            // The sidecar sends LocalDateTime to LuxMed, so it cannot carry the
            // offset that distinguishes the repeated autumn hour.
            if (warsaw.getPossibleOffsets().length !== 1) return NaN;
            if (date.dateTimeLocal) {
                const local = date.dateTimeLocal;
                if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(local)) return NaN;
                const parsed = DateTime.fromISO(local, { zone: BOOKING_ZONE });
                if (!parsed.isValid || parsed.toFormat("yyyy-MM-dd'T'HH:mm:ss.SSS")
                    !== warsaw.toFormat("yyyy-MM-dd'T'HH:mm:ss.SSS")) return NaN;
            }
            return explicit.toMillis();
        }
        const local = date.dateTimeLocal || '';
        const parsed = DateTime.fromISO(local, { zone: BOOKING_ZONE });
        return parsed.isValid && parsed.toFormat("yyyy-MM-dd'T'HH:mm") === local.slice(0, 16)
            && parsed.getPossibleOffsets().length === 1 ? parsed.toMillis() : NaN;
    };
    const start = instant(t.dateTimeFrom);
    return {
        id: `${t.scheduleId}:${start}:${digest(term)}`, start, end: instant(t.dateTimeTo), locationId: `clinic:${cityId}:${t.clinicId}`,
        telemedicine: t.isTelemedicine, preparationRequired: requiresPreparation(term)
    };
}
export function reservationCoverage(from: number, to: number): ReservationCoverage {
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new Error('Invalid reservation date range.');
    return {
        from: DateTime.fromMillis(Math.min(from, Date.now()), { zone: BOOKING_ZONE }).startOf('day').minus({ days: 1 }).toMillis(),
        to: DateTime.fromMillis(to, { zone: BOOKING_ZONE }).startOf('day').plus({ days: 2 }).toMillis(),
    };
}
export function monitorReservationCoverage(config: LuxmedMonitoringConfig): ReservationCoverage {
    const from = zonedTime(config.dateFrom);
    const to = zonedTime(/^\d{4}-\d{2}-\d{2}$/.test(config.dateTo) ? `${config.dateTo}T23:59:59` : config.dateTo);
    return reservationCoverage(from, to);
}
export function monitorRulesFingerprint(config: LuxmedMonitoringConfig): string {
    return digest([config.userId, config.accountId, config.serviceId, config.cityId,
        config.clinicIds, config.doctorIds, config.englishOnly, config.dateFrom, config.dateTo,
        config.timeFrom, config.timeTo, config.autobook, config.rebookIfExists,
        config.maxTransitMinutes ?? null]);
}
export function matchesMonitor(term: LuxmedTerm, c: LuxmedMonitoringConfig, englishIds?: Set<number>): boolean {
    const t = term.term, s = slotFromTerm(term, c.cityId);
    if (t.isImpediment !== false || !!t.impedimentText?.trim()
        || typeof term.additionalData?.isPreparationRequired !== 'boolean'
        || !Array.isArray(term.additionalData.preparationItems)) return false;
    const time = DateTime.fromMillis(s.start, { zone: BOOKING_ZONE }).toFormat('HH:mm');
    const dateTo = /^\d{4}-\d{2}-\d{2}$/.test(c.dateTo) ? zonedTime(`${c.dateTo}T23:59:59`) : zonedTime(c.dateTo);
    const permitsId = (ids: number[] | null, value: number): boolean => ids === null
        || Array.isArray(ids) && ids.length > 0 && ids.every(id => Number.isSafeInteger(id) && id > 0) && ids.includes(value);
    return validBookingTimeRange(c.timeFrom, c.timeTo) && t.serviceId === c.serviceId && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start
        && s.start >= zonedTime(c.dateFrom) && s.end <= dateTo && time >= c.timeFrom && time <= c.timeTo
        && permitsId(c.clinicIds, t.clinicId) && permitsId(c.doctorIds, t.doctor.id)
        && (!c.englishOnly || (t.doctor.isEnglishSpeaker !== false && !!englishIds?.has(t.doctor.id)));
}

export class SmartBookingCoordinator {
    private travel = new Map<number, TravelCache>();
    private accounts = new Set<number>();
    private users = new Set<number>();
    private snapshots = new Map<number, Promise<void>>();
    private reservationObservations = new Map<number, ReservationSnapshot>();
    private dictionaries = new Map<string, { expires: number; ids: Set<number> }>();
    private cityNames = new Map<string, { expires: number; name: string }>();
    private legacyMonitorCache = new Map<number, { expires: number; active: boolean }>();
    private legacyResolutions = new Map<number, Promise<string | null>>();
    private legacySweepCursor = 0;
    private resolving = new Map<string, Promise<void>>();
    private sweepRunning = false;
    private lastTravelReview = new Map<string, number>();
    private reviewedReservationRevisions = new Map<string, string>();
    private backgroundReservationNextAttempt = new Map<number, number>();
    private intervalIndex = new Map<string, BusyInterval[]>();
    private candidateScans = new Map<string, { key: string; next: number; cold: number[]; unresolved: number[]; candidates: FeasibleSlot[]; rejections: Map<number, string> }>();
    constructor(readonly store: SmartBookingStore = smartStore, private api: Dependencies = smartDependencies, private configured = smartConfigurationIssue) { }
    private activeAccount(userId: number, accountId: number): boolean {
        const row = this.store.db.prepare('SELECT account_id FROM luxmed_accounts WHERE user_id=?').get(userId) as { account_id: number } | undefined;
        return row?.account_id === accountId && this.store.soleAccountOwner(userId, accountId) && !this.store.accountTransition(userId);
    }
    private activeMonitor(config: LuxmedMonitoringConfig): boolean {
        const row = this.store.db.prepare(`SELECT m.*,s.desired_autobook AS smart_autobook FROM luxmed_monitorings m
            LEFT JOIN luxmed_smart_monitors s ON s.monitoring_id=m.id
            WHERE m.id=? AND m.user_id=? AND m.account_id=? AND m.active=1`)
            .get(config.id, config.userId, config.accountId);
        if (!row) return false;
        let current: LuxmedMonitoringConfig;
        try { current = rowToMonitoringConfig(row); }
        catch { return false; }
        const enrollment = this.store.enrollment(config.id);
        if (current.clinicIds !== null) {
            const clinics = this.store.selectedClinicIdentities(config.userId, config.cityId, current.clinicIds);
            if (!clinics || !enrollment?.confirmed_clinic_fingerprint
                || digest(clinics) !== enrollment.confirmed_clinic_fingerprint) return false;
        }
        return enrollment?.state === 'active'
            && enrollment.confirmed_fingerprint === monitorRulesFingerprint(current)
            && monitorRulesFingerprint(current) === monitorRulesFingerprint(config);
    }
    private async providerIdentityIssue(config: LuxmedMonitoringConfig): Promise<string | null> {
        const expected = this.store.enrollment(config.id)?.confirmed_provider_fingerprint;
        if (!expected) return 'The confirmed LuxMed service, city and doctor identities are missing. Request a new preview.';
        const [services, cities, doctors] = await Promise.all([
            this.api.services(config.accountId), this.api.cities(config.accountId),
            config.doctorIds === null ? Promise.resolve([]) : this.api.doctors(config.accountId, config.cityId, config.serviceId),
        ]);
        const serviceName = uniqueServiceName(services, config.serviceId);
        const cityName = uniqueCityName(cities, config.cityId);
        const doctorNames = selectedDoctorNames(doctors, config.doctorIds);
        if (!serviceName || !cityName || !doctorNames
            || providerIdentityFingerprint(config.serviceId, serviceName, config.cityId, cityName, doctorNames) !== expected
            || serviceName !== config.serviceName || cityName !== config.cityName) {
            this.store.db.prepare("UPDATE luxmed_smart_monitors SET state='paused',status='LuxMed service, city or doctor identity changed; confirm a new preview' WHERE monitoring_id=? AND state='active' AND confirmed_provider_fingerprint=?")
                .run(config.id, expected);
            return 'LuxMed changed a selected service, city or doctor. Smart booking is paused until a new preview is confirmed.';
        }
        return null;
    }
    cache(userId: number): TravelCache {
        let cache = this.travel.get(userId);
        if (!cache) { cache = new TravelCache(String(userId), this.store.db); this.travel.set(userId, cache); }
        return cache;
    }
    async readiness(force = false): Promise<string | null> {
        const timezoneIssue = smartBookingTimezoneIssue(BOOKING_ZONE); if (timezoneIssue) return timezoneIssue;
        const config = this.configured(); if (config) return config;
        const caps = await this.api.capabilities();
        const ready = caps.includes('smart-booking-v1') && caps.includes('reservation-end-times-v1') && caps.includes('smart-booking-attempts-v3') && caps.includes('smart-booking-attempts-v4') && caps.includes('smart-booking-lockterm-review-v1') && caps.includes('monitor-quiesce-v1') && caps.includes('reservation-range-complete-v1') && caps.includes('legacy-monitor-fence-v1') && caps.includes('legacy-booking-barrier-v2') && caps.includes('smart-booking-enrollment-fence-v2') && caps.includes('smart-booking-identity-fence-v1') && caps.includes('cancellation-receipts-v3');
        return ready ? null : 'Waiting for the sidecar smart booking update.';
    }
    async legacyMonitorIssue(accountId: number): Promise<string | null> {
        let cached = this.legacyMonitorCache.get(accountId);
        if (!cached || cached.expires < Date.now()) {
            cached = { expires: Date.now() + 15000,
                active: (await this.api.monitorings(accountId)).some(m => m.active && m.autobook) };
            this.legacyMonitorCache.set(accountId, cached);
        }
        return cached.active ? 'An existing LuxMed automatic monitor is still active on this account. Smart booking waits until it is enrolled or stopped.' : null;
    }
    private async reviewCancellation(receipt: LuxmedCancellationReceipt): Promise<void> {
        const { accountId, reservationId, startAt } = receipt;
        const review = this.store.db.prepare(`SELECT opened_at,first_missing_at,outcome FROM luxmed_cancellation_reviews
            WHERE account_id=? AND reservation_id=? AND start_at=?`).get(accountId, reservationId, startAt) as
            { opened_at: number; first_missing_at: number | null; outcome: string | null };
        if (['confirmed_cancelled', 'verified_still_reserved'].includes(review.outcome || '') || this.store.authError(accountId)
            || !this.store.pollDue(accountId, `cancellation:${reservationId}:${startAt}`, 10 * 60000)) return;
        const step = (outcome: string, error: string | null = null) => {
            const now = Date.now();
            const streak = this.store.db.prepare(`UPDATE luxmed_cancellation_reviews SET outcome=?,outcome_at=?,last_error=?,
                error_count=CASE WHEN ? IS NULL THEN 0 ELSE error_count+1 END,
                first_error_at=CASE WHEN ? IS NULL THEN NULL ELSE COALESCE(first_error_at,?) END
                WHERE account_id=? AND reservation_id=? AND start_at=? RETURNING error_count,first_error_at`)
                .get(outcome, now, error, error, error, now, accountId, reservationId, startAt) as
                { error_count: number; first_error_at: number | null };
            recordEvent('luxmed_cancellation_review', error ? 'warn' : 'info', {
                ref: `${accountId}:${reservationId}:${startAt}`, data: { accountId, reservationId, startAt, outcome, error },
            });
            return streak;
        };
        try {
            const coverage = reservationCoverage(startAt, startAt + 60000);
            await this.refreshReservations(accountId, coverage);
            // Saved booking snapshots retain missing visits. Only the raw verified feed can prove absence.
            const snapshot = this.reservationObservations.get(accountId);
            if (!snapshotUsable(snapshot || null, coverage.from, coverage.to, Date.now(), 60000)) {
                step('snapshot_unusable'); return;
            }
            const facts = reservationBaselineFacts(snapshot!.value as LuxmedEvent[]);
            const visit = facts.find(event => event.reservationId === reservationId);
            const fetchedAt = snapshot!.fetchedAt;
            this.store.db.prepare(`UPDATE luxmed_cancellation_reviews SET checks=checks+1,
                first_missing_at=CASE WHEN ? THEN NULL ELSE COALESCE(first_missing_at,?) END,
                last_present_at=CASE WHEN ? THEN ? ELSE last_present_at END
                WHERE account_id=? AND reservation_id=? AND start_at=?`)
                .run(visit ? 1 : 0, fetchedAt, visit ? 1 : 0, fetchedAt, accountId, reservationId, startAt);
            let action: CancellationReviewBody['action'];
            let reason: string;
            if (!visit) {
                if (review.first_missing_at === null || fetchedAt - review.first_missing_at < 10 * 60000) {
                    step('missing'); return;
                }
                action = 'confirmed_cancelled';
                reason = `Reservation absent in verified fetches at ${new Date(review.first_missing_at).toISOString()} and ${new Date(fetchedAt).toISOString()}.`;
            } else if (visit.startAt !== startAt) {
                step('moved');
                await notifyOwner(`luxmed_cancellation_moved:${accountId}:${reservationId}:${startAt}`,
                    `LuxMed: аккаунт ${accountId}, бронь ${reservationId}. Начало изменилось с ${DateTime.fromMillis(startAt, { zone: BOOKING_ZONE }).toFormat('dd.MM.yyyy HH:mm')} на ${DateTime.fromMillis(visit.startAt, { zone: BOOKING_ZONE }).toFormat('dd.MM.yyyy HH:mm')}. Проверь перенос вручную.`, Infinity);
                return;
            } else {
                if (Date.now() - review.opened_at < 6 * 3600000) { step('present'); return; }
                action = 'verified_still_reserved';
                reason = `Reservation still present at the expected start in verified fetch at ${new Date(fetchedAt).toISOString()}, over six hours after cancellation.`;
            }
            await this.api.reviewCancellation(accountId, reservationId, { expectedStartAt: startAt, action, operator: 'bot:auto',
                reason, providerRequestSettled: true, cancellationStatusVerified: true });
            step(action);
            if (action === 'verified_still_reserved') await notifyOwner(`luxmed_cancellation_reserved:${accountId}:${reservationId}:${startAt}`,
                `LuxMed: аккаунт ${accountId}, бронь ${reservationId}, начало ${DateTime.fromMillis(startAt, { zone: BOOKING_ZONE }).toFormat('dd.MM.yyyy HH:mm')}. Через 6 часов визит всё ещё в брони. Отмена не подтверждена.`, Infinity);
        } catch (error) {
            const lastError = error instanceof LuxmedApiError ? `${error.status || ''} ${error.code}: ${error.message}`.trim()
                : error instanceof Error ? error.message : String(error);
            const streak = step('error', lastError);
            if (streak.error_count >= 3 || (streak.first_error_at !== null && Date.now() - streak.first_error_at >= 86400000))
                await notifyOwner(`luxmed_cancellation_error:${accountId}:${reservationId}:${startAt}`,
                    `LuxMed: аккаунт ${accountId}, бронь ${reservationId}, начало ${DateTime.fromMillis(startAt, { zone: BOOKING_ZONE }).toFormat('dd.MM.yyyy HH:mm')}. Проверка отмены не удаётся. Последняя ошибка: ${lastError}. Проверь визит вручную.`, Infinity);
        }
    }
    private async syncCancellationReceipts(accountId: number): Promise<string | null> {
        const receipts = await this.api.cancellations(accountId);
        if (!Array.isArray(receipts)) throw new Error('Sidecar cancellation receipts are incomplete.');
        let pending = false;
        for (const receipt of receipts) {
            if (receipt.accountId !== accountId || !Number.isSafeInteger(receipt.reservationId) || receipt.reservationId <= 0
                || !Number.isSafeInteger(receipt.startAt) || receipt.startAt <= 0
                || !['pending', 'confirmed', 'verified_still_reserved', 'verified_moved'].includes(receipt.state)) throw new Error('Sidecar cancellation receipt is invalid.');
            if (receipt.state === 'pending') {
                pending = true;
                this.store.cancellationReview(accountId, receipt.reservationId, receipt.startAt, true);
                await this.reviewCancellation(receipt);
            }
            else if (!Number.isSafeInteger(receipt.reviewedAt) || receipt.reviewedAt! <= 0 || !receipt.reviewedBy?.trim() || !receipt.reviewReason?.trim())
                throw new Error('Reviewed cancellation has no audit details.');
            else if (receipt.state === 'confirmed' && receipt.reviewAction === 'confirmed_cancelled'
                && Number.isSafeInteger(receipt.confirmedAt) && receipt.confirmedAt! > 0)
                this.store.confirmCancellation(accountId, receipt.reservationId, receipt.startAt);
            else if (receipt.state === 'verified_still_reserved' && receipt.reviewAction === 'verified_still_reserved') {
                this.store.restoreUncancelledVisit(accountId, receipt.reservationId, receipt.startAt);
                const coverage = reservationCoverage(receipt.startAt, receipt.startAt + 60000);
                await this.refreshReservations(accountId, coverage);
                const snapshot = this.store.snapshot(accountId);
                const exactVisit = (snapshot?.value as LuxmedEvent[] | undefined)?.some(event =>
                    event.eventId === receipt.reservationId && zonedTime(event.date) === receipt.startAt);
                if (!snapshotUsable(snapshot, coverage.from, coverage.to, Date.now(), 60000) || !exactVisit) pending = true;
            } else if (receipt.state === 'verified_moved' && receipt.reviewAction === 'verified_moved') {
                const movedStart = receipt.movedStartAt, movedEnd = receipt.movedEndAt;
                if (!Number.isSafeInteger(movedStart) || !Number.isSafeInteger(movedEnd) || movedStart! <= 0
                    || movedEnd! <= movedStart! || movedStart === receipt.startAt || typeof receipt.movedTelemedicine !== 'boolean')
                    throw new Error('Moved visit review lacks exact booking facts.');
                const coverage = reservationCoverage(movedStart!, movedEnd!);
                await this.refreshReservations(accountId, coverage, !receipt.acknowledgedAt);
                const snapshot = this.store.snapshot(accountId);
                const normalized = (value: string | null | undefined) => value?.trim().replace(/\s+/g, ' ').toLowerCase() || null;
                const exact = (snapshot?.value as LuxmedEvent[] | undefined)?.filter(event =>
                    event.eventId === receipt.reservationId && zonedTime(event.date) === movedStart) || [];
                const visit = exact.length === 1 ? exact[0] : null;
                const sameClinic = !!visit && (visit.clinic?.id ?? null) === (receipt.movedClinicId ?? null)
                    && normalized(visit.clinic?.address) === normalized(receipt.movedClinicAddress)
                    && normalized(visit.clinic?.city) === normalized(receipt.movedClinicCity);
                if (!snapshotUsable(snapshot, coverage.from, coverage.to, Date.now(), 60000) || !visit
                    || zonedTime(visit.dateTo || '') !== movedEnd || (visit.eventType === 'Telemedicine') !== receipt.movedTelemedicine
                    || !sameClinic) {
                    pending = true;
                    this.store.cancellationReview(accountId, receipt.reservationId, receipt.startAt, true);
                    const review = this.store.db.prepare(`SELECT opened_at FROM luxmed_cancellation_reviews
                        WHERE account_id=? AND reservation_id=? AND start_at=?`).get(accountId, receipt.reservationId, receipt.startAt) as { opened_at: number };
                    this.store.db.prepare(`UPDATE luxmed_cancellation_reviews SET outcome='verified_move_pending',outcome_at=?
                        WHERE account_id=? AND reservation_id=? AND start_at=?`).run(Date.now(), accountId, receipt.reservationId, receipt.startAt);
                    recordEvent('luxmed_cancellation_review', 'warn', { ref: `${accountId}:${receipt.reservationId}:${receipt.startAt}`,
                        data: { accountId, reservationId: receipt.reservationId, startAt: receipt.startAt, movedStartAt: movedStart, outcome: 'verified_move_pending' } });
                    if (Date.now() - Math.max(review.opened_at, receipt.reviewedAt!) >= 86400000)
                        await notifyOwner(`luxmed_cancellation_unverified_move:${accountId}:${receipt.reservationId}:${receipt.startAt}`,
                            `LuxMed: аккаунт ${accountId}, бронь ${receipt.reservationId}. Через 24 часа перенос с ${DateTime.fromMillis(receipt.startAt, { zone: BOOKING_ZONE }).toFormat('dd.MM.yyyy HH:mm')} на ${DateTime.fromMillis(movedStart!, { zone: BOOKING_ZONE }).toFormat('dd.MM.yyyy HH:mm')} не подтверждён в списке визитов. Проверь вручную.`, Infinity);
                    continue;
                }
                this.store.recordMovedReservation(accountId, receipt.reservationId, receipt.startAt,
                    movedStart!, movedEnd!, receipt.movedTelemedicine!);
                if (!receipt.acknowledgedAt) {
                    try { await this.api.acknowledgeMove(accountId, receipt.reservationId, receipt.startAt, movedStart!); }
                    catch (error) {
                        pending = true;
                        console.warn('[LuxMed smart] Moved visit acknowledgement deferred', { accountId, reservationId: receipt.reservationId, error });
                    }
                }
            } else throw new Error('Cancellation review does not match the receipt state.');
            if (receipt.state !== 'pending') this.store.cancellationReview(accountId, receipt.reservationId, receipt.startAt, false);
        }
        const reviews = this.store.db.prepare('SELECT reservation_id,start_at,opened_at FROM luxmed_cancellation_reviews WHERE account_id=?')
            .all(accountId) as { reservation_id: number; start_at: number; opened_at: number }[];
        for (const review of reviews) {
            if (Date.now() - review.opened_at >= 86400000 && !receipts.some(receipt =>
                receipt.reservationId === review.reservation_id && receipt.startAt === review.start_at)) {
                this.store.cancellationReview(accountId, review.reservation_id, review.start_at, false);
                await notifyOwner(`luxmed_cancellation:${accountId}:${review.reservation_id}:${review.start_at}`,
                    `LuxMed: аккаунт ${accountId}, бронь ${review.reservation_id}, начало ${new Date(review.start_at).toISOString()}. Через 24 часа нет квитанции отмены. Проверь визит вручную.`, 0);
            } else pending = true;
        }
        return pending ? 'An earlier LuxMed cancellation outcome needs verification. Smart booking is on hold.' : null;
    }
    private resolveLegacyBarrier(accountId: number): Promise<string | null> {
        const running = this.legacyResolutions.get(accountId);
        if (running) return running;
        const job = this.checkLegacyBarrier(accountId).finally(() => this.legacyResolutions.delete(accountId));
        this.legacyResolutions.set(accountId, job);
        return job;
    }
    private async checkLegacyBarrier(accountId: number): Promise<string | null> {
        const capabilities = await this.api.capabilities();
        const version = capabilities.includes('legacy-booking-barrier-v2') ? 2 : capabilities.includes('legacy-booking-barrier-v1') ? 1 : 0;
        if (!version) return 'Waiting for the sidecar legacy booking barrier update.';
        for (let checked = 0; checked < 20; checked++) {
            const barrier = await this.api.legacyBarrier(accountId);
            if (barrier.state === 'clear') return null;
            if (barrier.state !== 'succeeded' || !Number.isSafeInteger(barrier.reservationId) || barrier.reservationId! <= 0
                || !Number.isSafeInteger(barrier.start) || barrier.start! <= 0
                || (version >= 2 && !barrier.id)) {
                return 'An earlier LuxMed booking outcome needs verification. Smart booking is on hold.';
            }
            if (this.store.wasCancelled(accountId, barrier.reservationId!, barrier.start!)) {
                await this.api.acknowledgeLegacy(accountId, barrier.reservationId!, barrier.id, barrier.start!);
                continue;
            }
            const day = DateTime.fromMillis(barrier.start!, { zone: BOOKING_ZONE }).startOf('day');
            if (!day.isValid) return 'An earlier LuxMed booking has an invalid appointment date. Smart booking is on hold.';
            const coverage = { from: day.toMillis(), to: day.plus({ days: 1 }).toMillis() };
            const observed = await this.api.reserved(accountId, coverage);
            this.store.saveSnapshot(accountId, observed, coverage);
            if (!observed.some(event => event.eventId === barrier.reservationId && zonedTime(event.date) === barrier.start)) {
                return `Waiting for LuxMed to confirm reservation ${barrier.reservationId} in a complete reservation response.`;
            }
            await this.api.acknowledgeLegacy(accountId, barrier.reservationId!, barrier.id, barrier.start!);
        }
        return 'Several earlier LuxMed bookings need verification before smart booking can continue.';
    }
    private async reconcileLegacyBarriers(): Promise<void> {
        const capabilities = await this.api.capabilities();
        if (!capabilities.includes('legacy-booking-barrier-v2') && !capabilities.includes('legacy-booking-barrier-v1')) return;
        const accounts = this.store.workAccounts().map(account_id => ({ account_id }));
        if (!accounts.length) return;
        const count = Math.min(accounts.length, 5);
        for (let i = 0; i < count; i++) {
            const accountId = accounts[(this.legacySweepCursor + i) % accounts.length].account_id;
            if (this.accounts.has(accountId) || !this.store.pollDue(accountId, 'barrier', 30 * 60000)) continue;
            try { await this.resolveLegacyBarrier(accountId); }
            catch { console.warn('[LuxMed smart] Legacy booking barrier review deferred', { accountId }); }
        }
        this.legacySweepCursor = (this.legacySweepCursor + count) % accounts.length;
    }
    warmKnownLocations(userId: number): void {
        const saved = this.store.policy(userId);
        if (!saved || saved.state !== 'confirmed' || saved.holdToken) return;
        const policy = saved.policy;
        const places = this.store.places(userId);
        const commitments = [...policy.commitments, ...this.store.scheduleAppointments(userId)];
        const origins = new Set([policy.originLocationId, ...commitments.map(c => c.locationId).filter((id): id is string => !!id)]);
        const rows = this.store.db.prepare(`SELECT m.*,s.desired_autobook AS smart_autobook FROM luxmed_monitorings m
            JOIN luxmed_smart_monitors s ON s.monitoring_id=m.id
            WHERE m.user_id=? AND m.active=1 AND s.state='active'`).all(userId);
        const clinics = new Set<string>();
        for (const row of rows) {
            let config: LuxmedMonitoringConfig;
            try { config = rowToMonitoringConfig(row); } catch { continue; }
            // Unfiltered monitors would warm every saved clinic in the city; prepareClinics warms clinics that appear in results.
            if (config.clinicIds === null || !this.activeAccount(userId, config.accountId) || !this.activeMonitor(config)) continue;
            const prefix = `clinic:${config.cityId}:`;
            for (const clinic of places.values()) {
                if (!clinic.id.startsWith(prefix)) continue;
                const clinicId = Number(clinic.id.slice(prefix.length));
                if (!Number.isSafeInteger(clinicId) || clinicId <= 0 || !config.clinicIds.includes(clinicId)) continue;
                const binding = this.store.db.prepare(`SELECT source_label FROM luxmed_smart_clinic_bindings
                    WHERE user_id=? AND location_id=? AND place_revision=?`).get(userId, clinic.id, clinic.revision) as { source_label: string } | undefined;
                if (binding && this.store.clinicVerified(userId, clinic.id, binding.source_label, clinic.revision)) clinics.add(clinic.id);
            }
        }
        for (const clinicId of clinics) for (const id of origins) {
            const origin = places.get(id), clinic = places.get(clinicId);
            if (origin && clinic && this.store.locationVerified(userId, id, origin.revision)) this.cache(userId).warm(origin, clinic);
        }
    }
    async refreshReservations(accountId: number, coverage: ReservationCoverage, force = false, maxAgeMs = 60000): Promise<void> {
        const running = this.snapshots.get(accountId);
        if (running) {
            await running;
            if (!force && snapshotUsable(this.store.snapshot(accountId), coverage.from, coverage.to, Date.now(), maxAgeMs)) return;
            return this.refreshReservations(accountId, coverage, force, maxAgeMs);
        }
        const old = this.store.snapshot(accountId);
        if (!force && snapshotUsable(old, coverage.from, coverage.to, Date.now(), maxAgeMs)) return;
        const job = this.api.reserved(accountId, coverage).then(value => {
            this.store.saveSnapshot(accountId, value, coverage);
            this.reservationObservations.set(accountId, { revision: digest(value), fetchedAt: Date.now(), value,
                coveredFrom: coverage.from, coveredTo: coverage.to });
        }).finally(() => this.snapshots.delete(accountId));
        this.snapshots.set(accountId, job); return job;
    }
    async refreshActiveReservations(configs: LuxmedMonitoringConfig[]): Promise<void> {
        const coverageByAccount = new Map<number, ReservationCoverage>();
        for (const config of configs) {
            if (!['active','waiting'].includes(this.store.enrollment(config.id)?.state || '') || !this.activeAccount(config.userId, config.accountId)) continue;
            let coverage: ReservationCoverage;
            try { coverage = monitorReservationCoverage(config); }
            catch { console.warn('[LuxMed smart] Invalid monitor reservation range', { monitorId: config.id }); continue; }
            const current = coverageByAccount.get(config.accountId);
            coverageByAccount.set(config.accountId, current
                ? { from: Math.min(current.from, coverage.from), to: Math.max(current.to, coverage.to) } : coverage);
        }
        await Promise.all([...coverageByAccount].map(async ([accountId, coverage]) => {
            const now = Date.now();
            if (snapshotUsable(this.store.snapshot(accountId), coverage.from, coverage.to, now, 600000)
                || now < (this.backgroundReservationNextAttempt.get(accountId) ?? 0)) return;
            this.backgroundReservationNextAttempt.set(accountId, now + 600000);
            try {
                await this.refreshReservations(accountId, coverage, false, 600000);
            } catch (error) {
                const retryAfter = error instanceof LuxmedApiError && Number.isFinite(error.retryAfterMs)
                    ? error.retryAfterMs! : 0;
                this.backgroundReservationNextAttempt.set(accountId, Date.now() + Math.max(600000, retryAfter));
                console.warn('[LuxMed smart] Background reservation refresh deferred', { accountId });
            }
        }));
    }
    async english(config: LuxmedMonitoringConfig): Promise<Set<number> | undefined> {
        if (!config.englishOnly) return undefined;
        const key = `${config.accountId}:${config.cityId}:${config.serviceId}`;
        let cached = this.dictionaries.get(key);
        if (!cached || cached.expires < Date.now()) {
            const doctors = await this.api.doctors(config.accountId, config.cityId, config.serviceId);
            cached = { expires: Date.now() + 3600000, ids: new Set(doctors.filter(d => d.isEnglishSpeaker).map(d => d.id)) }; this.dictionaries.set(key, cached);
        }
        return cached.ids;
    }
    private async verifiedCity(config: LuxmedMonitoringConfig): Promise<string> {
        const key = `${config.accountId}:${config.cityId}`;
        let cached = this.cityNames.get(key);
        if (!cached || cached.expires < Date.now()) {
            const city = (await this.api.cities(config.accountId)).find(c => c.id === config.cityId);
            if (!city?.name?.trim()) throw new Error('LuxMed city ID could not be verified.');
            cached = { expires: Date.now() + 3600000, name: city.name.trim() };
            this.cityNames.set(key, cached);
        }
        return cached.name;
    }
    async intervals(userId: number, accountId: number, cityId: number): Promise<BusyInterval[]> {
        const events = (this.store.snapshot(accountId)?.value || []) as LuxmedEvent[];
        const result: BusyInterval[] = [];
        for (const e of events) {
            const start = zonedTime(e.date);
            if (!Number.isFinite(start)) throw new Error('An existing reservation has an invalid date.');
            let end = e.dateTo ? zonedTime(e.dateTo) : NaN;
            if (!Number.isFinite(end) || end <= start) {
                // An unknown duration blocks the whole day, rather than inventing a short visit.
                result.push({ id: `reservation:${e.eventId}`, start: DateTime.fromMillis(start, { zone: BOOKING_ZONE }).startOf('day').toMillis(), end: DateTime.fromMillis(start, { zone: BOOKING_ZONE }).endOf('day').toMillis() });
                continue;
            }
            const savedBlock = this.store.blocks(userId).find(b => b.id === `reservation:${e.eventId}`);
            const id = `reservation-clinic:${accountId}:${e.eventId}`;
            let locationId: string | undefined;
            if (e.eventType !== 'Telemedicine' && e.clinic?.address && e.clinic.city) {
                let place = this.store.places(userId).get(id);
                if (!place || !this.store.locationVerified(userId, id, place.revision)
                    || !providerStreetMatches(e.clinic.address, place.addressComponents)
                    || !providerCityMatches(e.clinic.city, place.address)) {
                    const resolved = await this.api.resolve(`${e.clinic.address}, ${e.clinic.city}`);
                    if (resolved && providerStreetMatches(e.clinic.address, resolved.addressComponents)
                        && providerCityMatches(e.clinic.city, resolved.address)) {
                        place = this.store.place(userId, id, resolved.address, resolved.lat, resolved.lng, resolved.addressComponents);
                        this.store.verifyLocation(userId, id, place.revision);
                    }
                }
                if (place && this.store.locationVerified(userId, id, place.revision)
                    && providerStreetMatches(e.clinic.address, place.addressComponents)
                    && providerCityMatches(e.clinic.city, place.address)) locationId = id;
            }
            result.push({ id: `reservation:${e.eventId}`, start: start - (e.eventType === 'Telemedicine' ? 0 : 10 * 60000), end: end + 10 * 60000, transitionMinutes: 0,
                locationId: e.eventType === 'Telemedicine' ? savedBlock?.locationId : locationId || `unresolved-reservation:${e.eventId}` });
        }
        // Keep newly booked blocks until the portal snapshot catches up.
        const ids = new Set(result.map(b => b.id));
        result.push(...this.store.blocks(userId).filter(b => !ids.has(b.id)));
        return result;
    }
    async prepareClinics(config: LuxmedMonitoringConfig, terms: LuxmedTerm[]): Promise<void> {
        const policy = this.store.policy(config.userId)?.policy; if (!policy) return;
        const cityName = await this.verifiedCity(config);
        const commitments = [...policy.commitments, ...this.store.scheduleAppointments(config.userId)];
        const unique = new Map(terms.filter(t => !t.term.isTelemedicine).map(t => [t.term.clinicId, t]));
        for (const term of unique.values()) {
            const id = `clinic:${config.cityId}:${term.term.clinicId}`;
            const sourceLabel = term.term.clinic?.trim() || '';
            let place = this.store.places(config.userId).get(id);
            if (!sourceLabel) { this.store.status(config.id, `Clinic ${term.term.clinicId} has no verified street address.`); continue; }
            if (!place || !this.store.clinicVerified(config.userId, id, sourceLabel, place.revision)
                || !providerCityMatches(cityName, place.address)) {
                const key = digest([config.userId, id, sourceLabel, place?.revision]);
                if (!this.resolving.has(key)) {
                    const job = queueTravelRequest(async () => {
                        const resolved = await this.api.resolve(`${sourceLabel}, ${cityName}`);
                        if (resolved && providerStreetMatches(sourceLabel, resolved.addressComponents)
                            && providerCityMatches(cityName, resolved.address)) {
                            const stored = this.store.place(config.userId, id, resolved.address, resolved.lat, resolved.lng, resolved.addressComponents);
                            this.store.verifyClinic(config.userId, id, sourceLabel, stored.revision);
                        } else this.store.status(config.id, `LuxMed clinic ${term.term.clinicId} needs a matching street and building number: ${sourceLabel}`);
                    }, 5).catch(() => { this.store.status(config.id, `Could not verify clinic ${term.term.clinicId}'s address.`); }).finally(() => this.resolving.delete(key));
                    this.resolving.set(key, job);
                }
                await this.resolving.get(key);
                place = this.store.places(config.userId).get(id);
            }
            if (!place || !this.store.clinicVerified(config.userId, id, sourceLabel, place.revision)
                || !providerCityMatches(cityName, place.address)) continue;
            const places = this.store.places(config.userId);
            for (const originId of new Set([policy.originLocationId, ...commitments.map(c => c.locationId).filter((v): v is string => !!v)])) {
                const origin = places.get(originId); if (!origin) continue;
                const additional: TravelQuery[] = [];
                const until = Math.min(zonedTime(config.dateTo), Date.now() + 14 * 86400000);
                for (const c of commitments.filter(c => c.locationId === originId)) for (const interval of expandRule(c, Date.now(), until)) {
                    for (const mode of ['transit', 'taxi'] as const) {
                        additional.push({ from: origin, to: place, mode, kind: 'depart', at: interval.end + 5 * 60000 });
                        additional.push({ from: place, to: origin, mode, kind: 'arrive', at: interval.start });
                    }
                }
                this.cache(config.userId).warm(origin, place, additional);
            }
        }
    }
    async inspect(config: LuxmedMonitoringConfig, terms: LuxmedTerm[], allowDraft = false): Promise<{ candidates: FeasibleSlot[]; revision: number; reservationRevision: string; complete: boolean; deferredFromDay?: string }> {
        if (!this.activeAccount(config.userId, config.accountId)) throw new Error('The LuxMed account changed or its previous monitors still need cleanup.');
        const issue = await this.readiness(); if (issue) throw new Error(issue);
        const saved = this.store.policy(config.userId);
        if (!saved || (!allowDraft && (saved.state !== 'confirmed' || saved.holdToken))) throw new Error('Availability is awaiting review or confirmation.');
        const requiredLocations = [saved.policy.originLocationId, ...saved.policy.commitments.map(c => c.locationId),
            ...this.store.scheduleAppointments(config.userId).map(c => c.locationId)];
        const currentPlaces = this.store.places(config.userId);
        if (requiredLocations.some(id => !id || !this.store.locationVerified(config.userId, id, currentPlaces.get(id)?.revision || '')))
            throw new Error('A travel location needs a verified street address. Smart booking is paused.');
        const coverage = monitorReservationCoverage(config);
        await this.refreshReservations(config.accountId, coverage);
        if (!snapshotCovers(this.store.snapshot(config.accountId), coverage.from, coverage.to)) throw new Error('Reservations do not cover the monitor date range.');
        const english = await this.english(config);
        const filtered = terms.filter(t => matchesMonitor(t, config, english));
        await this.prepareClinics(config, filtered);
        const cityName = await this.verifiedCity(config);
        const verified = filtered.filter(t => t.term.isTelemedicine || this.store.clinicVerified(config.userId,
            `clinic:${config.cityId}:${t.term.clinicId}`, t.term.clinic || '',
            this.store.places(config.userId).get(`clinic:${config.cityId}:${t.term.clinicId}`)?.revision || '')
            && providerCityMatches(cityName, this.store.places(config.userId).get(`clinic:${config.cityId}:${t.term.clinicId}`)?.address || ''));
        const reservations = await this.intervals(config.userId, config.accountId, config.cityId);
        const places = this.store.places(config.userId);
        const effectivePolicy = { ...saved.policy, commitments: [...saved.policy.commitments, ...this.store.scheduleAppointments(config.userId)],
            maxTransitMinutes: Math.min(saved.policy.maxTransitMinutes, config.maxTransitMinutes ?? Infinity) };
        const evaluate = async (term: LuxmedTerm, prepared: boolean) => {
            const slot = { ...slotFromTerm(term, config.cityId), preparationConfirmed: this.store.isPreparationConfirmed(config.userId, saved.revision, term) };
            const day = DateTime.fromMillis(slot.start, { zone: BOOKING_ZONE }).startOf('day');
            const indexKey = digest([config.userId, saved.revision, day.toISODate(), reservations]);
            let busy = this.intervalIndex.get(indexKey);
            if (!busy) {
                busy = busyIntervals(effectivePolicy, day.minus({ days: 1 }).toMillis(), day.plus({ days: 3 }).toMillis(), reservations);
                this.intervalIndex.set(indexKey, busy);
                if (this.intervalIndex.size > 1000) this.intervalIndex.delete(this.intervalIndex.keys().next().value!);
            }
            let missingRoute = false;
            let reason: SlotRejection = 'route_unverified';
            const candidate = await evaluateSlot(slot, effectivePolicy, places, busy, async q => {
                const route = prepared ? this.cache(config.userId).prepared(q) : await this.cache(config.userId).lookup(q);
                if (prepared && !route) missingRoute = true;
                return route;
            }, Date.now(), rejected => { reason = rejected; });
            return { candidate, missingRoute, reason };
        };
        // Each candidate can use both Google workers for its two legs. Starting
        // every candidate together consumes their two-second deadlines in the
        // queue before later candidates can request an exact route.
        const ordered = verified.sort((a, b) => slotFromTerm(a, config.cityId).start - slotFromTerm(b, config.cityId).start);
        const reservationRevision = this.store.snapshot(config.accountId)!.revision;
        const scanKey = digest([config.id, config.accountId, config.cityId, config.serviceId, config.clinicIds,
            config.doctorIds, config.englishOnly, config.dateFrom, config.dateTo, config.timeFrom, config.timeTo,
            config.maxTransitMinutes, saved.revision, reservationRevision,
            ordered.map(t => slotFromTerm(t, config.cityId).id)]);
        let scan = this.candidateScans.get(config.id);
        if (!scan || scan.key !== scanKey || allowDraft) {
            scan = { key: scanKey, next: 0, cold: [], unresolved: [], candidates: [], rejections: new Map() };
            // Inspect every slot against usable exact-date routes without
            // queuing Google calls. Warm candidates should not wait for a
            // later polling cycle merely because there are many slots.
            for (let index = 0; index < ordered.length; index++) {
                const checked = await evaluate(ordered[index], true);
                if (checked.candidate) scan.candidates.push(checked.candidate);
                else if (checked.missingRoute) scan.cold.push(index);
                else scan.rejections.set(index, checked.reason);
            }
        }
        // A verified earlier day does not wait for cold routes on later days.
        // Within its day, every cold slot still gets a chance to beat its
        // transport class before ranking.
        const earliestDay = () => scan!.candidates.reduce<string | null>((day, candidate) =>
            !day || candidate.day < day ? candidate.day : day, null);
        const nextColdDay = () => scan!.next < scan!.cold.length
            ? DateTime.fromMillis(slotFromTerm(ordered[scan!.cold[scan!.next]], config.cityId).start, { zone: BOOKING_ZONE }).toISODate()!
            : null;
        const mustCheckNext = () => {
            const coldDay = nextColdDay(), knownDay = earliestDay();
            return !!coldDay && (!knownDay || coldDay <= knownDay);
        };
        let checked = 0;
        while (mustCheckNext() && (allowDraft || checked < 12)) {
            const index = scan.cold[scan.next];
            const result = await evaluate(ordered[index], false);
            if (result.candidate) scan.candidates.push(result.candidate);
            else { scan.unresolved.push(index); scan.rejections.set(index, result.reason); }
            scan.next++;
            checked++;
        }
        // A foreground deadline can expire just before its background route
        // arrives. Revisit those slots from the prepared cache before using a
        // later day, including when this scan resumes on another polling cycle.
        const unresolved: number[] = [];
        for (const index of scan.unresolved) {
            const result = await evaluate(ordered[index], true);
            if (result.candidate) { scan.candidates.push(result.candidate); scan.rejections.delete(index); }
            else unresolved.push(index);
        }
        scan.unresolved = unresolved;
        const result: SearchResult = { slots: terms.length, fitting: scan.candidates.length, reasons: {} };
        const count = (reason: string) => { result.reasons[reason] = (result.reasons[reason] || 0) + 1; };
        const filteredTerms = new Set(filtered), verifiedTerms = new Set(verified);
        for (const term of terms) if (!filteredTerms.has(term)) {
            const start = slotFromTerm(term, config.cityId).start;
            const time = DateTime.fromMillis(start, { zone: BOOKING_ZONE }).toFormat('HH:mm');
            count(Number.isFinite(start) && (time < config.timeFrom || time > config.timeTo) ? 'outside_hours' : 'filters');
        }
        for (const term of filtered) if (!verifiedTerms.has(term)) count('location_unverified');
        for (const reason of scan.rejections.values()) count(reason);
        for (let i = scan.next; i < scan.cold.length; i++) count('pending_routes');
        this.store.searchResult(config.id, result);
        if (mustCheckNext()) {
            this.candidateScans.set(config.id, scan);
            if (this.candidateScans.size > 100) this.candidateScans.delete(this.candidateScans.keys().next().value!);
            return { candidates: [], revision: saved.revision, reservationRevision, complete: false };
        }
        const deferredFromDay = nextColdDay() || undefined;
        this.candidateScans.delete(config.id);
        return { candidates: scan.candidates, revision: saved.revision, reservationRevision, complete: true, deferredFromDay };
    }
    async process(config: LuxmedMonitoringConfig, terms: LuxmedTerm[], manual = false): Promise<{ state: string; message: string; retryAfterMs?: number }> {
        this.store.searchResult(config.id, { slots: terms.length, fitting: 0, reasons: terms.length ? { not_checked: terms.length } : {} });
        try {
            const result = await this.decide(config, terms, manual);
            const blocked = result.state === 'waiting' && result.blocked !== false || ['unknown', 'retryable_failure'].includes(result.state);
            this.store.issue(config.id, blocked ? result.message : null);
            return result;
        } catch (error) {
            this.store.issue(config.id, error instanceof Error ? error.message : String(error));
            throw error;
        }
    }
    private async decide(config: LuxmedMonitoringConfig, terms: LuxmedTerm[], manual: boolean): Promise<{ state: string; message: string; blocked?: false; retryAfterMs?: number }> {
        if (!this.activeAccount(config.userId, config.accountId)) return { state: 'waiting', message: 'The LuxMed account changed or is linked to more than one bot user. Resolve account ownership before smart booking.' };
        if (!manual && !this.activeMonitor(config)) return { state: 'waiting', message: 'Smart monitoring is no longer active.' };
        if (config.rebookIfExists) return { state: 'waiting', message: 'Replacement booking is paused until the existing LuxMed visit can be identified and travel checked without that visit.' };
        if (this.accounts.has(config.accountId) || this.users.has(config.userId)) return { state: 'waiting', message: 'Another booking decision is in progress.' };
        this.accounts.add(config.accountId); this.users.add(config.userId);
        const started = Date.now();
        const bookingRevision = this.store.accountBookingRevision(config.accountId);
        try {
            if (this.store.pending(config.userId).length) return { state: 'waiting', message: 'Checking the outcome of a previous booking.' };
            const readiness = await this.readiness(); if (readiness) return { state: 'waiting', message: readiness };
            const policy = this.store.policy(config.userId);
            if (!policy || policy.state !== 'confirmed' || policy.holdToken) return { state: 'waiting', message: 'Availability is awaiting review or confirmation.' };
            if (!terms.length) {
                if (this.store.db.prepare('SELECT 1 FROM luxmed_cancellation_reviews WHERE account_id=? LIMIT 1').get(config.accountId))
                    return { state: 'waiting', message: 'An earlier LuxMed cancellation outcome needs verification. Smart booking is on hold.' };
                return { state: 'waiting', message: 'LuxMed показал 0 слотов.', blocked: false };
            }
            const cancellationIssue = await this.syncCancellationReceipts(config.accountId);
            if (cancellationIssue) return { state: 'waiting', message: cancellationIssue };
            const legacyBarrier = await this.resolveLegacyBarrier(config.accountId);
            if (legacyBarrier) return { state: 'waiting', message: legacyBarrier };
            const inspected = await this.inspect(config, terms);
            if (!inspected.complete) return { state: 'waiting', message: 'Checking earlier appointment routes before choosing a day.', blocked: false, retryAfterMs: 120000 };
            const saved = this.store.policy(config.userId)!;
            let remaining = inspected.candidates;
            while (remaining.length) {
                const ranked = await rankWithJev(remaining, saved.policy.softPreferences, saved.revision);
                if (!ranked) break;
                const candidate = ranked.candidate;
                const current = this.store.policy(config.userId);
                if (!current || current.revision !== inspected.revision || current.state !== 'confirmed' || current.holdToken) throw new Error('Availability changed during the decision.');
                const snapshot = this.store.snapshot(config.accountId);
                if (!snapshot || snapshot.revision !== inspected.reservationRevision
                    || !snapshotUsable(snapshot, candidate.slot.start, candidate.slot.end, Date.now(), 60000)) throw new Error('Reservations changed or need refreshing.');
                const effectivePolicy = { ...current.policy, commitments: [...current.policy.commitments, ...this.store.scheduleAppointments(config.userId)],
                    maxTransitMinutes: Math.min(current.policy.maxTransitMinutes, config.maxTransitMinutes ?? Infinity) };
                const busy = busyIntervals(effectivePolicy, candidate.slot.start - 86400000, candidate.slot.end + 86400000, await this.intervals(config.userId, config.accountId, config.cityId));
                const rechecked = await evaluateSlot(candidate.slot, effectivePolicy, this.store.places(config.userId), busy, async q => {
                    const prior = candidate.legs.find(l => digest(l.query) === digest(q));
                    const refreshed = this.cache(config.userId).previous(q);
                    if (refreshed && refreshed.fetchedAt > (prior?.fetchedAt ?? started)) return refreshed;
                    return prior || refreshed;
                });
                if (!rechecked) {
                    remaining = remaining.filter(c => c !== candidate);
                    const nextKnownDay = remaining.reduce<string | null>((day, value) =>
                        !day || value.day < day ? value.day : day, null);
                    if (inspected.deferredFromDay && (!nextKnownDay || nextKnownDay >= inspected.deferredFromDay))
                        return { state: 'waiting', message: 'Checking routes for later slots before choosing another day.', blocked: false, retryAfterMs: 120000 };
                    continue;
                }
                if (rechecked.day !== candidate.day || rechecked.taxiLegs !== candidate.taxiLegs
                    || rechecked.travelSeconds !== candidate.travelSeconds || rechecked.leaveAt !== candidate.leaveAt) {
                    // New route facts can change the confirmed transport order
                    // or the facts Jev used. Rank the verified candidates again.
                    remaining = remaining.map(value => value === candidate ? rechecked : value);
                    continue;
                }
                if (!manual) {
                    const providerIssue = await this.providerIdentityIssue(config)
                        .catch(() => 'LuxMed provider identities could not be verified. Smart booking is waiting.');
                    if (providerIssue) return { state: 'waiting', message: providerIssue };
                }
                // All awaits are complete. Recheck synchronously immediately before persistence/submission.
                const latest = this.store.policy(config.userId);
                if (!latest || latest.revision !== current.revision || latest.holdToken || latest.state !== 'confirmed'
                    || this.store.accountBookingRevision(config.accountId) !== bookingRevision
                    || !this.activeAccount(config.userId, config.accountId) || (!manual && !this.activeMonitor(config))) throw new Error('Availability, reservations or monitoring changed before submission.');
                const submissionPlaces = this.store.places(config.userId);
                const submissionLocations = [latest.policy.originLocationId, ...latest.policy.commitments.map(c => c.locationId),
                    ...this.store.scheduleAppointments(config.userId).map(c => c.locationId)];
                if (submissionLocations.some(id => !id || !this.store.locationVerified(config.userId, id, submissionPlaces.get(id)?.revision || '')))
                    throw new Error('A travel location changed before submission.');
                const term = terms.find(t => slotFromTerm(t, config.cityId).id === candidate.slot.id)!;
                if (!term.term.isTelemedicine && !this.store.clinicVerified(config.userId, candidate.slot.locationId!, term.term.clinic || '',
                    this.store.places(config.userId).get(candidate.slot.locationId!)?.revision || '')) throw new Error('Clinic address changed before submission.');
                if (!term.term.isTelemedicine && !providerCityMatches(this.cityNames.get(`${config.accountId}:${config.cityId}`)?.name || '',
                    this.store.places(config.userId).get(candidate.slot.locationId!)?.address || '')) throw new Error('Clinic city changed before submission.');
                if (candidate.slot.preparationRequired && !this.store.isPreparationConfirmed(config.userId, current.revision, term))
                    throw new Error('Appointment preparation changed before submission.');
                if (!config.autobook && !manual) {
                    this.store.notify(`candidate:${config.id}:${candidate.slot.id}`, config.userId, `LuxMed нашёл подходящий слот.\n${bookingDetails(config.serviceName, term, rechecked)}\nя только сообщаю о слотах и сам не записывал. скажи, если записать.`);
                    return { state: 'notified', message: 'Suitable appointment notification queued.', retryAfterMs: inspected.deferredFromDay ? 120000 : undefined };
                }
                const allReservations = snapshot.value as LuxmedEvent[];
                const baselineFacts = reservationBaselineFacts(allReservations, candidate.slot.start);
                const baselineIds = allReservations.map(event => event.eventId).sort((a, b) => a - b);
                const attempt = this.store.begin(config.userId, config.accountId, manual ? null : config.id, current.revision, digest(term), { term, cityId: config.cityId,
                    rebookIfExists: config.rebookIfExists, serviceName: config.serviceName, slot: candidate.slot, journey: rechecked,
                    baseline: snapshot.value, reservationRevision: snapshot.revision });
                console.log('[LuxMed smart] Submitting verified booking', {
                    monitorId: config.id, decisionMs: Date.now() - started, ranking: ranked.source,
                    routeAgeMs: rechecked.legs.map(l => Date.now() - l.fetchedAt), cachedLegs: rechecked.legs.filter(l => l.cached).length, cache: this.cache(config.userId).metrics
                });
                const submissionStarted = Date.now();
                try {
                    const outcome = await this.api.book(config.accountId, term, config.cityId, config.rebookIfExists, attempt.id, () => {
                        const policy = this.store.policy(config.userId), snapshotNow = this.store.snapshot(config.accountId);
                        const routeChanged = rechecked.legs.some(leg => {
                            const newest = this.cache(config.userId).previous(leg.query);
                            // A newer result can change duration, transfers or the
                            // cached safety margin without changing endpoints.
                            // Re-evaluate on the next cycle instead of submitting
                            // from facts that are no longer the latest available.
                            return !usableEstimate(leg, leg.query, Date.now()) || !!newest && newest.fetchedAt > leg.fetchedAt;
                        });
                        return !!policy && policy.state === 'confirmed' && !policy.holdToken && policy.revision === current.revision && snapshotNow?.revision === snapshot.revision
                            && this.store.accountBookingRevision(config.accountId) === bookingRevision
                            && snapshotUsable(snapshotNow, candidate.slot.start, candidate.slot.end, Date.now(), 60000)
                            && rechecked.leaveAt >= Date.now() + 5 * 60000
                            && this.activeAccount(config.userId, config.accountId) && (manual || this.activeMonitor(config)) && !routeChanged
                            && submissionLocations.every(id => !!id && this.store.locationVerified(config.userId, id,
                                this.store.places(config.userId).get(id)?.revision || ''))
                            && (term.term.isTelemedicine || this.store.clinicVerified(config.userId, candidate.slot.locationId!, term.term.clinic || '',
                                this.store.places(config.userId).get(candidate.slot.locationId!)?.revision || ''))
                            && (term.term.isTelemedicine || providerCityMatches(this.cityNames.get(`${config.accountId}:${config.cityId}`)?.name || '',
                                this.store.places(config.userId).get(candidate.slot.locationId!)?.address || ''))
                            && (!candidate.slot.preparationRequired || this.store.isPreparationConfirmed(config.userId, current.revision, term));
                    }, baselineIds, baselineFacts) as BookingOutcome;
                    console.log('[LuxMed smart] Booking response', {
                        monitorId: config.id, bookingMs: Date.now() - submissionStarted,
                        state: outcome.state, errorCode: outcome.errorCode || null
                    });
                    if (outcome.state === 'succeeded' && Number.isSafeInteger(outcome.reservationId) && outcome.reservationId! > 0) {
                        this.complete(attempt, outcome.reservationId!, !!outcome.errorCode);
                        await this.acknowledgeCompletedAttempt(attempt.id, config.accountId, outcome.reservationId!);
                        return { state: 'booked', message: `Appointment booked. Reservation ${outcome.reservationId}.` };
                    }
                    if (outcome.state === 'failed') {
                        this.store.outcome(attempt.id, 'failed');
                        if (['LOCKTERM_REQUIRES_REVIEW', 'PAYMENT_OR_REFERRAL_REVIEW', 'INCOMPLETE_LOCKTERM', 'ALREADY_RESERVED',
                            'TEMPORARY_RESERVATION_CLEANUP_UNCERTAIN', 'SMART_REBOOK_REQUIRES_REVIEW',
                            'IMPEDIMENT_REQUIRES_REVIEW', 'PREPARATION_MISSING', 'BOOKING_BASELINE_REQUIRED',
                            'INCOMPLETE_RESERVATION_FEED'].includes(outcome.errorCode || '')) {
                            const message = `LuxMed needs review before another booking (${outcome.errorCode}). Smart monitoring for this account is paused. Check the visit, preparation and reservation details, including payment or referral requirements, then request a new preview. A temporary reservation may still need release.`;
                            this.store.db.transaction(() => {
                                this.store.db.prepare(`UPDATE luxmed_smart_monitors SET state='paused',status=? WHERE user_id=? AND state='active'
                                    AND monitoring_id IN (SELECT id FROM luxmed_monitorings WHERE account_id=? AND user_id=? AND active=1)`)
                                    .run(message, config.userId, config.accountId, config.userId);
                                this.store.notify(`booking-review:${attempt.id}`, config.userId,
                                    `LuxMed просит проверить кое-что вручную перед следующей записью, поэтому автозапись на этом аккаунте на паузе. проверь в LuxMed визит, подготовку и брони, включая оплату или направление, потом попроси меня заново показать правила записи. возможно, там ещё висит временная бронь, её надо снять. техническая причина: ${outcome.errorCode}.`);
                            })();
                            return { state: 'waiting', message };
                        }
                        if (outcome.errorCode === 'BOOKING_NOT_SUBMITTED')
                            return { state: 'retryable_failure', message: 'LuxMed could not prepare the booking. Monitoring is backing off before another attempt.' };
                        if (outcome.errorCode === 'ACCOUNT_BUSY') return { state: 'waiting', message: 'Another booking outcome must be resolved for this LuxMed account.' };
                        if (outcome.errorCode === 'LEGACY_AUTO_MONITOR_ACTIVE') {
                            this.store.status(config.id, 'Waiting for existing LuxMed automatic monitors on this account to be enrolled or stopped.');
                            return { state: 'waiting', message: 'An existing LuxMed automatic monitor is still active on this account.' };
                        }
                        if (outcome.errorCode === 'LEGACY_BOOKING_BARRIER') {
                            return { state: 'waiting', message: 'An earlier LuxMed booking must be verified before another booking can be submitted.' };
                        }
                        if (outcome.errorCode === 'SMART_BOOKING_NOT_ENROLLED') {
                            return { state: 'waiting', message: 'Smart booking has not been enrolled for this LuxMed account. Confirm the availability preview again.' };
                        }
                        if (outcome.errorCode === 'SMART_BOOKING_IDENTITY_UNSAFE') {
                            return { state: 'waiting', message: 'The LuxMed login is linked to another account or changed after confirmation. Smart booking is on hold until the account identity is resolved.' };
                        }
                        if (outcome.errorCode !== 'BOOKING_REJECTED') return { state: 'waiting', message: 'LuxMed could not submit the booking. Monitoring will retry.' };
                        remaining = remaining.filter(c => c !== candidate);
                        const nextKnownDay = remaining.reduce<string | null>((day, value) =>
                            !day || value.day < day ? value.day : day, null);
                        if (inspected.deferredFromDay && (!nextKnownDay || nextKnownDay >= inspected.deferredFromDay))
                            return { state: 'waiting', message: 'Checking routes for later slots before choosing another day.', blocked: false, retryAfterMs: 120000 };
                        continue;
                    }
                    if (outcome.state === 'blocked' && outcome.errorCode === 'ACCOUNT_BUSY') {
                        this.store.outcome(attempt.id, 'failed');
                        return { state: 'waiting', message: 'Another booking outcome must be resolved for this LuxMed account.' };
                    }
                } catch (error) {
                    console.warn('[LuxMed smart] Booking request failed', {
                        monitorId: config.id, bookingMs: Date.now() - submissionStarted,
                        errorCode: error instanceof LuxmedApiError ? error.code : 'UNKNOWN'
                    });
                    if (error instanceof LuxmedApiError && ['BOOKING_GUARD_CHANGED', 'ACCOUNT_BACKOFF', 'SIDECAR_PRE_DISPATCH'].includes(error.code)) {
                        this.store.outcome(attempt.id, 'failed'); return { state: 'waiting', message: error.message };
                    }
                    // A network error or missing route after dispatch cannot prove that booking failed.
                }
                this.store.outcome(attempt.id, 'unknown');
                this.store.notify(`unknown:${attempt.id}`, config.userId, 'не понял, прошла ли запись в LuxMed. проверяю брони, прежде чем пробовать ещё раз.');
                return { state: 'unknown', message: 'Checking the booking outcome before retrying.' };
            }
            return { state: 'waiting', message: 'No verified slot fits the confirmed schedule and travel limits.', blocked: false };
        } finally { this.accounts.delete(config.accountId); this.users.delete(config.userId); }
    }
    private complete(attempt: BookingAttempt, reservationId: number, providerWarning = false): void {
        const p = JSON.parse(attempt.payload) as { slot: Slot; journey: FeasibleSlot; term?: LuxmedTerm; serviceName?: string; reservationRevision?: string };
        const policy = this.store.policy(attempt.user_id);
        const currentSnapshot = this.store.snapshot(attempt.account_id);
        const monitorStopped = !!attempt.monitoring_id && !this.store.db.prepare(
            'SELECT 1 FROM luxmed_monitorings WHERE id=? AND user_id=? AND account_id=? AND active=1'
        ).get(attempt.monitoring_id, attempt.user_id, attempt.account_id);
        const conflict = policy?.revision !== attempt.policy_revision || !!policy?.holdToken
            || !currentSnapshot || currentSnapshot.revision !== p.reservationRevision
            || monitorStopped || !this.activeAccount(attempt.user_id, attempt.account_id);
        this.store.succeed(attempt.id, reservationId, { id: `reservation:${reservationId}`, start: p.slot.start - (p.slot.telemedicine ? 0 : 10 * 60000), end: p.slot.end + 10 * 60000, transitionMinutes: 0, locationId: p.journey.legs[0]?.query.to.id },
            `записал тебя в LuxMed.\n${bookingDetails(p.serviceName || `Услуга ${p.term?.term.serviceId || '?'}`, p.term, p.journey)}\nБронь: ${escapeHtml(String(reservationId))}.${providerWarning ? '\nLuxMed вернул предупреждение по записи, глянь визит и его инструкции в портале LuxMed.' : ''}${conflict ? '\nпока отправлял запись, поменялись твоё расписание, настройки поиска записи, аккаунт или брони LuxMed. проверь эту запись.' : ''}`);
        void this.refreshReservations(attempt.account_id, reservationCoverage(p.slot.start, p.slot.end), true).catch(() => console.warn('[LuxMed smart] Post-booking reservation refresh deferred'));
    }
    private async acknowledgeCompletedAttempt(id: string, accountId: number, reservationId: number): Promise<void> {
        const saved = this.store.attempt(id);
        if (!saved || !['succeeded', 'cancelled'].includes(saved.state) || saved.reservation_id !== reservationId) return;
        try {
            await this.api.acknowledgeAttempt(accountId, id, reservationId);
            if (!this.store.acknowledge(id, reservationId))
                throw new Error('Local booking acknowledgement no longer matches the saved reservation.');
        } catch (error) {
            console.warn('[LuxMed smart] Booking acknowledgement deferred', { attemptId: id, error });
        }
    }
    async reconcile(): Promise<void> {
        if (this.sweepRunning) return; this.sweepRunning = true;
        try {
            await this.reviewBookedJourneys();
            if (!this.store.workAccounts().length) return;
            let attemptAcknowledgement = false;
            try {
                const capabilities = await this.api.capabilities();
                attemptAcknowledgement = capabilities.includes('smart-booking-attempts-v3');
                if (capabilities.includes('cancellation-receipts-v3')) {
                    for (const accountId of this.store.workAccounts()) {
                        if (this.accounts.has(accountId) || !this.store.pollDue(accountId, 'receipts', 15 * 60000)) continue;
                        try { await this.syncCancellationReceipts(accountId); }
                        catch { console.warn('[LuxMed smart] Cancellation receipt review deferred', { accountId }); }
                    }
                }
            } catch { console.warn('[LuxMed smart] Cancellation receipt review deferred'); }
            if (attemptAcknowledgement) {
                for (const attempt of this.store.unacknowledged()) {
                    if (attempt.reservation_id)
                        await this.acknowledgeCompletedAttempt(attempt.id, attempt.account_id, attempt.reservation_id);
                }
            }
            for (const attempt of this.store.pending()) {
                if (!this.store.attemptDue(attempt)) continue;
                this.store.deferAttempt(attempt.id);
                try {
                    const outcome = await this.api.attempt(attempt.account_id, attempt.id).catch(error => {
                        if (error instanceof LuxmedApiError && error.status === 404) return { state: 'unknown' } as BookingOutcome;
                        throw error;
                    });
                    // A missing sidecar record does not prove the upstream request was never sent.
                    const settled = outcome;
                    if (settled.state === 'succeeded' && Number.isSafeInteger(settled.reservationId) && settled.reservationId! > 0) {
                        this.complete(attempt, settled.reservationId!, !!settled.errorCode);
                        await this.acknowledgeCompletedAttempt(attempt.id, attempt.account_id, settled.reservationId!);
                    }
                    else if (settled.state === 'failed') this.store.outcome(attempt.id, 'failed');
                    else {
                        const payload = JSON.parse(attempt.payload) as { slot: Slot; baseline: LuxmedEvent[] };
                        await this.refreshReservations(attempt.account_id, reservationCoverage(payload.slot.start, payload.slot.end), true);
                        this.store.outcome(attempt.id, 'unknown');
                        const known = new Set(payload.baseline.map(e => e.eventId));
                        const possible = (this.store.snapshot(attempt.account_id)?.value as LuxmedEvent[] || []).filter(e => !known.has(e.eventId) && zonedTime(e.date) === payload.slot.start);
                        this.store.notify(`verify:${attempt.id}`, attempt.user_id, `результат записи в LuxMed всё ещё не подтверждён. автозапись на паузе, повторную попытку отправлять не буду.${possible.length ? ` в портале сейчас на это время есть брони: ${possible.map(e => e.eventId).join(', ')}. проверь услугу и клинику.` : ''}`);
                    }
                } catch { console.warn('[LuxMed smart] Booking reconciliation deferred', { attemptId: attempt.id }); }
            }
            try { await this.reconcileLegacyBarriers(); }
            catch { console.warn('[LuxMed smart] Legacy booking barrier review deferred'); }
        } finally { this.sweepRunning = false; }
    }
    private async reviewBookedJourneys(): Promise<void> {
        const attempts = this.store.db.prepare("SELECT * FROM luxmed_booking_attempts WHERE state='succeeded' ORDER BY created_at DESC LIMIT 100").all() as BookingAttempt[];
        for (const attempt of attempts) {
            const payload = JSON.parse(attempt.payload) as { slot: Slot; journey: FeasibleSlot; cityId: number; reservationRevision?: string };
            if (payload.slot.start < Date.now() || Date.now() - (this.lastTravelReview.get(attempt.id) || 0) < 5 * 60000) continue;
            if (!this.store.blocks(attempt.user_id).some(b => b.id === `reservation:${attempt.reservation_id}`)) continue;
            this.lastTravelReview.set(attempt.id, Date.now());
            try {
                const policy = this.store.policy(attempt.user_id); if (!policy) continue;
                const currentSnapshot = this.store.snapshot(attempt.account_id);
                const reservationChanged = !currentSnapshot || currentSnapshot.revision
                    !== (this.reviewedReservationRevisions.get(attempt.id) ?? payload.reservationRevision);
                // Reviews consume facts refreshed by active monitoring or an
                // address change. A completed booking must not poll Google or
                // LuxMed every five minutes for weeks until the appointment.
                const refreshed = payload.journey.legs.map(l => this.cache(attempt.user_id).previous(l.query));
                const routeChanged = refreshed.some((estimate, i) => {
                    const booked = payload.journey.legs[i];
                    return !!estimate && estimate.fetchedAt > booked.fetchedAt
                        && (estimate.status !== booked.status || estimate.departure !== booked.departure
                            || estimate.arrival !== booked.arrival || estimate.durationSeconds !== booked.durationSeconds
                            || estimate.distanceMeters !== booked.distanceMeters);
                });
                const changed = policy.revision !== attempt.policy_revision || reservationChanged
                    || routeChanged;
                if (!changed) continue;
                const existing = (await this.intervals(attempt.user_id, attempt.account_id, payload.cityId)).filter(b => b.id !== `reservation:${attempt.reservation_id}`);
                const effectivePolicy = { ...policy.policy, commitments: [...policy.policy.commitments, ...this.store.scheduleAppointments(attempt.user_id)] };
                const busy = busyIntervals(effectivePolicy, payload.slot.start - 86400000, payload.slot.end + 86400000, existing);
                const fits = await evaluateSlot(payload.slot, effectivePolicy, this.store.places(attempt.user_id), busy, async q => {
                    const i = payload.journey.legs.findIndex(l => this.cache(attempt.user_id).key(l.query) === this.cache(attempt.user_id).key(q));
                    return i >= 0 ? refreshed[i] || payload.journey.legs[i] : null;
                });
                if (!fits) this.store.notify(`travel-conflict:${attempt.id}:${policy.revision}:${currentSnapshot?.revision || 'missing'}`, attempt.user_id,
                    `обновлённая дорога, расписание или другая бронь LuxMed могут конфликтовать с бронью ${attempt.reservation_id}. проверь маршрут. запись я не отменял.`);
                if (currentSnapshot) this.reviewedReservationRevisions.set(attempt.id, currentSnapshot.revision);
            } catch { console.warn('[LuxMed smart] Booked journey review deferred', { attemptId: attempt.id }); }
        }
    }
}
export const smartBooking = new SmartBookingCoordinator();
