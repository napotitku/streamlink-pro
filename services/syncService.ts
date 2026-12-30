/**
 * syncService.ts
 *
 * Single-responsibility abstraction over all Firebase Realtime Database
 * reads and writes. No Firebase SDK methods should be imported directly
 * in presentation components or hooks — route everything through here.
 */

import {
    ref, set, get, update, remove, onValue, onDisconnect, runTransaction, serverTimestamp, query,
    orderByChild, limitToLast, onChildAdded, onChildChanged, onChildRemoved, DataSnapshot,
} from 'firebase/database';
import { db } from '@/src/firebase';
import { ChatMessage, HypeTrainData, Platform, SharedSettings, StreamStats } from '@/types';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface FeaturedMessagePayload {
    type: 'SET_FEATURED' | 'CLEAR_FEATURED';
    /** `key` is messageKey(id), so the database rules can look the message up. */
    payload: (ChatMessage & { featuredAt: number; key?: string }) | null;
    timestamp: number;
    autoDismissEnabled: boolean;
    autoDismissSeconds: number;
    featuredAt: number | null;
    /** Who put it on air. Until it ends, only they may replace it or take it off (database.rules.json). */
    ownerUid?: string | null;
}

/** Shared per-message state: what anyone clicked. */
export interface MessageMarks {
    isRead?: boolean;
    isTrashed?: boolean;
    isInteresting?: boolean;
    /** Deleted by a moderator on the platform. Anyone may then take it off air. */
    removed?: boolean;
}

/** An "Up next" entry. Carries its message, so it survives the chat being trimmed. */
export interface QueueEntry {
    key: string;
    by: string;
    at: number;
    message: ChatMessage;
}

/** One open dashboard tab. */
export interface Client {
    uid: string;
    clientId: string;
    name: string;
    joinedAt: number;
    /** Heartbeat, server time. */
    seen: number;
    /** Platforms this tab could read, since when, and how well (lower rank wins). */
    can?: Partial<Record<Platform, { at: number; rank: number }>>;
}

/** Where YouTube polling got to, so the next reader continues instead of starting over. */
export interface YouTubeCursor {
    videoId: string;
    liveChatId: string;
    pageToken: string | null;
    /** Server time before which the chat / the viewer count must not be asked for again. */
    pollAfter: number;
    statsAfter: number;
}

export type SessionSetup = Partial<SharedSettings> & { activeAt?: number };

type Unsubscribe = () => void;

/** Debug logs overwrite a fixed set of slots, so the node never grows past this many entries. */
const LOG_SLOTS = 50;
const LOG_SLOT_KEY = 'streamlink_debug_log_slot';
let nextLogSlot = (() => {
    try { return (Number(localStorage.getItem(LOG_SLOT_KEY)) || 0) % LOG_SLOTS; } catch { return 0; }
})();


// ─── Internal helpers ─────────────────────────────────────────────────────────

/** Recursively strips `undefined` values — Firebase rejects them. */
const sanitize = (obj: unknown): unknown => {
    if (obj === null || obj === undefined) return null;
    if (typeof obj !== 'object') return obj;
    if (obj instanceof Date) return obj.toISOString();
    if (Array.isArray(obj)) return obj.map(sanitize);
    return Object.fromEntries(
        Object.entries(obj as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, sanitize(v)])
    );
};

// ─── Shared session ──────────────────────────────────────────────────────────

/** Links and chat are kept this long after the stream was last live (or the link was pasted). */
export const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
/** A tab whose heartbeat is older than this is gone. Same number in database.rules.json. */
export const CLIENT_STALE_MS = 150_000;
/** Newest chat messages kept for everyone. Starred ones are kept beyond this (`session/starred`). */
export const MAX_MESSAGES = 2000;

const SESSION = 'session';

