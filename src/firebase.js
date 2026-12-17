// firebase.js — thin wrapper around the Firebase modular SDK (loaded via CDN
// as an ES module). Exposes window.fb with auth + Firestore helpers so the
// rest of the app (plain <script type="text/babel">, no bundler) can call
// into it without import statements.
//
// Does nothing (window.fb stays null) until src/firebase-config.js has real
// values — every caller must check `window.fb` before using it and fall
// back to the existing localStorage behavior otherwise.

import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth, initializeAuth, indexedDBLocalPersistence, GoogleAuthProvider, OAuthProvider, signInWithPopup, signInWithRedirect, signInWithCredential, getRedirectResult, signOut, onAuthStateChanged, deleteUser,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import {
  getFirestore, collection, doc, getDocs, setDoc, deleteDoc, onSnapshot, runTransaction,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

const cfg = window.FIREBASE_CONFIG || {};
const configured = !!(cfg.apiKey && cfg.projectId);

// signInWithPopup relies on polling the popup window's `.closed` property
// to notice when it's done. Google's own accounts.google.com popup sets a
// Cross-Origin-Opener-Policy that blocks that read — even with this page's
// own COOP set to `same-origin-allow-popups` (see _headers) — so the poll
// never observes a close and the promise just hangs forever, logging
// "Cross-Origin-Opener-Policy policy would block the window.closed call"
// on every poll tick instead of ever resolving or rejecting. That's silent
// in a way the existing popupFailureCodes fallback below can't catch,
// since there's no error at all to inspect — so give the popup a fixed
// window to resolve, and treat a timeout exactly like those failure
// codes: fall back to signInWithRedirect.
function popupWithTimeout(promise, ms = 8000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject({ code: 'auth/popup-timeout' }), ms)),
  ]);
}

