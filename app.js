/* ==========================================================
   ตรวจก่อนปิด — 100% Offline PWA Logic (Vanilla JS)
   Storage: IndexedDB (current_session + previous_session per location)
   ========================================================== */

'use strict';

const APP_VERSION = '1.1.0';
const CACHE_VERSION = 'v2';

const DB_NAME = 'CheckpointAppDB';
const DB_VERSION = 1;
const STORE_SESSIONS = 'sessions';
const STORE_PHOTOS = 'photos';

const HOLD_DURATION_MS = 800;
const PHOTO_MAX_WIDTH = 1080;
const PHOTO_JPEG_QUALITY = 0.7;

const LOCATIONS = ['warehouse', 'home_night', 'home_morning'];
const THEME_KEY = 'checkpoint_theme';

const THAI_MONTHS_SHORT = [
  'ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.',
  'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'
];

const THAI_DAYS = [
  'อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'
];

/* ------------------ Application State ------------------ */
const state = {
  db: null,
  config: null,
  activeLocation: 'warehouse',
  viewSlot: 'current', // 'current' | 'previous'
  filter: 'all',       // 'all' | 'pending' | 'flagged'
  sessions: {
    warehouse: { current: null, previous: null },
    home_night: { current: null, previous: null },
    home_morning: { current: null, previous: null }
  },
  photoUrls: new Map(),      // photoKey -> objectURL
  processingPhotoId: null,   // cpId currently resizing/stamping
  activePhotoTarget: null,   // cpId targeted by hidden camera input
  lightboxPhoto: null,       // { cpId, photoKey, title, meta }
  pendingUncheckHoldId: null,
  noteTimers: new Map(),     // cpId -> timeoutId
  toastTimer: null
};

/* ------------------ DOM Helper ------------------ */
const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message, durationMs = 2400) {
  const el = $('toast');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.hidden = true;
  }, durationMs);
}

function vibrate(pattern) {
  try {
    if (navigator.vibrate) navigator.vibrate(pattern);
  } catch (_) {
    // Ignore on unsupported devices
  }
}

/* ------------------ Date / Time Utilities ------------------ */
function pad2(n) {
  return String(n).padStart(2, '0');
}

function isSameLocalDay(a, b) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function isYesterday(date, now) {
  const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return isSameLocalDay(date, y);
}