let clockOffset = 0;
let watchingClock = false;
const watchClock = () => {
    if (watchingClock) return;
    watchingClock = true;
    onValue(ref(db, '.info/serverTimeOffset'), snap => { clockOffset = Number(snap.val()) || 0; });
};
/** Server time in ms. Shared timestamps use it, so two computers with different clocks agree. */
export const serverNow = (): number => Date.now() + clockOffset;
/** A shared timestamp on this computer's clock. */
const toLocal = (at: number): number => at - clockOffset;

/** A message ID as a database key (YouTube's IDs contain dots, which keys can't). */
export const messageKey = (id: string): string =>
    id.replace(/[.#$/[\]%\x00-\x1f\x7f]/g, c => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`);

const warn = (what: string) => (err: unknown) => console.warn(`[sync] ${what} failed`, err);

const reviveMessage = (data: any): ChatMessage => ({
    ...data,
    timestamp: new Date(data.timestamp),
    ...(data.pinnedAt ? { pinnedAt: toLocal(data.pinnedAt) } : {}),
});

const reviveFeatured = (data: FeaturedMessagePayload | null): FeaturedMessagePayload | null => {
    if (!data?.featuredAt) return data;
    const featuredAt = toLocal(data.featuredAt);
    return { ...data, featuredAt, payload: data.payload ? { ...data.payload, featuredAt } : null };
};

/** Its time on air is up. `featuredAt` in server time, as stored. */
const isOver = (c: FeaturedMessagePayload): boolean =>
    !!c.autoDismissEnabled && !!c.featuredAt && serverNow() > c.featuredAt + c.autoDismissSeconds * 1000;

/** Who may act on what's on air. Mirrors the `currentComment` rule in database.rules.json. */
export interface OnAirAccess {
    uid: string;
    isPresent: (uid: string) => boolean;
    isRemoved: (key: string) => boolean;
}

const mayTouch = (c: FeaturedMessagePayload | null, who: OnAirAccess): boolean =>
    !c || c.type !== 'SET_FEATURED' || !c.ownerUid || c.ownerUid === who.uid || isOver(c)
    || !who.isPresent(c.ownerUid) || (!!c.payload?.key && who.isRemoved(c.payload.key));

/** The session node, one method per thing the dashboards share. */
export const sessionStore = {
    listenToConnection(callback: (connected: boolean) => void): Unsubscribe {
        watchClock();
        return onValue(ref(db, '.info/connected'), snap => callback(snap.val() === true));
    },

    /** Live value of one session node. */
    listen<T>(node: 'setup' | 'presence' | 'people' | 'stats' | 'quota' | 'marks', callback: (value: T | null) => void, onError?: (err: Error) => void): Unsubscribe {
        return onValue(ref(db, `${SESSION}/${node}`), snap => callback(snap.val() as T | null), err => {
            console.warn(`[sync] reading ${node} failed`, err);
            onError?.(err);
        });
    },

    // ── Who's here ───────────────────────────────────────────────────────────

    /** Announces this tab; the server removes it when the connection drops. Resolves once stored. */
    async join(client: Pick<Client, 'uid' | 'clientId' | 'name'>, ranks: Partial<Record<Platform, number | null>>): Promise<void> {
        const node = ref(db, `${SESSION}/presence/${client.uid}/${client.clientId}`);
        const can = Object.fromEntries(Object.entries(ranks)
            .filter(([, rank]) => rank !== null && rank !== undefined)
            .map(([platform, rank]) => [platform, { at: serverTimestamp(), rank }]));
        void onDisconnect(node).remove().catch(warn('presence'));
        void set(ref(db, `${SESSION}/people/${client.uid}`), client.name).catch(warn('name'));
        await set(node, { name: client.name, joinedAt: serverTimestamp(), seen: serverTimestamp(), can });
    },

    leave(uid: string, clientId: string): void {
        const node = ref(db, `${SESSION}/presence/${uid}/${clientId}`);
        void onDisconnect(node).cancel().catch(() => {});
        void remove(node).catch(() => {});
    },

    heartbeat(uid: string, clientId: string): void {
        update(ref(db, `${SESSION}/presence/${uid}/${clientId}`), { seen: serverTimestamp() }).catch(warn('heartbeat'));
    },

    /** Offers to read a platform (or stops offering, with null). Resolves once stored. */
    offer(uid: string, clientId: string, platform: Platform, rank: number | null): Promise<void> {
        return set(ref(db, `${SESSION}/presence/${uid}/${clientId}/can/${platform}`), rank === null ? null : { at: serverTimestamp(), rank });
    },

    // ── Settings, stats, quota ───────────────────────────────────────────────

    /** Saves shared settings and restarts the 6 hours. */
    saveSetup(changes: Partial<SharedSettings>): Promise<void> {
        return update(ref(db, `${SESSION}/setup`), { ...changes, activeAt: serverTimestamp() });
    },

    /** The stream is on: keep the session for another 6 hours. */
    touch(): void {
        set(ref(db, `${SESSION}/setup/activeAt`), serverTimestamp()).catch(warn('keep-alive'));
    },

    /** Forgets the links and chat of a stream that's over. Safe to call from several dashboards at once. */
    async expire(): Promise<void> {
        const result = await runTransaction(ref(db, `${SESSION}/setup`), (setup: SessionSetup | null) => {
            if (setup?.activeAt && serverNow() - setup.activeAt <= SESSION_TTL_MS) return undefined;
            return { ...setup, youtubeVideoId: null, kocouriThreadLink: null, activeAt: serverNow() };
        });
        if (!result.committed) return;
        await update(ref(db, SESSION), { messages: null, marks: null, starred: null, youtube: null });
        // Entries can belong to someone else; the rules let anyone remove them after 6 hours.
        const queue = (await get(ref(db, `${SESSION}/queue`))).val() as Record<string, { at: number }> | null;
        for (const [key, entry] of Object.entries(queue ?? {})) {
            if (serverNow() - entry.at > SESSION_TTL_MS) this.dequeue(key);
        }
    },

    setStats(platform: Platform, stats: StreamStats): void {
        set(ref(db, `${SESSION}/stats/${platform}`), sanitize(stats)).catch(warn('stats'));
    },

    /** Adds API units to the day's count. `day` is the Pacific date the quota belongs to. */
    addQuota(day: string, units: number): void {
        runTransaction(ref(db, `${SESSION}/quota`), (q: { day: string; used: number } | null) =>
            ({ day, used: (q?.day === day ? q.used : 0) + units })).catch(warn('quota'));
    },

    async getYouTubeCursor(): Promise<YouTubeCursor | null> {
        return (await get(ref(db, `${SESSION}/youtube`))).val() as YouTubeCursor | null;
    },

    setYouTubeCursor(cursor: YouTubeCursor | null): void {
        set(ref(db, `${SESSION}/youtube`), cursor).catch(warn('YouTube position'));
    },

    // ── Chat ─────────────────────────────────────────────────────────────────

    /** The newest messages. `onRemoved` fires for deletions and for messages pushed out by newer ones. */
    listenToMessages(callbacks: {
        onMessage: (key: string, message: ChatMessage, at: number) => void;
        onRemoved: (key: string) => void;
        /** The first page is in. */
        onReady: () => void;
    }): Unsubscribe {
        const newest = query(ref(db, `${SESSION}/messages`), orderByChild('at'), limitToLast(MAX_MESSAGES));
        const onMessage = (snap: DataSnapshot) => {
            const { at, ...data } = snap.val();
            callbacks.onMessage(snap.key!, reviveMessage(data), at);
        };
        const stops = [
            onChildAdded(newest, onMessage, warn('reading chat')),
            onChildChanged(newest, onMessage),
            onChildRemoved(newest, snap => callbacks.onRemoved(snap.key!)),
            onValue(newest, callbacks.onReady, { onlyOnce: true }),
        ];
        return () => stops.forEach(stop => stop());
    },

    addMessage(message: ChatMessage, at: number): void {
        const { isRead, isFeatured, featuredAt, isTrashed, isInteresting, ...data } = message; // those are marks
        const pinnedAt = data.pinnedAt ? data.pinnedAt + clockOffset : undefined;
        set(ref(db, `${SESSION}/messages/${messageKey(message.id)}`), sanitize({ ...data, pinnedAt, at })).catch(warn('message'));
    },

    /** Drops messages that no longer fit, with their marks unless they stay as a starred copy. */
    dropMessages(keys: string[], keepMarks: (key: string) => boolean): void {
        update(ref(db, SESSION), Object.fromEntries(keys.flatMap(key =>
            [[`messages/${key}`, null], ...(keepMarks(key) ? [] : [[`marks/${key}`, null]])]))).catch(warn('trimming chat'));
    },

    setAvatars(avatars: Record<string, string>): void {
        const changes = Object.fromEntries(Object.entries(avatars).map(([key, url]) => [`${key}/avatarUrl`, url]));
        if (Object.keys(changes).length) update(ref(db, `${SESSION}/messages`), changes).catch(warn('avatars'));
    },

    mark(key: string, marks: { [K in keyof MessageMarks]: boolean | null }): void {
        update(ref(db, `${SESSION}/marks/${key}`), marks).catch(warn('mark'));
    },

    /** Stars a message for everyone. The star holds its own copy, so trimming the chat can't lose it. */
    star(key: string, entry: { message: ChatMessage; at: number }): void {
        const { isRead, isFeatured, featuredAt, isTrashed, isInteresting, ...message } = entry.message;
        const pinnedAt = message.pinnedAt ? message.pinnedAt + clockOffset : undefined;
        update(ref(db, SESSION), {
            [`starred/${key}`]: sanitize({ at: entry.at, message: { ...message, pinnedAt } }),
            [`marks/${key}/isInteresting`]: true,
        }).catch(warn('star'));
    },

    /** `trimmed`: only the star kept it, so its marks go too. */
    unstar(key: string, trimmed: boolean): void {
        update(ref(db, SESSION), {
            [`starred/${key}`]: null,
            [trimmed ? `marks/${key}` : `marks/${key}/isInteresting`]: null,
        }).catch(warn('star'));
    },

    listenToStarred(callback: (starred: Map<string, { message: ChatMessage; at: number }>) => void): Unsubscribe {
        return onValue(ref(db, `${SESSION}/starred`), snap => {
            const entries = Object.entries((snap.val() ?? {}) as Record<string, { message: ChatMessage; at: number }>);
            callback(new Map(entries.map(([key, { message, at }]) => [key, { message: reviveMessage(message), at }])));
        }, warn('reading starred messages'));
    },

    enqueue(message: ChatMessage, uid: string): void {
        set(ref(db, `${SESSION}/queue/${messageKey(message.id)}`), sanitize({ by: uid, at: serverNow(), message })).catch(warn('queue'));
    },

    /** Refused by the rules when it's someone else's and they're here. */
    dequeue(key: string): void {
        remove(ref(db, `${SESSION}/queue/${key}`)).catch(warn('queue'));
    },

    listenToQueue(callback: (queue: QueueEntry[]) => void): Unsubscribe {
        return onValue(ref(db, `${SESSION}/queue`), snap => {
            const entries = Object.entries((snap.val() ?? {}) as Record<string, Omit<QueueEntry, 'key'>>);
            callback(entries
                .map(([key, entry]) => ({ ...entry, key, message: reviveMessage(entry.message) }))
                .sort((a, b) => a.at - b.at));
        }, warn('reading the queue'));
    },

    // ── On air ───────────────────────────────────────────────────────────────

    /**
     * Puts a message on air unless someone else's is there. Two people clicking at once can't both
     * win: it's a transaction, and the rules check the owner again on the server.
     */
    async putOnAir(message: ChatMessage, who: OnAirAccess, timing: { autoDismissEnabled: boolean; autoDismissSeconds: number }, onlyIfFree = false): Promise<boolean> {
        const featuredAt = serverNow();
        const payload = sanitize({
            type: 'SET_FEATURED',
            payload: { ...message, isFeatured: true, isRead: false, isTrashed: false, featuredAt, key: messageKey(message.id) },
            timestamp: featuredAt,
            autoDismissEnabled: timing.autoDismissEnabled,
            autoDismissSeconds: timing.autoDismissSeconds,
            featuredAt,
            ownerUid: who.uid,
        });
        const result = await runTransaction(ref(db, 'currentComment'), (current: FeaturedMessagePayload | null) => {
            if (!mayTouch(current, who) || (onlyIfFree && current?.type === 'SET_FEATURED')) return undefined;
            return payload;
        });
        return result.committed;
    },

    /** Takes this message off air, if it's still there and `who` may. */
    async takeOffAir(key: string, who: OnAirAccess): Promise<boolean> {
        const result = await runTransaction(ref(db, 'currentComment'), (current: FeaturedMessagePayload | null) => {
            if (!current) return null; // maybe just not loaded yet: the server answers with the real value
            if (current.type !== 'SET_FEATURED' || messageKey(current.payload?.id ?? '') !== key || !mayTouch(current, who)) return undefined;
            return {
                type: 'CLEAR_FEATURED', payload: null, timestamp: serverNow(), featuredAt: null,
                autoDismissEnabled: current.autoDismissEnabled, autoDismissSeconds: current.autoDismissSeconds,
            };
        });
        return result.committed;
    },
};

// ─── Featured message (currentComment) ───────────────────────────────────────

export const syncService = {
    /**
     * Subscribes to the `currentComment` node.
     * Fires immediately with the current value, then on every change. `featuredAt` is on this
     * computer's clock. Dashboards write it through sessionStore.putOnAir / takeOffAir.
     * Returns an unsubscribe function.
     */
    listenToFeaturedMessage(callback: (payload: FeaturedMessagePayload | null) => void): Unsubscribe {
        watchClock();
        return onValue(ref(db, 'currentComment'), (snapshot) => {
            callback(reviveFeatured(snapshot.val() as FeaturedMessagePayload | null));
        });
    },

    // ─── Hype Train (hypeTrain) ───────────────────────────────────────────────

    /** Subscribes to the `hypeTrain` node. */
    listenToHypeTrain(callback: (data: HypeTrainData | null) => void): Unsubscribe {
        const dbRef = ref(db, 'hypeTrain');
        return onValue(dbRef, (snapshot) => {
            callback(snapshot.val() as HypeTrainData | null);
        });
    },

    /** Writes a HypeTrain state update. Pass `null` to clear. */
    setHypeTrain(data: HypeTrainData | null): Promise<void> {
        return set(ref(db, 'hypeTrain'), data);
    },

    /**
     * Clears a stale test/simulation HypeTrain on Dashboard mount.
     * No-op if the current value is not a test entry.
     */
    async clearSimulatedHypeTrain(): Promise<void> {
        const dbRef = ref(db, 'hypeTrain');
        const snapshot = await get(dbRef);
        const data = snapshot.val() as HypeTrainData | null;
        if (data?.isTest) {
            await set(dbRef, null);
        }
    },

    // ─── Debug logging ────────────────────────────────────────────────────────

    /**
     * Writes a structured log entry to `debug_logs/hype_train` (Twitch connection, auth
     * and Hype Train events). Entries go into a ring of LOG_SLOTS slots, oldest overwritten
     * first; sort by `timestamp` when reading them in the Firebase console.
     */
    logHypeTrainEvent(category: string, message: string, readOnly: boolean): Promise<void> {
        const slot = nextLogSlot;
        nextLogSlot = (nextLogSlot + 1) % LOG_SLOTS;
        try { localStorage.setItem(LOG_SLOT_KEY, String(nextLogSlot)); } catch { /* storage blocked */ }
        const logRef = ref(db, `debug_logs/hype_train/slot_${String(slot).padStart(2, '0')}`);
        return set(logRef, sanitize({
            timestamp: new Date().toISOString(),
            category,
            message,
            readOnly,
        }));
    },
};
