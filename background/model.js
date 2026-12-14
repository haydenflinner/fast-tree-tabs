'use strict';

// Canonical tab/tree model. Single source of truth, lives only here.
//
// Per window:
//   order : number[]         — tab ids in native order (mirrors browser.tabs index)
//   tabs  : Map<id, Rec>     — one record per tab
//   Rec.parentId             — tree structure is just this one field
//   Rec.collapsed            — subtree-collapsed flag (descendants hidden)
//
// The tree is never stored as a separate structure. Rows for the sidebar are
// derived by a linear flatten pass over `order`.

export const DEBUG = true;
export function log(...args) {
  if (DEBUG) console.log('[ftt]', ...args);
}
export function logErr(...args) {
  console.error('[ftt]', ...args);
}

export const ROW_ACTIVE       = 1 << 0;
export const ROW_HIGHLIGHTED  = 1 << 1;
export const ROW_PINNED       = 1 << 2;
export const ROW_COLLAPSED    = 1 << 3;
export const ROW_HAS_CHILDREN = 1 << 4;
export const ROW_LOADING      = 1 << 5;
export const ROW_DISCARDED    = 1 << 6;
export const ROW_UNREAD       = 1 << 7; // loaded but never activated

// ---------------------------------------------------------------------------
// state

class Win {
  constructor(id) {
    this.id = id;
    this.order = [];
    this.tabs = new Map();
    this.version = 0;
    // Restore lifecycle (managed by persistence.js): false while the
    // window's stored tree hasn't been read/settled — saves stay gated and
    // new tabs keep native placement.
    this.restored = false;
    this.restoreEntries = null;  // cached ftt-tree snapshot
    this.pendingRestore = null;  // Set<uid> of snapshot tabs not yet seen
    this.restoreRetries = null;
    this.restoreTimer = null;
    this.reapplyUntil = 0;
    this.restoreLinks = 0;
    // Tab that was active before the current one. onActivated for a brand-new
    // tab lands while the tab is still untracked — and before the async
    // onCreated path resumes — so new-tab placement can't recover "what was
    // the user looking at" from rec.active. It's recorded here instead.
    this.prevActiveId = null;
  }
}

export const windows = new Map(); // winId -> Win

export function getWin(id) {
  return windows.get(id);
}

export function getTab(id) {
  for (const win of windows.values()) {
    const rec = win.tabs.get(id);
    if (rec) return rec;
  }
  return null;
}

function recordFromNative(tab) {
  return {
    id:          tab.id,
    windowId:    tab.windowId,
    parentId:    null,
    collapsed:   false,
    uid:         null, // set by persistence.js
    title:       tab.title || '',
    url:         tab.url || '',
    favIconUrl:  tab.favIconUrl || '',
    status:      tab.status || 'complete',
    active:      !!tab.active,
    highlighted: !!tab.highlighted,
    pinned:      !!tab.pinned,
    discarded:   !!tab.discarded,
    audible:     !!tab.audible,
    muted:       !!(tab.mutedInfo && tab.mutedInfo.muted),
    everActive:  !!tab.active,
  };
}

// ---------------------------------------------------------------------------
// order maintenance — mirror of native index order

function insertIntoOrder(win, tabId, index) {
  const at = Math.max(0, Math.min(index, win.order.length));
  win.order.splice(at, 0, tabId);
}

function removeFromOrder(win, tabId) {
  const i = win.order.indexOf(tabId);
  if (i >= 0) win.order.splice(i, 1);
}

// ---------------------------------------------------------------------------
// tree queries — all O(n) or O(depth); trivially cheap at hundreds of tabs

export function childrenOf(win, id) {
  const out = [];
  for (const tid of win.order) {
    const rec = win.tabs.get(tid);
    if (rec && rec.parentId === id)
      out.push(rec);
  }
  return out;
}

export function descendantsOf(win, id, out = []) {
  for (const child of childrenOf(win, id)) {
    out.push(child);
    descendantsOf(win, child.id, out);
  }
  return out;
}

export function isDescendantOf(win, id, ancestorId) {
  let rec = win.tabs.get(id);
  while (rec && rec.parentId != null) {
    if (rec.parentId === ancestorId)
      return true;
    rec = win.tabs.get(rec.parentId);
  }
  return false;
}

export function hasCollapsedAncestor(win, rec) {
  let p = rec.parentId;
  const seen = new Set([rec.id]);
  while (p != null) {
    if (seen.has(p)) return false; // parentId cycle — broken, not hidden
    const parent = win.tabs.get(p);
    if (!parent) return false;
    if (parent.collapsed) return true;
    seen.add(p);
    p = parent.parentId;
  }
  return false;
}

