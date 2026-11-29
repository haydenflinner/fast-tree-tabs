'use strict';

// Session persistence: per-tab unique ids + per-window flattened tree.
// Undo-close and session restore carry these values back, which makes tree
// restoration almost free.

import { getWin, log, push, setTreeRepairedHook } from './model.js';

const KEY_UID  = 'ftt-uid';
const KEY_TREE = 'ftt-tree';

const saveScheduled = new Set();

// A session-restored window's tabs don't arrive at once — they trickle in
// through tabs.onCreated (or arrive before the extension is even up). Two
// rules follow:
//   * until the window's restore settles, saveWindowTree must NOT overwrite
//     the stored tree — that data is still the authority for tabs we haven't
//     seen yet, and a partial save would orphan them permanently
//   * once the stored tree is read, it's cached on the win so stragglers
//     restore from memory even after the disk copy is overwritten
const RESTORE_SETTLE_MS = 500;    // quiet period after the last new tab
const RESTORE_RETRY_MS  = 600;
const RESTORE_RETRIES   = 3;      // stored-tree reads before giving up
const REAPPLY_MS        = 30_000; // how long late tabs may re-apply the snapshot

export async function uidFor(tabId) {
  try {
    const existing = await browser.sessions.getTabValue(tabId, KEY_UID);
    if (existing) return { uid: existing, existed: true };
  } catch (_e) {}
  const uid = crypto.randomUUID();
  browser.sessions.setTabValue(tabId, KEY_UID, uid).catch(() => {});
  return { uid, existed: false };
}

export async function assignUids(win) {
  await Promise.all([...win.tabs.values()].map(async rec => {
    rec.uid = (await uidFor(rec.id)).uid;
  }));
}

// Save debounced per window. Layout: [[uid, parentUidOrNull, collapsed?1:0], ...]
// in `order` sequence.
export function saveWindowTree(winId) {
  if (saveScheduled.has(winId)) return;
  saveScheduled.add(winId);
  setTimeout(async () => {
    saveScheduled.delete(winId);
    const win = getWin(winId);
    if (!win || !win.restored) return; // don't clobber an unrestored snapshot
    const entries = win.order.map(id => {
      const rec = win.tabs.get(id);
      if (!rec) return null;
      const parent = rec.parentId != null ? win.tabs.get(rec.parentId) : null;
      return [rec.uid, parent ? parent.uid : null, rec.collapsed ? 1 : 0];
    }).filter(Boolean);
    try {
      await browser.sessions.setWindowValue(winId, KEY_TREE, entries);
    } catch (_e) {}
  }, 400);
}

// When flatten's reconcile pass rewrites a parent to match `order`, persist
// the repaired tree instead of re-saving the drifted one.
setTreeRepairedHook(saveWindowTree);

// ---------------------------------------------------------------------------
// restore machinery

// Read the stored ftt-tree once per window. On first success it's cached on
// the win — restoreEntries is the authoritative snapshot for the life of the
// window, safe from mid-restore overwrites.
async function readStoredTree(win) {
  if (win.restoreEntries) return win.restoreEntries;
  let entries;
  try {
    entries = await browser.sessions.getWindowValue(win.id, KEY_TREE);
  } catch (_e) {}
  if (!Array.isArray(entries)) return null;
  win.restoreEntries = entries;
  win.pendingRestore = new Set(entries.map(e => e[0]));
  return entries;
}

// Apply the snapshot to every tracked rec it covers. Idempotent — safe to
// re-run as more of the snapshot's tabs show up.
function applyStoredEntries(win) {
  const entries = win.restoreEntries;
  if (!entries) return 0;
  const byUid = new Map();
  for (const rec of win.tabs.values())
    if (rec.uid) byUid.set(rec.uid, rec);

  // If nothing matches by uid — all uids were re-minted because the session
  // values couldn't be read — pair entries to recs by strip position, but
  // only when the tab set still aligns 1:1 with the snapshot.
  let e2rec = byUid;
  if (!entries.some(e => byUid.has(e[0])) && entries.length === win.order.length) {
    e2rec = new Map();
    for (let i = 0; i < entries.length; i++)
      e2rec.set(entries[i][0], win.tabs.get(win.order[i]));
  }

  let links = 0;
  for (const [uid, parentUid, collapsed] of entries) {
    const rec = e2rec.get(uid);
    if (!rec) continue;
    rec.collapsed = !!collapsed;
    const parent = parentUid != null ? e2rec.get(parentUid) : null;
    rec.parentId = parent && parent.id !== rec.id ? parent.id : null;
    if (parent) links++;
    win.pendingRestore?.delete(uid);
  }
  return links;
}