function formatTimeHM(date) {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())} น.`;
}

function formatShortThaiDate(date) {
  const beYearShort = String((date.getFullYear() + 543) % 100).padStart(2, '0');
  return `${date.getDate()} ${THAI_MONTHS_SHORT[date.getMonth()]} ${beYearShort}`;
}

function formatSmartDateTime(iso) {
  if (!iso) return { text: '—', shortText: '—', isPastDay: false, isYesterday: false };
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return { text: '—', shortText: '—', isPastDay: false, isYesterday: false };
  }
  const now = new Date();
  const timeStr = formatTimeHM(date);

  if (isSameLocalDay(date, now)) {
    return {
      text: `วันนี้ ${timeStr}`,
      shortText: `วันนี้ ${timeStr}`,
      isPastDay: false,
      isYesterday: false
    };
  }
  if (isYesterday(date, now)) {
    return {
      text: `เมื่อวาน (${formatShortThaiDate(date)}) ${timeStr}`,
      shortText: `เมื่อวาน ${timeStr}`,
      isPastDay: true,
      isYesterday: true
    };
  }
  const full = `${formatShortThaiDate(date)} ${timeStr}`;
  return { text: full, shortText: full, isPastDay: true, isYesterday: false };
}

function formatStampDateTime(date) {
  const beYear = date.getFullYear() + 543;
  return `${date.getDate()} ${THAI_MONTHS_SHORT[date.getMonth()]} ${beYear}  ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())} น.`;
}

function formatDuration(startIso, endIso) {
  if (!startIso) return '';
  const start = new Date(startIso).getTime();
  const end = endIso ? new Date(endIso).getTime() : Date.now();
  const mins = Math.max(0, Math.round((end - start) / 60000));
  if (mins < 1) return 'ไม่ถึง 1 นาที';
  if (mins < 60) return `${mins} นาที`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hrs} ชม. ${rem} นาที` : `${hrs} ชม.`;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function updateLiveDateHeader() {
  const now = new Date();
  const beYear = now.getFullYear() + 543;
  const label = `วัน${THAI_DAYS[now.getDay()]}ที่ ${now.getDate()} ${THAI_MONTHS_SHORT[now.getMonth()]} ${beYear} • ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
  const el = $('live-date-label');
  if (el) el.textContent = label;
}

/* ------------------ Theme & Network UI ------------------ */
function initTheme() {
  let saved = 'dark';
  try {
    saved = localStorage.getItem(THEME_KEY) || 'dark';
  } catch (_) {
    saved = 'dark';
  }
  applyTheme(saved);
}

function applyTheme(theme) {
  const resolved = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', resolved);
  const meta = $('meta-theme-color');
  if (meta) meta.setAttribute('content', resolved === 'light' ? '#f3f6fa' : '#0c1117');
  const icon = $('theme-icon');
  if (icon) icon.textContent = resolved === 'light' ? '🌙' : '☀️';
  try {
    localStorage.setItem(THEME_KEY, resolved);
  } catch (_) {
    // Ignore storage errors
  }
}

function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  applyTheme(cur === 'dark' ? 'light' : 'dark');
}

function updateConnectionStatus() {
  const el = $('conn-status');
  if (!el) return;
  if (navigator.onLine) {
    el.textContent = 'ออนไลน์ • ออฟไลน์พร้อม';
    el.classList.remove('is-offline');
  } else {
    el.textContent = 'โหมดออฟไลน์';
    el.classList.add('is-offline');
  }
}

/* ------------------ IndexedDB Layer ------------------ */
function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('เบราว์เซอร์นี้ไม่รองรับ IndexedDB'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
        const sStore = db.createObjectStore(STORE_SESSIONS, { keyPath: 'id' });
        sStore.createIndex('by_location', 'location', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_PHOTOS)) {
        const pStore = db.createObjectStore(STORE_PHOTOS, { keyPath: 'photoKey' });
        pStore.createIndex('by_location', 'location', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('เปิด IndexedDB ไม่สำเร็จ'));
  });
}

function sessionId(location, slot) {
  return `${location}:${slot}`;
}

async function loadAllSessions() {
  const tx = state.db.transaction(STORE_SESSIONS, 'readonly');
  const store = tx.objectStore(STORE_SESSIONS);
  const rows = await idbRequest(store.getAll());
  state.sessions = {
    warehouse: { current: null, previous: null },
    home_night: { current: null, previous: null },
    home_morning: { current: null, previous: null }
  };
  for (const row of rows || []) {
    if (LOCATIONS.includes(row.location) && (row.slot === 'current' || row.slot === 'previous')) {
      state.sessions[row.location][row.slot] = row;
    }
  }
}

async function saveSession(session) {
  session.updatedAt = new Date().toISOString();
  const tx = state.db.transaction(STORE_SESSIONS, 'readwrite');
  await idbRequest(tx.objectStore(STORE_SESSIONS).put(session));
}

function collectPhotoKeys(session) {
  const keys = new Set();
  if (!session || !session.items) return keys;
  for (const item of Object.values(session.items)) {
    if (item && item.photoKey) keys.add(item.photoKey);
  }
  return keys;
}

/**
 * Atomically rotate current_session -> previous_session for a single location,
 * create a fresh current_session, and delete ALL orphaned photo blobs for that location.
 */
function rotateSessionAtomic(location, newCurrent) {
  return new Promise((resolve, reject) => {
    const tx = state.db.transaction([STORE_SESSIONS, STORE_PHOTOS], 'readwrite');
    const sStore = tx.objectStore(STORE_SESSIONS);
    const pStore = tx.objectStore(STORE_PHOTOS);

    let newPrevious = null;
    let deletedPhotos = 0;

    const getCurReq = sStore.get(sessionId(location, 'current'));
    getCurReq.onsuccess = () => {
      const oldCurrent = getCurReq.result || null;

      if (oldCurrent) {
        newPrevious = {
          ...oldCurrent,
          id: sessionId(location, 'previous'),
          slot: 'previous',
          movedToPreviousAt: new Date().toISOString()
        };
        sStore.put(newPrevious);
      }

      sStore.put(newCurrent);

      // Keep only photoKeys referenced by newCurrent or newPrevious
      const keepKeys = new Set([
        ...collectPhotoKeys(newCurrent),
        ...collectPhotoKeys(newPrevious)
      ]);

      const idx = pStore.index('by_location');
      const cursorReq = idx.openCursor(IDBKeyRange.only(location));
      cursorReq.onsuccess = (ev) => {
        const cursor = ev.target.result;
        if (!cursor) return;
        const record = cursor.value;
        if (!keepKeys.has(record.photoKey)) {
          revokePhotoUrl(record.photoKey);
          cursor.delete();
          deletedPhotos++;
        } else if (newPrevious && collectPhotoKeys(newPrevious).has(record.photoKey) && record.slot !== 'previous') {
          record.slot = 'previous';
          cursor.update(record);
        }
        cursor.continue();
      };
    };

    tx.oncomplete = () => resolve({ newPrevious, newCurrent, deletedPhotos });
    tx.onerror = () => reject(tx.error || new Error('เริ่มรอบใหม่ไม่สำเร็จ'));
    tx.onabort = () => reject(tx.error || new Error('ยกเลิกการเริ่มรอบใหม่'));
  });
}

function savePhotoAndSessionAtomic(oldPhotoKey, photoRecord, session) {
  return new Promise((resolve, reject) => {
    const tx = state.db.transaction([STORE_SESSIONS, STORE_PHOTOS], 'readwrite');
    const sStore = tx.objectStore(STORE_SESSIONS);
    const pStore = tx.objectStore(STORE_PHOTOS);

    if (oldPhotoKey && oldPhotoKey !== photoRecord.photoKey) {
      revokePhotoUrl(oldPhotoKey);
      pStore.delete(oldPhotoKey);
    }
    pStore.put(photoRecord);
    session.updatedAt = new Date().toISOString();
    sStore.put(session);

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('บันทึกรูปภาพไม่สำเร็จ'));
  });
}

function deletePhotoAndSessionAtomic(photoKey, session) {
  return new Promise((resolve, reject) => {
    const tx = state.db.transaction([STORE_SESSIONS, STORE_PHOTOS], 'readwrite');
    const sStore = tx.objectStore(STORE_SESSIONS);
    const pStore = tx.objectStore(STORE_PHOTOS);

    if (photoKey) {
      revokePhotoUrl(photoKey);
      pStore.delete(photoKey);
    }
    session.updatedAt = new Date().toISOString();
    sStore.put(session);

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('ลบรูปภาพไม่สำเร็จ'));
  });
}

async function getPhotoRecord(photoKey) {
  if (!photoKey) return null;
  const tx = state.db.transaction(STORE_PHOTOS, 'readonly');
  return idbRequest(tx.objectStore(STORE_PHOTOS).get(photoKey));
}

async function updateStorageFooter() {
  const el = $('storage-info');
  if (!el || !state.db) return;
  try {
    const tx = state.db.transaction(STORE_PHOTOS, 'readonly');
    const photos = await idbRequest(tx.objectStore(STORE_PHOTOS).getAll());
    const count = (photos || []).length;
    const totalBytes = (photos || []).reduce((sum, p) => sum + (p.sizeBytes || (p.blob ? p.blob.size : 0)), 0);
    if (count === 0) {
      el.textContent = 'IndexedDB • ยังไม่มีรูปภาพเก็บในเครื่อง';
    } else {
      el.textContent = `IndexedDB • รูป ${count} ใบ (${formatBytes(totalBytes)})`;
    }
  } catch (_) {
    el.textContent = 'ข้อมูลเก็บในเครื่อง (IndexedDB)';
  }
}

/* ------------------ Object URL Management ------------------ */
function revokePhotoUrl(photoKey) {
  if (!photoKey) return;
  const url = state.photoUrls.get(photoKey);
  if (url) {
    URL.revokeObjectURL(url);
    state.photoUrls.delete(photoKey);
  }
}

async function getOrCreatePhotoUrl(photoKey) {
  if (!photoKey) return null;
  if (state.photoUrls.has(photoKey)) return state.photoUrls.get(photoKey);
  const record = await getPhotoRecord(photoKey);
  if (!record || !record.blob) return null;
  const url = URL.createObjectURL(record.blob);
  state.photoUrls.set(photoKey, url);
  return url;
}

/* ------------------ Checkpoints Config Loading ------------------ */
async function loadConfig() {
  const res = await fetch('./checkpoints.json');
  if (!res.ok) {
    throw new Error(`โหลด checkpoints.json ไม่สำเร็จ (HTTP ${res.status})`);
  }
  const data = await res.json();
  if (!data || !data.locations || LOCATIONS.some((loc) => !data.locations[loc])) {
    throw new Error('รูปแบบไฟล์ checkpoints.json ไม่ถูกต้อง (ต้องมี locations.warehouse, locations.home_night และ locations.home_morning)');
  }
  return data;
}

function getZonesForDisplay(location, slot, session) {
  // For previous_session, prefer its saved snapshot so edits to checkpoints.json
  // don't break historical read-only accuracy.
  if (slot === 'previous' && session && Array.isArray(session.snapshotZones) && session.snapshotZones.length > 0) {
    return session.snapshotZones;
  }
  return (state.config && state.config.locations[location] && state.config.locations[location].zones) || [];
}

function flattenItems(zones) {
  const list = [];
  for (const zone of zones || []) {
    for (const item of zone.items || []) {
      list.push({ ...item, zoneId: zone.id, zoneName: zone.name });
    }
  }
  return list;
}

function cloneZonesSnapshot(location) {
  const zones = (state.config && state.config.locations[location] && state.config.locations[location].zones) || [];
  return JSON.parse(JSON.stringify(zones));
}

function getActiveSession() {
  return state.sessions[state.activeLocation][state.viewSlot];
}

function isReadOnlyMode() {
  const session = getActiveSession();
  return state.viewSlot === 'previous' || !session || session.status !== 'in_progress';
}

function getItemState(session, item) {
  if (!session || !session.items || !session.items[item.id]) {
    return {
      status: 'pending',
      checkedAt: null,
      flaggedAt: null,
      note: '',
      confirmType: item.confirmType,
      photoKey: null,
      photoMeta: null
    };
  }
  return session.items[item.id];
}

function ensureItemState(session, item) {
  if (!session.items) session.items = {};
  if (!session.items[item.id]) {
    session.items[item.id] = {
      status: 'pending',
      checkedAt: null,
      flaggedAt: null,
      note: '',
      confirmType: item.confirmType,
      photoKey: null,
      photoMeta: null
    };
  }
  session.items[item.id].confirmType = item.confirmType;
  return session.items[item.id];
}

function computeStats(zones, session) {
  const all = flattenItems(zones);
  let checked = 0;
  let flagged = 0;
  let pending = 0;
  const unresolved = [];

  for (const item of all) {
    const st = getItemState(session, item);
    if (st.status === 'checked') {
      checked++;
    } else if (st.status === 'flagged') {
      flagged++;
      unresolved.push({ item, state: st });
    } else {
      pending++;
      unresolved.push({ item, state: st });
    }
  }
  return {
    total: all.length,
    checked,
    flagged,
    pending,
    unresolved,
    percent: all.length > 0 ? Math.round((checked / all.length) * 100) : 0
  };
}

/* ------------------ Photo Resize & Timestamp Stamp ------------------ */
async function decodeImageSource(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, cleanup: () => bitmap.close() };
    } catch (_) {
      // Fallback to Image element below
    }
  }
  const objUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('อ่านไฟล์รูปภาพไม่สำเร็จ'));
      el.src = objUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(objUrl)
    };
  } catch (err) {
    URL.revokeObjectURL(objUrl);
    throw err;
  }
}

async function processAndStampPhoto(file, { locationName, checkpointTitle }) {
  const decoded = await decodeImageSource(file);
  try {
    const srcW = decoded.width;
    const srcH = decoded.height;
    const scale = srcW > PHOTO_MAX_WIDTH ? PHOTO_MAX_WIDTH / srcW : 1;
    const targetW = Math.max(1, Math.round(srcW * scale));
    const targetH = Math.max(1, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(decoded.source, 0, 0, targetW, targetH);

    // Draw crisp dark translucent timestamp footer
    const now = new Date();
    const stampTime = formatStampDateTime(now);
    const stampSub = `${locationName} • ${checkpointTitle}`;

    const padX = Math.max(14, Math.round(targetW * 0.025));
    const fontMain = Math.max(18, Math.round(targetW * 0.032));
    const fontSub = Math.max(13, Math.round(targetW * 0.022));
    const lineGap = Math.round(fontMain * 0.35);
    const padY = Math.max(12, Math.round(targetW * 0.02));
    const barHeight = padY * 2 + fontMain + lineGap + fontSub;
    const barY = targetH - barHeight;

    const grad = ctx.createLinearGradient(0, barY - 18, 0, targetH);
    grad.addColorStop(0, 'rgba(8, 12, 18, 0.0)');
    grad.addColorStop(0.22, 'rgba(8, 12, 18, 0.78)');
    grad.addColorStop(1, 'rgba(8, 12, 18, 0.88)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, barY - 18, targetW, barHeight + 18);

    // Accent bar on left
    ctx.fillStyle = '#22c55e';
    ctx.fillRect(padX, barY + padY, Math.max(4, Math.round(targetW * 0.006)), fontMain + lineGap + fontSub);

    const textX = padX + Math.max(12, Math.round(targetW * 0.018));
    const maxTextW = targetW - textX - padX;

    ctx.textBaseline = 'top';
    ctx.fillStyle = '#ffffff';
    ctx.font = `700 ${fontMain}px system-ui, -apple-system, "Noto Sans Thai", sans-serif`;
    ctx.fillText(stampTime, textX, barY + padY, maxTextW);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = `500 ${fontSub}px system-ui, -apple-system, "Noto Sans Thai", sans-serif`;
    ctx.fillText(stampSub, textX, barY + padY + fontMain + lineGap, maxTextW);

    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('บีบอัดรูปภาพไม่สำเร็จ'))),
        'image/jpeg',
        PHOTO_JPEG_QUALITY
      );
    });

    return {
      blob,
      width: targetW,
      height: targetH,
      sizeBytes: blob.size,
      stampedAt: now.toISOString()
    };
  } finally {
    decoded.cleanup();
  }
}

/* ------------------ Hold-to-Confirm Interaction ------------------ */
function attachHoldHandler(button, { durationMs = HOLD_DURATION_MS, onComplete, earlyLabel = 'กดค้างให้ครบ 0.8 วิ เพื่อยืนยัน' }) {
  const fillEl = button.querySelector('.hold-fill');
  let rafId = null;
  let startTime = 0;
  let startX = 0;
  let startY = 0;
  let activePointerId = null;
  let completed = false;

  function resetVisual() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    button.classList.remove('is-holding');
    if (fillEl) {
      fillEl.style.transition = 'width 0.14s ease-out';
      fillEl.style.width = '0%';
    }
    activePointerId = null;
  }

  function step(now) {
    if (activePointerId === null) return;
    const elapsed = now - startTime;
    const pct = Math.min(100, (elapsed / durationMs) * 100);
    if (fillEl) fillEl.style.width = `${pct}%`;

    if (elapsed >= durationMs) {
      completed = true;
      const donePointer = activePointerId;
      resetVisual();
      try {
        if (button.hasPointerCapture && button.hasPointerCapture(donePointer)) {
          button.releasePointerCapture(donePointer);
        }
      } catch (_) {}
      vibrate([30, 40, 30]);
      onComplete();
      return;
    }
    rafId = requestAnimationFrame(step);
  }

  button.addEventListener('contextmenu', (e) => e.preventDefault());

  button.addEventListener('pointerdown', (e) => {
    if (button.disabled) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (activePointerId !== null) return;

    completed = false;
    activePointerId = e.pointerId;
    startTime = performance.now();
    startX = e.clientX;
    startY = e.clientY;
    button.classList.add('is-holding');
    if (fillEl) {
      fillEl.style.transition = 'none';
      fillEl.style.width = '0%';
    }
    vibrate(10);
    rafId = requestAnimationFrame(step);
  });

  button.addEventListener('pointermove', (e) => {
    if (activePointerId !== e.pointerId) return;
    const dx = Math.abs(e.clientX - startX);
    const dy = Math.abs(e.clientY - startY);
    if (dx > 14 || dy > 14) {
      // User scrolled instead of holding
      resetVisual();
    }
  });

  function handleEnd(e) {
    if (activePointerId !== e.pointerId) return;
    const heldMs = performance.now() - startTime;
    resetVisual();
    if (!completed && heldMs > 120 && heldMs < durationMs && earlyLabel) {
      showToast(earlyLabel, 1800);
    }
  }

  button.addEventListener('pointerup', handleEnd);
  button.addEventListener('pointercancel', handleEnd);
  button.addEventListener('pointerleave', (e) => {
    if (activePointerId === e.pointerId) resetVisual();
  });
}

/* ------------------ Session Actions ------------------ */
function createNewSessionObject(location) {
  const now = new Date().toISOString();
  return {
    id: sessionId(location, 'current'),
    location,
    slot: 'current',
    status: 'in_progress',
    startedAt: now,
    closedAt: null,
    unlockedAt: null,
    closedWithPending: false,
    updatedAt: now,
    configVersion: state.config ? state.config.configVersion || null : null,
    snapshotZones: cloneZonesSnapshot(location),
    items: {}
  };
}

async function startFirstSession(location) {
  const newSession = createNewSessionObject(location);
  await rotateSessionAtomic(location, newSession);
  await loadAllSessions();
  state.viewSlot = 'current';
  state.filter = 'all';
  renderAll();
  updateStorageFooter();
  showToast('เริ่มรอบตรวจใหม่แล้ว');
}

function openNewSessionModal() {
  const loc = state.activeLocation;
  const locCfg = state.config.locations[loc];
  const cur = state.sessions[loc].current;
  if (!cur) {
    startFirstSession(loc);
    return;
  }
  const zones = getZonesForDisplay(loc, 'current', cur);
  const stats = computeStats(zones, cur);
  const startedInfo = formatSmartDateTime(cur.startedAt);
  const statusLabel = cur.status === 'closed' ? 'ปิดรอบแล้ว' : 'กำลังตรวจ';

  $('modal-new-body').innerHTML =
    `สถานที่: <strong>${escapeHtml(locCfg.name)}</strong><br>` +
    `รอบปัจจุบัน: <strong>${statusLabel}</strong> (${stats.checked}/${stats.total} จุด, เริ่ม ${escapeHtml(startedInfo.text)})`;
  openModal('modal-new-session');
}

async function confirmStartNewSession() {
  const loc = state.activeLocation;
  closeModal('modal-new-session');
  try {
    const newSession = createNewSessionObject(loc);
    const { deletedPhotos } = await rotateSessionAtomic(loc, newSession);
    await loadAllSessions();
    state.viewSlot = 'current';
    state.filter = 'all';
    renderAll();
    updateStorageFooter();
    const extra = deletedPhotos > 0 ? ` (ล้างรูปเก่า ${deletedPhotos} ใบ)` : '';
    showToast(`ย้ายรอบเดิมแล้ว เริ่มรอบใหม่เรียบร้อย${extra}`);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    showToast(`เริ่มรอบใหม่ไม่สำเร็จ: ${err.message}`, 3500);
  }
}

async function closeSession(allowIncomplete = false) {
  const loc = state.activeLocation;
  const session = state.sessions[loc].current;
  if (!session || session.status !== 'in_progress') return;

  const zones = getZonesForDisplay(loc, 'current', session);
  const stats = computeStats(zones, session);

  if (!allowIncomplete && (stats.pending > 0 || stats.flagged > 0)) {
    const parts = [];
    if (stats.pending > 0) parts.push(`ยังไม่ตรวจ ${stats.pending} จุด`);
    if (stats.flagged > 0) parts.push(`ติดธงไม่แน่ใจ ${stats.flagged} จุด`);
    $('modal-force-body').textContent = `ยังมีรายการค้างอยู่: ${parts.join(' และ ')}`;
    openModal('modal-force-close');
    return;
  }

  closeModal('modal-force-close');
  await flushPendingNotes();
  session.status = 'closed';
  session.closedAt = new Date().toISOString();
  session.closedWithPending = stats.pending > 0 || stats.flagged > 0;
  session.snapshotZones = cloneZonesSnapshot(loc);

  await saveSession(session);
  vibrate([25, 35, 25]);
  renderAll();
  showToast('ปิดรอบและล็อกผลเรียบร้อยแล้ว');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function unlockCurrentSession() {
  const session = state.sessions[state.activeLocation].current;
  if (!session || session.status !== 'closed') return;
  closeModal('modal-unlock');
  session.status = 'in_progress';
  session.unlockedAt = new Date().toISOString();
  await saveSession(session);
  renderAll();
  showToast('ปลดล็อกรอบแล้ว แก้ไขได้ตามต้องการ');
}

async function toggleTapItem(item) {
  if (isReadOnlyMode()) return;
  const session = getActiveSession();
  const st = ensureItemState(session, item);
  if (st.status === 'checked') {
    st.status = 'pending';
    st.checkedAt = null;
  } else {
    st.status = 'checked';
    st.checkedAt = new Date().toISOString();
    st.flaggedAt = null;
    vibrate(15);
  }
  session.snapshotZones = cloneZonesSnapshot(state.activeLocation);
  await saveSession(session);
  renderAll();
}

async function confirmHoldItem(item) {
  if (isReadOnlyMode()) return;
  const session = getActiveSession();
  const st = ensureItemState(session, item);
  st.status = 'checked';
  st.checkedAt = new Date().toISOString();
  st.flaggedAt = null;
  session.snapshotZones = cloneZonesSnapshot(state.activeLocation);
  await saveSession(session);
  renderAll();
  showToast(`ยืนยันแล้ว: ${item.title}`, 1800);
}

function promptUncheckHoldItem(item) {
  if (isReadOnlyMode()) return;
  state.pendingUncheckHoldId = item.id;
  $('modal-uncheck-body').textContent = `ต้องการยกเลิกสถานะยืนยันของ "${item.title}" เพื่อตรวจใหม่หรือไม่?`;
  openModal('modal-uncheck-hold');
}

async function confirmUncheckHoldItem() {
  const cpId = state.pendingUncheckHoldId;
  state.pendingUncheckHoldId = null;
  closeModal('modal-uncheck-hold');
  if (!cpId || isReadOnlyMode()) return;
  const session = getActiveSession();
  if (!session || !session.items || !session.items[cpId]) return;
  session.items[cpId].status = 'pending';
  session.items[cpId].checkedAt = null;
  await saveSession(session);
  renderAll();
  showToast('ยกเลิกการยืนยันแล้ว');
}

async function toggleFlagItem(item) {
  if (isReadOnlyMode()) return;
  const session = getActiveSession();
  const st = ensureItemState(session, item);
  if (st.status === 'flagged') {
    st.status = 'pending';
    st.flaggedAt = null;
  } else {
    st.status = 'flagged';
    st.flaggedAt = new Date().toISOString();
    vibrate(20);
  }
  session.snapshotZones = cloneZonesSnapshot(state.activeLocation);
  await saveSession(session);
  renderAll();
}

function scheduleSaveNote(item, noteText) {
  if (isReadOnlyMode()) return;
  const session = getActiveSession();
  const st = ensureItemState(session, item);
  st.note = noteText;

  const prevTimer = state.noteTimers.get(item.id);
  if (prevTimer) clearTimeout(prevTimer);
  state.noteTimers.set(
    item.id,
    setTimeout(async () => {
      state.noteTimers.delete(item.id);
      await saveSession(session);
    }, 350)
  );
}

async function flushPendingNotes() {
  if (state.noteTimers.size === 0) return;
  for (const timer of state.noteTimers.values()) {
    clearTimeout(timer);
  }
  state.noteTimers.clear();
  const session = getActiveSession();
  if (session && state.viewSlot === 'current') {
    await saveSession(session);
  }
}

function triggerCameraForItem(cpId) {
  if (isReadOnlyMode()) return;
  state.activePhotoTarget = cpId;
  const input = $('camera-input');
  input.value = '';
  input.click();
}

async function handleCameraFileSelected(event) {
  const file = event.target.files && event.target.files[0];
  const cpId = state.activePhotoTarget;
  state.activePhotoTarget = null;
  if (!file || !cpId || isReadOnlyMode()) return;

  const loc = state.activeLocation;
  const locCfg = state.config.locations[loc];
  const session = state.sessions[loc].current;
  if (!session) return;
  const allItems = flattenItems(getZonesForDisplay(loc, 'current', session));
  const item = allItems.find((x) => x.id === cpId);
  if (!item) return;

  state.processingPhotoId = cpId;
  renderChecklistOnly();

  try {
    const processed = await processAndStampPhoto(file, {
      locationName: locCfg.shortName || locCfg.name,
      checkpointTitle: item.title
    });

    const uniqueSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const photoKey = `${loc}:${cpId}:${uniqueSuffix}`;
    const photoRecord = {
      photoKey,
      location: loc,
      slot: 'current',
      checkpointId: cpId,
      blob: processed.blob,
      mimeType: 'image/jpeg',
      sizeBytes: processed.sizeBytes,
      width: processed.width,
      height: processed.height,
      createdAt: processed.stampedAt
    };

    const st = ensureItemState(session, item);
    const oldPhotoKey = st.photoKey || null;
    st.status = 'checked';
    st.checkedAt = processed.stampedAt;
    st.flaggedAt = null;
    st.photoKey = photoKey;
    st.photoMeta = {
      width: processed.width,
      height: processed.height,
      sizeBytes: processed.sizeBytes,
      stampedAt: processed.stampedAt
    };
    session.snapshotZones = cloneZonesSnapshot(loc);

    await savePhotoAndSessionAtomic(oldPhotoKey, photoRecord, session);
    // Prime object URL immediately
    state.photoUrls.set(photoKey, URL.createObjectURL(processed.blob));

    vibrate([20, 30, 20]);
    showToast(`บันทึกรูปแล้ว (${formatBytes(processed.sizeBytes)})`);
  } catch (err) {
    showToast(`ถ่าย/ย่อรูปไม่สำเร็จ: ${err.message}`, 3500);
  } finally {
    state.processingPhotoId = null;
    renderAll();
    updateStorageFooter();
  }
}

async function openPhotoLightbox(item, itemState) {
  if (!itemState || !itemState.photoKey) return;
  const url = await getOrCreatePhotoUrl(itemState.photoKey);
  if (!url) {
    showToast('ไม่พบไฟล์รูปภาพในเครื่อง');
    return;
  }
  const meta = itemState.photoMeta || {};
  const timeText = meta.stampedAt ? formatSmartDateTime(meta.stampedAt).text : '';
  const sizeText = meta.sizeBytes ? formatBytes(meta.sizeBytes) : '';
  const dimText = meta.width && meta.height ? `${meta.width}×${meta.height}px` : '';

  state.lightboxPhoto = { cpId: item.id, photoKey: itemState.photoKey };
  $('lightbox-title').textContent = item.title;
  $('lightbox-meta').textContent = [timeText, dimText, sizeText].filter(Boolean).join(' • ');
  $('lightbox-img').src = url;
  $('lightbox-actions').hidden = isReadOnlyMode();
  openModal('modal-photo');
}

async function deleteActiveLightboxPhoto() {
  if (!state.lightboxPhoto || isReadOnlyMode()) return;
  const { cpId, photoKey } = state.lightboxPhoto;
  const session = getActiveSession();
  if (!session || !session.items || !session.items[cpId]) return;

  closeModal('modal-photo');
  const st = session.items[cpId];
  st.status = 'pending';
  st.checkedAt = null;
  st.photoKey = null;
  st.photoMeta = null;

  await deletePhotoAndSessionAtomic(photoKey, session);
  renderAll();
  updateStorageFooter();
  showToast('ลบรูปภาพออกจากเครื่องแล้ว');
}

/* ------------------ Modal Helpers ------------------ */
function openModal(id) {
  const el = $(id);
  if (!el) return;
  el.hidden = false;
}

function closeModal(id) {
  const el = $(id);
  if (!el) return;
  el.hidden = true;
}

/* ------------------ Jump & Highlight ------------------ */
function jumpToCheckpoint(cpId) {
  if (state.filter !== 'all') {
    state.filter = 'all';
    renderAll();
  }
  requestAnimationFrame(() => {
    const el = document.getElementById(`cp-${cpId}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('is-flash');
    void el.offsetWidth;
    el.classList.add('is-flash');
  });
}