function depthOf(win, rec, memo) {
  if (memo.has(rec.id)) return memo.get(rec.id);
  let depth = 0, p = rec.parentId;
  const seen = new Set([rec.id]);
  while (p != null) {
    const parent = win.tabs.get(p);
    if (!parent || seen.has(parent.id)) break; // cycle guard
    seen.add(parent.id);
    depth++;
    p = parent.parentId;
  }
  memo.set(rec.id, depth);
  return depth;
}

// ---------------------------------------------------------------------------
// flatten: model -> row[] for the sidebar
//
// `order` mirrors native tab position; parentId is the tree. The two can
// drift apart — a drag in the native tab strip moves a tab without
// reparenting it, and session/undo-close restores attach parents without
// moving tabs. A row then renders indented under whatever happens to precede
// it (looking like that row's child) while collapse still hides it by
// ancestry. Repair in place before emitting: a visible tab's parent must be
// one of the open ancestors above it — anything else becomes the next
// sibling of the row above. Position wins: `order` is the browser's, the
// tree is ours to keep honest.

// browser.tabs.move() fires one onMoved per tab; between them `order` holds
// a transient mid-move state that reconcileTree must not "repair".
// intents.js brackets its own moves with holdMove/releaseMove.
let movesInFlight = 0;
export function holdMove() { movesInFlight++; }
export function releaseMove() { movesInFlight--; }

// Set by persistence.js — fired when reconcileTree had to rewrite parents so
// the repaired tree is what gets saved.
let treeRepairedHook = null;
export function setTreeRepairedHook(fn) { treeRepairedHook = fn; }

// Set by config.js (promoteFirstChildOnClose): how children are re-parented
// when their parent is removed. true  — the first child takes the removed
//                                       slot and adopts its siblings
//                          false — all children promote to the removed
//                                  tab's parent
let promoteFirstChild = true;
export function setChildPromotion(v) { promoteFirstChild = v; }

function reconcileTree(win) {
  const stack = []; // stack[d] = id of the last visible row at depth d
  let changed = false;
  for (const id of win.order) {
    const rec = win.tabs.get(id);
    if (!rec || hasCollapsedAncestor(win, rec)) continue;
    let depth = 0;
    if (rec.parentId != null) {
      const at = stack.indexOf(rec.parentId);
      if (at >= 0) {
        depth = at + 1;
      } else {
        rec.parentId = stack.length > 1 ? stack[stack.length - 2] : null;
        depth = Math.max(0, stack.length - 1);
        changed = true;
      }
    }
    stack.length = depth;
    stack[depth] = rec.id;
  }
  return changed;
}

