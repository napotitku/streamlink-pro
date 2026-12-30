import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import { AppSettings, Platform, SharedSettings, StreamStats } from '@/types';
import { CLIENT_STALE_MS, Client, SESSION_TTL_MS, SessionSetup, serverNow, sessionStore } from '@/services/syncService';
import { useNow } from '@/src/hooks/useNow';

const PLATFORMS: Platform[] = ['twitch', 'youtube', 'kocouri'];
const HEARTBEAT_MS = 30_000;

const LINKS = ['youtubeVideoId', 'kocouriThreadLink'] as const;
/** Shared settings without an expiry; the first dashboard ever opened fills them in. */
const LASTING = ['twitchChannel', 'autoDismissEnabled', 'autoDismissSeconds', 'showHypeTrain', 'showSubscriptions'] as const;
const SHARED: (keyof SharedSettings)[] = [...LINKS, ...LASTING];

/** One per page load: two tabs of the same person are two clients. */
const CLIENT_ID = crypto.randomUUID?.() ?? Math.random().toString(36).slice(2);

/** How well this tab can read each platform (lower is better), or null when it can't. */
export type ReaderRanks = Record<Platform, number | null>;

/** The day YouTube's quota belongs to: it resets at midnight Pacific time. */
const quotaDay = () => new Date().toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles' });

const isExpired = (setup: SessionSetup | null) => !setup?.activeAt || serverNow() - setup.activeAt > SESSION_TTL_MS;

/** Every dashboard computes the same answer: the best rank, then whoever offered first. */
const pickReader = (clients: Client[], platform: Platform): Client | null =>
    clients.filter(c => c.can?.[platform]).sort((a, b) => {
        const x = a.can![platform]!, y = b.can![platform]!;
        return x.rank - y.rank || x.at - y.at || a.clientId.localeCompare(b.clientId);
    })[0] ?? null;

export interface SharedSession {
    /** The shared settings are loaded. */
    ready: boolean;
    connected: boolean;
    error: string | null;
    uid: string | null;
    isPresent: (uid: string) => boolean;
    nameOf: (uid: string) => string;
    /** Other people with the dashboard open. */
    others: string[];
    /** The one tab that does shared cleanup. */
    isJanitor: boolean;
    /** Who reads each platform for everyone, or null. */
    readers: Record<Platform, { name: string; mine: boolean } | null>;
    stats: Partial<Record<Platform, StreamStats>>;
    quotaUsage: number;
    addQuota: (units: number) => void;
    /** Changes settings; the shared ones are saved for everyone. */
    updateSettings: (update: (prev: AppSettings) => AppSettings) => void;
}

/**
 * The session all open dashboards share: who's here, the shared settings and, for each platform,
 * which single tab reads its API. The others get the chat from Firebase (useMessageStore).
 */
