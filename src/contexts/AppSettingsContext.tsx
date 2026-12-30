import React, { createContext, useState, useEffect, ReactNode } from 'react';
import { AppSettings } from '@/types';
import { loadTwitchToken, saveTwitchToken } from '@/src/twitchAuth';

interface AppSettingsContextType {
    settings: AppSettings;
    setSettings: React.Dispatch<React.SetStateAction<AppSettings>>;
}

const DEFAULT_SETTINGS: AppSettings = {
    twitchChannel: '',
    twitchClientId: import.meta.env.VITE_TWITCH_CLIENT_ID || '',
    twitchAccessToken: '',
    youtubeVideoId: '',
    youtubeApiKey: import.meta.env.VITE_YOUTUBE_API_KEY || '',
    kocouriThreadLink: '',
    showAvatars: true,
    fontSize: 14,
    autoDismissEnabled: true,
    autoDismissSeconds: 15,
    showHypeTrain: true,
    showSubscriptions: true,
};

export const AppSettingsContext = createContext<AppSettingsContextType | undefined>(undefined);

export const AppSettingsProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const [settings, setSettings] = useState<AppSettings>(() => {
        try {
            const saved = localStorage.getItem('streamlink_settings');
            const parsed = saved ? JSON.parse(saved) : DEFAULT_SETTINGS;

            const envClientId = import.meta.env.VITE_TWITCH_CLIENT_ID;
            const envChannel = import.meta.env.VITE_TWITCH_CHANNEL;

            return {
                ...DEFAULT_SETTINGS,
                ...parsed,
                twitchClientId: envClientId || parsed.twitchClientId || '',
                // The token only ever comes from the user's own Twitch login (see src/twitchAuth.ts).
                twitchAccessToken: loadTwitchToken(),
                twitchChannel: parsed.twitchChannel || envChannel || '',
                youtubeVideoId: '', // The links come from the shared session (useSharedSession)
                kocouriThreadLink: '',
            };
        } catch (e) {
            return DEFAULT_SETTINGS;
        }
    });

    useEffect(() => {
        // Keep credentials out of localStorage. API keys come from import.meta.env on
        // every load; the Twitch login token is stored per-tab in sessionStorage below.
        const {
            youtubeVideoId,       // kept in Firebase, for 6 hours
            kocouriThreadLink,    // kept in Firebase, for 6 hours
            twitchAccessToken,    // OAuth token — never in localStorage
            twitchClientId,       // API credential
            youtubeApiKey,        // API credential
            ...persistentSettings
        } = settings;
        localStorage.setItem('streamlink_settings', JSON.stringify(persistentSettings));
        // The Twitch token goes to sessionStorage instead: it survives a reload, not closing the browser.
        saveTwitchToken(twitchAccessToken);
    }, [settings]);

    return (
        <AppSettingsContext.Provider value={{
            settings,
            setSettings
        }}>
            {children}
        </AppSettingsContext.Provider>
    );
};
