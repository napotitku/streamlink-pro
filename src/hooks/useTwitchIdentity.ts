import { useCallback, useEffect, useState } from 'react';
import type { StreamStats } from '@/types';
import { validateTwitchToken } from '@/services/twitchService';

export interface TwitchIdentity {
    /** The account this computer is logged in with, once Twitch confirmed the token. */
    login: string | null;
    authIssue?: 'expired' | 'scopes';
    tokenExpiresAt?: number;
}

const NOBODY: TwitchIdentity = { login: null };
const RETRY_MS = 15_000;

/**
 * This computer's own Twitch login. Kept apart from the shared Twitch status: a dashboard that
 * isn't reading the chat still renews its token, so it can take over at any time.
 */
export function useTwitchIdentity(token: string | undefined, enabled: boolean) {
    const [identity, setIdentity] = useState<TwitchIdentity>(NOBODY);

    useEffect(() => {
        if (!enabled || !token) {
            setIdentity(NOBODY);
            return;
        }
        // The previous result stays until this one is in, so a routine renewal doesn't stop the reader.
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const check = async () => {
            try {
                const info = await validateTwitchToken(token);
                if (cancelled) return;
                if (!info) setIdentity({ login: null, authIssue: 'expired' });
                else if (!info.scopes.includes('user:read:chat')) setIdentity({ login: info.login.toLowerCase(), authIssue: 'scopes' });
                else setIdentity({ login: info.login.toLowerCase(), tokenExpiresAt: info.expires_in > 0 ? Date.now() + info.expires_in * 1000 : undefined });
            } catch {
                if (!cancelled) timer = setTimeout(check, RETRY_MS);
            }
        };
        void check();
        return () => { cancelled = true; clearTimeout(timer); };
    }, [token, enabled]);

    /** The running chat client learned something newer about the token. */
    const report = useCallback((news: Pick<StreamStats, 'authIssue' | 'tokenExpiresAt'>) => {
        setIdentity(prev => ({ ...prev, ...news }));
    }, []);

    return { identity, report };
}
