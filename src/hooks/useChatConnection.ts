import { useCallback, useRef, useEffect, useState } from 'react';
import { AppSettings, ChatMessage, StreamStats, HypeTrainData, Platform } from '@/types';
import { TwitchChatClient, ModerationEvent } from '@/services/twitchService';
import { YouTubeChatClient } from '@/services/youtubeService';
import { KocouriChatClient } from '@/services/kocouriService';
import { serverNow, sessionStore, syncService } from '@/services/syncService';

interface UseChatConnectionProps {
    settings: AppSettings;
    addMessage: (msg: ChatMessage) => void;
    incrementQuota: (units: number) => void;
    /**
     * Platforms this tab reads for everyone (useSharedSession picks one tab for each). The chat and
     * the stats go to Firebase; all other dashboards take them from there.
     */
    reads: Record<Platform, boolean>;
    readOnly?: boolean;
    authReady?: boolean;
    /** A Twitch moderator deleted a message or cleared a user's messages. */
    onModeration?: (event: ModerationEvent) => void;
    /** Real Twitch profile pictures, keyed by user ID. */
    onAvatars?: (avatars: Record<string, string>) => void;
    /** News about this computer's own Twitch token. */
    onTwitchLogin: (news: Pick<StreamStats, 'authIssue' | 'tokenExpiresAt'>) => void;
    /** This Kocouří díra account may not read the thread. */
    onKocouriDenied: () => void;
}

const IDLE: StreamStats = { viewers: 0, status: 'offline', title: 'Not connected' };

