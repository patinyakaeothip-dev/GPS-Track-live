// mobile-app.jsx — the actual runner-facing mobile web app described in the
// "GPS Live Tracking" design (splash → login → event picker → registration →
// GPS permission → pre-race/QR scan → Track/Route/Ranking/Friends tabs →
// profile/SOS/DNF). Runs as a mobile-first PWA-style single page. No real
// backend: auth + registration + GPS positions are simulated client-side and
// persisted to localStorage, matching the design handoff's documented
// simulation approach (deterministic pseudo-tick over the real course GPX).

const { useState: uS, useEffect: uE, useMemo: uM, useRef: uR } = React;

// Real epoch ms for a checkin record's wall-clock time (checkins[].t is
// "HH:MM:SS", reconstructed against the event's race date) — same
// technique live-monitor.jsx's checkinMs uses, needed here too so a GPS
// fix and a checkpoint scan can be compared to see which is actually
// newer (see RouteTab/FriendMapSheet's GPS-vs-checkpoint position logic).
function eventCheckinMs(ev, checkin) {
  const d = checkin && window.eventStatus && window.eventStatus.combineDateTime(ev && ev.raceDateISO, checkin.t);
  return d ? d.getTime() : null;
}

const C = {
  brand: '#2d6a4f', brandDk: '#1f4d39', brandLt: '#357a5c',
  bg: '#f5f1e8', bg2: '#faf8f2', card: '#ffffff',
  border: '#e5e0d3', text: '#1f2a1c', muted: '#5d6b59', mute2: '#a8b1a3',
  orange: '#e07a3e', line: '#06c755',
  font: "'Plus Jakarta Sans','Noto Sans Thai',ui-sans-serif,system-ui,sans-serif",
  mono: "'JetBrains Mono',ui-monospace,monospace",
};

const LS_KEY = 'trt.mobile.session';
function loadSession() {
  try { return JSON.parse(localStorage.getItem(LS_KEY)) || null; } catch (_) { return null; }
}
function saveSession(s) {
  try { localStorage.setItem(LS_KEY, JSON.stringify(s)); } catch (_) {}
}
function clearSession() { try { localStorage.removeItem(LS_KEY); } catch (_) {} }
// Safety net around native plugin calls (sign-in, sign-out) that have been
// observed on a real device to just never resolve — no error, no native UI,
// the JS promise simply sits forever (a known-flaky state of
// @capacitor-firebase/authentication after a sign-in + account-delete
// cycle). Without this, a hung native call left the login screen's buttons
// permanently stuck on "กำลังเข้าสู่ระบบ…" with the only way out being a
// full app kill-and-reopen. Rejects after `ms` so callers can reset their
// busy state and let the person try again instead.
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label || 'operation'} timed out`)), ms)),
  ]);
}

// Remembers which top-level screen the runner was last looking at, so a
// refresh (accidental or not — flaky mobile signal, browser restart) drops
// them back where they were instead of always re-deriving from session
// state alone. Only "stable" screens are worth remembering — the others are
// one-off steps mid-flow (register/qr-scan/onboarding/...) that assume
// state (like `pendingEvent`) that isn't persisted, so a refresh mid-step
// falls back to initialScreenFor() instead of resuming half-finished.
const LS_SCREEN_KEY = 'trt.screen.v1';
const RESUMABLE_SCREENS = ['events', 'app', 'prerace'];
function loadSavedScreen() {
  try { return localStorage.getItem(LS_SCREEN_KEY); } catch (_) { return null; }
}
function saveScreen(screen) {
  try {
    if (RESUMABLE_SCREENS.includes(screen)) localStorage.setItem(LS_SCREEN_KEY, screen);
    else localStorage.removeItem(LS_SCREEN_KEY);
  } catch (_) {}
}

// Profile persists across logout/login on this device — so the mandatory
// onboarding form only ever shows once per device, not on every login. This
// local cache is what makes onboarding offline-safe and instant, but it's
// scoped to *this browser/app context* — Safari, Chrome, and the native
// app's own WebView each have entirely separate localStorage, so the same
// account looked empty depending on which one you filled it in from.
// PROFILE_FIELDS also get synced to Firestore keyed by uid (see
// syncProfileToCloud/pullProfileFromCloud below) so the same account sees
// the same profile everywhere, with this local copy as the offline fallback.
const LS_PROFILE_KEY = 'trt.mobile.profile';
const PROFILE_FIELDS = ['nickname', 'gender', 'phone', 'emgName', 'emgPhone', 'emgName2', 'emgPhone2', 'bloodType', 'medical', 'profileCompleted', 'avatarPhoto'];
function loadProfile() {
  try { return JSON.parse(localStorage.getItem(LS_PROFILE_KEY)) || null; } catch (_) { return null; }
}
function saveProfile(p) {
  try { localStorage.setItem(LS_PROFILE_KEY, JSON.stringify(p)); } catch (_) {}
}
// Downscale + compress to a small square JPEG before it ever touches
// state/localStorage/Firestore — a raw phone-camera photo can be several
// MB, well past Firestore's 1MiB document limit on its own, and there's no
// reason a profile avatar needs to be more than a couple hundred pixels.
function resizeImageFile(file, maxSize, cb) {
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const side = Math.min(img.width, img.height);
      const canvas = document.createElement('canvas');
      canvas.width = maxSize; canvas.height = maxSize;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, maxSize, maxSize);
      cb(canvas.toDataURL('image/jpeg', 0.8));
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}
function syncProfileToCloud(uid, p) {
  if (!window.fb || !uid) return Promise.resolve('ยังไม่ได้เชื่อมต่อระบบ');
  const data = {};
  PROFILE_FIELDS.forEach(k => { data[k] = p[k] ?? ''; });
  return window.fb.setDocById('profiles', uid, data).then(() => null).catch(err => { console.warn('[trt] profile sync failed', err); return (err && (err.code || err.message)) || 'ไม่ทราบสาเหตุ'; });
}
// One-shot pull (unsubscribes after the first snapshot) — login only needs
// "whatever's there right now", not a live subscription that keeps firing
// while the runner is off doing other things in the app.
function pullProfileFromCloud(uid, cb) {
  if (!window.fb || !uid) return;
  let done = false;
  let unsub = null;
  unsub = window.fb.watchDocById('profiles', uid, (remote) => {
    if (done) return;
    done = true;
    if (unsub) unsub();
    cb(remote);
  });
}

// Favourite runners (❤ picked from the registered-runner list) shown in the
// Friends tab — persisted per device, independent of who you're following.
const LS_FAVS_KEY = 'trt.mobile.favorites';
function loadFavorites() {
  try { return JSON.parse(localStorage.getItem(LS_FAVS_KEY)) || []; } catch (_) { return []; }
}
function saveFavorites(list) {
  try { localStorage.setItem(LS_FAVS_KEY, JSON.stringify(list)); } catch (_) {}
}

// Events come from src/event-store.js (shared with admin/index.html) so
// events created/edited in Admin show up here — see that file's header for
// why this only syncs within one browser until a real backend exists.
function getEvents() {
  return window.eventStore ? window.eventStore.loadEvents() : [];
}

// ── Display-unit preferences (Settings) ───────────────────────────────────
// Purely a display-time conversion — every distance/time is still stored
// and computed in km / 24h everywhere else in the app (GPS math, ranking,
// results, admin). Changing this preference only changes how a number gets
// *formatted* right before it's shown on screen, so it can't ever drift the
// underlying race data.
const UNIT_PREFS_KEY = 'trt-unit-prefs';
function loadUnitPrefs() {
  try { return { distance: 'km', time: '24h', ...JSON.parse(localStorage.getItem(UNIT_PREFS_KEY) || '{}') }; }
  catch (e) { return { distance: 'km', time: '24h' }; }
}
function saveUnitPrefs(next) {
  try { localStorage.setItem(UNIT_PREFS_KEY, JSON.stringify(next)); } catch (e) {}
  window.dispatchEvent(new CustomEvent('trt:unit-prefs-updated'));
}
function useUnitPrefs() {
  const [prefs, setPrefs] = uS(loadUnitPrefs);
  uE(() => {
    const onUpdate = () => setPrefs(loadUnitPrefs());
    window.addEventListener('trt:unit-prefs-updated', onUpdate);
    return () => window.removeEventListener('trt:unit-prefs-updated', onUpdate);
  }, []);
  return prefs;
}
function fmtDistPref(km, prefs, decimals) {
  if (km == null || !isFinite(km)) return '—';
  const d = decimals == null ? 1 : decimals;
  return (prefs && prefs.distance === 'mi') ? `${(km * 0.621371).toFixed(d)} mi` : `${km.toFixed(d)} กม.`;
}
// Same conversion as fmtDistPref, but a bare "1.2K"/"0.7mi" with no space
// — used only for the elevation chart's own axis tick labels, where the
// full " กม." unit text doesn't fit at that font size.
function axisDistLabel(km, prefs) {
  return (prefs && prefs.distance === 'mi') ? `${(km * 0.621371).toFixed(1)}mi` : `${km.toFixed(1)}K`;
}
// Reformats a 24h "HH:MM" or "HH:MM:SS" wall-clock string — the raw form
// every checkin/gun-time value is actually stored and computed in — into
// 12h with AM/PM when that's the active preference. Passed through
// unchanged for anything that isn't recognizably HH:MM[:SS] (defensive:
// this only ever touches display, so a bad match should just no-op rather
// than show something broken).
function fmtClockPref(hhmm, prefs) {
  if (!hhmm) return hhmm;
  if (!prefs || prefs.time !== '12h') return hhmm;
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(hhmm));
  if (!m) return hhmm;
  let h = parseInt(m[1], 10);
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12; if (h === 0) h = 12;
  return `${h}:${m[2]}${m[3] ? ':' + m[3] : ''} ${ampm}`;
}
// minPerKm is pace as minutes-per-kilometer (a plain float, e.g. 6.7 =
// 6'42"/กม.) — the unit every pace is actually computed in throughout this
// file, straight from elapsed-time-over-distance-in-km. Converting the
// pace itself (not just formatting the same number differently) for mi
// mode, since minutes-per-mile is a different number, not minutes-per-km
// relabeled — 1 mile = 1.609344 km, so minPerMi = minPerKm * 1.609344.
function fmtPacePref(minPerKm, prefs) {
  if (minPerKm == null || !isFinite(minPerKm) || minPerKm <= 0) return null;
  const mi = prefs && prefs.distance === 'mi';
  const min = mi ? minPerKm * 1.609344 : minPerKm;
  const mm = Math.floor(min);
  const ss = Math.round((min - mm) * 60);
  return `${mm}'${String(ss).padStart(2, '0')}"/${mi ? 'mi' : 'กม.'}`;
}

// ── Theme preference (Settings) ────────────────────────────────────────────
// See index.html's [data-theme="dark"] rules for what this actually does
// visually (a global invert()+hue-rotate filter, not a hand-built dark
// palette — that file's comment explains why). This side only owns the
// preference itself and reflecting it onto <html data-theme>, which is
// what those CSS rules key off.
const THEME_KEY = 'trt-theme-pref';
function loadTheme() {
  try { return localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light'; } catch (e) { return 'light'; }
}
function saveTheme(theme) {
  try { localStorage.setItem(THEME_KEY, theme); } catch (e) {}
  window.dispatchEvent(new CustomEvent('trt:theme-updated'));
}
function useTheme() {
  const [theme, setTheme] = uS(loadTheme);
  uE(() => {
    const onUpdate = () => setTheme(loadTheme());
    window.addEventListener('trt:theme-updated', onUpdate);
    return () => window.removeEventListener('trt:theme-updated', onUpdate);
  }, []);
  // Reflected as a side effect (not read directly by any component's own
  // render) so this is the one and only place that ever touches the actual
  // DOM attribute — every other useTheme() caller just needs the current
  // value to drive its own toggle UI.
  uE(() => { document.documentElement.setAttribute('data-theme', theme); }, [theme]);
  return theme;
}

// Loads the real course for a specific event+distance (from GPX uploaded in
// Admin — see src/course-geo.js buildEventCoursePaths) when both are known,
// falling back to the bundled demo course otherwise (e.g. spectator not yet
// following anyone, or an event with no GPX uploaded).
function useCourse(ev, distLabel) {
  const [course, setCourse] = uS(null);
  uE(() => {
    setCourse(null);
    if (ev && distLabel && window.courseGeo) {
      window.courseGeo.courseJsonForDistance(ev, distLabel).then(setCourse).catch(() => {});
    } else {
      fetch('assets/course-track.json').then(r => r.json()).then(setCourse).catch(() => {});
    }
  }, [ev && ev.id, distLabel]);
  return course;
}

// Live GPS position for one runner (src/native/gps-tracker.js writes a
// single doc per runner, id `${eventId}_${bib}`, overwritten on every
// fix) — used by the "follow the race" map to show a real-time dot instead
// of the checkpoint-interpolated one, when the runner's phone is tracking.
function useLivePos(eventId, bib) {
  const [pos, setPos] = uS(null);
  uE(() => {
    setPos(null);
    if (!eventId || !bib || !window.fb) return;
    return window.fb.watchDocById('livePos', `${eventId}_${bib}`, setPos);
  }, [eventId, bib]);
  return pos;
}

// ── Simple button/UI primitives ──────────────────────────────────────────
function Btn({ children, onClick, variant = 'primary', style = {}, disabled }) {
  const base = {
    width: '100%', padding: 16, borderRadius: 12, fontSize: 15, fontWeight: 700,
    cursor: disabled ? 'not-allowed' : 'pointer', border: 'none', fontFamily: C.font,
    opacity: disabled ? 0.5 : 1,
  };
  const variants = {
    primary: { background: `linear-gradient(135deg,${C.brandLt} 0%,${C.brandDk} 100%)`, color: '#fff',
      boxShadow: '0 8px 22px -6px rgba(26,74,55,0.55)' },
    white: { background: '#fff', color: C.text, border: `1px solid ${C.border}`,
      boxShadow: '0 1px 3px rgba(31,42,28,0.08)' },
    black: { background: '#000', color: '#fff' },
    line: { background: C.line, color: '#fff' },
    ghost: { background: 'transparent', color: C.muted, border: `1px solid ${C.border}` },
    danger: { background: '#9b1c10', color: '#fff' },
  };
  return <button disabled={disabled} onClick={onClick} style={{ ...base, ...variants[variant], ...style }}>{children}</button>;
}

function Kicker({ children }) {
  return <div style={{ fontFamily: C.mono, fontSize: 10, letterSpacing: '0.12em',
    textTransform: 'uppercase', color: C.muted }}>{children}</div>;
}

function Logo({ size = 18 }) {
  return (
    <div style={{ width: size, height: size, flexShrink: 0,
      display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <img src="assets/rayong-trail-icon.png" alt="" style={{ width: '100%', height: '100%', objectFit: 'contain' }}/>
    </div>
  );
}

function Brand() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
      <Logo size={44}/><span style={{ fontSize: 17, fontWeight: 800, color: C.brandDk }}>Rayong Trail</span>
    </div>
  );
}

// ── Screen: Splash ────────────────────────────────────────────────────────
function SplashScreen({ onDone }) {
  uE(() => { const t = setTimeout(onDone, 1100); return () => clearTimeout(t); }, []);
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end',
      background: `linear-gradient(180deg,${C.brand} 0%,${C.brandDk} 100%)`, color: '#fff',
      fontFamily: C.font, padding: '0 24px 40px' }}>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 14 }}>
        <div style={{ width: 76, height: 76, borderRadius: 20, background: '#fff', padding: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
          <img src="assets/rayong-trail-icon.png" alt="" style={{ width: '100%', height: '100%', objectFit: 'contain', borderRadius: 8 }}/>
        </div>
        <div style={{ fontFamily: 'Georgia,serif', fontStyle: 'italic', fontSize: 24, fontWeight: 700 }}>Rayong Trail</div>
        <Kicker>2026 · GPS TRACKER</Kicker>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
        <div style={{ width: 22, height: 22, borderRadius: 999, border: '2.5px solid rgba(255,255,255,0.25)',
          borderTopColor: '#fff', animation: 'trtSpin 0.9s linear infinite' }}/>
        <div style={{ fontFamily: C.mono, fontSize: 10.5, color: 'rgba(255,255,255,0.7)' }}>กำลังโหลด...</div>
      </div>
    </div>
  );
}

// Shown right after login while pullProfileFromCloud is in flight for an
// account this device doesn't already have a completed local profile for
// (a fresh device, or one that's never finished onboarding before) —
// landing straight on the onboarding form's empty fields in that gap read
// as "my profile just got wiped", when the real data was just still on
// its way. See handleLogin.
function LoadingProfileScreen() {
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10,
      background: C.bg2, fontFamily: C.font }}>
      <div style={{ width: 22, height: 22, borderRadius: 999, border: `2.5px solid ${C.border}`,
        borderTopColor: C.brand, animation: 'trtSpin 0.9s linear infinite' }}/>
      <div style={{ fontFamily: C.mono, fontSize: 10.5, color: C.muted }}>กำลังโหลดโปรไฟล์...</div>
    </div>
  );
}
// ── Screen: Login ─────────────────────────────────────────────────────────
// Google refuses to complete OAuth sign-in at all inside these embedded
// in-app browsers (Line, Facebook, Instagram, ...) — not something fixable
// from our side (popup and redirect both hit the same wall, it's Google's
// own policy against these webviews) — the page just hangs blank after the
// user picks an account. Detect it up front and tell people to open in
// Safari/Chrome instead of letting them hit that dead end.
function detectInAppBrowser() {
  const ua = navigator.userAgent || '';
  if (/\bLine\//i.test(ua)) return 'Line';
  if (/FBAN|FBAV/i.test(ua)) return 'Facebook';
  if (/Instagram/i.test(ua)) return 'Instagram';
  if (/\bTwitter\b/i.test(ua)) return 'Twitter/X';
  return null;
}
// Best-effort "escape" to a real browser — there's no JS API any in-app
// webview exposes for this, so both of these are unreliable heuristics
// rather than guarantees (Android's intent:// scheme usually launches
// Chrome directly; iOS has no real equivalent since Apple doesn't let a
// webpage force-launch Safari, so x-safari-https:// only works some of the
// time depending on the host app). The manual "..." menu + copy-link
// fallback in the banner is what actually always works.
function tryOpenExternalBrowser() {
  const url = window.location.href;
  const isAndroid = /Android/i.test(navigator.userAgent);
  if (isAndroid) {
    window.location.href = `intent://${url.replace(/^https?:\/\//, '')}#Intent;scheme=https;package=com.android.chrome;end`;
  } else {
    window.location.href = 'x-safari-' + url;
  }
}

function LoginScreen({ onLogin }) {
  const [busy, setBusy] = uS(false);
  const [error, setError] = uS(null);
  const [copied, setCopied] = uS(false);
  const inAppBrowser = uM(() => detectInAppBrowser(), []);

  // On mobile, signInWithGoogle() navigates away (signInWithRedirect) and
  // back instead of resolving a popup promise — pick up that result here
  // once the page reloads, so login completes the same way as the desktop
  // popup flow below. src/firebase.js loads as an async ES module, so
  // window.fb often isn't set yet on this very first effect run right after
  // the redirect brings the page back — checking once and giving up if it's
  // not ready yet silently dropped the completed sign-in, bouncing the user
  // back to this same login screen. Wait for 'trt:firebase-ready' instead.
  uE(() => {
    // The native app never uses signInWithRedirect() (see src/firebase.js —
    // it drives the OS-native Google Sign-In UI instead), so this "did we
    // just come back from a redirect" check is meaningless there. Worse,
    // calling getRedirectResult() inside a Capacitor WKWebView never
    // resolves, which left `busy` stuck true and the login button greyed
    // out from the moment this screen mounted — before the user even
    // touched it.
    if (window.trtNativeAuth && window.trtNativeAuth.isNative()) return;
    let cancelled = false;
    function checkRedirect() {
      if (cancelled || !window.fb || !window.fb.getRedirectResult) return;
      setBusy(true);
      // getRedirectResult isn't provider-specific — whichever of
      // Google/Apple actually completed a redirect round-trip comes back
      // here, distinguished by providerId.
      window.fb.getRedirectResult().then(result => {
        if (cancelled) return;
        if (result && result.user) {
          const u = result.user;
          const provider = result.providerId === 'apple.com' ? 'apple' : 'google';
          onLogin({ uid: u.uid, name: u.displayName || 'นักวิ่ง', email: u.email, photo: u.photoURL, provider });
        } else {
          setBusy(false);
        }
      }).catch(() => { if (!cancelled) { setError('เข้าสู่ระบบไม่สำเร็จ ลองอีกครั้ง'); setBusy(false); } });
    }
    if (window.fb) checkRedirect();
    else window.addEventListener('trt:firebase-ready', checkRedirect, { once: true });
    return () => { cancelled = true; window.removeEventListener('trt:firebase-ready', checkRedirect); };
  }, []);

  // signInWithGoogle() tries popup first (resolves right here with a
  // usable result) and only falls back to a redirect (navigates the page
  // away — nothing to do with a return value here, the page unloads before
  // that could happen) for environments that block popups. The redirect
  // case is handled by the getGoogleRedirectResult() effect above once the
  // page comes back.
  async function googleLogin() {
    if (!window.fb) { onLogin({ name: 'มิ้น', provider: 'google' }); return; }
    setBusy(true); setError(null);
    try {
      const result = await withTimeout(window.fb.signInWithGoogle(), 20000, 'Google sign-in');
      if (result && result.user) {
        const u = result.user;
        onLogin({ uid: u.uid, name: u.displayName || 'นักวิ่ง', email: u.email, photo: u.photoURL, provider: 'google' });
      }
    } catch (e) {
      console.warn('[trt] Google sign-in failed', e);
      setError(`เข้าสู่ระบบไม่สำเร็จ — ${(e && (e.code || e.message)) || 'ไม่ทราบสาเหตุ'}`);
      setBusy(false);
    }
  }
  // Required alongside Google (App Store review guideline 4.8: any app
  // offering third-party login must also offer Sign in with Apple) — same
  // popup-first/redirect-fallback/native-sheet shape as googleLogin above.
  async function appleLogin() {
    if (!window.fb) { onLogin({ name: 'มิ้น', provider: 'apple' }); return; }
    setBusy(true); setError(null);
    try {
      const result = await withTimeout(window.fb.signInWithApple(), 20000, 'Apple sign-in');
      if (result && result.user) {
        const u = result.user;
        // Apple only ever hands back displayName on the very first
        // sign-in ever for this app — every time after that it's null,
        // so falling back straight to 'นักวิ่ง' would erase a name a
        // returning user already had. Keep whatever's already saved
        // locally instead when Apple doesn't send one this time.
        const existing = loadProfile();
        const name = u.displayName || (existing && existing.name) || 'นักวิ่ง';
        onLogin({ uid: u.uid, name, email: u.email, photo: u.photoURL, provider: 'apple' });
      }
    } catch (e) {
      // The generic message alone gave no way to tell "user cancelled the
      // sheet" apart from "Apple sign-in isn't configured right" from a
      // phone screenshot — surface the actual Firebase/native error code so
      // a real misconfiguration can actually be diagnosed instead of
      // guessed at.
      console.warn('[trt] Apple sign-in failed', e);
      setError(`เข้าสู่ระบบไม่สำเร็จ — ${(e && (e.code || e.message)) || 'ไม่ทราบสาเหตุ'}`);
      setBusy(false);
    }
  }

  return (
    <div style={{ height: '100%', background: C.bg2, fontFamily: C.font, display: 'flex', flexDirection: 'column', padding: '40px 24px 30px', overflow: 'auto' }}>
      <Brand/>
      <div style={{ fontSize: 21, fontWeight: 800, marginTop: 18, color: C.text }}>เข้าสู่ระบบ</div>
      <div style={{ fontSize: 12.5, color: C.muted, marginTop: 6, lineHeight: 1.5 }}>ไม่ต้องตั้งรหัสผ่าน · เลือกบัญชีที่ใช้อยู่แล้ว</div>
      {error && <div style={{ marginTop: 12, padding: 10, background: '#fde9e6', color: '#9b1c10', borderRadius: 10, fontSize: 12 }}>{error}</div>}
      {inAppBrowser && (
        <div style={{ marginTop: 16, padding: 14, background: '#fdf0d6', border: '1px solid #f0d9a0', borderRadius: 12, fontSize: 12.5, color: '#7c4a03', lineHeight: 1.7 }}>
          ⚠ กำลังเปิดผ่านหน้าต่างในแอป {inAppBrowser} — Google ไม่อนุญาตให้เข้าสู่ระบบจากตรงนี้
          <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
            <button onClick={tryOpenExternalBrowser} style={{ padding: '9px 14px', background: '#7c4a03', border: 'none', borderRadius: 8, fontFamily: C.mono, fontSize: 11.5, fontWeight: 700, color: '#fff', cursor: 'pointer' }}>
              🌐 ลองเปิดใน Safari / Chrome อัตโนมัติ
            </button>
            <button onClick={() => {
              navigator.clipboard && navigator.clipboard.writeText(window.location.href).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); });
            }} style={{ padding: '7px 12px', background: '#fff', border: '1px solid #d8ae5c', borderRadius: 8, fontFamily: C.mono, fontSize: 11, fontWeight: 700, color: '#7c4a03', cursor: 'pointer' }}>
              {copied ? '✓ คัดลอกลิงก์แล้ว — ไปวางใน Safari/Chrome' : '📋 หรือคัดลอกลิงก์นี้ไปวางเอง'}
            </button>
          </div>
          <div style={{ marginTop: 8, fontSize: 11, opacity: 0.85 }}>
            ถ้ากดแล้วไม่เด้งออกไป: กดไอคอน <b>⋯</b> หรือ <b>แชร์ (⬆️)</b> ที่แถบด้านล่าง/บนของหน้าจอ แล้วเลือก "เปิดใน Safari"
          </div>
        </div>
      )}
      <div style={{ marginTop: 26, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <Btn variant="white" onClick={googleLogin} disabled={busy || !!inAppBrowser}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
            <GoogleLogo size={18}/> {busy ? 'กำลังเข้าสู่ระบบ…' : 'เข้าสู่ระบบด้วย Google'}
          </span>
        </Btn>
        <Btn variant="black" onClick={appleLogin} disabled={busy || !!inAppBrowser}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
            <AppleLogo size={18}/> {busy ? 'กำลังเข้าสู่ระบบ…' : 'เข้าสู่ระบบด้วย Apple'}
          </span>
        </Btn>
      </div>
      <div style={{ flex: 1 }}/>
      <div style={{ textAlign: 'center', fontFamily: C.mono, fontSize: 10.5, color: C.muted, lineHeight: 1.6 }}>
        ไม่มีรหัสผ่านให้จำ · โปรไฟล์เดียวใช้ได้ทุกงานแข่ง
      </div>
    </div>
  );
}

// ── Screen: Event picker ──────────────────────────────────────────────────
// These buttons briefly had transform:translateZ(0) (a workaround for a
// Chrome desktop-zoom text-paint bug — see index.html's fonts.ready reflow
// fix, which turned out to fix the same root cause without it) — removed
// again after it broke touch-scrolling the whole event list on iOS,
// a worse regression than the bug it was working around.
// A LiveTrail-style digital countdown/elapsed clock — 4 bordered boxes
// (days/hours/min/sec), each ticking on its own second. `ms` is a duration
// (either "time until start" or "time since start" — the caller decides
// which and just hands over the resulting ms), not a target timestamp, so
// this component itself never needs to know whether it's counting up or
// down.
function TimeBoxRow({ ms }) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const units = [
    [Math.floor(total / 86400), 'days'],
    [Math.floor((total % 86400) / 3600), 'hours'],
    [Math.floor((total % 3600) / 60), 'min'],
    [total % 60, 'sec'],
  ];
  return (
    <div style={{ display: 'flex', gap: 6, justifyContent: 'center' }}>
      {units.map(([v, label]) => (
        <div key={label} style={{ textAlign: 'center' }}>
          <div style={{ fontFamily: C.mono, fontSize: 15, fontWeight: 800, color: C.text, background: '#fff',
            border: `1px solid ${C.border}`, borderRadius: 8, padding: '4px 7px', minWidth: 28 }}>{String(v).padStart(2, '0')}</div>
          <div style={{ fontSize: 8, color: C.muted, marginTop: 2, textTransform: 'uppercase', letterSpacing: '0.04em' }}>{label}</div>
        </div>
      ))}
    </div>
  );
}
function EventCard({ ev, isRegistered, onRunnerSpace, onFollow, onSeeResult }) {
  // Computed live from ev's schedule data on every render (see
  // src/event-status.js) instead of trusting ev.status/ev.closed, which are
  // just a snapshot from whenever Admin last hit save.
  const status = window.eventStatus.computeStatus(ev);
  const closed = window.eventStatus.computeClosed(ev);
  // Family/friends could only start setting up who to follow once an
  // event actually went 'live' — meaning the first time anyone could pick
  // a runner to track was the exact busy moment the gun went off, instead
  // of calmly the night before. Opening just the Follow button up to 24h
  // early (not touching computeStatus/the 'live' status itself — that
  // still flips exactly at gun time everywhere else, so the "LIVE" badge
  // below and everything else that reads status stay accurate) covers a
  // race with a pre-dawn start without the button just being available
  // for days beforehand.
  const FOLLOW_EARLY_MS = 24 * 60 * 60 * 1000;
  const eventStart = status === 'upcoming' ? window.eventStatus.eventWindow(ev).start : null;
  const followOpensSoon = !!(eventStart && (eventStart.getTime() - Date.now()) <= FOLLOW_EARLY_MS);
  const canFollow = status === 'live' || followOpensSoon;
  // Ticks the countdown box below once a second — only while there's
  // actually one to show, so a past/live card (the vast majority of cards
  // once an event's under way) isn't re-rendering on a timer for nothing.
  const [, tick] = uS(0);
  uE(() => {
    if (!eventStart) return;
    const id = setInterval(() => tick(t => t + 1), 1000);
    return () => clearInterval(id);
  }, [!!eventStart]);
  if (status === 'past') {
    return (
      // flexShrink: 0 — this card is a direct child of .list, a
      // display:flex column (needed for `gap`), which makes every card a
      // flex item. A flex item's automatic minimum size is normally its
      // own content size (so it won't shrink below fitting its content) —
      // *unless* the item itself has overflow other than visible, as this
      // card does (to clip the rounded corners), which resets that
      // automatic minimum to 0 per the flexbox spec. With 5+ cards not
      // fitting the screen, that let the browser shrink every card
      // (subtitle text, padding, all of it) to squeeze them all in rather
      // than leaving .list's own overflow:auto to scroll — reported as
      // cards "getting smaller" and the See Result subtitle disappearing
      // specifically once there were enough events to overflow one
      // screen. flexShrink: 0 opts this card out of that shrinking.
      <div style={{ background: '#fff', border: `1px solid ${C.border}`, borderRadius: 14, boxShadow: '0 1px 3px rgba(31,42,28,0.08)', overflow: 'hidden', flexShrink: 0 }}>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', padding: 14 }}>
          {ev.logoUrl
            ? <div style={{ width: 46, height: 46, borderRadius: 12, flexShrink: 0, overflow: 'hidden' }}><img src={ev.logoUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}/></div>
            : <div style={{ width: 46, height: 46, borderRadius: 12, background: '#e5e4df', flexShrink: 0 }}/>}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 14.5, fontWeight: 600, color: C.text }}>{ev.name}</div>
            <div style={{ fontFamily: C.mono, fontSize: 10.5, color: C.muted, marginTop: 2 }}>{ev.date}{ev.bib ? ` · bib #${ev.bib}` : ''}{ev.distance ? ` · ${ev.distance}` : ''} · จบแล้ว</div>
          </div>
        </div>
        {/* A light brand-green tint, not C.bg/C.bg2 — those are both close
            to the exact page background color behind this card (too close
            to tell apart by eye), so the button visually vanished into the
            page and read as a separate, narrower floating pill instead of
            the full-width bottom half of this same white card. Padding and
            the subtitle line match the live/upcoming cards' "Runner Space"
            button below — that one is two lines (bold label + subtitle),
            which made this single-line button look thin/cut-off by
            comparison even once the color was fixed. */}
        <button onClick={onSeeResult} style={{ width: '100%', padding: 13, background: '#e8f2ec', border: 'none', borderTop: `1px solid ${C.border}`, fontSize: 12.5, fontWeight: 700, color: C.brandDk, cursor: 'pointer' }}>
          🏅 See Result
          <div style={{ fontFamily: C.mono, fontSize: 9, fontWeight: 600, opacity: 0.85, marginTop: 1 }}>ดูผลการแข่งขันของคุณ</div>
        </button>
      </div>
    );
  }
  return (
    // flexShrink: 0 — see the same fix's comment on the 'past' branch
    // above; this card has overflow:hidden too, so it needs it too.
    <div style={{ background: '#fff', border: status === 'live' ? `2px solid ${C.brand}` : `1px solid ${C.border}`,
      borderRadius: 14, boxShadow: status !== 'live' ? '0 1px 3px rgba(31,42,28,0.08)' : 'none', overflow: 'hidden', flexShrink: 0 }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', padding: 14 }}>
        {ev.logoUrl
          ? <div style={{ width: 46, height: 46, borderRadius: 12, flexShrink: 0, overflow: 'hidden' }}><img src={ev.logoUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}/></div>
          : status === 'live'
          ? <div style={{ width: 46, height: 46, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><img src="assets/rayong-trail-icon.png" alt="" style={{ width: '100%', height: '100%', objectFit: 'contain' }}/></div>
          : <div style={{ width: 46, height: 46, borderRadius: 12, background: '#e5e4df', flexShrink: 0 }}/>}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 14.5, fontWeight: 600, color: C.text }}>{ev.name}</div>
          <div style={{ fontFamily: C.mono, fontSize: 10.5, color: C.muted, marginTop: 2 }}>
            {ev.date}{closed ? ' · ปิดรับสมัครแล้ว' : ''}
          </div>
        </div>
        {status === 'live' && <span style={{ fontFamily: C.mono, fontSize: 9.5, fontWeight: 700, letterSpacing: '0.06em', color: '#fff', background: `linear-gradient(135deg,${C.brandLt},${C.brandDk})`, padding: '4px 10px', borderRadius: 999 }}>LIVE</span>}
      </div>
      {/* Countdown-to-start, LiveTrail-style — only an upcoming card has a
          "not yet" to count down; live/past cards show their own status
          badge or result button instead, nothing left here to count. */}
      {status === 'upcoming' && eventStart && (
        <div style={{ padding: '0 14px 14px' }}><TimeBoxRow ms={eventStart.getTime() - Date.now()}/></div>
      )}
      <div style={{ display: 'flex' }}>
        <button onClick={onRunnerSpace} style={{ flex: 1, padding: 13, background: (closed && !isRegistered) ? '#e5e4df' : C.orange, color: (closed && !isRegistered) ? '#7c7566' : '#fff', border: 'none', fontSize: 12.5, fontWeight: 700, cursor: 'pointer' }}>
          🏃 Runner Space
          <div style={{ fontFamily: C.mono, fontSize: 9, fontWeight: 600, opacity: 0.85, marginTop: 1 }}>
            {isRegistered ? 'ไปหน้าติดตามของฉัน' : closed ? 'ปิดรับสมัครแล้ว' : (status === 'live' ? 'ไปหน้าติดตามของฉัน' : 'ดูสถานะการลงทะเบียน')}
          </div>
        </button>
        {canFollow && (
          <button onClick={onFollow} style={{ flex: 1, padding: 13, background: C.brand, color: '#fff', border: 'none', fontSize: 12.5, fontWeight: 700, cursor: 'pointer' }}>
            🔗 Follow the race
            <div style={{ fontFamily: C.mono, fontSize: 9, fontWeight: 600, opacity: 0.85, marginTop: 1 }}>
              {status === 'live' ? 'ดูเพื่อนที่ในงานนี้' : 'ตั้งค่าล่วงหน้าก่อนสตาร์ท'}
            </div>
          </button>
        )}
      </div>
    </div>
  );
}