export function useSharedSession({ user, enabled, settings, setSettings, ranks }: {
    user: User | null;
    /** On the dashboard, signed in and allowlisted. */
    enabled: boolean;
    settings: AppSettings;
    setSettings: React.Dispatch<React.SetStateAction<AppSettings>>;
    ranks: ReaderRanks;
}): SharedSession {
    const uid = enabled ? user?.uid ?? null : null;
    const name = user?.displayName || user?.email?.split('@')[0] || 'Someone';

    const [ready, setReady] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [connected, setConnected] = useState(false);
    const [setup, setSetup] = useState<SessionSetup | null>(null);
    const [presence, setPresence] = useState<Record<string, Record<string, Omit<Client, 'uid' | 'clientId'>>> | null>(null);
    const [people, setPeople] = useState<Record<string, string>>({});
    const [stats, setStats] = useState<Partial<Record<Platform, StreamStats>>>({});
    const [quota, setQuota] = useState<{ day: string; used: number } | null>(null);
    /** Ranks the server has confirmed. A tab reads only on a confirmed offer, so two never start at once. */
    const [confirmed, setConfirmed] = useState<Partial<ReaderRanks>>({});
    const now = useNow(HEARTBEAT_MS, enabled);

    const settingsRef = useRef(settings);
    settingsRef.current = settings;

    // ── Shared data ──────────────────────────────────────────────────────────
    useEffect(() => {
        if (!uid) return;
        let first = true;
        const stops = [
            sessionStore.listenToConnection(setConnected),
            sessionStore.listen<SessionSetup>('setup', value => {
                const { activeAt, ...shared } = value ?? {};
                const over = isExpired(value);
                const incoming: Partial<SharedSettings> = {
                    ...shared,
                    youtubeVideoId: over ? '' : shared.youtubeVideoId ?? '',
                    kocouriThreadLink: over ? '' : shared.kocouriThreadLink ?? '',
                };
                if (first) {
                    first = false;
                    if (over) sessionStore.expire().catch(err => console.warn('[session] cleanup failed', err));
                    const missing = LASTING.filter(k => shared[k] === undefined);
                    if (missing.length) {
                        sessionStore.saveSetup(Object.fromEntries(missing.map(k => [k, settingsRef.current[k]])))
                            .catch(err => console.warn('[session] saving settings failed', err));
                    }
                }
                setSetup(value);
                setSettings(prev => SHARED.some(k => incoming[k] !== undefined && incoming[k] !== prev[k]) ? { ...prev, ...incoming } : prev);
                setReady(true);
            }, () => setError('The shared session could not be loaded. Reload the page; if it stays, check the database rules.')),
            sessionStore.listen<typeof presence>('presence', setPresence),
            sessionStore.listen<Record<string, string>>('people', value => setPeople(value ?? {})),
            sessionStore.listen<Partial<Record<Platform, StreamStats>>>('stats', value => setStats(value ?? {})),
            sessionStore.listen<{ day: string; used: number }>('quota', setQuota),
        ];
        return () => { stops.forEach(stop => stop()); setReady(false); setConnected(false); };
    }, [uid, setSettings]);

    const updateSettings = useCallback((change: (prev: AppSettings) => AppSettings) => {
        const prev = settingsRef.current;
        const next = change(prev);
        const changed = SHARED.filter(k => next[k] !== prev[k]);
        settingsRef.current = next;
        setSettings(next);
        if (changed.length) {
            sessionStore.saveSetup(Object.fromEntries(changed.map(k => [k, next[k]])))
                .catch(err => { console.warn('[session] saving settings failed', err); setError('Settings could not be saved for the others.'); });
        }
    }, [setSettings]);

    // ── Who's here ───────────────────────────────────────────────────────────
    const ranksRef = useRef(ranks);
    ranksRef.current = ranks;
    /** What this tab last offered; null while it isn't in the presence list. */
    const offered = useRef<ReaderRanks | null>(null);
    const joins = useRef(0);

    const join = useCallback((asUid: string) => {
        const mine = { ...ranksRef.current };
        const attempt = ++joins.current;
        offered.current = mine;
        setConfirmed({});
        sessionStore.join({ uid: asUid, clientId: CLIENT_ID, name }, mine)
            .then(() => {
                const current = offered.current;
                // Skip platforms whose offer changed meanwhile; those are confirmed on their own.
                if (current && joins.current === attempt) setConfirmed(prev => ({ ...prev, ...Object.fromEntries(PLATFORMS.filter(p => current[p] === mine[p]).map(p => [p, mine[p]])) }));
            })
            .catch(err => console.warn('[session] joining failed', err));
    }, [name]);

    // The server drops this tab from the list with the connection, so every reconnect joins again.
    useEffect(() => {
        if (!uid || !connected) return;
        join(uid);
        return () => {
            offered.current = null;
            setConfirmed({});
            sessionStore.leave(uid, CLIENT_ID);
        };
    }, [uid, connected, join]);

    useEffect(() => {
        const last = offered.current;
        if (!uid || !last) return;
        const changed = PLATFORMS.filter(p => last[p] !== ranks[p]);
        if (!changed.length) return;
        const mine = { ...ranks };
        offered.current = mine;
        // Only the changed platforms stop: an unrelated reader must not be interrupted.
        setConfirmed(prev => ({ ...prev, ...Object.fromEntries(changed.map(p => [p, null])) }));
        for (const p of changed) {
            sessionStore.offer(uid, CLIENT_ID, p, mine[p])
                .then(() => { if (offered.current && offered.current[p] === mine[p]) setConfirmed(prev => ({ ...prev, [p]: mine[p] })); })
                .catch(err => console.warn('[session] offer failed', err));
        }
    }, [uid, confirmed, ranks.twitch, ranks.youtube, ranks.kocouri]); // eslint-disable-line react-hooks/exhaustive-deps

    const all = useMemo<Client[]>(() => Object.entries(presence ?? {}).flatMap(([u, tabs]) =>
        Object.entries(tabs).map(([clientId, c]) => ({ ...c, uid: u, clientId }))), [presence]);
    // `now` re-checks heartbeats: a tab the browser froze stops counting.
    const clients = useMemo(() => all.filter(c => c.joinedAt && serverNow() - c.seen < CLIENT_STALE_MS)
        .sort((a, b) => a.joinedAt - b.joinedAt || a.clientId.localeCompare(b.clientId)), [all, now]);
    const isJanitor = connected && clients[0]?.clientId === CLIENT_ID;

    const setupRef = useRef(setup);
    setupRef.current = setup;
    const latest = useRef({ all, clients });
    latest.current = { all, clients };
    useEffect(() => {
        if (!uid || !connected) return;
        if (latest.current.all.some(c => c.clientId === CLIENT_ID && c.joinedAt)) sessionStore.heartbeat(uid, CLIENT_ID);
        else if (offered.current && confirmed.twitch !== undefined) join(uid); // removed while this tab was frozen
        if (latest.current.clients[0]?.clientId !== CLIENT_ID) return;
        latest.current.all.filter(c => !latest.current.clients.includes(c)).forEach(c => sessionStore.leave(c.uid, c.clientId));
        if (setupRef.current && isExpired(setupRef.current)) sessionStore.expire().catch(err => console.warn('[session] cleanup failed', err));
    }, [now]); // eslint-disable-line react-hooks/exhaustive-deps

    // ── Readers ──────────────────────────────────────────────────────────────
    const readers = useMemo(() => Object.fromEntries(PLATFORMS.map(p => {
        const reader = pickReader(clients, p);
        if (!reader) return [p, null];
        const mine = reader.clientId === CLIENT_ID;
        if (mine && (!connected || !ready || confirmed[p] === null || confirmed[p] === undefined)) return [p, null];
        return [p, { name: reader.name, mine }];
    })) as SharedSession['readers'], [clients, connected, ready, confirmed]);

    // While the stream is on, the 6 hours keep starting over.
    const live = (!!readers.youtube?.mine && (stats.youtube?.status === 'online' || stats.youtube?.status === 'connecting'))
        || (!!readers.twitch?.mine && !!stats.twitch?.isLive);
    useEffect(() => {
        const activeAt = setupRef.current?.activeAt;
        if (live && activeAt && !isExpired(setupRef.current) && serverNow() - activeAt > 5 * 60_000) sessionStore.touch();
    }, [live, now]);

    const isPresent = useCallback((who: string) => latest.current.all.some(c => c.uid === who), []);
    const nameOf = useCallback((who: string) => people[who] ?? 'Someone else', [people]);
    const others = useMemo(() => [...new Map(clients.filter(c => c.uid !== uid).map(c => [c.uid, c.name])).values()], [clients, uid]);
    const addQuota = useCallback((units: number) => sessionStore.addQuota(quotaDay(), units), []);

    return {
        ready, connected, error, uid, isPresent, nameOf, others, isJanitor, readers, stats,
        quotaUsage: quota?.day === quotaDay() ? quota.used : 0,
        addQuota, updateSettings,
    };
}