export function flatten(win) {
  if (movesInFlight === 0 && reconcileTree(win) && treeRepairedHook)
    treeRepairedHook(win.id);

  const rows = [];

  // one pass: parent -> ordered child ids, and total descendant counts
  const childLists = new Map();
  for (const id of win.order) {
    const rec = win.tabs.get(id);
    if (rec && rec.parentId != null) {
      let l = childLists.get(rec.parentId);
      if (!l) childLists.set(rec.parentId, l = []);
      l.push(id);
    }
  }
  const descCount = new Map();
  const subtreeSize = (id, visiting = new Set()) => {
    if (descCount.has(id)) return descCount.get(id);
    if (visiting.has(id)) return 0; // cycle guard
    visiting.add(id);
    let n = 0;
    for (const c of childLists.get(id) || [])
      n += 1 + subtreeSize(c, visiting);
    visiting.delete(id);
    descCount.set(id, n);
    return n;
  };

  const depthMemo = new Map();
  for (let i = 0; i < win.order.length; i++) {
    const rec = win.tabs.get(win.order[i]);
    if (!rec) continue;
    if (hasCollapsedAncestor(win, rec)) continue; // hidden by collapse

    let flags = 0;
    if (rec.active)      flags |= ROW_ACTIVE;
    if (rec.highlighted) flags |= ROW_HIGHLIGHTED;
    if (rec.pinned)      flags |= ROW_PINNED;
    if (rec.collapsed)   flags |= ROW_COLLAPSED;
    if (childLists.has(rec.id)) flags |= ROW_HAS_CHILDREN;
    if (rec.status === 'loading') flags |= ROW_LOADING;
    if (rec.discarded)   flags |= ROW_DISCARDED;
    if (!rec.everActive && rec.status !== 'loading') flags |= ROW_UNREAD;

    rows.push({
      id: rec.id,
      index: i,          // native index — needed for tabs.highlight
      depth: depthOf(win, rec, depthMemo),
      flags,
      count:       descCount.get(rec.id) ?? subtreeSize(rec.id),
      title:       rec.title || rec.url,
      url:         rec.url,
      fav:         rec.favIconUrl,
      pid:         rec.parentId,
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// push channel — sidebar ports per window

const ports = new Map(); // winId -> Set<port>
const pushScheduled = new Set();

// The snapshot can carry extra UI-relevant meta (config knobs). Set by
// config.js to avoid a circular import.
let snapshotMetaProvider = null;
export function setSnapshotMetaProvider(fn) {
  snapshotMetaProvider = fn;
}

export function registerPort(port, winId) {
  let set = ports.get(winId);
  if (!set) ports.set(winId, set = new Set());
  set.add(port);
  port.onDisconnect.addListener(() => {
    set.delete(port);
    if (set.size === 0) ports.delete(winId);
  });
  push(winId, { immediate: true });
}

export function push(winId, { immediate = false } = {}) {
  const win = windows.get(winId);
  if (!win) return;
  win.version++;
  if (!immediate) {
    if (pushScheduled.has(winId)) return;
    pushScheduled.add(winId);
    setTimeout(() => {
      pushScheduled.delete(winId);
      flushPush(winId);
    }, 0);
    return;
  }
  flushPush(winId);
}

function flushPush(winId) {
  const win = windows.get(winId);
  const set = ports.get(winId);
  if (!win || !set || set.size === 0) return;
  const snapshot = {
    type:    'snapshot',
    version: win.version,
    rows:    flatten(win),
    meta:    snapshotMetaProvider ? snapshotMetaProvider() : {},
  };
  for (const port of set) {
    try { port.postMessage(snapshot); }
    catch (e) { set.delete(port); }
  }
}

export function pushAll() {
  for (const winId of windows.keys()) push(winId);
}

// ---------------------------------------------------------------------------
// mutations — every one ends by marking the window dirty (push is coalesced)

export function trackTab(nativeTab) {
  let win = windows.get(nativeTab.windowId);
  if (!win) windows.set(nativeTab.windowId, win = new Win(nativeTab.windowId));

  const existing = win.tabs.get(nativeTab.id);
  const rec = existing || recordFromNative(nativeTab);
  if (existing) Object.assign(rec, recordFromNative(nativeTab), {
    parentId:   rec.parentId,
    collapsed:  rec.collapsed,
    uid:        rec.uid,
    everActive: rec.everActive || nativeTab.active,
  });
  win.tabs.set(nativeTab.id, rec);

  if (!win.order.includes(nativeTab.id))
    insertIntoOrder(win, nativeTab.id, nativeTab.index);

  push(win.id);
  return rec;
}

export function untrackTab(winId, tabId) {
  const win = windows.get(winId);
  if (!win) return;
  const rec = win.tabs.get(tabId);
  win.tabs.delete(tabId);
  removeFromOrder(win, tabId);
  if (win.prevActiveId === tabId) win.prevActiveId = null;
  // children of a closed tab are promoted — never orphaned. Either all of
  // them take the removed tab's parent, or the first child inherits the
  // slot and adopts its siblings (depths don't change; only ownership does)
  if (rec) {
    const orphans = childrenOf(win, tabId);
    const heir = promoteFirstChild && orphans.length > 1 ? orphans[0] : null;
    for (const child of orphans)
      child.parentId = child === heir ? rec.parentId : (heir ? heir.id : rec.parentId);
    if (heir) heir.collapsed = false; // adopted siblings should be visible
  }
  push(winId);
}

export function moveInOrder(winId, tabId, _fromIndex, toIndex) {
  const win = windows.get(winId);
  if (!win) return;
  removeFromOrder(win, tabId);
  insertIntoOrder(win, tabId, toIndex);
  push(winId);
}

export function updateTab(nativeTab) {
  const win = windows.get(nativeTab.windowId);
  const rec = win && win.tabs.get(nativeTab.id);
  if (!rec) return;
  Object.assign(rec, {
    title:       nativeTab.title ?? rec.title,
    url:         nativeTab.url ?? rec.url,
    favIconUrl:  nativeTab.favIconUrl ?? rec.favIconUrl,
    status:      nativeTab.status ?? rec.status,
    pinned:      nativeTab.pinned ?? rec.pinned,
    discarded:   nativeTab.discarded ?? rec.discarded,
    audible:     nativeTab.audible ?? rec.audible,
    muted:       nativeTab.mutedInfo ? nativeTab.mutedInfo.muted : rec.muted,
  });
  push(rec.windowId);
}

export function setActive(winId, tabId, previousTabId) {
  const win = windows.get(winId);
  if (!win) return;
  let flipped = false;
  for (const rec of win.tabs.values()) {
    if (rec.id === tabId) { rec.active = true; rec.everActive = true; }
    else if (rec.active) { rec.active = false; win.prevActiveId = rec.id; flipped = true; }
  }
  // When no rec flipped (model out of sync, or the previously-active tab was
  // never tracked), the event's own previousTabId is the next best record.
  if (!flipped && previousTabId != null && previousTabId !== tabId && win.tabs.has(previousTabId))
    win.prevActiveId = previousTabId;
  push(winId);
}

export function setHighlighted(winId, tabIds) {
  const win = windows.get(winId);
  if (!win) return;
  const set = new Set(tabIds);
  for (const rec of win.tabs.values())
    rec.highlighted = set.has(rec.id);
  push(winId);
}