// ── Screen: Settings ───────────────────────────────────────────────────────
// Real brand marks (inline SVG, not emoji) — 📘/📷 read as "a generic phone
// icon" and "a generic camera icon" rather than Facebook/Instagram
// specifically, which is exactly what got flagged.
function FacebookIcon({ size = 22 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24"><circle cx="12" cy="12" r="12" fill="#1877F2"/>
      <path fill="#fff" d="M15.5 12.5h-2.2V20h-3.1v-7.5H8.6V9.9h1.6V8.3c0-2 .9-3.3 3.4-3.3h2.1v2.6h-1.3c-1 0-1.1.4-1.1 1.1v1.2h2.4l-.2 2.6z"/></svg>
  );
}
function InstagramIcon({ size = 22 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24">
      <defs><radialGradient id="igGrad" cx="30%" cy="107%" r="150%">
        <stop offset="0%" stopColor="#fdf497"/><stop offset="10%" stopColor="#fdf497"/>
        <stop offset="45%" stopColor="#fd5949"/><stop offset="60%" stopColor="#d6249f"/>
        <stop offset="90%" stopColor="#285AEB"/></radialGradient></defs>
      <rect width="24" height="24" rx="6" fill="url(#igGrad)"/>
      <rect x="6" y="6" width="12" height="12" rx="4" fill="none" stroke="#fff" strokeWidth="1.6"/>
      <circle cx="12" cy="12" r="3.1" fill="none" stroke="#fff" strokeWidth="1.6"/>
      <circle cx="16.1" cy="7.9" r="0.9" fill="#fff"/>
    </svg>
  );
}
const SOCIAL_LINKS = [
  ['facebook', FacebookIcon, 'Facebook', 'RayongTrailRunning', 'https://www.facebook.com/RayongTrailRunning'],
  ['instagram', InstagramIcon, 'Instagram', 'ติดตามเรา', 'https://www.instagram.com/rayongtrailrunning'],
];
function SettingsToggle({ label, options, value, onChange }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '13px 14px', background: '#fff', border: `1px solid ${C.border}`, borderRadius: 12 }}>
      <span style={{ fontSize: 13.5, fontWeight: 600, color: C.text }}>{label}</span>
      <div style={{ display: 'flex', background: C.bg, borderRadius: 999, padding: 3, gap: 2 }}>
        {options.map(([k, l]) => (
          <div key={k} onClick={() => onChange(k)} style={{ padding: '6px 14px', borderRadius: 999, fontSize: 11.5, fontWeight: 700, cursor: 'pointer',
            background: value === k ? C.brand : 'transparent', color: value === k ? '#fff' : C.muted }}>{l}</div>
        ))}
      </div>
    </div>
  );
}
function SettingsScreen({ onBack }) {
  const prefs = useUnitPrefs();
  function patch(next) { saveUnitPrefs({ ...prefs, ...next }); }
  const theme = useTheme();
  // window.trtGpsTracker.setMode/getMode only exist once the native app has
  // actually been rebuilt with that support — an older installed build
  // (or the plain web fallback with no bridge at all) just won't have
  // them, so this whole section stays hidden rather than offering a
  // control that would silently do nothing.
  const gpsModeSupported = !!(window.trtGpsTracker && window.trtGpsTracker.setMode && window.trtGpsTracker.getMode);
  const [gpsMode, setGpsMode] = uS(() => gpsModeSupported ? window.trtGpsTracker.getMode() : 'normal');
  return (
    <div style={{ height: '100%', background: C.bg, fontFamily: C.font, display: 'flex', flexDirection: 'column' }}>
      <div style={{ padding: '40px 20px 14px', display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
        <BackBtn onClick={onBack} inline/>
        <div style={{ fontSize: 19, fontWeight: 800, color: C.text }}>ตั้งค่า</div>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '10px 18px 24px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', gap: 10 }}>
          {SOCIAL_LINKS.map(([k, Icon, name, sub, url]) => (
            <a key={k} href={url} target="_blank" rel="noopener noreferrer" style={{ flex: 1, textDecoration: 'none', color: 'inherit' }}>
              <div style={{ padding: 14, background: '#fff', border: `1px solid ${C.border}`, borderRadius: 12, boxShadow: '0 1px 3px rgba(31,42,28,0.08)' }}>
                <Icon size={24}/>
                <div style={{ fontSize: 13, fontWeight: 700, marginTop: 8 }}>{name}</div>
                <div style={{ fontSize: 10.5, color: C.muted, marginTop: 2 }}>{sub}</div>
              </div>
            </a>
          ))}
        </div>
        <div style={{ fontFamily: C.mono, fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: C.muted, marginTop: 10, marginBottom: 2 }}>ธีม</div>
        <SettingsToggle label="โหมดสี" options={[['light', '☀️ ปกติ'], ['dark', '🌙 มืด']]} value={theme} onChange={v => saveTheme(v)}/>
        <div style={{ fontSize: 11, color: C.muted, marginTop: 2, lineHeight: 1.5 }}>โหมดมืดใช้วิธีกลับสีทั้งหน้าจอ (ไม่ใช่ชุดสีที่ออกแบบใหม่) เพราะสีในแอพตอนนี้ยังไม่รองรับสลับธีมโดยตรง — โทนสีจะใกล้เคียงของเดิมแต่ไม่เป๊ะ 100%</div>
        <div style={{ fontFamily: C.mono, fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: C.muted, marginTop: 10, marginBottom: 2 }}>หน่วยที่แสดง</div>
        <SettingsToggle label="ระยะทาง" options={[['km', 'กม.'], ['mi', 'ไมล์']]} value={prefs.distance} onChange={v => patch({ distance: v })}/>
        <SettingsToggle label="รูปแบบเวลา" options={[['24h', '24h'], ['12h', '12h']]} value={prefs.time} onChange={v => patch({ time: v })}/>
        <div style={{ fontSize: 11, color: C.muted, marginTop: 2, lineHeight: 1.5 }}>เปลี่ยนแค่การแสดงผลบนหน้าจอ ข้อมูล GPS/เวลาที่เก็บไว้จริงยังเป็นกิโลเมตร/24 ชม.เหมือนเดิมทุกที่</div>
        {gpsModeSupported && (
          <>
            <div style={{ fontFamily: C.mono, fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: C.muted, marginTop: 10, marginBottom: 2 }}>GPS ระหว่างวิ่ง</div>
            <SettingsToggle label="โหมดแบตเตอรี่" options={[['performance', '⚡ Perf'], ['normal', 'Normal'], ['eco', '🔋 Eco']]} value={gpsMode}
              onChange={v => { window.trtGpsTracker.setMode(v); setGpsMode(v); }}/>
            {/* Real, current numbers — not just the mode's name — so
                switching modes has something visibly different to check
                against right away. Reported directly: no way to actually
                tell a mode switch took effect. This can't show battery
                impact itself (nothing in-app measures that; real battery
                differences only show up over an actual multi-hour run,
                compared via the phone's own OS battery-usage screen) but
                it does confirm the setting itself changed. */}
            <div style={{ fontSize: 11.5, fontWeight: 700, color: C.brandDk, background: '#eaf3ee', border: `1px solid ${C.border}`, borderRadius: 8, padding: '8px 10px', marginTop: 2 }}>
              ✓ ใช้งานอยู่: ส่งตำแหน่งทุกที่ขยับ {window.trtGpsTracker.getModeConfig(gpsMode).distanceFilter} เมตร หรืออย่างช้าทุก {Math.round(window.trtGpsTracker.getModeConfig(gpsMode).heartbeatMs / 1000)} วินาที
            </div>
            <div style={{ fontSize: 11, color: C.muted, marginTop: 2, lineHeight: 1.5 }}>Performance อัพเดทถี่สุด เหมาะระยะสั้น (≤20 กม.) · Normal สมดุล เหมาะระยะกลาง (~50 กม.) · Eco อัพเดทห่างสุด แบตอยู่ได้นานสุด เหมาะระยะไกล (100+ กม.)</div>
            <div style={{ fontSize: 11, color: C.muted, lineHeight: 1.5 }}>วิธีเทียบแบตจริง: ใช้แต่ละโหมดวิ่งเป็นชั่วโมงๆ แล้วเข้าไปดู % แบตที่แอพนี้ใช้ไปในหน้า "แบตเตอรี่" ของระบบมือถือ (iOS: Settings → Battery, Android: Settings → Battery) เทียบกันระหว่างโหมด — ในแอพเองไม่มีตัววัดแบตให้ดูโดยตรง</div>
          </>
        )}
      </div>
    </div>
  );
}
// Tiny on-screen diagnostic — reachable by tapping the build marker below,
// so a user without a Mac (no Safari Web Inspector) can still screenshot
// what's actually happening when "the app doesn't show what the website
// shows" is reported: whether Firebase is connected, what's cached on this
// device vs. what a fresh Firestore read returns right now, and the exact
// error (if any) a live read or token refresh hits.
function DiagnosticSheet({ onClose }) {
  const [state, setState] = uS({ loading: true });
  async function runCheck() {
    setState({ loading: true });
    const out = { ts: new Date().toLocaleTimeString('th-TH') };
    const cu = window.fb && window.fb.auth && window.fb.auth.currentUser;
    out.hasFb = !!window.fb;
    out.uid = cu ? cu.uid : '(ไม่ได้ล็อกอิน)';
    out.provider = (cu && cu.providerData[0] && cu.providerData[0].providerId) || '-';
    try { out.localEvents = JSON.parse(localStorage.getItem('trt.events.v1') || '[]').length; } catch (_) { out.localEvents = '?'; }
    try {
      const raw = localStorage.getItem('trt.runners.v1') || '[]';
      out.localRunners = JSON.parse(raw).length;
      out.cacheKB = Math.round(raw.length / 1024);
    } catch (_) { out.localRunners = '?'; }
    if (window.fb) {
      try { out.liveEvents = (await window.fb.listDocs('events')).length; }
      catch (err) { out.liveEventsError = `${err.code || ''} ${err.message || err}`.trim(); }
      try { out.liveRunners = (await window.fb.listDocs('runners')).length; }
      catch (err) { out.liveRunnersError = `${err.code || ''} ${err.message || err}`.trim(); }
    }
    setState({ loading: false, out });
  }
  uE(() => { runCheck(); }, []);
  async function forceRefresh() {
    setState(s => ({ ...s, loading: true }));
    try {
      const cu = window.fb && window.fb.auth && window.fb.auth.currentUser;
      if (cu) await cu.getIdToken(true);
    } catch (_) {}
    if (window.eventStore) window.eventStore.refresh();
    if (window.runnerStore) window.runnerStore.refresh();
    setTimeout(runCheck, 1200);
  }
  const out = state.out || {};
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 100, display: 'flex', alignItems: 'flex-end' }} onClick={onClose}>
      <div onClick={e => e.stopPropagation()} style={{ background: '#fff', width: '100%', maxHeight: '82%', overflow: 'auto', borderRadius: '16px 16px 0 0', padding: 18 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <div style={{ fontWeight: 800, fontSize: 15 }}>🔧 เช็คข้อมูลระบบ</div>
          <div onClick={onClose} style={{ fontSize: 20, cursor: 'pointer', padding: '0 6px' }}>✕</div>
        </div>
        {state.loading && <div style={{ fontSize: 13, color: C.muted }}>⏳ กำลังเช็ค...</div>}
        {!state.loading && (
          <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.7, wordBreak: 'break-all', fontFamily: C.mono, fontSize: 11.5, background: '#f4f1e8', borderRadius: 10, padding: 12 }}>
{`เวลา: ${out.ts}
เชื่อม Firebase: ${out.hasFb ? 'ใช่' : 'ไม่ (โหมด localStorage)'}
บัญชี: ${out.uid}
เข้าสู่ระบบด้วย: ${out.provider}

[แคชในเครื่อง]
งานแข่ง: ${out.localEvents}
นักวิ่ง: ${out.localRunners} (${out.cacheKB != null ? out.cacheKB + ' KB' : '?'})

[ดึงสดจาก Firestore ตอนนี้]
งานแข่ง: ${out.liveEvents !== undefined ? out.liveEvents : '❌ ' + (out.liveEventsError || '-')}
นักวิ่ง: ${out.liveRunners !== undefined ? out.liveRunners : '❌ ' + (out.liveRunnersError || '-')}`}
          </div>
        )}
        <div onClick={forceRefresh} style={{ marginTop: 14, padding: '12px 0', textAlign: 'center', background: C.brand, color: '#fff', borderRadius: 10, fontWeight: 700, fontSize: 13, cursor: 'pointer' }}>
          🔄 รีเฟรชแบบเจาะลึก (บังคับขอ token ใหม่)
        </div>
        <div style={{ marginTop: 10, fontSize: 10.5, color: C.muted, lineHeight: 1.6 }}>
          ถ่ายภาพหน้าจอนี้ส่งให้แอดมินได้เลย ถ้าตัวเลข "แคชในเครื่อง" กับ "ดึงสดจาก Firestore" ไม่ตรงกัน หรือมี ❌ ขึ้น
        </div>
      </div>
    </div>
  );
}

function EventPickerScreen({ user, session, onOpenApp, onFollow, onProfile, onSettings }) {
  const [tab, setTab] = uS('live');
  const [showDiag, setShowDiag] = uS(false);
  const [q, setQ] = uS('');
  const [toast, setToast] = uS(null);
  const [events, setEvents] = uS(() => getEvents());
  uE(() => {
    setEvents(getEvents());
    const refresh = () => setEvents(getEvents());
    window.addEventListener('trt:events-updated', refresh);
    return () => window.removeEventListener('trt:events-updated', refresh);
  }, []);
  // Soonest-first for live/upcoming (the next race a runner cares about
  // should be at the top, not wherever Admin happened to create it),
  // most-recent-first for past — same ordering results/index.html and
  // live-monitor.jsx already use to pick a default event.
  const filtered = events.filter(e => window.eventStatus.computeStatus(e) === tab && (!q || e.name.toLowerCase().includes(q.toLowerCase())))
    .sort((a, b) => tab === 'past'
      ? (b.raceDateISO || '').localeCompare(a.raceDateISO || '')
      : (a.raceDateISO || '').localeCompare(b.raceDateISO || ''));

  // session.runner only ever caches one registration (whichever event was
  // opened most recently) — checking just that against `ev.id` wrongly
  // treats a runner as "not registered" for every *other* event they've
  // signed up for, greying out their own Runner Space button (and blocking
  // it outright below) the moment that other event closes registration.
  // Same class of bug fixed for openRunnerSpace's navigation in the past;
  // this covers the list screen's own registered-check too.
  const registeredEventIds = uM(() => {
    const ids = new Set();
    if (session && session.runner && session.runner.eventId) ids.add(session.runner.eventId);
    if (session && session.user && session.user.uid && window.runnerStore) {
      window.runnerStore.listRunnersByUid(session.user.uid).forEach(r => ids.add(r.eventId));
    }
    return ids;
  }, [session, events]);

  function handleRunnerSpace(ev) {
    if (window.eventStatus.computeClosed(ev) && !registeredEventIds.has(ev.id)) {
      setToast('ปิดรับสมัครแล้วสำหรับงานนี้');
      setTimeout(() => setToast(null), 2400);
      return;
    }
    onOpenApp(ev);
  }

  return (
    <div style={{ height: '100%', background: C.bg, fontFamily: C.font, display: 'flex', flexDirection: 'column', position: 'relative' }}>
      {toast && <div style={{ position: 'absolute', top: 14, left: '50%', transform: 'translateX(-50%)', zIndex: 20,
        padding: '10px 16px', background: '#3a3a3a', color: '#fff', borderRadius: 999, fontSize: 12.5, whiteSpace: 'nowrap',
        boxShadow: '0 6px 20px rgba(0,0,0,0.25)' }}>🔒 {toast}</div>}
      <div style={{ padding: '40px 20px 14px', display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
        <div>
          <Brand/>
          <Kicker>GPS Trail Tracker</Kicker>
          <div style={{ fontSize: 21, fontWeight: 800, marginTop: 4, color: C.text }}>เลือกงานแข่งของคุณ</div>
          <div onClick={() => setShowDiag(true)} style={{ fontSize: 9, opacity: 0.4, marginTop: 2, cursor: 'pointer' }}>build 2026-08-08-1 · 🔧 เช็คข้อมูล</div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <div onClick={onSettings} style={{ width: 38, height: 38, borderRadius: 999, background: '#fff', border: `1px solid ${C.border}`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 17, cursor: 'pointer' }}>⚙️</div>
          <PersonIcon size={38} onClick={onProfile} photo={user.avatarPhoto}/>
        </div>
      </div>
      <InstallPrompt/>
      <div style={{ display: 'flex', gap: 6, background: '#f4f1e8', borderRadius: 12, margin: '0 18px', padding: 4 }}>
        {[['past', 'ผ่านมาแล้ว'], ['live', 'กำลังแข่ง'], ['upcoming', 'กำลังจะมาถึง']].map(([k, l]) => (
          <div key={k} onClick={() => setTab(k)} style={{ flex: 1, textAlign: 'center', padding: 9, borderRadius: 9,
            background: tab === k ? '#fff' : 'transparent', boxShadow: tab === k ? '0 1px 2px rgba(31,42,28,0.08)' : 'none',
            color: tab === k ? C.brandDk : C.muted, fontSize: 12.5, fontWeight: tab === k ? 700 : 600, cursor: 'pointer' }}>{l}</div>
        ))}
      </div>
      <PullToRefresh onRefresh={() => window.eventStore && window.eventStore.refresh && window.eventStore.refresh()}
        style={{ flex: 1, minHeight: 0, padding: '14px 18px 18px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '11px 13px', background: '#fff', border: `1px solid ${C.border}`, borderRadius: 10, boxShadow: '0 1px 3px rgba(31,42,28,0.08)' }}>
          <span style={{ fontSize: 13, color: C.mute2 }}>🔍</span>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="ค้นหาชื่องาน" style={{ border: 'none', outline: 'none', fontSize: 13, flex: 1, fontFamily: C.font, background: 'transparent' }}/>
        </div>
        {filtered.map(ev => (
          <EventCard key={ev.id} ev={ev}
            isRegistered={registeredEventIds.has(ev.id)}
            onRunnerSpace={() => handleRunnerSpace(ev)}
            onFollow={() => onFollow(ev)}
            onSeeResult={() => window.location.href = `results/?event=${encodeURIComponent(ev.id)}`} />
        ))}
        {filtered.length === 0 && <EmptyState icon="🏔" text="ไม่มีงานในหมวดนี้"/>}
      </PullToRefresh>
      {showDiag && <DiagnosticSheet onClose={() => setShowDiag(false)}/>}
    </div>
  );
}

// ── Screen: Follow the race · pick a registered runner to follow ─────────
function FollowPickerScreen({ eventId, event, onBack, onPick }) {
  const prefs = useUnitPrefs();
  const [q, setQ] = uS('');
  const [gender, setGender] = uS('all');
  const [view, setView] = uS('list'); // 'list' | 'route'
  const distLabels = uM(() => (event && event.distances && event.distances.length) ? event.distances.map(d => d.label) : [], [event]);
  const [dist, setDist] = uS('all');
  const [runners, setRunners] = uS(() => (eventId && window.runnerStore ? window.runnerStore.listRunners(eventId) : []));
  uE(() => {
    if (!eventId || !window.runnerStore) return;
    const refresh = () => setRunners(window.runnerStore.listRunners(eventId));
    refresh();
    window.addEventListener('trt:runners-updated', refresh);
    return () => window.removeEventListener('trt:runners-updated', refresh);
  }, [eventId]);
  const filtered = uM(() => {
    const query = q.trim().toLowerCase();
    return runners
      .filter(r => !query || r.bib.includes(query) || r.nickname.toLowerCase().includes(query))
      .filter(r => dist === 'all' || r.distance === dist)
      .filter(r => gender === 'all' || r.gender === gender)
      .sort((a, b) => a.bib.localeCompare(b.bib, undefined, { numeric: true }))
      .slice(0, 40);
  }, [runners, q, dist, gender]);
  // The map/elevation overview needs one specific distance, unlike the
  // runner list which can show every distance mixed together — falls back
  // to the event's first distance while "ทุกระยะ" is selected so there's
  // still something to show instead of a blank screen.
  const routeDist = dist !== 'all' ? dist : distLabels[0];
  const routeCourse = useCourse(event, routeDist);
  // Race clock — counts up once the gun for `routeDist` has gone off,
  // counts down before it, same as LiveTrail's own picker/ranking screen.
  const [, setClockTick] = uS(0);
  uE(() => { const id = setInterval(() => setClockTick(t => t + 1), 1000); return () => clearInterval(id); }, []);
  const gunMs = uM(() => {
    const combine = window.eventStatus && window.eventStatus.combineDateTime;
    const distDef = (event && event.distances || []).find(d => d.label === routeDist);
    return distDef && distDef.cpTimes && combine ? combine(event.raceDateISO, distDef.cpTimes.start) : null;
  }, [event, routeDist]);
  const totalGainM = uM(() => {
    if (!routeCourse || !routeCourse.points || !routeCourse.points.length || !window.courseGeo) return null;
    const pts = routeCourse.points.map(p => ({ lat: p[0], lon: p[1], ele: p[2], km: p[3] }));
    return window.courseGeo.cumulativeGainToKm(pts, routeCourse.totalKm);
  }, [routeCourse]);
  return (
    <div style={{ height: '100%', background: C.bg, fontFamily: C.font, display: 'flex', flexDirection: 'column' }}>
      <div style={{ padding: '40px 20px 14px', flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
          <BackBtn onClick={onBack} inline/>
          <Brand/>
        </div>
        <div style={{ fontSize: 21, fontWeight: 800, color: C.text }}>เลือกนักวิ่งที่จะติดตาม</div>
        <div style={{ fontSize: 12.5, color: C.muted, marginTop: 4 }}>เลือกจากนักวิ่งที่ลงทะเบียนในงานนี้ · ค้นหาด้วยชื่อหรือเลข BIB</div>
      </div>
      {distLabels.length > 0 && (
        <div style={{ padding: '0 18px 10px', flexShrink: 0, display: 'flex', gap: 6, overflowX: 'auto' }}>
          {['all', ...distLabels].map(d => (
            <div key={d} onClick={() => setDist(d)} style={{ padding: '6px 12px', borderRadius: 999, fontSize: 12, fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap',
              background: dist === d ? C.brand : '#fff', color: dist === d ? '#fff' : C.text, border: `1px solid ${dist === d ? C.brand : C.border}` }}>{d === 'all' ? 'ทุกระยะ' : d}</div>
          ))}
        </div>
      )}
      {gunMs != null && (
        <div style={{ textAlign: 'center', flexShrink: 0, marginBottom: 10 }}>
          <div style={{ fontFamily: C.mono, fontSize: 10.5, fontWeight: 700, color: Date.now() >= gunMs ? C.brandDk : '#b45309', marginBottom: 6 }}>
            {Date.now() >= gunMs ? 'กำลังแข่งขัน' : 'เริ่มในอีก'}
          </div>
          <TimeBoxRow ms={Date.now() >= gunMs ? Date.now() - gunMs : gunMs - Date.now()}/>
        </div>
      )}
      <div style={{ padding: '0 18px 10px', flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ display: 'flex', flex: 1, background: '#fff', border: `1px solid ${C.border}`, borderRadius: 10, padding: 3 }}>
          {[['list', '📋 รายชื่อ'], ['route', '🗺️ เส้นทาง']].map(([k, l]) => (
            <div key={k} onClick={() => setView(k)} style={{ flex: 1, textAlign: 'center', padding: '7px 0', borderRadius: 8, cursor: 'pointer',
              fontSize: 12, fontWeight: 700, background: view === k ? C.brand : 'transparent', color: view === k ? '#fff' : C.muted }}>{l}</div>
          ))}
        </div>
      </div>
      {view === 'route' && routeCourse && (
        <div style={{ padding: '0 18px 10px', flexShrink: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px',
            background: '#fff', border: `1px solid ${C.border}`, borderRadius: 10, fontSize: 11.5, color: C.muted }}>
            <span>📏 {fmtDistPref(routeCourse.totalKm, prefs)}</span>
            {totalGainM != null && <span>⛰️ D+ {totalGainM.toLocaleString()} ม.</span>}
          </div>
        </div>
      )}
      {view === 'route'
        ? <RouteOverviewMap course={routeCourse} event={event}/>
        : (
          <>
            <div style={{ padding: '0 18px 10px', flexShrink: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '11px 13px', background: '#fff', border: `1px solid ${C.border}`, borderRadius: 10, boxShadow: '0 1px 3px rgba(31,42,28,0.08)' }}>
                <span style={{ fontSize: 13, color: C.mute2 }}>🔍</span>
                <input value={q} onChange={e => setQ(e.target.value)} placeholder="ชื่อ หรือ BIB" style={{ border: 'none', outline: 'none', fontSize: 13, flex: 1, fontFamily: C.font, background: 'transparent' }}/>
              </div>
              <div style={{ display: 'flex', gap: 4, marginTop: 8 }}>
                {[['all', 'ทั้งหมด'], ['m', 'ชาย'], ['f', 'หญิง']].map(([k, l]) => (
                  <div key={k} onClick={() => setGender(k)} style={{ flex: 1, textAlign: 'center', padding: '6px 0', borderRadius: 999, fontSize: 11.5, fontWeight: 700, cursor: 'pointer',
                    background: gender === k ? C.bg : 'transparent', color: gender === k ? C.brandDk : C.muted, border: `1px solid ${gender === k ? C.brand : C.border}` }}>{l}</div>
                ))}
              </div>
            </div>
            <PullToRefresh onRefresh={() => window.runnerStore && window.runnerStore.refresh()}
              style={{ flex: 1, minHeight: 0, padding: '0 18px 18px', display: 'flex', flexDirection: 'column', gap: 8 }}>
              {filtered.length === 0 && <EmptyState icon={runners.length === 0 ? '🏃' : '🔍'} text={runners.length === 0 ? 'ยังไม่มีใครลงทะเบียนงานนี้' : 'ไม่พบนักวิ่งที่ค้นหา'}/>}
              {filtered.map(r => (
                <div key={r.bib} onClick={() => onPick(r.bib)} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 12, background: '#fff', border: `1px solid ${C.border}`, borderRadius: 12, boxShadow: '0 1px 3px rgba(31,42,28,0.08)', cursor: 'pointer' }}>
                  <AvatarCircle size={36} photo={r.avatarPhoto} initial={r.nickname[0]} status={runnerAvatarStatus(r)}/>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 600 }}>{r.nickname}</div>
                    <div style={{ fontFamily: C.mono, fontSize: 10.5, color: C.muted }}>bib {r.bib} · {r.distance}</div>
                  </div>
                  <span style={{ fontSize: 16, color: C.mute2 }}>›</span>
                </div>
              ))}
            </PullToRefresh>
          </>
        )}
    </div>
  );
}

// ── Screen: pick registered runners to favourite (❤) for the Friends tab ──
function FavoritePickerScreen({ eventId, onBack, favBibs, onToggle }) {
  const [q, setQ] = uS('');
  const [runners, setRunners] = uS(() => (eventId && window.runnerStore ? window.runnerStore.listRunners(eventId) : []));
  uE(() => {
    if (!eventId || !window.runnerStore) return;
    const refresh = () => setRunners(window.runnerStore.listRunners(eventId));
    refresh();
    window.addEventListener('trt:runners-updated', refresh);
    return () => window.removeEventListener('trt:runners-updated', refresh);
  }, [eventId]);
  const filtered = uM(() => {
    const query = q.trim().toLowerCase();
    return runners
      .filter(r => !query || r.bib.includes(query) || r.nickname.toLowerCase().includes(query))
      .sort((a, b) => a.bib.localeCompare(b.bib, undefined, { numeric: true }))
      .slice(0, 40);
  }, [runners, q]);
  return (
    <div style={{ height: '100%', background: C.bg, fontFamily: C.font, display: 'flex', flexDirection: 'column' }}>
      <div style={{ padding: '40px 20px 14px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
          <BackBtn onClick={onBack} inline/>
          <Brand/>
        </div>
        <div style={{ fontSize: 21, fontWeight: 800, color: C.text }}>เพิ่มเพื่อนที่ติดตาม</div>
        <div style={{ fontSize: 12.5, color: C.muted, marginTop: 4 }}>กด ❤ เพื่อเพิ่ม/ลบจากรายชื่อในแท็บ Friends · ค้นหาด้วยชื่อหรือเลข BIB</div>
      </div>
      <div style={{ padding: '0 18px 10px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '11px 13px', background: '#fff', border: `1px solid ${C.border}`, borderRadius: 10, boxShadow: '0 1px 3px rgba(31,42,28,0.08)' }}>
          <span style={{ fontSize: 13, color: C.mute2 }}>🔍</span>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="ชื่อ หรือ BIB" style={{ border: 'none', outline: 'none', fontSize: 13, flex: 1, fontFamily: C.font, background: 'transparent' }}/>
        </div>
      </div>
      <PullToRefresh onRefresh={() => window.runnerStore && window.runnerStore.refresh()}
        style={{ flex: 1, minHeight: 0, padding: '0 18px 18px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {filtered.length === 0 && <EmptyState icon={runners.length === 0 ? '🏃' : '🔍'} text={runners.length === 0 ? 'ยังไม่มีใครลงทะเบียนงานนี้' : 'ไม่พบนักวิ่งที่ค้นหา'}/>}
        {filtered.map(r => {
          const fav = favBibs.includes(r.bib);
          return (
            <div key={r.bib} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 12, background: '#fff', border: `1px solid ${C.border}`, borderRadius: 12, boxShadow: '0 1px 3px rgba(31,42,28,0.08)' }}>
              <AvatarCircle size={36} photo={r.avatarPhoto} initial={r.nickname[0]}/>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 600 }}>{r.nickname}</div>
                <div style={{ fontFamily: C.mono, fontSize: 10.5, color: C.muted }}>bib {r.bib} · {r.distance}</div>
              </div>
              <span onClick={() => onToggle(r.bib)} style={{ fontSize: 20, cursor: 'pointer', color: fav ? '#e0453e' : C.mute2, lineHeight: 1 }}>{fav ? '♥' : '♡'}</span>
            </div>
          );
        })}
      </PullToRefresh>
    </div>
  );
}

// ── Screen: Registration ─────────────────────────────────────────────────
function RegisterScreen({ event, profile, onDone, onBack }) {
  // `d.open` (Admin's per-distance "เปิด/ปิดรับสมัคร" toggle, also flipped
  // automatically when a distance's quota fills — see admin-app.jsx) used
  // to be stored but never actually checked here, so closing one distance
  // did nothing: every distance stayed pickable and registrable regardless.
  const rawDistances = (event && event.distances && event.distances.length) ? event.distances : ['11K', '22K', '29K'].map(label => ({ label, open: true }));
  // A distance's own cutoff time passing is a second, independent reason
  // registration should close — reported directly: a distance whose race
  // had already started (well past its cutoff) still accepted new
  // registrations, because until now the only thing that ever closed a
  // distance was Admin's manual "เปิด/ปิดรับสมัคร" toggle or the regCloseISO
  // date. Neither of those tracks the actual race clock, so nothing here
  // stopped someone "registering" for a distance that's already running or
  // finished. Anchored on cpTimes.finish (the same field results/DNF use as
  // "cutoff"), not cpTimes.start — a real runner's own QR check-in can lag
  // well past their actual start time (late scan, spotty signal), and that
  // lateness must never itself look like "too late to register."
  const distances = rawDistances.map(d => {
    if (d.open === false) return d;
    const startAt = event && event.raceDateISO && window.eventStatus
      ? window.eventStatus.combineDateTime(event.raceDateISO, d.cpTimes && d.cpTimes.start)
      : null;
    const cutoffAt = event && event.raceDateISO && window.eventStatus
      ? window.eventStatus.combineDateTime(event.raceDateISO, d.cpTimes && d.cpTimes.finish, startAt || undefined)
      : null;
    return cutoffAt && Date.now() >= cutoffAt.getTime() ? { ...d, open: false } : d;
  });
  const distLabels = distances.map(d => d.label);
  const firstOpen = distances.find(d => d.open !== false);
  // Pre-fill from the runner's existing profile (Profile screen) so someone
  // who already filled this in once doesn't have to retype it per event —
  // only the distance is genuinely event-specific and starts unset.
  const [nick, setNick] = uS((profile && (profile.nickname || profile.name)) || '');
  const [phone, setPhone] = uS((profile && profile.phone) || '');
  const [dist, setDist] = uS((firstOpen || distances[0]).label);
  const [gender, setGender] = uS((profile && profile.gender) || 'm');
  const [emg, setEmg] = uS((profile && profile.emgPhone) || '');
  const selectedDist = distances.find(d => d.label === dist);
  // Phone used to be required here too — same Apple review feedback as
  // ProfileScreen's canSubmit (guideline 5.1.1(v)): a user's own phone
  // number isn't actually necessary to register and start tracking.
  const canSubmit = nick.trim() && selectedDist && selectedDist.open !== false;
  const [submitting, setSubmitting] = uS(false);
  // A ref, not just the `submitting` state — two taps landing in the same
  // event-loop tick (a real double-tap, or a stray duplicate touch/click
  // pair some devices fire) would both still read the pre-update `false`
  // from state before either setSubmitting(true) commits, registering the
  // same person twice under two different bibs. The ref updates
  // synchronously, so the second tap is blocked immediately regardless of
  // when React gets around to re-rendering.
  const submittedRef = uR(false);
  function submit() {
    if (submittedRef.current) return;
    submittedRef.current = true;
    setSubmitting(true);
    onDone({ nick, phone, dist, gender, emg });
  }
  return (
    <div style={{ height: '100%', background: C.bg2, fontFamily: C.font, display: 'flex', flexDirection: 'column', position: 'relative' }}>
      <div style={{ padding: '40px 24px 18px', background: C.brand, color: '#fff' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
          <BackBtn onClick={onBack} dark inline/>
          <Logo size={24}/><span style={{ fontSize: 12.5, fontWeight: 700 }}>{(event && event.name) || 'Rayong Trail'}</span>
        </div>
        <Kicker><span style={{ color: 'rgba(255,255,255,0.65)' }}>ลงทะเบียน</span></Kicker>
        <div style={{ fontSize: 22, fontWeight: 800, marginTop: 8 }}>สวัสดี! กรอกข้อมูลก่อนเริ่มวิ่ง</div>
        <div style={{ fontSize: 12.5, color: 'rgba(255,255,255,0.8)', marginTop: 6 }}>ใช้ครั้งเดียว · ระบบผูกเบอร์โทรกับอุปกรณ์นี้ให้อัตโนมัติ</div>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Field label="ชื่อเล่น"><input value={nick} onChange={e => setNick(e.target.value)} placeholder="เช่น ธีระ" style={fieldStyle()}/></Field>
        <Field label="เบอร์โทร"><input value={phone} onChange={e => setPhone(e.target.value)} placeholder="08X-XXX-XXXX" style={{ ...fieldStyle(), fontFamily: C.mono }}/></Field>
        <Field label="ระยะที่ลงวิ่ง">
          <div style={{ display: 'grid', gridTemplateColumns: `repeat(${distLabels.length}, 1fr)`, gap: 6 }}>
            {distances.map(d => {
              const closed = d.open === false;
              return (
                <div key={d.label} onClick={() => !closed && setDist(d.label)} style={{ padding: 12, textAlign: 'center', borderRadius: 10, fontWeight: 600,
                  cursor: closed ? 'not-allowed' : 'pointer', opacity: closed ? 0.5 : 1,
                  background: dist === d.label && !closed ? C.brand : '#fff', color: dist === d.label && !closed ? '#fff' : C.text,
                  border: `1px solid ${dist === d.label && !closed ? C.brand : '#bdb6a4'}` }}>
                  {d.label}
                  {closed && <div style={{ fontSize: 9, fontWeight: 600, marginTop: 2 }}>ปิดรับสมัคร</div>}
                </div>
              );
            })}
          </div>
        </Field>
        {selectedDist && selectedDist.open === false && (
          <div style={{ fontSize: 11.5, color: '#9b1c10' }}>ระยะ {dist} ปิดรับสมัครแล้ว กรุณาเลือกระยะอื่น</div>
        )}
        <Field label="เพศ (ใช้จัดอันดับแยกชาย/หญิง)">
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            {[['m', 'ชาย'], ['f', 'หญิง']].map(([v, l]) => (
              <div key={v} onClick={() => setGender(v)} style={{ padding: 12, textAlign: 'center', borderRadius: 10, fontWeight: 600, cursor: 'pointer',
                background: gender === v ? C.brand : '#fff', color: gender === v ? '#fff' : C.text, border: `1px solid ${gender === v ? C.brand : '#bdb6a4'}` }}>{l}</div>
            ))}
          </div>
        </Field>
        <Field label="เบอร์ติดต่อฉุกเฉิน (ไม่บังคับ)">
          <input value={emg} onChange={e => setEmg(e.target.value)} placeholder="คนใกล้ตัว · กรณีจำเป็น" style={{ ...fieldStyle(), fontFamily: C.mono }}/>
          <div style={{ fontSize: 11, color: C.muted, marginTop: 4 }}>กรุณาแจ้งให้บุคคลนี้ทราบและยินยอมก่อนกรอกข้อมูลของเขา/เธอ</div>
          {/* The name for this phone number only ever gets asked once, in
              the full Profile screen (see ProfileScreen) — this form just
              reuses whatever's already there. Showing the number alone
              with no name attached read as "whose number is this, mine or
              theirs?" — this line answers that without turning this quick
              form into a second place to edit it. */}
          {emg && (profile && profile.emgName
            ? <div style={{ fontSize: 11.5, color: C.muted, marginTop: 4 }}>ผู้ติดต่อ: {profile.emgName}</div>
            : <div style={{ fontSize: 11.5, color: '#7c4a03', marginTop: 4 }}>⚠ ยังไม่ได้ระบุชื่อผู้ติดต่อ — เพิ่มได้ที่หน้าโปรไฟล์</div>)}
        </Field>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginTop: 4 }}>
          <input type="checkbox" defaultChecked style={{ marginTop: 2 }}/>
          <span style={{ fontSize: 11.5, color: C.muted, lineHeight: 1.5 }}>ยินยอมให้ระบบเก็บพิกัด GPS ระหว่างแข่งเพื่อความปลอดภัย · ลบทิ้งหลังจบงาน 7 วัน</span>
        </label>
        <Btn style={{ marginTop: 8 }} disabled={!canSubmit || submitting} onClick={submit}>{submitting ? 'กำลังลงทะเบียน...' : 'ยืนยันลงทะเบียน →'}</Btn>
      </div>
    </div>
  );
}
function RegisterSuccessScreen({ dist, onContinue }) {
  return (
    <div style={{ height: '100%', background: C.bg2, fontFamily: C.font, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 32, textAlign: 'center', gap: 14 }}>
      <div style={{ width: 68, height: 68, borderRadius: 999, background: `linear-gradient(135deg,${C.brandLt},${C.brandDk})`, display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 8px 22px -6px rgba(26,74,55,0.55)', fontSize: 30, color: '#fff' }}>✓</div>
      <div style={{ fontSize: 20, fontWeight: 800, color: C.brandDk }}>ลงทะเบียนสำเร็จ</div>
      <div style={{ fontSize: 13, color: C.muted, lineHeight: 1.6 }}>ระยะ {dist} · เตรียมพร้อมสำหรับวันแข่ง<br/>ระบบผูกข้อมูลกับอุปกรณ์นี้ให้แล้ว</div>
      <Btn onClick={onContinue} style={{ marginTop: 8 }}>ถัดไป →</Btn>
    </div>
  );
}
function BackBtn({ onClick, dark, inline }) {
  const stroke = dark ? '#fff' : C.text;
  return (
    <div onClick={onClick} style={{ ...(inline ? { flexShrink: 0 } : { position: 'absolute', top: 40, left: 18, zIndex: 5 }),
      width: 32, height: 32, borderRadius: 10, border: `1.6px solid ${dark ? 'rgba(255,255,255,0.55)' : '#bdb6a4'}`,
      background: dark ? 'rgba(255,255,255,0.08)' : '#fff',
      display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
        <path d="M15 5L8 12L15 19" stroke={stroke} strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round"/>
      </svg>
    </div>
  );
}
// Standard 4-color Google "G" mark, per Google's Sign in with Google
// branding guidelines — replaces what used to be a plain "G" text glyph.
function GoogleLogo({ size = 18 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" style={{ flexShrink: 0 }}>
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.9-2.26 5.36-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
    </svg>
  );
}
// Standard Apple logo glyph, white — for the black "Sign in with Apple"
// button, matching Apple's Human Interface Guidelines for third-party
// implementations of the button (white mark on solid black).
function AppleLogo({ size = 18 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" style={{ flexShrink: 0 }} fill="#fff">
      <path d="M16.365 1.43c0 1.14-.416 2.06-1.25 2.87-.94.9-2.02 1.42-3.16 1.32-.03-1.09.44-2.09 1.25-2.89.83-.85 2.15-1.44 3.16-1.3z M20.85 17.28c-.36.83-.55 1.2-1.03 1.94-.66 1.02-1.6 2.29-2.76 2.3-1.03.01-1.3-.67-2.7-.66-1.4.01-1.7.67-2.73.66-1.16-.01-2.05-1.16-2.71-2.18-1.85-2.85-2.05-6.19-.9-7.96.81-1.25 2.1-1.98 3.3-1.98 1.23 0 2 .68 3.02.68.99 0 1.6-.68 3.02-.68 1.06 0 2.18.58 2.99 1.58-2.62 1.44-2.2 5.18.7 6.3z"/>
    </svg>
  );
}
function PersonIcon({ size = 38, onClick, photo }) {
  const iconSize = Math.round(size * 0.52);
  if (photo) {
    return (
      <div onClick={onClick} style={{ width: size, height: size, borderRadius: 999, overflow: 'hidden',
        border: `1.8px solid ${C.text}`, flexShrink: 0, cursor: onClick ? 'pointer' : 'default' }}>
        <img src={photo} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}/>
      </div>
    );
  }
  return (
    <div onClick={onClick} style={{ width: size, height: size, borderRadius: 999, background: '#fff',
      border: `1.8px solid ${C.text}`, display: 'flex', alignItems: 'center', justifyContent: 'center',
      flexShrink: 0, cursor: onClick ? 'pointer' : 'default' }}>
      <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none">
        <circle cx="12" cy="8" r="3.6" stroke={C.text} strokeWidth="2"/>
        <path d="M4.5 20c0-4.1 3.36-6.5 7.5-6.5s7.5 2.4 7.5 6.5" stroke={C.text} strokeWidth="2" strokeLinecap="round"/>
      </svg>
    </div>
  );
}
// Same initial-letter circle used across the friends/roster lists (add
// friend, friends tab, friend detail) — shows the runner's own avatar photo
// once they've set one instead of just a colored initial forever.
function AvatarCircle({ size = 36, photo, initial, fontSize = 14, status }) {
  // status: 'running' | 'finished' | undefined — small overlay badge in the
  // LiveTrail style, bottom-right corner of the circle.
  const badge = status ? (
    <div style={{ position: 'absolute', right: -1, bottom: -1, width: Math.max(14, size * 0.42), height: Math.max(14, size * 0.42),
      borderRadius: 999, background: status === 'finished' ? C.brandDk : '#f59e0b', border: '1.5px solid #fff',
      display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: Math.max(8, size * 0.24), lineHeight: 1 }}>
      {status === 'finished' ? '🏁' : '🏃'}
    </div>
  ) : null;
  if (photo) {
    return <div style={{ position: 'relative', width: size, height: size, flexShrink: 0 }}>
      <div style={{ width: size, height: size, borderRadius: 999, overflow: 'hidden' }}>
        <img src={photo} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}/>
      </div>
      {badge}
    </div>;
  }
  return <div style={{ position: 'relative', width: size, height: size, flexShrink: 0 }}>
    <div style={{ width: size, height: size, borderRadius: 999, background: C.orange, color: '#fff',
      display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize, fontWeight: 600 }}>{initial}</div>
    {badge}
  </div>;
}
function HomeIcon({ size = 19, dark, active }) {
  const stroke = active ? '#fff' : (dark ? '#fff' : C.muted);
  return (
    <div style={{ width: size + 13, height: size + 13, borderRadius: 10,
      border: active ? 'none' : `1.8px solid ${dark ? 'rgba(255,255,255,0.6)' : '#a8b1a3'}`,
      background: active ? `linear-gradient(135deg,${C.brandLt},${C.brandDk})` : 'transparent',
      boxShadow: active ? '0 3px 8px -2px rgba(26,74,55,0.55)' : 'none',
      display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <path d="M4 11.5L12 4l8 7.5" stroke={stroke} strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round"/>
        <path d="M6 10v9h4v-5.5h4V19h4v-9" stroke={stroke} strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round"/>
      </svg>
    </div>
  );
}
// Bottom tab bar icons — line-drawn to match HomeIcon/BackBtn/PersonIcon's
// style instead of raw emoji, which render inconsistently across
// OS/browsers and read as less deliberate than the rest of the icon set.
// stroke="currentColor" so each just inherits the tab's active/inactive
// color from its wrapping element, same as the label text under it.
function TrackIcon({ size = 19 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="2"/>
      <path d="M12 7.5V12l3.2 2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
      <path d="M9.5 2.5h5" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
    </svg>
  );
}
function RouteIcon({ size = 19 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <circle cx="5.5" cy="6" r="2.3" stroke="currentColor" strokeWidth="2"/>
      <circle cx="18.5" cy="18" r="2.3" stroke="currentColor" strokeWidth="2"/>
      <path d="M6.5 8.3C7.5 12 10 11 12 13s2 5.7 4.3 5.7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" fill="none"/>
    </svg>
  );
}
function RankingIcon({ size = 19 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <path d="M7 4h10v5a5 5 0 0 1-10 0V4Z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round"/>
      <path d="M7 5.5H4.5A1.5 1.5 0 0 0 3 7v.5A3.5 3.5 0 0 0 6.5 11" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/>
      <path d="M17 5.5h2.5A1.5 1.5 0 0 1 21 7v.5A3.5 3.5 0 0 1 17.5 11" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/>
      <path d="M12 14v3.5M9 20.5h6M9.8 17.5h4.4l.6 3H9.2l.6-3Z" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
    </svg>
  );
}
function FriendsIcon({ size = 19 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <circle cx="9" cy="8.5" r="3" stroke="currentColor" strokeWidth="2"/>
      <path d="M3.5 19c0-3.3 2.5-5.3 5.5-5.3s5.5 2 5.5 5.3" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
      <circle cx="16.5" cy="9.3" r="2.4" stroke="currentColor" strokeWidth="1.8"/>
      <path d="M15.3 13.3c2.6.2 4.7 2 4.7 5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/>
    </svg>
  );
}
function CameraIcon({ size = 17, color = '#fff' }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2l1-2h7l1 2h2A1.5 1.5 0 0 1 20 8.5v9A1.5 1.5 0 0 1 18.5 19h-13A1.5 1.5 0 0 1 4 17.5v-9Z" stroke={color} strokeWidth="1.9" strokeLinejoin="round"/>
      <circle cx="12" cy="12.5" r="3.4" stroke={color} strokeWidth="1.9"/>
    </svg>
  );
}
function FlagIcon({ size = 17, color = '#9b1c10' }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <path d="M6 21V4" stroke={color} strokeWidth="2" strokeLinecap="round"/>
      <path d="M6 4.5c2-1.2 4-1.2 6 0s4 1.2 6 0v8c-2 1.2-4 1.2-6 0s-4-1.2-6 0v-8Z" stroke={color} strokeWidth="1.9" strokeLinejoin="round"/>
    </svg>
  );
}
// A plain line of grey text ("ยังไม่มีเพื่อนที่ favourite") reads as
// inert/dead-end rather than "nothing here yet, that's fine" — a big
// icon above it (still just an emoji, no new asset/image dependency to
// keep in sync) softens that into a proper empty state.
function EmptyState({ icon, text, sub, style }) {
  return (
    <div style={{ textAlign: 'center', color: C.muted, fontSize: 13, padding: 30, ...style }}>
      <div style={{ fontSize: 34, marginBottom: 8, opacity: 0.7 }}>{icon}</div>
      <div>{text}</div>
      {sub && <div style={{ fontSize: 11.5, marginTop: 4, opacity: 0.8 }}>{sub}</div>}
    </div>
  );
}
// A plain blank gap while data syncs from Firestore reads as the page
// having frozen/failed, not "still loading" — a shimmering placeholder
// shaped like the real content coming answers that instead. Uses a CSS
// animation (trtShimmer, injected once by MobileApp below) instead of a
// spinner so it reads as "content is forming" rather than "please wait".
function SkeletonBox({ width = '100%', height = 14, radius = 6, style }) {
  return <div style={{ width, height, borderRadius: radius,
    background: `linear-gradient(90deg, ${C.border} 25%, #efe9dc 37%, ${C.border} 63%)`,
    backgroundSize: '400px 100%', animation: 'trtShimmer 1.4s ease infinite', ...style }}/>;
}
function SkeletonCard() {
  return (
    <div style={{ display: 'flex', gap: 12, alignItems: 'center', padding: 14, background: '#fff', border: `1px solid ${C.border}`, borderRadius: 14 }}>
      <SkeletonBox width={46} height={46} radius={12}/>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <SkeletonBox width="70%" height={13}/>
        <SkeletonBox width="45%" height={10}/>
      </div>
    </div>
  );
}
// Pulling down from the top of a scrolled-to-top list to refresh it is a
// gesture people already know from every other mobile app — data here is
// already kept live by Firestore listeners, so onRefresh is really just a
// visible "yes, this is current" confirmation rather than a real re-fetch,
// but the gesture itself is still worth having for that reassurance.
// Deliberately not wired into anything with its own touch/pointer
// handling (the map, ElevationSvg's pinch-zoom) — a second competing
// touch handler on the same element would fight the first, not stack.
function PullToRefresh({ onRefresh, children, style }) {
  const scrollRef = uR(null);
  const startY = uR(null);
  const [pull, setPull] = uS(0);
  const [refreshing, setRefreshing] = uS(false);
  const THRESHOLD = 60;
  function onTouchStart(e) {
    startY.current = (scrollRef.current && scrollRef.current.scrollTop <= 0 && !refreshing) ? e.touches[0].clientY : null;
  }
  function onTouchMove(e) {
    if (startY.current == null) return;
    const dy = e.touches[0].clientY - startY.current;
    if (dy <= 0) { setPull(0); return; }
    setPull(Math.min(dy * 0.5, 90));
  }
  function onTouchEnd() {
    if (startY.current == null) return;
    startY.current = null;
    if (pull >= THRESHOLD) {
      setRefreshing(true);
      Promise.resolve().then(onRefresh).catch(() => {}).finally(() => {
        setTimeout(() => { setRefreshing(false); setPull(0); }, 450);
      });
    } else {
      setPull(0);
    }
  }
  const indicatorH = refreshing ? 42 : pull;
  return (
    <div ref={scrollRef} onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd}
      style={{ ...style, overflow: 'auto', position: 'relative' }}>
      <div style={{ height: indicatorH, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
        transition: refreshing ? 'height 0.2s ease' : 'none', overflow: 'hidden' }}>
        <div style={{ width: 18, height: 18, borderRadius: 999, border: `2.5px solid ${C.border}`, borderTopColor: C.brand,
          opacity: Math.min(1, pull / THRESHOLD) || (refreshing ? 1 : 0),
          animation: (refreshing || pull >= THRESHOLD) ? 'trtPullSpin 0.6s linear infinite' : 'none' }}/>
      </div>
      {children}
    </div>
  );
}
// Captured at module scope, not inside InstallPrompt's own component state
// — the banner unmounts once dismissed (see LS_INSTALL_DISMISSED_KEY
// below), and a browser only ever fires beforeinstallprompt once early in
// the page's life, not again on demand. Capturing it here means it's still
// available later for a manual re-trigger (ProfileScreen's "ติดตั้งแอพ"
// row) even after the banner itself is long gone, instead of the one real
// install trigger this page ever gets being thrown away with it.
let capturedInstallPrompt = null;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  capturedInstallPrompt = e;
  // The event can fire after InstallPrompt has already mounted and read
  // capturedInstallPrompt as null — a plain module variable doesn't retrigger
  // a re-render on its own, so nudge any currently-mounted instance to
  // re-check it.
  window.dispatchEvent(new Event('trt:installprompt-captured'));
});
// Dismissible "add to home screen" banner — skipped entirely inside the
// native Capacitor app (there's no browser tab to add) and once already
// running installed/standalone (display-mode: standalone covers Android/
// desktop Chrome installs; navigator.standalone is Safari's own older,
// non-standard equivalent for iOS). Android/Chrome fire a real
// `beforeinstallprompt` event this can hook a one-tap install button to;
// iOS Safari never fires that event at all (Apple's own long-standing
// platform limitation — there is no programmatic install trigger there),
// so the only thing possible on iOS is instructing the person through the
// manual Share-sheet steps themselves.
const LS_INSTALL_DISMISSED_KEY = 'trt.installPromptDismissed';
function isInstallable() {
  const isNative = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  const isStandalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  return !isNative && !isStandalone;
}
function InstallPrompt() {
  // Seeded from the module-level capture (set by the beforeinstallprompt
  // listener above, which can fire before or after this mounts), and
  // re-synced whenever that listener signals a fresh capture — a plain
  // read of the module variable wouldn't by itself trigger a re-render.
  const [deferredPrompt, setDeferredPrompt] = uS(() => capturedInstallPrompt);
  uE(() => {
    const onCaptured = () => setDeferredPrompt(capturedInstallPrompt);
    window.addEventListener('trt:installprompt-captured', onCaptured);
    return () => window.removeEventListener('trt:installprompt-captured', onCaptured);
  }, []);
  const [dismissed, setDismissed] = uS(() => { try { return localStorage.getItem(LS_INSTALL_DISMISSED_KEY) === '1'; } catch (_) { return false; } });
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) && !window.MSStream;
  function dismiss() {
    setDismissed(true);
    try { localStorage.setItem(LS_INSTALL_DISMISSED_KEY, '1'); } catch (_) {}
  }
  if (!isInstallable() || dismissed) return null;
  if (!deferredPrompt && !isIOS) return null; // Android/Chrome before the event fires yet, or an unsupported desktop browser — nothing installable to offer
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '0 18px 10px', padding: '11px 13px',
      background: '#fff', border: `1px solid ${C.border}`, borderRadius: 12, boxShadow: '0 1px 3px rgba(31,42,28,0.08)' }}>
      <div style={{ fontSize: 22, flexShrink: 0 }}>📲</div>
      <div style={{ flex: 1, fontSize: 11.5, color: C.text, lineHeight: 1.5 }}>
        {isIOS
          ? <>เพิ่มไปหน้าจอโฮมเพื่อเปิดแอพได้เร็วขึ้น — กด <b>แชร์</b> ⬆️ ด้านล่างจอ แล้วเลือก <b>"เพิ่มไปยังหน้าจอโฮม"</b></>
          : <>เพิ่มไปหน้าจอโฮมเพื่อเปิดแอพได้เร็วขึ้นเหมือนแอพจริง</>}
      </div>
      {!isIOS && deferredPrompt && (
        <button onClick={() => { deferredPrompt.prompt(); capturedInstallPrompt = null; setDeferredPrompt(null); }} style={{ flexShrink: 0, padding: '7px 12px', background: C.brand, color: '#fff',
          border: 'none', borderRadius: 8, fontFamily: C.mono, fontSize: 10.5, fontWeight: 700, cursor: 'pointer' }}>ติดตั้ง</button>
      )}
      <span onClick={dismiss} style={{ flexShrink: 0, cursor: 'pointer', fontSize: 16, color: C.muted, padding: 2 }}>×</span>
    </div>
  );
}
function Field({ label, children, required }) {
  return <div><div style={{ fontFamily: C.mono, fontSize: 9.5, letterSpacing: '0.08em', textTransform: 'uppercase', color: C.muted, marginBottom: 5 }}>{label}{required && <span style={{ color: '#9b1c10' }}> *จำเป็น</span>}</div>{children}</div>;
}
function fieldStyle(readOnly) { return { width: '100%', padding: '12px 14px', background: readOnly ? '#f4f1e8' : '#fff', color: readOnly ? C.muted : C.text, border: '1px solid #bdb6a4', borderRadius: 10, fontSize: 14, outline: 'none', fontFamily: C.font, boxSizing: 'border-box' }; }