function jumpToZone(zoneId) {
  if (state.filter !== 'all') {
    state.filter = 'all';
    renderAll();
  }
  requestAnimationFrame(() => {
    const el = document.getElementById(`zone-${zoneId}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

/* ------------------ Rendering ------------------ */
function renderProfileSwitcher() {
  for (const loc of LOCATIONS) {
    const tab = $(`tab-${loc}`);
    const dot = $(`dot-${loc}`);
    const statusText = $(`status-${loc}`);
    const metaEl = $(`meta-${loc}`);

    tab.classList.toggle('is-active', state.activeLocation === loc);

    const cur = state.sessions[loc].current;
    const zones = getZonesForDisplay(loc, 'current', cur);
    const stats = computeStats(zones, cur);

    dot.className = 'profile-status-dot';
    statusText.className = 'profile-status-text';

    if (!cur) {
      statusText.textContent = 'ยังไม่เริ่ม';
      metaEl.innerHTML = `${stats.total} จุดตรวจ`;
    } else if (cur.status === 'in_progress') {
      dot.classList.add('dot-progress');
      statusText.classList.add('is-progress');
      statusText.textContent = `กำลังตรวจ ${stats.checked}/${stats.total}`;
      const t = formatSmartDateTime(cur.startedAt);
      const parts = [];
      if (t.isPastDay) {
        parts.push(`<span class="day-warn-pill">⚠️ ${escapeHtml(t.isYesterday ? 'เริ่มเมื่อวาน' : formatShortThaiDate(new Date(cur.startedAt)))}</span>`);
      } else {
        parts.push(`เริ่ม ${escapeHtml(formatTimeHM(new Date(cur.startedAt)))}`);
      }
      if (stats.flagged > 0) {
        parts.push(`<span class="flag-mini-pill">⚑ ${stats.flagged}</span>`);
      }
      metaEl.innerHTML = parts.join(' ');
    } else {
      dot.classList.add('dot-closed');
      statusText.classList.add('is-closed');
      const closedDate = new Date(cur.closedAt);
      const t = formatSmartDateTime(cur.closedAt);
      statusText.textContent = `ปิดรอบแล้ว ${formatTimeHM(closedDate)}`;
      const parts = [];
      if (t.isPastDay) {
        parts.push(`<span class="day-warn-pill">${escapeHtml(t.isYesterday ? 'ของเมื่อวาน' : formatShortThaiDate(closedDate))}</span>`);
      } else {
        parts.push('วันนี้');
      }
      if (cur.closedWithPending) {
        parts.push(`<span class="flag-mini-pill">มีค้าง</span>`);
      }
      metaEl.innerHTML = parts.join(' ');
    }
  }
}

function renderReadOnlyBanner() {
  const banner = $('readonly-banner');
  const prev = state.sessions[state.activeLocation].previous;
  if (state.viewSlot === 'previous' && prev) {
    banner.hidden = false;
    const startInfo = formatSmartDateTime(prev.startedAt);
    const closeInfo = prev.closedAt ? ` • ปิด ${formatSmartDateTime(prev.closedAt).text}` : ' • ยังไม่ปิดรอบ';
    $('readonly-subtitle').textContent = `เริ่ม ${startInfo.text}${closeInfo}`;
  } else {
    banner.hidden = true;
  }
}

function renderSessionPanel() {
  const panel = $('session-panel');
  const loc = state.activeLocation;
  const locCfg = state.config.locations[loc];
  const cur = state.sessions[loc].current;
  const prev = state.sessions[loc].previous;
  const session = getActiveSession();
  const zones = getZonesForDisplay(loc, state.viewSlot, session);
  const stats = computeStats(zones, session);

  // Idle state (no current session yet)
  if (state.viewSlot === 'current' && !cur) {
    panel.innerHTML = `
      <div class="session-header">
        <div>
          <h2 class="session-title">${escapeHtml(locCfg.name)}</h2>
          <p class="session-subtitle">${escapeHtml(locCfg.subtitle || '')}</p>
        </div>
        <span class="session-badge badge-idle">ยังไม่เริ่ม</span>
      </div>
      <div class="idle-callout">
        มีทั้งหมด <strong>${zones.length} โซน / ${stats.total} จุดตรวจ</strong> — กดเริ่มรอบเพื่อบันทึกเวลาเริ่มต้นและไล่ตรวจตามลำดับเส้นทางจริง
      </div>
      <div class="session-actions">
        <button type="button" class="btn btn-primary btn-lg" id="btn-start-first">
          ▶ เริ่มรอบตรวจใหม่
        </button>
        ${prev ? `<button type="button" class="btn btn-secondary" id="btn-view-prev">📜 ดูรอบก่อนหน้า</button>` : ''}
      </div>
    `;
    $('btn-start-first').addEventListener('click', () => startFirstSession(loc));
    const prevBtn = $('btn-view-prev');
    if (prevBtn) {
      prevBtn.addEventListener('click', () => {
        state.viewSlot = 'previous';
        state.filter = 'all';
        renderAll();
      });
    }
    return;
  }

  // Active or Closed or Previous view
  const startInfo = formatSmartDateTime(session.startedAt);
  const closeInfo = session.closedAt ? formatSmartDateTime(session.closedAt) : null;
  const durationText = formatDuration(session.startedAt, session.closedAt);

  let badgeHtml = '';
  if (state.viewSlot === 'previous') {
    badgeHtml = `<span class="session-badge badge-idle">${session.status === 'closed' ? 'ปิดรอบแล้ว' : 'ยังไม่ปิด'}</span>`;
  } else if (session.status === 'closed') {
    badgeHtml = `<span class="session-badge badge-closed">🔒 ปิดรอบแล้ว</span>`;
  } else {
    badgeHtml = `<span class="session-badge badge-progress">● กำลังตรวจ</span>`;
  }

  const startWarnPill = startInfo.isPastDay
    ? `<span class="day-warn-pill">${escapeHtml(startInfo.isYesterday ? 'เมื่อวาน' : 'ข้ามวัน')}</span>`
    : '';

  const closeBox = closeInfo
    ? `
      <div class="time-box">
        <span class="time-label">ปิดรอบเมื่อ</span>
        <span class="time-value">${escapeHtml(closeInfo.shortText)}</span>
      </div>`
    : `
      <div class="time-box">
        <span class="time-label">ใช้เวลาไปแล้ว</span>
        <span class="time-value">${escapeHtml(durationText)}</span>
      </div>`;

  const lockedNotice =
    state.viewSlot === 'current' && session.status === 'closed'
      ? `
      <div class="locked-notice">
        <div class="locked-notice-title">🔒 ปิดรอบและล็อกผลเรียบร้อยแล้ว</div>
        <div>
          ปิดเมื่อ <strong>${escapeHtml(closeInfo.text)}</strong> (ใช้เวลา ${escapeHtml(durationText)})
          ${session.closedWithPending ? ' • <em>ปิดรอบแบบมีรายการค้าง</em>' : ''}
        </div>
        <button type="button" class="btn btn-warning btn-sm" id="btn-open-unlock">
          🔓 ปลดล็อกเพื่อแก้ไข
        </button>
      </div>`
      : '';

  const actionButtons =
    state.viewSlot === 'current'
      ? `
      <div class="session-actions">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-open-new-session">
          ↻ เริ่มรอบใหม่
        </button>
        ${prev ? `<button type="button" class="btn btn-secondary btn-sm" id="btn-view-prev">📜 ดูรอบก่อนหน้า</button>` : ''}
      </div>`
      : '';

  panel.innerHTML = `
    <div class="session-header">
      <div>
        <h2 class="session-title">${escapeHtml(locCfg.name)}</h2>
        <p class="session-subtitle">${escapeHtml(locCfg.subtitle || '')}</p>
      </div>
      ${badgeHtml}
    </div>
    <div class="session-times">
      <div class="time-box">
        <span class="time-label">เริ่มรอบเมื่อ</span>
        <span class="time-value">${escapeHtml(startInfo.shortText)} ${startWarnPill}</span>
      </div>
      ${closeBox}
    </div>
    ${lockedNotice}
    <div class="progress-block">
      <div class="progress-stats">
        <strong>ความคืบหน้า ${stats.checked}/${stats.total} จุด (${stats.percent}%)</strong>
        <div class="stat-pills">
          <span class="stat-pill pill-ok">✓ ${stats.checked}</span>
          <span class="stat-pill pill-pending">รอ ${stats.pending}</span>
          ${stats.flagged > 0 ? `<span class="stat-pill pill-flag">⚑ ${stats.flagged}</span>` : ''}
        </div>
      </div>
      <div class="progress-track">
        <div class="progress-fill ${stats.flagged > 0 ? 'has-flagged' : ''}" style="width:${stats.percent}%"></div>
      </div>
    </div>
    ${actionButtons}
  `;

  const unlockBtn = $('btn-open-unlock');
  if (unlockBtn) unlockBtn.addEventListener('click', () => openModal('modal-unlock'));
  const newBtn = $('btn-open-new-session');
  if (newBtn) newBtn.addEventListener('click', openNewSessionModal);
  const prevBtn = $('btn-view-prev');
  if (prevBtn) {
    prevBtn.addEventListener('click', () => {
      state.viewSlot = 'previous';
      state.filter = 'all';
      renderAll();
    });
  }
}

function renderNavStrip() {
  const strip = $('nav-strip');
  const session = getActiveSession();
  if (!session && state.viewSlot === 'current') {
    strip.hidden = true;
    return;
  }
  strip.hidden = false;

  const zones = getZonesForDisplay(state.activeLocation, state.viewSlot, session);
  const stats = computeStats(zones, session);

  // Update filter chips
  strip.querySelectorAll('.filter-chip').forEach((chip) => {
    const f = chip.dataset.filter;
    chip.classList.toggle('is-active', state.filter === f);
    if (f === 'all') chip.textContent = `ทั้งหมด (${stats.total})`;
    if (f === 'pending') chip.textContent = `ยังไม่ตรวจ (${stats.pending})`;
    if (f === 'flagged') chip.textContent = `ติดธง (${stats.flagged})`;
  });

  // Update zone jump pills
  const zoneRow = $('zone-jump-row');
  zoneRow.innerHTML = zones
    .map((zone, idx) => {
      const zItems = zone.items || [];
      const zDone = zItems.filter((it) => getItemState(session, it).status === 'checked').length;
      const isComplete = zItems.length > 0 && zDone === zItems.length;
      return `
        <button type="button" class="zone-chip ${isComplete ? 'is-complete' : ''}" data-zone-jump="${escapeHtml(zone.id)}">
          <span class="zone-chip-num">${isComplete ? '✓' : idx + 1}</span>
          <span>${escapeHtml(zone.name)}</span>
          <span>${zDone}/${zItems.length}</span>
        </button>`;
    })
    .join('');

  zoneRow.querySelectorAll('[data-zone-jump]').forEach((btn) => {
    btn.addEventListener('click', () => jumpToZone(btn.dataset.zoneJump));
  });
}

function renderTypeBadge(confirmType) {
  if (confirmType === 'hold') {
    return `<span class="type-badge type-hold">⏱ กดค้าง 0.8 วิ</span>`;
  }
  if (confirmType === 'photo') {
    return `<span class="type-badge type-photo">📷 ถ่ายรูปยืนยัน</span>`;
  }
  return `<span class="type-badge type-tap">✓ กดติ๊ก</span>`;
}

function renderChecklistOnly() {
  const container = $('checklist-container');
  const session = getActiveSession();
  const readOnly = isReadOnlyMode();
  const zones = getZonesForDisplay(state.activeLocation, state.viewSlot, session);

  // If no current session started yet, show compact preview of route (non-interactive)
  if (!session && state.viewSlot === 'current') {
    container.innerHTML = zones
      .map((zone, zIdx) => {
        const itemsHtml = (zone.items || [])
          .map(
            (item) => `
            <article class="cp-card" style="opacity: 0.78;">
              <div class="cp-top">
                ${renderTypeBadge(item.confirmType)}
                <span class="cp-state-stamp">ยังไม่เริ่มรอบ</span>
              </div>
              <div class="cp-body">
                <h4 class="cp-title">${escapeHtml(item.title)}</h4>
                ${item.description ? `<p class="cp-desc">${escapeHtml(item.description)}</p>` : ''}
              </div>
            </article>`
          )
          .join('');

        return `
          <div class="zone-section" id="zone-${escapeHtml(zone.id)}">
            <div class="zone-header">
              <div class="zone-title-wrap">
                <span class="zone-order">${zIdx + 1}</span>
                <div>
                  <h3 class="zone-name">${escapeHtml(zone.name)}</h3>
                  ${zone.routeHint ? `<p class="zone-hint">${escapeHtml(zone.routeHint)}</p>` : ''}
                </div>
              </div>
              <span class="zone-count">${(zone.items || []).length} จุด</span>
            </div>
            ${itemsHtml}
          </div>`;
      })
      .join('');
    return;
  }

  let visibleCount = 0;
  const htmlParts = [];

  zones.forEach((zone, zIdx) => {
    const allZItems = zone.items || [];
    const doneZItems = allZItems.filter((it) => getItemState(session, it).status === 'checked').length;
    const zComplete = allZItems.length > 0 && doneZItems === allZItems.length;

    const filteredItems = allZItems.filter((item) => {
      const st = getItemState(session, item);
      if (state.filter === 'pending') return st.status === 'pending';
      if (state.filter === 'flagged') return st.status === 'flagged';
      return true;
    });

    if (filteredItems.length === 0) return;
    visibleCount += filteredItems.length;

    const cardsHtml = filteredItems
      .map((item) => {
        const st = getItemState(session, item);
        const isChecked = st.status === 'checked';
        const isFlagged = st.status === 'flagged';
        const isProcessing = state.processingPhotoId === item.id;

        let stampHtml = `<span class="cp-state-stamp">ยังไม่ตรวจ</span>`;
        if (isChecked && st.checkedAt) {
          stampHtml = `<span class="cp-state-stamp is-ok">✓ ${escapeHtml(formatSmartDateTime(st.checkedAt).shortText)}</span>`;
        } else if (isFlagged && st.flaggedAt) {
          stampHtml = `<span class="cp-state-stamp is-flag">⚑ ติดธง ${escapeHtml(formatTimeHM(new Date(st.flaggedAt)))}</span>`;
        }

        // Primary control according to confirmType
        let primaryBtnHtml = '';
        if (!readOnly) {
          if (item.confirmType === 'hold') {
            if (isChecked) {
              primaryBtnHtml = `
                <button type="button" class="btn btn-checked cp-primary-btn" data-action="uncheck-hold" data-id="${escapeHtml(item.id)}">
                  ✓ ยืนยันแล้ว (แตะเพื่อยกเลิก)
                </button>`;
            } else {
              primaryBtnHtml = `
                <button type="button" class="btn hold-btn cp-primary-btn" data-action="hold" data-id="${escapeHtml(item.id)}">
                  <span class="hold-fill"></span>
                  <span class="hold-label">กดค้าง 0.8 วิ เพื่อยืนยัน</span>
                </button>`;
            }
          } else if (item.confirmType === 'photo') {
            primaryBtnHtml = `
              <button type="button" class="btn ${isChecked ? 'btn-checked' : 'btn-photo'} cp-primary-btn" data-action="photo" data-id="${escapeHtml(item.id)}" ${isProcessing ? 'disabled' : ''}>
                ${isProcessing ? 'กำลังประมวลผล...' : isChecked ? '📷 ถ่ายรูปใหม่' : '📷 เปิดกล้องถ่ายรูป'}
              </button>`;
          } else {
            primaryBtnHtml = `
              <button type="button" class="btn ${isChecked ? 'btn-checked' : 'btn-secondary'} cp-primary-btn" data-action="tap" data-id="${escapeHtml(item.id)}">
                ${isChecked ? '✓ ตรวจแล้ว' : 'แตะเพื่อยืนยัน'}
              </button>`;
          }
        }

        const photoPreviewHtml = st.photoKey
          ? `
          <div class="photo-preview-wrap">
            <button type="button" class="photo-thumb-btn" data-action="view-photo" data-id="${escapeHtml(item.id)}" aria-label="ดูรูปขนาดเต็ม">
              <img data-photo-key="${escapeHtml(st.photoKey)}" alt="รูปยืนยัน ${escapeHtml(item.title)}" />
            </button>
            <div class="photo-info">
              <div class="photo-info-title">✓ บันทึกรูปพร้อมเวลาแล้ว</div>
              <div class="photo-info-meta">
                ${st.photoMeta && st.photoMeta.width ? `${st.photoMeta.width}×${st.photoMeta.height}px` : ''}
                ${st.photoMeta && st.photoMeta.sizeBytes ? ` • ${formatBytes(st.photoMeta.sizeBytes)}` : ''}
              </div>
              <div class="photo-info-meta">แตะที่รูปเพื่อขยายดูรายละเอียด</div>
            </div>
          </div>`
          : '';

        const processingHtml = isProcessing
          ? `<div class="photo-processing"><span class="spinner"></span> กำลังย่อภาพ (≤1080px) และแปะวันที่-เวลาลงบนรูป...</div>`
          : '';

        const noteHtml = (() => {
          if (readOnly) {
            if (!st.note) return '';
            return `<div class="cp-note-readonly"><strong>หมายเหตุ:</strong> ${escapeHtml(st.note)}</div>`;
          }
          if (isFlagged || st.note) {
            return `
              <div class="cp-note-box">
                <label class="cp-note-label" for="note-${escapeHtml(item.id)}">
                  ${isFlagged ? 'บันทึกสิ่งที่ยังลังเล / ต้องกลับมาดู (ไม่บังคับ)' : 'หมายเหตุ'}
                </label>
                <textarea
                  class="cp-note-input"
                  id="note-${escapeHtml(item.id)}"
                  rows="2"
                  placeholder="เช่น เหมือนได้ยินเสียงน้ำหยด ขอกลับไปเช็กอีกรอบ..."
                  data-note-id="${escapeHtml(item.id)}"
                >${escapeHtml(st.note || '')}</textarea>
              </div>`;
          }
          return '';
        })();

        const actionsHtml = readOnly
          ? ''
          : `
          <div class="cp-actions">
            ${primaryBtnHtml}
            <button
              type="button"
              class="btn btn-flag ${isFlagged ? 'is-active' : ''}"
              data-action="flag"
              data-id="${escapeHtml(item.id)}"
              aria-pressed="${isFlagged ? 'true' : 'false'}"
            >
              ${isFlagged ? '⚑ ติดธง' : 'ไม่แน่ใจ'}
            </button>
          </div>`;

        return `
          <article class="cp-card ${isChecked ? 'is-checked' : ''} ${isFlagged ? 'is-flagged' : ''}" id="cp-${escapeHtml(item.id)}">
            <div class="cp-top">
              ${renderTypeBadge(item.confirmType)}
              ${stampHtml}
            </div>
            <div class="cp-body">
              <h4 class="cp-title">${escapeHtml(item.title)}</h4>
              ${item.description ? `<p class="cp-desc">${escapeHtml(item.description)}</p>` : ''}
            </div>
            ${processingHtml}
            ${photoPreviewHtml}
            ${actionsHtml}
            ${noteHtml}
          </article>`;
      })
      .join('');

    htmlParts.push(`
      <div class="zone-section" id="zone-${escapeHtml(zone.id)}">
        <div class="zone-header">
          <div class="zone-title-wrap">
            <span class="zone-order ${zComplete ? 'is-complete' : ''}">${zComplete ? '✓' : zIdx + 1}</span>
            <div>
              <h3 class="zone-name">${escapeHtml(zone.name)}</h3>
              ${zone.routeHint ? `<p class="zone-hint">${escapeHtml(zone.routeHint)}</p>` : ''}
            </div>
          </div>
          <span class="zone-count ${zComplete ? 'is-complete' : ''}">${doneZItems}/${allZItems.length}</span>
        </div>
        ${cardsHtml}
      </div>
    `);
  });

  if (visibleCount === 0) {
    const emptyMsg =
      state.filter === 'flagged'
        ? 'ไม่มีจุดที่ติดธงไม่แน่ใจในรอบนี้ 👍'
        : state.filter === 'pending'
          ? 'ตรวจครบทุกจุดแล้ว! ไม่เหลือรายการรอตรวจ 🎉'
          : 'ไม่มีรายการจุดตรวจในสถานที่นี้';
    container.innerHTML = `<div class="empty-state">${emptyMsg}</div>`;
    return;
  }

  container.innerHTML = htmlParts.join('');

  // Bind interactive controls
  const itemsById = new Map(flattenItems(zones).map((it) => [it.id, it]));

  container.querySelectorAll('[data-action="tap"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = itemsById.get(btn.dataset.id);
      if (item) toggleTapItem(item);
    });
  });

  container.querySelectorAll('[data-action="hold"]').forEach((btn) => {
    const item = itemsById.get(btn.dataset.id);
    if (!item) return;
    attachHoldHandler(btn, {
      durationMs: HOLD_DURATION_MS,
      onComplete: () => confirmHoldItem(item)
    });
  });

  container.querySelectorAll('[data-action="uncheck-hold"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = itemsById.get(btn.dataset.id);
      if (item) promptUncheckHoldItem(item);
    });
  });

  container.querySelectorAll('[data-action="photo"]').forEach((btn) => {
    btn.addEventListener('click', () => triggerCameraForItem(btn.dataset.id));
  });

  container.querySelectorAll('[data-action="flag"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = itemsById.get(btn.dataset.id);
      if (item) toggleFlagItem(item);
    });
  });

  container.querySelectorAll('[data-action="view-photo"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = itemsById.get(btn.dataset.id);
      if (!item) return;
      openPhotoLightbox(item, getItemState(session, item));
    });
  });

  container.querySelectorAll('[data-note-id]').forEach((textarea) => {
    textarea.addEventListener('input', () => {
      const item = itemsById.get(textarea.dataset.noteId);
      if (item) scheduleSaveNote(item, textarea.value);
    });
  });

  // Hydrate photo thumbnails from IndexedDB
  container.querySelectorAll('img[data-photo-key]').forEach((img) => {
    const key = img.dataset.photoKey;
    getOrCreatePhotoUrl(key).then((url) => {
      if (url && img.isConnected && img.dataset.photoKey === key) {
        img.src = url;
      }
    });
  });
}

function renderSummarySection() {
  const section = $('summary-section');
  const session = getActiveSession();

  if (state.viewSlot !== 'current' || !session || session.status !== 'in_progress') {
    section.hidden = true;
    return;
  }

  section.hidden = false;
  const zones = getZonesForDisplay(state.activeLocation, 'current', session);
  const stats = computeStats(zones, session);
  const isReady = stats.pending === 0 && stats.flagged === 0;

  section.className = `summary-section ${isReady ? 'is-ready' : 'is-warn'}`;

  const unresolvedHtml = isReady
    ? `<div class="locked-notice"><div class="locked-notice-title">✅ ครบทุกจุดแล้ว!</div><div>ไม่เหลือรายการค้างหรือติดธง พร้อมปิดรอบและล็อกผลได้เลย</div></div>`
    : `
      <div class="unresolved-list">
        <div class="unresolved-heading">⚠️ ยังมี ${stats.unresolved.length} จุดที่ควรตรวจก่อนปิดรอบ (แตะเพื่อข้ามไปยังรายการ)</div>
        ${stats.unresolved
          .map(({ item, state: st }) => {
            const isFlag = st.status === 'flagged';
            return `
              <button type="button" class="unresolved-item ${isFlag ? 'is-flagged' : ''}" data-jump-cp="${escapeHtml(item.id)}">
                <div>
                  <span class="unresolved-item-title">${escapeHtml(item.title)}</span>
                  <span class="unresolved-item-zone">${escapeHtml(item.zoneName)}</span>
                </div>
                <span class="unresolved-tag">${isFlag ? '⚑ ติดธง' : 'รอตรวจ'}</span>
              </button>`;
          })
          .join('')}
      </div>`;

  const actionHtml = isReady
    ? `
      <button type="button" class="btn btn-primary btn-lg" id="btn-close-session">
        🔒 ปิดรอบและล็อกผล
      </button>`
    : `
      <button type="button" class="btn btn-warning btn-lg" id="btn-jump-first-unresolved">
        ไปดูจุดที่ค้างจุดแรก
      </button>
      <button type="button" class="btn btn-danger-outline" id="btn-close-session">
        ปิดรอบแบบมีรายการค้าง...
      </button>`;

  section.innerHTML = `
    <div class="summary-header">
      <h3 class="summary-title">สรุปปิดรอบ</h3>
      <span class="session-badge ${isReady ? 'badge-closed' : 'badge-progress'}">${stats.percent}%</span>
    </div>
    <div class="summary-grid">
      <div class="summary-stat">
        <div class="summary-stat-num num-ok">${stats.checked}</div>
        <div class="summary-stat-label">ตรวจแล้ว</div>
      </div>
      <div class="summary-stat">
        <div class="summary-stat-num num-pending">${stats.pending}</div>
        <div class="summary-stat-label">ยังไม่ตรวจ</div>
      </div>
      <div class="summary-stat">
        <div class="summary-stat-num num-flag">${stats.flagged}</div>
        <div class="summary-stat-label">ติดธง</div>
      </div>
    </div>
    ${unresolvedHtml}
    <div class="summary-actions">
      ${actionHtml}
    </div>
  `;

  section.querySelectorAll('[data-jump-cp]').forEach((btn) => {
    btn.addEventListener('click', () => jumpToCheckpoint(btn.dataset.jumpCp));
  });

  const closeBtn = $('btn-close-session');
  if (closeBtn) closeBtn.addEventListener('click', () => closeSession(false));

  const firstBtn = $('btn-jump-first-unresolved');
  if (firstBtn && stats.unresolved.length > 0) {
    firstBtn.addEventListener('click', () => jumpToCheckpoint(stats.unresolved[0].item.id));
  }
}

function renderStickyBar() {
  const bar = $('sticky-bar');
  const session = getActiveSession();
  const show = state.viewSlot === 'current' && session && session.status === 'in_progress';
  bar.hidden = !show;
  document.body.classList.toggle('has-sticky-bar', show);
  if (!show) return;

  const zones = getZonesForDisplay(state.activeLocation, 'current', session);
  const stats = computeStats(zones, session);

  $('sticky-count').textContent = `${stats.checked}/${stats.total} จุด`;
  $('sticky-progress-fill').style.width = `${stats.percent}%`;

  const flagBadge = $('sticky-flag-badge');
  if (stats.flagged > 0) {
    flagBadge.hidden = false;
    flagBadge.textContent = `⚑ ${stats.flagged}`;
  } else {
    flagBadge.hidden = true;
  }

  const cta = $('btn-jump-summary');
  cta.textContent = stats.pending === 0 && stats.flagged === 0 ? 'ปิดรอบเลย' : 'สรุปปิดรอบ';
}

function renderAll() {
  if (!state.config) return;
  renderProfileSwitcher();
  renderReadOnlyBanner();
  renderSessionPanel();
  renderNavStrip();
  renderChecklistOnly();
  renderSummarySection();
  renderStickyBar();
}

/* ------------------ Service Worker Registration ------------------ */
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if (location.protocol !== 'https:' && !isLocal) return;

  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('./sw.js')
      .then((reg) => {
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', () => {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              showToast('มีเวอร์ชันใหม่ของแอป ปิดแล้วเปิดใหม่เพื่ออัปเดต', 4000);
            }
          });
        });
      })
      .catch(() => {
        // Silent fallback; app remains functional online/cached
      });
  });
}

/* ------------------ Global Event Binding ------------------ */
function bindStaticEvents() {
  $('btn-theme-toggle').addEventListener('click', toggleTheme);

  // Location tabs
  LOCATIONS.forEach((loc) => {
    $(`tab-${loc}`).addEventListener('click', async () => {
      if (state.activeLocation === loc && state.viewSlot === 'current') return;
      await flushPendingNotes();
      state.activeLocation = loc;
      state.viewSlot = 'current';
      state.filter = 'all';
      renderAll();
    });
  });

  // Back to current from read-only previous session
  $('btn-back-current').addEventListener('click', () => {
    state.viewSlot = 'current';
    state.filter = 'all';
    renderAll();
  });

  // Flush pending debounced notes if page is backgrounded or closed
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingNotes();
  });

  // Filter chips
  document.querySelectorAll('.filter-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.filter = chip.dataset.filter;
      renderNavStrip();
      renderChecklistOnly();
    });
  });

  // Sticky bottom CTA
  $('btn-jump-summary').addEventListener('click', () => {
    const el = $('summary-section');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  // Camera input
  $('camera-input').addEventListener('change', handleCameraFileSelected);

  // Modal close buttons & backdrop click
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.hidden = true;
    });
  });

  // New session hold-to-confirm button
  attachHoldHandler($('btn-confirm-new-session'), {
    durationMs: HOLD_DURATION_MS,
    onComplete: confirmStartNewSession,
    earlyLabel: 'กดค้างให้ครบ 0.8 วิ เพื่อยืนยันเริ่มรอบใหม่'
  });

  // Unlock modal confirm
  $('btn-confirm-unlock').addEventListener('click', unlockCurrentSession);

  // Force close modal buttons
  $('btn-force-go-back').addEventListener('click', () => {
    closeModal('modal-force-close');
    const session = getActiveSession();
    const stats = computeStats(getZonesForDisplay(state.activeLocation, 'current', session), session);
    if (stats.unresolved.length > 0) jumpToCheckpoint(stats.unresolved[0].item.id);
  });
  $('btn-confirm-force-close').addEventListener('click', () => closeSession(true));

  // Uncheck hold item modal confirm
  $('btn-confirm-uncheck-hold').addEventListener('click', confirmUncheckHoldItem);

  // Lightbox actions
  $('btn-lightbox-retake').addEventListener('click', () => {
    if (!state.lightboxPhoto) return;
    const cpId = state.lightboxPhoto.cpId;
    closeModal('modal-photo');
    triggerCameraForItem(cpId);
  });
  $('btn-lightbox-delete').addEventListener('click', deleteActiveLightboxPhoto);

  // Network listeners
  window.addEventListener('online', updateConnectionStatus);
  window.addEventListener('offline', updateConnectionStatus);

  // Keep live date & "วันนี้/เมื่อวาน" accurate if phone stays open past midnight
  setInterval(() => {
    updateLiveDateHeader();
  }, 30000);
}

/* ------------------ Bootstrap ------------------ */
async function init() {
  initTheme();
  updateLiveDateHeader();
  updateConnectionStatus();
  bindStaticEvents();

  const versionLabel = $('app-version-label');
  if (versionLabel) versionLabel.textContent = `v${APP_VERSION} • cache ${CACHE_VERSION}`;

  try {
    state.config = await loadConfig();
    if (versionLabel && state.config.configVersion) {
      versionLabel.textContent = `v${APP_VERSION} • cache ${CACHE_VERSION} • data ${state.config.configVersion}`;
    }
  } catch (err) {
    const banner = $('error-banner');
    banner.hidden = false;
    $('error-banner-text').innerHTML =
      `<strong>ไม่สามารถโหลดรายการจุดตรวจ (checkpoints.json) ได้:</strong> ${escapeHtml(err.message)}<br>` +
      `<small>หากเปิดไฟล์ผ่าน <code>file://</code> กรุณาเปิดผ่าน Static Host (เช่น GitHub Pages / Cloudflare Pages) หรือ Local HTTP Server</small>`;
    return;
  }

  try {
    state.db = await openDatabase();
    await loadAllSessions();
    renderAll();
    updateStorageFooter();
  } catch (err) {
    const banner = $('error-banner');
    banner.hidden = false;
    $('error-banner-text').innerHTML =
      `<strong>ไม่สามารถเปิดฐานข้อมูล IndexedDB ในเครื่องได้:</strong> ${escapeHtml(err.message)}`;
  }

  registerServiceWorker();
}

document.addEventListener('DOMContentLoaded', init);