if (!configured) {
  console.warn('[firebase] FIREBASE_CONFIG not filled in — running in localStorage-only demo mode. See src/firebase-config.js.');
  window.fb = null;
} else {
  const app = initializeApp(cfg);
  // getAuth()'s automatic persistence detection hangs indefinitely inside a
  // Capacitor WKWebView (capacitor://localhost origin) — signInWithCredential
  // never resolves or rejects, it just sits there. Forcing indexedDB
  // persistence explicitly skips whatever's going wrong in that
  // auto-detection. window.Capacitor is injected by the native runtime
  // before any page script runs, so it's safe to read directly here.
  const isNativeShell = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  const auth = isNativeShell ? initializeAuth(app, { persistence: indexedDBLocalPersistence }) : getAuth(app);
  const db = getFirestore(app);
  const googleProvider = new GoogleAuthProvider();
  // Apple requires apps that offer any third-party login (Google here) to
  // also offer Sign in with Apple — App Store review guideline 4.8.
  const appleProvider = new OAuthProvider('apple.com');

  window.fb = {
    app, auth, db,
    // Try popup first, fall back to redirect. Neither one alone has proven
    // reliable across every real device tested:
    //  - popup used to fail everywhere with "Cross-Origin-Opener-Policy
    //    policy would block the window.closed call" — fixed by serving
    //    `Cross-Origin-Opener-Policy: same-origin-allow-popups` (see
    //    _headers) so this page is allowed to poll the popup window.
    //  - redirect alone (tried previously) still silently failed on real
    //    mobile phones even once that popup issue was understood — the
    //    round trip through the authDomain (a different origin than this
    //    app) and back seems to lose its pending state in some mobile
    //    browser storage-partitioning scenarios that are hard to reproduce
    //    outside a real device.
    // Popup succeeding first avoids that whole round trip; only environments
    // that outright block/close the popup (in-app webviews like Line/
    // Facebook, popup blockers) fall through to redirect.
    async signInWithGoogle() {
      // Inside the native app shell there's no browser tab for a popup or
      // redirect to round-trip through — see src/native/firebase-auth-native.js
      // for why. Drive the OS-native Google Sign-In UI instead, then fold the
      // resulting Google ID token into this same `auth` instance so the rest
      // of the app can keep treating web and native sign-in identically.
      if (window.trtNativeAuth && window.trtNativeAuth.isNative()) {
        const idToken = await window.trtNativeAuth.signInWithGoogle();
        return signInWithCredential(auth, GoogleAuthProvider.credential(idToken));
      }
      try {
        return await popupWithTimeout(signInWithPopup(auth, googleProvider));
      } catch (err) {
        const popupFailureCodes = ['auth/popup-blocked', 'auth/popup-closed-by-user', 'auth/cancelled-popup-request', 'auth/operation-not-supported-in-this-environment', 'auth/popup-timeout'];
        if (popupFailureCodes.includes(err.code)) return signInWithRedirect(auth, googleProvider);
        throw err;
      }
    },
    // Apple sign-in — same popup-first/redirect-fallback shape as Google
    // above, just building the credential differently: native hands back
    // an idToken + rawNonce pair (see src/native/firebase-auth-native.js),
    // while web popup/redirect resolve with the credential already
    // attached to the result.
    async signInWithApple() {
      if (window.trtNativeAuth && window.trtNativeAuth.isNative()) {
        const { idToken, rawNonce } = await window.trtNativeAuth.signInWithApple();
        return signInWithCredential(auth, appleProvider.credential({ idToken, rawNonce }));
      }
      try {
        return await popupWithTimeout(signInWithPopup(auth, appleProvider));
      } catch (err) {
        const popupFailureCodes = ['auth/popup-blocked', 'auth/popup-closed-by-user', 'auth/cancelled-popup-request', 'auth/operation-not-supported-in-this-environment', 'auth/popup-timeout'];
        if (popupFailureCodes.includes(err.code)) return signInWithRedirect(auth, appleProvider);
        throw err;
      }
    },
    // Only relevant on the redirect path — call on page load to pick up the
    // result of a Google *or* Apple sign-in that just navigated back
    // (Firebase's getRedirectResult isn't provider-specific — whichever one
    // actually completed comes back here, distinguishable via
    // result.providerId). Resolves to null when there's no pending redirect
    // sign-in. Kept the old Google-specific name too since existing callers
    // use it — same underlying call either way.
    getRedirectResult: () => getRedirectResult(auth),
    getGoogleRedirectResult: () => getRedirectResult(auth),
    async signOutUser() {
      if (window.trtNativeAuth && window.trtNativeAuth.isNative()) await window.trtNativeAuth.signOut();
      return signOut(auth);
    },
    // App Store guideline 5.1.1(v) — account creation must come with an
    // in-app way to delete the account, not just sign out. Deletes the
    // Firebase Auth user record itself; callers are responsible for
    // deleting/anonymizing the Firestore documents (profile, roster
    // entries) first, since those aren't reachable once the auth session
    // backing them is gone. Firebase requires a "recent" sign-in for this —
    // a session signed in long ago throws 'auth/requires-recent-login',
    // which callers should catch and ask the user to sign out/in again.
    async deleteAccount() {
      if (!auth.currentUser) throw new Error('not signed in');
      await deleteUser(auth.currentUser);
      // deleteUser() only tears down the JS SDK session. On native it left
      // @capacitor-firebase/authentication's own native-side session (set
      // up by signInWithGoogle/signInWithApple above) still marked signed
      // in for the now-deleted user — the very next native sign-in attempt
      // (e.g. picking Google right after deleting an Apple account) then
      // hung forever with no account picker ever appearing, because the
      // plugin was still waiting on that stale session. signOutUser()
      // already clears this same native state on a normal logout; deleting
      // the account needs the same cleanup. Capped with a timeout — this
      // same native plugin has been observed on-device to leave a call
      // hanging indefinitely with no error, which would otherwise make
      // deleteAccount() itself (and the "ลบบัญชี" button) hang forever
      // instead of finishing the deletion that already succeeded above.
      if (window.trtNativeAuth && window.trtNativeAuth.isNative()) {
        await Promise.race([
          window.trtNativeAuth.signOut(),
          new Promise(resolve => setTimeout(resolve, 5000)),
        ]);
      }
    },
    onAuthChange: (cb) => onAuthStateChanged(auth, cb),
    // Collection helpers used by src/event-store.js and friends.
    async listDocs(colName) {
      try {
        const snap = await getDocs(collection(db, colName));
        return snap.docs.map(d => ({ id: d.id, ...d.data() }));
      } catch (err) {
        // A signed-in session's cached ID token can go stale in a way the
        // SDK's own background refresh timer doesn't catch — e.g. the
        // WKWebView getting suspended for a long background stretch pauses
        // that timer, and it hasn't always been observed to catch back up
        // correctly once foregrounded. On a device that hit this, every
        // listDocs call (including pull-to-refresh and a fresh force-quit
        // relaunch) kept coming back permission-denied for an account that
        // should be allowed to read, until the app was deleted and
        // reinstalled — which forces a brand-new sign-in and a fresh token.
        // Try one forced token refresh + retry first so that doesn't have
        // to mean a reinstall every time.
        if (err.code === 'permission-denied' && auth.currentUser) {
          try {
            await auth.currentUser.getIdToken(true);
            const snap = await getDocs(collection(db, colName));
            return snap.docs.map(d => ({ id: d.id, ...d.data() }));
          } catch (_) {}
        }
        throw err;
      }
    },
    // merge=true writes only the given fields (Firestore-side merge) instead
    // of replacing the whole document — needed by callers that only have a
    // partial patch built from a possibly-stale local cache (see
    // runner-store.js's updateRunnerProgress). Writing that stale full
    // object with a plain setDoc used to silently resurrect old field
    // values (e.g. an out-of-date `checkins` missing a finish another
    // device had already recorded) on top of whatever was actually current
    // in Firestore.
    async setDocById(colName, id, data, { merge = false } = {}) {
      await setDoc(doc(db, colName, id), data, merge ? { merge: true } : undefined);
    },
    async deleteDocById(colName, id) {
      await deleteDoc(doc(db, colName, id));
    },
    // onError is optional — existing callers that only passed (colName, cb)
    // keep working unchanged. Same stale-token recovery as listDocs above:
    // onSnapshot's error callback is terminal (the listener is dead once it
    // fires), so a permission-denied here forces a fresh token and
    // re-subscribes instead of leaving the caller's data silently frozen.
    watchCollection(colName, cb, onError) {
      let unsub = onSnapshot(collection(db, colName), snap => {
        cb(snap.docs.map(d => ({ id: d.id, ...d.data() })));
      }, err => {
        console.warn('[firebase] watchCollection error', colName, err);
        if (err.code === 'permission-denied' && auth.currentUser) {
          auth.currentUser.getIdToken(true)
            .then(() => { unsub = window.fb.watchCollection(colName, cb, onError); })
            .catch(() => { if (onError) onError(err); });
        } else if (onError) onError(err);
      });
      return () => unsub();
    },
    // Watches a single doc instead of a whole collection — used for live GPS
    // position (src/native/gps-tracker.js writes one doc per runner, and a
    // spectator only ever needs that one runner's latest fix, not everyone's).
    watchDocById(colName, id, cb) {
      return onSnapshot(doc(db, colName, id), snap => {
        cb(snap.exists() ? { id: snap.id, ...snap.data() } : null);
      });
    },
    // Atomic "next number" counter, used by runner-store.js's registerRunner
    // so bib assignment can't collide the way it used to. The old approach
    // computed "highest existing bib + 1" from each device's own local
    // roster cache — correct for one registration at a time, but two
    // registrations racing each other (both computing "next" from the same
    // not-yet-updated cache, e.g. right as an event opens) could land on the
    // exact same number, silently producing two runners sharing one bib.
    // A Firestore transaction serializes every allocation through one
    // document instead: whichever caller's transaction commits first writes
    // the incremented counter, and the Firestore SDK automatically retries
    // any transaction that started reading a value another one has since
    // changed — so a second, concurrent caller can't ever walk away with
    // the same number the first one got, no matter how close together they
    // ran. `seedNext` only matters the *first* time this counter is ever
    // used for a given counterId (no doc there yet) — pass whatever the
    // caller's own best-guess "next" number is (e.g. computed from existing
    // roster data, for events that had runners before this counter
    // existed); every call after that ignores it and just reads/increments
    // the real stored counter.
    async allocateNextBib(counterId, seedNext) {
      const ref = doc(db, 'bibCounters', counterId);
      return runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        const next = (snap.exists() && typeof snap.data().next === 'number') ? snap.data().next : seedNext;
        tx.set(ref, { next: next + 1 });
        return next;
      });
    },
  };
  window.dispatchEvent(new CustomEvent('trt:firebase-ready'));
}