// ── Screen: GPS permission ────────────────────────────────────────────────
function GpsPermissionScreen({ onAllow, onBack }) {
  return (
    <div style={{ height: '100%', background: C.bg2, fontFamily: C.font, display: 'flex', flexDirection: 'column', padding: '28px 24px 30px', position: 'relative' }}>
      <BackBtn onClick={onBack}/>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', textAlign: 'center', gap: 16 }}>
        <div style={{ width: 64, height: 64, borderRadius: 999, background: 'oklch(0.94 0.06 145)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 28 }}>📍</div>
        <div style={{ fontSize: 19, fontWeight: 600, color: C.text }}>อนุญาตแชร์ตำแหน่งระหว่างวิ่ง</div>
        <div style={{ fontSize: 13, color: C.muted, lineHeight: 1.6, maxWidth: 280 }}>
          จำเป็นสำหรับการเข้าร่วมแข่งขัน — ทีมงานต้องเห็นตำแหน่งของคุณบนแผนที่ตลอดการแข่ง เพื่อช่วยเหลือได้ทันเวลาหากเกิดเหตุฉุกเฉิน · เวลาทางการยังคงยืนยันด้วย QR ที่จุดพักเหมือนเดิม
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <Btn onClick={onAllow}>ดำเนินการต่อ</Btn>
        <div style={{ textAlign: 'center', fontFamily: C.mono, fontSize: 10, color: '#a8a396' }}>ต้องอนุญาตเพื่อเข้าร่วมการแข่งขัน</div>
      </div>
    </div>
  );
}

// ── Screen: Pre-race waiting + QR scan (simulated) ───────────────────────
function PreRaceScreen({ event, dist, onScan, onBack, onPreview, onCancel }) {
  const de = event && (event.distances || []).find(d => d.label === dist);
  const startClock = de && de.cpTimes && de.cpTimes.start;
  const startAt = uM(() => (event && startClock && window.eventStatus ? window.eventStatus.combineDateTime(event.raceDateISO, startClock) : null), [event, startClock]);
  const [secs, setSecs] = uS(() => (startAt ? Math.round((startAt.getTime() - Date.now()) / 1000) : null));
  uE(() => {
    if (!startAt) return;
    const id = setInterval(() => setSecs(Math.round((startAt.getTime() - Date.now()) / 1000)), 1000);
    return () => clearInterval(id);
  }, [startAt]);
  const remaining = Math.max(0, secs || 0);
  const d = Math.floor(remaining / 86400);
  const h = String(Math.floor((remaining % 86400) / 3600)).padStart(2, '0');
  const m = String(Math.floor((remaining % 3600) / 60)).padStart(2, '0');
  const s = String(remaining % 60).padStart(2, '0');
  return (
    <div style={{ height: '100%', background: `linear-gradient(180deg,${C.brandDk} 0%,#152f24 100%)`, color: '#fff', fontFamily: C.font, display: 'flex', flexDirection: 'column', padding: '40px 24px 30px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
        <BackBtn onClick={onBack} dark inline/>
        <Logo size={24}/><span style={{ fontSize: 12.5, fontWeight: 700 }}>{(event && event.name) || 'Rayong Trail'}</span>
      </div>
      <Kicker><span style={{ color: 'rgba(255,255,255,0.65)' }}>WAVE {dist}</span></Kicker>
      <div style={{ fontSize: 20, fontWeight: 600, marginTop: 8 }}>รอเวลาปล่อยตัว</div>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
        {secs === null
          ? <div style={{ fontFamily: C.mono, fontSize: 15, color: 'rgba(255,255,255,0.7)' }}>ยังไม่มีเวลาปล่อยตัวของระยะนี้ — สแกน QR ได้เลยเมื่อกรรมการปล่อยตัว</div>
          : <div style={{ fontFamily: C.mono, fontSize: d > 0 ? 32 : 44, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{d > 0 ? `${d} วัน ${h}:${m}:${s}` : `${h}:${m}:${s}`}</div>}
        {startClock && <div style={{ fontFamily: C.mono, fontSize: 11, color: 'rgba(255,255,255,0.6)' }}>ปล่อยตัวเวลา {startClock} น.</div>}
      </div>
      <div style={{ background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.15)', borderRadius: 12, padding: '12px 14px', marginBottom: 16, fontSize: 12, lineHeight: 1.6, color: 'rgba(255,255,255,0.85)' }}>
        GPS จะเริ่มบันทึกตำแหน่งทันทีที่คุณสแกน QR ที่จุดสตาร์ท — ไม่ใช่ตอนนี้ · ประหยัดแบตระหว่างรอ
      </div>
      <Btn variant="white" onClick={onScan}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}><CameraIcon size={16} color={C.text}/> สแกน QR ที่จุดสตาร์ท · เริ่ม Track</span>
      </Btn>
      {onPreview && (
        <Btn variant="ghost" onClick={onPreview} style={{ marginTop: 10, borderColor: 'rgba(255,255,255,0.35)', color: 'rgba(255,255,255,0.85)' }}>
          🗺 เปิด Track / Route / Ranking
        </Btn>
      )}
      {onCancel && (
        <Btn variant="ghost" onClick={onCancel} style={{ marginTop: 10, borderColor: 'rgba(220,100,90,0.55)', color: '#f5a99f' }}>
          ✕ ยกเลิกการลงทะเบียน
        </Btn>
      )}
    </div>
  );
}

// Reminder to actually finish enabling background location — the native
// plugin already requests "Always" up front (see gps-tracker.js), but iOS
// only offers "Allow Once"/"Allow While Using App" in that very first
// dialog. The real upgrade to "Always" only happens if the runner
// separately visits Settings themselves; iOS's own follow-up prompt for
// this is timed by on-device heuristics and can easily never appear
// usefully during a multi-hour race with the phone in a pocket, screen
// off. A runner stuck on "While Using App" only gets GPS/auto check-in
// while the app happens to be in the foreground — this is what actually
// happened on a real race: nearly everyone finished for real, but the app
// only caught a handful of checkpoints for most of them. Dismissal is
// remembered per device (same pattern as LS_INSTALL_DISMISSED_KEY) so this
// doesn't nag on every app open once someone's actually fixed it.
const LS_ALWAYS_LOCATION_DISMISSED_KEY = 'trt.alwaysLocationDismissed';
function AlwaysLocationBanner() {
  const [dismissed, setDismissed] = uS(() => { try { return localStorage.getItem(LS_ALWAYS_LOCATION_DISMISSED_KEY) === '1'; } catch (_) { return false; } });
  const isNative = !!(window.trtGpsTracker && window.trtGpsTracker.isNative && window.trtGpsTracker.isNative());
  if (!isNative || dismissed) return null;
  function dismiss() {
    setDismissed(true);
    try { localStorage.setItem(LS_ALWAYS_LOCATION_DISMISSED_KEY, '1'); } catch (_) {}
  }
  return (
    <div style={{ padding: 14, background: '#eef6ea', border: `1px solid ${C.brand}`, borderRadius: 12, fontSize: 12.5, color: C.brandDk, lineHeight: 1.6 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
        <span style={{ fontSize: 18, flexShrink: 0 }}>📍</span>
        <div style={{ flex: 1 }}>
          <b>ตรวจสอบสิทธิ์ตำแหน่ง "ตลอดเวลา"</b><br/>
          ไปที่ <b>ตั้งค่า → ความเป็นส่วนตัว → บริการหาตำแหน่งที่ตั้ง → Rayong Trail</b> แล้วเลือก <b>"ตลอดเวลา" (Always)</b> — ถ้าเลือกแค่ "ขณะใช้งาน" ระบบจะไม่เช็คอินจุด CP ให้อัตโนมัติ หรือส่งตำแหน่งให้ทีมงานเห็นตอนปิดหน้าจอ
        </div>
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
        <button onClick={() => window.trtGpsTracker.openSettings && window.trtGpsTracker.openSettings()} style={{ flex: 1, padding: '9px 0', background: C.brand, color: '#fff', border: 'none', borderRadius: 8, fontFamily: C.mono, fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>เปิดการตั้งค่า</button>
        <button onClick={dismiss} style={{ padding: '9px 14px', background: '#fff', color: C.brandDk, border: `1px solid ${C.brand}`, borderRadius: 8, fontFamily: C.mono, fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>เข้าใจแล้ว</button>
      </div>
    </div>
  );
}
function ScanSuccessScreen({ cp, km, onDone }) {
  uE(() => { const t = setTimeout(onDone, 1600); return () => clearTimeout(t); }, []);
  const now = new Date();
  const tstr = now.toTimeString().slice(0, 8);
  return (
    <div style={{ height: '100%', background: C.bg2, fontFamily: C.font, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 32, textAlign: 'center', gap: 14 }}>
      <div style={{ width: 68, height: 68, borderRadius: 999, background: `linear-gradient(135deg,${C.brandLt},${C.brandDk})`, display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 8px 22px -6px rgba(26,74,55,0.55)', fontSize: 30, color: '#fff' }}>✓</div>
      <div style={{ fontSize: 20, fontWeight: 800, color: C.brandDk }}>เช็คอิน {cp} สำเร็จ</div>
      <div style={{ fontFamily: C.mono, fontSize: 11, color: C.muted }}>เวลาที่สแกน {tstr} · กม. {km}</div>
      <div style={{ fontFamily: C.mono, fontSize: 10, color: C.muted, marginTop: 8 }}>กำลังกลับสู่หน้าติดตาม…</div>
    </div>
  );
}

// Reads the device camera and decodes real QR codes with jsQR (loaded via
// CDN in index.html) — no more auto-succeed-after-a-timeout fake scan.
// expectedCode is the exact string Admin's QR generator encoded for this CP
// (`TRT:{eventId}:{cpKey}`); anything else is rejected so a runner can't
// scan the wrong station's QR and skip ahead.
function QrScanScreen({ label, expectedCode, onScanned, onBack }) {
  const videoRef = uR(null);
  const canvasRef = uR(null);
  const rafRef = uR(null);
  const streamRef = uR(null);
  const [error, setError] = uS(null);
  const [mismatch, setMismatch] = uS(false);

  uE(() => {
    let cancelled = false;
    function cleanup() {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      if (streamRef.current) streamRef.current.getTracks().forEach(t => t.stop());
    }
    function tick() {
      const video = videoRef.current, canvas = canvasRef.current;
      if (!video || !canvas || video.readyState !== video.HAVE_ENOUGH_DATA) {
        rafRef.current = requestAnimationFrame(tick);
        return;
      }
      canvas.width = video.videoWidth; canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = window.jsQR && window.jsQR(imageData.data, imageData.width, imageData.height);
      if (code && code.data) {
        if (code.data === expectedCode) { cleanup(); onScanned(); return; }
        setMismatch(true);
        setTimeout(() => setMismatch(false), 1200);
      }
      rafRef.current = requestAnimationFrame(tick);
    }
    (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        if (cancelled) { stream.getTracks().forEach(t => t.stop()); return; }
        streamRef.current = stream;
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
        tick();
      } catch (e) {
        if (!cancelled) setError('เปิดกล้องไม่ได้ · ตรวจสอบสิทธิ์การใช้กล้องของเบราว์เซอร์');
      }
    })();
    return () => { cancelled = true; cleanup(); };
  }, [expectedCode]);

  return (
    <div style={{ height: '100%', background: '#0a0f0c', color: '#fff', fontFamily: C.font, display: 'flex', flexDirection: 'column', position: 'relative', overflow: 'hidden' }}>
      <video ref={videoRef} playsInline muted style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', opacity: error ? 0 : 0.9 }}/>
      <canvas ref={canvasRef} style={{ display: 'none' }}/>
      {onBack && <BackBtn onClick={onBack} dark/>}
      <div style={{ position: 'absolute', top: 40, left: 0, right: 0, textAlign: 'center' }}>
        <Kicker><span style={{ opacity: 0.7 }}>RAYONG TRAIL</span></Kicker>
        <div style={{ fontSize: 17, fontWeight: 700, marginTop: 4 }}>สแกน QR ที่{label}</div>
      </div>
      {!error && (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ width: 200, height: 200, position: 'relative' }}>
            {[['top', 0, 'left', 0], ['top', 0, 'right', 0], ['bottom', 0, 'left', 0], ['bottom', 0, 'right', 0]].map(([vk, vv, hk, hv], i) => (
              <div key={i} style={{ position: 'absolute', [vk]: vv, [hk]: hv, width: 30, height: 30,
                [`border${vk === 'top' ? 'Top' : 'Bottom'}`]: `4px solid ${mismatch ? '#f87171' : '#fff'}`, [`border${hk === 'left' ? 'Left' : 'Right'}`]: `4px solid ${mismatch ? '#f87171' : '#fff'}` }}/>
            ))}
            <div style={{ position: 'absolute', left: 8, right: 8, top: '50%', height: 2, background: 'linear-gradient(90deg,transparent,#4ade80,transparent)' }}/>
          </div>
        </div>
      )}
      {error && (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, padding: '0 32px', textAlign: 'center' }}>
          <div style={{ fontSize: 30 }}>🚫</div>
          <div style={{ fontSize: 13.5 }}>{error}</div>
        </div>
      )}
      <div style={{ padding: '0 24px 40px', textAlign: 'center', fontSize: 13, color: mismatch ? '#f87171' : 'rgba(255,255,255,0.8)' }}>
        {mismatch ? 'QR นี้ไม่ตรงกับจุดนี้ · ลองสแกนป้ายที่ถูกต้อง' : 'ส่อง QR ที่ป้ายให้อยู่ในกรอบ · ระบบจะสแกนอัตโนมัติ'}
      </div>
    </div>
  );
}

// ── Track / Route / Ranking / Friends tabs ───────────────────────────────
// Checkpoint sequence used to be a fixed table keyed by distance label,
// matching one specific course. Now every event carries its own
// `checkpoints` list (see src/admin-app.jsx) — every distance passes
// through start → each checkpoint in order → finish.
function cpSeqFor(event) {
  return ['start', ...((event && event.checkpoints) || []).map(c => c.id), 'finish'];
}
function cpLabelFor(event, cpId) {
  if (cpId === 'start') return 'จุดสตาร์ท';
  if (cpId === 'finish') return 'เส้นชัย';
  const cp = event && (event.checkpoints || []).find(c => c.id === cpId);
  return cp ? cp.label : cpId;
}
function cpKmFor(event, cpId, distLabel) {
  if (cpId === 'start') return 0;
  if (cpId === 'finish') return parseFloat(distLabel) || 0;
  const cp = event && (event.checkpoints || []).find(c => c.id === cpId);
  return cp ? (parseFloat(cp.km) || 0) : 0;
}
// Real-world lat/lon of a checkpoint (nearest recorded course point to its
// km-along-route) — for GPS geofencing (see AppShell's auto-checkin effect
// below), which needs an actual physical point to measure distance to, not
// a position projected onto the course.
function checkpointLatLon(course, km) {
  if (!course || !course.points || !course.points.length) return null;
  let best = course.points[0], bestDiff = Infinity;
  for (const p of course.points) {
    const diff = Math.abs(p[3] - km);
    if (diff < bestDiff) { bestDiff = diff; best = p; }
  }
  return { lat: best[0], lon: best[1] };
}
// 50m — generous enough to fire reliably despite typical trail GPS drift
// (worse under tree canopy) without being so wide it could plausibly
// overlap a neighboring checkpoint.
const AUTO_CHECKIN_RADIUS_KM = 0.05;
// Requiring 2 consecutive fixes inside the radius (not just one) used to
// guard against a single bad fix causing a false check-in — but the
// native watcher's own distanceFilter (50m) only delivers a new fix every
// ~50m of movement, the same order of magnitude as this radius. A runner
// clipping the edge of the geofence (not passing straight through its
// center) commonly gets exactly one fix inside it before the next fix,
// 50m further along the trail, lands back outside — hits resets to 0 and
// the checkpoint never confirms, even though a real fix was seen inside
// the radius (visibly, on Live Monitor) at the time. 1 hit is enough;
// accuracy filtering (shouldAcceptFix) already screens out the kind of
// wildly-off fix this was meant to protect against.
const AUTO_CHECKIN_CONFIRM_HITS = 1;
// Same idea as src/course-geo.js's nearestKmOnTrack (project a lat/lon onto
// the recorded track, return the nearest point's km) but working against
// this app's tuple point shape ([lat, lon, ele, km]) instead of that
// function's {lat, lon, km} object shape — the two course-loading paths
// (useCourse here vs buildEventCoursePaths for Live Monitor) never got
// unified onto one point format.
// A GPS fix always has *some* nearest point on the course, no matter how
// far away it actually is — projecting it onto the elevation/gradient axis
// unconditionally made both look like the runner was on-course even while
// testing from an office kilometers away. distKm (rough — 1° latitude is
// ~111km, plenty precise for a same-ballpark "are they even near the
// course" check) lets callers ignore the projection past a threshold.
function nearestKmForPoint(points, lat, lon, anchorKm) {
  let best = points[0], bestScore = Infinity, bestGeoDistKm = Infinity;
  for (const p of points) {
    const geoDistKm = Math.sqrt((p[0] - lat) ** 2 + (p[1] - lon) ** 2) * 111;
    // On a loop course, two entirely different km ranges (e.g. the outbound
    // and return legs) can pass within meters of each other — picking
    // purely by geographic distance then snaps the "you are here" marker
    // across to the wrong leg whenever the runner is near one of those
    // crossings. Nudging the score toward whichever candidate's km is
    // closest to the runner's last known progress keeps it on the leg it
    // was already on unless the geography genuinely says otherwise.
    const score = geoDistKm + (anchorKm != null ? Math.abs(p[3] - anchorKm) * 0.05 : 0);
    if (score < bestScore) { bestScore = score; best = p; bestGeoDistKm = geoDistKm; }
  }
  return { km: best[3], distKm: bestGeoDistKm };
}
// How far off the recorded course a GPS fix can be before it's treated as
// "not actually near this course" for elevation/gradient purposes, rather
// than snapped to the nearest point regardless of distance. Same distance
// used for the off-route alert below — "close enough to show on the
// elevation graph" and "close enough to not be flagged as off-route" are
// meant to be the same claim.
const ON_COURSE_KM = 0.1;
// How long a runner has to stay outside ON_COURSE_KM before it's a real
// alert instead of one noisy GPS fix.
const OFF_ROUTE_ALERT_MS = 2 * 60 * 1000;
// window.courseGeo's helpers expect {lat,lon,ele,km} object points — this
// app's course.points are [lat,lon,ele,km] tuples, so they can't be reused
// directly here without converting the whole array first. Interpolates the
// elevation at km by reading tuple indices instead.
function eleAtKmForPoints(points, km) {
  const clamped = Math.max(0, Math.min(points[points.length - 1][3], km));
  for (let i = 1; i < points.length; i++) {
    if (points[i][3] >= clamped) {
      const a = points[i - 1], b = points[i];
      const span = b[3] - a[3] || 1;
      const t = (clamped - a[3]) / span;
      return { ele: a[2] + (b[2] - a[2]) * t, km: clamped };
    }
  }
  return { ele: points[points.length - 1][2], km: points[points.length - 1][3] };
}
// Cumulative elevation gain (meters climbed) from the start of the course
// to km — sums every uphill step along the recorded track, same idea as
// courseGeo.cumulativeGainToKm, just reading tuple indices instead.
function gainAtKmForPoints(points, km) {
  if (km <= 0) return 0;
  let gain = 0, prevEle = points[0][2];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if (b[3] > km) {
      if (a[3] <= km) {
        const t = (km - a[3]) / (b[3] - a[3] || 1);
        const partialEle = a[2] + (b[2] - a[2]) * t;
        if (partialEle > prevEle) gain += partialEle - prevEle;
      }
      break;
    }
    if (b[2] > prevEle) gain += b[2] - prevEle;
    prevEle = b[2];
  }
  return Math.round(gain);
}

// Writes the real finish result to the localStorage key certificate.html
// reads (trt.finish.result), so "บันทึกใบประกาศ" always reflects this
// runner's actual checkpoint times/rank instead of the old hardcoded demo
// values the certificate page shipped with.
function saveCertificateResult(session, event, checkins) {
  try {
    const runner = session.runner;
    const startCk = checkins.find(c => c.cp === 'start');
    const finishCk = checkins.find(c => c.cp === 'finish');
    const combine = window.eventStatus && window.eventStatus.combineDateTime;
    const chipStartMs = startCk && combine ? combine(event && event.raceDateISO, startCk.t) : null;
    const finishMs = finishCk && combine ? combine(event && event.raceDateISO, finishCk.t, chipStartMs) : Date.now();
    const chipTimeMs = (chipStartMs && finishMs) ? finishMs - chipStartMs : null;
    // Gun time — elapsed since the event's *official* start, same
    // distinction TrackTab already shows (Chip time above is this
    // runner's own start-scan instead). Needed for the certificate's
    // Gun/Chip stat pair (see certificate.html).
    const distDef = (event && event.distances || []).find(d => d.label === runner.dist);
    const gunMs = distDef && distDef.cpTimes && combine ? combine(event.raceDateISO, distDef.cpTimes.start) : null;
    const gunTimeMs = (gunMs && finishMs) ? finishMs - gunMs : null;

    let rank = null;
    let myRecord = null;
    if (window.runnerStore && event && combine) {
      const rosterRunners = window.runnerStore.listRunners(event.id);
      // By rosterId (this runner's own unique doc id), not bib — bib
      // numbers are assigned client-side (see registerRunner in
      // runner-store.js) and can collide if two registrations race before
      // Firestore sync finishes, so more than one roster entry can share
      // the same bib. Matching on bib alone risked silently picking a
      // *different* runner's (empty) record instead of this one's own.
      myRecord = (runner.rosterId ? rosterRunners.find(r => r.id === runner.rosterId) : null)
        || rosterRunners.find(r => r.bib === runner.bib) || null;
      const times = rosterRunners
        .filter(r => r.distance === runner.dist && (r.checkins || []).some(c => c.cp === 'finish'))
        .map(r => {
          const s = (r.checkins || []).find(c => c.cp === 'start');
          const f = (r.checkins || []).find(c => c.cp === 'finish');
          const sm = s ? combine(event.raceDateISO, s.t) : null;
          const fm = f ? combine(event.raceDateISO, f.t, sm) : null;
          return { bib: r.bib, ms: (sm != null && fm != null) ? fm - sm : Infinity };
        })
        .sort((a, b) => a.ms - b.ms);
      const idx = times.findIndex(x => x.bib === runner.bib);
      if (idx >= 0) rank = idx + 1;
    }

    const data = {
      runner: { name: runner.name, distance_current: runner.dist, distance_original: runner.dist, bib: runner.bib, gender: (myRecord && myRecord.gender) || '' },
      gun_time_ms: gunTimeMs,
      chip_time_ms: chipTimeMs,
      rank,
      finish_at: finishMs,
      distance_km: parseFloat(runner.dist) || 0,
      // Lets certificate.html draw the same elevation-profile chart the
      // Route tab shows, via window.courseGeo.courseJsonForDistance —
      // wasn't stored before, so the certificate had no way to look up
      // which event/course this finish belonged to.
      event_id: event && event.id,
      event_name: event && event.name,
      race_year: event && event.raceDateISO ? event.raceDateISO.slice(0, 4) : '',
    };
    localStorage.setItem('trt.finish.result', JSON.stringify(data));
  } catch (err) { console.warn('[trt] certificate save failed', err); }
}

function TrackTab({ runner, event, onScan, onSos, onDnf, offRoute, onCancelSos }) {
  const prefs = useUnitPrefs();
  const seq = cpSeqFor(event);
  const nextIdx = runner.checkins.length;
  const totalKm = parseFloat(runner.dist) || 29;
  const pct = Math.min(100, (runner.progressKm / totalKm) * 100);
  const finished = runner.checkins.some(c => c.cp === 'finish');

  // Chip time: elapsed since the runner's own start scan, clamped so a
  // scan before the official gun time can't count as an early start —
  // same rule used for official results (see effectiveStartMs in
  // src/live-monitor.jsx and results/index.html). Ticks live so it keeps
  // counting up while the runner is out on course.
  const [, setTick] = uS(0);
  uE(() => { const id = setInterval(() => setTick(t => t + 1), 1000); return () => clearInterval(id); }, []);
  const combine = window.eventStatus && window.eventStatus.combineDateTime;
  const checkins = runner.checkins || [];
  const startCk = checkins.find(c => c.cp === 'start');
  const rawStartMs = startCk && combine ? combine(event && event.raceDateISO, startCk.t) : null;
  const distDef = (event && event.distances || []).find(d => d.label === runner.dist);
  const gunMs = distDef && distDef.cpTimes && combine ? combine(event && event.raceDateISO, distDef.cpTimes.start) : null;
  const startMs = (rawStartMs != null && gunMs != null && rawStartMs < gunMs) ? gunMs : rawStartMs;
  const finishCk = checkins.find(c => c.cp === 'finish');
  const finishMs = finishCk && combine ? combine(event && event.raceDateISO, finishCk.t, startMs) : null;
  // A DNF used to have no "stop point" at all — the clock just kept
  // ticking up forever even though Results/Ranking correctly stopped
  // showing progress the instant DNF was declared, which read as the
  // clock being broken. dnfAt (recorded the moment DNF is confirmed — see
  // the 'dnf' modal in AppShell) freezes it the same way finishMs already
  // freezes a real finish.
  const stopped = finished || runner.dnf;
  const endMs = finishMs != null ? finishMs : (runner.dnf && runner.dnfAt) ? runner.dnfAt : null;
  const totalMs = (startMs != null && endMs != null) ? endMs - startMs : null;
  const elapsedMs = startMs != null && !stopped ? Date.now() - startMs : null;
  // Gun time (from the official start, whether or not this runner's own
  // scan landed before/after it) vs chip time (this runner's own actual
  // scan-to-finish, never clamped) — shown side by side so it's clear
  // which number is which, instead of a single figure that's secretly
  // already gun-clamped.
  const chipTotalMs = (rawStartMs != null && endMs != null) ? endMs - rawStartMs : null;
  const chipElapsedMs = rawStartMs != null && !stopped ? Date.now() - rawStartMs : null;
  const gunTotalMs = (gunMs != null && endMs != null) ? endMs - gunMs : null;
  const gunElapsedMs = gunMs != null && !stopped ? Date.now() - gunMs : null;
  // Cutoff — distDef.cutoff is minutes-from-gun; nothing warned a runner
  // they were closing in on it, or told them clearly once they'd already
  // blown past it while still technically "active" (not yet DNF'd/
  // finished). Only meaningful while still racing — a finisher beat it by
  // definition, and a DNF already has its own banner.
  const cutoffMs = (gunMs != null && distDef && distDef.cutoff) ? gunMs.getTime() + parseFloat(distDef.cutoff) * 60000 : null;
  const msToCutoff = cutoffMs != null && !stopped ? cutoffMs - Date.now() : null;
  const pastCutoff = msToCutoff != null && msToCutoff <= 0;
  const nearCutoff = msToCutoff != null && msToCutoff > 0 && msToCutoff <= 30 * 60000;
  // Negative here means a checkin got stamped onto a date in the future
  // relative to right now — e.g. testing against a real event whose
  // raceDateISO is still a few days out, so every checkin's wall-clock
  // time-of-day combines onto that future date (see eventCheckinMs /
  // combineDateTime). Rendering the raw negative value used to print each
  // h/m/s component with its own separate minus sign (garbage like
  // "-24:-59:-32") instead of a single readable negative duration.
  function fmtElapsed(ms) {
    if (ms == null || !isFinite(ms)) return '—';
    const neg = ms < 0;
    const s = Math.floor(Math.abs(ms) / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return `${neg ? '-' : ''}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  return (
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '16px 18px 20px', display: 'flex', flexDirection: 'column', gap: 14 }}>
      {runner.dnf && (
        <div style={{ padding: 14, background: '#fef2f2', border: '1px solid #f0c9c4', borderRadius: 12, fontSize: 12.5, color: '#9b1c10', lineHeight: 1.6, display: 'flex', alignItems: 'center', gap: 10 }}>
          <FlagIcon size={18}/>
          <div><b>ถอนตัวแล้ว (DNF)</b><br/>ทีมงานรับทราบตำแหน่งล่าสุดของคุณแล้ว · ระบบหยุดติดตาม GPS แล้ว</div>
        </div>
      )}
      {runner.sos && (
        <div style={{ padding: 14, background: '#fef2f2', border: '1px solid #f5b0a8', borderRadius: 12, fontSize: 12.5, color: '#9b1c10', lineHeight: 1.6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 18 }}>🆘</span>
            <div><b>ส่งสัญญาณ SOS แล้ว</b><br/>ทีมงานเห็นตำแหน่งของคุณแล้ว · รอการติดต่อกลับ{runner.sosReason ? ` · เหตุ: ${runner.sosReason}` : ''}</div>
          </div>
          {onCancelSos && (
            <button onClick={onCancelSos} style={{ marginTop: 10, width: '100%', padding: 9, background: '#fff', color: '#9b1c10', border: '1px solid #9b1c10', borderRadius: 10, fontFamily: C.mono, fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>
              ✓ ปลอดภัยแล้ว · ยกเลิก SOS
            </button>
          )}
        </div>
      )}
      {offRoute && (
        <div style={{ padding: 14, background: '#fdf0d6', border: '1px solid #f0d9a0', borderRadius: 12, fontSize: 12.5, color: '#7c4a03', lineHeight: 1.6 }}>
          ⚠ ตำแหน่งของคุณอยู่นอกเส้นทางมาสักพักแล้ว — ลองเช็คเส้นทางในแท็บ Route หรือกด SOS ถ้าต้องการความช่วยเหลือ
        </div>
      )}
      {!finished && !runner.dnf && <AlwaysLocationBanner/>}
      {startMs != null && (
        <div style={{ background: '#fff', border: `1px solid ${C.border}`, borderRadius: 14, padding: 16, boxShadow: '0 1px 3px rgba(31,42,28,0.08)' }}>
          <Kicker>{finished ? 'เวลารวม' : runner.dnf ? 'เวลาก่อนถอนตัว' : 'เวลาที่วิ่งมาแล้ว'}</Kicker>
          <div style={{ fontFamily: C.mono, fontSize: 30, fontWeight: 800, color: C.text, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
            {fmtElapsed(stopped ? totalMs : elapsedMs)}
          </div>
          <div style={{ display: 'flex', gap: 16, marginTop: 8 }}>
            <div style={{ fontFamily: C.mono, fontSize: 11, color: C.muted }}>Gun time: <b style={{ color: C.text }}>{gunMs != null ? fmtElapsed(stopped ? gunTotalMs : gunElapsedMs) : '—'}</b></div>
            <div style={{ fontFamily: C.mono, fontSize: 11, color: C.muted }}>Chip time: <b style={{ color: C.text }}>{fmtElapsed(stopped ? chipTotalMs : chipElapsedMs)}</b></div>
          </div>
        </div>
      )}
      {pastCutoff && (
        <div style={{ padding: 14, background: '#fef2f2', border: '1px solid #f0c9c4', borderRadius: 12, fontSize: 12.5, color: '#9b1c10', lineHeight: 1.6 }}>
          ⏱ <b>เกินเวลา cut-off ของระยะนี้แล้ว</b> — ทีมงานอาจติดต่อเพื่อสอบถามสถานะ หากต้องการถอนตัวกด "แจ้งถอนตัว (DNF)" ด้านล่าง
        </div>
      )}
      {nearCutoff && (
        <div style={{ padding: 14, background: '#fdf0d6', border: '1px solid #f0d9a0', borderRadius: 12, fontSize: 12.5, color: '#7c4a03', lineHeight: 1.6 }}>
          ⚠ ใกล้ถึงเวลา cut-off แล้ว — เหลืออีก {fmtElapsed(msToCutoff)}
        </div>
      )}
      <div style={{ background: '#fff', border: `1px solid ${C.border}`, borderRadius: 14, padding: 16, boxShadow: '0 1px 3px rgba(31,42,28,0.08)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <Kicker>ระยะทาง</Kicker>
          <span style={{ fontFamily: C.mono, fontSize: 11, color: C.muted }}>{fmtDistPref(runner.progressKm, prefs)}/{fmtDistPref(totalKm, prefs)}</span>
        </div>
        <div style={{ height: 8, background: C.bg, borderRadius: 4, marginTop: 8, overflow: 'hidden' }}>
          <div style={{ height: '100%', width: `${pct}%`, background: C.brand }}/>
        </div>
        <div style={{ display: 'flex', gap: 14, marginTop: 14 }}>
          <Stat label="เพซปัจจุบัน" value={runner.pace}/>
          <Stat label="ไต่ระดับสะสม" value={runner.gradient} accent={C.orange}/>
          <Stat label="จุดถัดไป" value={nextIdx < seq.length ? cpLabelFor(event, seq[nextIdx]) : '—'}/>
        </div>
      </div>

      {finished ? (
        // window.open(..., '_blank') used to open certificate.html in a
        // separate browser context (iOS presents it with its own back-
        // arrow/title toolbar) — that context doesn't share localStorage
        // with the app's own WebView, so the finish result
        // saveCertificateResult() just wrote was invisible there, and
        // native bridge features (e.g. saving/sharing the image) don't
        // work outside the app's WebView either. Navigating in place
        // keeps everything in the same context; certificate.html has its
        // own "App" link to get back.
        //
        // Always pass ?event=&bib= (not just rely on the localStorage
        // write from saveCertificateResult()) — this device's own
        // `finished` state can flip true from a roster sync alone (e.g.
        // a finish check-in scanned by course staff, or auto-checkin
        // firing on a *different* device than the one displaying this
        // button) without saveCertificateResult() ever having run here,
        // which left localStorage empty and the certificate blank. The
        // query params make certificate.html rebuild straight from the
        // synced roster instead, the same reliable path the
        // Results/Ranking link already uses.
        <Btn variant="primary" onClick={() => { window.location.href = `certificate.html?event=${encodeURIComponent(runner.eventId)}&bib=${encodeURIComponent(runner.bib)}`; }}>🏅 บันทึกใบประกาศ</Btn>
      ) : !runner.dnf ? (
        <div style={{ display: 'flex', gap: 10 }}>
          {/* Auto mode has nothing for the runner to tap for mid-course
              checkpoints — AppShell's auto-checkin effect fires on its own
              once GPS says they're close enough — so this slot becomes a
              status readout instead of a button. But the start line always
              needs its own QR scan (see AppShell's auto-checkin effect,
              which skips 'start' on purpose) regardless of this event's
              mode, and PreRaceScreen's "เปิด Track/Route/Ranking" preview
              button reaches this tab *before* that scan happens — so the
              real Scan QR button has to keep showing until checkins is
              non-empty, not just flip based on the mode alone. */}
          {event && event.checkpointMode === 'auto' && runner.checkins.length > 0
            ? <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7, padding: 16, borderRadius: 12, background: '#eaf3ee', color: C.brandDk, fontSize: 12.5, fontWeight: 700 }}>📍 ตรวจจับจุดถัดไปอัตโนมัติ</div>
            : <Btn variant="primary" onClick={onScan} style={{ flex: 1 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><CameraIcon size={16}/> Scan QR</span>
              </Btn>}
          <Btn variant="danger" onClick={onSos} style={{ flex: 1 }}>🆘 SOS</Btn>
        </div>
      ) : null}

      {/* overflow:hidden on the old version of this card was clipping its
          own tail once the debug line's long unbroken JSON string forced
          the card wider than its column, throwing off its height
          calculation — confirmed fixed with the debug line still in
          place (all 6 rows rendered) before removing it here. overflowX
          stays contained so a stray long string can't push the page into
          horizontal scroll again; overflowY is left alone so nothing gets
          silently cropped the way it did before. */}
      <div style={{ background: '#fff', border: `1px solid ${C.border}`, borderRadius: 14, overflowX: 'hidden' }}>
        <div style={{ padding: '10px 14px', borderBottom: `1px solid ${C.border}`, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ fontFamily: C.mono, fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: C.muted, fontWeight: 600 }}>Checkpoints</span>
          {/* A visible confirmation that the battery mode picked in
              Settings is actually the one active right now, mid-race —
              reported directly: no way to tell a mode switch took effect
              at all, and Settings itself isn't somewhere a runner is
              likely to check back on once they're already tracking. */}
          {window.trtGpsTracker && window.trtGpsTracker.getMode && (
            <span style={{ fontFamily: C.mono, fontSize: 9, color: C.muted }}>📡 {({ performance: 'Perf', normal: 'Normal', eco: 'Eco' })[window.trtGpsTracker.getMode()] || window.trtGpsTracker.getMode()}</span>
          )}
        </div>
        {seq.map((cp, i) => {
          const done = i < runner.checkins.length;
          return (
            <div key={cp} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '11px 14px', borderTop: i ? `1px solid ${C.border}` : 'none' }}>
              <span style={{ width: 20, height: 20, borderRadius: 999, background: done ? C.brand : C.bg, color: done ? '#fff' : C.mute2,
                display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, flexShrink: 0 }}>{done ? '✓' : i + 1}</span>
              <span style={{ flex: 1, fontSize: 13, color: done ? C.text : C.mute2 }}>{cpLabelFor(event, cp)}</span>
              <span style={{ fontFamily: C.mono, fontSize: 10, color: C.muted }}>{fmtDistPref(cpKmFor(event, cp, runner.dist), prefs)}/{fmtDistPref(totalKm, prefs)}</span>
              {done && <span style={{ fontFamily: C.mono, fontSize: 10, color: C.muted, marginLeft: 8 }}>{fmtClockPref(runner.checkins[i].t, prefs)}</span>}
            </div>
          );
        })}
      </div>

      {!runner.dnf && !finished && (
        <Btn variant="ghost" onClick={onDnf} style={{ borderColor: '#e5b3ab', color: '#9b1c10' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><FlagIcon size={15}/> แจ้งถอนตัว (DNF)</span>
        </Btn>
      )}
    </div>
  );
}
function Stat({ label, value, accent }) {
  return <div style={{ flex: 1 }}><Kicker>{label}</Kicker><div style={{ fontSize: 15, fontWeight: 700, color: accent || C.text, marginTop: 2 }}>{value}</div></div>;
}
// LiveTrail-style boxed section — a left accent bar + caps title, white
// card floating on the screen's own bg color instead of everything
// running edge-to-edge — used to group the runner detail screen's info
// into distinct blocks the way LiveTrail's own "RUNNER INFO" section does.
function FramedSection({ title, children }) {
  return (
    <div style={{ background: '#fff', borderRadius: 10, borderLeft: `3px solid ${C.brand}`, padding: '14px 16px', boxShadow: '0 1px 3px rgba(31,42,28,0.06)' }}>
      <div style={{ fontFamily: C.mono, fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', fontWeight: 700, color: C.brandDk, marginBottom: 10 }}>{title}</div>
      {children}
    </div>
  );
}

function RouteTab({ course, runner, event, spectatorRunner, livePos }) {
  const prefs = useUnitPrefs();
  const mapRef = uR(null);
  const mapObj = uR(null);
  const runnerMarkerRef = uR(null);
  uE(() => {
    if (!course || !window.L || !mapRef.current || mapObj.current) return;
    const L = window.L;
    const pts = course.points.map(p => [p[0], p[1]]);
    const map = L.map(mapRef.current, { zoomControl: false, attributionControl: false }).fitBounds(pts);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png').addTo(map);
    L.polyline(pts, { color: C.brand, weight: 4 }).addTo(map);

    // Label start / each checkpoint / finish along the route at the km
    // where they actually sit on this course, same source (ev.checkpoints)
    // as the QR check-in flow — so the map always matches what's really
    // set up for this event instead of a fixed A1/A2 layout.
    function nearestPoint(km) {
      let best = course.points[0], bestDiff = Infinity;
      for (const p of course.points) {
        const diff = Math.abs(p[3] - km);
        if (diff < bestDiff) { bestDiff = diff; best = p; }
      }
      return best;
    }
    // On a loop course, START and FINISH (and sometimes a checkpoint too)
    // can sit at the exact same physical point — anchoring every pill
    // straight above that point would stack them pixel-for-pixel, hiding
    // all but whichever was added last. Nudge each one sideways by a
    // little more than the previous when they share (near enough) the same
    // spot, so every label stays visible instead of one swallowing another.
    const placed = [];
    function addCpMarker(km, label, color) {
      const p = nearestPoint(km);
      const overlapping = placed.filter(q => Math.abs(q.lat - p[0]) < 0.0005 && Math.abs(q.lon - p[1]) < 0.0005).length;
      placed.push({ lat: p[0], lon: p[1] });
      const dx = overlapping * 46;
      L.marker([p[0], p[1]], { icon: L.divIcon({ className: '', iconSize: null, html:
        `<div style="transform:translate(calc(-50% + ${dx}px),-100%);background:${color};color:#fff;font:700 10px 'JetBrains Mono',monospace;padding:3px 7px;border-radius:999px;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,0.35);white-space:nowrap;">${label}</div>` }) }).addTo(map);
    }
    addCpMarker(0, 'START', C.brand);
    ((event && event.checkpoints) || []).forEach(cp => addCpMarker(parseFloat(cp.km) || 0, cp.label, C.orange));
    addCpMarker(course.totalKm, 'FINISH', '#9b1c10');

    const idx = Math.min(course.points.length - 1, Math.round((runner.progressKm / course.totalKm) * course.points.length));
    const pos = course.points[idx];
    runnerMarkerRef.current = L.circleMarker([pos[0], pos[1]], { radius: 8, color: '#fff', weight: 2, fillColor: C.orange, fillOpacity: 1 }).addTo(map);
    mapObj.current = map;
  }, [course, event]);
  // Moves the runner dot on its own, separate from the (expensive, one-time)
  // map/route setup above — either to a real GPS fix when one's available,
  // or back to the checkpoint-interpolated point along the route otherwise.
  // Prefer any last-known GPS fix from Firestore over the checkpoint-
  // interpolated point, even once it's gone stale (2+ min old, or tracking
  // stopped after finish/DNF) — that reads as "GPS signal lost around
  // here," which is what actually happened, instead of snapping back
  // (possibly a large visible distance, on a winding course) to wherever
  // the runner's last checkpoint scan/auto-checkin happened to be.
  // This used to be remembered in a plain useRef instead of reading livePos
  // directly — fine within one continuous mount, but this component
  // remounts on every tab switch away and back (or, for FriendMapSheet,
  // every time that sheet is reopened), which reset the ref to nothing and
  // dropped straight to the checkpoint fallback until a fresh fix happened
  // to land. Firestore's livePos doc already holds the real last position
  // regardless of age, so there's no need to cache it separately here.
  // ...UNLESS a checkpoint scan is newer than that GPS fix — a dead zone
  // (no signal at all) between two checkpoints can leave livePos stuck on
  // a fix from before the dead zone, and preferring it forever regardless
  // of age meant a runner who'd clearly moved on (they scanned in at the
  // *next* checkpoint) still showed frozen at the old GPS spot — reported
  // as the dot sitting at the previous checkpoint while the runner was
  // already at the next one. A checkin newer than the GPS fix is
  // unambiguous proof of real forward progress.
  const lastCheckinMs = eventCheckinMs(event, runner.checkins && runner.checkins[runner.checkins.length - 1]);
  const checkinNewerThanGps = lastCheckinMs != null && (!livePos || !livePos.at || lastCheckinMs > livePos.at);
  uE(() => {
    if (!mapObj.current || !runnerMarkerRef.current || !course) return;
    if (livePos && livePos.lat != null && livePos.lon != null && !checkinNewerThanGps) {
      runnerMarkerRef.current.setLatLng([livePos.lat, livePos.lon]);
    } else {
      const idx = Math.min(course.points.length - 1, Math.round((runner.progressKm / course.totalKm) * course.points.length));
      const pos = course.points[idx];
      runnerMarkerRef.current.setLatLng([pos[0], pos[1]]);
    }
  }, [course, runner.progressKm, livePos && livePos.lat, livePos && livePos.lon, livePos && livePos.at, checkinNewerThanGps]);
  // Elevation profile's "you are here" marker — same GPS-preferred/
  // checkpoint-fallback rule as the map dot above, just projected onto the
  // 1-D km axis instead of plotted as raw lat/lon. Projects off of any fix
  // livePos has, regardless of age (same reasoning as the map dot fix
  // above — this used to gate on 2-minute freshness and remember the last
  // on-course km in a useRef, both of which reset the moment this
  // component remounts, e.g. a tab switch away and back). If GPS is off
  // to the side of the course (further than ON_COURSE_KM), a projected km
  // isn't trustworthy either way, so this falls back to the plain
  // checkpoint progress rather than a remembered "last on-course" point.
  const gpsProjection = (livePos && livePos.lat != null && livePos.lon != null && course && !checkinNewerThanGps)
    ? nearestKmForPoint(course.points, livePos.lat, livePos.lon, runner.progressKm) : null;
  const elevationKm = (gpsProjection && gpsProjection.distKm < ON_COURSE_KM) ? gpsProjection.km : runner.progressKm;
  function recenterToMe() {
    const map = mapObj.current, marker = runnerMarkerRef.current;
    if (!map || !marker) return;
    map.flyTo(marker.getLatLng(), Math.max(map.getZoom(), 15));
  }
  // Fullscreen just changes this container's own sizing (position:absolute,
  // inset:0 against #phone — the nearest positioned ancestor, same trick
  // Overlay/modals already use) rather than mounting a second map/chart —
  // Leaflet's map instance is expensive to set up and tied to mapRef's DOM
  // node, so swapping views instead of resizing would mean tearing it down
  // and rebuilding it every time. Leaflet does need an explicit nudge
  // after a container resize though — it caches the size it was created
  // at and won't otherwise notice the box around it just changed.
  const [mapFull, setMapFull] = uS(false);
  const [elevFull, setElevFull] = uS(false);
  uE(() => {
    if (!mapObj.current) return;
    const id = setTimeout(() => mapObj.current.invalidateSize(), 220);
    return () => clearTimeout(id);
  }, [mapFull]);
  // The landscape elevation view's rotate trick only makes sense on an
  // actually-portrait viewport (a real phone) — its 100vh/100vw box
  // assumes the viewport is taller than it is wide, so it can swap those
  // into a landscape box after rotating. On an already-landscape viewport
  // (a desktop browser window testing this page), 100vh is *shorter* than
  // 100vw, the opposite of what a phone has — rotating that squashed the
  // whole chart into a tiny sliver in one corner with the rest of the
  // screen blank. Track the real viewport shape and only rotate when it's
  // actually portrait; a landscape viewport just shows the chart large,
  // unrotated, which already reads fine there.
  const [isPortrait, setIsPortrait] = uS(() => window.innerHeight > window.innerWidth);
  uE(() => {
    function check() { setIsPortrait(window.innerHeight > window.innerWidth); }
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);
  // A fullscreen overlay (map or elevation) is positioned against this
  // outer container (position:relative, its nearest positioned ancestor).
  // That container itself scrolls (overflow:auto) — while it's scrolled
  // down far enough to have the Elevation section in view and the map
  // scrolled out above it, inset:0 on the overlay lands wherever the
  // container's own (unscrolled) top edge is, not the map/chart the user
  // was just looking at, which read as "expanding the chart jumped me
  // back to the map." Locking scroll to the top and switching to
  // overflow:hidden whenever either overlay is open keeps the overlay's
  // inset:0 aligned with what's actually on screen.
  const scrollRef = uR(null);
  const anyFull = mapFull || elevFull;
  uE(() => { if (anyFull && scrollRef.current) scrollRef.current.scrollTop = 0; }, [anyFull]);
  return (
    <div ref={scrollRef} style={{ flex: 1, minHeight: 0, overflow: anyFull ? 'hidden' : 'auto', overscrollBehavior: 'contain', display: 'flex', flexDirection: 'column', position: 'relative' }}>
      {/* A proper full-width header row above the map, not a pill floating
          over it — the earlier version covered course/checkpoint markers
          right where a spectator's eye lands first, and stayed small
          enough to feel like an afterthought rather than "whose progress
          is this." Hidden while the map itself goes fullscreen, same as
          the checkpoint/elevation panels below. */}
      {!mapFull && spectatorRunner && (
        <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 14, padding: '14px 18px', background: '#fff', borderBottom: `1px solid ${C.border}` }}>
          <AvatarCircle size={64} fontSize={24} photo={spectatorRunner.avatarPhoto} initial={(spectatorRunner.nickname || '?')[0]} status={runnerAvatarStatus(spectatorRunner)}/>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{ fontSize: 21, fontWeight: 800, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{spectatorRunner.nickname}</div>
              <RunnerStatusBadge runner={spectatorRunner}/>
            </div>
            <div style={{ fontFamily: C.mono, fontSize: 13.5, color: C.muted, fontWeight: 700, marginTop: 2 }}>bib {spectatorRunner.bib} · {spectatorRunner.distance}</div>
          </div>
        </div>
      )}
      <div style={mapFull
        ? { position: 'absolute', inset: 0, zIndex: 900, background: '#eee' }
        : { position: 'relative', flex: 1, minHeight: 220 }}>
        <div ref={mapRef} style={{ position: 'absolute', inset: 0, background: '#eee' }}/>
        <div onClick={() => setMapFull(v => !v)} style={{ position: 'absolute', top: 12, right: 12, zIndex: 400,
          width: 36, height: 36, borderRadius: 999, background: '#fff', boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
          {mapFull
            ? <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M9 3v6H3M15 3v6h6M9 21v-6H3M15 21v-6h6" stroke={C.text} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"/></svg>
            : <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6" stroke={C.text} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"/></svg>}
        </div>
        <div onClick={recenterToMe} style={{ position: 'absolute', bottom: 12, right: 12, zIndex: 400,
          width: 40, height: 40, borderRadius: 999, background: '#fff', boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
          <svg width="19" height="19" viewBox="0 0 24 24" fill={C.text}>
            <path d="M12 2 L20 20 L12 15.5 L4 20 Z"/>
          </svg>
        </div>
      </div>
      {!mapFull && spectatorRunner && <FollowedRunnerPanel runner={spectatorRunner} event={event} livePos={livePos} course={course}/>}
      {/* The tab bar is a proper flexShrink:0 sibling in AppShell's own
          column layout, not something floating on top of this content —
          it already reserves its own space, so padding this deep to dodge
          it just left a big blank gap under the chart. */}
      {!mapFull && elevFull && (
        // "The whole profile, in one look" (LiveTrail) — rotated into
        // landscape instead of just growing taller within the phone's own
        // portrait width, which is what actually shows more of a long
        // course at once. position:fixed breaks out to the real device
        // viewport (not just #phone's box) so the rotated box's 100vh/
        // 100vw sizing lands on the screen's own real dimensions.
        // Non-interactive here (no pinch/pan) — rotating the visual box
        // doesn't rotate pointer coordinates, so the drag/pinch math
        // (written for portrait) would read gestures on the wrong axis;
        // simpler and safer to just show the whole course at once here,
        // full zoom control stays in the normal (portrait) view.
        <div style={{ position: 'fixed', inset: 0, zIndex: 1000, background: '#fff' }}>
          <div onClick={() => setElevFull(false)} style={{ position: 'fixed', top: 14, right: 14, zIndex: 1001,
            width: 34, height: 34, borderRadius: 999, background: '#fff', border: `1px solid ${C.border}`, boxShadow: '0 2px 8px rgba(0,0,0,0.2)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', fontSize: 15 }}>✕</div>
          <div style={isPortrait
            ? { position: 'fixed', top: '50%', left: '50%', width: '100vh', height: '100vw', transform: 'translate(-50%, -50%) rotate(90deg)', padding: '0 16px', boxSizing: 'border-box' }
            : { position: 'fixed', inset: 0, padding: '16px 40px 16px 16px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column' }}>
            <Kicker>Elevation</Kicker>
            {/* Explicit CSS height (not the default 100%) — this chart sits
                inside plain auto-height block wrappers here (the rotated
                box isn't a flex container in the portrait case), and
                percentage height doesn't resolve against an auto-height
                ancestor. That silently fell back to some tiny intrinsic
                size instead of actually filling the screen — the "whole
                profile" rendered as a sliver in one corner instead of
                filling the view. calc() against the real viewport unit
                each orientation actually has room in fixes that. */}
            {/* height=410 (viewBox 900×410, ≈2.2:1) approximates a real
                landscape phone screen's own aspect ratio — preserveAspectRatio
                "none" (see ElevationSvg) still stretches to fill the exact
                rendered box regardless, but starting from a viewBox already
                close to that shape keeps the stretch factor close to 1:1 on
                both axes instead of exaggerating vertical relief the way
                the old default (900×150, a very flat 6:1 shape) did when
                force-stretched into a ~2:1 box. */}
            {course && <ElevationSvg course={course} progressKm={elevationKm} checkpoints={(event && event.checkpoints) || []} width={900} height={410}
              heightCss={isPortrait ? 'calc(100vw - 90px)' : 'calc(100vh - 70px)'} interactive={false}/>}
          </div>
        </div>
      )}
      {!mapFull && !elevFull && (
        <div style={{ padding: '14px 18px 20px', background: '#fff' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <Kicker>Elevation</Kicker>
            <span onClick={() => setElevFull(true)} style={{ cursor: 'pointer', fontSize: 11, fontFamily: C.mono, fontWeight: 700, color: C.brand }}>⤢ ขยาย</span>
          </div>
          {course && <ElevationSvg course={course} progressKm={elevationKm} checkpoints={(event && event.checkpoints) || []} height={150}/>}
        </div>
      )}
    </div>
  );
}

// Shown under the map when following a runner ("follow the race" /
// Friends → detail) — a GPS dot alone doesn't say *how* someone's doing
// (on pace, stuck, close to cutoff), only *where*. This pairs it with the
// same checkpoint-time data the runner sees in their own Track tab, plus a
// live speed reading when their phone has an active GPS fix.
function FollowedRunnerPanel({ runner, event, livePos, course }) {
  const prefs = useUnitPrefs();
  const [, setTick] = uS(0);
  uE(() => { const id = setInterval(() => setTick(t => t + 1), 1000); return () => clearInterval(id); }, []);

  const checkins = runner.checkins || [];
  const combine = window.eventStatus && window.eventStatus.combineDateTime;
  const startCk = checkins.find(c => c.cp === 'start');
  const startMs = startCk && combine ? combine(event && event.raceDateISO, startCk.t) : null;
  const finishCk = checkins.find(c => c.cp === 'finish');
  const finished = !!finishCk;
  const finishMs = finishCk && combine ? combine(event && event.raceDateISO, finishCk.t, startMs) : null;
  // A DNF has no finish checkin, so `finished` alone missed it entirely —
  // this kept counting the "เวลาที่วิ่งมาแล้ว" clock up forever for a
  // spectator watching someone who'd already withdrawn, same bug already
  // fixed for the runner's own Track tab (see `stopped` there). Freezes at
  // dnfAt when available; an older DNF record with no dnfAt freezes at
  // whenever this panel first noticed instead (a ref, not Date.now() read
  // fresh every render, which would just keep ticking forward same as the
  // bug this is fixing).
  const stopped = finished || runner.dnf;
  const fallbackDnfAtRef = uR(null);
  if (runner.dnf && !runner.dnfAt && fallbackDnfAtRef.current == null) fallbackDnfAtRef.current = Date.now();
  const endMs = finishMs != null ? finishMs : (runner.dnf ? (runner.dnfAt || fallbackDnfAtRef.current) : null);
  const totalMs = (startMs != null && endMs != null) ? endMs - startMs : null;
  const elapsedMs = startMs && !stopped ? Date.now() - startMs : null;

  const liveAgeMs = livePos && livePos.at ? Date.now() - livePos.at : null;
  const gpsLive = liveAgeMs != null && liveAgeMs < 2 * 60 * 1000;
  const speedMps = gpsLive ? livePos.speed : null;
  const paceLabel = (speedMps != null && speedMps > 0.3)
    ? fmtPacePref(1000 / speedMps / 60, prefs)
    : (speedMps != null ? 'หยุดอยู่' : '—');

  // Negative here means a checkin got stamped onto a date in the future
  // relative to right now — e.g. testing against a real event whose
  // raceDateISO is still a few days out, so every checkin's wall-clock
  // time-of-day combines onto that future date (see eventCheckinMs /
  // combineDateTime). Rendering the raw negative value used to print each
  // h/m/s component with its own separate minus sign (garbage like
  // "-24:-59:-32") instead of a single readable negative duration.
  function fmtElapsed(ms) {
    if (ms == null || !isFinite(ms)) return '—';
    const neg = ms < 0;
    const s = Math.floor(Math.abs(ms) / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return `${neg ? '-' : ''}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }
  // Elevation climbed so far, up to this runner's own progress point on
  // the course — not the route's total D+, which "how much have *I*
  // climbed" would misreport as a fixed number regardless of how far this
  // runner's actually gotten.
  const gainSoFarM = uM(() => {
    if (!course || !course.points || !course.points.length || !window.courseGeo || !(runner.progressKm > 0)) return null;
    const pts = course.points.map(p => ({ lat: p[0], lon: p[1], ele: p[2], km: p[3] }));
    return window.courseGeo.cumulativeGainToKm(pts, Math.min(runner.progressKm, course.totalKm));
  }, [course, runner.progressKm]);
  const avgPaceLabel = uM(() => {
    const baseMs = stopped ? totalMs : elapsedMs;
    if (baseMs == null || !(runner.progressKm > 0)) return '—';
    const min = (baseMs / 60000) / runner.progressKm;
    return fmtPacePref(min, prefs) || '—';
  }, [stopped, totalMs, elapsedMs, runner.progressKm, prefs]);

  return (
    <div style={{ background: '#fff', borderTop: `1px solid ${C.border}`, borderBottom: `1px solid ${C.border}` }}>
      {/* Runner identity (avatar/name/bib) is shown as a pill floating over
          the map itself now (see RouteTab) instead of its own row here — a
          spectator switching who they follow still always has an answer to
          "whose progress is this," just without spending a full row of
          vertical space on it. */}
      <div style={{ display: 'flex', gap: 14, padding: '14px 18px', borderBottom: `1px solid ${C.border}` }}>
        <Stat label={stopped ? (finished ? 'เวลารวม' : 'DNF ที่') : 'เวลาที่วิ่งมาแล้ว'} value={fmtElapsed(stopped ? totalMs : elapsedMs)}/>
        <Stat label="ความเร็วปัจจุบัน" value={paceLabel} accent={gpsLive ? C.brand : C.mute2}/>
        <Stat label="GPS" value={gpsLive ? '🟢 สด' : (livePos ? '⚪ หลุดสัญญาณ' : '⚪ ยังไม่เริ่ม')}/>
      </div>
      {/* Second row — LiveTrail's own "RUNNER INFO" grid (distance/D+/
          pace), scoped to how far this runner's actually gotten rather
          than the route's fixed totals. */}
      <div style={{ display: 'flex', gap: 14, padding: '14px 18px', borderBottom: `1px solid ${C.border}` }}>
        <Stat label="ระยะที่วิ่งไปแล้ว" value={fmtDistPref(runner.progressKm || 0, prefs)}/>
        <Stat label="ไต่ระดับสะสม" value={gainSoFarM != null ? `+${gainSoFarM.toLocaleString()} ม.` : '—'}/>
        <Stat label="เพซเฉลี่ย" value={avgPaceLabel}/>
      </div>
      <CheckpointSplitsList runner={runner} event={event}/>
    </div>
  );
}
// Extracted so both FollowedRunnerPanel (Route tab) and the full-screen
// runner detail's Splits tab (see FriendDetailSheet) show the identical
// expandable checkpoint/split-time list instead of two copies drifting
// apart.
function CheckpointSplitsList({ runner, event }) {
  const prefs = useUnitPrefs();
  const seq = cpSeqFor(event);
  const checkins = runner.checkins || [];
  const combine = window.eventStatus && window.eventStatus.combineDateTime;
  const [expanded, setExpanded] = uS(null);
  // Each checkin's own timestamp, anchored off the previous one (same
  // overnight-rollover handling as everywhere else that converts a
  // checkin clock time) — computed once here instead of per-row so the
  // expandable split-time rows below can just index into it.
  const ckMsList = uM(() => {
    const out = [];
    let prev = null;
    checkins.forEach(c => {
      const ms = combine && event ? combine(event.raceDateISO, c.t, prev) : null;
      out.push(ms);
      if (ms != null) prev = ms;
    });
    return out;
  }, [checkins, combine, event]);
  function fmtElapsed(ms) {
    if (ms == null || !isFinite(ms)) return '—';
    const neg = ms < 0;
    const s = Math.floor(Math.abs(ms) / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return `${neg ? '-' : ''}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }
  // Distance-from-start for each point in `seq` — 0 for start, the
  // distance's own total for finish, and each named checkpoint's own km
  // from event.checkpoints. Only the fields LiveTrail's own checkpoint
  // detail shows that this app actually has data for — no cut-off time,
  // assistance, or facilities info, none of which is tracked anywhere.
  const kmFor = uM(() => {
    const totalKm = parseFloat(runner.distance) || 0;
    return seq.map(cp => {
      if (cp === 'start') return 0;
      if (cp === 'finish') return totalKm;
      const def = (event && event.checkpoints || []).find(c => c.id === cp);
      return def ? (parseFloat(def.km) || 0) : null;
    });
  }, [seq, event, runner.distance]);
  return (
    <div style={{ padding: '14px 14px 24px' }}>
      <div style={{ fontFamily: C.mono, fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: C.muted, fontWeight: 600, marginBottom: 10, paddingLeft: 26 }}>Checkpoints</div>
      {/* LiveTrail-style vertical timeline — a dashed line down the left
          with a dot per point, each point's own info in a rounded card to
          its right, instead of a flat divided list. */}
      <div style={{ position: 'relative' }}>
        <div style={{ position: 'absolute', left: 9, top: 10, bottom: 10, width: 0, borderLeft: `2px dashed ${C.border}` }}/>
        {seq.map((cp, i) => {
          const done = i < checkins.length;
          const isOpen = expanded === i;
          const splitMs = (done && i > 0 && ckMsList[i] != null && ckMsList[i - 1] != null) ? ckMsList[i] - ckMsList[i - 1] : null;
          const km = kmFor[i];
          return (
            <div key={cp} style={{ position: 'relative', display: 'flex', gap: 12, marginBottom: 10 }}>
              <div style={{ position: 'relative', zIndex: 1, width: 20, height: 20, borderRadius: 999, flexShrink: 0, marginTop: 12,
                background: done ? C.brand : '#fff', border: `2px solid ${done ? C.brand : C.border}` }}/>
              <div onClick={() => done && setExpanded(isOpen ? null : i)} style={{ flex: 1, minWidth: 0, background: '#fff', borderRadius: 10,
                boxShadow: '0 1px 3px rgba(31,42,28,0.06)', padding: '11px 14px', cursor: done ? 'pointer' : 'default' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ flex: 1, fontSize: 14, fontWeight: 700, color: done ? C.text : C.mute2 }}>{cpLabelFor(event, cp)}</span>
                  {done && <span style={{ fontFamily: C.mono, fontSize: 10.5, color: C.muted }}>{fmtClockPref(checkins[i].t, prefs)}</span>}
                  {done && <span style={{ fontSize: 10, color: C.mute2, transform: isOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }}>▾</span>}
                </div>
                {done && isOpen && (
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginTop: 12, paddingTop: 12, borderTop: `1px solid ${C.border}` }}>
                    <Stat label="ระยะจากจุดเริ่มต้น" value={km != null ? fmtDistPref(km, prefs) : '—'}/>
                    <Stat label="เวลาเข้าจุด" value={fmtClockPref(checkins[i].t, prefs)}/>
                    <Stat label="ใช้เวลาจากจุดก่อนหน้า" value={i === 0 ? '—' : fmtElapsed(splitMs)}/>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
// Pan by dragging (one finger/mouse), zoom by pinch (two fingers) or the
// mouse wheel — all done by hand with Pointer Events since this is a plain
// inline SVG, not a charting library. `zoom` is how many times narrower the
// visible km window is than the full course; `panKm` is that window's left
// edge, always clamped so it can't scroll past either end.
function ElevationSvg({ course, progressKm, checkpoints, height = 150, interactive = true, width = 340, heightCss }) {
  const prefs = useUnitPrefs();
  // padBottom is taller than the plot really needs so angled checkpoint
  // labels (see marks.map below) have room to run diagonally without
  // colliding with their neighbors — a long name like "WS2 Green mountain"
  // printed flat at every checkpoint's own km position overlapped its
  // neighbors whenever two sat within a few km of each other. Angling
  // alone still wasn't enough when checkpoints sit only a couple km apart
  // (common for water stations) — labels are also staggered onto two
  // vertical rows below (see the `row` calc in marks.map) for exactly that
  // case, so padBottom needs room for two rows' worth of diagonal text.
  // height is only ever taller than the default (fullscreen view) — padBottom
  // stays a fixed pixel amount either way since it just needs to fit the
  // checkpoint labels' own text height, not scale with the chart.
  const w = width, h = height, pad = 6, padBottom = 66, padLeft = 28;
  const pts = course.points;
  const minE = course.minEle, maxE = course.maxEle;
  const totalKm = course.totalKm;

  const [zoom, setZoom] = uS(1);
  const [panKm, setPanKm] = uS(0);
  const pointers = uR(new Map());
  const pinchStart = uR(null); // { dist, zoom }
  const dragStart = uR(null); // { x, panKm }

  const visibleKm = totalKm / zoom;
  const clampPan = p => Math.max(0, Math.min(Math.max(0, totalKm - visibleKm), p));
  const x = km => padLeft + ((km - panKm) / visibleKm) * (w - padLeft - pad);
  const y = ele => (h - padBottom) - ((ele - minE) / (maxE - minE || 1)) * (h - padBottom - pad);
  // 4 evenly spaced elevation labels on the Y axis (rounded to whole
  // meters) so a runner can read actual height, not just relative shape.
  const yTicks = uM(() => {
    const n = 4;
    return Array.from({ length: n }, (_, i) => Math.round(minE + ((maxE - minE) * i) / (n - 1)));
  }, [minE, maxE]);

  function zoomAround(nextZoomRaw, anchorKm) {
    const nextZoom = Math.min(10, Math.max(1, nextZoomRaw));
    const nextVisible = totalKm / nextZoom;
    const frac = visibleKm ? (anchorKm - panKm) / visibleKm : 0;
    setZoom(nextZoom);
    setPanKm(clampPan(anchorKm - frac * nextVisible));
  }

  function onWheel(e) {
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const svgX = ((e.clientX - rect.left) / rect.width) * w;
    const anchorKm = panKm + Math.max(0, (svgX - padLeft) / (w - padLeft - pad)) * visibleKm;
    zoomAround(zoom * (e.deltaY < 0 ? 1.25 : 1 / 1.25), anchorKm);
  }
  function onPointerDown(e) {
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, e.clientX);
    if (pointers.current.size === 1) dragStart.current = { x: e.clientX, panKm };
    else if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinchStart.current = { dist: Math.abs(a - b) || 1, zoom };
      dragStart.current = null;
    }
  }
  function onPointerMove(e) {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, e.clientX);
    if (pointers.current.size === 2 && pinchStart.current) {
      const [a, b] = [...pointers.current.values()];
      const dist = Math.abs(a - b) || 1;
      // Anchoring at the fixed center of whatever's currently visible
      // (instead of wherever the fingers actually are) is what made a
      // pinch feel like it "jumped" on release — the chart was always
      // re-centering on its own viewport midpoint rather than staying
      // under your fingers. Anchor at the real midpoint between the two
      // touches instead, same idea as onWheel's cursor-anchored zoom.
      const midClientX = (a + b) / 2;
      const rect = e.currentTarget.getBoundingClientRect();
      const svgX = ((midClientX - rect.left) / rect.width) * w;
      const anchorKm = panKm + Math.max(0, (svgX - padLeft) / (w - padLeft - pad)) * visibleKm;
      zoomAround(pinchStart.current.zoom * (dist / pinchStart.current.dist), anchorKm);
    } else if (pointers.current.size === 1 && dragStart.current) {
      const rect = e.currentTarget.getBoundingClientRect();
      const dxKm = ((e.clientX - dragStart.current.x) / rect.width) * w / (w - padLeft - pad) * visibleKm;
      setPanKm(clampPan(dragStart.current.panKm - dxKm));
    }
  }
  function onPointerUp(e) {
    pointers.current.delete(e.pointerId);
    pinchStart.current = null;
    dragStart.current = pointers.current.size === 1
      ? { x: [...pointers.current.values()][0], panKm } : null;
  }
  function resetZoom() { setZoom(1); setPanKm(0); }

  // Plotting every raw GPX point directly (as this used to) draws every
  // single elevation reading exactly as recorded — including the odd
  // barometer/GPS glitch a phone's raw elevation log can have at one spot
  // (a real reading, just wrong), which shows up as a sharp spike straight
  // up and back down. Live Monitor's own elevation chart never shows this
  // because it doesn't plot raw points either — it resamples the course at
  // N evenly-spaced, interpolated points (see LiveElevationSvg in
  // live-monitor.jsx), which smooths a single bad point into its
  // neighbors instead of drawing it as its own vertex. Do the same here so
  // both charts read as the same course profile, glitch-free, regardless
  // of which one someone's looking at.
  const N = 400;
  const sample = uM(() => {
    if (!window.courseGeo) return pts.map(p => ({ lat: p[0], lon: p[1], ele: p[2], km: p[3] }));
    const objPts = pts.map(p => ({ lat: p[0], lon: p[1], ele: p[2], km: p[3] }));
    const out = [];
    for (let i = 0; i <= N; i++) out.push(window.courseGeo.pointAtKm(objPts, totalKm * i / N));
    return out;
  }, [pts, totalKm]);
  const path = sample.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.km).toFixed(1)},${y(p.ele).toFixed(1)}`).join(' ');
  // Same line, closed down to the chart's own baseline and back to the
  // start — filled with a gradient instead of the plain white background
  // underneath, so the profile reads as a landscape silhouette rather
  // than a bare line on graph paper (LiveTrail's own elevation view).
  const baseY = h - padBottom;
  const areaPath = `${path} L${x(sample[sample.length - 1].km).toFixed(1)},${baseY} L${x(sample[0].km).toFixed(1)},${baseY} Z`;
  // Unique per mounted chart (not a fixed string) — this component can be
  // on screen more than once at a time (e.g. the picker's route view and
  // a runner's own Route tab), and two <linearGradient> elements sharing
  // one id would have the second silently win for both fills.
  const gradId = uR(`elevGrad${Math.random().toString(36).slice(2, 9)}`).current;
  const markKm = Math.min(progressKm, course.totalKm);
  const markX = x(markKm);
  // Off the same smoothed sample as the path itself, not the raw nearest
  // point — otherwise the "you are here" dot could land exactly on the
  // same glitchy raw elevation reading the smoothing above was meant to
  // hide, floating off the now-clean curve.
  const markEle = sample.reduce((best, p) => (Math.abs(p.km - markKm) < Math.abs(best.km - markKm) ? p : best), sample[0]).ele;
  const markY = y(markEle);
  const marks = [[0, 'START'], ...(checkpoints || []).map(cp => [parseFloat(cp.km) || 0, cp.label]), [course.totalKm, 'FINISH']];
  // Angling the label text scales to any name length, but two checkpoints
  // close enough together still run into each other diagonally (e.g. two
  // water stations a couple km apart) — drop every label that's too close
  // to the previous one's own x position onto a second row underneath
  // instead, alternating back to the first row once there's room again.
  let prevX = -Infinity, prevRow = 0;
  const markRows = marks.map(([km]) => {
    const px = x(km);
    const row = (px - prevX < 30) ? (prevRow === 0 ? 1 : 0) : 0;
    prevX = px; prevRow = row;
    return row;
  });
  return (
    <div style={{ position: 'relative' }}>
      {/* preserveAspectRatio="none" only for the non-interactive fullscreen
          view — its rendered box aspect (screen-shaped) rarely matches the
          fixed viewBox aspect (w:h), and the default "meet" behavior
          letterboxes to preserve it exactly, leaving blank bars instead of
          actually filling the screen. Stretching slightly distorts slope
          steepness but that's the right trade here — this view is "see the
          whole shape at a glance," not the precise-reading zoomed view
          (which stays true-aspect, interactive=true, elsewhere). */}
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio={interactive ? 'xMidYMid meet' : 'none'}
        style={{ width: '100%', height: heightCss || (interactive ? h : '100%'), marginTop: interactive ? 6 : 0, touchAction: 'none', cursor: interactive && zoom > 1 ? 'grab' : 'default' }}
        {...(interactive ? { onWheel, onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp } : {})}>
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={C.brand} stopOpacity="0.45"/>
            <stop offset="100%" stopColor={C.brand} stopOpacity="0.03"/>
          </linearGradient>
        </defs>
        {yTicks.map((ele, i) => (
          <g key={i}>
            <line x1={padLeft} y1={y(ele)} x2={w - pad} y2={y(ele)} stroke={C.muted} strokeWidth="1" strokeDasharray="2 3" opacity="0.25"/>
            <text x={padLeft - 4} y={y(ele) + 3} textAnchor="end" fontFamily={C.mono} fontSize="7.5" fill={C.muted}>{ele}m</text>
          </g>
        ))}
        <path d={areaPath} fill={`url(#${gradId})`} stroke="none"/>
        <path d={path} fill="none" stroke={C.brand} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round"/>
        {/* Same glide Live Monitor's own elevation chart already uses
            instead of the dot jumping instantly to each new position.
            Omitted entirely (progressKm null) for a plain course overview
            with no specific runner to mark — a dot pinned at km 0 there
            would misleadingly read as "someone is here." */}
        {progressKm != null && <circle cx={markX} cy={markY} r="5.5" fill={C.orange} stroke="#fff" strokeWidth="2" style={{ transition: 'cx 0.6s ease, cy 0.6s ease' }}/>}
        {marks.map(([km, label], i) => {
          const isEdge = label === 'START' || label === 'FINISH';
          // Checkpoint labels are "WS1 เขามะกอก"-shaped — split into the
          // short tag (pinned directly on the elevation line, at that
          // point's actual height, so it's easy to spot which bump on the
          // profile it is) and the full name (still down at the axis,
          // angled since two water stations only a couple km apart don't
          // leave room for it flat). START/FINISH aren't real checkpoints
          // with a name to split, so they stay exactly as before.
          const spaceIdx = label.indexOf(' ');
          const tag = spaceIdx > 0 ? label.slice(0, spaceIdx) : label;
          const name = spaceIdx > 0 ? label.slice(spaceIdx + 1) : '';
          const labelY = h - padBottom + 19 + markRows[i] * 20;
          const pointEle = pts.reduce((best, p) => (Math.abs(p[3] - km) < Math.abs(best[3] - km) ? p : best), pts[0])[2];
          const tagY = y(pointEle) - 9;
          return (
            <g key={i}>
              <line x1={x(km)} y1="0" x2={x(km)} y2={h - padBottom} stroke={C.brand} strokeWidth="1" strokeDasharray="2 3" opacity="0.35"/>
              {isEdge ? (
                // START sits at the very left edge of the viewBox and
                // FINISH at the very right — center-anchored text at
                // either point runs half its own width past that edge,
                // which the SVG's own edge (default overflow:hidden)
                // then silently clips. "เส้นชัย"/FINISH, being the wider
                // label, was the one that actually read as cut off.
                // Anchoring each label toward the inside of the chart
                // instead keeps both fully on-screen.
                <>
                  <text x={x(km)} y={h - padBottom + 9} textAnchor={km === 0 ? 'start' : 'end'} fontFamily={C.mono} fontSize="7.5" fill={C.muted} opacity="0.85">{axisDistLabel(km, prefs)}</text>
                  <text x={x(km)} y={h - padBottom + 19} textAnchor={km === 0 ? 'start' : 'end'} fontFamily={C.mono} fontSize="8" fill={C.muted}>{label}</text>
                </>
              ) : (
                <>
                  <g transform={`translate(${x(km)},${tagY})`}>
                    <rect x={-13} y={-10} width={26} height={13} rx={6} fill={C.orange}/>
                    <text x={0} y={0.5} textAnchor="middle" dominantBaseline="central" fontFamily={C.mono} fontSize="7.5" fontWeight="700" fill="#fff">{tag}</text>
                  </g>
                  <text x={x(km)} y={h - padBottom + 9} textAnchor="middle" fontFamily={C.mono} fontSize="7.5" fill={C.muted} opacity="0.85">{axisDistLabel(km, prefs)}</text>
                  {/* Always the same angle (unlike the tag, which is
                      pinned by its own point's height) — every name reads
                      the same direction instead of some tilting one way
                      and others another. */}
                  <text x={x(km)} y={labelY} textAnchor="end" fontFamily={C.mono} fontSize="8" fill={C.muted}
                    transform={`rotate(-40 ${x(km)} ${labelY})`}>{name}</text>
                </>
              )}
            </g>
          );
        })}
      </svg>
      {zoom > 1.02 && (
        <div onClick={resetZoom} style={{ position: 'absolute', top: 2, right: 2, padding: '3px 8px', background: '#fff', border: `1px solid ${C.border}`, borderRadius: 999, fontFamily: C.mono, fontSize: 9.5, color: C.muted, cursor: 'pointer', boxShadow: '0 1px 3px rgba(31,42,28,0.1)' }}>↺ รีเซ็ตซูม</div>
      )}
    </div>
  );
}

// 10-year brackets ("20-29", "30-39", ...) off "racing age" (this race
// year minus birth year, no month/day precision needed — good enough for
// an amateur trail race's age-category ranking, and asking only for birth
// *year* on Profile is one less sensitive field than a full DOB). Under
// 20 and 70+ are open-ended since a 5-10 person race doesn't have enough
// spread at the extremes to bother splitting further.
function ageCategoryFor(birthYear, raceYear) {
  const by = parseInt(birthYear, 10);
  if (!by || !raceYear) return null;
  const age = raceYear - by;
  if (!isFinite(age) || age < 0 || age > 110) return null;
  if (age < 20) return '<20';
  if (age >= 70) return '70+';
  const lo = Math.floor(age / 10) * 10;
  return `${lo}-${lo + 9}`;
}
// A birth-year <input type="number">'s own up/down arrows have no built-in
// floor or ceiling — typing/spinning to "-1" or "9999" was perfectly
// possible. Clamps Profile's own input to a plausible human range; not
// itself an age check (a 5-year-old or 110-year-old runner is unusual but
// not impossible), just excludes values that can only be a stray keystroke.
const MIN_BIRTH_YEAR = 1920;
const MAX_BIRTH_YEAR = new Date().getFullYear() - 5;
// ISO 3166-1 alpha-2 → flag emoji, built from the two Regional Indicator
// Symbol code points each letter maps to (🇹 + 🇭 renders as one combined
// flag glyph) — no image assets or a flag-icon library needed, just two
// letters' worth of Unicode math.
function flagEmoji(code) {
  if (!code || code.length !== 2) return '';
  return String.fromCodePoint(...[...code.toUpperCase()].map(c => 0x1f1e6 + c.charCodeAt(0) - 65));
}
// A real flag *image* instead of the Unicode flag emoji above — reported
// directly: on-device it rendered as literal "TH" letters, not a flag.
// Flag emoji are built from two regional-indicator characters, and quite a
// few Android builds/webviews ship without the color-emoji glyph needed to
// combine them into a flag, silently falling back to showing the raw
// letters instead — a platform font gap, not a logic bug, and one that
// can't be fixed by changing which characters we generate. An actual image
// renders identically everywhere regardless of the device's emoji font.
function CountryFlag({ code, size }) {
  if (!code || code.length !== 2) return null;
  const c = code.toLowerCase();
  const h = size || 14;
  return <img src={`https://flagcdn.com/24x18/${c}.png`} srcSet={`https://flagcdn.com/48x36/${c}.png 2x`} alt={code.toUpperCase()}
    style={{ width: Math.round(h * 4 / 3), height: h, borderRadius: 2, objectFit: 'cover', verticalAlign: 'middle', flexShrink: 0 }}/>;
}
// Short list covering the runners this app actually sees in practice
// (Thai races, occasional regional/international entrants) rather than
// an exhaustive ISO country list nobody needs to scroll through.
const NATIONALITIES = [
  ['TH', 'ไทย'], ['MM', 'เมียนมา'], ['LA', 'ลาว'], ['KH', 'กัมพูชา'], ['VN', 'เวียดนาม'],
  ['MY', 'มาเลเซีย'], ['SG', 'สิงคโปร์'], ['ID', 'อินโดนีเซีย'], ['PH', 'ฟิลิปปินส์'],
  ['CN', 'จีน'], ['JP', 'ญี่ปุ่น'], ['KR', 'เกาหลีใต้'], ['IN', 'อินเดีย'],
  ['GB', 'สหราชอาณาจักร'], ['FR', 'ฝรั่งเศส'], ['DE', 'เยอรมนี'], ['AU', 'ออสเตรเลีย'],
  ['US', 'สหรัฐอเมริกา'], ['CA', 'แคนาดา'],
];

function RankingTab({ snap, eventId, event }) {
  const prefs = useUnitPrefs();
  const distLabels = (event && event.distances && event.distances.length) ? event.distances.map(d => d.label) : ['11K', '22K', '29K'];
  const [dist, setDist] = uS(distLabels[0]);
  const [gender, setGender] = uS('all');
  const [category, setCategory] = uS('all');
  const raceYear = uM(() => {
    const y = event && event.raceDateISO ? parseInt(event.raceDateISO.slice(0, 4), 10) : null;
    return y || new Date().getFullYear();
  }, [event]);
  // When we know the real event (registered runner), rank the real roster
  // (src/runner-store.js) the same way Results does — finished first by
  // elapsed progress, then by checkpoint progress — instead of the fully
  // simulated demo snapshot, which is what Results already switched to.
  // Spectators following the demo course (no real eventId yet) still see
  // the simulated ranking as a fallback.
  const [realRunners, setRealRunners] = uS(() => (eventId && window.runnerStore ? window.runnerStore.listRunners(eventId) : null));
  uE(() => {
    if (!eventId || !window.runnerStore) { setRealRunners(null); return; }
    const refresh = () => setRealRunners(window.runnerStore.listRunners(eventId));
    refresh();
    window.addEventListener('trt:runners-updated', refresh);
    return () => window.removeEventListener('trt:runners-updated', refresh);
  }, [eventId]);

  // Finished runners must be ranked by actual race time, not by progressKm
  // — every finisher sits at the same progressKm (the full distance), so
  // sorting on that alone left finish order essentially arbitrary (roster
  // order) instead of who was actually fastest. Placement is by arrival
  // order (finishMs) and the displayed time is measured against the
  // official gun time — same policy Results uses (see results/index.html,
  // and the RD's explicit call that arrival order decides placement, not
  // each runner's own chip time). This used to rank by gun-clamped chip
  // elapsed time instead, which could disagree with Results' order.
  // rankOverall/rankGender/paceMinPerKm/diffToLeaderMs — inspired by
  // LiveTrail's own live ranking (dual rank badges, pace, "Diff 1st"),
  // computed entirely from data already collected here, no schema change.
  //
  // diffToLeaderMs deliberately isn't "vs the eventual race leader" for a
  // runner still on course — the leader may already be several
  // checkpoints ahead, which isn't a meaningful "how far behind am I"
  // number. It's measured against whoever was *fastest to reach the same
  // checkpoint this runner has actually reached* — an apples-to-apples
  // comparison at the same point on the course.
  const rows = uM(() => {
    const combine = window.eventStatus && window.eventStatus.combineDateTime;
    const distDef = (event && event.distances || []).find(d => d.label === dist);
    const gunMs = distDef && distDef.cpTimes && combine ? combine(event.raceDateISO, distDef.cpTimes.start) : null;
    function raceTimesFor(r) {
      const finishCk = (r.checkins || []).find(c => c.cp === 'finish');
      if (!finishCk || !combine || !event) return { finishMs: null, gunElapsedMs: null };
      const finishMs = combine(event.raceDateISO, finishCk.t, gunMs);
      const gunElapsedMs = (gunMs != null && finishMs != null) ? finishMs - gunMs : null;
      return { finishMs, gunElapsedMs };
    }
    let list;
    if (realRunners) {
      const distRunners = realRunners.filter(r => r.distance === dist && !r.dnf);
      const bestAtCp = {};
      distRunners.forEach(r => {
        (r.checkins || []).forEach(c => {
          const ms = combine && event ? combine(event.raceDateISO, c.t, gunMs) : null;
          if (ms != null && (bestAtCp[c.cp] == null || ms < bestAtCp[c.cp])) bestAtCp[c.cp] = ms;
        });
      });
      list = distRunners.map(r => {
        const cks = r.checkins || [];
        const finished = cks.some(c => c.cp === 'finish');
        const { finishMs, gunElapsedMs } = finished ? raceTimesFor(r) : { finishMs: null, gunElapsedMs: null };
        const lastCk = cks[cks.length - 1];
        const lastMs = lastCk && combine && event ? combine(event.raceDateISO, lastCk.t, gunMs) : null;
        const diffToLeaderMs = finished
          ? (bestAtCp.finish != null && finishMs != null ? finishMs - bestAtCp.finish : null)
          : (lastCk && bestAtCp[lastCk.cp] != null && lastMs != null ? lastMs - bestAtCp[lastCk.cp] : null);
        const paceMinPerKm = (gunElapsedMs != null && r.progressKm) ? (gunElapsedMs / 60000) / r.progressKm : null;
        return { bib: r.bib, name: r.nickname, gender: r.gender, category: ageCategoryFor(r.birthYear, raceYear), progressKm: r.progressKm, finished, finishMs, lastMs, elapsedMs: gunElapsedMs, diffToLeaderMs, paceMinPerKm };
      });
    } else if (snap) {
      list = snap.runners.filter(r => r.distance === dist)
        .map(r => ({ bib: r.bib, name: `${r.firstName} ${r.lastName}`, gender: r.gender, category: null, progressKm: r.progressKm, finished: false, finishMs: null, lastMs: null, elapsedMs: null, diffToLeaderMs: null, paceMinPerKm: null }));
    } else {
      list = [];
    }
    // Two runners tied on progressKm (both stopped at the same last
    // checkpoint, e.g. "15.3K" for everyone who's reached A2 but no
    // further) used to keep whatever order they happened to arrive in
    // from the roster/Firestore snapshot — arbitrary, not a real ranking.
    // Reported directly: someone showing a large "diff to leader" time
    // was still ranked #1 overall, ahead of someone with almost no gap,
    // because progressKm alone couldn't tell them apart. Break ties by
    // who actually reached that same point *first* (their own lastMs)
    // instead.
    list.sort((a, b) => (a.finished === b.finished ? 0 : a.finished ? -1 : 1)
      || (a.finished ? (a.finishMs || 0) - (b.finishMs || 0)
        : (b.progressKm - a.progressKm) || ((a.lastMs || Infinity) - (b.lastMs || Infinity))));
    list.forEach((r, i) => { r.rankOverall = i + 1; });
    ['m', 'f'].forEach(g => { list.filter(r => r.gender === g).forEach((r, i) => { r.rankGender = i + 1; }); });
    // Only among runners who actually filled in a birth year — someone
    // without one just has no rankCategory (null), same treatment as a
    // blank gender already gets for rankGender.
    const categories = [...new Set(list.map(r => r.category).filter(Boolean))];
    categories.forEach(cat => { list.filter(r => r.category === cat).forEach((r, i) => { r.rankCategory = i + 1; }); });
    return list.filter(r => (gender === 'all' || r.gender === gender) && (category === 'all' || r.category === category)).slice(0, 30);
  }, [realRunners, snap, dist, gender, category, raceYear, event]);
  // Only offer categories that actually have someone in them for this
  // distance — an empty "50-59" pill nobody can ever tap into is just
  // clutter.
  const availableCategories = uM(() => {
    if (!realRunners) return [];
    const set = new Set(realRunners.filter(r => r.distance === dist && !r.dnf).map(r => ageCategoryFor(r.birthYear, raceYear)).filter(Boolean));
    const order = ['<20', '20-29', '30-39', '40-49', '50-59', '60-69', '70+'];
    return order.filter(c => set.has(c));
  }, [realRunners, dist, raceYear]);
  function fmtElapsed(ms) {
    if (ms == null || !isFinite(ms)) return '';
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }
  // "+12:34" / "-" — never shown for the actual leader (diff 0 against
  // themself reads as noise, not information).
  function fmtDiff(ms) {
    if (ms == null || !isFinite(ms) || ms <= 0) return null;
    return `+${fmtElapsed(ms)}`;
  }
  function fmtPace(minPerKm) {
    if (minPerKm == null || !isFinite(minPerKm)) return null;
    const mi = prefs && prefs.distance === 'mi';
    const min = mi ? minPerKm * 1.609344 : minPerKm;
    const m = Math.floor(min);
    const s = Math.round((min - m) * 60);
    return `${m}:${String(s).padStart(2, '0')}/${mi ? 'mi' : 'กม.'}`;
  }
  // "9.4km · คาดถึง [จุดถัดไป] ~14:05" — an estimate, not a promise:
  // extrapolates the current leader's own average pace so far (from gun
  // time to now, over distance actually covered) forward to the next
  // checkpoint. Real segments vary in difficulty, so this can only ever
  // be a rough guide, not a guarantee — phrased as "คาดว่า" (expected)
  // rather than a bare time for that reason.
  const etaInfo = uM(() => {
    if (!realRunners || !event) return null;
    const distRunners = realRunners.filter(r => r.distance === dist && !r.dnf);
    const active = distRunners.filter(r => !(r.checkins || []).some(c => c.cp === 'finish') && (r.progressKm || 0) > 0);
    if (!active.length) return null;
    const leader = active.reduce((best, r) => ((r.progressKm || 0) > (best.progressKm || 0) ? r : best), active[0]);
    const combine = window.eventStatus && window.eventStatus.combineDateTime;
    const distDef = (event.distances || []).find(d => d.label === dist);
    const gunMs = distDef && distDef.cpTimes && combine ? combine(event.raceDateISO, distDef.cpTimes.start) : null;
    if (gunMs == null || !leader.progressKm) return null;
    const nowMs = Date.now();
    const paceMinPerKm = ((nowMs - gunMs) / 60000) / leader.progressKm;
    if (!isFinite(paceMinPerKm) || paceMinPerKm <= 0) return null;
    const totalKm = parseFloat(dist) || 0;
    const cps = [...(event.checkpoints || []).map(cp => ({ label: cp.label, km: parseFloat(cp.km) || 0 })), { label: 'เส้นชัย', km: totalKm }]
      .sort((a, b) => a.km - b.km);
    const next = cps.find(cp => cp.km > leader.progressKm);
    if (!next) return null;
    const etaMs = nowMs + (next.km - leader.progressKm) * paceMinPerKm * 60000;
    return { nextLabel: next.label, leaderKm: leader.progressKm, etaMs };
  }, [realRunners, event, dist]);
  function fmtClock(ms) {
    const d = new Date(ms);
    return fmtClockPref(`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`, prefs);
  }
  return (
    <PullToRefresh onRefresh={() => window.runnerStore && window.runnerStore.refresh()} style={{ flex: 1, minHeight: 0, padding: '14px 18px 90px' }}>
      <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
        {distLabels.map(d => (
          <div key={d} onClick={() => setDist(d)} style={{ padding: '6px 12px', borderRadius: 999, fontSize: 12, fontWeight: 700, cursor: 'pointer',
            background: dist === d ? C.brand : '#fff', color: dist === d ? '#fff' : C.text, border: `1px solid ${dist === d ? C.brand : C.border}` }}>{d}</div>
        ))}
        <div style={{ flex: 1 }}/>
        <div style={{ display: 'flex', gap: 4 }}>
          {[['all', 'ทั้งหมด'], ['m', 'ชาย'], ['f', 'หญิง']].map(([k, l]) => (
            <div key={k} onClick={() => setGender(k)} style={{ padding: '6px 10px', borderRadius: 999, fontSize: 11, fontWeight: 600, cursor: 'pointer',
              background: gender === k ? C.bg : 'transparent', color: gender === k ? C.brandDk : C.muted }}>{l}</div>
          ))}
        </div>
      </div>
      {/* Only shows up once at least one registered runner for this
          distance has a birth year on file — nothing to filter by
          otherwise. Existing accounts self-heal this onto their roster
          record the next time they open their own Runner Space (see
          openRunnerSpace), once they've filled it in on Profile. */}
      {availableCategories.length > 0 && (
        <div style={{ display: 'flex', gap: 4, marginBottom: 10, overflowX: 'auto' }}>
          {[['all', 'ทุกช่วงอายุ'], ...availableCategories.map(c => [c, c])].map(([k, l]) => (
            <div key={k} onClick={() => setCategory(k)} style={{ padding: '5px 10px', borderRadius: 999, fontSize: 10.5, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap',
              background: category === k ? C.brandDk : 'transparent', color: category === k ? '#fff' : C.muted, border: `1px solid ${category === k ? C.brandDk : C.border}` }}>{l}</div>
          ))}
        </div>
      )}
      {etaInfo && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10, padding: '8px 12px',
          background: '#fdf0d6', border: '1px solid #f0d9a0', borderRadius: 10, fontSize: 11, color: '#7c4a03' }}>
          <span>🏃</span>
          <span>ผู้นำอยู่ที่ {fmtDistPref(etaInfo.leaderKm, prefs)} · คาดถึง <b>{etaInfo.nextLabel}</b> เวลา <b>{fmtClock(etaInfo.etaMs)}</b> น.</span>
        </div>
      )}
      {rows.map(r => {
        // Filtering to a specific age category is the strongest signal of
        // what someone wants to see ranked by — that wins over gender,
        // which wins over the plain overall rank. Whichever one isn't the
        // big badge still shows on the small line under the name (see
        // r.category below) so nothing's ever fully hidden.
        const primaryRank = category !== 'all' ? (r.rankCategory || r.rankOverall)
          : gender !== 'all' ? (r.rankGender || r.rankOverall)
          : r.rankOverall;
        const diffStr = fmtDiff(r.diffToLeaderMs);
        const paceStr = fmtPace(r.paceMinPerKm);
        return (
          <div key={r.bib} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 4px', borderBottom: `1px solid ${C.border}` }}>
            <span style={{ width: 26, flexShrink: 0, fontFamily: C.mono, fontWeight: 700, color: primaryRank <= 3 ? C.brandDk : C.muted, fontSize: 13 }}>
              {primaryRank === 1 ? '🥇' : primaryRank === 2 ? '🥈' : primaryRank === 3 ? '🥉' : `#${primaryRank}`}
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
              {r.finished
                ? <span style={{ fontFamily: C.mono, fontSize: 11, color: C.text, fontWeight: 700 }}>{fmtElapsed(r.elapsedMs)}</span>
                : <span style={{ fontFamily: C.mono, fontSize: 11, color: C.muted }}>{fmtDistPref(r.progressKm, prefs)}</span>}
              {paceStr && <span style={{ fontFamily: C.mono, fontSize: 9.5, color: C.muted }}>{paceStr}</span>}
              {diffStr && <span style={{ fontFamily: C.mono, fontSize: 9.5, color: '#b45309' }}>{diffStr}</span>}
            </div>
          </div>
        );
      })}
    </PullToRefresh>
  );
}

// Static route/elevation overview for whichever distance is selected in
// Ranking — no runner marker or live position, just the course itself
// (unlike RouteTab, which is always about one specific runner's progress).
function RouteOverviewMap({ course, event }) {
  const mapRef = uR(null);
  const mapObj = uR(null);
  uE(() => {
    if (!course || !window.L || !mapRef.current) return;
    if (mapObj.current) { mapObj.current.remove(); mapObj.current = null; }
    const L = window.L;
    const pts = course.points.map(p => [p[0], p[1]]);
    const map = L.map(mapRef.current, { zoomControl: false, attributionControl: false }).fitBounds(pts);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png').addTo(map);
    L.polyline(pts, { color: C.brand, weight: 4 }).addTo(map);
    function nearestPoint(km) {
      let best = course.points[0], bestDiff = Infinity;
      for (const p of course.points) {
        const diff = Math.abs(p[3] - km);
        if (diff < bestDiff) { bestDiff = diff; best = p; }
      }
      return best;
    }
    function addCpMarker(km, label, color) {
      const p = nearestPoint(km);
      L.marker([p[0], p[1]], { icon: L.divIcon({ className: '', iconSize: null, html:
        `<div style="transform:translate(-50%,-100%);background:${color};color:#fff;font:700 10px 'JetBrains Mono',monospace;padding:3px 7px;border-radius:999px;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,0.35);white-space:nowrap;">${label}</div>` }) }).addTo(map);
    }
    addCpMarker(0, 'START', C.brand);
    ((event && event.checkpoints) || []).forEach(cp => addCpMarker(parseFloat(cp.km) || 0, cp.label, C.orange));
    addCpMarker(course.totalKm, 'FINISH', '#9b1c10');
    mapObj.current = map;
    return () => { map.remove(); mapObj.current = null; };
  }, [course, event]);
  return (
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto', overscrollBehavior: 'contain', display: 'flex', flexDirection: 'column' }}>
      <div ref={mapRef} style={{ flex: 1, minHeight: 220, background: '#eee' }}/>
      <div style={{ padding: '14px 18px 90px', background: '#fff' }}>
        <Kicker>Elevation</Kicker>
        {course && <ElevationSvg course={course} progressKm={null} checkpoints={(event && event.checkpoints) || []}/>}
      </div>
    </div>
  );
}

// Status text for a real runner-store record (no live GPS position yet —
// see AppShell's Track tab notes — so this reflects checkpoint progress,
// same basis as Results/Ranking).
function runnerStatusLabel(r) {
  if (r.dnf) return 'DNF';
  if ((r.checkins || []).some(c => c.cp === 'finish')) return 'เข้าเส้นชัยแล้ว';
  if ((r.checkins || []).length) return 'กำลังวิ่งอยู่';
  return 'ยังไม่เริ่ม';
}
// AvatarCircle's small overlay badge — undefined (no badge) before the
// runner has any checkin yet, so the badge only ever appears once there's
// something worth signalling.
function runnerAvatarStatus(r) {
  if (r.dnf) return undefined;
  if ((r.checkins || []).some(c => c.cp === 'finish')) return 'finished';
  if ((r.checkins || []).length) return 'running';
  return undefined;
}
// A small pill badge for the two states worth calling out explicitly next
// to a runner's name — DNF and finished. "กำลังวิ่งอยู่"/"ยังไม่เริ่ม" already
// have the small running-icon overlay on the avatar itself (see
// runnerAvatarStatus) and don't need a second, louder indicator here.
function RunnerStatusBadge({ runner }) {
  if (runner.dnf) return (
    <span style={{ flexShrink: 0, padding: '2px 8px', borderRadius: 999, fontSize: 10.5, fontWeight: 700, fontFamily: C.mono, background: '#fde3e0', color: '#9b1c10' }}>DNF</span>
  );
  if ((runner.checkins || []).some(c => c.cp === 'finish')) return (
    <span style={{ flexShrink: 0, padding: '2px 8px', borderRadius: 999, fontSize: 10.5, fontWeight: 700, fontFamily: C.mono, background: '#dcefe3', color: C.brandDk }}>🏁 FINISH</span>
  );
  return null;
}

// Viewing several friends' GPS at once means one Leaflet map + N live-position
// Firestore listeners open at the same time on the viewer's own phone — fine
// for a handful, but letting it scale to "everyone in the race" would be a
// real battery/data cost with sharply diminishing usefulness on a crowded
// map. 10 is generous for the actual use case (a group of friends running
// together) without inviting that.
const MULTI_MAP_LIMIT = 10;
function FriendsTab({ eventId, event, followedBib, favBibs, onAddFavorite, onRemoveFavorite, onFollow }) {
  const [runners, setRunners] = uS(() => (eventId && window.runnerStore ? window.runnerStore.listRunners(eventId) : []));
  const [detailBib, setDetailBib] = uS(null);
  const [multiMode, setMultiMode] = uS(false);
  const [multiSel, setMultiSel] = uS([]);
  const [showMultiMap, setShowMultiMap] = uS(false);
  uE(() => {
    if (!eventId || !window.runnerStore) return;
    const refresh = () => setRunners(window.runnerStore.listRunners(eventId));
    refresh();
    window.addEventListener('trt:runners-updated', refresh);
    return () => window.removeEventListener('trt:runners-updated', refresh);
  }, [eventId]);

  const followed = runners.find(r => r.bib === followedBib);
  const favs = uM(() => favBibs.map(bib => runners.find(r => r.bib === bib)).filter(Boolean), [runners, favBibs]);
  const detail = runners.find(r => r.bib === detailBib);
  const multiRunners = uM(() => multiSel.map(bib => favs.find(r => r.bib === bib)).filter(Boolean), [favs, multiSel]);

  function toggleMultiMode() {
    setMultiMode(v => !v);
    setMultiSel([]);
  }
  function toggleMultiSel(bib) {
    setMultiSel(sel => {
      if (sel.includes(bib)) return sel.filter(b => b !== bib);
      if (sel.length >= MULTI_MAP_LIMIT) return sel; // silently capped — the count badge already shows N/10
      return [...sel, bib];
    });
  }

  return (
    <PullToRefresh onRefresh={() => window.runnerStore && window.runnerStore.refresh()}
      style={{ flex: 1, minHeight: 0, padding: '14px 18px 90px', display: 'flex', flexDirection: 'column', gap: 14 }}>
      {followed && (
        <div>
          <div style={{ fontFamily: C.mono, fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: C.muted, marginBottom: 6 }}>กำลังติดตามอยู่</div>
          <div onClick={() => setDetailBib(followed.bib)} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 10, background: '#fff', border: `1px solid ${C.border}`, borderRadius: 12, boxShadow: '0 1px 3px rgba(31,42,28,0.08)', cursor: 'pointer' }}>
            <AvatarCircle size={36} photo={followed.avatarPhoto} initial={followed.nickname[0]} status={runnerAvatarStatus(followed)}/>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 14, fontWeight: 600 }}>{followed.nickname}</div>
              <div style={{ fontFamily: C.mono, fontSize: 10.5, color: C.muted }}>bib {followed.bib} · {followed.distance} · {runnerStatusLabel(followed)}</div>
            </div>
          </div>
        </div>
      )}

      <div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, gap: 8 }}>
          <div style={{ fontFamily: C.mono, fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: C.muted }}>เพื่อนที่ favourite ({favs.length})</div>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            {favs.length > 1 && (
              <button onClick={toggleMultiMode} style={{ padding: '6px 10px', background: multiMode ? C.brand : 'transparent', border: `1px solid ${multiMode ? C.brand : C.border}`, borderRadius: 8, fontFamily: C.mono, fontSize: 10.5, fontWeight: 700, color: multiMode ? '#fff' : C.brand, cursor: 'pointer', whiteSpace: 'nowrap' }}>{multiMode ? '✕ ยกเลิก' : '📍 ดูพร้อมกัน'}</button>
            )}
            {!multiMode && <button onClick={onAddFavorite} style={{ padding: '6px 10px', background: 'transparent', border: `1px solid ${C.border}`, borderRadius: 8, fontFamily: C.mono, fontSize: 10.5, fontWeight: 700, color: C.brand, cursor: 'pointer', whiteSpace: 'nowrap' }}>♥ เพิ่มเพื่อน</button>}
          </div>
        </div>
        {favs.length === 0 && <EmptyState icon="💚" text="ยังไม่มีเพื่อนที่ favourite" sub={'กด "♥ เพิ่มเพื่อน"'} style={{ background: '#fff', border: `1px solid ${C.border}`, borderRadius: 12, padding: 24 }}/>}
        {favs.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {favs.map(r => {
              const checked = multiSel.includes(r.bib);
              return (
                <div key={r.bib} onClick={() => multiMode ? toggleMultiSel(r.bib) : setDetailBib(r.bib)} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 10, background: '#fff', border: `1px solid ${checked ? C.brand : C.border}`, borderRadius: 12, boxShadow: '0 1px 3px rgba(31,42,28,0.08)', cursor: 'pointer' }}>
                  {multiMode && (
                    <div style={{ width: 20, height: 20, borderRadius: 6, border: `1.6px solid ${checked ? C.brand : C.border}`, background: checked ? C.brand : 'transparent', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 700, flexShrink: 0 }}>{checked ? '✓' : ''}</div>
                  )}
                  <AvatarCircle size={36} photo={r.avatarPhoto} initial={r.nickname[0]} status={runnerAvatarStatus(r)}/>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 600 }}>{r.nickname}</div>
                    <div style={{ fontFamily: C.mono, fontSize: 10.5, color: C.muted }}>bib {r.bib} · {r.distance} · {runnerStatusLabel(r)}</div>
                  </div>
                  {/* Switches Route tab's checkpoint view to this friend
                      directly — used to only be reachable by backing all
                      the way out to the Event tab and re-picking a name
                      from "follow the race" scratch. Only spectators (not
                      a registered runner's own session) have anyone to
                      switch to here at all — see onFollow's null for a
                      runner's own session in AppShell. */}
                  {!multiMode && onFollow && r.bib !== followedBib && (
                    <button onClick={e => { e.stopPropagation(); onFollow(r.bib); }} style={{ padding: '5px 9px', background: 'transparent', border: `1px solid ${C.brand}`, borderRadius: 8, fontFamily: C.mono, fontSize: 10, fontWeight: 700, color: C.brand, cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0 }}>ติดตาม</button>
                  )}
                  {!multiMode && <span onClick={e => { e.stopPropagation(); onRemoveFavorite(r.bib); }} style={{ fontSize: 18, cursor: 'pointer', color: '#e0453e', lineHeight: 1 }}>♥</span>}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {multiMode && multiSel.length > 0 && (
        <div style={{ position: 'fixed', left: 18, right: 18, bottom: 78, zIndex: 5 }}>
          <Btn variant="primary" onClick={() => setShowMultiMap(true)}>📍 ดูบนแผนที่เดียวกัน ({multiSel.length}/{MULTI_MAP_LIMIT})</Btn>
        </div>
      )}

      {detail && <FriendDetailSheet runner={detail} eventId={eventId} event={event} onClose={() => setDetailBib(null)}
        onFollow={onFollow && detail.bib !== followedBib ? () => { onFollow(detail.bib); setDetailBib(null); } : null}/>}
      {showMultiMap && <FriendsMultiMapSheet runners={multiRunners} eventId={eventId} event={event} onClose={() => setShowMultiMap(false)}/>}
    </PullToRefresh>
  );
}

// Tapping a friend card shows their track progress right here instead of
// trying to switch the whole app into "spectator mode" — a signed-in
// runner's session can only ever be a runner or a spectator, not both, so
// following a friend from inside your own Track tab needs its own lighter
// view rather than reusing the full follow-a-race flow.
// Full-screen (not a small bottom sheet, as this used to be) with its own
// 4 sub-tabs — LiveTrail's own runner detail page shape (info/splits/map/
// trophy). A GPS dot or a bare stat grid alone doesn't say *how* someone's
// doing (on pace, stuck, close to cutoff, how their own past races went);
// this pulls all of that into one place instead of scattering it across
// separate sheets someone had to know to go looking for.
// embedded — used directly as the spectator's main Route tab content
// (AppShell already shows its own back-arrow/Brand/profile header above
// this, and there's no "close" concept for a main tab) instead of as an
// overlay sheet opened from Friends. Drops the ✕ button and the
// absolute-positioned overlay chrome; everything else (avatar/name/tabs/
// content) is identical, so "follow the race" and "tap a friend" land on
// the exact same screen shape instead of two that drifted apart.
function FriendDetailSheet({ runner: r, eventId, event, onClose, onFollow, embedded }) {
  const prefs = useUnitPrefs();
  const [tab, setTab] = uS('info');
  const cks = r.checkins || [];
  const last = cks[cks.length - 1];
  const TABS = [['info', 'ℹ️ ข้อมูล'], ['splits', '⏱ Splits'], ['map', '🗺️ แผนที่'], ['trophy', '🏆 ประวัติ']];
  const course = useCourse(event, r.distance);
  const combine = window.eventStatus && window.eventStatus.combineDateTime;
  const headerAgeCategory = ageCategoryFor(r.birthYear, event && event.raceDateISO ? parseInt(event.raceDateISO.slice(0, 4), 10) : new Date().getFullYear());
  // Average pace and "diff to leader" — same math RankingTab already uses
  // (measured at the same checkpoint both runners have actually reached,
  // not a raw live gap), scoped down to just this one runner instead of
  // ranking the whole field. Rest time deliberately excluded — our data
  // model only stores one checkin per checkpoint (no separate arrival/
  // departure), so "time spent resting" genuinely isn't measurable, not
  // just left out for space.
  const { avgPaceLabel, diffToLeaderMs } = uM(() => {
    if (!event || !window.runnerStore) return { avgPaceLabel: '—', diffToLeaderMs: null };
    const distDef = (event.distances || []).find(d => d.label === r.distance);
    const gunMs = distDef && distDef.cpTimes && combine ? combine(event.raceDateISO, distDef.cpTimes.start) : null;
    const peers = window.runnerStore.listRunners(eventId).filter(p => p.distance === r.distance && !p.dnf);
    const bestAtCp = {};
    peers.forEach(p => (p.checkins || []).forEach(c => {
      const ms = combine ? combine(event.raceDateISO, c.t, gunMs) : null;
      if (ms != null && (bestAtCp[c.cp] == null || ms < bestAtCp[c.cp])) bestAtCp[c.cp] = ms;
    }));
    const finished = cks.some(c => c.cp === 'finish');
    const finishCk = cks.find(c => c.cp === 'finish');
    const finishMs = finishCk && combine ? combine(event.raceDateISO, finishCk.t, gunMs) : null;
    const endMs = finished ? finishMs : (r.dnf ? null : Date.now());
    const elapsedMs = (gunMs != null && endMs != null) ? endMs - gunMs : null;
    const pace = (elapsedMs != null && r.progressKm) ? (elapsedMs / 60000) / r.progressKm : null;
    const paceLabel = fmtPacePref(pace, prefs) || '—';
    const lastMs = last && combine ? combine(event.raceDateISO, last.t, gunMs) : null;
    const diff = finished
      ? (bestAtCp.finish != null && finishMs != null ? finishMs - bestAtCp.finish : null)
      : (last && bestAtCp[last.cp] != null && lastMs != null ? lastMs - bestAtCp[last.cp] : null);
    return { avgPaceLabel: paceLabel, diffToLeaderMs: diff };
  }, [event, eventId, r, cks, last, combine, prefs]);
  function fmtDiff(ms) {
    if (ms == null || !isFinite(ms) || ms <= 0) return '—';
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return `+${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return (
    <div style={embedded
      ? { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }
      : { position: 'absolute', inset: 0, zIndex: 10, background: '#fff', display: 'flex', flexDirection: 'column', animation: 'trtFadeIn 0.18s ease' }}>
      {/* Not embedded (opened as an overlay from Friends, straight over
          whatever else is on screen) sits directly under the notch/Dynamic
          Island with nothing else reserving that space — embedded already
          has AppShell's own header doing that above it. */}
      <div style={{ flexShrink: 0, position: 'relative', display: 'flex', alignItems: 'center', padding: '16px 18px',
        paddingTop: embedded ? 16 : 'max(16px, env(safe-area-inset-top))', borderBottom: `1px solid ${C.border}` }}>
        {!embedded && <div onClick={onClose} style={{ width: 30, height: 30, borderRadius: 10, border: `1.6px solid ${C.border}`, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', fontSize: 14, flexShrink: 0, zIndex: 1 }}>‹</div>}
        {/* Bib chip — a race-plate look (border + a small bolt dot in each
            corner) like LiveTrail's own, centered absolutely against the
            whole row so the back button on one side (only present when
            not embedded) can't push it off-center. */}
        <div style={{ position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)',
          padding: '5px 16px', border: `1.5px solid ${C.border}`, borderRadius: 6,
          fontFamily: C.mono, fontSize: 15, fontWeight: 800, color: C.text, background: '#fafaf8' }}>
          {['tl', 'tr', 'bl', 'br'].map(pos => (
            <span key={pos} style={{ position: 'absolute', width: 4, height: 4, borderRadius: 999, background: C.mute2,
              top: pos[0] === 't' ? 3 : 'auto', bottom: pos[0] === 'b' ? 3 : 'auto',
              left: pos[1] === 'l' ? 3 : 'auto', right: pos[1] === 'r' ? 3 : 'auto' }}/>
          ))}
          {r.bib}
        </div>
      </div>
      <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 12, padding: '14px 18px', borderBottom: `1px solid ${C.border}` }}>
        <AvatarCircle size={48} fontSize={18} photo={r.avatarPhoto} initial={r.nickname[0]} status={runnerAvatarStatus(r)}/>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{ fontSize: 17, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.nickname}</div>
            <RunnerStatusBadge runner={r}/>
          </div>
          {/* Flag + age category + distance/gender all on this one line —
              matches LiveTrail's own "🇫🇷🇮🇹 M1 H" row under the name.
              Age category only shows once a birth year is on file (same
              "not everyone has filled this in" treatment as Ranking's own
              age-category filter). */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontFamily: C.mono, fontSize: 11, color: C.muted }}>
            {r.nationality && <CountryFlag code={r.nationality} size={14}/>}
            <span>
              {headerAgeCategory ? `${headerAgeCategory} · ` : ''}
              {r.distance}{r.gender ? ` · ${r.gender === 'f' ? 'หญิง' : 'ชาย'}` : ''}
            </span>
          </div>
        </div>
      </div>
      <div style={{ flexShrink: 0, display: 'flex', borderBottom: `1px solid ${C.border}` }}>
        {TABS.map(([k, l]) => (
          <div key={k} onClick={() => setTab(k)} style={{ flex: 1, textAlign: 'center', padding: '10px 0', cursor: 'pointer',
            fontSize: 11.5, fontWeight: 700, color: tab === k ? C.brandDk : C.muted, borderBottom: `2px solid ${tab === k ? C.brand : 'transparent'}` }}>{l}</div>
        ))}
      </div>
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', overscrollBehavior: 'contain', background: C.bg }}>
        {tab === 'info' && (
          <div style={{ padding: '18px 18px 24px', display: 'flex', flexDirection: 'column', gap: 14 }}>
            {event && event.name && <div style={{ fontSize: 19, fontWeight: 800, color: C.text }}>{event.name}</div>}
            {course && (
              <FramedSection title="เส้นทาง">
                <ElevationSvg course={course} progressKm={r.progressKm || 0} checkpoints={(event && event.checkpoints) || []} height={110}/>
              </FramedSection>
            )}
            <FramedSection title="สถานะปัจจุบัน">
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
                <Stat label="ระยะที่วิ่งไปแล้ว" value={fmtDistPref(r.progressKm || 0, prefs)}/>
                <Stat label="สถานะ" value={runnerStatusLabel(r)}/>
              </div>
              <div style={{ fontFamily: C.mono, fontSize: 9.5, letterSpacing: '0.08em', textTransform: 'uppercase', color: C.muted, margin: '14px 0 6px' }}>เช็คอินล่าสุด</div>
              {last
                ? <div style={{ fontSize: 13.5 }}>{cpCheckinLabel(last.cp)} · <span style={{ fontFamily: C.mono, color: C.muted }}>{fmtClockPref(last.t, prefs)} น.</span></div>
                : <div style={{ fontSize: 13, color: C.muted }}>ยังไม่มีการเช็คอิน</div>}
            </FramedSection>
            <FramedSection title="RUNNER INFO">
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
                <Stat label="เพซเฉลี่ย" value={avgPaceLabel}/>
                <Stat label="ห่างจากที่ 1" value={fmtDiff(diffToLeaderMs)}/>
              </div>
            </FramedSection>
            {/* Not shown when embedded — this screen already *is* the main
                Route tab at that point, so "set as main tracked runner"
                would be a no-op. */}
            {onFollow && !embedded && (
              <>
                <Btn variant="primary" onClick={onFollow}>⭐ ตั้งเป็นคนที่ติดตามหลัก</Btn>
                <div style={{ fontSize: 11, color: C.muted, marginTop: 8, textAlign: 'center' }}>จะโชว์ในแท็บ Route หลักของแอพ พร้อมกราฟความสูง/เช็คพอยต์</div>
              </>
            )}
          </div>
        )}
        {tab === 'splits' && <CheckpointSplitsList runner={r} event={event}/>}
        {/* FriendMapSheet is itself a full position:absolute inset:0 screen
            with its own header/close — nested here it covers this screen's
            own header/tab bar while open, which is fine: its own ✕ just
            switches back to the info tab, revealing them again. Simpler
            and lower-risk than reworking it into a plain embeddable view
            just for this one spot. */}
        {tab === 'map' && <FriendMapSheet runner={r} eventId={eventId} event={event} onClose={() => setTab('info')}/>}
        {tab === 'trophy' && (
          <div style={{ padding: '18px 22px' }}>
            {r.uid
              ? <RaceHistorySection uid={r.uid}/>
              : <EmptyState icon="🏆" text="ไม่มีประวัติให้แสดง" sub="นักวิ่งคนนี้ลงทะเบียนแบบไม่ได้ล็อกอิน จึงเชื่อมประวัติข้ามงานไม่ได้"/>}
          </div>
        )}
      </div>
    </div>
  );
}
// A friend's live position on the course — separate from FriendDetailSheet
// (checkpoint stats only) because loading a Leaflet map + live GPS listener
// for every favourite isn't free; only do it for the one friend actually
// being looked at, on demand.
function FriendMapSheet({ runner, eventId, event, onClose }) {
  const course = useCourse(event, runner.distance);
  const livePos = useLivePos(eventId, runner.bib);
  const mapHostRef = uR(null);
  const mapObjRef = uR(null);
  const markerRef = uR(null);

  uE(() => {
    if (!course || !window.L || !mapHostRef.current || mapObjRef.current) return;
    const L = window.L;
    const pts = course.points.map(p => [p[0], p[1]]);
    const map = L.map(mapHostRef.current, { zoomControl: false, attributionControl: false }).fitBounds(pts);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png').addTo(map);
    L.polyline(pts, { color: C.brand, weight: 4 }).addTo(map);
    // Same START/checkpoint/FINISH pills as the runner's own Route tab (see
    // RouteTab's addCpMarker) — this map only ever drew the course line and
    // the friend's own position, with no water-station/checkpoint markers
    // at all.
    function nearestPoint(km) {
      let best = course.points[0], bestDiff = Infinity;
      for (const p of course.points) {
        const diff = Math.abs(p[3] - km);
        if (diff < bestDiff) { bestDiff = diff; best = p; }
      }
      return best;
    }
    const placed = [];
    function addCpMarker(km, label, color) {
      const p = nearestPoint(km);
      const overlapping = placed.filter(q => Math.abs(q.lat - p[0]) < 0.0005 && Math.abs(q.lon - p[1]) < 0.0005).length;
      placed.push({ lat: p[0], lon: p[1] });
      const dx = overlapping * 46;
      L.marker([p[0], p[1]], { icon: L.divIcon({ className: '', iconSize: null, html:
        `<div style="transform:translate(calc(-50% + ${dx}px),-100%);background:${color};color:#fff;font:700 10px 'JetBrains Mono',monospace;padding:3px 7px;border-radius:999px;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,0.35);white-space:nowrap;">${label}</div>` }) }).addTo(map);
    }
    addCpMarker(0, 'START', C.brand);
    ((event && event.checkpoints) || []).forEach(cp => addCpMarker(parseFloat(cp.km) || 0, cp.label, C.orange));
    addCpMarker(course.totalKm, 'FINISH', '#9b1c10');
    const idx = Math.min(course.points.length - 1, Math.round(((runner.progressKm || 0) / course.totalKm) * course.points.length));
    const pos = course.points[idx];
    markerRef.current = L.circleMarker([pos[0], pos[1]], { radius: 8, color: '#fff', weight: 2, fillColor: C.orange, fillOpacity: 1 }).addTo(map);
    mapObjRef.current = map;
    setTimeout(() => map.invalidateSize(), 60);
  }, [course]);

  // Prefer any last-known GPS fix from Firestore over the checkpoint-
  // interpolated point, even once it's gone stale — that reads as "GPS
  // signal lost around here," which is what actually happened, instead of
  // a misleading jump back to wherever they last scanned/auto-checked-in.
  // This used to cache the last fresh fix in a plain useRef, but this
  // sheet only mounts on demand (see the file note above) — every reopen
  // started that ref empty again, so a fix that had merely gone stale
  // (not actually missing from Firestore) still fell all the way back to
  // the checkpoint position until a brand new fix happened to land.
  // Firestore's livePos doc already holds the real last position
  // regardless of age, so there's no need to remember it separately here.
  // ...UNLESS a checkpoint scan is newer than that GPS fix — see the same
  // fix's comment on RouteTab above, this sheet had the identical bug
  // (dot stuck at the checkpoint before a GPS dead zone even after the
  // runner clearly scanned in further along the course).
  const lastCheckinMs = eventCheckinMs(event, runner.checkins && runner.checkins[runner.checkins.length - 1]);
  const checkinNewerThanGps = lastCheckinMs != null && (!livePos || !livePos.at || lastCheckinMs > livePos.at);
  uE(() => {
    if (!mapObjRef.current || !markerRef.current || !course) return;
    if (livePos && livePos.lat != null && livePos.lon != null && !checkinNewerThanGps) {
      markerRef.current.setLatLng([livePos.lat, livePos.lon]);
    } else {
      const idx = Math.min(course.points.length - 1, Math.round(((runner.progressKm || 0) / course.totalKm) * course.points.length));
      const pos = course.points[idx];
      markerRef.current.setLatLng([pos[0], pos[1]]);
    }
  }, [course, runner.progressKm, livePos && livePos.lat, livePos && livePos.lon, livePos && livePos.at, checkinNewerThanGps]);

  const gpsFresh = livePos && livePos.at && (Date.now() - livePos.at) < 2 * 60 * 1000 && livePos.lat != null;
  // Same GPS-preferred/checkpoint-fallback rule as the map dot above,
  // projected onto the 1-D km axis instead of raw lat/lon — projects off
  // of any fix livePos has regardless of age, same reasoning as the map
  // dot fix above (this used to gate on gpsFresh and remember the last
  // on-course km in a useRef, both reset by this sheet's on-demand
  // remounting).
  const gpsProjection = (livePos && livePos.lat != null && livePos.lon != null && course && !checkinNewerThanGps)
    ? nearestKmForPoint(course.points, livePos.lat, livePos.lon, runner.progressKm) : null;
  const elevationKm = (gpsProjection && gpsProjection.distKm < ON_COURSE_KM) ? gpsProjection.km : (runner.progressKm || 0);
  // Collapsible, LiveTrail-style (a chevron at the map/elevation boundary
  // to hide it and get the map's own screen space back) — shown by
  // default since that's the more useful starting state on a screen this
  // size, same as RouteTab's own elevation panel.
  const [elevOpen, setElevOpen] = uS(true);
  function recenterToRunner() {
    const map = mapObjRef.current, marker = markerRef.current;
    if (!map || !marker) return;
    map.flyTo(marker.getLatLng(), Math.max(map.getZoom(), 15));
  }

  return (
    <div style={{ position: 'absolute', inset: 0, zIndex: 10, background: '#fff', display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '16px 18px', borderBottom: `1px solid ${C.border}` }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 15, fontWeight: 700 }}>{runner.nickname}</div>
          <div style={{ fontFamily: C.mono, fontSize: 10.5, color: gpsFresh ? C.brand : C.muted }}>{gpsFresh ? '🟢 GPS สด' : '⚪ ไม่มี GPS สด · แสดงตำแหน่งล่าสุดที่หลุดสัญญาณ'}</div>
        </div>
        <div onClick={onClose} style={{ width: 30, height: 30, borderRadius: 10, border: `1.6px solid ${C.border}`, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', fontSize: 14, flexShrink: 0 }}>✕</div>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', overscrollBehavior: 'contain', display: 'flex', flexDirection: 'column' }}>
        <div style={{ position: 'relative', flex: 1, minHeight: 220 }}>
          {!course && <SkeletonBox radius={0} style={{ position: 'absolute', inset: 0 }}/>}
          <div ref={mapHostRef} style={{ position: 'absolute', inset: 0, background: '#eee', display: course ? 'block' : 'none' }}/>
          {course && (
            <div onClick={recenterToRunner} style={{ position: 'absolute', bottom: 12, right: 12, zIndex: 400,
              width: 40, height: 40, borderRadius: 999, background: '#fff', boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
              display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
              <svg width="19" height="19" viewBox="0 0 24 24" fill={C.text}><path d="M12 2 L20 20 L12 15.5 L4 20 Z"/></svg>
            </div>
          )}
          {course && (
            <div onClick={() => setElevOpen(v => !v)} style={{ position: 'absolute', bottom: 12, left: '50%', transform: 'translateX(-50%)', zIndex: 400,
              width: 34, height: 22, borderRadius: 999, background: '#fff', boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
              display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', fontSize: 11, color: C.text }}>
              {elevOpen ? '▾' : '▴'}
            </div>
          )}
        </div>
        {course && elevOpen && (
          <div style={{ padding: '14px 18px 24px', background: '#fff', flexShrink: 0 }}>
            <Kicker>Elevation</Kicker>
            <ElevationSvg course={course} progressKm={elevationKm} checkpoints={(event && event.checkpoints) || []}/>
          </div>
        )}
      </div>
    </div>
  );
}
// Distinct marker colors per runner, cycled by selection order — same
// length as MULTI_MAP_LIMIT so no two runners on one map ever share a color.
const MULTI_MAP_COLORS = ['#2d6a4f', '#e07a3e', '#0369a1', '#9b1c10', '#7c4a03', '#6d28d9', '#be185d', '#065f46', '#1f4d39', '#357a5c'];

// Several friends on one map at once — separate from FriendMapSheet (one
// runner) because the course-loading and live-position plumbing differ:
// runners here can be on different distances (different paths on a course
// that branches, e.g. the 11K turns around before the 22K/29K hill loop),
// so this uses window.courseGeo.buildEventCoursePaths — the same
// per-distance-path + shared-overview-course engine Live Monitor already
// relies on — instead of useCourse's single-distance course. And with a
// variable-length runner list, live positions can't be subscribed via the
// useLivePos hook (a fixed number of hook calls is required per render) —
// each runner's Firestore doc is watched directly instead, all torn down
// together on unmount.
function FriendsMultiMapSheet({ runners, eventId, event, onClose }) {
  const prefs = useUnitPrefs();
  const [coursePaths, setCoursePaths] = uS(null);
  const [liveByBib, setLiveByBib] = uS({});
  // Same "don't guess at a checkpoint before real data has loaded" lesson
  // as Live Monitor's livePosReady — becomes true once every selected
  // runner's livePos doc has reported at least once (Firestore's
  // onSnapshot always fires once immediately, even for a doc that doesn't
  // exist, so this reliably converges instead of hanging on someone with
  // no GPS data at all).
  const [liveReady, setLiveReady] = uS(false);
  const mapHostRef = uR(null);
  const mapObjRef = uR(null);
  const markersRef = uR(new Map());

  uE(() => {
    let cancelled = false;
    if (event && window.courseGeo) {
      window.courseGeo.buildEventCoursePaths(event).then(r => { if (!cancelled) setCoursePaths(r); }).catch(() => {});
    }
    return () => { cancelled = true; };
  }, [event && event.id]);

  uE(() => {
    if (!eventId || !window.fb || !runners.length) { setLiveReady(!runners.length); return; }
    setLiveByBib({});
    setLiveReady(false);
    const reported = new Set();
    const unsubs = runners.map(r => window.fb.watchDocById('livePos', `${eventId}_${r.bib}`, pos => {
      reported.add(r.bib);
      setLiveByBib(prev => ({ ...prev, [r.bib]: pos }));
      if (reported.size >= runners.length) setLiveReady(true);
    }));
    return () => unsubs.forEach(u => u && u());
  }, [eventId, runners.map(r => r.bib).join(',')]);

  // Position for one runner, same GPS-preferred/checkpoint-fallback rule as
  // FriendMapSheet — prefers any last-known Firestore fix over the
  // checkpoint-interpolated point regardless of age, and (via liveReady)
  // shows nothing rather than a guessed checkpoint position before the
  // first real snapshot has actually landed.
  function posFor(r) {
    if (!coursePaths) return null;
    const pts = coursePaths.paths[r.distance] || coursePaths.paths[coursePaths.overviewLabel];
    const live = liveByBib[r.bib];
    if (live && live.lat != null && live.lon != null) return { lat: live.lat, lon: live.lon };
    if (!liveReady) return null;
    const p = window.courseGeo.pointAtKm(pts, r.progressKm || 0);
    return { lat: p.lat, lon: p.lon };
  }

  uE(() => {
    if (!coursePaths || !window.L || !mapHostRef.current || mapObjRef.current) return;
    const L = window.L;
    const geo = window.courseGeo;
    const overviewPts = coursePaths.paths[coursePaths.overviewLabel];
    const map = L.map(mapHostRef.current, { zoomControl: false, attributionControl: false })
      .fitBounds(geo.coursePolylineLatLngs(overviewPts));
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png').addTo(map);
    // One distinct distance can mean one distinct physical path (a course
    // that branches, not just an out-and-back at different turnaround
    // points) — draw every distance actually present among the selected
    // runners, not just the overview, so a runner on the 11K still shows
    // sitting on their own real path instead of implicitly projected onto
    // the 29K's.
    const distances = [...new Set(runners.map(r => r.distance))];
    (distances.length ? distances : [coursePaths.overviewLabel]).forEach(label => {
      const pts = coursePaths.paths[label] || overviewPts;
      L.polyline(geo.coursePolylineLatLngs(pts), { color: C.brand, weight: 4, opacity: 0.7 }).addTo(map);
    });
    function nearestPoint(km) {
      let best = overviewPts[0], bestDiff = Infinity;
      for (const p of overviewPts) {
        const diff = Math.abs(p.km - km);
        if (diff < bestDiff) { bestDiff = diff; best = p; }
      }
      return best;
    }
    const placed = [];
    function addCpMarker(km, label, color) {
      const p = nearestPoint(km);
      const overlapping = placed.filter(q => Math.abs(q.lat - p.lat) < 0.0005 && Math.abs(q.lon - p.lon) < 0.0005).length;
      placed.push({ lat: p.lat, lon: p.lon });
      const dx = overlapping * 46;
      L.marker([p.lat, p.lon], { icon: L.divIcon({ className: '', iconSize: null, html:
        `<div style="transform:translate(calc(-50% + ${dx}px),-100%);background:${color};color:#fff;font:700 10px 'JetBrains Mono',monospace;padding:3px 7px;border-radius:999px;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,0.35);white-space:nowrap;">${label}</div>` }) }).addTo(map);
    }
    addCpMarker(0, 'START', C.brand);
    ((event && event.checkpoints) || []).forEach(cp => addCpMarker(parseFloat(cp.km) || 0, cp.label, C.orange));
    addCpMarker(overviewPts[overviewPts.length - 1].km, 'FINISH', '#9b1c10');
    mapObjRef.current = map;
    setTimeout(() => map.invalidateSize(), 60);
  }, [coursePaths]);

  uE(() => {
    const map = mapObjRef.current;
    if (!map || !coursePaths) return;
    const L = window.L;
    runners.forEach((r, i) => {
      const pos = posFor(r);
      const existing = markersRef.current.get(r.bib);
      if (!pos) { if (existing) { map.removeLayer(existing); markersRef.current.delete(r.bib); } return; }
      const color = MULTI_MAP_COLORS[i % MULTI_MAP_COLORS.length];
      if (existing) {
        existing.setLatLng([pos.lat, pos.lon]);
      } else {
        const m = L.circleMarker([pos.lat, pos.lon], { radius: 8, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1 }).addTo(map);
        m.bindTooltip(`#${r.bib} ${r.nickname}`, { direction: 'top', offset: [0, -8] });
        markersRef.current.set(r.bib, m);
      }
    });
    const stillSelected = new Set(runners.map(r => r.bib));
    markersRef.current.forEach((m, bib) => {
      if (!stillSelected.has(bib)) { map.removeLayer(m); markersRef.current.delete(bib); }
    });
  }, [coursePaths, liveByBib, liveReady, runners.map(r => r.bib).join(',')]);

  return (
    <div style={{ position: 'absolute', inset: 0, zIndex: 10, background: '#fff', display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '16px 18px', borderBottom: `1px solid ${C.border}` }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 15, fontWeight: 700 }}>เพื่อน {runners.length} คน</div>
          <div style={{ fontFamily: C.mono, fontSize: 10.5, color: C.muted }}>{liveReady ? 'อัพเดทแบบเรียลไทม์' : 'กำลังโหลดตำแหน่ง...'}</div>
        </div>
        <div onClick={onClose} style={{ width: 30, height: 30, borderRadius: 10, border: `1.6px solid ${C.border}`, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', fontSize: 14, flexShrink: 0 }}>✕</div>
      </div>
      <div style={{ position: 'relative', flex: 1 }}>
        {!coursePaths && <SkeletonBox radius={0} style={{ position: 'absolute', inset: 0 }}/>}
        <div ref={mapHostRef} style={{ position: 'absolute', inset: 0, background: '#eee', display: coursePaths ? 'block' : 'none' }}/>
      </div>
      <div style={{ flexShrink: 0, maxHeight: 130, overflow: 'auto', borderTop: `1px solid ${C.border}`, padding: '8px 14px' }}>
        {runners.map((r, i) => (
          <div key={r.bib} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 0', fontSize: 12.5 }}>
            <span style={{ width: 10, height: 10, borderRadius: 999, background: MULTI_MAP_COLORS[i % MULTI_MAP_COLORS.length], flexShrink: 0 }}/>
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>#{r.bib} {r.nickname}</span>
            <span style={{ fontFamily: C.mono, fontSize: 10.5, color: C.muted, flexShrink: 0 }}>{axisDistLabel(r.progressKm || 0, prefs)} · {liveByBib[r.bib] && liveByBib[r.bib].lat != null ? '🟢' : '⚪'}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
function cpCheckinLabel(cp) {
  if (cp === 'start') return 'จุดสตาร์ท';
  if (cp === 'finish') return 'เส้นชัย';
  return cp;
}

// ── SOS / DNF flows ───────────────────────────────────────────────────────
// SOS is a safety feature — the "sent" screen must reflect whether the
// Firestore write actually landed, not just that the button was tapped.
// `onSend` returns a promise resolving true/false; a hard timeout covers
// the real case this matters most (no signal in a dead zone, where the
// write promise might just hang) so the runner isn't left staring at a
// spinner with no path forward.
const SOS_SEND_TIMEOUT_MS = 8000;
function SosScreen({ hotlines, onCancel, onSent, onSend }) {
  const [reason, setReason] = uS(null);
  const [phase, setPhase] = uS('idle'); // idle | sending | sent | failed
  const nums = (hotlines || []).filter(Boolean);

  async function submit() {
    setPhase('sending');
    let ok = false;
    try {
      ok = await Promise.race([
        Promise.resolve(onSend(reason)),
        new Promise(resolve => setTimeout(() => resolve(false), SOS_SEND_TIMEOUT_MS)),
      ]);
    } catch (e) { ok = false; }
    setPhase(ok ? 'sent' : 'failed');
  }

  if (phase === 'sending') {
    return (
      <div style={{ height: '100%', background: '#fde9e6', fontFamily: C.font, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 32, textAlign: 'center', gap: 14 }}>
        <div style={{ width: 34, height: 34, borderRadius: 999, border: '3px solid rgba(155,28,16,0.25)', borderTopColor: '#9b1c10', animation: 'trtSpin 0.9s linear infinite' }}/>
        <div style={{ fontSize: 15, fontWeight: 700, color: '#9b1c10' }}>กำลังส่งสัญญาณ SOS...</div>
      </div>
    );
  }
  if (phase === 'sent') {
    return (
      <div style={{ height: '100%', background: '#fde9e6', fontFamily: C.font, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 32, textAlign: 'center', gap: 14 }}>
        <div style={{ fontSize: 40 }}>🆘</div>
        <div style={{ fontSize: 19, fontWeight: 800, color: '#9b1c10' }}>ส่งสัญญาณขอความช่วยเหลือแล้ว</div>
        <div style={{ fontSize: 13, color: C.text }}>ทีมงานเห็นตำแหน่งล่าสุดของคุณใน Live Monitor แล้ว</div>
        {nums.length
          ? <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: '100%', marginTop: 10 }}>
              {nums.map((n, i) => (
                <Btn key={i} variant="danger" onClick={() => window.location.href = `tel:${n.replace(/[^\d+]/g, '')}`}>📞 โทรสายด่วนทีมกู้ภัย {nums.length > 1 ? `#${i + 1} ` : ''}{n}</Btn>
              ))}
            </div>
          : <div style={{ fontFamily: C.mono, fontSize: 11, color: C.muted, marginTop: 10 }}>งานนี้ยังไม่ได้ตั้งเบอร์สายด่วนไว้ในระบบ</div>}
        <Btn variant="ghost" onClick={onSent}>กลับสู่หน้าติดตาม</Btn>
      </div>
    );
  }
  if (phase === 'failed') {
    return (
      <div style={{ height: '100%', background: '#fde9e6', fontFamily: C.font, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 32, textAlign: 'center', gap: 14 }}>
        <div style={{ fontSize: 40 }}>⚠️</div>
        <div style={{ fontSize: 19, fontWeight: 800, color: '#9b1c10' }}>ไม่แน่ใจว่าสัญญาณส่งถึงทีมงานหรือไม่</div>
        <div style={{ fontSize: 13, color: C.text }}>สัญญาณมือถืออาจขาดหาย · โปรดโทรสายด่วนโดยตรงทันที</div>
        {nums.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: '100%', marginTop: 10 }}>
            {nums.map((n, i) => (
              <Btn key={i} variant="danger" onClick={() => window.location.href = `tel:${n.replace(/[^\d+]/g, '')}`}>📞 โทรสายด่วนทีมกู้ภัย {nums.length > 1 ? `#${i + 1} ` : ''}{n}</Btn>
            ))}
          </div>
        )}
        <Btn variant="white" onClick={submit}>↻ ลองส่งสัญญาณอีกครั้ง</Btn>
        <Btn variant="ghost" onClick={onSent}>กลับสู่หน้าติดตาม</Btn>
      </div>
    );
  }
  return (
    <div style={{ height: '100%', background: C.bg2, fontFamily: C.font, display: 'flex', flexDirection: 'column', padding: '40px 24px' }}>
      <div style={{ fontSize: 20, fontWeight: 800, color: '#9b1c10' }}>🆘 ต้องการความช่วยเหลือ</div>
      <div style={{ fontSize: 13, color: C.muted, marginTop: 6 }}>เลือกสาเหตุ ทีมงานจะรีบไปหาคุณ</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 20 }}>
        {['บาดเจ็บ', 'หลงทาง', 'เจอสัตว์อันตราย', 'อื่นๆ'].map(r => (
          <div key={r} onClick={() => setReason(r)} style={{ padding: 14, borderRadius: 10, cursor: 'pointer',
            background: reason === r ? C.brand : '#fff', color: reason === r ? '#fff' : C.text, border: `1px solid ${reason === r ? C.brand : C.border}` }}>{r}</div>
        ))}
      </div>
      <div style={{ flex: 1 }}/>
      <Btn variant="danger" disabled={!reason} onClick={submit}>ส่งสัญญาณ SOS</Btn>
      <Btn variant="ghost" onClick={onCancel} style={{ marginTop: 8 }}>ยกเลิก</Btn>
    </div>
  );
}

