export type ProviderErrorKind = 'transient' | 'credits' | 'auth' | 'malformed' | 'unknown';

/** Short message for logging, without dragging a whole stack into one line. */
function errMsg(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/** An intentional cancel (burst-coalescer soft-abort, SIGTERM) — must never be
 * retried or reclassified as a provider failure. Matches by name/constructor
 * and message because the SDKs' abort errors don't set a consistent `.name`. */
export function isAbortLikeError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    return err.name === 'AbortError'
        || err.constructor?.name === 'APIUserAbortError'
        || /aborted|cancel/i.test(err.message);
}

/** Classify a provider failure so we know whether to retry it and, if it
 * survives all retries, which friendly line to show.
 *  - transient: retry it (429 / 5xx / 529 overloaded / dropped connection)
 *  - credits:   balance exhausted — no retry, and we name it outright because
 *               exactly one action fixes it (top up)
 *  - auth:      unrecoverable, tell the user it's on our side (bad/absent key,
 *               revoked access) — no retry, it won't change
 *  - malformed: we built a bad request (400/404/422) — a bug to fix, not retry
 *  - unknown:   anything unrecognised — treat conservatively (no retry) */
export function classifyProviderError(err: unknown): ProviderErrorKind {
    const anyErr = err as { status?: number; code?: string; name?: string; constructor?: { name?: string } };
    const status = typeof anyErr?.status === 'number' ? anyErr.status : undefined;
    const code = typeof anyErr?.code === 'string' ? anyErr.code : undefined;
    const ctor = anyErr?.constructor?.name ?? anyErr?.name;
    const msg = errMsg(err).toLowerCase();

    // Out of money. Checked BEFORE the generic auth branch because Anthropic
    // returns it as a 400 with an ordinary invalid_request_error — status alone
    // is indistinguishable from a malformed request, so match the message.
    // `insufficient_quota` is the OpenAI-compat shape of the same thing.
    if (/credit balance|insufficient[\s_-]?(credit|quota|funds)|billing/.test(msg)
        || code === 'insufficient_quota') {
        return 'credits';
    }

    // Auth: fixed by a human, never by retrying.
    if (status === 401 || status === 403
        || /invalid[\s_-]?api[\s_-]?key|authentication|x-api-key|permission denied/.test(msg)) {
        return 'auth';
    }

    // Transient: worth another attempt.
    if (status === 408 || status === 409 || status === 429
        || (status !== undefined && status >= 500)
        || /overloaded|rate.?limit|too many requests|service unavailable|internal server error|timeout|timed out|econnreset|etimedout|econnrefused|eai_again|enotfound|socket hang up|fetch failed|network|terminated|connection error/.test(msg)
        || ctor === 'APIConnectionError' || ctor === 'APIConnectionTimeoutError'
        || (code !== undefined && ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE'].includes(code))) {
        return 'transient';
    }

    // A request the model/API rejected as malformed — our bug to prevent, not
    // to retry (retrying re-sends the same bad request).
    if (status === 400 || status === 404 || status === 422) return 'malformed';

    return 'unknown';
}
