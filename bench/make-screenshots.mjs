import { spawn } from 'node:child_process';
import http from 'node:http';
import { writeFileSync, mkdirSync } from 'node:fs';

// Drives a real Firefox + extension via geckodriver to capture AMO screenshots.
// The sidebar page (sidebar/sidebar.html) opened in a normal tab is a fully
// functional sidebar client — so a content-viewport screenshot IS the real UI.

const GD  = '/opt/homebrew/bin/geckodriver';
const FF  = '/Applications/Firefox.app/Contents/MacOS/firefox';
const XPI = '/Users/wow/code/fast-tree-tabs/web-ext-artifacts/fast_tree_tabs-0.2.1.zip';
const OUT = '/Users/wow/code/fast-tree-tabs/shots';
const PORT = 8462;

// pages: id -> [title, favicon letter, color]. Kids nest under parents via
// real openerTabId — the extension does the parenting, not us.
const PAGES = {
  'github':    ['fast-tree-tabs — GitHub',            'G', '#24292f'],
  'gh-issue':  ['New-tab placement · Issue #9',       '#', '#8250df'],
  'gh-pr':     ['One-pass flatten · PR #4',           'P', '#1f883d'],
  'mdn':       ['WebExtensions API · MDN',            'M', '#1b1b1b'],
  'mdn-tabs':  ['tabs.create() · MDN',                't', '#0085f2'],
  'mdn-side':  ['sidebar_action · MDN',               's', '#0085f2'],
  'hn':        ['Hacker News',                        'Y', '#ff6600'],
  'hn-ask':    ['Ask HN: Tabs or trees?',             'A', '#ff6600'],
  'hn-show':   ['Show HN: 1,400-line tab sidebar',    'S', '#ff6600'],
  'gmail':     ['Inbox (12) — Gmail',                 'M', '#d93025'],
  'yt':        ['YouTube',                            '▶', '#ff0000'],
  'reddit':    ['r/firefox — Reddit',                 'r', '#ff4500'],
};
// display order of roots (top->bottom); created in reverse because each
// opener-less tab lands right after the active tab (sibling-after-active)
const ROOTS = ['reddit', 'yt', 'gmail', 'hn', 'mdn', 'github'].reverse();
const KIDS  = {
  github: ['gh-pr', 'gh-issue'],   // create reverse: insertChildAt 'first'
  mdn:    ['mdn-side', 'mdn-tabs'],
  hn:     ['hn-show', 'hn-ask'],
};

const fav = (id) => {
  const [, l, c] = PAGES[id];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">` +
    `<rect width="16" height="16" rx="3" fill="${c}"/>` +
    `<text x="8" y="11.5" font-size="10" font-family="Helvetica,Arial" ` +
    `font-weight="bold" text-anchor="middle" fill="#fff">${l}</text></svg>`;
};

http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url.startsWith('/fav/')) {
    const id = url.slice(5);
    res.setHeader('Content-Type', 'image/svg+xml');
    return res.end(fav(id));
  }
  const p = PAGES[url.slice(1)];
  if (!p) { res.statusCode = 404; return res.end(); }
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><title>${p[0]}</title><link rel="icon" href="/fav/${url.slice(1)}"><h1>${p[0]}</h1>`);
}).listen(PORT);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const gd = spawn(GD, ['--port', '4444'], { stdio: ['ignore', 'ignore', 'inherit'] });
await sleep(1500);

const wd = async (m, p, b) => (await fetch(`http://127.0.0.1:4444${p}`, {
  method: m, headers: { 'Content-Type': 'application/json' },
  body: b && JSON.stringify(b),
})).json();

const { value: sess } = await wd('POST', '/session', {
  capabilities: { alwaysMatch: { 'moz:firefoxOptions': { binary: FF } } },
});
if (!sess || !sess.sessionId) {
  console.error('session create failed:', JSON.stringify(sess).slice(0, 500));
  gd.kill();
  process.exit(1);
}
const sid = sess.sessionId;
console.log('session', sid.slice(0, 8));

console.log('install ->', (await wd('POST', `/session/${sid}/moz/addon/install`,
  { path: XPI, temporary: true })).value);
await sleep(2000);

// privileged context: build the tree, find the sidebar URL
await wd('POST', `/session/${sid}/moz/context`, { context: 'chrome' });
const chromeExec = async (script, args = []) =>
  (await wd('POST', `/session/${sid}/execute/sync`, { script, args })).value;