function ConfirmScreen({ title, body, confirmLabel, onCancel, onConfirm }) {
  return (
    <div style={{ height: '100%', background: C.bg2, fontFamily: C.font, display: 'flex', flexDirection: 'column', justifyContent: 'center', padding: '40px 24px' }}>
      <div style={{ fontSize: 20, fontWeight: 800 }}>{title}</div>
      <div style={{ fontSize: 13, color: C.muted, marginTop: 8, lineHeight: 1.6 }}>{body}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 24 }}>
        <Btn variant="danger" onClick={onConfirm}>{confirmLabel}</Btn>
        <Btn variant="ghost" onClick={onCancel}>ไม่ยกเลิก</Btn>
      </div>
    </div>
  );
}
function DnfScreen({ onCancel, onConfirm }) {
  const [reason, setReason] = uS(null);
  const [otherText, setOtherText] = uS('');
  const [done, setDone] = uS(false);
  // "อื่นๆ" (Other) had no way to actually say what happened — picking it
  // just submitted the bare word "อื่นๆ" with nothing else for the RD to
  // go on. Requires the free-text box filled in before it counts as a
  // real reason, same as any other option needing to be picked first.
  const isOther = reason === 'อื่นๆ';
  const finalReason = isOther ? otherText.trim() : reason;
  const canConfirm = isOther ? !!otherText.trim() : !!reason;
  if (done) {
    return (
      <div style={{ height: '100%', background: C.bg2, fontFamily: C.font, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 32, textAlign: 'center', gap: 14 }}>
        <div style={{ fontSize: 40 }}>🏳️</div>
        <div style={{ fontSize: 19, fontWeight: 800 }}>ทีมงานรับตำแหน่งล่าสุดแล้ว</div>
        <div style={{ fontSize: 13, color: C.muted }}>ขอบคุณที่แจ้งเข้ามา · ดูแลตัวเองด้วยนะครับ</div>
        {/* The actual DNF write already happened the moment "ยืนยันถอนตัว"
            was tapped below (see onConfirm there) — this button is just
            closing the modal, same as onCancel already does, not a second
            submission. Calling onConfirm again here used to be how this
            screen worked (it deferred the whole write until this tap,
            with no `reason` ever reaching it — see onConfirm's new
            argument below), which meant backgrounding the app on this
            "thank you" screen without tapping through lost the DNF
            entirely; committing immediately on confirm doesn't have that
            gap. */}
        <Btn onClick={onCancel} style={{ marginTop: 10 }}>กลับสู่หน้าแรก</Btn>
      </div>
    );
  }
  return (
    <div style={{ height: '100%', background: C.bg2, fontFamily: C.font, display: 'flex', flexDirection: 'column', padding: '40px 24px' }}>
      <div style={{ fontSize: 20, fontWeight: 800 }}>แจ้งถอนตัว (DNF)</div>
      <div style={{ fontSize: 13, color: C.muted, marginTop: 6 }}>เลือกเหตุผล</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 20 }}>
        {['บาดเจ็บ', 'คาดว่าไม่ทัน cut-off', 'อื่นๆ'].map(r => (
          <div key={r} onClick={() => setReason(r)} style={{ padding: 14, borderRadius: 10, cursor: 'pointer',
            background: reason === r ? C.brand : '#fff', color: reason === r ? '#fff' : C.text, border: `1px solid ${reason === r ? C.brand : C.border}` }}>{r}</div>
        ))}
        {isOther && (
          <input autoFocus value={otherText} onChange={e => setOtherText(e.target.value)} placeholder="ระบุเหตุผล"
            style={{ padding: 14, borderRadius: 10, border: `1px solid ${C.border}`, fontSize: 14, fontFamily: C.font, boxSizing: 'border-box' }}/>
        )}
      </div>
      <div style={{ flex: 1 }}/>
      <Btn variant="danger" disabled={!canConfirm} onClick={() => { onConfirm(finalReason); setDone(true); }}>ยืนยันถอนตัว</Btn>
      <Btn variant="ghost" onClick={onCancel} style={{ marginTop: 8 }}>ยกเลิก</Btn>
    </div>
  );
}

