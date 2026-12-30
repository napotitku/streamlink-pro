import React, { useState, useEffect, useCallback } from 'react';
import { Routes, Route, useLocation } from 'react-router-dom';
import { ChatMessage, Platform, StreamStats } from './types';
import Dashboard from './components/Dashboard';
import Overlay from './components/Overlay';
import SettingsModal from './components/SettingsModal';
import LoginPage from './components/LoginPage';
import { Play } from 'lucide-react';
import { useAppSettings } from '@/src/hooks/useAppSettings';
import { useMessageStore } from '@/src/hooks/useMessageStore';
import { useChatConnection } from '@/src/hooks/useChatConnection';
import { useFirebaseAuth } from '@/src/hooks/useFirebaseAuth';
import AuthHandler from './components/AuthHandler';
import { useTwitchAuth } from '@/src/hooks/useTwitchAuth';
import { useKocouriAuth } from '@/src/hooks/useKocouriAuth';
import { useSharedSession } from '@/src/hooks/useSharedSession';
import { useTwitchIdentity } from '@/src/hooks/useTwitchIdentity';
import { usePageVisible } from '@/src/hooks/usePageVisible';

const NOT_CONNECTED: StreamStats = { viewers: 0, status: 'offline', title: 'Not connected' };

const App: React.FC = () => {
  const location = useLocation();
  const { settings, setSettings } = useAppSettings();
  const { user, authReady, isAuthorized, isSigningIn, signIn, signOut } = useFirebaseAuth();

  const isOverlay = location.pathname.includes('/overlay');

  const isDashboard = !isOverlay && authReady && isAuthorized;

  // All hooks must be called unconditionally — auth gating happens in the return below.

  // Kocouří díra's own sign-in; the overlay never uses it.
  const kocouri = useKocouriAuth(isDashboard);
  const { identity: twitchLogin, report: reportTwitchLogin } = useTwitchIdentity(settings.twitchAccessToken, isDashboard);
  const pageVisible = usePageVisible();

  // An account Kocouří díra refused doesn't offer to read it again until the account or thread changes.
  const kocouriTarget = `${kocouri.user?.uid} ${settings.kocouriThreadLink}`;
  const [kocouriDenied, setKocouriDenied] = useState<string | null>(null);

  const session = useSharedSession({
    user,
    enabled: isDashboard,
    settings,
    setSettings,
    // What this tab could read for everyone. Only one tab is picked per platform.
    ranks: {
      // The broadcaster's own login comes first: only it gets the Hype Train.
      twitch: settings.twitchChannel && twitchLogin.login && !twitchLogin.authIssue
        ? (twitchLogin.login === settings.twitchChannel.trim().toLowerCase() ? 0 : 1) : null,
      // A hidden tab hands YouTube over, or pauses it when nobody else has the dashboard open.
      youtube: settings.youtubeApiKey && settings.youtubeVideoId && pageVisible ? 0 : null,
      kocouri: kocouri.user && kocouriDenied !== kocouriTarget ? 0 : null,
    },
  });
  const { updateSettings, readers, quotaUsage } = session;

  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  const {
    state: messageState,
    chatReady,
    addMessage,
    markAsRead,
    clearFeatured,
    featureMessage,
    markAsTrashed,
    toggleInteresting,
    toggleQueued,
    applyModeration,
    updateAvatars
  } = useMessageStore(session, settings, setNotice);

  const { hypeTrain, simulateHypeTrain } = useChatConnection({
    settings,
    addMessage,
    incrementQuota: session.addQuota,
    reads: {
      twitch: chatReady && !!readers.twitch?.mine,
      youtube: chatReady && !!readers.youtube?.mine,
      kocouri: chatReady && !!readers.kocouri?.mine,
    },
    // Only mark auth ready for writes when the user is actually authorized (or it's the overlay)
    authReady: authReady && (isOverlay || isAuthorized),
    readOnly: isOverlay,
    onModeration: applyModeration,
    onAvatars: updateAvatars,
    onTwitchLogin: reportTwitchLogin,
    onKocouriDenied: () => setKocouriDenied(kocouriTarget)
  });

  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [showLaunchPrompt, setShowLaunchPrompt] = useState(false);

  // Launch prompt logic
  const needsLink = session.ready && !!settings.youtubeApiKey && !settings.youtubeVideoId && location.pathname === '/';
  // Closes by itself when someone else on the dashboard fills the link in.
  useEffect(() => setShowLaunchPrompt(needsLink), [needsLink]);

  // Logged in but no channel set: use the login's own channel.
  useEffect(() => {
    const login = twitchLogin.login;
    if (!session.ready || !login || settings.twitchChannel) return;
    updateSettings(prev => ({ ...prev, twitchChannel: login }));
  }, [session.ready, twitchLogin.login, settings.twitchChannel, updateSettings]);

  const triggerTestMessages = useCallback(() => {
    const dummyNames = ["CyberPunk_2077", "StreamGod", "PixelViper", "GlitchMaster", "NebulaKnight", "EchoAlpha"];
    const dummyTexts = [
      "Can you show that camera setting again? Looks sick!",
      "Hype in the chat! Let's goooo 🚀🚀🚀",
      "Which GPU are you using for this stream?",
      "Just joined, what did I miss?",
      "Is that a custom keyboard? Sounds really thocky.",
      "LUL that was a close one, almost died there!"
    ];

    for (let i = 0; i < 5; i++) {
      setTimeout(() => {
        const platforms: Platform[] = ['twitch', 'youtube', 'kocouri'];
        const platform = platforms[Math.floor(Math.random() * platforms.length)];
        const author = dummyNames[Math.floor(Math.random() * dummyNames.length)];
        const text = dummyTexts[Math.floor(Math.random() * dummyTexts.length)];

        const msg: ChatMessage = {
          id: Math.random().toString(36).substring(7),
          author,
          text,
          platform,
          timestamp: new Date(),
          isRead: false,
          isFeatured: false,
          avatarUrl: `https://api.dicebear.com/7.x/identicon/svg?seed=${author}`,
          authorColor: platform === 'twitch' ? '#bf94ff' : platform === 'kocouri' ? '#f3ae38' : '#ff4d4d',
          isFirstMessage: Math.random() > 0.8
        };
        addMessage(msg);
      }, i * 400);
    }
  }, [addMessage]);

  const simulateDonation = useCallback((amount: string, color: string, duration: number) => {
    const msg: ChatMessage = {
      id: Math.random().toString(36).substring(7),
      author: "SuperFan_99",
      text: "Keep up the great work! Here is some support for the stream! 💖",
      platform: 'youtube',
      timestamp: new Date(),
      isRead: false,
      isFeatured: false,
      avatarUrl: `https://api.dicebear.com/7.x/identicon/svg?seed=SuperFan_99`,
      authorColor: color,
      donationAmount: amount, // e.g. "500 CZK"
      pinnedDuration: duration,
      pinnedAt: Date.now()
    };
    addMessage(msg);
  }, [addMessage]);

  const simulateSubscription = useCallback((plan: string, months: number, isGift: boolean) => {
    // Check if subscriptions are enabled in settings
    if (!settings.showSubscriptions) return;

    const msg: ChatMessage = {
      id: Math.random().toString(36).substring(7),
      author: isGift ? "KindGiffter_88" : "NewSubscriber_01",
      text: isGift ? "KindGiffter_88 gifted 5 Tier 1 subs to the community!" : "Just subscribed! Love the content!",
      platform: 'twitch',
      timestamp: new Date(),
      isRead: false,
      isFeatured: false,
      avatarUrl: `https://api.dicebear.com/7.x/identicon/svg?seed=${isGift ? "KindGiffter_88" : "NewSubscriber_01"}`,
      authorColor: '#9146FF',
      eventType: 'subscription',
      subscription: {
        plan,
        months,
        isGift,
        gifter: isGift ? "KindGiffter_88" : null,
        giftCount: isGift ? 5 : undefined
      }
    };
    addMessage(msg);
    setIsSettingsOpen(false); // Close settings to show the alert
  }, [addMessage, settings.showSubscriptions]);

  const handleSimulateHypeTrain = useCallback(() => {
    // Check if Hype Train is enabled in settings
    if (!settings.showHypeTrain) return;

    simulateHypeTrain({
      id: "simulated-hype-train",
      level: Math.floor(Math.random() * 5) + 1,
      progress: 750,
      goal: 1000,
      total: 1750,
      isActive: true,
      expiryDate: new Date(Date.now() + 60000)
    });
    // Removed auto-end timeout to keep the train visible indefinitely for testing
    setIsSettingsOpen(false); // Close settings to show the widget
  }, [simulateHypeTrain, settings.showHypeTrain]);

  // Without a reader the last shared status is out of date, except for an error, which says why.
  const statsOf = (platform: Platform): StreamStats => {
    const shared = session.stats[platform];
    if (shared && (readers[platform] || shared.status === 'error')) return { ...NOT_CONNECTED, ...shared };
    return NOT_CONNECTED;
  };

  // Merge state for Dashboard
  const dashboardState = {
    ...messageState,
    stats: {
      twitch: { ...statsOf('twitch'), authIssue: twitchLogin.authIssue, tokenExpiresAt: twitchLogin.tokenExpiresAt },
      youtube: statsOf('youtube'),
      kocouri: statsOf('kocouri'),
    },
    settings,
    quotaUsage
  };

  const twitchAuth = useTwitchAuth({
    enabled: session.ready,
    settings,
    setSettings: updateSettings,
    authIssue: twitchLogin.authIssue,
    tokenExpiresAt: twitchLogin.tokenExpiresAt,
  });
  const handleTwitchLogin = twitchAuth.login;

  return (
    <>
      {/* Auth gate: loading splash or login page for non-overlay routes */}
      {!isOverlay && (!authReady || (isAuthorized && !session.ready && !session.error)) && (
        <div className="h-screen w-full bg-slate-950" />
      )}
      {!isOverlay && authReady && (!user || !isAuthorized) && (
        <LoginPage onSignIn={signIn} user={user} isLoading={isSigningIn} />
      )}
      {/* Main app — rendered when authorized or on the overlay route */}
      {(isOverlay || (isDashboard && (session.ready || session.error))) && (
    <div className={`h-screen w-full flex flex-col overflow-hidden ${location.pathname.includes('overlay') ? 'bg-transparent' : 'bg-slate-950'}`}>
      <Routes>
        <Route
          path="/"
          element={
            <Dashboard
              state={dashboardState}
              hypeTrain={settings.showHypeTrain ? hypeTrain : null}
              onFeature={featureMessage}
              onMarkRead={markAsRead}
              onMarkTrash={markAsTrashed}
              onToggleInteresting={toggleInteresting}
              onToggleQueue={toggleQueued}
              onClearFeatured={clearFeatured}
              shortcutsEnabled={!isSettingsOpen && !showLaunchPrompt}
              onOpenSettings={() => setIsSettingsOpen(true)}
              onTwitchLogin={handleTwitchLogin}
              kocouri={kocouri}
              readers={readers}
              others={session.others}
            />
          }
        />
        <Route
          path="/overlay"
          element={
            <Overlay hypeTrain={settings.showHypeTrain ? hypeTrain : null} />
          }
        />
        {/* Catch-all for Twitch OAuth redirect which HashRouter sees as a path starting with access_token */}
        <Route path="*" element={<AuthHandler />} />
      </Routes>

      {!isOverlay && (twitchAuth.busy || twitchAuth.error) && (
        <div role="status" className="fixed top-3 left-1/2 -translate-x-1/2 z-[70] max-w-[min(90vw,560px)] flex items-start gap-3 px-4 py-3 rounded-xl border shadow-2xl text-sm bg-slate-900 border-slate-700 text-slate-100">
          {twitchAuth.busy ? (
            <span>Connecting to Twitch…</span>
          ) : (
            <>
              <span className="text-red-300 font-semibold shrink-0">Twitch login failed.</span>
              <span className="text-slate-300">{twitchAuth.error}</span>
              <button type="button" onClick={twitchAuth.dismissError} className="ml-auto shrink-0 text-slate-400 hover:text-white font-bold" aria-label="Dismiss">✕</button>
            </>
          )}
        </div>
      )}

      {!isOverlay && (session.error || !session.connected || notice) && (
        <div role="status" className="fixed bottom-12 left-1/2 -translate-x-1/2 z-[70] max-w-[min(90vw,560px)] px-4 py-3 rounded-xl border shadow-2xl text-sm bg-slate-900 border-amber-500/50 text-amber-100">
          {session.error ?? (session.connected ? notice : 'Reconnecting to the server…')}
        </div>
      )}

      {showLaunchPrompt && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-in fade-in duration-300">
          <div className="bg-slate-900 border border-slate-800 w-full max-w-md rounded-3xl shadow-2xl p-8 space-y-6 animate-in zoom-in-95 duration-300">
            <div className="flex flex-col items-center text-center space-y-3">
              <div className="w-16 h-16 bg-red-500/10 rounded-2xl flex items-center justify-center">
                {/* Official YouTube icon — must not be modified per YouTube Branding Guidelines */}
                <svg viewBox="0 0 24 24" width="32" height="32" xmlns="http://www.w3.org/2000/svg">
                  <path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814z" fill="#FF0000"/>
                  <path d="M9.545 15.568V8.432L15.818 12l-6.273 3.568z" fill="#FFFFFF"/>
                </svg>
              </div>
              <h2 className="text-2xl font-black text-white tracking-tight">Launch Stream</h2>
              <p className="text-slate-400 text-sm leading-relaxed">
                Enter your YouTube stream link or ID to connect. Everyone on the dashboard gets it, and it stays for 6 hours after the stream.
              </p>
            </div>

            <div className="space-y-4">
              <div className="relative">
                <input
                  autoFocus
                  type="text"
                  placeholder="YouTube Studio URL or ID..."
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl p-4 text-white placeholder:text-slate-600 focus:outline-none focus:border-indigo-500 transition-all font-medium pr-12"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      const link = (e.target as HTMLInputElement).value;
                      updateSettings(prev => ({ ...prev, youtubeVideoId: link }));
                      setShowLaunchPrompt(false);
                    }
                  }}
                />
                <button
                  onClick={(e) => {
                    const input = (e.currentTarget.previousSibling as HTMLInputElement);
                    const link = input.value;
                    updateSettings(prev => ({ ...prev, youtubeVideoId: link }));
                    setShowLaunchPrompt(false);
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg transition-all"
                >
                  <Play size={20} fill="currentColor" />
                </button>
              </div>
            </div>

            <div className="flex justify-between items-center pt-2">
              <button
                onClick={() => setShowLaunchPrompt(false)}
                className="text-slate-500 hover:text-white text-xs font-bold uppercase tracking-widest transition-colors"
              >
                Skip YouTube
              </button>
              <button
                onClick={() => { setShowLaunchPrompt(false); setIsSettingsOpen(true); }}
                className="text-indigo-400 hover:text-indigo-300 text-xs font-bold uppercase tracking-widest transition-colors"
              >
                Edit Config
              </button>
            </div>
          </div>
        </div>
      )}

      {isSettingsOpen && (
        <SettingsModal
          settings={settings}
          onTriggerTest={triggerTestMessages}
          onSave={(changes) => {
            updateSettings(prev => ({ ...prev, ...changes }));
            setIsSettingsOpen(false);
          }}
          onClose={() => setIsSettingsOpen(false)}
          onTwitchLogout={twitchAuth.logout}
          kocouri={kocouri}
          onSimulateDonation={simulateDonation}
          onSimulateHypeTrain={handleSimulateHypeTrain}
          onSimulateSubscription={simulateSubscription}
        />
      )}
    </div>
      )}
    </>
  );
};

export default App;
