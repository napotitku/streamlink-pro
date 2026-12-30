# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

StreamLink Pro is a client-only React 19 + React Router 7 + Vite + TypeScript SPA for streamers. It merges Twitch and YouTube live chat, and the thread of a Kocouří díra live stream, into one moderation dashboard, and the streamer can "feature" a message to show it on stream through an OBS browser-source overlay. Firebase provides Google auth, Realtime Database sync between dashboard and overlay, and Hosting. The project started as a Google AI Studio template, which explains the stale README.

## Domains

Production runs at **https://stream.napotitku.cz** (custom domain on Firebase Hosting) and https://streamlink-pro.web.app. Anything tied to the page origin must list all of them plus `http://localhost:3000`: the Twitch app's OAuth Redirect URLs (the redirect URI is `window.location.origin`), Firebase Auth authorized domains (in both `streamlink-pro` and `kocouri-web`, for the Kocouří díra sign-in), and the YouTube API key's website restriction.

## Commands

```bash
npm install
npm run dev          # Vite dev server on http://0.0.0.0:3000
npm run build        # production build to dist/
npm run preview      # serve the built dist/
npx tsc --noEmit     # typecheck (tsconfig has noEmit; there is no separate lint script)

cd functions && npm install && npm test        # Cloud Functions: unit tests for the Twitch token logic
firebase deploy --only functions               # deploy functions (not done by CI)
```