function markRestored(win) {
  if (win.restored) return;
  win.restored = true;
  win.reapplyUntil = Date.now() + REAPPLY_MS;
  push(win.id);
  saveWindowTree(win.id);
}

function scheduleRestore(win, delay = RESTORE_SETTLE_MS) {
  if (!win || win.restored) return;
  clearTimeout(win.restoreTimer);
  win.restoreTimer = setTimeout(() => {
    win.restoreTimer = null;
    const w = getWin(win.id);
    if (w) restoreWindowTree(w);
  }, delay);
}

// Bulk restore for init()/windows.onCreated and the settle timer: read the
// snapshot, apply it to whatever's tracked, retry briefly while the stored
// value isn't readable yet (session restore applies it async), then settle.
// Returns true when the snapshot produced parent links, so callers can fall
// back to opener links when it didn't.
export async function restoreWindowTree(win) {
  const entries = await readStoredTree(win);
  if (!entries) {
    if (win.restoreRetries == null) win.restoreRetries = RESTORE_RETRIES;
    if (win.restoreRetries-- > 0) scheduleRestore(win, RESTORE_RETRY_MS);
    else markRestored(win); // no stored tree: nothing left to protect
    return false;
  }
  win.restoreLinks = Math.max(win.restoreLinks ?? 0, applyStoredEntries(win));
  log(`restored ${win.restoreLinks} parent links for window ${win.id}`);
  markRestored(win);
  return win.restoreLinks > 0;
}

// In-memory uid -> parentUid for recently closed tabs. onRemoved saves the
// window tree *without* the closed tab, so undo-close can't find itself in the
// stored tree — this map is what restores its parent.
const closedParentByUid = new Map();
const MAX_CLOSED = 200;

export function rememberClosed(rec, win) {
  if (!rec || !rec.uid) return;
  const parent = rec.parentId != null ? win.tabs.get(rec.parentId) : null;
  closedParentByUid.set(rec.uid, parent ? parent.uid : null);
  if (closedParentByUid.size > MAX_CLOSED)
    closedParentByUid.delete(closedParentByUid.keys().next().value);
}

// For a single newly-seen tab that already carries a uid (undo-close,
// session-restored tab): look up its stored parent by uid. While the window
// is still settling this also re-arms the debounced bulk restore.
export async function restoreTabParent(rec) {
  const win = getWin(rec.windowId);
  if (!win || !rec.uid) return;
  if (!win.restored) scheduleRestore(win);

  let parentUid;
  if (closedParentByUid.has(rec.uid)) {
    parentUid = closedParentByUid.get(rec.uid);
    closedParentByUid.delete(rec.uid);
  } else {
    const entries = await readStoredTree(win);
    if (entries) {
      const entry = entries.find(e => e[0] === rec.uid);
      if (entry) {
        [, parentUid] = entry;
        rec.collapsed = !!entry[2];
        win.pendingRestore?.delete(rec.uid);
      }
    }
  }

  // Only touch parentId when the snapshot has an answer for this tab — a
  // genuinely new tab keeps whatever parent placement gave it.
  if (parentUid !== undefined) {
    let parentId = null;
    if (parentUid != null) {
      for (const other of win.tabs.values()) {
        if (other.uid === parentUid && other.id !== rec.id) {
          parentId = other.id;
          break;
        }
      }
    }
    rec.parentId = parentId;
  }

  // This tab may be the parent an already-seen tab failed to resolve — or
  // the one that completes the 1:1 alignment the positional fallback needs —
  // so reconverge while the snapshot is still allowed to.
  if (win.restoreEntries && (!win.restored || Date.now() < win.reapplyUntil))
    applyStoredEntries(win);
}
