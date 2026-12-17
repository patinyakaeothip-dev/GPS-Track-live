// event-store.js — shared events data used by both admin/index.html (create/
// edit) and the runner app's event picker (index.html). Persisted to
// localStorage so the UI is instant and works offline/without a backend.
// When src/firebase-config.js has real credentials (window.fb is set by
// src/firebase.js), this also mirrors every write to the Firestore
// "events" collection in the background and listens for remote changes —
// that's what makes Admin edits show up on a runner's phone across devices.
// Until then it silently stays localStorage-only, same as before.

(function () {
  const KEY = 'trt.events.v1';

  const SEED_EVENTS = [
    {
      id: 'rtr2026', name: 'Rayong Trail Running 2026', date: '18 เม.ย. 2026', raceDateISO: '2026-04-18', status: 'live',
      closed: false, hotline: '081-234-5678',
      checkpoints: [
        { id: 'a1_out', label: 'A1 ↗', km: 5.6 },
        { id: 'a2_in', label: 'A2 ↑', km: 11.6 },
        { id: 'a2_out', label: 'A2 ↓', km: 19 },
        { id: 'a1_in', label: 'A1 ↙', km: 23.5 },
      ],
      distances: [
        { id: 'd0', label: '11K', cutoff: '150', open: true, cpTimes: { start: '06:10', a1_out: '', a2_in: '', a2_out: '', a1_in: '', finish: '08:40' } },
        { id: 'd1', label: '22K', cutoff: '270', open: true, cpTimes: { start: '06:05', a1_out: '', a2_in: '', a2_out: '', a1_in: '', finish: '10:35' } },
        { id: 'd2', label: '29K', cutoff: '360', open: true, cpTimes: { start: '06:00', a1_out: '', a2_in: '', a2_out: '', a1_in: '', finish: '12:00' } },
      ],
    },
    {
      id: 'kk2026', name: 'Khao Kho Ultra 2026', date: '3 ส.ค. 2026', raceDateISO: '2026-08-03', status: 'upcoming',
      closed: true, hotline: '',
      checkpoints: [
        { id: 'a1_out', label: 'A1 ↗', km: 5.6 },
        { id: 'a2_in', label: 'A2 ↑', km: 11.6 },
        { id: 'a2_out', label: 'A2 ↓', km: 19 },
        { id: 'a1_in', label: 'A1 ↙', km: 23.5 },
      ],
      distances: [{ id: 'd0', label: '22K', cutoff: '270', open: false, cpTimes: { start: '06:00', a1_out: '', a2_in: '', a2_out: '', a1_in: '', finish: '10:30' } }],
    },
    {
      id: 'ky2025', name: 'Khao Yai Trail 2025', date: '2 พ.ย. 2025', status: 'past',
      closed: true, bib: '114', distance: '29K', hotline: '',
      distances: [{ id: 'd0', label: '29K', cutoff: '360', open: false }],
    },
  ];

  function loadEvents() {
    try {
      // Only seed demo events when there's genuinely nothing stored yet
      // (missing key / corrupted JSON) — an empty array is a valid,
      // intentional state (every event got deleted) and must be respected,
      // not treated the same as "no data" and silently reseeded. That
      // conflation was the actual bug behind "deleting the last event
      // brings back all 3 demo events."
      if (localStorage.getItem(KEY) === null) throw new Error('no stored events yet');
      const raw = JSON.parse(localStorage.getItem(KEY));
      if (Array.isArray(raw)) return raw;
    } catch (_) {}
    saveEvents(SEED_EVENTS);
    return SEED_EVENTS;
  }

  // Returns whether the write actually landed — a large embedded GPX track
  // (see gpx-parse.js) can push this past localStorage's quota, and that
  // used to fail completely silently: the event (and everything else in the
  // same write) just never saved, with no error anywhere.
  function saveEvents(list) {
    try { localStorage.setItem(KEY, JSON.stringify(list)); return true; } catch (err) {
      console.warn('[event-store] localStorage write failed', err);
      return false;
    }
  }

  // Firestore rejects arrays-of-arrays ("Nested arrays are not supported") —
  // uploaded GPX tracks store their points as [[lat,lon,ele,km], ...], which
  // trips this the moment a real GPX file is attached to an event. Wrap each
  // inner array in a plain object on the way out, and unwrap on the way
  // back in, so the rest of the app can keep using plain point tuples.
  function toFirestoreSafe(val) {
    if (Array.isArray(val)) return val.map(v => Array.isArray(v) ? { __arr: toFirestoreSafe(v) } : toFirestoreSafe(v));
    if (val && typeof val === 'object') {
      const out = {};
      for (const k in val) out[k] = toFirestoreSafe(val[k]);
      return out;
    }
    return val;
  }
  function fromFirestoreSafe(val) {
    if (Array.isArray(val)) return val.map(fromFirestoreSafe);
    if (val && typeof val === 'object') {
      if (Array.isArray(val.__arr) && Object.keys(val).length === 1) return fromFirestoreSafe(val.__arr);
      const out = {};
      for (const k in val) out[k] = fromFirestoreSafe(val[k]);
      return out;
    }
    return val;
  }

  // Same problem as deletes below, but for regular edits: the Firestore
  // write kicked off here is async, and if a realtime snapshot from
  // *before* it lands arrives in the meantime, watchCollection's "trust
  // whatever remote says" would silently revert this edit back to the old
  // version — most noticeable with a large field like an event logo, where
  // the write takes long enough for that race to actually happen ("I
  // uploaded a logo, saved, but it disappeared after refresh/switching
  // pages"). Remember the exact version being written per id and prefer it
  // over anything a snapshot reports until our own write has landed.
  const pendingWrites = new Map();

  // `synced` resolves to whether the Firestore write actually landed (false
  // on failure or when there's no backend) — same "don't just assume it
  // worked" pattern as runnerStore.updateRunnerProgress's SOS fix. `localOk`
  // reports the localStorage write outcome synchronously. A course upload
  // is exactly the kind of edit big enough to trip either limit, and the
  // caller (Admin's event form) needs to actually tell the RD when that
  // happens instead of the save silently doing nothing.
  function upsertEvent(ev) {
    const list = loadEvents().slice();
    const idx = list.findIndex(e => e.id === ev.id);
    if (idx >= 0) list[idx] = ev; else list.push(ev);
    const localOk = saveEvents(list);
    let synced = Promise.resolve(false);
    if (window.fb) {
      pendingWrites.set(ev.id, ev);
      synced = window.fb.setDocById('events', ev.id, toFirestoreSafe(ev))
        .then(() => true)
        .catch(err => { console.warn('[event-store] Firestore write failed', err); return false; })
        .then(ok => { pendingWrites.delete(ev.id); return ok; });
    }
    return { list, localOk, synced };
  }

  // Deletes fired against Firestore are async and take a moment to actually
  // land — if a realtime snapshot from *before* the delete finished arrives
  // in the meantime, watchCollection's "trust whatever remote says" would
  // silently resurrect the just-deleted event. Remember recent deletes for
  // a few seconds and filter them out of any incoming snapshot so this
  // can't bounce back.
  const pendingDeletes = new Set();

  function deleteEvent(id) {
    const list = loadEvents().filter(e => e.id !== id);
    saveEvents(list);
    pendingDeletes.add(id);
    setTimeout(() => pendingDeletes.delete(id), 10000);
    if (window.fb) window.fb.deleteDocById('events', id).catch(err => console.warn('[event-store] Firestore delete failed', err));
    return list;
  }

  function newEventId() {
    return 'ev' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  // Called by the runner app right after a successful registration so the
  // Admin quota (see src/admin-app.jsx capacity/registered fields) reflects
  // real sign-ups instead of staying a manually-typed number.
  function incrementRegistration(eventId, distLabel) {
    const ev = loadEvents().find(e => e.id === eventId);
    if (!ev) return;
    const distances = (ev.distances || []).map(d =>
      d.label === distLabel ? { ...d, registered: String((parseInt(d.registered, 10) || 0) + 1) } : d);
    upsertEvent({ ...ev, distances });
  }
  // Mirror of incrementRegistration — called when Admin cancels/deletes a
  // runner's registration (see admin/runners.html) so the quota count stays
  // in sync instead of only ever going up.
  function decrementRegistration(eventId, distLabel) {
    const ev = loadEvents().find(e => e.id === eventId);
    if (!ev) return;
    const distances = (ev.distances || []).map(d =>
      d.label === distLabel ? { ...d, registered: String(Math.max(0, (parseInt(d.registered, 10) || 0) - 1)) } : d);
    upsertEvent({ ...ev, distances });
  }

  // Best-effort: once Firebase is configured, pull the real remote list on
  // load and keep listening for changes made from other devices, so every
  // open tab/phone converges on the same data instead of each device's own
  // localStorage copy.
  // Substitutes in whatever we're still mid-write on, instead of a remote
  // snapshot that may predate that write landing.
  function applyPendingWrites(list) {
    return list.map(e => pendingWrites.has(e.id) ? pendingWrites.get(e.id) : e);
  }

  // A transient empty response — a momentary backend/network blip, not an
  // actual "every event got deleted" — must never overwrite a local cache
  // that already has data: observed directly on a real device, where a
  // manual refresh (the same code path as pullLatest here) landed during
  // exactly such a blip on the runner roster and wiped an otherwise-healthy
  // cache down to 0. Only skip the write when there's already-cached data
  // this result would otherwise erase; an empty cache still accepts an
  // empty result (nothing to lose either way, and that's what first lets
  // startFirestoreSync below notice "empty Firestore, seed it" on a
  // genuinely fresh project).
  function safeSaveEvents(filtered) {
    if (filtered.length || !loadEvents().length) { saveEvents(filtered); notifyUpdated(); }
  }

  function pullLatest() {
    if (!window.fb) return;
    window.fb.listDocs('events').then(remote => {
      safeSaveEvents(applyPendingWrites(remote.filter(e => !pendingDeletes.has(e.id)).map(fromFirestoreSafe)));
    }).catch(err => console.warn('[event-store] Firestore pull failed', err));
  }

  function startFirestoreSync() {
    if (!window.fb) return;
    window.fb.listDocs('events').then(remote => {
      const filtered = applyPendingWrites(remote.filter(e => !pendingDeletes.has(e.id)).map(fromFirestoreSafe));
      if (filtered.length) { saveEvents(filtered); notifyUpdated(); }
      else if (loadEvents().length) {
        // First run against an empty Firestore collection — seed it from
        // whatever this device already has (e.g. the local SEED_EVENTS).
        loadEvents().forEach(ev => window.fb.setDocById('events', ev.id, toFirestoreSafe(ev)).catch(() => {}));
      }
    }).catch(err => console.warn('[event-store] Firestore initial load failed', err));

    window.fb.watchCollection('events', remote => {
      safeSaveEvents(applyPendingWrites(remote.filter(e => !pendingDeletes.has(e.id)).map(fromFirestoreSafe)));
    });

    // onSnapshot's underlying websocket doesn't survive every real-world
    // interruption cleanly — a phone locking, the browser/WebView
    // suspending background JS for a while, or a spotty connection can
    // leave it silently stalled so no further pushes ever arrive, without
    // throwing an error anywhere to say so. That read as "new events don't
    // show up on my phone" even though nothing was actually broken — the
    // app just never noticed its live feed had gone quiet. Forcing a fresh
    // pull whenever the tab/app becomes visible again (foregrounding after
    // being backgrounded) catches it up regardless of whether the listener
    // itself recovered on its own.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') pullLatest();
    });
  }
  function notifyUpdated() {
    window.dispatchEvent(new CustomEvent('trt:events-updated'));
  }
  if (window.fb) startFirestoreSync();
  else window.addEventListener('trt:firebase-ready', startFirestoreSync, { once: true });

  // Exposed as `refresh` so a user-initiated pull (pull-to-refresh on the
  // event picker) can force the same catch-up pull visibilitychange already
  // does silently in the background — a manual, visible way to get current
  // data immediately instead of waiting on it, and a fallback for whenever
  // the visibilitychange path doesn't fire (some browser engines don't
  // dispatch it as reliably as expected).
  Object.assign(window, { eventStore: { loadEvents, saveEvents, upsertEvent, deleteEvent, newEventId, incrementRegistration, decrementRegistration, refresh: pullLatest } });
})();