To try the dashboard as several people without touching production, run the emulators and point the dev server at them (sign in with any made-up Google account, then add `allowedUsers/<uid> = true` in the emulator's database):

```bash
firebase emulators:start --only auth,database --project demo-streamlink
VITE_FIREBASE_EMULATOR=1 npm run dev
```

The web app has no test suite (only `functions/` has tests). To verify web changes, typecheck, then run the app and use the simulators in the Settings modal: test messages, donation, subscription and Hype Train.

Deploys run from `.github/workflows/deploy.yml` on push to `main`: `npm ci`, typecheck, `npm run build` with `VITE_*` secrets, then `w9jds/firebase-action` (pinned to a commit SHA) deploys hosting and, as a separate step, `database.rules.json`.

## Environment

All config comes from `VITE_*` variables in `.env` (gitignored): `VITE_FIREBASE_*`, `VITE_TWITCH_CLIENT_ID`, `VITE_YOUTUBE_API_KEY`, and optionally `VITE_TWITCH_CHANNEL`. Every value is bundled into the public client, so never add a user token as a `VITE_` variable. There is no backend.

**Twitch login** uses the OAuth Authorization Code flow with a Cloud Function holding the secret:
- `src/twitchAuth.ts` redirects to Twitch (`response_type=code`, random `state`, redirect URI = `window.location.origin`, which must be registered in the Twitch app). Twitch returns to `/?code=…&state=…`; HashRouter sees `/`.
- `src/hooks/useTwitchAuth.ts` (called in `App`) reads that redirect once per page load, waits for the Google user to be allowlisted, and calls the `twitchExchangeCode` function. It also restores a token after a browser restart (`twitchRefreshToken`), renews 10 min before expiry, and retries once on a 401.
- `functions/index.js` (region `europe-west1`, same as the RTDB) stores each user's refresh token at `twitchAuth/{uid}` (rules deny all client access). The client secret is in Secret Manager (`firebase functions:secrets:set TWITCH_CLIENT_SECRET`); the public client ID is in `functions/.env.streamlink-pro`.
- The access token (~4 h) lives in sessionStorage. A refreshed token for the same account is swapped into the running `TwitchChatClient` with `updateToken()` (no reconnect); a different account recreates the client.
- Scopes: `user:read:chat`, `channel:read:hype_train`. Tokens without `user:read:chat` get `authIssue: 'scopes'` and the UI asks for a new login.

## Architecture

**Two modes in one bundle.** `index.tsx` mounts `HashRouter` → `AppSettingsProvider` → `App`. `App.tsx` routes:
- `/`: the `Dashboard`. It is gated by Firebase Google sign-in plus an allowlist check (`allowedUsers/{uid} === true` in RTDB, see `src/hooks/useFirebaseAuth.ts`).
- `/overlay`: the OBS overlay. It needs **no auth**, runs in `readOnly` mode, and only reads Firebase (`currentComment`, `hypeTrain`). It opens no chat connections. It must keep a transparent background (`index.html` forces `background: transparent`).
- `*`: `AuthHandler` catches the Twitch implicit-grant OAuth redirect. HashRouter reads `#access_token=...` as a route path, so this wildcard route extracts the token.

`App` calls every hook unconditionally. Auth gating happens only in the JSX return, so don't add early returns before the hooks.

**State layers:**
- `src/contexts/AppSettingsContext.tsx` holds user settings. They persist to `localStorage` (`streamlink_settings`), except credentials (`twitchAccessToken`, `twitchClientId`, `youtubeApiKey`), which env vars or the Twitch login fill in on every load, and the two stream links, which live in the shared session.
- `src/hooks/useSharedSession.ts` is the session all open dashboards share (RTDB `session/`): who's here (`presence`, with a 30 s heartbeat and `onDisconnect`), the shared settings (`setup`, typed `SharedSettings`), stats and the YouTube quota count (per Pacific day). Change settings through its `updateSettings`, never the raw `setSettings`, or the others won't get them. The links and the chat are dropped 6 h after the stream was last live (`SESSION_TTL_MS`, `activeAt`).
- **One reader per platform.** Each tab offers the platforms it can read (`ranks` in `App.tsx`), and every tab computes the same pick from `presence`: lowest rank, then the earliest offer. A tab reads only once the server confirmed its offer, so an API is never read twice. The broadcaster's own Twitch login ranks first (only it gets the Hype Train). A hidden tab doesn't offer YouTube. YouTube's page token and next poll time are in `session/youtube`, so a new reader continues where the last one stopped.
- `src/hooks/useMessageStore.ts` shows the shared chat (newest 2,000 by arrival, `MAX_MESSAGES`, plus `starred`, whose entries carry their own copy so trimming can't lose them), the clicks (`marks`), the "Up next" `queue` and what's on air. Nothing is local: actions write through `sessionStore` and the listeners bring the change back. Message IDs become database keys through `messageKey()`, because YouTube's contain dots.
- **On-air ownership.** `currentComment.ownerUid` is who put the message on air. Until it ends, only they can replace it or take it off, unless its timer ran out, they've left, or a moderator deleted the message on the platform (`marks/<key>/removed`). `mayTouch()` in `syncService.ts` and the `currentComment` rule must say the same. Queue entries belong to whoever queued them.
- `src/hooks/useChatConnection.ts` creates and recreates `TwitchChatClient`, `YouTubeChatClient` and `KocouriChatClient` in separate effects, only for the platforms this tab reads (`reads`). The clients' callbacks outlive renders, so they read `authReady`, `readOnly` and the toggles through the `live` ref; don't capture those values directly. It also owns Hype Train state, which it subscribes to from Firebase `hypeTrain`.
- `src/hooks/useTwitchIdentity.ts` checks this computer's own Twitch token, so a dashboard that isn't reading still renews it and can take over.

**Services (`services/`):**
- `syncService.ts` is the **only** module that should touch Firebase Realtime Database for app data (`currentComment`, `hypeTrain`, `session`, `debug_logs/hype_train`). `sessionStore` in it holds the shared session. Shared times are server time (`serverNow()`). Don't import `firebase/database` in components or hooks. The one exception is the allowlist read in `useFirebaseAuth`. `sanitize()` exists because RTDB rejects `undefined`. It also turns `Date` into an ISO string, so readers have to rebuild `Date` objects (the Overlay does this).
- `twitchService.ts` is a Twitch **EventSub WebSocket** client. On connect it validates the token (`/oauth2/validate`, then hourly), resolves the broadcaster ID, opens `wss://eventsub.wss.twitch.tv/ws`, and subscribes within 10 s of `session_welcome` to `channel.chat.message`, `channel.chat.notification`, `channel.chat.message_delete`, `channel.chat.clear_user_messages`, and `channel.hype_train.*` **v2** (only when the token is the broadcaster's own). It handles `session_reconnect` handoff, keepalive timeouts and backoff. Gift bombs arrive as one `community_sub_gift` plus N `sub_gift` notices carrying `community_gift_id`; the individual ones are dropped. Shared-chat notices use `shared_chat_*` objects. The viewer count has no EventSub event, so `/helix/streams` is polled every 15 s. Any 401 sets `authIssue` and stops the client.
- `kocouriService.ts` reads a live stream's thread in **Kocouří díra** (kocouridira.cz, the `kocouri-dira` repo next to this one). The chat is Firestore in the Firebase project `kocouri-web`, so this is a second, named Firebase app (`kocouri`) with its own Google sign-in (`src/hooks/useKocouriAuth.ts`, kept across reloads; the sign-in is the opt-in). Firestore is imported dynamically, so the overlay never loads it. It checks membership (`servers/kocouri/members/{uid}`), listens to the rooms (`limit(100)`) and follows the thread of the room whose `live` field is set (a stream planned in Kocouří díra's admin, Chat › Živé vysílání; the one starting nearest to now), or the thread link pasted in Settings. It listens to the newest 50 replies (the rules' page limit), skips the chat's bots, prefixes IDs with `kd-`, flags `SPOILER` messages, and turns deletions and moderator removals into `ModerationEvent`s; edits are ignored. Read-only: it never writes there. kocouri-web's rules allow only chat members, and staff rooms (where streams go while they're in test there) only the owner and moderators. Paths and shapes follow kocouri-dira's `chat-model.ts` and `live-model.ts`; keep them in step.
- `youtubeService.ts` polls the YouTube Data API v3 `liveChatMessages` endpoint and reports quota cost through `onQuotaUpdate`. It stops once quota runs out. Poll intervals are tuned for quota, so keep them in mind before changing them.

**Dashboard → overlay data flow:** the dashboard writes `currentComment` and `hypeTrain` to RTDB. The overlay subscribes through `syncService.listenToFeaturedMessage` and `listenToHypeTrain`, and never writes.

**On-stream graphics:** `components/OverlayScene.tsx` draws the lower-third and Hype Train chip on a fixed 1920×1080 stage. `ScaledStage` scales it: the overlay fits it to the OBS source, and the dashboard's "On air" panel shows the same scene scaled down, so the preview matches the stream exactly. Change the look there, not in two places.

**Dashboard keyboard shortcuts** (in `Dashboard.tsx`): J/K or arrows move, Enter puts on air, Q queues, S stars, D marks done, Esc takes off air. They are disabled while a modal is open (`shortcutsEnabled`).

**Hype Train simulation:** simulated trains are written with `isTest: true`. A real `null` update doesn't overwrite an active test train. `clearSimulatedHypeTrain()` removes stale test data when the dashboard mounts.

## Firebase security model

`database.rules.json` denies everything by default. `currentComment` and `hypeTrain` are publicly readable, because the overlay has no auth. Writes to any node require `allowedUsers/{auth.uid} === true`. `currentComment` writes must include `type` and `timestamp`, and follow the on-air ownership above. `session` is readable only by allowed users. To grant someone access, add `allowedUsers/<uid> = true` in the Firebase console. No code change is needed. If you add a new RTDB path, add a matching rule, because otherwise the default deny blocks it.

## Conventions

- Path alias `@/` maps to the repo root (for example `@/services/syncService`, `@/src/hooks/...`, `@/types`). Source lives in both the root (`App.tsx`, `components/`, `services/`, `types.ts`) and `src/` (`contexts/`, `hooks/`, `firebase.ts`, `index.css`).
- Styling uses Tailwind CSS v4 through `@tailwindcss/postcss` and `@import "tailwindcss"` in `src/index.css`.
- Official platform icons, such as the YouTube SVG in `App.tsx` and `components/icons/PlatformIcons.tsx`, must stay unmodified to follow brand guidelines.
