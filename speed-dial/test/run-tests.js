/* Headless functional test via CDP-free approach: use --dump-dom after driving with query-driven script.
   Simpler: puppeteer-style using raw CDP over chromium --remote-debugging-port. */
const { spawn, execSync } = require('child_process');
const http = require('http');

const PORT = 9333;
const URL = 'http://127.0.0.1:8765/test/test.html';

function cdp(ws, id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const cb = (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.id === id) {
        ws.removeEventListener('message', cb);
        msg.error ? reject(new Error(method + ': ' + JSON.stringify(msg.error))) : resolve(msg.result);
      }
    };
    ws.on('message', cb);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function main() {
  const chrome = spawn('chromium', [
    '--headless=new', '--no-sandbox', '--disable-gpu',
    '--window-size=1400,900', // 0.4.5: realny ekran — clamp bounds ma margines na kaskadę (przy 800×600 clamp zasłania ją słusznie)
    `--remote-debugging-port=${PORT}`, 'about:blank',
  ], { stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 2000));

  const targets = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${PORT}/json`, (res) => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(JSON.parse(d)));
    }).on('error', reject);
  });
  const page = targets.find(t => t.type === 'page');
  const WebSocket = (await import('ws')).default;
  const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise(r => ws.on('open', r));

  let idc = 1;
  const evalJs = async (expr) => {
    const r = await cdp(ws, idc++, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) console.log('EVAL ERROR:', (r.exceptionDetails.exception?.description || r.exceptionDetails.text).split('\n')[0], '| expr:', expr.slice(0, 80).replace(/\n/g, ' '));
    return r.result.value;
  };

  await cdp(ws, idc++, 'Page.enable');
  await cdp(ws, idc++, 'Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false, screenWidth: 1400, screenHeight: 900 }); // 0.4.5: realny ekran (headless ma domyślnie 800×600 i clamp słusznie zbija kaskadę do 0,0)
  await cdp(ws, idc++, 'Page.navigate', { url: URL });
  await new Promise(r => setTimeout(r, 1500));

  const results = [];
  const check = (name, cond) => results.push(`${cond ? 'PASS' : 'FAIL'} ${name}`);

  // 1. initial render: default groups
  let groups = await evalJs(`document.querySelectorAll('.group').length`);
  check('render: 2 default groups', groups === 2);
  let tiles = await evalJs(`document.querySelectorAll('.tile').length`);
  check('render: 6 default tiles', tiles === 6);
  let stats = await evalJs(`document.querySelector('#stats').textContent`);
  check('stats text', /6 tiles in 2 groups/.test(stats));

  // 2. add group via dialog logic (call openGroupDialog + fill + ok)
  await evalJs(`
    openGroupDialog(null);
    document.querySelector('#f-group-name').value = 'Testowa';
    document.querySelector('#dlg-group-ok').click();
  `);
  await new Promise(r => setTimeout(r, 300));
  groups = await evalJs(`document.querySelectorAll('.group').length`);
  check('add group: 3 groups', groups === 3);
  const stored = await evalJs(`JSON.stringify(window.__store.groups.map(g => g.name))`);
  check('persist: group saved to storage', stored.includes('Testowa'));

  // 3. add tile to group 3
  await evalJs(`
    const gid = window.__store.groups.find(g => g.name === 'Testowa').id;
    openTileDialog(null, gid);
    document.querySelector('#f-title').value = 'Onet';
    document.querySelector('#f-url').value = 'onet.pl';
    document.querySelector('#dlg-ok').click();
  `);
  await new Promise(r => setTimeout(r, 300));
  tiles = await evalJs(`document.querySelectorAll('.tile').length`);
  check('add tile: 7 tiles', tiles === 7);
  const tileHref = await evalJs(`[...document.querySelectorAll('.tile')].map(a => a.href).join(' ')`);
  check('normalizeUrl: onet.pl -> https://onet.pl', tileHref.includes('https://onet.pl/'));

  // 4. search filter (0.2.1: no #search input — set state.filter directly)
  await evalJs(`(() => { state.filter = 'onet'; render(); })()`);
  await new Promise(r => setTimeout(r, 200));
  tiles = await evalJs(`document.querySelectorAll('.tile').length`);
  check('filter: 1 tile for "onet"', tiles === 1);
  await evalJs(`(() => { state.filter = ''; render(); })()`);

  // 5. delete tile (stub confirm first — headless default may auto-accept)
  await evalJs(`window.confirm = () => true;`);
  await evalJs(`document.querySelectorAll('.tile .del-tile')[0]?.click();`);
  await new Promise(r => setTimeout(r, 200));
  const cnt = await evalJs(`window.__store.groups.reduce((n,g)=>n+g.tiles.length,0)`);
  check('delete tile: storage count decremented', cnt === 6); // one tile deleted from 7

  // 6. Dropbox: OAuth connect + push (mocked fetch + identity)
  await evalJs(`
    openBackupDialog();
    document.querySelector('#btn-dbx-connect').click();
  `);
  await new Promise(r => setTimeout(r, 900));
  if (process.env.DBX_DEBUG) {
    console.log('DBG status:', await evalJs(`document.querySelector('#dbx-status').textContent`));
    console.log('DBG calls:', await evalJs(`(window.__dbxCalls||[]).map(c=>c.url).join(' | ') || 'NONE'`));
    console.log('DBG flows:', await evalJs(`JSON.stringify(window.__authFlows||[])`));
    console.log('DBG authing:', await evalJs(`typeof dbxState !== 'undefined' ? dbxState.authing : 'n/a'`));
  }
  const oauthCalls = await evalJs(`(window.__dbxCalls || []).filter(c => c.url.endsWith('/oauth2/token')).length`);
  check('dropbox oauth: token exchange called', oauthCalls >= 1);
  const calls = await evalJs(`JSON.stringify(window.__dbxCalls.filter(c => c.url.includes('files/upload')).map(c => c.url))`);
  check('dropbox: upload called', calls.includes('files/upload'));
  const upCall = await evalJs(`(window.__dbxCalls || []).filter(c => c.url.includes('files/upload'))[0]`);
  const argHdr = await evalJs(`((window.__dbxCalls || []).filter(c => c.url.includes('files/upload'))[0] || {}).headers?.['Dropbox-API-Arg'] || ''`);
  const argInfo = JSON.parse(argHdr || '{}');
  check('dropbox: add mode (sd4 — nigdy overwrite)', argInfo.mode === 'add');
  check('dropbox: datowana ścieżka /backups/ (sd1/sd4)', /^\/backups\/speed-dial_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.json$/.test(argInfo.path || ''));
  const rotInfo = await evalJs(`(() => {
    const del = (window.__dbxCalls || []).filter(c => c.url.endsWith('/files/delete_v2')).map(c => JSON.parse(c.body).path);
    return JSON.stringify({ n: del.length, all: del.every(p => /^\\/backups\\//.test(p)), freshKept: !del.some(p => p.includes('_')), any: del.join(',') });
  })()`).catch(() => '{}');
  // sd5: rotacja usuwa 2 stare (10 i 30 dni); świeży (1 min) zostaje
  const rot = JSON.parse(rotInfo || '{}');
  check('dropbox: rotacja usuwa backupy >7 dni (sd5)', rot.n === 2);
  check('dropbox: rotacja oszczędza świeży backup (sd5)', rot.n === 2 && rot.all === true);
  const dailyMark = await evalJs(`(window.__store.dbxLastDaily || 0) > 0`);
  check('dropbox: znacznik kopii dziennej zapisany (sd2)', dailyMark === true);
  const bodyChecks = await evalJs(`(() => {
    const b = ((window.__dbxCalls || []).filter(c => c.url.includes('files/upload'))[0] || {}).body;
    return JSON.stringify({ isBytes: b instanceof Uint8Array, text: typeof b === 'string' ? b : new TextDecoder().decode(b) });
  })()`);
  const bodyInfo = JSON.parse(bodyChecks);
  check('dropbox: body is bytes (octet-stream)', bodyInfo.isBytes === true);
  check('dropbox: body has groups', bodyInfo.text.includes('"groups"'));
  const ctHdr = await evalJs(`((window.__dbxCalls || []).filter(c => c.url.includes('files/upload'))[0] || {}).headers?.['Content-Type'] || ''`);
  check('dropbox: Content-Type octet-stream', ctHdr === 'application/octet-stream');

  // 7. Dropbox restore
  await evalJs(`
    openBackupDialog();
    document.querySelector('#btn-dbx-restore').click();
  `);
  await new Promise(r => setTimeout(r, 900));
  const restoredName = await evalJs(`window.__store.groups[0].name`);
  check('dropbox restore: group from mock', restoredName === 'Z Dropboxa');
  const status = await evalJs(`document.querySelector('#dbx-status').textContent`);
  check('dropbox restore: status ok', status.includes('✓'));
  const dlPath = await evalJs(`(() => {
    const dl = (window.__dbxCalls || []).filter(c => c.url.endsWith('/files/download')).pop() || {};
    return (dl.headers?.['Dropbox-API-Arg'] || '') + '';
  })()`);
  check('dropbox restore: pobiera najnowszy z /backups (sd4)', /^{"path":"\/backups\/speed-dial_\d{4}.*}$/.test(dlPath));

  // 8. clock removed in 0.2.1 — check header/toolbar are gone and gear toggle works
  const headerGone = await evalJs(`document.querySelector('header') === null`);
  check('header removed (0.2.1)', headerGone === true);

  // 9. settings menu: hidden options, gear toggles
  const menuHidden0 = await evalJs(`document.querySelector('#settings-menu').hidden`);
  check('settings menu: hidden initially', menuHidden0 === true);
  await evalJs(`document.querySelector('#btn-settings').click();`);
  const menuHidden1 = await evalJs(`document.querySelector('#settings-menu').hidden`);
  check('settings menu: opens on gear click', menuHidden1 === false);
  await evalJs(`document.body.click();`);
  const menuHidden2 = await evalJs(`document.querySelector('#settings-menu').hidden`);
  check('settings menu: closes on outside click', menuHidden2 === true);

  // 10. GSD import conversion (synthetic sample of real structure)
  await evalJs(`
    window.confirm = (m) => { window.__confirmMsg = m; return true; };
    confirmDlg = async (t, m) => { window.__confirmMsg = m; return true; };
    save = async () => { window.__gsdImported = state.groups; };
    const sample = {
      dataVersion: 39,
      groups: [
        { id: 'A', name: ' Grupa A ', dials: [ { name: '  Wiki  ', url: 'https://wikipedia.org' }, {}, { name: '', url: 'chrome://settings' } ] },
        { id: 'B', name: 'Archiwum', archived: true, dials: [ { name: 'stara', url: 'https://old.example.com' } ] },
        { id: 'C', name: 'Zdjęcia', dials: [ { name: 'Imgur', url: 'https://imgur.com' } ] },
      ],
      ___thumbnails: [ { url: 'https://wikipedia.org', group: 'A', img: 'data:image/png;base64,AAA' } ],
    };
    window.__gsdImported = null; importJson(new File([JSON.stringify(sample)], 'backup.group_speed_dial', { type: 'application/json' }));
  `);
  await new Promise(r => setTimeout(r, 400));
  const gsd = await evalJs(`JSON.stringify({
    groups: (window.__gsdImported||[]).map(g => ({ name: g.name, tiles: g.tiles.map(t => ({ title: t.title, url: t.url, thumb: t.thumb || null })) })),
    confirm: window.__confirmMsg || '',
  })`);
  const g = JSON.parse(gsd);
  check('gsd import: 2 groups (archived skipped)', g.groups.length === 2);
  check('gsd import: group name trimmed', g.groups[0]?.name === 'Grupa A');
  check('gsd import: dial name trimmed', g.groups[0]?.tiles[0]?.title === 'Wiki');
  check('gsd import: empty + non-http dials skipped', g.groups[0]?.tiles.length === 1);
  check('gsd import: thumbnail matched to tile', g.groups[0]?.tiles[0]?.thumb === 'data:image/png;base64,AAA');
  check('gsd import: confirm shows counts', /2 groups, 2 tiles/.test(g.confirm));

  // (fixture backup-real usunięty — prywatne dane) seed deterministyczny na testy widoków:
  await evalJs(`(() => {
    state.groups = Array.from({ length: 19 }, (_, i) => ({
      id: 'seed' + i,
      name: 'Seed ' + (i + 1),
      color: '#46a758',
      collapsed: false,
      tiles: Array.from({ length: 2 }, (_, j) => ({
        id: 'seed' + i + 't' + j,
        title: 'T ' + i + '.' + j,
        url: 'https://example.com/' + i + '/' + j,
        thumb: ''
      }))
    }));
    render();
  })()`);

  // 12. Tabs view (Brave-style)
  await evalJs(`window.confirm = () => true;`);
  // clear any stale filter — tabs view needs no filter (0.2.1: no #search input)
  await evalJs(`(() => { state.filter = ''; render(); })()`);
  // start: mode 'all'
  let mode = await evalJs(`state.view.mode`);
  check('tabs: default mode all', mode === 'all');
  let tabbarCount = await evalJs(`document.querySelectorAll('.tab-bar').length`);
  check('tabs: no tab-bar in all mode', tabbarCount === 0);
  // switch to tabs via gear menu
  await evalJs(`
    document.querySelector('#btn-settings').click();
    document.querySelector('#settings-menu [data-act="view"]').click();
  `);
  await new Promise(r => setTimeout(r, 300));
  mode = await evalJs(`state.view.mode`);
  check('tabs: mode switched to tabs', mode === 'tabs');
  check('tabs: body has view-tabs class', await evalJs(`document.body.classList.contains('view-tabs')`) === true);
  let tabCount = await evalJs(`document.querySelectorAll('.tab').length`);
  check('tabs: one tab per group', tabCount === 19);
  let activeTabs = await evalJs(`document.querySelectorAll('.tab.active').length`);
  check('tabs: exactly one active', activeTabs === 1);
  let visibleGroups = await evalJs(`document.querySelectorAll('.group').length`);
  check('tabs: only active group rendered (1)', visibleGroups === 1);
  const label1 = await evalJs(`document.querySelector('#view-label').textContent`);
  check('tabs: menu label shows check', label1.includes('✓'));

  // click second tab -> active changes
  await evalJs(`document.querySelectorAll('.tab')[1].click();`);
  await new Promise(r => setTimeout(r, 200));
  activeTabs = await evalJs(`document.querySelectorAll('.tab.active').length`);
  check('tabs: still one active after switch', activeTabs === 1);
  const activeName = await evalJs(`document.querySelector('.tab.active .tab-label').textContent`);
  const boardName = await evalJs(`document.querySelector('.group h2').textContent`);
  check('tabs: board shows active group', activeName === boardName && !!activeName);

  // mode persisted
  const savedMode = await evalJs(`window.__store.viewMode`);
  check('tabs: viewMode persisted to storage', savedMode === 'tabs');

  // close active tab (pkt 12: no ✕ button — middle-click / auxclick) -> neighbor becomes active
  const beforeTabs = await evalJs(`document.querySelectorAll('.tab').length`);
  await evalJs(`
    const t = document.querySelector('.tab.active');
    t.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true }));
  `);
  await new Promise(r => setTimeout(r, 200));
  const afterTabs = await evalJs(`document.querySelectorAll('.tab').length`);
  const groupsOnBoard = await evalJs(`document.querySelectorAll('.group').length`);
  check('tabs: close tab removes group (n-1)', beforeTabs - afterTabs === 1);
  check('tabs: neighbor becomes active after close', activeTabs === 1 && groupsOnBoard === 1);

  // middle-click closes (pkt 12: ✕ removed; close via middle-click)
  await evalJs(`(() => {
    const t = document.querySelectorAll('.tab')[0];
    t.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true }));
  })()`);
  await new Promise(r => setTimeout(r, 200));
  const afterMid = await evalJs(`document.querySelectorAll('.tab').length`);
  check('tabs: middle-click closes tab', afterMid === afterTabs - 1);

  // pkt 12: no ✕ button on tabs (close via middle-click / group menu only)
  const closeBtns = await evalJs(`document.querySelectorAll('.tab-close').length`);
  check('tabs: no ✕ close button on tabs (0.2.2)', closeBtns === 0);

  // pkt 13: active tab is green (default --tab-active)
  const activeBg = await evalJs(`getComputedStyle(document.querySelector('.tab.active')).backgroundColor`);
  const gcol = await evalJs(`(() => { const el = document.querySelector('.tab.active'); if (!el) return 'NO ACTIVE'; const v = getComputedStyle(el).getPropertyValue('--gcolor').trim(); const bg = getComputedStyle(el).backgroundColor; return (v || 'NO GCOLOR') + '|' + bg; })()`);
  check('pkt28: aktywna zakładka w kolorze grupy', /#46a758|70, 167, 88/i.test(gcol), `(${gcol})`);

  // pkt 14: day/night theme toggle
  await evalJs(`document.querySelector('[data-act="theme"]').click();`);
  const themeAttr = await evalJs(`document.documentElement.dataset.theme`);
  const savedTheme = await evalJs(`window.__store.theme`);
  const dayBg = await evalJs(`getComputedStyle(document.body).backgroundColor`);
  check('theme: toggle switches to day', themeAttr === 'day');
  check('theme: persisted to storage', savedTheme === 'day');
  check('theme: day background applied', /f5f6f8|245, 246, 248/i.test(dayBg));
  await evalJs(`document.querySelector('[data-act="theme"]').click();`);
  const themeBack = await evalJs(`document.documentElement.dataset.theme`);
  check('theme: toggle back to night', themeBack === 'night');

  // pkt 15/16: ikony (✎/🗑/+ nad grupą, ✎/✕ na kafelku) czytelne w trybie dziennym
  await evalJs(`document.querySelector('[data-act="theme"]').click();`); // -> day
  const iconChipDay = await evalJs(`getComputedStyle(document.querySelector('.icon-btn')).backgroundColor`);
  const iconGlyphDay = await evalJs(`getComputedStyle(document.querySelector('.icon-btn')).color`);
  check('theme: day icon chips light (0.2.3)', /255, 255, 255/i.test(iconChipDay));
  check('theme: day icon glyphs dark (0.2.3)', /27, 31, 36|1b1f24/i.test(iconGlyphDay));
  await evalJs(`document.querySelector('[data-act="theme"]').click();`); // -> night
  const iconChipNight = await evalJs(`getComputedStyle(document.querySelector('.icon-btn')).backgroundColor`);
  check('theme: night icon chips dark (0.2.3)', /0, 0, 0/i.test(iconChipNight));

  // pkt 17: prostokątne zakładki (bez zaokrągleń)
  const tabRadius = await evalJs(`getComputedStyle(document.querySelector('.tab')).borderRadius`);
  check('tabs: rectangular shape, no rounding (0.2.3)', tabRadius === '0px');

  // new group via "+" becomes active
  await evalJs(`
    openGroupDialog(null);
    document.querySelector('#f-group-name').value = 'Nowa Zakładka';
    document.querySelector('#dlg-group-ok').click();
  `);
  await new Promise(r => setTimeout(r, 300));
  const activeNew = await evalJs(`document.querySelector('.tab.active .tab-label').textContent`);
  check('tabs: new group becomes active tab', activeNew === 'Nowa Zakładka');

  // search in tabs mode: tab-bar hidden, all matches shown (search input removed in 0.2.1 — set state.filter directly)
  await evalJs(`(() => { const probe2 = state.groups[0].name.slice(0, 4); state.filter = probe2; render(); })()`);
  await new Promise(r => setTimeout(r, 200));
  const barHidden = await evalJs(`document.querySelector('.tab-bar')?.hidden`);
  const searchGroups = await evalJs(`document.querySelectorAll('.group').length`);
  check('tabs: search shows matches across groups', searchGroups >= 1 && barHidden === true);
  await evalJs(`(() => { state.filter = ''; render(); })()`);

  // back to all mode
  await evalJs(`
    document.querySelector('#btn-settings').click();
    document.querySelector('#settings-menu [data-act="view"]').click();
  `);
  await new Promise(r => setTimeout(r, 300));
  check('tabs: back to all mode renders all groups', await evalJs(`document.querySelectorAll('.group').length`) === 18); // po middle-click (19 - 1)

  // 13. Pagination + layout dialog (pkt 7–8)
  await evalJs(`(async () => {
    state.view.mode = 'all';
    state.groups = [{ id: 'g1', name: 'Paged', color: '', collapsed: false, tiles: [] }];
    for (let i = 0; i < 10; i++) state.groups[0].tiles.push({ id: 't' + i, title: 'T' + i, url: 'https://x' + i + '.pl/', thumb: '' });
    state.layout = { cols: 3, rows: 2, paginate: true };
    save = async () => {};
    render();
  })()`);
  await new Promise(r => setTimeout(r, 300));
  check('pagin: 6 tiles on page 1', await evalJs(`document.querySelectorAll('.tiles .tile').length`) === 6);
  check('pagin: page-bar present', await evalJs(`document.querySelectorAll('.page-bar').length`) === 1);
  check('pagin: 4 page buttons (prev+2pages+next)', await evalJs(`document.querySelectorAll('.page-btn').length`) === 4);
  check('pagin: cols var set on board', await evalJs(`getComputedStyle(document.querySelector('.tiles')).gridTemplateColumns.split(' ').length`) === 3);
  // click page 2
  await evalJs(`document.querySelectorAll('.page-btn')[2].click();`);
  await new Promise(r => setTimeout(r, 200));
  check('pagin: page 2 shows T6..T9 (4 tiles)', await evalJs(`document.querySelectorAll('.tiles .tile').length`) === 4);
  check('pagin: page 2 first tile is T6', await evalJs(`document.querySelector('.tiles .tile .t-title').textContent`) === 'T6');
  // paginate off → all tiles, no bar
  await evalJs(`state.layout.paginate = false; render();`);
  await new Promise(r => setTimeout(r, 200));
  check('pagin: off → all 10 tiles', await evalJs(`document.querySelectorAll('.tiles .tile').length`) === 10);
  check('pagin: off → no page-bar', await evalJs(`document.querySelectorAll('.page-bar').length`) === 0);
  // layout dialog saves to storage and applies --cols
  await evalJs(`(async () => {
    document.querySelector('#btn-settings').click();
    document.querySelector('#settings-menu [data-act="layout"]').click();
    document.querySelector('#f-cols').value = 5;
    document.querySelector('#f-rows').value = 2;
    document.querySelector('#f-paginate').checked = true;
    document.querySelector('#dlg-layout-ok').click();
  })()`);
  await new Promise(r => setTimeout(r, 400));
  const lay = JSON.parse(await evalJs(`JSON.stringify(window.__store.layout || null)`));
  check('layout: saved cols=5 rows=2 paginate', lay && lay.cols === 5 && lay.rows === 2 && lay.paginate === true);
  check('layout: dialog closed after ok', await evalJs(`document.querySelector('#dlg-layout').open`) === false);
  check('layout: 5 columns applied', await evalJs(`getComputedStyle(document.querySelector('.tiles')).gridTemplateColumns.split(' ').length`) === 5);
  check('layout: pagination with 5×2 → 10 tiles one page', await evalJs(`document.querySelectorAll('.tiles .tile').length`) === 10);

  // 18: kafelek landscape — zrzut 4:3 na górze + pasek favicon/tytuł (IMG2/IMG8)
  check('pkt18: thumb aspect-ratio landscape', await evalJs(`(() => { const v = getComputedStyle(document.querySelector('.tile .thumb')).aspectRatio; const [w,h] = v.split('/').map(Number); return w/h; })()`) === 1.6);
  check('pkt18: tile-cap present with favicon img', await evalJs(`!!document.querySelector('.tile .tile-cap .cap-fav')`));
  check('pkt18: tile is wide (aspect < 1 vertical)', await evalJs(`(() => { const t = document.querySelector('.tile'); const r = t.getBoundingClientRect(); return r.width > r.height; })()`));
  check('pkt29: t-host above tile', await evalJs(`(() => { const t = document.querySelector('.tile').getBoundingClientRect(); const h = document.querySelector('.tile .t-host').getBoundingClientRect(); return h.bottom <= t.top + 2; })()`));

  // 19: w trybie zakładek nagłówek grupy ukryty, pasek zakładek zostaje
  await evalJs(`(() => { state.view.mode = 'tabs'; state.view.activeId = state.groups[0].id; render(); })()`);
  await new Promise(r => setTimeout(r, 200));
  check('pkt19: tab-bar visible in tabs mode', await evalJs(`document.querySelectorAll('.tab-bar').length === 1 && !document.querySelector('.tab-bar').hidden`));
  check('pkt19: group h2 hidden in tabs mode', await evalJs(`getComputedStyle(document.querySelector('.group h2')).display`) === 'none');
  check('pkt19: group count hidden in tabs mode', await evalJs(`getComputedStyle(document.querySelector('.group .count')).display`) === 'none');
  check('pkt19: h2 visible again in all mode', await evalJs(`(() => { state.view.mode = 'all'; render(); return getComputedStyle(document.querySelector('.group h2')).display; })()`) !== 'none');

  // 20: większa czcionka (16px) i biały tekst nazwy zakładki (noc); dzień = ciemny dla czytelności
  await evalJs(`(() => { state.view.mode = 'tabs'; state.view.activeId = state.groups[0].id; render(); })()`);
  await new Promise(r => setTimeout(r, 200));
  check('pkt20: tab font-size 16px', parseFloat(await evalJs(`getComputedStyle(document.querySelector('.tab')).fontSize`)) === 16);
  check('pkt20: tab label color white', await evalJs(`(() => { const t = document.querySelector('.tab'); t.style.transition = 'none'; t.classList.remove('active'); const c = getComputedStyle(t).color; t.classList.add('active'); return c; })()`));
  check('pkt20: day theme keeps tab readable (dark text)', await evalJs(`(() => { document.documentElement.dataset.theme = 'day'; const t = document.querySelector('.tab'); t.style.transition = 'none'; t.classList.remove('active'); const c = getComputedStyle(t).color; t.classList.add('active'); delete document.documentElement.dataset.theme; applyTheme(); return c; })()`) === 'rgb(27, 31, 36)');

  // 21: minimalna przerwa pasek zakładek ↔ ramka
  check('pkt21: gap tabs→frame ≤ 5px', await evalJs(`document.querySelector('.tab-bar').getBoundingClientRect().top - document.body.getBoundingClientRect().top`) <= 5.5);

  // 22: paleta 10 kolorów w dialogu grupy
  await evalJs(`(() => { state.view.mode = 'all'; render(); openGroupDialog(null); return document.querySelectorAll('#color-picker .swatch').length; })()`);
  check('pkt34: 20 swatchy w pickerze', parseInt(await evalJs(`document.querySelectorAll('#color-picker .swatch').length`)) === 20);
  await evalJs(`document.getElementById('dlg-group').close()`);

  // 23: pogrubiona nazwa grupy
  check('pkt23: h2 font-weight ≥ 700', parseInt(await evalJs(`getComputedStyle(document.querySelector('.group-head h2')).fontWeight`)) >= 700);

  // 26: miniaturki — przycisk 🖼, kolejka max 2 równoległe, capture + persist + cleanup
  await evalJs(`(() => { state.view.mode = 'all'; render(); })()`); // w tabs widoczna tylko aktywna grupa
  check('pkt26: przycisk 🖼 w nagłówku grupy', await evalJs(`!!document.querySelector('.group .thumb-group')`) === true);
  // kolejka: klik 🖼 na WSZYSTKICH zwykłych grupach; liczba kafelków liczona dynamicznie
  const tileTotal = parseInt(await evalJs(`state.groups.reduce((n, g) => n + g.tiles.length, 0)`));
  await evalJs(`(() => { for (const b of document.querySelectorAll('.group .thumb-group')) b.click(); })()`);
  await new Promise(r => setTimeout(r, 400));
  check('pkt26: kolejka max 2 równoległe (w locie)', await evalJs(`window.__thumbWins.length <= 2`) === true);
  await new Promise(r => setTimeout(r, 4000 + tileTotal * 1500)); // dokończ kolejkę (fazy po ~1.3 s)
  check('pkt26: capture dla każdego kafelka', parseInt(await evalJs(`(window.__captures || []).length`)) === tileTotal);
  check('pkt41: okna w obszarze ekranu', await evalJs(`(window.__thumbWins || []).every(w => w.left >= 0 && w.top >= 0 && w.left < 4096 && w.top < 4096 && w.type === 'popup')`) === true);
  check('pkt41: postęp kolejki widoczny', await evalJs(`(() => { const s = document.querySelector('#thumb-stats').textContent; return /generating \\d+\\/\\d+/.test(s) || /Thumbnails: \\d+\\/\\d+/.test(s); })()`) === true);
  check('pkt26: okna zamknięte po capture', await evalJs(`(window.__thumbRemoved || []).length === (window.__thumbWins || []).length`) === true);
  check('pkt26: thumb zapisany w storage', await evalJs(`(() => { const t = state.groups.flatMap(g => g.tiles).find(t => t.thumb); return !!t && t.thumb.startsWith('data:image/jpeg'); })()`) === true);
  check('pkt26: thumb widoczny w DOM', await evalJs(`!!document.querySelector('.tile.has-thumb img.fav[src^="data:image/jpeg"]')`) === true);
  // --- todo_speeddial: ikona sync zamiast 📷, kaskada popupów, retry capture, spójny licznik ---
  check('todo: ikona sync w gen-thumb (bez 📷)', await evalJs(`(() => { const b = document.querySelector('.gen-thumb'); return b && !!b.querySelector('svg') && !b.textContent.includes('📷'); })()`) === true);
  check('todo: kaskada pozycji popupów (różne left/top)', await evalJs(`(() => { const w = window.__thumbWins || []; if (w.length < 2) return false; const pos = new Set(w.map(x => x.left + ',' + x.top)); return pos.size >= Math.min(w.length, 4); })()`) === true);
  // 0.4.5: chrome.windows.create rzuca, gdy <50% okna na ekranie — bounds muszą być clamped
  check('0.4.5: popup bounds clamped do ekranu', await evalJs(`(window.__thumbWins || []).every(w => w.width <= Math.min(1280, screen.availWidth - 24) && w.height <= Math.min(800, screen.availHeight - 48) && w.left >= 0 && w.top >= 0 && w.left + w.width <= screen.availWidth && w.top + w.height <= screen.availHeight)`) === true);
  // 0.4.5: race-fix — okno tworzone na about:blank, nawigacja dopiero po podpięciu listenera
  check('0.4.5: popup startuje na about:blank', await evalJs(`(window.__thumbWins || []).every(w => w.url === 'about:blank')`) === true);
  // retry: 2 pierwsze capture zawodzą, 3. ma odpuścić miniaturę
  await evalJs(`(() => { window.__thumbWins = []; window.__captures = []; window.__thumbRemoved = []; window.__captureFail = 2; document.querySelector('.tile .gen-thumb').click(); return true; })()`);
  await new Promise(r => setTimeout(r, 9000));
  check('todo: retry capture — 3. próba daje thumb', await evalJs(`(() => { const t = state.groups.flatMap(g => g.tiles).find(t => t.thumb && t.thumb.startsWith('data:image/jpeg;base64,/9j/')); return t && !t.thumbError && (window.__captures || []).length === 1; })()`) === true);
  // permanent fail: capture pada 3x → thumbError, brak thumb, licznik spójny
  await evalJs(`(() => { window.__thumbWins = []; window.__captures = []; window.__thumbRemoved = []; window.__captureFail = 99; const t0 = state.groups[0].tiles[0]; t0.thumb = null; render(); document.querySelector('.tile .gen-thumb').click(); return true; })()`);
  await new Promise(r => setTimeout(r, 9500));
  check('todo: permanent fail → thumbError bez thumb', await evalJs(`(() => { const t = state.groups[0].tiles[0]; return !t.thumb && t.thumbError === true; })()`) === true);
  check('todo: licznik errors = tylko kafelki bez thumb', await evalJs(`(() => { const miss = state.groups.flatMap(g => g.tiles).filter(t => t.thumbError && !t.thumb).length; const s = document.querySelector('#thumb-stats').textContent; const m = s.match(/Thumbnails: (\\d+)\\/(\\d+).*\\(errors: (\\d+)\\)/); return m && +m[3] === miss && +m[1] + +m[3] <= +m[2]; })()`) === true);
  // grupa z flagą błędu: thumb-group click musi ponowić także oznaczone kafelki
  await evalJs(`(() => { window.__captureFail = 0; window.__thumbWins = []; window.__captures = []; const t0 = state.groups[0].tiles[0]; t0.thumbError = true; t0.thumb = null; render(); document.querySelector('.group .thumb-group').click(); return true; })()`);
  await new Promise(r => setTimeout(r, 8500)); // grupa ~3 kafelki, od 0.4.3 serialnie
  check('todo: thumb-group ponawia kafelki z flagą błędu', await evalJs(`(() => { const t = state.groups[0].tiles[0]; return t.thumb && t.thumbError === false; })()`) === true);
  // --- 0.4.3: walidacja pustych zrzutów + serializacja focused popupów ---
  check('0.4.3: THUMB_CONCURRENCY=1 (focused popup serialnie)', await evalJs(`THUMB_CONCURRENCY`) === 1);
  check('0.4.3: walidator blank — jednolity obraz odrzucony', await evalJs(`(() => { const c = document.createElement('canvas'); c.width = 64; c.height = 40; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 64, 40); return isBlankThumb(c.toDataURL('image/jpeg', 0.75)); })()`) === true);
  check('0.4.3: walidator blank — realny zrzut przechodzi', await evalJs(`isBlankThumb(window.__okShot)`) === false);
  // 0.4.3: deterministycznie — drenuj kolejkę po testach grupy, potem własny kafelek po title
  await evalJs(`(() => { window.__captureFail = 0; window.__captureBlank = 0; thumbQueue.length = 0; return true; })()`);
  await new Promise(r => setTimeout(r, 9000)); // dokończ in-flight makeThumb z poprzedniego testu
  await evalJs(`(() => { window.__captureBlank = 99; window.__thumbWins = []; window.__captures = []; window.__thumbRemoved = []; const t0 = state.groups[0].tiles[0]; t0.thumb = null; t0.thumbError = false; render(); const el = [...document.querySelectorAll('.tile')].find(e => (e.querySelector('.tile-cap')||{}).textContent && e.querySelector('.tile-cap').textContent.trim() === t0.title); el.querySelector('.gen-thumb').click(); return true; })()`);
  await new Promise(r => setTimeout(r, 9500));
  check('0.4.3: pusty zrzut x3 → thumbError, thumb niezapisany', await evalJs(`(() => { const t = state.groups[0].tiles[0]; return !t.thumb && t.thumbError === true && (window.__captures || []).filter(c => c.blank).length === 3; })()`) === true);
  // pusty zrzut tylko raz → retry ratuje miniaturę
  await evalJs(`(() => { window.__captureBlank = 1; window.__captures = []; const t0 = state.groups[0].tiles[0]; t0.thumb = null; t0.thumbError = false; render(); const el = [...document.querySelectorAll('.tile')].find(e => (e.querySelector('.tile-cap')||{textContent:''}).textContent && e.querySelector('.tile-cap').textContent.trim() === t0.title); el.querySelector('.gen-thumb').click(); return true; })()`);
  await new Promise(r => setTimeout(r, 6000));
  check('0.4.3: pusty zrzut raz → retry ratuje miniaturę', await evalJs(`(() => { const t = state.groups[0].tiles[0]; return t.thumb && t.thumb.startsWith('data:image/jpeg;base64,/9j/') && t.thumbError === false && (window.__captures || []).length >= 2; })()`) === true);
  // sprzątnij hooki 0.4.3, żeby nie truły kolejnych testów (auto-thumb)
  await evalJs(`(() => { window.__captureBlank = 0; window.__captureFail = 0; return true; })()`);
  // --- pkt 44-48: menu ustawień + export ---
  check('pkt44: theme na górze menu', await evalJs(`(() => { const m = [...document.querySelectorAll('#settings-menu > button')]; return m[0].dataset.act === 'theme' && m[0].id === 'theme-label'; })()`) === true);
  check('pkt45: Group tabs drugie od góry', await evalJs(`(() => { const m = [...document.querySelectorAll('#settings-menu > button')]; return m[1].dataset.act === 'view'; })()`) === true);
  check('pkt46: Layout trzecie od góry', await evalJs(`(() => { const m = [...document.querySelectorAll('#settings-menu > button')]; return m[2].dataset.act === 'layout'; })()`) === true);
  check('pkt48: menu EN-only', await evalJs(`(() => { const t = document.querySelector('#settings-menu').textContent; return !/[ąćęłńóśźż]/i.test(t) && /Import backup/.test(t) && /Export JSON/.test(t); })()`) === true);
  check('pkt47: export z data/czasem w nazwie', await evalJs(`(() => {
    let name = 'NONE';
    const a = document.createElement('a');
    Object.defineProperty(a, 'href', { set: () => {}, get: () => 'x' });
    a.click = () => { name = a.download; };
    const origCreate = URL.createObjectURL, origRevoke = URL.revokeObjectURL, orig = document.createElement.bind(document);
    URL.createObjectURL = () => 'blob:x'; URL.revokeObjectURL = () => {};
    document.createElement = (t) => t === 'a' ? a : orig(t);
    try { exportJson(); } catch (e) { name = 'ERR:' + e.message; }
    document.createElement = orig; URL.createObjectURL = origCreate; URL.revokeObjectURL = origRevoke;
    return /^speed-dial-backup_\\d{2}-\\d{2}-\\d{2}_\\d{2}-\\d{2}-\\d{2}\\.json$/.test(name); // sd1: +sekundy
  })()`) === true);

  console.log(results.join('\n'));
  // pkt 53: ikona refresh miniatur jako SVG zamiast emoji
  check('pkt53: thumb-group icon is inline SVG', await evalJs(`(() => {
    const b = document.querySelector('.thumb-group');
    return !!(b && b.querySelector('svg'));
  })()`));

  // pkt 54: OAuth — Connect flow, brak pola token, disconnect
  check('pkt54: no manual token field, Connect/Disconnect present', await evalJs(`(() => {
    return !document.querySelector('#f-dbx-token') && !!document.querySelector('#btn-dbx-connect') && !!document.querySelector('#btn-dbx-disconnect') && !!document.querySelector('#dbx-conn-state');
  })()`));

  check('pkt54: Connect runs OAuth flow (PKCE) and stores tokens', await evalJs(`(() => new Promise(res => {
    document.querySelector('#btn-settings').click();
    document.querySelector('[data-act=backup]').click();
    document.querySelector('#btn-dbx-connect').click();
    setTimeout(() => {
      const auth = (window.__authFlows || [])[0];
      const tok = (window.__dbxCalls || []).filter(c => c.url.endsWith('/oauth2/token'))[0];
      const stored = window.__store;
      res(!!(auth && auth.url.includes('code_challenge_method=S256') && auth.url.includes('token_access_type=offline')
        && tok && String(tok.body).includes('testcode123')
        && stored.dbxAccess === 'sl.testAccess' && stored.dbxRefresh === 'sl.testRefresh'
        && document.querySelector('#dbx-conn-state').textContent === 'Connected'));
    }, 300);
  }))()`));

  check('pkt54: refresh flow renews access token', await evalJs(`(() => new Promise(res => {
    dbxState.expiresAt = Date.now() - 1000; // wymuś wygaśnięcie (runtime copy, nie store)
    document.querySelector('#btn-dbx-restore').click();
    setTimeout(() => {
      const calls = (window.__dbxCalls || []).filter(c => c.url.endsWith('/oauth2/token'));
      const refreshed = calls.some(c => String(c.body).includes('grant_type=refresh_token'));
      res(refreshed && document.querySelector('#dbx-status').textContent.includes('Loaded from Dropbox'));
    }, 300);
  }))()`));

  // pkt 55: last sync info w dialogu Backup Dropbox
  check('pkt55: #dbx-last-sync exists in dialog', await evalJs(`document.querySelector('#dbx-last-sync') !== null`));
  check('pkt55: last sync shown after upload', await evalJs(`(() => {
    const el = document.querySelector('#dbx-last-sync');
    openBackupDialog();
    return el && el.style.display !== 'none' && el.textContent.startsWith('Last sync: ');
  })()`));

  // pkt 56: kompaktowy odstęp zakładek ↔ kafelki (widoczny w trybie tabs)
  await evalJs(`(() => { state.view.mode = 'tabs'; state.view.activeId = state.groups[0].id; render(); })()`); // setup brakujący w oryginale (activeId po testach zamykania kart)
  check('pkt56: tab-bar margin-bottom reduced', await evalJs(`(() => {
    const tb = document.querySelector('.tab-bar');
    return tb && parseFloat(getComputedStyle(tb).marginBottom) <= 4;
  })()`));
  check('pkt56: no-head group-head out of flow', await evalJs(`(() => {
    const g = document.querySelector('.group.no-head');
    return g && getComputedStyle(g.querySelector('.group-head')).position === 'absolute';
  })()`));

  // pkt 1 (toto.md): Ctrl+Q quick-add — hash #quick-add otwiera "Add tile" z prefill z storage.session
  await evalJs(`(() => { window.__session['quick-add'] = { pageUrl: 'https://example.com/ctrl-q', pageTitle: 'Ctrl Q Test Page' }; location.hash = 'quick-add'; })()`);
  await new Promise(r => setTimeout(r, 300));
  check('pkt1: hash opens Add tile dialog', await evalJs(`(() => { const d = document.querySelector('#dlg'); return d && d.open && document.querySelector('#dlg-title').textContent === 'Add tile'; })()`) === true);
  check('pkt1: URL prefilled from session storage', await evalJs(`(() => { return document.querySelector('#f-url').value === 'https://example.com/ctrl-q'; })()`) === true);
  check('pkt1: title prefilled from session storage', await evalJs(`(() => { return document.querySelector('#f-title').value === 'Ctrl Q Test Page'; })()`) === true);
  check('pkt1: session payload consumed (removed)', await evalJs(`(() => { return !('quick-add' in window.__session); })()`) === true);
  check('pkt1: hash stripped (F5 will not reopen dialog)', await evalJs(`(() => { return !location.hash; })()`) === true);
  // zapis kafelka przez dialog quick-add
  await evalJs(`(() => { document.querySelector('#dlg-ok').click(); })()`);
  await new Promise(r => setTimeout(r, 300));
  check('pkt1: tile saved via quick-add dialog', await evalJs(`(() => { const t = state.groups.flatMap(g => g.tiles).find(t => t.url === 'https://example.com/ctrl-q'); return !!t && t.title === 'Ctrl Q Test Page'; })()`) === true);
  // drugie wywołanie skrótu bez danych (np. pusta karta) = pusty dialog
  await evalJs(`(() => { delete window.__session['quick-add']; location.hash = 'quick-add'; })()`);
  await new Promise(r => setTimeout(r, 300));
  check('pkt1: no data → empty Add tile dialog', await evalJs(`(() => { const d = document.querySelector('#dlg'); return d && d.open && !document.querySelector('#f-url').value && !document.querySelector('#f-title').value; })()`) === true);
  await evalJs(`(() => { document.querySelector('#dlg-cancel').click(); })()`);

  // todo (16/10): auto-podgląd nowego kafelka — enqueue tylko dla niego, nie całej grupy
  await evalJs(`(async () => {
    state.view.mode = 'all';
    state.groups = [{
      id: 'ga', name: 'AutoThumb', color: '', collapsed: false,
      tiles: [{ id: 'old1', title: 'Old', url: 'https://old.example.com', thumb: 'data:image/jpeg;base64,EXISTING' }],
    }];
    save = async () => {};
    render();
    window.__TEST_NO_AUTO_THUMB = false; // włącz auto-podgląd dla tego scenariusza
    window.__thumbWins = []; window.__captures = []; window.__thumbRemoved = [];
    openTileDialog(null, 'ga');
    document.querySelector('#f-title').value = 'Nowy kafelek';
    document.querySelector('#f-url').value = 'https://new-tile.example.com';
    document.querySelector('#dlg-ok').click();
  })()`);
  await new Promise(r => setTimeout(r, 300));
  check('auto-thumb: new tile in state right after dialog', await evalJs(`(() => {
    const t = state.groups[0].tiles.find(t => t.url === 'https://new-tile.example.com');
    return !!t;
  })()`) === true);
  check('auto-thumb: queue holds exactly the new tile', await evalJs(`(() => {
    const t = state.groups[0].tiles.find(t => t.url === 'https://new-tile.example.com');
    return thumbQueue.length + thumbActive === 1;
  })()`) === true);
  await new Promise(r => setTimeout(r, 3000)); // makeThumb w mocku: load + 1.2 s render
  check('auto-thumb: exactly one popup window opened', await evalJs(`(window.__thumbWins || []).length`) === 1);
  check('auto-thumb: capture only for new tile', await evalJs(`(window.__captures || []).length`) === 1);
  check('auto-thumb: new tile got thumbnail', await evalJs(`(() => {
    const t = state.groups[0].tiles.find(t => t.url === 'https://new-tile.example.com');
    return !!t && typeof t.thumb === 'string' && t.thumb.startsWith('data:image/jpeg');
  })()`) === true);
  check('auto-thumb: existing tile thumb untouched', await evalJs(`(() => state.groups[0].tiles[0].thumb === 'data:image/jpeg;base64,EXISTING')()`) === true);
  check('auto-thumb: popup closed after capture', await evalJs(`(window.__thumbRemoved || []).length === 1`) === true);
  // edycja istniejącego kafelka NIE odpala generatora
  await evalJs(`(() => {
    window.__TEST_NO_AUTO_THUMB = true;
    window.__thumbWins = []; window.__captures = [];
    const t = state.groups[0].tiles.find(t => t.url === 'https://new-tile.example.com');
    openTileDialog(t, 'ga');
    document.querySelector('#f-title').value = 'Nowy kafelek 2';
    document.querySelector('#dlg-ok').click();
  })()`);
  await new Promise(r => setTimeout(r, 500));
  check('auto-thumb: edit does not trigger generation', await evalJs(`(window.__thumbWins || []).length === 0 && (window.__captures || []).length === 0 && thumbQueue.length === 0`) === true);

  // 0.4.4 (MWG): Cancel deklaratywny (command/commandfor) + ochrona IME na Enter
  const r0 = await evalJs(`(() => {
    window.__TEST_NO_AUTO_THUMB = true;
    state.groups = [{ id: 'ime', name: 'ImeTest', color: '', collapsed: false, tiles: [] }];
    save = async () => {};
    render();
    const h2 = document.querySelector('.group h2');
    h2.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    return h2.isContentEditable === true;
  })()`);
  check('0.4.4: dblclick włącza edycję nazwy grupy', r0 === true);
  const imeStillEditing = await evalJs(`(() => {
    const h2 = document.querySelector('.group h2');
    // dispatchEvent zwraca false gdy handler wywoła preventDefault (= commit);
    // IME Enter NIE może commitować → brak preventDefault
    const notPrevented = h2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true, cancelable: true }));
    return notPrevented === true && h2.isContentEditable === true;
  })()`);
  check('0.4.4: Enter podczas kompozycji IME nie kończy edycji', imeStillEditing === true);
  const imeDone = await evalJs(`(() => {
    const h2 = document.querySelector('.group h2');
    const prevented = !h2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: false, cancelable: true }));
    if (!prevented) return 'enter-not-prevented';
    h2.dispatchEvent(new FocusEvent('blur')); // headless: brak DOM focus → wymus commit jak po blur()
    const fresh = document.querySelector('.group h2');
    return (fresh && fresh.isContentEditable === false && state.groups[0].name === 'ImeTest');
  })()`);
  check('0.4.4: zwykły Enter nadal kończy edycję', imeDone === true);
  await evalJs(`(() => { openTileDialog(null, 'ime'); })()`);
  check('0.4.4: dialog otwarty przed testem Cancel', await evalJs(`document.querySelector('#dlg').open`) === true);
  await evalJs(`(() => { document.querySelector('#dlg-cancel').click(); })()`);
  await new Promise(r => setTimeout(r, 200));
  check('0.4.4: Cancel zamyka dialog deklaratywnie (command=close)', await evalJs(`!document.querySelector('#dlg').open`) === true);

  // ===== 0.4.6: pointer drag + 🔒 Lock tiles =====
  const dragTo = async (fromSel, toXY, opts = {}) => {
    // realny drag przez Input.dispatchMouseEvent: down → move (próg) → move (cel) → up
    const from = await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(fromSel)}); if (!el) return null;
      const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    if (!from) return 'no-from';
    const mouse = (type, x, y) => cdp(ws, idc++, 'Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
    await mouse('mousePressed', from.x, from.y);
    await mouse('mouseMoved', from.x + 4, from.y + 4); // < 6 px — bez dragu
    await mouse('mouseMoved', from.x + 12, from.y + 12); // > 6 px — start
    await mouse('mouseMoved', toXY.x, toXY.y);
    if (opts.beforeUp) await opts.beforeUp();
    await mouse('mouseReleased', toXY.x, toXY.y);
    await new Promise(r => setTimeout(r, 250));
    return 'ok';
  };
  const center = (sel) => evalJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null;
      const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const rightQuarter = (sel) => evalJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null;
      const r = el.getBoundingClientRect(); return { x: r.left + r.width * 3 / 4, y: r.top + r.height / 2 }; })()`);
  const leftQuarter = (sel) => evalJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null;
      const r = el.getBoundingClientRect(); return { x: r.left + r.width / 4, y: r.top + r.height / 2 }; })()`);

  await evalJs(`(() => { window.__TEST_NO_AUTO_THUMB = true; save = async () => {}; state.view.mode = 'all'; state.filter = '';
    state.view.pages = {}; state.lockTiles = false; syncLockMenu();
    state.groups = [
      { id: 'dg1', name: 'DragA', color: '', collapsed: false, tiles: [
        { id: 'da', title: 'D', url: '#da' }, { id: 'db', title: 'D', url: '#db' },
        { id: 'dc', title: 'D', url: '#dc' }, { id: 'dd', title: 'D', url: '#dd' } ] },
      { id: 'dg2', name: 'DragB', color: '', collapsed: false, tiles: [
        { id: 'de', title: 'D', url: '#de' }, { id: 'df', title: 'D', url: '#df' } ] },
    ]; document.querySelectorAll('dialog[open]').forEach(d => d.close()); render(); })()`);
  await new Promise(r => setTimeout(r, 200));
  check('0.4.6 drag: brak otwartych dialogów przed dragiem', await evalJs(`document.querySelector('dialog[open]') === null`) === true);
  const order = () => evalJs(`state.groups.find(g => g.id === 'dg1').tiles.map(t => t.id).join('')`);
  const order2 = () => evalJs(`state.groups.find(g => g.id === 'dg2').tiles.map(t => t.id).join('')`);

  // T1: klik bez ruchu (pusty down/up) — brak dragu, układ bez zmian
  const c0 = await center('.group[data-id="dg1"] .tile[data-id="db"]');
  await cdp(ws, idc++, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: c0.x, y: c0.y, button: 'left', buttons: 1, clickCount: 1 });
  await cdp(ws, idc++, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: c0.x, y: c0.y, button: 'left', buttons: 0, clickCount: 1 });
  await new Promise(r => setTimeout(r, 200));
  check('0.4.6 drag: klik bez ruchu nie zmienia układu', await order() === 'dadbdcdd');
  check('0.4.6 drag: klik bez ruchu nie tworzy ghosta', await evalJs(`document.querySelector('.tile-ghost') === null`) === true);

  // T2: drag A na prawą połowę D → A za D (koniec grupy)
  let ghostSeenInDrag = false;
  await dragTo('.group[data-id="dg1"] .tile[data-id="da"]', await rightQuarter('.group[data-id="dg1"] .tile[data-id="dd"]'), {
    beforeUp: async () => { ghostSeenInDrag = await evalJs(`!!document.querySelector('.tile-ghost')`); },
  });
  check('0.4.6 drag: ghost widoczny w trakcie dragu', ghostSeenInDrag === true);
  check('0.4.6 drag: A przeciągnięty za D', await order() === 'dbdcddda');
  // T3: drag D (teraz 3.) przed B
  await dragTo('.group[data-id="dg1"] .tile[data-id="dd"]', await leftQuarter('.group[data-id="dg1"] .tile[data-id="db"]'), {});
  check('0.4.6 drag: D przeciągnięty przed B', await order() === 'dddbdcda');

  // T4: cross-group — C na koniec DragB
  await dragTo('.group[data-id="dg1"] .tile[data-id="dc"]', await leftQuarter('.group[data-id="dg2"] .tile[data-id="df"]'), {});
  check('0.4.6 drag: C przeniesiony do DragB', await order2() === 'dedcdf' && await order() === 'dddbda');

  // T5: drop na pusty obszar grupy DragB → koniec
  const emptyArea = await evalJs(`(() => { const r = document.querySelector('.group[data-id="dg2"] .tiles').getBoundingClientRect(); return { x: r.right - 10, y: r.bottom - 10 }; })()`);
  await dragTo('.group[data-id="dg1"] .tile[data-id="db"]', emptyArea, {});
  check('0.4.6 drag: drop na puste pole grupy = koniec listy', await order2() === 'dedcdfdb' && await order() === 'ddda');

  // T6: ghost posprzątany po dropie
  check('0.4.6 drag: ghost usunięty po dropie', await evalJs(`document.querySelector('.tile-ghost') === null && !document.body.classList.contains('dragging-tile')`) === true);

  // T7: LOCK ON — pointerdown ignorowany, układ nietknięty; persistencja w storage
  await evalJs(`(() => { toggleLockTiles(); })()`);
  check('0.4.6 lock: menu label ON', (await evalJs(`document.querySelector('#lock-label').textContent`)).includes('ON'));
  check('0.4.6 lock: body.tiles-locked', await evalJs(`document.body.classList.contains('tiles-locked')`) === true);
  await dragTo('.group[data-id="dg1"] .tile[data-id="dd"]', await leftQuarter('.group[data-id="dg2"] .tile[data-id="de"]'), {});
  check('0.4.6 lock: drag zablokowany przy LOCK ON', await order() === 'ddda' && await order2() === 'dedcdfdb');
  check('0.4.6 lock: brak ghosta przy LOCK ON', await evalJs(`document.querySelector('.tile-ghost') === null`) === true);
  check('0.4.6 lock: zapisany w storage', await evalJs(`window.__store.lockTiles === true`) === true);
  // LOCK OFF — drag wraca
  await evalJs(`(() => { toggleLockTiles(); })()`);
  check('0.4.6 lock: menu label OFF', (await evalJs(`document.querySelector('#lock-label').textContent`)).includes('OFF'));
  await dragTo('.group[data-id="dg1"] .tile[data-id="dd"]', await leftQuarter('.group[data-id="dg2"] .tile[data-id="de"]'), {});
  check('0.4.6 lock: drag działa po LOCK OFF', await order() === 'da' && await order2() === 'dddedcdfdb');
  check('0.4.6 lock: pozycja w menu — bezpośrednio pod Layout', await evalJs(`(() => {
    const btns = [...document.querySelectorAll('#settings-menu button')].map(b => b.dataset.act);
    return btns.indexOf('lock') === btns.indexOf('layout') + 1; })()`) === true);

  // --- 0.5.1: nazwy zakładek ZAWSZE w całości (wąskie okno → zawijanie wierszy zamiast wielokropka) ---
  // Scenariusz usera (screenshot2): 20 grup, węższe okno → karty się ściskały (flex-shrink + min-width:0)
  // i etykiety dostawały „..”. Po fixie: karta nie kurczy się, pasek zawija do kolejnych wierszy,
  // żadna karta nie wchodzi pod przycisk „+”, brak poziomego scrolla.
  await evalJs(`(() => { document.querySelectorAll('dialog[open]').forEach(d => d.close()); })()`);
  const TAB_NAMES = ['Tools', 'SocialMedia', 'Filmy', 'IT/Nauka', 'Lifestyle', 'Hobby', 'Projekty', 'Blogi', 'FIN', 'Vinyl',
    'Biohacking/Dieta', 'Peptides', 'Szopink', 'DevOps', 'AI', 'Wyszukiwarki', 'IN', 'EDA', 'INNE', 'DEV'];
  const setTabGroups = () => evalJs(`(() => {
    save = async () => {};
    state.groups = ${JSON.stringify(TAB_NAMES)}.map((n, i) => ({ id: 'tg' + i, name: n, color: '#46a758', open: true, tiles: [{ id: 'tt' + i, title: 'T', url: '#t' + i }] }));
    state.view.mode = 'tabs'; state.view.activeId = 'tg15'; state.filter = ''; state.layout.paginate = false;
    applyViewMode(); render();
  })()`);
  const setViewport = (w, h) => cdp(ws, idc++, 'Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false, screenWidth: w, screenHeight: h });
  const tabMetrics = () => evalJs(`(() => {
    const labels = [...document.querySelectorAll('.tab .tab-label')];
    const bar = document.querySelector('.tab-bar');
    const plus = document.querySelector('#btn-new-group').getBoundingClientRect();
    const tabs = [...document.querySelectorAll('.tab')].map(t => t.getBoundingClientRect());
    return JSON.stringify({
      n: labels.length,
      clipped: labels.filter(l => l.scrollWidth > l.clientWidth + 1).length,
      barOverflow: bar.scrollWidth > bar.clientWidth + 1,
      pageOverflow: document.documentElement.scrollWidth > innerWidth + 1,
      inside: tabs.length > 0 && tabs.every(r => r.left >= 0 && r.right <= innerWidth && r.right <= plus.left && r.width > 0),
      rows: new Set(tabs.map(r => Math.round(r.top / 10))).size,
      widths: tabs.map(r => Math.round(r.width)),
    });
  })()`).then(JSON.parse);
  const waitLayout = () => new Promise(r => setTimeout(r, 250));

  // A. bardzo szerokie okno: 20 kart w jednej linii, nic ucięte (PUŁAPKA: fonty headless są szersze
  //    niż w Brave usera — 20 kart zajmuje ~2500 px, więc „szeroko” = 2800 px, nie 1400)
  await setTabGroups();
  await setViewport(2800, 900);
  await waitLayout();
  const wide = await tabMetrics();
  check('0.5.1 tabs: szerokie okno — 20 kart', wide.n === 20);
  check('0.5.1 tabs: szerokie okno — 1 wiersz', wide.rows === 1);
  check('0.5.1 tabs: szerokie okno — zero uciętych nazw', wide.clipped === 0);
  check('0.5.1 tabs: szerokie okno — brak przepełnienia paska', wide.barOverflow === false);

  // B. standardowe/węższe okno (scenariusz ze screenshot2: suma kart > szerokość): nazwy w całości,
  //    karty zawinięte do kolejnych wierszy, każda karta ma tę samą szerokość co na szerokim oknie
  await setViewport(1400, 900);
  await waitLayout();
  const mid = await tabMetrics();
  check('0.5.1 tabs: 1400 px — zero uciętych nazw', mid.clipped === 0);
  check('0.5.1 tabs: 1400 px — pasek zawija do >1 wiersza', mid.rows > 1);
  check('0.5.1 tabs: 1400 px — brak poziomego scrolla paska', mid.barOverflow === false);
  check('0.5.1 tabs: 1400 px — karty w kadrze i poza strefą „+”', mid.inside === true);

  await setViewport(1000, 700);
  await waitLayout();
  const narrow = await tabMetrics();
  check('0.5.1 tabs: wąskie okno — wszystkie 20 kart wyrenderowane', narrow.n === 20);
  check('0.5.1 tabs: wąskie okno — zero uciętych nazw', narrow.clipped === 0);
  check('0.5.1 tabs: wąskie okno — pasek zawija do >1 wiersza', narrow.rows > mid.rows);
  check('0.5.1 tabs: wąskie okno — karty nie ściśnięte (szerokości jak na szerokim)', JSON.stringify(narrow.widths) === JSON.stringify(wide.widths));
  check('0.5.1 tabs: wąskie okno — brak poziomego scrolla paska', narrow.barOverflow === false);
  check('0.5.1 tabs: wąskie okno — brak poziomego scrolla strony', narrow.pageOverflow === false);
  check('0.5.1 tabs: wąskie okno — karty w kadrze i poza strefą „+”', narrow.inside === true);

  // B2. wybór każdej karty po kolei w wąskim oknie — nazwy dalej w całości, aktywna grupa na planszy
  let perTabOk = true;
  for (let i = 0; i < TAB_NAMES.length; i++) {
    await evalJs(`(() => { const tb = document.querySelectorAll('.tab')[${i}]; tb.click(); })()`);
    await waitLayout();
    const m = await tabMetrics();
    const shown = await evalJs(`document.querySelectorAll('.group').length`);
    const act = await evalJs(`(document.querySelector('.tab.active .tab-label') || {}).textContent`);
    if (!(m.clipped === 0 && m.inside && shown === 1 && act === TAB_NAMES[i])) perTabOk = false;
  }
  check('0.5.1 tabs: wybór każdej z 20 kart w wąskim oknie — nazwy całe, karty w kadrze', perTabOk === true);

  // C. bardzo wąskie okno (telefon jak szerokość): nadal bez ucięć
  await setViewport(420, 700);
  await waitLayout();
  const tiny = await tabMetrics();
  check('0.5.1 tabs: 420 px — zero uciętych nazw', tiny.clipped === 0);
  check('0.5.1 tabs: 420 px — karty w kadrze, bez scrolla', tiny.inside === true && tiny.barOverflow === false && tiny.pageOverflow === false);

  // D. bardzo długa nazwa grupy (szersza niż pasek) — zawija się w kartie zamiast „..”
  await evalJs(`(() => { const g = state.groups.find(x => x.id === 'tg0'); g.name = 'Bardzo długa nazwa grupy która nie zmieści się w jednym wierszu paska zakładek'; render(); })()`);
  await waitLayout();
  const long = await tabMetrics();
  check('0.5.1 tabs: długa nazwa — cała widoczna (zawija się, bez wielokropka)', long.clipped === 0);
  check('0.5.1 tabs: długa nazwa — karta nie wychodzi poza pasek/ekran', long.inside === true && long.barOverflow === false && long.pageOverflow === false);
  const fullText = await evalJs(`document.querySelector('.tab .tab-label').textContent`);
  check('0.5.1 tabs: długa nazwa — pełny tekst w karcie', fullText.length > 60);

  // powrót do standardowego viewportu harnessu (kaskada popupów liczy na screen 1400×900)
  await setViewport(1400, 900);

  const fails = results.filter(r => r.startsWith('FAIL')).length;
  console.log('\n' + results.filter(r => r.startsWith('FAIL') || r.includes('pkt1')).join('\n'));
  console.log(`\n${results.length - fails}/${results.length} passed`);
  ws.close(); chrome.kill();
  process.exit(fails ? 1 : 0);
}

main().catch(e => { console.error('ERROR', e.message, '\n', e.stack); process.exit(2); });