// ── Profile: own race history, sourced entirely from this app's own past
// events instead of an external federation/index (e.g. UTMB Index) — only
// covers registrations made while logged in, since a guest registration has
// no uid to link back to this account.
function RaceHistorySection({ uid }) {
  const rows = uM(() => {
    if (!uid || !window.runnerStore) return [];
    const combine = window.eventStatus && window.eventStatus.combineDateTime;
    const mine = window.runnerStore.listRunnersByUid(uid);
    const events = getEvents();
    return mine
      .map(r => {
        const ev = events.find(e => e.id === r.eventId);
        if (!ev || !window.eventStatus || window.eventStatus.computeStatus(ev) !== 'past') return null;
        const finishCk = (r.checkins || []).find(c => c.cp === 'finish');
        if (r.dnf || !finishCk) return { ev, r, finished: false, elapsedMs: null, rankOverall: null };
        const distDef = (ev.distances || []).find(d => d.label === r.distance);
        const gunMs = distDef && distDef.cpTimes && combine ? combine(ev.raceDateISO, distDef.cpTimes.start) : null;
        const finishMs = combine ? combine(ev.raceDateISO, finishCk.t, gunMs) : null;
        const elapsedMs = (gunMs != null && finishMs != null) ? finishMs - gunMs : null;
        const peers = (window.runnerStore.listRunners(ev.id) || []).filter(p => p.distance === r.distance && !p.dnf);
        const peerTimes = peers.map(p => {
          const pfc = (p.checkins || []).find(c => c.cp === 'finish');
          const pfm = pfc && combine ? combine(ev.raceDateISO, pfc.t, gunMs) : null;
          return (gunMs != null && pfm != null) ? pfm - gunMs : null;
        }).filter(ms => ms != null);
        peerTimes.sort((a, b) => a - b);
        const rankOverall = elapsedMs != null ? peerTimes.filter(ms => ms < elapsedMs).length + 1 : null;
        return { ev, r, finished: true, elapsedMs, rankOverall, totalFinishers: peerTimes.length };
      })
      .filter(Boolean)
      .sort((a, b) => (b.ev.raceDateISO || '').localeCompare(a.ev.raceDateISO || ''));
  }, [uid]);
  const [showAll, setShowAll] = uS(false);
  if (!rows.length) return null;
  // Profile is a long scrolling form already (contact info, blood type,
  // medical notes, ...) — a runner who's done a dozen races would have
  // pushed everything below this section off-screen before this cap.
  // Collapsed to the 3 most recent by default, same as any "recent
  // activity" list; the rest are one tap away, not gone.
  const VISIBLE = 3;
  const shown = showAll ? rows : rows.slice(0, VISIBLE);
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
        <div style={{ fontFamily: C.mono, fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: C.muted }}>ประวัติการแข่งขัน ({rows.length})</div>
        {rows.length > VISIBLE && (
          <span onClick={() => setShowAll(v => !v)} style={{ fontSize: 11, fontWeight: 700, color: C.brand, cursor: 'pointer' }}>
            {showAll ? 'ย่อ' : `ดูทั้งหมด (${rows.length})`}
          </span>
        )}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {shown.map(row => <RaceHistoryRow key={row.r.id} {...row}/>)}
      </div>
    </div>
  );
}
// One race-history card — a separate component (not inlined in the .map()
// above) because it needs its own useCourse call to get this specific
// race's real distance/elevation-gain, and every row needs that same hook
// call made consistently for React's rules of hooks to hold.
function RaceHistoryRow({ ev, r, finished, elapsedMs, rankOverall, totalFinishers }) {
  const prefs = useUnitPrefs();
  const course = useCourse(ev, r.distance);
  const gainM = uM(() => {
    if (!course || !course.points || !course.points.length || !window.courseGeo) return null;
    const pts = course.points.map(p => ({ lat: p[0], lon: p[1], ele: p[2], km: p[3] }));
    return window.courseGeo.cumulativeGainToKm(pts, course.totalKm);
  }, [course]);
  const stats = [
    ['RANKING', rankOverall ? `${ordinalTh(rankOverall)}` : '—'],
    ['DISTANCE', course ? fmtDistPref(course.totalKm, prefs) : r.distance],
    ['ELEVATION GAIN', gainM != null ? `${gainM.toLocaleString()}m` : '—'],
    ['TIME', finished ? fmtElapsedMs(elapsedMs) : runnerStatusLabel(r)],
  ];
  return (
    <div style={{ padding: 12, background: '#fff', border: `1px solid ${C.border}`, borderRadius: 12, boxShadow: '0 1px 3px rgba(31,42,28,0.08)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        {ev.logoUrl
          ? <img src={ev.logoUrl} alt="" style={{ width: 30, height: 30, borderRadius: 8, objectFit: 'cover', flexShrink: 0 }}/>
          : <div style={{ width: 30, height: 30, borderRadius: 8, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 15, background: '#f4f1e8' }}>🏔</div>}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13.5, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{ev.name}</div>
          <div style={{ fontFamily: C.mono, fontSize: 10, color: C.muted, marginTop: 1 }}>{ev.raceDateISO || ''}</div>
        </div>
        <div style={{ fontSize: 18, flexShrink: 0 }}>{finished ? '🏅' : '🚩'}</div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6, marginTop: 10, paddingTop: 10, borderTop: `1px solid ${C.border}` }}>
        {stats.map(([label, value]) => (
          <div key={label}>
            <div style={{ fontFamily: C.mono, fontSize: 8, letterSpacing: '0.03em', color: C.muted, whiteSpace: 'nowrap' }}>{label}</div>
            <div style={{ fontFamily: C.mono, fontSize: 11.5, fontWeight: 700, marginTop: 2, whiteSpace: 'nowrap' }}>{value}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
function ordinalTh(n) {
  const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}
function fmtElapsedMs(ms) {
  if (ms == null || !isFinite(ms) || ms < 0) return '—';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600), m = Math.floor((totalSec % 3600) / 60), s = totalSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function ProfileScreen({ user, onLogout, onClose, onSave, onboard, onDeleteAccount }) {
  const [nickname, setNickname] = uS(user.nickname || user.name || '');
  const [gender, setGender] = uS(user.gender || '');
  const [phone, setPhone] = uS(user.phone || '');
  const [emgName, setEmgName] = uS(user.emgName || '');
  const [emgPhone, setEmgPhone] = uS(user.emgPhone || '');
  // Second contact is optional — the first is the only one required, same
  // as before. A single unreachable emergency contact was a real gap for
  // something this safety-critical, so a backup is worth having but
  // shouldn't block onboarding if the runner only has one to give.
  const [emgName2, setEmgName2] = uS(user.emgName2 || '');
  const [emgPhone2, setEmgPhone2] = uS(user.emgPhone2 || '');
  const [bloodType, setBloodType] = uS(user.bloodType || '');
  const [medical, setMedical] = uS(user.medical || '');
  // Optional, used only to compute the age-category ranking (Ranking tab).
  // A runner who never fills this in just doesn't show up in that
  // ranking's age-category filter — same as leaving gender blank already
  // means "not shown in the ชาย/หญิง split." Year only (not a full
  // birthdate) — enough for a race-day age bracket, and one less
  // sensitive field to ask for than a full DOB.
  const [birthYear, setBirthYear] = uS(user.birthYear || '');
  // ISO 3166-1 alpha-2 (e.g. "TH") — enough to render a flag emoji next to
  // a runner's name (see flagEmoji) without asking for anything more
  // detailed than a country.
  const [nationality, setNationality] = uS(user.nationality || '');
  const [avatarPhoto, setAvatarPhoto] = uS(user.avatarPhoto || '');
  // 'in' → showing, 'out' → mid fade-out, null → gone. Saving used to just
  // swap the button's own label to "✓ บันทึกแล้ว" for a moment, but that
  // stopped being visible at all once saving also flips the screen back to
  // read-only (see readOnly/editing below) — the button re-renders as
  // "แก้ไขโปรไฟล์" the same instant, before anyone could read the old
  // label. A toast isn't tied to whatever the button happens to say next.
  const [savedToast, setSavedToast] = uS(null);
  const [saveError, setSaveError] = uS('');
  // Only nickname + birth year are actually required to start using the
  // app — phone and emergency contact used to be required too, but Apple
  // review (guideline 5.1.1(v) and 5.1.2(iv)) flagged requiring the user's
  // own phone number as not relevant to the app's core function, and
  // requiring someone else's name/phone (the emergency contact — a third
  // party who never consented to having their info collected) as
  // collecting third-party data without that party's knowledge. Both stay
  // in the form — they're genuinely useful for race-day safety — just
  // optional now, with a note by the emergency contact fields asking the
  // runner to get that person's OK first (see below).
  const canSubmit = !onboard || (nickname.trim() && birthYear.trim());
  // Snapshot of every editable field as it stood when this screen opened —
  // compared against current values to warn before a silent-discard ✕ tap.
  // Reported directly: editing a field, then tapping ✕ without saving, gave
  // no warning at all that the change was about to be thrown away.
  const initialRef = uR({ nickname: user.nickname || user.name || '', gender: user.gender || '', phone: user.phone || '',
    emgName: user.emgName || '', emgPhone: user.emgPhone || '', emgName2: user.emgName2 || '', emgPhone2: user.emgPhone2 || '',
    bloodType: user.bloodType || '', medical: user.medical || '', birthYear: user.birthYear || '', nationality: user.nationality || '',
    avatarPhoto: user.avatarPhoto || '' });
  const [confirmClose, setConfirmClose] = uS(false);
  const [confirmDelete, setConfirmDelete] = uS(false);
  const [deleting, setDeleting] = uS(false);
  const [deleteError, setDeleteError] = uS('');
  function confirmDeleteAccount() {
    setDeleting(true);
    setDeleteError('');
    onDeleteAccount().then(err => {
      if (err === 'auth/requires-recent-login') {
        setDeleting(false);
        setDeleteError('เพื่อความปลอดภัย กรุณาออกจากระบบแล้วเข้าสู่ระบบใหม่ ก่อนลบบัญชี');
      } else if (err) {
        setDeleting(false);
        setDeleteError('ลบบัญชีไม่สำเร็จ: ' + err);
      }
      // else: onDeleteAccount already navigated away to the login screen.
    });
  }
  const isDirty = !onboard && editing && Object.entries(initialRef.current).some(([k, v]) => v !== { nickname, gender, phone, emgName, emgPhone, emgName2, emgPhone2, bloodType, medical, birthYear, nationality, avatarPhoto }[k]);
  function requestClose() {
    // Onboarding always has something to lose by leaving — even a blank
    // form means abandoning the account creation in progress — so it
    // always confirms, unlike the returning-user profile above which only
    // confirms when something was actually changed (isDirty).
    if (onboard || isDirty) setConfirmClose(true);
    else onClose();
  }
  // Onboarding has nothing to view yet — always starts editable. A
  // returning runner opening their own profile used to land straight on
  // an already-editable form with every field an open text box, which
  // read as if just looking at your profile put it into an edit state —
  // easy to bump a value by accident while just checking it. Fields stay
  // read-only (view mode) until "แก้ไขโปรไฟล์" is tapped.
  const [editing, setEditing] = uS(!!onboard);
  const readOnly = !onboard && !editing;

  // onSave (updateUser) returns a promise that resolves to an error
  // string/code if the Firestore write failed, null on success — without
  // checking it, a sync failure just vanishes into a console nobody's
  // looking at on a phone, and the runner has no idea their edit never
  // actually reached their account.
  function reportOutcome(result) {
    if (result && result.then) result.then(err => setSaveError(err || ''));
  }
  function save() {
    reportOutcome(onSave({ ...user, nickname, gender, phone, emgName, emgPhone, emgName2, emgPhone2, bloodType, medical, avatarPhoto, birthYear, nationality }));
    if (onboard) return;
    setEditing(false);
    setSavedToast('in');
    setTimeout(() => setSavedToast('out'), 1600);
    setTimeout(() => setSavedToast(null), 1900);
  }
  function pickPhoto(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    resizeImageFile(file, 240, (dataUrl) => {
      setAvatarPhoto(dataUrl);
      // Picking a new photo reads as a complete action on its own — making
      // it also require a separate "บันทึกโปรไฟล์" tap afterward is easy to
      // miss, and skipping that meant the new photo only ever lived in this
      // screen's local state: it never actually reached the account, so it
      // never synced anywhere else and even reverted back on next load.
      // Not during onboarding — onSave there marks onboarding complete,
      // which shouldn't happen before the required fields are filled in.
      if (!onboard) reportOutcome(onSave({ ...user, nickname, gender, phone, emgName, emgPhone, emgName2, emgPhone2, bloodType, medical, avatarPhoto: dataUrl, birthYear, nationality }));
    });
  }

  return (
    <div style={{ height: '100%', background: C.bg2, fontFamily: C.font, display: 'flex', flexDirection: 'column', padding: '40px 24px 24px', position: 'relative' }}>
      {savedToast && <div style={{ position: 'absolute', top: 14, left: '50%', zIndex: 20,
        padding: '10px 18px', background: C.brand, color: '#fff', borderRadius: 999, fontSize: 13, fontWeight: 700,
        display: 'flex', alignItems: 'center', gap: 7, boxShadow: '0 8px 22px -4px rgba(31,42,28,0.35)',
        animation: `${savedToast === 'in' ? 'trtToastIn' : 'trtToastOut'} 0.3s ease forwards` }}>
        <span style={{ fontSize: 14 }}>✓</span>บันทึกโปรไฟล์เรียบร้อยแล้ว
      </div>}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0 }}>
        <div>
          <div style={{ fontSize: 20, fontWeight: 800 }}>{onboard ? 'ยินดีต้อนรับ 👋' : 'โปรไฟล์'}</div>
          {onboard && <div style={{ fontSize: 12.5, color: C.muted, marginTop: 4 }}>กรอกข้อมูลก่อนเริ่มใช้งานครั้งแรก · ครั้งต่อไปไม่ต้องกรอกอีก</div>}
        </div>
        <span onClick={requestClose} style={{ cursor: 'pointer', fontSize: 20, color: C.muted }}>×</span>
      </div>
      {confirmDelete && (
        <div style={{ position: 'absolute', inset: 0, zIndex: 30, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <div style={{ background: '#fff', borderRadius: 16, padding: 20, width: '100%', maxWidth: 320, boxShadow: '0 20px 50px rgba(0,0,0,0.3)' }}>
            <div style={{ fontSize: 15, fontWeight: 800, color: '#9b1c10' }}>ลบบัญชีถาวร?</div>
            <div style={{ fontSize: 12.5, color: C.muted, marginTop: 6, lineHeight: 1.5 }}>
              โปรไฟล์ ข้อมูลติดต่อฉุกเฉิน และประวัติการลงทะเบียนวิ่งทุกงานของบัญชีนี้จะถูกลบทิ้งถาวร กู้คืนไม่ได้
            </div>
            {deleteError && <div style={{ fontSize: 11.5, color: '#9b1c10', marginTop: 10 }}>⚠ {deleteError}</div>}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 16 }}>
              <Btn variant="primary" disabled={deleting} onClick={confirmDeleteAccount}
                style={{ background: '#9b1c10' }}>{deleting ? 'กำลังลบ...' : 'ลบบัญชีถาวร'}</Btn>
              <Btn variant="white" disabled={deleting} onClick={() => setConfirmDelete(false)}>ยกเลิก</Btn>
            </div>
          </div>
        </div>
      )}
      {confirmClose && (
        <div style={{ position: 'absolute', inset: 0, zIndex: 30, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <div style={{ background: '#fff', borderRadius: 16, padding: 20, width: '100%', maxWidth: 320, boxShadow: '0 20px 50px rgba(0,0,0,0.3)' }}>
            <div style={{ fontSize: 15, fontWeight: 800 }}>{onboard ? 'ยกเลิกการกรอกโปรไฟล์?' : 'ยังไม่ได้บันทึกการแก้ไข'}</div>
            <div style={{ fontSize: 12.5, color: C.muted, marginTop: 6, lineHeight: 1.5 }}>
              {onboard ? 'ข้อมูลที่กรอกไว้จะไม่ถูกบันทึก และคุณจะออกจากระบบ — กรอกโปรไฟล์ให้ครบได้ใหม่ครั้งหน้าที่เข้าสู่ระบบ' : 'ถ้าออกตอนนี้ ข้อมูลที่แก้ไว้จะหายไป'}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 16 }}>
              {onboard
                ? <Btn variant="ghost" onClick={() => { setConfirmClose(false); onClose(); }} style={{ color: '#9b1c10' }}>ออกจากระบบ</Btn>
                : <>
                    <Btn variant="primary" onClick={() => { setConfirmClose(false); save(); onClose(); }}>บันทึกแล้วออก</Btn>
                    <Btn variant="ghost" onClick={() => { setConfirmClose(false); onClose(); }}>ออกโดยไม่บันทึก</Btn>
                  </>}
              <Btn variant="white" onClick={() => setConfirmClose(false)}>{onboard ? 'กลับไปกรอกต่อ' : 'กลับไปแก้ไขต่อ'}</Btn>
            </div>
          </div>
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 20, flexShrink: 0 }}>
        <label style={{ position: 'relative', cursor: 'pointer', flexShrink: 0 }}>
          <input type="file" accept="image/*" onChange={pickPhoto} style={{ display: 'none' }}/>
          <PersonIcon size={52} photo={avatarPhoto}/>
          <span style={{ position: 'absolute', bottom: -2, right: -2, width: 20, height: 20, borderRadius: 999, background: C.brand, color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, border: '2px solid #fff' }}>📷</span>
        </label>
        <div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>{nickname || user.name}</div>
          <div style={{ fontFamily: C.mono, fontSize: 11, color: C.muted }}>{user.provider || 'google'} · เข้าสู่ระบบแล้ว</div>
        </div>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', marginTop: 20, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Field label="ชื่อเล่น" required={onboard}><input readOnly={readOnly} value={nickname} onChange={e => setNickname(e.target.value)} placeholder="เช่น ธีระ" style={fieldStyle(readOnly)}/></Field>
        <Field label="เพศ">
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            {[['m', 'ชาย'], ['f', 'หญิง']].map(([v, l]) => (
              <div key={v} onClick={() => !readOnly && setGender(v)} style={{ padding: 10, textAlign: 'center', borderRadius: 10, fontWeight: 600, cursor: readOnly ? 'default' : 'pointer',
                background: gender === v ? C.brand : '#fff', color: gender === v ? '#fff' : C.text, border: `1px solid ${gender === v ? C.brand : '#bdb6a4'}`, opacity: readOnly && gender !== v ? 0.5 : 1 }}>{l}</div>
            ))}
          </div>
        </Field>
        <Field label="เบอร์โทร"><input readOnly={readOnly} value={phone} onChange={e => setPhone(e.target.value)} placeholder="08X-XXX-XXXX" style={{ ...fieldStyle(readOnly), fontFamily: C.mono }}/></Field>
        {/* Read-only — this always reflects whichever account is actually
            signed in. It used to be a free-text field that only initialized
            from the account email but saved as plain text, so an old value
            (or a typo) would silently stick around forever on that one
            device instead of ever being corrected by the real login. */}
        <Field label="อีเมล"><div style={{ ...fieldStyle(), fontFamily: C.mono, color: C.muted, background: '#f4f1e8' }}>{user.email || '—'}</div></Field>
        {!readOnly && (
          <div style={{ fontSize: 11.5, color: C.muted, lineHeight: 1.5, margin: '-4px 0 2px' }}>
            ไม่บังคับ แต่ช่วยให้ทีมงานติดต่อได้เร็วขึ้นหากเกิดเหตุฉุกเฉินระหว่างแข่ง · กรุณาแจ้งให้บุคคลนี้ทราบและยินยอมก่อนกรอกข้อมูลของเขา/เธอ
          </div>
        )}
        <Field label="ผู้ติดต่อฉุกเฉิน · ชื่อ"><input readOnly={readOnly} value={emgName} onChange={e => setEmgName(e.target.value)} placeholder="ชื่อคนใกล้ตัว" style={fieldStyle(readOnly)}/></Field>
        <Field label="ผู้ติดต่อฉุกเฉิน · เบอร์"><input readOnly={readOnly} value={emgPhone} onChange={e => setEmgPhone(e.target.value)} placeholder="08X-XXX-XXXX" style={{ ...fieldStyle(readOnly), fontFamily: C.mono }}/></Field>
        <Field label="ผู้ติดต่อฉุกเฉิน คนที่ 2 · ชื่อ (ถ้ามี)"><input readOnly={readOnly} value={emgName2} onChange={e => setEmgName2(e.target.value)} placeholder="เผื่อคนแรกติดต่อไม่ได้" style={fieldStyle(readOnly)}/></Field>
        <Field label="ผู้ติดต่อฉุกเฉิน คนที่ 2 · เบอร์ (ถ้ามี)"><input readOnly={readOnly} value={emgPhone2} onChange={e => setEmgPhone2(e.target.value)} placeholder="08X-XXX-XXXX" style={{ ...fieldStyle(readOnly), fontFamily: C.mono }}/></Field>
        <Field label="กรุ๊ปเลือด">
          <select disabled={readOnly} value={bloodType} onChange={e => setBloodType(e.target.value)} style={fieldStyle(readOnly)}>
            <option value="">— ไม่ระบุ —</option>
            {['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'].map(bt => <option key={bt} value={bt}>{bt}</option>)}
          </select>
        </Field>
        <Field label="ปีเกิด (ค.ศ.)" required={onboard}>
          {/* Digits only, and clamped to a plausible human range (a spinner
              input's own up/down arrows have no built-in floor — "-1" or
              "9999" were both perfectly typeable) — sanitized on every
              keystroke instead of only at submit, so an implausible value
              never sits in the field even briefly. */}
          <input readOnly={readOnly} type="number" inputMode="numeric" min={MIN_BIRTH_YEAR} max={MAX_BIRTH_YEAR} value={birthYear}
            onChange={e => {
              const digits = e.target.value.replace(/[^\d]/g, '').slice(0, 4);
              const n = parseInt(digits, 10);
              setBirthYear(digits.length < 4 ? digits : String(Math.min(MAX_BIRTH_YEAR, Math.max(MIN_BIRTH_YEAR, n))));
            }} placeholder="เช่น 1990" style={{ ...fieldStyle(readOnly), fontFamily: C.mono }}/>
        </Field>
        <Field label="สัญชาติ">
          <select disabled={readOnly} value={nationality} onChange={e => setNationality(e.target.value)} style={fieldStyle(readOnly)}>
            <option value="">— ไม่ระบุ —</option>
            {/* Native <option> can't render an <img>, so this stays
                text-only — the same flag-emoji-glyph gap applies here too,
                and a select's own dropdown font can't be swapped per
                platform, so plain text is the only reliable option. */}
            {NATIONALITIES.map(([code, label]) => <option key={code} value={code}>{label} ({code})</option>)}
          </select>
        </Field>
        <Field label="โรคประจำตัว / ข้อมูลสำคัญทางการแพทย์"><input readOnly={readOnly} value={medical} onChange={e => setMedical(e.target.value)} placeholder="เช่น หอบหืด, แพ้ยา" style={fieldStyle(readOnly)}/></Field>
        {!onboard && <RaceHistorySection uid={user.uid}/>}
      </div>

      <div style={{ flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
        {saveError && <div style={{ fontSize: 11.5, color: '#9b1c10', textAlign: 'center' }}>⚠ บันทึกขึ้นบัญชีไม่สำเร็จ — บันทึกไว้ในเครื่องนี้แล้ว แต่จะไม่ sync ไปเครื่องอื่นจนกว่าจะลองใหม่<br/><span style={{ fontFamily: C.mono, fontSize: 10 }}>{saveError}</span></div>}
        {readOnly
          ? <Btn onClick={() => setEditing(true)}>แก้ไขโปรไฟล์</Btn>
          : <Btn disabled={!canSubmit} onClick={save}>{onboard ? 'เริ่มใช้งาน →' : 'บันทึกโปรไฟล์'}</Btn>}
        {/* Durable way back to the install prompt for anyone who dismissed
            the one-time banner (see InstallPrompt) and later changed their
            mind — that banner is gone for good once closed, this isn't. */}
        {!onboard && isInstallable() && (
          <Btn variant="ghost" onClick={() => {
            const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) && !window.MSStream;
            if (isIOS) {
              alert('กด "แชร์" ⬆️ ที่แถบด้านล่างของ Safari แล้วเลือก "เพิ่มไปยังหน้าจอโฮม" ครับ');
            } else if (capturedInstallPrompt) {
              capturedInstallPrompt.prompt();
              capturedInstallPrompt = null;
            } else {
              alert('เบราว์เซอร์นี้ยังไม่พร้อมให้ติดตั้งตอนนี้ครับ — ลองเปิดผ่าน Chrome แล้วรอสักครู่ก่อนกดใหม่');
            }
          }}>📲 ติดตั้งแอพขึ้นหน้าโฮม</Btn>
        )}
        {!onboard && <Btn variant="ghost" onClick={onLogout}>ออกจากระบบ</Btn>}
        {!onboard && <Btn variant="ghost" onClick={() => setConfirmDelete(true)} style={{ color: '#9b1c10' }}>ลบบัญชี</Btn>}
      </div>
    </div>
  );
}

// ── App shell with bottom tabs ────────────────────────────────────────────
function AppShell({ user, session, updateRunner, onSos, onDnf, onProfile, onHome, onCancelSos, onBackToPicker }) {
  const prefs = useUnitPrefs();
  const isSpectator = !!session.spectator;
  // A spectator who just picked a runner from the list wants to see that
  // runner's route/checkpoints right away — landing on Friends (a list of
  // *other* people to pick from) instead made the very thing they just
  // did feel like it went nowhere.
  const [tab, setTab] = uS(isSpectator ? 'route' : 'track');
  const [scanning, setScanning] = uS(false);
  const [scanned, setScanned] = uS(null);
  const [pickingFav, setPickingFav] = uS(false);
  const [favBibs, setFavBibs] = uS(() => loadFavorites());
  // Switching who's followed jumps straight to Route — which, for a
  // spectator, already renders as the same full-screen runner-detail view
  // "ติดตาม"/"ตั้งเป็นคนที่ติดตามหลัก" themselves just opened, so the tap
  // read as doing nothing even though it worked (reported directly: "กด
  // แล้วไม่เกิดอะไรขึ้น"). A toast makes the state change visible instead
  // of relying on a tab switch the user has no reason to notice.
  const [followToast, setFollowToast] = uS(null);
  const snap = uM(() => (window.buildSnapshot ? window.buildSnapshot('mid') : null), []);
  const currentEventId = isSpectator ? session.followEventId : (session.runner && session.runner.eventId);
  // A plain useMemo keyed only on currentEventId froze this the moment the
  // session first mounted — if this device's snapshot of the events store
  // was still mid-sync at that instant (e.g. an Admin edit like adding a
  // checkpoint landed a beat later), everything reading currentEvent for
  // the rest of the session kept seeing that stale copy forever, since
  // eventId itself never changes again once a runner has started. Track it
  // as state and refresh on 'trt:events-updated' instead, same as
  // EventPickerScreen already does for the event list.
  const [currentEvent, setCurrentEvent] = uS(() => (currentEventId ? getEvents().find(e => e.id === currentEventId) : null));
  uE(() => {
    function refresh() { setCurrentEvent(currentEventId ? getEvents().find(e => e.id === currentEventId) : null); }
    refresh();
    window.addEventListener('trt:events-updated', refresh);
    return () => window.removeEventListener('trt:events-updated', refresh);
  }, [currentEventId]);
  const currentDist = isSpectator
    ? (currentEventId && window.runnerStore ? (window.runnerStore.listRunners(currentEventId).find(r => r.bib === session.followBib) || {}).distance : null)
    : (session.runner && session.runner.dist);
  const course = useCourse(currentEvent, currentDist);
  const [followedRunner, setFollowedRunner] = uS(() =>
    (isSpectator && currentEventId && window.runnerStore) ? window.runnerStore.listRunners(currentEventId).find(r => r.bib === session.followBib) : null);
  uE(() => {
    if (!isSpectator || !currentEventId || !window.runnerStore) return;
    const refresh = () => setFollowedRunner(window.runnerStore.listRunners(currentEventId).find(r => r.bib === session.followBib));
    refresh();
    window.addEventListener('trt:runners-updated', refresh);
    return () => window.removeEventListener('trt:runners-updated', refresh);
  }, [isSpectator, currentEventId, session.followBib]);
  // GPS is the source of truth for *where* everyone is on the map — a
  // runner should see their own dot move the same way a spectator or RD
  // does, not stay pinned to their last QR scan. Checkpoint check-ins stay
  // the source of truth for *progress* (pace, distance completed, cutoff
  // tracking) since GPS alone can't tell "did they finish this loop yet."
  const ownBib = !isSpectator && session.runner && session.runner.bib;
  const livePos = useLivePos(currentEventId, isSpectator ? session.followBib : ownBib);
  // A runner's own dot shouldn't have to round-trip through Firestore to
  // reach their own screen — gps-tracker.js already hands back every fix
  // locally the instant it's read, before it even attempts the Firestore
  // write (see pushPing's onPing callback), so wire that straight into
  // state here instead of only ever reading it back via useLivePos. This
  // is what makes the runner's own map dot/pace/off-route detection stay
  // truly real-time even while offline, instead of freezing at whatever
  // was last successfully synced — a spectator following someone *else*
  // has no such local feed and still only ever sees the synced version.
  const [localPos, setLocalPos] = uS(null);
  const effectiveLivePos = (!isSpectator && localPos) ? localPos : livePos;

  // A runner's GPS watcher only ever got started at the exact moment they
  // scanned the start QR (see qr-start's onScanned / scanComplete below) —
  // it doesn't survive a full page reload (closing the browser tab, or a
  // native WebView process getting killed and relaunched by the OS). A
  // runner who registered via the plain web — more prone to full reloads
  // than the native app, where the process tends to just background — who
  // then reopened the app mid-race would sit at their last known position
  // forever, tripping Live Monitor's "no movement" alert with no way to
  // recover short of scanning another checkpoint. Resume tracking
  // automatically whenever the app loads with a runner who has started
  // but not finished/DNF'd; start() itself is idempotent (see
  // gps-tracker.js) so this is safe even when tracking is already running.
  const runnerStarted = !isSpectator && session.runner && (session.runner.checkins || []).some(c => c.cp === 'start');
  const runnerFinished = !isSpectator && session.runner && (session.runner.checkins || []).some(c => c.cp === 'finish');
  uE(() => {
    if (!runnerStarted || runnerFinished || (session.runner && session.runner.dnf) || !window.trtGpsTracker) return;
    const bib = session.runner.bib || user.uid || user.name;
    window.trtGpsTracker.start(session.runner.eventId, bib, setLocalPos);
  }, [runnerStarted, runnerFinished, session.runner && session.runner.dnf]);

  // Off-route alert: a single momentarily-noisy GPS fix shouldn't trigger
  // this, so it only fires once the runner has been consistently >100m
  // from the course for a while — tracked as a timestamp in a ref (not
  // state) since it's an implementation detail nothing else reads.
  // Re-evaluated on a timer too, not just when a new GPS fix arrives,
  // because a runner who's stopped moving off-route stops producing new
  // pings entirely (the native tracker only pushes on ~10m of movement) —
  // without the timer, someone who wandered off and then sat down would
  // never actually cross the sustained-duration threshold.
  const [isOffRoute, setIsOffRoute] = uS(false);
  const offRouteSinceRef = uR(null);
  uE(() => {
    const finished = session.runner && session.runner.checkins.some(c => c.cp === 'finish');
    if (isSpectator || !session.runner || !course || !session.runner.checkins.length || finished || session.runner.dnf) {
      offRouteSinceRef.current = null;
      setIsOffRoute(false);
      return;
    }
    function evaluate() {
      const gpsLive = effectiveLivePos && effectiveLivePos.at && (Date.now() - effectiveLivePos.at) < 2 * 60 * 1000 && effectiveLivePos.lat != null;
      if (!gpsLive) { offRouteSinceRef.current = null; setIsOffRoute(false); return; }
      const { distKm } = nearestKmForPoint(course.points, effectiveLivePos.lat, effectiveLivePos.lon);
      if (distKm > ON_COURSE_KM) {
        if (!offRouteSinceRef.current) offRouteSinceRef.current = Date.now();
        setIsOffRoute(Date.now() - offRouteSinceRef.current > OFF_ROUTE_ALERT_MS);
      } else {
        offRouteSinceRef.current = null;
        setIsOffRoute(false);
      }
    }
    evaluate();
    const id = setInterval(evaluate, 20000);
    return () => clearInterval(id);
  }, [isSpectator, session.runner, course, effectiveLivePos]);

  // A cutoff banner alone still left a runner "active" forever once they
  // blew past it without ever tapping DNF themselves — Results/Ranking
  // never learned anything happened, and this device's own clock (see
  // TrackTab) had no dnfAt to freeze at either. Auto-DNF the moment cutoff
  // passes, the same way a manual DNF already works (stop GPS, patch the
  // real roster record so RD/Results see it too, not just a local-only
  // display trick). Only fires once per runner — dnf/checkins in the
  // effect deps means it naturally stops re-checking the instant the
  // roster record already reflects dnf=true from anywhere (this device,
  // another device, or Admin).
  uE(() => {
    if (isSpectator || !session.runner || !currentEvent) return;
    const r = session.runner;
    const finished = (r.checkins || []).some(c => c.cp === 'finish');
    if (finished || r.dnf) return;
    const combine = window.eventStatus && window.eventStatus.combineDateTime;
    const distDef = (currentEvent.distances || []).find(d => d.label === r.dist);
    const gunMs = distDef && distDef.cpTimes && combine ? combine(currentEvent.raceDateISO, distDef.cpTimes.start) : null;
    const cutoffMs = (gunMs != null && distDef && distDef.cutoff) ? gunMs.getTime() + parseFloat(distDef.cutoff) * 60000 : null;
    if (cutoffMs == null) return;
    function checkCutoff() {
      if (Date.now() < cutoffMs) return;
      if (window.trtGpsTracker) window.trtGpsTracker.stop();
      if (r.rosterId && window.runnerStore) window.runnerStore.updateRunnerProgress(r.rosterId, { dnf: true, dnfAt: cutoffMs });
      updateRunner(prev => ({ ...prev, dnf: true, dnfAt: cutoffMs }));
    }
    checkCutoff();
    const id = setInterval(checkCutoff, 20000);
    return () => clearInterval(id);
  }, [isSpectator, session.runner, currentEvent]);

  // Track tab's "เพซปัจจุบัน"/"ความชัน" used to be hardcoded demo strings
  // ("6'42\"/กม.", "+4.2%") shown for every runner regardless of how they
  // were actually doing. Pace now comes from live GPS speed when a fix is
  // fresh (<2min), falling back to average pace-so-far (elapsed ÷ distance
  // covered) — same reasoning as everywhere else GPS/checkpoints are mixed.
  // Gradient reads the real course elevation at the runner's current km.
  const trackPace = uM(() => {
    if (isSpectator || !session.runner || !session.runner.checkins.length) return '—';
    const finished = session.runner.checkins.some(c => c.cp === 'finish');
    const gpsLive = !finished && effectiveLivePos && effectiveLivePos.at && (Date.now() - effectiveLivePos.at) < 2 * 60 * 1000;
    if (gpsLive && effectiveLivePos.speed > 0.3) {
      return fmtPacePref(1000 / effectiveLivePos.speed / 60, prefs);
    }
    const combine = window.eventStatus && window.eventStatus.combineDateTime;
    const startCk = session.runner.checkins.find(c => c.cp === 'start');
    const finishCk = session.runner.checkins.find(c => c.cp === 'finish');
    const startMs = startCk && combine && currentEvent ? combine(currentEvent.raceDateISO, startCk.t) : null;
    const finishMs = finishCk && combine && currentEvent ? combine(currentEvent.raceDateISO, finishCk.t, startMs) : null;
    const km = session.runner.progressKm;
    if (!startMs || !km) return gpsLive ? 'หยุดอยู่' : '—';
    // Once finished, average pace must be measured up to the actual finish
    // scan — using Date.now() here kept dividing by an ever-growing
    // "elapsed" time long after the race was over, producing absurd
    // pace figures (e.g. 208'20"/km) for anyone who opened the app well
    // after they'd already crossed the line.
    const endMs = finished ? finishMs : Date.now();
    if (endMs == null) return '—';
    const min = (endMs - startMs) / 60000 / km;
    return fmtPacePref(min, prefs) || '—';
  }, [isSpectator, session.runner, currentEvent, effectiveLivePos, prefs]);
  const trackGradient = uM(() => {
    if (isSpectator || !session.runner || !session.runner.checkins.length || !course || !course.points) return '—';
    const gpsLive = effectiveLivePos && effectiveLivePos.at && (Date.now() - effectiveLivePos.at) < 2 * 60 * 1000 && effectiveLivePos.lat != null;
    const projection = gpsLive ? nearestKmForPoint(course.points, effectiveLivePos.lat, effectiveLivePos.lon, session.runner.progressKm) : null;
    const km = (projection && projection.distKm < ON_COURSE_KM) ? projection.km : session.runner.progressKm;
    const gain = gainAtKmForPoints(course.points, km);
    return `+${gain} ม.`;
  }, [isSpectator, session.runner, course, effectiveLivePos]);

  function toggleFavorite(bib) {
    setFavBibs(list => {
      const next = list.includes(bib) ? list.filter(b => b !== bib) : [...list, bib];
      saveFavorites(next);
      return next;
    });
  }

  const seq = !isSpectator && cpSeqFor(currentEvent);
  const nextCp = seq && seq[session.runner.checkins.length];

  function doScan() {
    setScanning(true);
  }
  function scanComplete() {
    setScanning(false);
    const t = new Date().toTimeString().slice(0, 8);
    const km = cpKmFor(currentEvent, nextCp, session.runner.dist);
    const checkins = [...session.runner.checkins, { cp: nextCp, t }];
    updateRunner(r => ({ ...r, checkins, progressKm: km }));
    setScanned({ cp: cpLabelFor(currentEvent, nextCp), km });
    // Scanning the start CP is the "gun goes off" moment — that's when GPS
    // should start recording, not the instant the phone got permission.
    if (window.trtGpsTracker) {
      if (nextCp === 'start') {
        const bib = session.runner.bib || session.user.uid || session.user.name;
        window.trtGpsTracker.start(session.runner.eventId, bib, setLocalPos);
      } else if (nextCp === 'finish') {
        window.trtGpsTracker.stop();
      }
    }
    if (nextCp === 'finish') saveCertificateResult(session, currentEvent, checkins);
  }

  // Auto-checkin (see Admin's "วิธีเช็คพอยต์" toggle) — same effect as
  // scanning a QR, just triggered by GPS proximity instead of a camera
  // read. Only covers mid-course checkpoints and the finish; the start
  // line always goes through its own QR scan regardless of this setting
  // (see the 'qr-start' screen below — it's the moment gun time starts,
  // and normally has real people staffing it anyway).
  const autoCheckinRef = uR({ cp: null, hits: 0, firedFor: null });
  uE(() => {
    if (isSpectator || !session.runner || !currentEvent || currentEvent.checkpointMode !== 'auto') return;
    if (!nextCp || nextCp === 'start') return;
    if (!course || !effectiveLivePos || effectiveLivePos.lat == null) return;
    if (autoCheckinRef.current.firedFor === nextCp) return; // already fired this tick, waiting for checkins to catch up
    if (autoCheckinRef.current.cp !== nextCp) autoCheckinRef.current = { cp: nextCp, hits: 0, firedFor: null };
    const target = checkpointLatLon(course, cpKmFor(currentEvent, nextCp, session.runner.dist));
    if (!target) return;
    const distKm = window.courseGeo.haversineKm(effectiveLivePos.lat, effectiveLivePos.lon, target.lat, target.lon);
    if (distKm <= AUTO_CHECKIN_RADIUS_KM) {
      autoCheckinRef.current.hits += 1;
      if (autoCheckinRef.current.hits >= AUTO_CHECKIN_CONFIRM_HITS) {
        autoCheckinRef.current.firedFor = nextCp;
        scanComplete();
      }
    } else {
      autoCheckinRef.current.hits = 0;
    }
  }, [isSpectator, session.runner, currentEvent, course, effectiveLivePos, nextCp]);

  if (scanning) return <QrScanScreen label={nextCp === 'start' ? 'จุดสตาร์ท' : cpLabelFor(currentEvent, nextCp)}
    expectedCode={`TRT:${session.runner.eventId}:${nextCp}`} onBack={() => setScanning(false)} onScanned={scanComplete}/>;
  if (scanned) return <ScanSuccessScreen cp={scanned.cp} km={scanned.km} onDone={() => setScanned(null)}/>;
  if (pickingFav) return <FavoritePickerScreen eventId={currentEventId} onBack={() => setPickingFav(false)} favBibs={favBibs} onToggle={toggleFavorite}/>;

  const TABS = [
    !isSpectator && ['track', TrackIcon, 'Track'],
    ['route', RouteIcon, 'Route'], ['ranking', RankingIcon, 'Ranking'], ['friends', FriendsIcon, 'Friends'],
    ['event', null, 'Event'],
  ].filter(Boolean);

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: C.bg, fontFamily: C.font, overflow: 'hidden', position: 'relative' }}>
      {/* The outer #phone shell (index.html) already reserves
          env(safe-area-inset-top) for the notch/Dynamic Island on real
          devices — a flat 40px on top of that doubled up the gap. Fall
          back to 40px only where there's no safe-area to speak of. */}
      <div style={{ padding: '12px 18px 8px', paddingTop: 'max(12px, env(safe-area-inset-top))', display: 'flex', alignItems: 'center', gap: 10, justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {/* Only a spectator ever has "the runner list" to go back to —
              a runner's own session has no such picker. The bottom "Event"
              tab already goes further back (to the event list itself), but
              that skipped straight past the picker with no way to just
              switch who's being followed without starting over. */}
          {isSpectator && onBackToPicker && <BackBtn onClick={onBackToPicker} inline/>}
          <Brand/>
        </div>
        <PersonIcon size={30} onClick={onProfile} photo={user.avatarPhoto}/>
      </div>
      <div key={tab} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', animation: 'trtFadeIn 0.2s ease' }}>
        {!isSpectator && tab === 'track' && <TrackTab runner={{ ...session.runner,
          pace: trackPace, gradient: trackGradient }} event={currentEvent} onScan={doScan} onSos={onSos} onDnf={onDnf} offRoute={isOffRoute} onCancelSos={onCancelSos}/>}
        {/* A spectator's Route tab is now the exact same Info/Splits/Map/
            Trophy screen as tapping a friend from the Friends tab
            (embedded — no ✕, no "set as main tracked runner" button,
            since this already *is* that) instead of the separate RouteTab
            layout it used to be — those had drifted into two different
            shapes for what's conceptually the same "look at this one
            runner" screen. A runner's own Route tab (map/elevation of
            their own progress, no checkpoint-detail panel) is unaffected. */}
        {tab === 'route' && isSpectator && (
          followedRunner
            ? <FriendDetailSheet runner={followedRunner} eventId={currentEventId} event={currentEvent} embedded/>
            : <EmptyState icon="🏃" text="ยังไม่ได้เลือกนักวิ่งที่จะติดตาม"/>
        )}
        {tab === 'route' && !isSpectator && <RouteTab course={course} event={currentEvent} runner={session.runner} spectatorRunner={null} livePos={effectiveLivePos}/>}
        {/* Used to pass null here for a spectator (isSpectator true — the
            "Follow the race" flow), same as it once did for RouteTab/
            FriendsTab before those were fixed to use currentEventId. That
            forced RankingTab's realRunners lookup to null, falling back to
            the old simulated `snap` demo dataset — whose distance labels
            (11K/22K/29K) never match a real event's own distances (e.g.
            27K here), so the gender/distance filter always matched zero
            rows and Ranking just rendered blank for every spectator
            following a real event. */}
        {tab === 'ranking' && <RankingTab snap={snap} eventId={currentEventId} event={currentEvent}/>}
        {/* Only spectators (not a registered runner's own session) can
            switch who Route tab's checkpoint view follows — a runner's own
            Route tab stays about their own race regardless of who they
            look at in Friends, same as it always has (see FriendMapSheet/
            FriendDetailSheet for that case instead). Before this, the only
            way to switch who "follow the race" was watching required
            backing all the way out to the Event tab and re-picking a name
            from scratch — Route tab kept showing whoever was picked there
            no matter who got tapped inside Friends afterward. */}
        {tab === 'friends' && <FriendsTab eventId={currentEventId} event={currentEvent} followedBib={isSpectator ? session.followBib : (session.runner && session.runner.bib)} favBibs={favBibs} onAddFavorite={() => setPickingFav(true)} onRemoveFavorite={toggleFavorite}
          onFollow={isSpectator ? (bib) => {
            persist({ ...session, followBib: bib });
            const picked = window.runnerStore && currentEventId && window.runnerStore.listRunners(currentEventId).find(r => r.bib === bib);
            setFollowToast(picked ? `ตั้ง "${picked.nickname}" เป็นคนที่ติดตามหลักแล้ว · ไปที่แท็บ Route` : null);
            setTimeout(() => setFollowToast(null), 2800);
            setTab('route');
          } : null}/>}
      </div>
      {followToast && <div style={{ position: 'absolute', top: 14, left: '50%', transform: 'translateX(-50%)', zIndex: 30,
        padding: '10px 16px', background: '#3a3a3a', color: '#fff', borderRadius: 999, fontSize: 12.5, whiteSpace: 'nowrap',
        boxShadow: '0 6px 20px rgba(0,0,0,0.25)' }}>⭐ {followToast}</div>}
      <div style={{ flexShrink: 0, display: 'flex', borderTop: `1px solid #d8d2c2`, background: '#fff', padding: '6px 4px 20px' }}>
        {TABS.map(([k, Icon, label]) => (
          <div key={k} onClick={() => k === 'event' ? onHome() : setTab(k)} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, padding: '6px 0', color: tab === k ? C.brand : C.mute2, cursor: 'pointer' }}>
            {k === 'event' ? <HomeIcon size={17} active={tab === k}/> : <Icon size={19}/>}
            <span style={{ fontFamily: C.mono, fontSize: 9.5, fontWeight: 600 }}>{label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Root ───────────────────────────────────────────────────────────────────
// Same "have they actually scanned the start QR yet" check used when
// opening the runner space and on every page load/refresh — a registered
// runner who hasn't started belongs on the pre-race countdown, not the
// live Track screen, no matter how they got back into the app.
// Reported as the app landing back on a race's own Track/Follow view every
// time the browser reopens, even for an event that's completely over — the
// saved session (which event/runner/spectator target) persists in
// localStorage indefinitely, and this used to resume straight into 'app'
// regardless of whether that event's own schedule had already ended.
// computeStatus checks the event's *official* end time (see
// event-status.js's eventWindow), not whether this one runner personally
// finished — a runner who just crossed the line mid-event still reads as
// 'live' here (the race overall isn't over yet), so this doesn't kick
// someone back to the event picker the moment they finish, only once the
// whole event's schedule has actually wrapped up.
function eventForResume(session) {
  const eventId = session.spectator ? session.followEventId : (session.runner && session.runner.eventId);
  return eventId ? getEvents().find(e => e.id === eventId) : null;
}
function initialScreenFor(session, savedScreen) {
  if (!session) return 'splash';
  const ev = eventForResume(session);
  const isPast = ev && window.eventStatus && window.eventStatus.computeStatus(ev) === 'past';
  if (session.spectator) {
    if (savedScreen === 'events' || isPast) return 'events';
    return 'app';
  }
  if (session.runner) {
    if (savedScreen === 'events' || isPast) return 'events';
    const started = (session.runner.checkins || []).some(c => c.cp === 'start');
    // Not started and not sitting on the event picker — always the pre-race
    // countdown, never straight into Track.
    return started ? 'app' : 'prerace';
  }
  return 'events';
}

function MobileApp() {
  // Applies the stored theme preference to <html data-theme> on every load
  // and whenever Settings changes it — called once here (not per-screen)
  // so the preference takes effect immediately on app start regardless of
  // whether Settings has ever actually been opened this session.
  useTheme();
  const [session, setSession] = uS(() => loadSession());
  // A session only belongs on the 'app' screen once it actually has a
  // runner or is following one — otherwise (logged in but never registered/
  // followed a race, e.g. a stale session from a previous test) land on the
  // event picker instead of crashing AppShell on a null runner.
  const [screen, setScreen] = uS(() => initialScreenFor(session, loadSavedScreen()));
  uE(() => { saveScreen(screen); }, [screen]);
  const [modal, setModal] = uS(null); // 'profile' | 'sos' | 'dnf'
  const [pendingEvent, setPendingEvent] = uS(null);
  // See handleLogin's own comment — guards a slow cloud profile fetch from
  // clobbering a fresher local onboarding submission that finished first.
  const profileSubmittedRef = uR(false);

  function persist(next) { setSession(next); saveSession(next); }

  // Recovers "you already registered" across devices/browsers instead of
  // only trusting this device's local session — looks up the roster by the
  // logged-in Google account's uid (see runnerStore.listRunnersByUid) and
  // restores it into the session if this device doesn't already know about
  // a registration. Re-checks when runner data syncs in from Firestore
  // (e.g. right after login, before the initial fetch has landed).
  uE(() => {
    function tryRecover() {
      if (!session || !session.user || !session.user.uid || session.runner || session.spectator) return;
      if (!window.runnerStore) return;
      const mine = window.runnerStore.listRunnersByUid(session.user.uid);
      if (!mine.length) return;
      const rec = mine.slice().sort((a, b) => (b.registeredAt || 0) - (a.registeredAt || 0))[0];
      persist({
        ...session,
        runner: { dist: rec.distance, name: rec.nickname, checkins: rec.checkins || [], progressKm: rec.progressKm || 0, eventId: rec.eventId, bib: rec.bib, rosterId: rec.id },
      });
    }
    tryRecover();
    window.addEventListener('trt:runners-updated', tryRecover);
    return () => window.removeEventListener('trt:runners-updated', tryRecover);
  }, [session && session.user && session.user.uid]);

  // Once a runner is registered, this device's session.runner is only ever
  // patched by its own actions (a checkin scan, SOS, DNF) — an edit Admin
  // makes directly on the roster record (correcting a mis-typed distance,
  // fixing a name, marking DNF from the desk) has no path back into an
  // already-open session, so the runner's own app would show the old value
  // forever even after the corrected record has already synced down via
  // runnerStore. Mirror the fields Admin can actually edit back onto the
  // session whenever the roster changes.
  uE(() => {
    const rosterId = session && session.runner && session.runner.rosterId;
    const eventId = session && session.runner && session.runner.eventId;
    if (!rosterId || !eventId || !window.runnerStore) return;
    function syncRunner() {
      const rec = window.runnerStore.listRunners(eventId, { includeCancelled: true }).find(r => r.id === rosterId);
      if (!rec) return;
      // A cancellation (Admin's "ยกเลิก" in the runner-manager, or the
      // runner's own cancelRegistration) used to have no path back into an
      // already-open session either — same gap as the comment above, just
      // for the one field that isn't safe to just patch in place, since
      // the rest of this effect otherwise keeps mirroring a roster record
      // that no longer represents an active registration at all. Clear the
      // stale session and bounce back to the event list instead of leaving
      // the device frozen on a Track tab for a registration that's gone.
      if (rec.cancelled) {
        setSession(prev => {
          if (!prev || !prev.runner || prev.runner.rosterId !== rosterId) return prev;
          const next = { ...prev, runner: null };
          saveSession(next);
          return next;
        });
        setScreen('events');
        return;
      }
      setSession(prev => {
        if (!prev || !prev.runner || prev.runner.rosterId !== rosterId) return prev;
        const patch = { dist: rec.distance, name: rec.nickname, checkins: rec.checkins || [], progressKm: rec.progressKm || 0, bib: rec.bib, dnf: !!rec.dnf, dnfAt: rec.dnfAt || null, sos: !!rec.sos, sosReason: rec.sosReason || '' };
        const same = Object.keys(patch).every(k => JSON.stringify(patch[k]) === JSON.stringify(prev.runner[k]));
        if (same) return prev;
        const next = { ...prev, runner: { ...prev.runner, ...patch } };
        saveSession(next);
        return next;
      });
    }
    syncRunner();
    window.addEventListener('trt:runners-updated', syncRunner);
    return () => window.removeEventListener('trt:runners-updated', syncRunner);
  }, [session && session.runner && session.runner.rosterId, session && session.runner && session.runner.eventId]);

  // pullProfileFromCloud (in handleLogin) only ever fetches "whatever's
  // there right now" once, at the moment this device signs in — a profile
  // edit made on a *different* device afterward (e.g. uploading a new
  // avatar photo from the web while the phone app is still open from an
  // earlier login) has no way back into an already-running session. Keep a
  // live listener on this account's profile doc for as long as the session
  // is open instead, so a change on one device shows up on the other
  // without needing a fresh logout/login.
  uE(() => {
    const uid = session && session.user && session.user.uid;
    if (!uid) return;
    let unsub = null;
    let authUnsub = null;
    let cancelled = false;
    function subscribe() {
      if (unsub) { unsub(); unsub = null; }
      unsub = window.fb.watchDocById('profiles', uid, remote => {
        if (!remote) return;
        setSession(prev => {
          if (!prev || !prev.user || prev.user.uid !== uid) return prev;
          const patch = {};
          PROFILE_FIELDS.forEach(k => { patch[k] = remote[k] ?? ''; });
          const same = Object.keys(patch).every(k => JSON.stringify(patch[k]) === JSON.stringify(prev.user[k]));
          if (same) return prev;
          const next = { ...prev, user: { ...prev.user, ...patch } };
          saveProfile(next.user);
          saveSession(next);
          return next;
        });
      });
    }
    function start() {
      if (cancelled || !window.fb) return;
      // Firestore's own security rules require an authenticated request to
      // read this account's profile doc (unlike the public `runners`
      // roster) — on a cold native launch, `window.fb` can be ready before
      // Firebase Auth has actually finished restoring the persisted native
      // sign-in. Subscribing at that instant gets a permission-denied that
      // the Firestore SDK never automatically retries, even once auth
      // catches up a moment later — the listener just stays dead for the
      // rest of the session. Re-subscribing fresh on every auth state
      // change (including that first restore) recovers from exactly that.
      authUnsub = window.fb.onAuthChange(u => { if (u && u.uid === uid) subscribe(); });
    }
    // firebase.js loads as an async module — on a cold launch that already
    // has a logged-in session, this effect can run before window.fb exists.
    // Without this fallback it would silently never subscribe for the rest
    // of the session, since uid (the only dependency) doesn't change again.
    if (window.fb) start();
    else window.addEventListener('trt:firebase-ready', start, { once: true });
    return () => { cancelled = true; window.removeEventListener('trt:firebase-ready', start); if (unsub) unsub(); if (authUnsub) authUnsub(); };
  }, [session && session.user && session.user.uid]);

  // A session can point at an event that no longer exists (Admin deleted
  // it, or — before the loadEvents empty-array bug was fixed — deleting
  // every event reseeded a *different* demo event under the same-looking
  // slot). Without this check the app just trusted the stale
  // runner/spectator record forever and kept showing Track/AppShell for an
  // event that's gone, instead of sending the user back to pick one.
  uE(() => {
    function validateEvent() {
      if (!session) return;
      const eventId = session.runner ? session.runner.eventId : (session.spectator ? session.followEventId : null);
      if (!eventId) return;
      const events = getEvents();
      if (events.some(e => e.id === eventId)) return;
      persist({ ...session, runner: null, spectator: false, followBib: null, followEventId: null });
      setScreen('events');
    }
    validateEvent();
    window.addEventListener('trt:events-updated', validateEvent);
    return () => window.removeEventListener('trt:events-updated', validateEvent);
  }, [session && session.runner && session.runner.eventId, session && session.followEventId]);

  function handleLogin(authedUser) {
    // Guards against a real race: pullProfileFromCloud below is a one-shot
    // listener that can resolve at any point after this runs, completely
    // independent of what the person does with the onboarding form in the
    // meantime. If they finish onboarding (finishOnboard, below) before
    // that resolves, this flag tells the pull's callback its data is now
    // stale — without it, a slow cloud fetch landing *after* a fresh
    // submission would silently overwrite what was just typed and saved
    // with older data, discarding it.
    profileSubmittedRef.current = false;
    const cached = loadProfile();
    // The local cache is scoped to this *device*, not this account — a
    // second real person signing in with their own different account on
    // the same phone (e.g. borrowing a friend's device to test their own
    // login) used to inherit whoever signed in last's nickname, phone,
    // emergency contact, and avatar photo, since only the identity fields
    // (email/name/uid/photo/provider) were ever swapped out. Only reuse
    // the cached supplementary fields when it's genuinely the same account
    // signing back in; a different uid starts blank and waits on the
    // Firestore pull below to fill in *that* account's own real data.
    const sameAccount = cached && cached.uid === authedUser.uid;
    const { email: _e, name: _n, uid: _u, photo: _p, provider: _pr, ...cachedPrefs } = cached || {};
    const savedPrefs = sameAccount ? cachedPrefs : {};
    const localUser = { ...savedPrefs, ...authedUser };
    persist({ user: localUser, runner: null });
    // A completed local profile for this exact account can be trusted
    // immediately, no need to wait on a network round trip just to show
    // the same thing back. Anyone else (a fresh device, or an account
    // that's never finished onboarding here before) sees a brief loading
    // screen instead of the onboarding form's empty fields — see
    // LoadingProfileScreen's own comment for why that matters.
    setScreen(sameAccount && cached.profileCompleted ? 'events' : 'loading-profile');

    // Fallback for a genuinely new account (never onboarded on any
    // device) or no connectivity at all — pullProfileFromCloud has
    // nothing to come back with either way, so don't leave the loading
    // screen up forever waiting for a callback that may never fire.
    const fallbackTimer = setTimeout(() => {
      if (!profileSubmittedRef.current) setScreen('onboard');
    }, 4000);

    // The local cache above is per-browser/app-context (Safari, Chrome, the
    // native app's own WebView each have separate localStorage) — the same
    // account filling in their phone/emergency contact from one context
    // wouldn't show up in another. Firestore is the account-wide (uid)
    // source of truth for these fields; pull it down and let it win over
    // whatever's cached locally, then cache the merged result too so it's
    // available next time even offline.
    pullProfileFromCloud(authedUser.uid, (remote) => {
      clearTimeout(fallbackTimer);
      if (profileSubmittedRef.current) return; // see the comment on the flag's declaration above
      if (!remote) { setScreen('onboard'); return; }
      const merged = { ...localUser, ...remote };
      saveProfile(merged);
      persist({ user: merged, runner: null });
      setScreen(merged.profileCompleted ? 'events' : 'onboard');
    });
  }
  function finishOnboard(nextUser) {
    profileSubmittedRef.current = true;
    const completed = { ...nextUser, profileCompleted: true };
    saveProfile(completed);
    syncProfileToCloud(completed.uid, completed);
    persist({ ...session, user: completed });
    setScreen('events');
  }
  // Escape hatch for a new sign-in who isn't ready to fill the required
  // profile fields yet (App Store guideline 5.1.1 concerns aside, getting
  // permanently stuck on this screen with no way out is a bad experience
  // on its own) — signs back out rather than leaving onboarding half-done,
  // since nothing here was ever saved to the account in the first place.
  function cancelOnboard() {
    profileSubmittedRef.current = true; // stop a slow pullProfileFromCloud from re-opening onboard after this
    if (window.fb) window.fb.signOutUser().catch(() => {});
    clearSession();
    setSession(null);
    setScreen('login');
  }
  async function openRunnerSpace(ev) {
    setPendingEvent(ev);
    if (session && session.runner && session.runner.eventId === ev.id) {
      // The syncRunner effect above already clears session.runner once it
      // notices a cancellation — but that only fires after a
      // 'trt:runners-updated' event actually reaches this device. Re-check
      // directly here too, so tapping straight back into this event right
      // after cancelling (the same flow this ticket is about — cancel in
      // Admin, then immediately try to re-register to test again) can't
      // possibly race that: a cached session.runner is only trusted once
      // it's confirmed still active in the roster right now.
      const rosterRec = window.runnerStore && session.runner.rosterId &&
        window.runnerStore.listRunners(ev.id).find(r => r.id === session.runner.rosterId);
      const cancelled = window.runnerStore && session.runner.rosterId && !rosterRec;
      if (!cancelled) {
        // Self-healing: this device already knows for certain it's this
        // runner's own registration (matched by rosterId, no uid lookup
        // needed) — if the roster record's own uid is missing or stale
        // (e.g. it got created before login finished resolving, or before
        // uid was even part of what registerRunner saved), patch it to
        // match now. Otherwise a *different* device logged into the same
        // account can never find this registration via the cross-device
        // uid lookup below, even once its own sync is fully caught up —
        // reported directly: registered on the web, opened the native app
        // signed into the same Google account (confirmed identical uid on
        // both), still asked to register again.
        if (rosterRec && session.user && session.user.uid && rosterRec.uid !== session.user.uid && window.runnerStore) {
          window.runnerStore.updateRunnerProgress(rosterRec.id, { uid: session.user.uid });
        }
        // Same idea for birthYear — added to Profile after age-category
        // ranking shipped, so anyone who registered before then (or who
        // just never filled it in until now) has no way for that value to
        // reach their existing roster record on its own; registerRunner
        // only ever copies it once, at registration time.
        if (rosterRec && session.user && session.user.birthYear && !rosterRec.birthYear && window.runnerStore) {
          window.runnerStore.updateRunnerProgress(rosterRec.id, { birthYear: session.user.birthYear });
        }
        // Same self-heal, same reasoning, for nationality.
        if (rosterRec && session.user && session.user.nationality && !rosterRec.nationality && window.runnerStore) {
          window.runnerStore.updateRunnerProgress(rosterRec.id, { nationality: session.user.nationality });
        }
        // A leftover session.spectator=true from an earlier "Follow the
        // race" tap (any event, any time before) doesn't get cleared by
        // anything else once a runner comes back to their *own* Runner
        // Space — AppShell reads isSpectator off this flag alone, so it
        // kept showing the spectator UI (no Track tab, wrong data source
        // for things like Ranking) despite session.runner being correct
        // and current the whole time.
        const nextSession = session.spectator ? { ...session, spectator: false, followBib: null, followEventId: null } : session;
        if (nextSession !== session) persist(nextSession);
        setScreen(initialScreenFor(nextSession));
        return;
      }
      persist({ ...session, runner: null });
    }
    // A fresh device (native app just installed, browser data cleared)
    // starts with an empty local roster cache until the first real
    // Firestore sync lands — checking the uid-based lookup below against
    // that empty cache always came back "not registered", even for
    // someone who really did register from a different device, silently
    // sending them through the whole registration form again. Reported
    // directly: registered via a browser, opened the native app signed
    // into the same account, got asked to register from scratch. Give the
    // roster sync a real chance to land first.
    if (window.runnerStore && window.runnerStore.waitUntilReady) {
      await window.runnerStore.waitUntilReady();
    }
    // session.runner only ever holds one registration at a time — if this
    // runner has registered for more than one event, whichever one the
    // cross-device recovery above last picked (most recently registered)
    // is what's cached there, which might not be *this* event. Look up the
    // roster for this specific event by uid before assuming they've never
    // registered for it and sending them to the registration form again.
    if (session && session.user && session.user.uid && window.runnerStore) {
      const rec = window.runnerStore.listRunnersByUid(session.user.uid).find(r => r.eventId === ev.id);
      if (rec) {
        const runner = { dist: rec.distance, name: rec.nickname, checkins: rec.checkins || [], progressKm: rec.progressKm || 0, eventId: rec.eventId, bib: rec.bib, rosterId: rec.id };
        // Same stale-spectator-flag clear as the fast path above.
        const nextSession = { ...session, runner, spectator: false, followBib: null, followEventId: null };
        persist(nextSession);
        setScreen(initialScreenFor(nextSession));
        return;
      }
    }
    setScreen('register');
  }
  // registerRunner is async now — it needs a real Firestore round-trip
  // (window.fb.allocateNextBib) to hand out a bib number that's actually
  // guaranteed not to collide with anyone else registering at the same
  // moment, instead of the old instant-but-sometimes-wrong local guess.
  // RegisterScreen already disables its submit button/guards double-taps
  // (see its own submittedRef) for exactly this kind of async submit.
  async function afterRegister(data) {
    // openRunnerSpace already checks "already registered by this uid" before
    // ever sending someone to this screen — but that check runs once, on
    // navigation in. It can't see a registration that lands *after* it ran
    // (a second tap on the same device before the first submit's Firestore
    // round-trip settles, e.g. the exact "same name, two bibs" duplicate
    // reported directly), and registerRunner itself has never enforced this
    // — it just writes a new roster row unconditionally. Re-check right
    // here, immediately before writing, so a genuine double-submit reuses
    // the existing record instead of creating a second one.
    if (pendingEvent && session.user && session.user.uid && window.runnerStore) {
      const dup = window.runnerStore.listRunnersByUid(session.user.uid).find(r => r.eventId === pendingEvent.id);
      if (dup) {
        const runner = { dist: dup.distance, name: dup.nickname, checkins: dup.checkins || [], progressKm: dup.progressKm || 0, eventId: dup.eventId, bib: dup.bib, rosterId: dup.id };
        persist({ ...session, runner, spectator: false, followBib: null });
        setScreen('register-success');
        return;
      }
    }
    let runner = { dist: data.dist, name: data.nick, checkins: [], progressKm: 0, eventId: pendingEvent && pendingEvent.id };
    if (pendingEvent) {
      window.eventStore.incrementRegistration(pendingEvent.id, data.dist);
      // Writes a real roster entry (name/bib/distance) separate from the
      // registration *count* above — this is what makes a runner show up
      // as themselves instead of just a +1 on the quota. See
      // src/runner-store.js.
      if (window.runnerStore) {
        // Emergency contact name and blood type/medical notes only ever get
        // asked once, in the full Profile screen (see ProfileScreen) — the
        // quick registration form only has a single emergency phone field.
        // Pull the richer profile fields in here too so RD actually has
        // something to act on if this runner ever needs real help, instead
        // of that data sitting only in this device's local profile where
        // nobody else can ever see it.
        const rosterEntry = await window.runnerStore.registerRunner(pendingEvent, {
          distance: data.dist, nickname: data.nick, phone: data.phone, gender: data.gender,
          emgName: session.user.emgName || '', emgPhone: data.emg || session.user.emgPhone || '',
          emgName2: session.user.emgName2 || '', emgPhone2: session.user.emgPhone2 || '',
          bloodType: session.user.bloodType || '', medical: session.user.medical || '',
          email: session.user.email || '', uid: session.user.uid,
          avatarPhoto: session.user.avatarPhoto || '', birthYear: session.user.birthYear || '', nationality: session.user.nationality || '',
        });
        runner = { ...runner, bib: rosterEntry.bib, rosterId: rosterEntry.id };
      }
    }
    persist({
      ...session,
      user: { ...session.user, nickname: session.user.nickname || data.nick, phone: session.user.phone || data.phone, emgPhone: session.user.emgPhone || data.emg },
      runner,
      spectator: false, followBib: null,
    });
    setScreen('register-success');
  }
  // Self-service cancel — mirrors what Admin's runner table already does
  // (runnerStore.deleteRunner + eventStore.decrementRegistration), gated on
  // the same registration-close cutoff used everywhere else so a runner
  // can't cancel after materials (bib/shirt) are already being prepared.
  function cancelRegistration() {
    if (!session.runner) return;
    if (session.runner.rosterId && window.runnerStore) window.runnerStore.cancelRunner(session.runner.rosterId, 'runner');
    if (window.eventStore) window.eventStore.decrementRegistration(session.runner.eventId, session.runner.dist);
    persist({ ...session, runner: null });
    setScreen('events');
  }
  function updateRunner(fn) {
    const nextRunner = fn(session.runner);
    persist({ ...session, runner: nextRunner });
    if (nextRunner.rosterId && window.runnerStore) {
      window.runnerStore.updateRunnerProgress(nextRunner.rosterId, { checkins: nextRunner.checkins, progressKm: nextRunner.progressKm });
    }
  }
  function updateUser(nextUser) {
    const withCompleted = { ...nextUser, profileCompleted: true };
    saveProfile(withCompleted);
    // The roster record (what friends/RD actually see — the avatar in the
    // "add friend" list, live monitor, etc.) is a separate document written
    // once at registration; a photo changed afterward in the profile screen
    // needs its own explicit push to reach it. This account may hold roster
    // records from several past/other events (see race history) — patching
    // only session.runner (whichever event is currently active) left every
    // other one of this same person's own past registrations permanently
    // blank, since those events' Runner Space will never be reopened again
    // to trigger openRunnerSpace's per-event self-heal. Patch all of them.
    if (window.runnerStore) {
      const patch = {
        avatarPhoto: withCompleted.avatarPhoto || '',
        birthYear: withCompleted.birthYear || '',
        nationality: withCompleted.nationality || '',
      };
      (window.runnerStore.listRunnersByUid(withCompleted.uid, { includeCancelled: true }) || [])
        .forEach(r => window.runnerStore.updateRunnerProgress(r.id, patch));
    }
    persist({ ...session, user: withCompleted });
    // Returned so ProfileScreen can surface a real error instead of the
    // failure just vanishing into a console nobody checks on a phone.
    return syncProfileToCloud(withCompleted.uid, withCompleted);
  }
  // App Store guideline 5.1.1(v) — account deletion, initiated and
  // completed entirely in-app (no "email us" detour). Removes this
  // person's own data (profile doc + every roster entry tied to their
  // uid, across every event they ever registered for — see updateUser's
  // comment on listRunnersByUid for why it's not just the active one)
  // before deleting the Firebase Auth account itself, since the Firestore
  // deletes need an authenticated uid to be allowed by security rules.
  // Returns an error string on failure (e.g. 'auth/requires-recent-login'
  // after a long-dormant session — caller asks the user to sign in again
  // and retry) or null on success.
  async function deleteAccount() {
    const uid = session.user.uid;
    try {
      if (window.runnerStore) {
        (window.runnerStore.listRunnersByUid(uid, { includeCancelled: true }) || [])
          .forEach(r => window.runnerStore.deleteRunner(r.id));
      }
      if (window.fb) {
        await window.fb.deleteDocById('profiles', uid).catch(() => {});
        await window.fb.deleteAccount();
      }
      clearSession();
      setSession(null);
      setModal(null);
      setScreen('login');
      return null;
    } catch (err) {
      return (err && (err.code || err.message)) || 'ไม่ทราบสาเหตุ';
    }
  }

  uE(() => { const id = 'trt-mobile-style'; if (document.getElementById(id)) return;
    const st = document.createElement('style'); st.id = id;
    st.textContent = '@keyframes trtSpin{to{transform:rotate(360deg)}} @keyframes trtFadeIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}} @keyframes trtToastIn{0%{opacity:0;transform:translate(-50%,-8px) scale(0.96)}100%{opacity:1;transform:translate(-50%,0) scale(1)}} @keyframes trtToastOut{0%{opacity:1;transform:translate(-50%,0) scale(1)}100%{opacity:0;transform:translate(-50%,-8px) scale(0.96)}} @keyframes trtShimmer{0%{background-position:-200px 0}100%{background-position:200px 0}} @keyframes trtPullSpin{to{transform:rotate(360deg)}} *{box-sizing:border-box} html,body{margin:0;background:#efe9dc}';
    document.head.appendChild(st);
  }, []);

  let body;
  if (screen === 'splash') body = <SplashScreen onDone={() => setScreen(session ? 'events' : 'login')}/>;
  else if (screen === 'login') body = <LoginScreen onLogin={handleLogin}/>;
  else if (screen === 'loading-profile') body = <LoadingProfileScreen/>;
  else if (screen === 'onboard') body = <ProfileScreen user={session.user} onboard onSave={finishOnboard} onClose={cancelOnboard}/>;
  else if (screen === 'events') body = <EventPickerScreen user={session.user} session={session}
    onOpenApp={openRunnerSpace}
    onFollow={(ev) => { setPendingEvent(ev); setScreen('follow-picker'); }}
    onProfile={() => setModal('profile')}
    onSettings={() => setScreen('settings')}/>;
  else if (screen === 'settings') body = <SettingsScreen onBack={() => setScreen('events')}/>;
  else if (screen === 'follow-picker') body = <FollowPickerScreen eventId={pendingEvent && pendingEvent.id} event={pendingEvent} onBack={() => setScreen('events')} onPick={(bib) => {
    persist({ ...session, spectator: true, followBib: bib, followEventId: pendingEvent && pendingEvent.id, runner: null });
    setScreen('app');
  }}/>;
  else if (screen === 'register') body = <RegisterScreen event={pendingEvent} profile={session.user} onDone={afterRegister} onBack={() => setScreen('events')}/>;
  else if (screen === 'register-success') body = <RegisterSuccessScreen dist={session.runner.dist} onContinue={() => setScreen('gps')}/>;
  else if (screen === 'gps') body = <GpsPermissionScreen onAllow={() => setScreen('prerace')} onBack={() => setScreen('register')}/>;
  else if (screen === 'prerace') {
    const preraceEvent = getEvents().find(e => e.id === session.runner.eventId);
    const canCancel = !preraceEvent || !window.eventStatus.computeClosed(preraceEvent);
    body = <PreRaceScreen event={preraceEvent} dist={session.runner.dist} onBack={() => setScreen('events')} onScan={() => setScreen('qr-start')} onPreview={() => setScreen('app')}
      onCancel={canCancel ? () => setModal('cancel-reg') : null}/>;
  }
  else if (screen === 'qr-start') body = <QrScanScreen label="จุดสตาร์ท" expectedCode={`TRT:${session.runner.eventId}:start`} onBack={() => setScreen('prerace')} onScanned={() => {
    updateRunner(r => ({ ...r, checkins: [{ cp: 'start', t: new Date().toTimeString().slice(0, 8) }], progressKm: 0 }));
    // Same "gun goes off" GPS start as the in-app rescan path in AppShell's
    // scanComplete — this is the one every runner actually goes through on
    // their real first Start scan (straight from PreRaceScreen, before
    // AppShell ever mounts), so it was the one that mattered most and had
    // been missing entirely: GPS never actually started for a normal
    // registration flow, only the SOS/finish stop-path existed.
    if (window.trtGpsTracker) {
      const bib = session.runner.bib || session.user.uid || session.user.name;
      window.trtGpsTracker.start(session.runner.eventId, bib);
    }
    setScreen('app');
  }}/>;
  else if (screen === 'app') body = <AppShell user={session.user} session={session} updateRunner={updateRunner}
    onSos={() => setModal('sos')} onDnf={() => setModal('dnf')} onProfile={() => setModal('profile')} onHome={() => setScreen('events')}
    onBackToPicker={session.spectator ? () => {
      setPendingEvent(getEvents().find(e => e.id === session.followEventId));
      setScreen('follow-picker');
    } : null}
    onCancelSos={() => {
      if (session.runner && session.runner.rosterId && window.runnerStore) {
        window.runnerStore.updateRunnerProgress(session.runner.rosterId, { sos: false, sosReason: '' });
        // resolvedBy blank — this is the runner cancelling their own
        // signal, not Admin responding to it (see resolveSosLog's comment).
        window.runnerStore.resolveSosLog(session.runner.rosterId, '');
      }
      persist({ ...session, runner: { ...session.runner, sos: false, sosReason: '' } });
    }}/>;

  return (
    <div style={{ height: '100%', position: 'relative' }}>
      <div key={screen} style={{ height: '100%', animation: 'trtFadeIn 0.22s ease' }}>{body}</div>
      {modal === 'profile' && <Overlay><ProfileScreen user={session.user} onClose={() => setModal(null)}
        onSave={updateUser}
        onDeleteAccount={deleteAccount}
        onLogout={() => { if (window.fb) window.fb.signOutUser().catch(() => {}); clearSession(); setSession(null); setModal(null); setScreen('login'); }}/></Overlay>}
      {modal === 'sos' && <Overlay><SosScreen
        hotlines={(() => {
          const ev = session.runner && getEvents().find(e => e.id === session.runner.eventId);
          if (!ev) return [];
          return (ev.hotlines && ev.hotlines.length) ? ev.hotlines : (ev.hotline ? [ev.hotline] : []);
        })()}
        onCancel={() => setModal(null)} onSent={() => setModal(null)}
        onSend={(reason) => {
          if (session.runner && session.runner.rosterId && window.runnerStore) {
            // Patch this device's own session too, not just the roster —
            // otherwise the runner has no way to tell (from their own Track
            // tab) that their SOS actually went out, same gap DNF used to
            // have before it started doing this.
            persist({ ...session, runner: { ...session.runner, sos: true, sosReason: reason } });
            window.runnerStore.logSosTriggered({ eventId: session.runner.eventId, rosterId: session.runner.rosterId, bib: session.runner.bib, nickname: session.runner.name, reason });
            return window.runnerStore.updateRunnerProgress(session.runner.rosterId, { sos: true, sosReason: reason, sosAt: Date.now() }).synced;
          }
          return Promise.resolve(false);
        }}/></Overlay>}
      {modal === 'dnf' && <Overlay><DnfScreen onCancel={() => setModal(null)} onConfirm={(reason) => {
        if (window.trtGpsTracker) window.trtGpsTracker.stop();
        // dnfAt records the actual moment DNF was declared — without it,
        // TrackTab's elapsed-time clock had no "stop point" to freeze at
        // for a DNF the way it already does for a real finish (finishMs
        // from the finish checkin), so it just kept ticking up forever
        // even though Results/Ranking correctly stopped showing progress.
        const dnfAt = Date.now();
        // dnfReason used to be picked in the UI (including a free-text box
        // for "อื่นๆ") but never actually reached here — onConfirm took no
        // arguments, so whatever the runner selected/typed just vanished.
        if (session.runner && session.runner.rosterId && window.runnerStore) window.runnerStore.updateRunnerProgress(session.runner.rosterId, { dnf: true, dnfAt, dnfReason: reason || '' });
        // Roster gets patched above, but session.runner is this device's
        // own separate copy — without also updating it here, the Track tab
        // (which reads runner.dnf straight off session.runner) would show
        // no sign anything happened once back from the confirmation screen.
        persist({ ...session, runner: { ...session.runner, dnf: true, dnfAt, dnfReason: reason || '' } });
        // Modal stays open here — DnfScreen shows its own "thank you"
        // screen next (the `done` state) and closes the modal itself once
        // the runner taps through it, same as before this fix. Closing it
        // immediately on confirm would unmount DnfScreen before that
        // screen ever had a chance to show.
      }}/></Overlay>}
      {modal === 'cancel-reg' && <Overlay><ConfirmScreen
        title="ยกเลิกการลงทะเบียน?" body="เบอร์บิบและข้อมูลการลงทะเบียนของคุณสำหรับงานนี้จะถูกลบ · สามารถลงทะเบียนใหม่ได้จนกว่าจะปิดรับสมัคร"
        confirmLabel="ยืนยันยกเลิก" onCancel={() => setModal(null)} onConfirm={() => { setModal(null); cancelRegistration(); }}/></Overlay>}
    </div>
  );
}
function Overlay({ children }) {
  return <div style={{ position: 'absolute', inset: 0, zIndex: 10, animation: 'trtFadeIn 0.18s ease' }}>{children}</div>;
}

Object.assign(window, { MobileApp });