export const useChatConnection = ({ settings, addMessage, incrementQuota, reads, readOnly = false, authReady = false, onModeration, onAvatars, onTwitchLogin, onKocouriDenied }: UseChatConnectionProps) => {
    const twitchClient = useRef<TwitchChatClient | null>(null);
    const [hypeTrain, setHypeTrain] = useState<HypeTrainData | null>(null);
    const hypeTrainRef = useRef<HypeTrainData | null>(null);

    // Keep ref in sync for callbacks
    useEffect(() => {
        hypeTrainRef.current = hypeTrain;
    }, [hypeTrain]);

    // The callbacks below live as long as the connection, so they must read these
    // flags through a ref. Capturing them directly froze `authReady` at its first
    // value (false), which meant the dashboard never wrote the Hype Train to Firebase.
    const live = useRef({ authReady, readOnly, showHypeTrain: settings.showHypeTrain });
    live.current = { authReady, readOnly, showHypeTrain: settings.showHypeTrain };
    const onModerationRef = useRef(onModeration);
    onModerationRef.current = onModeration;
    const onAvatarsRef = useRef(onAvatars);
    onAvatarsRef.current = onAvatars;
    const onTwitchLoginRef = useRef(onTwitchLogin);
    onTwitchLoginRef.current = onTwitchLogin;
    const onKocouriDeniedRef = useRef(onKocouriDenied);
    onKocouriDeniedRef.current = onKocouriDenied;

    /** Last stats sent per platform; unchanged ones aren't sent again. */
    const sentStats = useRef<Partial<Record<Platform, StreamStats>>>({});
    const updateStats = useCallback((platform: Platform, news: Partial<StreamStats>) => {
        const prev = sentStats.current[platform] ?? IDLE;
        const next = { ...prev, ...news };
        if (JSON.stringify(next) === JSON.stringify(sentStats.current[platform])) return;
        sentStats.current[platform] = next;
        sessionStore.setStats(platform, next);
    }, []);
    /** This tab starts reading a platform: begin from a clean status. */
    const startStats = useCallback((platform: Platform) => {
        delete sentStats.current[platform];
        updateStats(platform, { status: 'connecting', title: '' });
    }, [updateStats]);

    // Bumped to force a fresh Twitch client (new login, logout, or a token the
    // running client can't take over in place).
    const [twitchGeneration, setTwitchGeneration] = useState(0);
    /** The token the current Twitch client is using. */
    const activeTwitchToken = useRef<string>('');
    const tokenRef = useRef(settings.twitchAccessToken);
    tokenRef.current = settings.twitchAccessToken;

    // ── Twitch (EventSub — needs the user's own Twitch login) ────────────────
    useEffect(() => {
        // One dashboard reads for all. The overlay (OBS) never does: it has no login and only
        // reads `currentComment` and `hypeTrain` from Firebase.
        if (!reads.twitch || !settings.twitchChannel) return;
        startStats('twitch');

        const token = tokenRef.current || '';
        activeTwitchToken.current = token;
        const client = new TwitchChatClient({
            channel: settings.twitchChannel,
            accessToken: token,
            clientId: settings.twitchClientId,
            onMessage: addMessage,
            onStatsUpdate: ({ authIssue, tokenExpiresAt, ...stats }) => {
                // The login is this computer's own business; only the stream's stats are shared.
                if (authIssue || tokenExpiresAt) onTwitchLoginRef.current({ authIssue, tokenExpiresAt });
                if (Object.keys(stats).length) updateStats('twitch', stats);
            },
            onHypeTrainUpdate: (hypeTrainData) => {
                if (!live.current.showHypeTrain) return;
                // While a simulation runs, only a real active train may replace it.
                if (hypeTrainRef.current?.isTest && hypeTrainRef.current?.isActive && !hypeTrainData) return;
                if (live.current.authReady) syncService.setHypeTrain(hypeTrainData);
            },
            onStatusChange: (status, error) => updateStats('twitch', { status, errorMessage: error }),
            onModeration: (event) => onModerationRef.current?.(event),
            onAvatars: (avatars) => onAvatarsRef.current?.(avatars),
            logDebug: (category, message) => {
                if (!live.current.authReady) return;
                syncService.logHypeTrainEvent(category, message, false);
            },
        });
        twitchClient.current = client;
        client.connect();

        return () => {
            client.disconnect();
            if (twitchClient.current === client) twitchClient.current = null;
        };
    }, [settings.twitchChannel, settings.twitchClientId, twitchGeneration, reads.twitch, addMessage, updateStats, startStats]);

    // A new token: hand it to the running client if it's the same Twitch account
    // (a routine refresh — no reconnect, no missed events); otherwise start over.
    useEffect(() => {
        if (!reads.twitch) return; // a client starting later takes the token from the ref
        const token = settings.twitchAccessToken || '';
        if (token === activeTwitchToken.current) return;
        const client = twitchClient.current;
        if (!client || !token) {
            setTwitchGeneration(g => g + 1);
            return;
        }
        let cancelled = false;
        client.updateToken(token).then(swapped => {
            if (cancelled) return;
            if (swapped) activeTwitchToken.current = token;
            else setTwitchGeneration(g => g + 1);
        });
        return () => { cancelled = true; };
    }, [settings.twitchAccessToken, reads.twitch]);

    // ── YouTube ──────────────────────────────────────────────────────────────
    useEffect(() => {
        if (!reads.youtube || !settings.youtubeApiKey || !settings.youtubeVideoId) return;
        startStats('youtube');

        const client = new YouTubeChatClient(
            settings.youtubeApiKey,
            settings.youtubeVideoId,
            (msg) => addMessage(msg),
            (status, error) => updateStats('youtube', { status, errorMessage: error }),
            incrementQuota,
            (stats) => updateStats('youtube', stats),
            { load: sessionStore.getYouTubeCursor, save: sessionStore.setYouTubeCursor, now: serverNow }
        );
        client.connect();
        return () => client.disconnect();
    }, [settings.youtubeApiKey, settings.youtubeVideoId, reads.youtube, addMessage, updateStats, startStats, incrementQuota]);

    // ── Kocouří díra (the live stream's thread, read-only) ───────────────────
    useEffect(() => {
        if (!reads.kocouri) return;
        startStats('kocouri');

        const client = new KocouriChatClient({
            threadLink: settings.kocouriThreadLink,
            onMessage: addMessage,
            onModeration: (event) => onModerationRef.current?.(event),
            onStatsUpdate: (stats) => updateStats('kocouri', stats),
            onStatusChange: (status, error) => updateStats('kocouri', { status, errorMessage: error }),
            onDenied: () => onKocouriDeniedRef.current(),
        });
        client.connect();
        return () => client.disconnect();
    }, [reads.kocouri, settings.kocouriThreadLink, addMessage, updateStats, startStats]);

    const simulateHypeTrain = (data: HypeTrainData | null) => {
        if (!authReady) return;
        syncService.setHypeTrain(data ? { ...data, isTest: true } : null);
    };

    useEffect(() => {
        const unsubscribe = syncService.listenToHypeTrain(setHypeTrain);

        if (!readOnly && authReady) {
            syncService.clearSimulatedHypeTrain();
        }

        return unsubscribe;
    }, [readOnly, authReady]);

    return {
        hypeTrain,
        simulateHypeTrain
    };
};