const build = await chromeExec(`
  const spec = JSON.parse(arguments[0]);
  const gB = window.gBrowser;
  const tp = window.Services.scriptSecurityManager.getSystemPrincipal();
  const stash = window._ftt = { tabs: {} };
  for (const p of spec.roots)
    stash.tabs[p] = gB.addTab(spec.base + '/' + p, { triggeringPrincipal: tp });
  for (const [parent, kids] of Object.entries(spec.kids))
    for (const k of kids)
      stash.tabs[k] = gB.addTab(spec.base + '/' + k,
        { triggeringPrincipal: tp, openerTab: stash.tabs[parent] });
  let openerCount = 0;
  for (const el of gB.tabs) if (el.openerTab) openerCount++;
  let sidebar = null;
  try {
    const m = window.SidebarUI && SidebarUI._sidebars;
    for (const [id, def] of m)
      if (def.url && def.url.endsWith('sidebar/sidebar.html'))
        sidebar = { viewId: id, url: def.url };
  } catch (e) { sidebar = { err: String(e) }; }
  try { if (window.SidebarUI && SidebarUI.isOpen) SidebarUI.hide(); } catch (e) {}
  return { tabs: gB.tabs.length, openerCount, sidebar };
`, [JSON.stringify({ base: `http://127.0.0.1:${PORT}`, roots: ROOTS, kids: KIDS })]);
console.log('built:', JSON.stringify(build));
if (!build.sidebar || !build.sidebar.url)
  throw new Error('could not find sidebar url: ' + JSON.stringify(build));

// open the sidebar page as a normal tab and select it
await chromeExec(`
  const gB = window.gBrowser;
  const tp = window.Services.scriptSecurityManager.getSystemPrincipal();
  gB.selectedTab = gB.addTab(arguments[0], { triggeringPrincipal: tp });
`, [build.sidebar.url]);
await sleep(500);

// switch content context to that tab (it's the selected one)
const { value: handles } = await wd('GET', `/session/${sid}/window/handles`);
for (const h of handles) {
  await wd('POST', `/session/${sid}/window`, { handle: h });
  const u = (await wd('GET', `/session/${sid}/url`)).value;
  if (String(u).endsWith('sidebar/sidebar.html')) break;
}
await wd('POST', `/session/${sid}/moz/context`, { context: 'content' });
const exec = async (script, args = []) =>
  (await wd('POST', `/session/${sid}/execute/sync`, { script, args })).value;

// wait for the snapshot to render, name the tab, verify nesting
await exec(`document.title = 'Fast Tree Tabs'`);
let rows = 0, depthsOk = false;
for (let i = 0; i < 40 && (!depthsOk || rows < 14); i++) {
  await sleep(500);
  const r = await exec(`
    const rs = [...document.querySelectorAll('.row')];
    return { n: rs.length, deep: rs.filter(x => x.style.paddingLeft !== '4px' && x.style.paddingLeft !== '').length,
             labels: rs.map(x => x.querySelector('.label').textContent) };
  `);
  rows = r.n; depthsOk = r.deep >= 4;
  if (i === 8) console.log('labels so far:', JSON.stringify(r.labels));
}
console.log('rows:', rows, 'deep:', depthsOk);
if (!depthsOk) console.warn('WARNING: tree looks flat — openerTab may not have taken');

// collapse the Hacker News subtree via its real UI control
await exec(`
  const rs = [...document.querySelectorAll('.row')];
  const hn = rs.find(r => r.querySelector('.label').textContent.includes('Hacker News'));
  if (hn) hn.querySelector('.counter').click();
`);
await sleep(700);

mkdirSync(OUT, { recursive: true });
async function shot(name, w, h) {
  await wd('POST', `/session/${sid}/window/rect`, { x: 60, y: 60, width: w, height: h });
  await sleep(600);
  const { value: png } = await wd('GET', `/session/${sid}/screenshot`);
  writeFileSync(`${OUT}/${name}`, Buffer.from(png, 'base64'));
  console.log('wrote', name);
}

await shot('ftt-1-narrow.png', 460, 880);
await shot('ftt-2-wide.png', 1280, 840);

// optional in-context shot: real sidebar open, github tab active
const shown = await (async () => {
  await wd('POST', `/session/${sid}/moz/context`, { context: 'chrome' });
  return chromeExec(`
    try {
      window.SidebarUI.show(arguments[0]);
      window.gBrowser.selectedTab = window._ftt.tabs['github'];
      return window.SidebarUI.isOpen;
    } catch (e) { return String(e); }
  `, [build.sidebar.viewId]);
})();
console.log('sidebar shown:', shown);
await sleep(800);
const { value: rect } = await wd('GET', `/session/${sid}/window/rect`);
const { value: full } = await wd('GET', `/session/${sid}/screenshot`);
writeFileSync(`${OUT}/ftt-3-context.png`, Buffer.from(full, 'base64'));
console.log('wrote ftt-3-context.png (rect', JSON.stringify(rect), ')');

await wd('DELETE', `/session/${sid}`).catch(() => {});
gd.kill();
process.exit(0);
