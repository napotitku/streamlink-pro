import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, ChatMessage, SharedSettings } from '@/types';
import {
    FeaturedMessagePayload, MAX_MESSAGES, MessageMarks, QueueEntry, messageKey, serverNow, sessionStore, syncService,
} from '@/services/syncService';
import type { ModerationEvent } from '@/services/twitchService';
import type { SharedSession } from '@/src/hooks/useSharedSession';

type StoreState = Pick<AppState, 'messages' | 'featuredMessage' | 'onAir' | 'queued'>;

/** Others clean up an ended message only after its owner had the chance. */
const OTHERS_GRACE_MS = 2_000;
/** In a busy chat, redraw the list at most this often. */
const REDRAW_MS = 200;

/**
 * Messages, what's on air and the "Up next" queue, shared by every open dashboard through Firebase.
 *
 * Nothing here is local: actions write to the database and the listeners bring the change back, so
 * everyone sees the same. A message on air belongs to whoever put it there; until it ends, only
 * they can replace it or take it off. `onNotice` tells the user why an action was refused.
 */
export const useMessageStore = (
    session: SharedSession,
    settings: Pick<SharedSettings, 'autoDismissEnabled' | 'autoDismissSeconds' | 'showSubscriptions'>,
    onNotice: (text: string) => void,
) => {
    const { uid, connected, isPresent, nameOf, isJanitor } = session;
    const [chat, setChat] = useState<ReadonlyMap<string, { message: ChatMessage; at: number }>>(new Map());
    const [starred, setStarred] = useState<ReadonlyMap<string, { message: ChatMessage; at: number }>>(new Map());
    const [marks, setMarks] = useState<Record<string, MessageMarks>>({});
    const [queue, setQueue] = useState<QueueEntry[]>([]);
    const [current, setCurrent] = useState<FeaturedMessagePayload | null>(null);
    const [currentLoaded, setCurrentLoaded] = useState(false);
    const [chatReady, setChatReady] = useState(false);

    /** The chat as the listener knows it, readable right after a write (state lags a render). */
    const chatRef = useRef(new Map<string, { message: ChatMessage; at: number }>());
    const lastAt = useRef(0);
    const live = useRef({ marks, starred, queue, current, settings, session, onNotice });
    live.current = { marks, starred, queue, current, settings, session, onNotice };
    const janitor = useRef(isJanitor);
    janitor.current = isJanitor;

    useEffect(() => {
        if (!uid) return;
        const map = chatRef.current;
        // Changes come message by message, even when the whole chat loads or is cleared. Redraw and
        // trim once per batch, never inside the listener: a write there re-enters it.
        let timer: ReturnType<typeof setTimeout> | undefined;
        let lastRedraw = 0;
        const pushedOut = new Set<string>();
        const publish = () => {
            timer ??= setTimeout(() => {
                timer = undefined;
                lastRedraw = Date.now();
                setChat(new Map(map));
                // Still full means newer messages pushed these out. Otherwise the chat was cleared.
                const trimmed = [...pushedOut].filter(key => !map.has(key));
                pushedOut.clear();
                if (janitor.current && trimmed.length && map.size >= MAX_MESSAGES) {
                    sessionStore.dropMessages(trimmed, key => live.current.starred.has(key));
                }
            }, Math.max(0, lastRedraw + REDRAW_MS - Date.now()));
        };
        const stops = [
            sessionStore.listenToMessages({
                onMessage: (key, message, at) => {
                    map.set(key, { message, at });
                    lastAt.current = Math.max(lastAt.current, at);
                    publish();
                },
                onRemoved: key => {
                    map.delete(key);
                    pushedOut.add(key);
                    publish();
                },
                onReady: () => setChatReady(true),
            }),
            sessionStore.listen<Record<string, MessageMarks>>('marks', value => setMarks(value ?? {})),
            sessionStore.listenToStarred(setStarred),
            sessionStore.listenToQueue(setQueue),
            syncService.listenToFeaturedMessage(value => { setCurrent(value); setCurrentLoaded(true); }),
        ];
        return () => {
            clearTimeout(timer);
            stops.forEach(stop => stop());
            map.clear();
            setChatReady(false);
            setCurrentLoaded(false);
        };
    }, [uid]);

    // ── What the dashboard shows ─────────────────────────────────────────────
    const onAirMessage = current?.type === 'SET_FEATURED' ? current.payload : null;
    const onAirKey = onAirMessage ? messageKey(onAirMessage.id) : null;

    const messages = useMemo(() => {
        const merge = (key: string, message: ChatMessage): ChatMessage => {
            const { removed, ...clicked } = marks[key] ?? {};
            return { ...message, isRead: false, ...clicked, isFeatured: key === onAirKey };
        };
        return [...new Map([...starred, ...chat])] // starred ones stay after the chat is trimmed
            .sort((a, b) => b[1].at - a[1].at)
            .filter(([, { message }]) => settings.showSubscriptions || message.eventType !== 'subscription')
            .map(([key, { message }]) => merge(key, message));
    }, [chat, starred, marks, onAirKey, settings.showSubscriptions]);

    const featuredMessage = useMemo<ChatMessage | null>(() => onAirMessage
        ? { ...onAirMessage, timestamp: new Date(onAirMessage.timestamp), isFeatured: true } : null, [onAirMessage]);

    const access = useCallback(() => ({
        uid: uid ?? '',
        isPresent,
        isRemoved: (key: string) => !!live.current.marks[key]?.removed,
    }), [uid, isPresent]);

    const ownerUid = onAirMessage ? current?.ownerUid ?? null : null;
    const mine = !!ownerUid && ownerUid === uid;
    const state: StoreState = {
        messages,
        featuredMessage,
        onAir: onAirMessage ? {
            mine,
            locked: !!ownerUid && !mine && isPresent(ownerUid),
            ownerName: ownerUid ? nameOf(ownerUid) : '',
            durationSeconds: current?.autoDismissEnabled ? current.autoDismissSeconds : 0,
        } : null,
        queued: queue.map(entry => ({
            message: entry.message,
            mine: entry.by === uid,
            name: nameOf(entry.by),
            canRemove: entry.by === uid || !isPresent(entry.by),
        })),
    };

    // ── Actions ──────────────────────────────────────────────────────────────
    const offline = useCallback(() => {
        // Queued writes would go on air at some random later moment.
        if (live.current.session.connected) return false;
        live.current.onNotice('No connection to the server. Try again in a moment.');
        return true;
    }, []);

    const findMessage = (key: string) => chatRef.current.get(key)?.message ?? live.current.starred.get(key)?.message ?? live.current.queue.find(q => q.key === key)?.message;

    const refuse = useCallback(() => {
        const owner = live.current.current?.ownerUid;
        live.current.onNotice(`${owner ? live.current.session.nameOf(owner) : 'Someone else'}'s comment is on air. Press Q to line yours up next.`);
    }, []);

    const putOnAir = useCallback(async (message: ChatMessage, onlyIfFree: boolean): Promise<boolean> => {
        const key = messageKey(message.id);
        const before = live.current.current;
        try {
            if (!await sessionStore.putOnAir(message, access(), live.current.settings, onlyIfFree)) return false;
        } catch (err) {
            console.warn('[on air] refused', err);
            return false;
        }
        const replaced = before?.type === 'SET_FEATURED' && before.payload ? messageKey(before.payload.id) : null;
        if (replaced && replaced !== key) sessionStore.mark(replaced, { isRead: true });
        sessionStore.mark(key, { isRead: null, isTrashed: null });
        if (live.current.queue.some(q => q.key === key)) sessionStore.dequeue(key);
        return true;
    }, [access]);

    /** Puts a message on air. My own message there is replaced; someone else's isn't. */
    const featureMessage = useCallback(async (id: string) => {
        const message = findMessage(messageKey(id));
        if (!message || offline()) return;
        if (!await putOnAir(message, false)) refuse();
    }, [putOnAir, offline, refuse]);

    /** Takes a message off air. False when it's someone else's. */
    const takeOff = useCallback(async (key: string): Promise<boolean> => {
        try {
            if (!await sessionStore.takeOffAir(key, access())) return false;
        } catch (err) {
            console.warn('[on air] refused', err);
            return false;
        }
        sessionStore.mark(key, { isRead: true });
        return true;
    }, [access]);

    const isOnAir = (key: string) => {
        const c = live.current.current;
        return c?.type === 'SET_FEATURED' && !!c.payload && messageKey(c.payload.id) === key;
    };

    const markAsRead = useCallback(async (id: string) => {
        const key = messageKey(id);
        if (offline()) return;
        if (!isOnAir(key)) sessionStore.mark(key, { isRead: true, isTrashed: null });
        else if (!await takeOff(key) && isOnAir(key)) refuse();
    }, [takeOff, offline, refuse]);

    const clearFeatured = useCallback(() => {
        const c = live.current.current;
        if (c?.type === 'SET_FEATURED' && c.payload) void markAsRead(c.payload.id);
    }, [markAsRead]);

    /** True when it's in the queue by someone who's here, so it's theirs to remove. */
    const queuedByOther = useCallback((key: string) => {
        const entry = live.current.queue.find(q => q.key === key);
        if (!entry || entry.by === uid || isPresent(entry.by) === false) return false;
        live.current.onNotice(`${live.current.session.nameOf(entry.by)} lined this one up.`);
        return true;
    }, [uid, isPresent]);

    const markAsTrashed = useCallback(async (id: string) => {
        const key = messageKey(id);
        if (offline() || queuedByOther(key)) return;
        if (isOnAir(key) && !await takeOff(key) && isOnAir(key)) return refuse();
        if (live.current.queue.some(q => q.key === key)) sessionStore.dequeue(key);
        sessionStore.mark(key, { isRead: true, isTrashed: true });
    }, [takeOff, offline, refuse, queuedByOther]);

    const toggleInteresting = useCallback((id: string) => {
        const key = messageKey(id);
        const inChat = chatRef.current.get(key);
        if (live.current.starred.has(key)) sessionStore.unstar(key, !inChat);
        else if (inChat) sessionStore.star(key, inChat);
    }, []);

    /** Adds a message to the "Up next" queue, or removes it if already queued. */
    const toggleQueued = useCallback((id: string) => {
        const key = messageKey(id);
        if (offline() || isOnAir(key)) return;
        if (live.current.queue.some(q => q.key === key)) {
            if (!queuedByOther(key)) sessionStore.dequeue(key);
            return;
        }
        const message = findMessage(key);
        if (!message || !uid) return;
        sessionStore.enqueue(message, uid);
        sessionStore.mark(key, { isRead: null, isTrashed: null });
    }, [uid, offline, queuedByOther]);

    // ── From the platform readers ────────────────────────────────────────────
    const addMessage = useCallback((msg: ChatMessage) => {
        const map = chatRef.current;
        if (map.has(messageKey(msg.id))) return;
        if (map.size >= MAX_MESSAGES) {
            // A new reader gets some history again; what was already trimmed mustn't come back as new.
            const oldest = [...map.values()].reduce((a, b) => (b.at < a.at ? b : a));
            if (msg.timestamp.getTime() < oldest.message.timestamp.getTime()) return;
        }
        const finalMsg = { ...msg };
        // Donations stay pinned in the side panel for 60 s unless the source says otherwise.
        if (finalMsg.donationAmount && !finalMsg.pinnedDuration) {
            finalMsg.pinnedDuration = 60;
            finalMsg.pinnedAt = Date.now();
        }
        // Arrival order; the +1 keeps messages of one batch in sequence.
        lastAt.current = Math.max(serverNow(), lastAt.current + 1);
        sessionStore.addMessage(finalMsg, lastAt.current);
    }, []);

    /** A Twitch mod deleted a message or banned/timed out a user: trash it, and take it off air whoever put it there. */
    const applyModeration = useCallback((event: ModerationEvent) => {
        const hit = (m: ChatMessage) => event.type === 'delete' ? m.id === event.messageId : (!!m.authorId && m.authorId === event.userId);
        const { current: c, queue: q } = live.current;
        const onAir = c?.type === 'SET_FEATURED' && c.payload && hit(c.payload) ? messageKey(c.payload.id) : null;
        const keys = new Set([...live.current.starred, ...chatRef.current].filter(([, { message }]) => hit(message)).map(([key]) => key));
        const queuedHits = q.filter(entry => hit(entry.message)).map(entry => entry.key);
        queuedHits.forEach(key => keys.add(key));
        if (onAir) keys.add(onAir);
        // The mark goes first: the rules let anyone take off or unqueue a removed message.
        keys.forEach(key => sessionStore.mark(key, { isRead: true, isTrashed: true, removed: true }));
        queuedHits.forEach(key => sessionStore.dequeue(key));
        if (onAir) {
            sessionStore.takeOffAir(onAir, { ...access(), isRemoved: () => true })
                .catch(err => console.warn('[on air] taking off a removed message failed', err));
        }
    }, [access]);

    /** Swap generated identicons for real profile pictures once they've been looked up. */
    const updateAvatars = useCallback((avatars: Record<string, string>) => {
        const changes: Record<string, string> = {};
        for (const [key, { message }] of chatRef.current) {
            const url = message.authorId && avatars[message.authorId];
            if (url && url !== message.avatarUrl) changes[key] = url;
        }
        sessionStore.setAvatars(changes);
    }, []);

    // ── Timers ───────────────────────────────────────────────────────────────

    // Auto-dismiss, with the timing the message went on air with (the overlay counts the same).
    useEffect(() => {
        if (!uid || !connected || !onAirKey || !current?.autoDismissEnabled || !current.featuredAt) return;
        const end = current.featuredAt + current.autoDismissSeconds * 1000 + (mine ? 0 : OTHERS_GRACE_MS);
        const timer = setTimeout(() => { void takeOff(onAirKey); }, Math.max(0, end - Date.now()));
        return () => clearTimeout(timer);
    }, [uid, connected, onAirKey, current, mine, takeOff]);

    // When nothing is on air, the next queued message goes on: by whoever queued it, or by the
    // janitor tab when they've left.
    const next = queue[0];
    const nextIsMine = !!next && (next.by === uid || (isJanitor && !isPresent(next.by)));
    useEffect(() => {
        if (!uid || !connected || !currentLoaded || onAirKey || !next || !nextIsMine) return;
        void putOnAir(next.message, true);
    }, [uid, connected, currentLoaded, onAirKey, next?.key, nextIsMine, putOnAir]); // eslint-disable-line react-hooks/exhaustive-deps

    return {
        state,
        chatReady,
        addMessage,
        markAsRead,
        clearFeatured,
        featureMessage,
        markAsTrashed,
        toggleInteresting,
        toggleQueued,
        applyModeration,
        updateAvatars,
    };
};
