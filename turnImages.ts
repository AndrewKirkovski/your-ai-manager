import type {ProviderImage} from './aiProvider';

const TTL_MS = 15 * 60 * 1000;
const MAX_IMAGES = 4;

type Entry = { image: ProviderImage; expiresAt: number; timer: NodeJS.Timeout };

/** Image bytes live only in memory. Row IDs keep cancelled bursts retryable. */
export class TurnImageStore {
    private users = new Map<number, Map<number, Entry>>();

    constructor(private now: () => number = Date.now) {}

    set(userId: number, rowId: number, image: ProviderImage): void {
        this.prune(userId);
        this.remove(userId, rowId);
        let rows = this.users.get(userId);
        if (!rows) this.users.set(userId, rows = new Map());
        const timer = setTimeout(() => this.remove(userId, rowId), TTL_MS);
        timer.unref();
        rows.set(rowId, { image, expiresAt: this.now() + TTL_MS, timer });
        if (rows.size > MAX_IMAGES) this.remove(userId, rows.keys().next().value!);
    }

    get(userId: number, rowId: number): ProviderImage[] | undefined {
        this.prune(userId);
        const entry = this.users.get(userId)?.get(rowId);
        return entry ? [entry.image] : undefined;
    }

    /** Clear only images included in this reply, leaving newer photos pending. */
    markAnswered(userId: number, images: ProviderImage[]): void {
        const answered = new Set(images);
        for (const [rowId, entry] of this.users.get(userId) ?? []) {
            if (answered.has(entry.image)) this.remove(userId, rowId);
        }
    }

    private prune(userId: number): void {
        for (const [rowId, entry] of this.users.get(userId) ?? []) {
            if (entry.expiresAt <= this.now()) this.remove(userId, rowId);
        }
    }

    private remove(userId: number, rowId: number): void {
        const rows = this.users.get(userId);
        const entry = rows?.get(rowId);
        if (entry) clearTimeout(entry.timer);
        rows?.delete(rowId);
        if (rows?.size === 0) this.users.delete(userId);
    }
}

export const turnImages = new TurnImageStore();
