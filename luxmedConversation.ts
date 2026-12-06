import { AsyncLocalStorage } from 'node:async_hooks';
import { smartStore } from './luxmedSmartStore';
import type { AIStreamResult } from './aiService';
import { isProviderDown } from './providerHealth';
import { recordEvent } from './eventLog';

/** Background reminder turns cannot approve review of incoming user messages. */
export const availabilityTurn = new AsyncLocalStorage<{ userId: number; holdToken: string | null; keepReason?: string }>();

export async function availabilityReplyTurn(userId: number, holdToken: string | null, reply: () => Promise<AIStreamResult>): Promise<AIStreamResult> {
    return availabilityTurn.run({ userId, holdToken }, async () => {
        const result = await reply();
        const turn = availabilityTurn.getStore()!;
        if (holdToken && turn.keepReason) {
            recordEvent('luxmed_hold_released', 'info', { userId, data: { by: 'kept', reason: turn.keepReason } });
        } else if (holdToken && !result.providerError && result.emptyReason !== 'aborted' && !isProviderDown()
            && smartStore.release(userId, holdToken)) {
            recordEvent('luxmed_hold_released', 'info', { userId, data: { by: 'code' } });
        }
        return result;
    });
}

export function requireCurrentAvailabilityTurn(userId: number): void {
    const turn = availabilityTurn.getStore();
    if (!turn || turn.userId !== userId || turn.holdToken !== (smartStore.policy(userId)?.holdToken || null)) {
        throw new Error('A newer user message needs review before changing or confirming availability.');
    }
}
