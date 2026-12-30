import { initializeApp } from "firebase/app";
import { connectDatabaseEmulator, getDatabase } from "firebase/database";
import { connectAuthEmulator, getAuth } from "firebase/auth";
import { getFunctions } from "firebase/functions";

const firebaseConfig = {
    apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
    authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
    databaseURL: import.meta.env.VITE_FIREBASE_DATABASE_URL,
    projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
    storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
    messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
    appId: import.meta.env.VITE_FIREBASE_APP_ID,
    measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID
};

const app = initializeApp(firebaseConfig);
export const db = getDatabase(app);
export const auth = getAuth(app);
/** Cloud Functions live in the same region as the Realtime Database (see functions/index.js). */
export const functions = getFunctions(app, "europe-west1");

// `VITE_FIREBASE_EMULATOR=1 npm run dev` uses the local emulators, to try the dashboard as several
// people without touching production (see CLAUDE.md).
if (import.meta.env.DEV && import.meta.env.VITE_FIREBASE_EMULATOR) {
    connectDatabaseEmulator(db, "127.0.0.1", 9000);
    connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
}

export default app;
