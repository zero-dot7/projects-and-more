/* Group Speed Dial — local-only new tab dial. Manifest V3, no remote code. */
'use strict';

const DEFAULTS = {
  groups: [
    { id: 'g1', name: 'Codzienne', color: 'var(--accent)', open: true, tiles: [
      { id: 't1', title: 'Gmail', url: 'https://mail.google.com' },
      { id: 't2', title: 'YouTube', url: 'https://youtube.com' },
      { id: 't3', title: 'X', url: 'https://x.com' },
      { id: 't4', title: 'GitHub', url: 'https://github.com' },
    ]},
    { id: 'g2', name: 'Dev', color: '#00a2c7', open: true, tiles: [
      { id: 't5', title: 'Wikipedia', url: 'https://www.wikipedia.org/' },
      { id: 't6', title: 'MDN', url: 'https://developer.mozilla.org' },
    ]},
  ],
};

const LAYOUT_DEFAULTS = { cols: 6, rows: 4, paginate: true };

const state = {
  groups: [],
  filter: '',
  view: { mode: 'all', activeId: null, pages: {} },
  layout: { ...LAYOUT_DEFAULTS },
  lockTiles: false, // 🔒 LOCK ON: brak przestawiania kafelków (ochrona przed bałaganem / przypadkowym usunięciem)
};
const uid = () => (crypto.randomUUID ? crypto.randomUUID().slice(0, 8) : Math.random().toString(36).slice(2, 10));
const $ = (s) => document.querySelector(s);

const board = $('#board');
const tplGroup = $('#tpl-group');
const tplTile = $('#tpl-tile');

/* ---------- storage ---------- */

async function load() {
  const data = await chrome.storage.local.get(['groups', 'viewMode', 'layout', 'theme', 'lockTiles']);
  state.groups = Array.isArray(data.groups) && data.groups.length
    ? data.groups
    : structuredClone(DEFAULTS.groups);
  if (!data.groups || !data.groups.length) await save();
  state.view.mode = data.viewMode === 'tabs' ? 'tabs' : 'all';
  if (state.view.mode === 'tabs' && !state.groups.some(g => g.id === state.view.activeId)) {
    state.view.activeId = state.groups[0]?.id ?? null;
  }
  if (data.layout && typeof data.layout === 'object') {
    state.layout = {
      cols: clampInt(data.layout.cols, 1, 12, LAYOUT_DEFAULTS.cols),
      rows: clampInt(data.layout.rows, 1, 8, LAYOUT_DEFAULTS.rows),
      paginate: data.layout.paginate !== false,
    };
  }
  state.theme = data.theme === 'day' ? 'day' : 'night';
  state.lockTiles = data.lockTiles === true;
  applyTheme();
}

function clampInt(v, min, max, dflt) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
}

async function saveLayout() {
  await chrome.storage.local.set({ layout: state.layout });
}

async function saveLock() {
  await chrome.storage.local.set({ lockTiles: state.lockTiles });
}

async function save() {
  await chrome.storage.local.set({ groups: state.groups });
  dbxMaybeAutoBackup();
}

async function saveViewMode() {
  await chrome.storage.local.set({ viewMode: state.view.mode });
}

/* ---------- pkt 26: generator miniatur (kolejka, max 2 równoległe) ---------- */

const thumbQueue = []; // [{tile, groupId}]
let thumbActive = 0;
let thumbWinSeq = 0; // kaskada pozycji popupów
// 0.4.3: serializacja — focused popup (Fix 1) musi być jedyny w locie; przy 2 równoległych
// drugi chrome.windows.create({focused:true}) zabiera fokus pierwszemu, ten przestaje być
// malowany i captureVisibleTab zawodzi. Kolejka leci sekwencyjnie.
const THUMB_CONCURRENCY = 1;

function enqueueThumbs(tiles, groupId) {
  for (const t of tiles) {
    if (thumbQueue.some(q => q.tile.id === t.id)) continue; // bez duplikatów
    thumbQueue.push({ tile: t, groupId });
  }
  pumpThumbs();
}

function pumpThumbs() {
  while (thumbActive < THUMB_CONCURRENCY && thumbQueue.length) {
    const job = thumbQueue.shift();
    thumbActive++;
    makeThumb(job.tile, job.groupId)
      .catch(() => {}) // błąd = zostaje favicon, kolejka leci dalej
      .finally(() => { thumbActive--; pumpThumbs(); });
  }
}

function findTile(id) {
  for (const g of state.groups) {
    const t = g.tiles.find(t => t.id === id);
    if (t) return t;
  }
  return null;
}

// 0.4.3: detekcja „pustego" zrzutu — próbka 64x40, odchylenie standardowe luminancji
// + liczba wyraźnych kolorów (kwantyzacja >>4 wobec szumu jpeg). Niedekodowalny dataUrl
// = pusty (fail-safe). Realny zrzut strony ma tekst/grafikę => std >> 2.
function isBlankThumb(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const cv = document.createElement('canvas');
        cv.width = 64; cv.height = 40;
        const cx = cv.getContext('2d', { willReadFrequently: true });
        cx.drawImage(img, 0, 0, 64, 40);
        const d = cx.getImageData(0, 0, 64, 40).data;
        const px = d.length / 4;
        let sum = 0, sumSq = 0;
        const colors = new Set();
        for (let i = 0; i < d.length; i += 4) {
          const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          sum += lum; sumSq += lum * lum;
          colors.add(((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4));
        }
        const mean = sum / px;
        const std = Math.sqrt(Math.max(0, sumSq / px - mean * mean));
        resolve(std < 2 && colors.size <= 2);
      } catch (e) { resolve(true); }
    };
    img.onerror = () => resolve(true);
    img.src = dataUrl;
  });
}

async function makeThumb(tile, groupId) {
  if (!/^https?:/.test(tile.url)) throw new Error('not http(s)');
  // pkt 49: popup w lewym górnym rogu 1280x800. Chrome maluje tylko okna w obszarze ekranu,
  // captureVisibleTab wymaga wymalowanego okna.
  // focused:true (Fix 1): tylko sfokusowane okno jest wiarygodnie malowane — koszt: capture
  // kradnie fokus, dlatego THUMB_CONCURRENCY=1; kaskada pozycji zostaje na wypadek >1 w locie.
  const n = thumbWinSeq++;
  // Fix (0.4.5): Chrome odrzuca windows.create, gdy <50% okna leży na ekranie
  // („Bounds must be at least 50% within visible screen space”) — na laptopach
  // ze skalowaniem efektywny ekran bywa < 1280×800 i KAŻDY popup rzucał błąd.
  // Clamp do dostępnego obszaru ekranu (newtab zna screen.* okna, na którym jest).
  const availW = Math.max(320, (screen.availWidth || 1280) - 24);
  const availH = Math.max(240, (screen.availHeight || 800) - 48);
  const width = Math.min(1280, availW);
  const height = Math.min(800, availH);
  // Fix (0.4.5): race — listener onUpdated podpięty PO create gubił szybkie load-y
  // (okno już „complete” → czekaliśmy pełne 20 s timeoutu). Otwieramy about:blank,
  // podpinamy listener, dopiero potem nawigujemy na docelowy URL.
  const win = await chrome.windows.create({
    url: 'about:blank',
    type: 'popup',
    left: Math.min(48 * (n % 8), availW - width),
    top: Math.min(40 * (n % 5), availH - height),
    width,
    height,
    focused: true, // Fix 1: focused window for reliable captureVisibleTab
  });
  const tab = win.tabs?.[0];
  if (!tab?.id) { await chrome.windows.remove(win.id); throw new Error('no tab'); }
  try {
    const loaded = waitTabsComplete(tab.id, 20000); // onload z limitem 20 s (listener PRZED nawigacją)
    await chrome.tabs.update(tab.id, { url: tile.url, active: true }); // captureVisibleTab łapie aktywne
    await loaded;
    // pkt retry (todo): captureVisibleTab potrafi zawieść, gdy okno nie jest jeszcze
    // wymalowane — 3 próby z narastającym opóźnieniem zamiast trwałej flagi błędu.
    let dataUrl;
    const delays = [1200, 2500, 4000];
    for (let attempt = 0; attempt < delays.length; attempt++) {
      await sleep(delays[attempt]); // time na JS/render strony
      try {
        const shot = await chrome.tabs.captureVisibleTab(win.id, { format: 'jpeg', quality: 75 });
        // 0.4.3: jednolity („pusty") zrzut = strona wciąż nierenderowana / cookie-wall —
        // nie zapisuj śmiecia: potraktuj jak nieudaną próbę i ponów z dłuższym opóźnieniem.
        if (await isBlankThumb(shot)) throw new Error('blank capture');
        dataUrl = shot;
        break;
      } catch (e) {
        if (attempt === delays.length - 1) {
          // pkt 36: brak uprawnień hosta, okno niewymalowane albo sam zrzut pusty po 3 próbach
          tile.thumbError = true;
          await save();
          render(); // todo: odśwież licznik (errors) po flagowaniu błędu
          return;
        }
      }
    }
    tile.thumb = dataUrl;
    tile.thumbError = false;
    await save(); // persystencja do storage.local (unlimitedStorage)
    const live = findTile(tile.id);
    if (live) live.thumb = dataUrl;
    render(); // live update kafelka
  } finally {
    chrome.windows.remove(win.id).catch(() => {});
  }
}

function waitTabsComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; chrome.tabs.onUpdated.removeListener(listener); resolve(); } };
    const listener = (id, info) => { if (id === tabId && info.status === 'complete') finish(); };
    chrome.tabs.onUpdated.addListener(listener);
    setTimeout(finish, timeoutMs); // timeout = kontynuuj z tym co jest
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }


/* ---------- helpers ---------- */

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); }
  catch { return url; }
}

function normalizeUrl(u) {
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u;
}

function faviconFor(url) {
  return `chrome-extension://${chrome.runtime.id}/_favicon/?pageUrl=${encodeURIComponent(url)}&size=32`;
}

function filteredGroups() {
  const f = state.filter.trim().toLowerCase();
  if (!f) return state.groups;
  return state.groups
    .map(g => ({ ...g, tiles: g.tiles.filter(t =>
      t.title.toLowerCase().includes(f) || t.url.toLowerCase().includes(f)) }))
    .filter(g => g.tiles.length || g.name.toLowerCase().includes(f));
}

/* ---------- rendering ---------- */

function visibleGroups() {
  if (state.view.mode === 'tabs' && !state.filter) {
    const g = filteredGroups().find(g => g.id === state.view.activeId);
    return g ? [g] : [];
  }
  return filteredGroups();
}

function render() {
  board.innerHTML = '';
  if (state.view.mode === 'tabs') renderTabBar();
  const groups = visibleGroups();
  if (!groups.length) {
    board.innerHTML = '<div class="empty-hint">No results / add a group and tiles (+ Group).</div>';
    return;
  }
  for (const g of groups) board.appendChild(renderGroup(g));
  $('#stats').textContent = `${state.groups.reduce((n, g) => n + g.tiles.length, 0)} tiles in ${state.groups.length} groups`;
  // pkt 36: licznik miniatur w prawym dolnym rogu
  const tAll = state.groups.reduce((n, g) => n + g.tiles.length, 0);
  const tThumb = state.groups.reduce((n, g) => n + g.tiles.filter(t => t.thumb).length, 0);
  // todo: errors = kafelki BEZ miniatury, którym ostatni capture nie wyszedł
  // (flaga na kafelku ze starym thumbem po nieudanym odświeżeniu nie nabija licznika)
  const tErr = state.groups.reduce((n, g) => n + g.tiles.filter(t => t.thumbError && !t.thumb).length, 0);
  const span = $('#thumb-stats');
  const qLen = thumbQueue.length, qAct = thumbActive;
  let txt = `Thumbnails: ${tThumb}/${tAll}`;
  if (qLen || qAct) txt += ` — generating ${qAct}/${qAct + qLen}`; /* pkt 41: postęp kolejki */
  if (tErr) txt += ` (errors: ${tErr})`;
  if (span) span.textContent = txt;
}

function renderTabBar() {
  const bar = document.createElement('div');
  bar.className = 'tab-bar';
  bar.hidden = !!state.filter; // podczas szukania pokaż wszystkie dopasowania, bez kart
  const groups = state.groups;
  for (const g of groups) {
    const tab = document.createElement('div');
    tab.className = 'tab' + (g.id === state.view.activeId ? ' active' : '');
    tab.dataset.id = g.id;
    tab.title = g.name;
    tab.style.setProperty('--gcolor', g.color);
    const lbl = document.createElement('span');
    lbl.className = 'tab-label';
    lbl.textContent = g.name;
    const cnt = document.createElement('span');
    cnt.className = 'tab-count';
    cnt.textContent = g.tiles.length ? String(g.tiles.length) : '';
    tab.append(lbl, cnt);
    tab.onclick = () => selectTab(g.id);
    tab.onauxclick = (e) => { // middle-click closes, jak w przeglądarce
      if (e.button === 1) { e.preventDefault(); removeGroup(g.id); }
    };
    bar.appendChild(tab);
    // drag to reorder tabs
    tab.draggable = true;
    tab.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('application/x-tab', g.id);
      e.dataTransfer.effectAllowed = 'move';
      tab.classList.add('dragging');
    });
    tab.addEventListener('dragend', () => tab.classList.remove('dragging'));
    tab.addEventListener('dragover', (e) => {
      if (e.dataTransfer.types.includes('application/x-tab')) e.preventDefault();
    });
    tab.addEventListener('drop', (e) => {
      e.preventDefault();
      const srcId = e.dataTransfer.getData('application/x-tab');
      if (!srcId || srcId === g.id) return;
      moveGroup(srcId, g.id);
    });
  }
  // pkt 35: stary „+” z paska usunięty — zostaje tylko #btn-new-group w prawym górnym rogu
  board.appendChild(bar);
}

function selectTab(id) {
  state.view.activeId = id;
  render();
}

function removeGroup(id) {
  const idx = state.groups.findIndex(x => x.id === id);
  if (idx === -1) return;
  const g = state.groups[idx];
  if (!confirm('Delete group "{name}" with its tiles?'.replace('{name}', g.name))) return;
  state.groups.splice(idx, 1);
  if (state.view.activeId === id) {
    // jak karty w przeglądarce: aktywna staje się sąsiednia (następna, w braku poprzedniej)
    state.view.activeId = state.groups[Math.min(idx, state.groups.length - 1)]?.id ?? null;
  }
  if (modeIsTabs() && !state.view.activeId && state.groups.length) state.view.activeId = state.groups[0].id;
  save(); render();
}

function moveGroup(srcId, beforeId) {
  const from = state.groups.findIndex(g => g.id === srcId);
  const to = state.groups.findIndex(g => g.id === beforeId);
  if (from === -1 || to === -1 || from === to) return;
  const [g] = state.groups.splice(from, 1);
  state.groups.splice(to, 0, g);
  save(); render();
}

const modeIsTabs = () => state.view.mode === 'tabs';

function applyViewMode() {
  document.body.classList.toggle('view-tabs', modeIsTabs());
  if (modeIsTabs() && !state.groups.some(g => g.id === state.view.activeId)) {
    state.view.activeId = state.groups[0]?.id ?? null;
  }
  render();
}

function toggleViewMode() {
  state.view.mode = modeIsTabs() ? 'all' : 'tabs';
  saveViewMode();
  applyViewMode();
  syncViewMenu();
}

function syncViewMenu() {
  const lbl = $('#view-label');
  if (lbl) lbl.textContent = (modeIsTabs() ? '✓ ' : '') + 'Group tabs';
}

/* pkt 14: motyw dzień/noc */
function applyTheme() {
  document.documentElement.dataset.theme = state.theme;
  const lbl = $('#theme-label');
  if (lbl) lbl.textContent = state.theme === 'day' ? '☾ ' + 'Night mode' : '☀ ' + 'Day mode'; // pkt 37
}

function toggleTheme() {
  state.theme = state.theme === 'day' ? 'night' : 'day';
  chrome.storage.local.set({ theme: state.theme });
  applyTheme();
}

function renderGroup(g) {
  const el = tplGroup.content.firstElementChild.cloneNode(true);
  el.dataset.id = g.id;
  el.style.setProperty('--gcolor', g.color);
  el.classList.toggle('open', g.open !== false);
  // pkt 19: w trybie zakładek bez nagłówka grupy (nazwa jest na zakładce)
  el.classList.toggle('no-head', state.view.mode === 'tabs');

  const h2 = el.querySelector('h2');
  h2.textContent = g.name;
  el.querySelector('.count').textContent = g.tiles.length ? `(${g.tiles.length})` : '';
  el.querySelector('.chev').onclick = () => { g.open = !(g.open !== false); save(); render(); };

  // double-click to rename inline
  h2.ondblclick = () => {
    h2.contentEditable = 'true';
    h2.focus();
    document.getSelection().selectAllChildren(h2);
  };
  h2.onblur = () => {
    h2.contentEditable = 'false';
    const v = h2.textContent.trim();
    if (v) { g.name = v; save(); }
    render();
  };
  h2.onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); h2.blur(); } };

  el.querySelector('.add-tile').onclick = () => openTileDialog(null, g.id);
  el.querySelector('.thumb-group').onclick = () => {
    // todo: reset flag błędów — odświeżenie grupy ponawia także kafelki oznaczone jako błędne
    for (const t of g.tiles) t.thumbError = false;
    enqueueThumbs(g.tiles, g.id);
  }; // pkt 26
  el.querySelector('.edit-group').onclick = () => openGroupDialog(g);
  el.querySelector('.del-group').onclick = () => removeGroup(g.id);

  const tilesEl = el.querySelector('.tiles');
  // pkt 7–8: układ cols × rows z paginacją; kafelki wypełniają szerokość (1fr)
  const perPage = state.layout.cols * state.layout.rows;
  const doPaginate = state.layout.paginate && g.tiles.length > perPage;
  tilesEl.style.setProperty('--cols', state.layout.cols);
  tilesEl.classList.toggle('no-paginate', !state.layout.paginate);
  const page = clampInt(state.view.pages[g.id] ?? 0, 0, Math.max(0, Math.ceil(g.tiles.length / perPage) - 1), 0); // Fix 4: No mutation
  const visible = doPaginate ? g.tiles.slice(page * perPage, (page + 1) * perPage) : g.tiles;
  for (const t of visible) tilesEl.appendChild(renderTile(t, g));
  if (doPaginate) tilesEl.appendChild(renderPageBar(g, page, Math.ceil(g.tiles.length / perPage)));

  return el;
}

/* ---------- pagination ---------- */

function renderPageBar(g, page, pages) {
  const bar = document.createElement('div');
  bar.className = 'page-bar';
  const mk = (label, target, opts = {}) => {
    const b = document.createElement('button');
    b.className = 'page-btn' + (opts.cur ? ' cur' : '');
    b.textContent = label;
    if (opts.disabled) b.disabled = true;
    else b.onclick = () => { state.view.pages[g.id] = target; render(); };
    bar.appendChild(b);
  };
  mk('‹', page - 1, { disabled: page === 0 });
  const from = Math.max(0, Math.min(page - 1, pages - 3));
  for (let p = from; p < from + 3 && p < pages; p++) mk(String(p + 1), p, { cur: p === page });
  mk('›', page + 1, { disabled: page === pages - 1 });
  return bar;
}

function renderTile(t, g) {
  const a = tplTile.content.firstElementChild.cloneNode(true);
  a.href = t.url;
  a.dataset.id = t.id;
  a.querySelector('.t-title').textContent = t.title;
  a.querySelector('.t-host').textContent = hostOf(t.url);

  const img = a.querySelector('.fav');
  const letter = a.querySelector('.letter');
  if (t.thumb) {
    img.src = t.thumb; // własna miniaturka z backupu GSD
    a.classList.add('has-thumb'); // pkt 5: pokaż zrzut strony zamiast małej ikonki
  } else {
    img.src = faviconFor(t.url);
  }
  img.onload = () => { letter.hidden = true; };
  img.onerror = () => { img.hidden = true; letter.textContent = (t.title[0] || '?').toUpperCase(); };

  // pkt 18: mała favicon w pasku tytułu kafelka (pod zrzutem, jak w IMG2/IMG8)
  const capFav = a.querySelector('.cap-fav');
  capFav.src = faviconFor(t.url);
  capFav.onload = () => { capFav.classList.remove('cap-off'); };
  capFav.onerror = () => { capFav.classList.add('cap-off'); };

  a.querySelector('.gen-thumb').onclick = (e) => {
    e.preventDefault(); e.stopPropagation();
    t.thumbError = false; // po błędzie capture pozwól ponowić (enqueueThumbs pomija błędne)
    enqueueThumbs([t], g.id);
  };
  a.querySelector('.edit-tile').onclick = (e) => { e.preventDefault(); e.stopPropagation(); openTileDialog(t, g.id); };
  a.querySelector('.del-tile').onclick = (e) => {
    e.preventDefault(); e.stopPropagation();
    g.tiles = g.tiles.filter(x => x.id !== t.id);
    save(); render();
  };

  // --- drag: własny mechanizm pointer-based (0.4.6, todo) ---
  // Dawniej natywny HTML5 DnD z hold 300 ms: drop tylko „przed" kafelkiem, bez podglądu,
  // trudno było trafić pozycję. Teraz: chwyt po ruchu myszy (> 6 px), pływający ghost
  // kafelka pod kursorem, linia wstawienia + kafelki rozsuwają się na żywo.
  // Czysty klik (bez ruchu) = normalna nawigacja. Przy LOCK ON — brak dragu.
  let suppressClick = false; // po dragu nadchodzi click — nie może nawigować
  a.addEventListener('click', (e) => { if (suppressClick) { e.preventDefault(); suppressClick = false; } });
  a.addEventListener('pointerdown', (e) => {
    if (state.lockTiles || e.button !== 0 || e.isPrimary === false) return;
    if (e.target.closest('.tile-actions')) return; // przyciski akcji nie startują dragu
    a.setPointerCapture?.(e.pointerId); // wygodne na dotyku; mouse-up łapiemy na window
    const startX = e.clientX, startY = e.clientY;
    let drag = null;
    const onMove = (ev) => {
      if (!drag) {
        const dx = ev.clientX - startX, dy = ev.clientY - startY;
        if (dx * dx + dy * dy < DRAG_THRESHOLD * DRAG_THRESHOLD) return; // poniżej = klik
        drag = startDrag(a, t, g, ev);
        if (!drag) return;
        suppressClick = true;
      }
      drag.move(ev);
    };
    const onUp = (ev) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (drag) { drag.end(); ev.preventDefault(); }
    };
    // pointerup na window: w headless/CDP pointerup nie trafia do elementu z capture
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
  a.addEventListener('dragstart', (e) => e.preventDefault()); // wyłącz natywny DnD linku/obrazków

  return a;
}


/* ---------- pointer drag (0.4.6) ---------- */

const DRAG_THRESHOLD = 6; // px ruchu, po którym klik staje się dragiem

// Pozycja kursora → cel upuszczenia. Zwraca { groupId, index, el } albo null.
// index = pozycja w g.tiles, na którą wyląduje kafelek (przed kafelkiem pod kursorem,
// gdy kursor jest w lewej połowie, albo za nim — w prawej). Pusty obszar grupy = koniec.
function hitTest(x, y) {
  for (const el of document.querySelectorAll('.tiles')) {
    const r = el.getBoundingClientRect();
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
    const section = el.closest('.group');
    const g = state.groups.find(gr => gr.id === section.dataset.id);
    if (!g) return null;
    // paginacja: widoczne kafelki to wycinek g.tiles — indeks liczony względem pełnej listy
    const perPage = state.layout.cols * state.layout.rows;
    const page = state.layout.paginate && g.tiles.length > perPage
      ? clampInt(state.view.pages[g.id] ?? 0, 0, Math.max(0, Math.ceil(g.tiles.length / perPage) - 1), 0)
      : 0;
    const offset = page * perPage;
    const tiles = [...el.querySelectorAll('.tile:not(.tile-ghost)')];
    for (const t of tiles) {
      const tr = t.getBoundingClientRect();
      if (y < tr.top || y > tr.bottom || x < tr.left || x > tr.right) continue;
      const midX = tr.left + tr.width / 2;
      const before = x < midX;
      const ti = g.tiles.findIndex(k => k.id === t.dataset.id);
      if (ti === -1) continue;
      return { groupId: g.id, index: ti + (before ? 0 : 1), el: t, before };
    }
    return { groupId: g.id, index: Math.min(g.tiles.length, offset + tiles.length), el: null, before: false };
  }
  return null;
}

function startDrag(el, tile, from, ev) {
  const r = el.getBoundingClientRect();
  const gcs = getComputedStyle(el);
  const ghost = el.cloneNode(true);
  ghost.className = 'tile tile-ghost';
  for (const k of ['width', 'height', 'padding', 'font', 'fontSize', 'fontFamily', 'fontWeight', 'lineHeight', 'background', 'color', 'borderRadius', 'border']) {
    ghost.style[k] = gcs[k];
  }
  ghost.style.position = 'fixed';
  ghost.style.margin = '0';
  ghost.style.transform = 'scale(1.04)';
  ghost.style.pointerEvents = 'none';
  ghost.style.zIndex = '9999';
  ghost.style.boxShadow = '0 16px 40px rgba(0,0,0,.55)';
  ghost.querySelector('.tile-actions')?.remove();
  document.body.appendChild(ghost);
  el.classList.add('drag-source');
  document.body.classList.add('dragging-tile');
  document.body.style.userSelect = 'none';

  const ctx = {
    tile, from, ghost, el,
    ox: ev.clientX - r.left, // punkt chwytu względem kafelka
    oy: ev.clientY - r.top,
    over: null,
    move(e2) {
      ghost.style.left = (e2.clientX - ctx.ox) + 'px';
      ghost.style.top = (e2.clientY - ctx.oy) + 'px';
      const hit = hitTest(e2.clientX, e2.clientY);
      const key = hit ? hit.groupId + ':' + hit.index : null;
      const prevKey = ctx.over ? ctx.over.groupId + ':' + ctx.over.index : null;
      ctx.over = hit;
      if (key !== prevKey) applyDropHint(hit);
    },
    end() {
      ghost.remove();
      el.classList.remove('drag-source');
      document.body.classList.remove('dragging-tile');
      document.body.style.userSelect = '';
      applyDropHint(null);
      const over = ctx.over;
      if (!over) return;
      moveTile({ tileId: tile.id, fromGroup: from.id }, over.groupId, over.index);
    },
  };
  ctx.move(ev);
  return ctx;
}

// Podgląd miejsca upuszczenia: klasa .drop-before/.drop-after na kafelku pod kursorem.
function applyDropHint(hit) {
  for (const el of document.querySelectorAll('.tile.drop-before, .tile.drop-after')) {
    el.classList.remove('drop-before', 'drop-after');
  }
  if (!hit || !hit.el) return;
  hit.el.classList.add(hit.before ? 'drop-before' : 'drop-after');
}

function moveTile({ tileId, fromGroup }, toGroupId, toIndex) {
  const from = state.groups.find(g => g.id === fromGroup);
  const to = state.groups.find(g => g.id === toGroupId);
  if (!from || !to) return;
  const idx = from.tiles.findIndex(t => t.id === tileId);
  if (idx === -1) return;
  const [tile] = from.tiles.splice(idx, 1);
  // index liczony względem listy PRZED usunięciem; dla tej samej grupy, gdy cel leży
  // za źródłem, po usunięciu wszystko przesuwa się o 1 w dół
  let pos = toIndex;
  if (from === to && pos > idx) pos -= 1;
  pos = Math.max(0, Math.min(pos, to.tiles.length));
  to.tiles.splice(pos, 0, tile);
  save(); render();
}

/* ---------- dialogs ---------- */

function openTileDialog(tile, groupId, prefill) {
  const dlg = $('#dlg');
  $('#dlg-title').textContent = tile ? 'Edit tile' : 'Add tile';
  $('#f-title').value = tile ? tile.title : (prefill && prefill.pageTitle) || '';
  $('#f-url').value = tile ? tile.url : (prefill && prefill.pageUrl) || '';
  const sel = $('#f-group');
  sel.innerHTML = '';
  for (const g of state.groups) {
    const o = document.createElement('option');
    o.value = g.id; o.textContent = g.name;
    sel.appendChild(o);
  }
  sel.value = groupId || state.groups[0]?.id;
  dlg.showModal();
  $('#f-title').focus();

  dlg.onclose = () => {
    if (dlg.returnValue !== 'ok') return;
    const title = $('#f-title').value.trim();
    const url = normalizeUrl($('#f-url').value.trim());
    const gid = sel.value;
    const g = state.groups.find(x => x.id === gid);
    if (!g || !title || !url) return;
    let newTile = null;
    if (tile) {
      tile.title = title; tile.url = url;
      // move if group changed
      const oldG = state.groups.find(x => x.tiles.includes(tile));
      if (oldG && oldG !== g) {
        oldG.tiles = oldG.tiles.filter(t => t !== tile);
        g.tiles.push(tile);
      }
    } else {
      newTile = { id: uid(), title, url };
      g.tiles.push(newTile);
    }
    save(); render();
    // todo: auto-podgląd po dodaniu — tylko nowy kafelek bez miniatury (nie cała grupa)
    // __TEST_NO_AUTO_THUMB: test-harness only (patrz __TEST_DBX_APP_KEY wyżej)
    if (newTile && !newTile.thumb && !window.__TEST_NO_AUTO_THUMB) enqueueThumbs([newTile], gid);
  };
  $('#dlg-ok').onclick = () => { dlg.returnValue = 'ok'; dlg.close(); };
}

function openGroupDialog(group) {
  const dlg = $('#dlg-group');
  $('#dlg-group-title').textContent = group ? 'Edit group' : 'New group';
  $('#f-group-name').value = group ? group.name : '';
  let color = group ? group.color : 'var(--accent)';
  const picker = $('#color-picker');
  const sync = () => picker.querySelectorAll('.swatch').forEach(s =>
    s.classList.toggle('selected', s.dataset.c === color));
  picker.onclick = (e) => {
    const s = e.target.closest('.swatch');
    if (s) { color = s.dataset.c; sync(); }
  };
  sync();
  dlg.showModal();
  $('#f-group-name').focus();

  $('#dlg-group-ok').onclick = () => { dlg.returnValue = 'ok'; dlg.close(); };
  dlg.onclose = () => {
    if (dlg.returnValue !== 'ok') return;
    const name = $('#f-group-name').value.trim();
    if (!name) return;
    if (group) { group.name = name; group.color = color; }
    else {
      const ng = { id: uid(), name, color, open: true, tiles: [] };
      state.groups.push(ng);
      if (modeIsTabs()) state.view.activeId = ng.id; // nowa grupa = nowa aktywna karta
    }
    save(); render();
  };
}

/* ---------- Dropbox backup (pkt 54: OAuth 2.0 + PKCE, bez ręcznych tokenów) ---------- */

const DBX_DIR = '/backups'; // katalog z datowanymi backupami (0.4.0)
const DBX_PATH = '/speed-dial-backup.json'; // legacy (<=0.3.17): fallback restore, gdy brak /backups
const dbxState = { accessToken: '', refreshToken: '', expiresAt: 0, auto: true, lastPush: 0, lastDaily: 0, lastRotate: 0, busy: false, authing: false };

// sd1/sd4: każda kopia to NOWY plik z datą i godziną (pełny rok, sortowalne nazwy)
function dbxBackupPath(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${DBX_DIR}/speed-dial_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}.json`;
}
const DBX_APP_KEY_FALLBACK = window.__TEST_DBX_APP_KEY || ''; // test-harness only; normalnie app key wpisuje user w dialogu (storage, klucz dbxAppKey)
const DBX_REDIRECT = 'https://' + chrome.runtime.id + '.chromiumapp.org/';

async function dbxLoadSettings() {
  const s = await chrome.storage.local.get(['dbxAccess', 'dbxRefresh', 'dbxExpires', 'dbxAuto', 'dbxLastPush', 'dbxLastDaily', 'dbxLastRotate']);
  dbxState.accessToken = s.dbxAccess || '';
  dbxState.refreshToken = s.dbxRefresh || '';
  dbxState.expiresAt = s.dbxExpires || 0;
  dbxState.auto = s.dbxAuto !== false;
  dbxState.lastPush = s.dbxLastPush || 0;
  dbxState.lastDaily = s.dbxLastDaily || 0;
  dbxState.lastRotate = s.dbxLastRotate || 0;
}

async function dbxSaveTokens(access, refresh, expiresIn) {
  dbxState.accessToken = access;
  if (refresh) dbxState.refreshToken = refresh;
  dbxState.expiresAt = Date.now() + (expiresIn || 14400) * 1000;
  await chrome.storage.local.set({ dbxAccess: access, dbxRefresh: dbxState.refreshToken, dbxExpires: dbxState.expiresAt });
}

async function dbxDisconnect() {
  dbxState.accessToken = ''; dbxState.refreshToken = ''; dbxState.expiresAt = 0; dbxState.lastPush = 0; dbxState.lastDaily = 0; dbxState.lastRotate = 0;
  await chrome.storage.local.set({ dbxAccess: '', dbxRefresh: '', dbxExpires: 0, dbxLastPush: 0, dbxLastDaily: 0, dbxLastRotate: 0 });
  dbxUpdateUi();
  $('#dbx-status').textContent = 'Disconnected';
}

// todo fix: czyści tylko martwe tokeny (bez resetu historii lastPush/lastDaily),
// wywoływane gdy refresh token przestaje działać
async function dbxClearTokens() {
  dbxState.accessToken = ''; dbxState.refreshToken = ''; dbxState.expiresAt = 0;
  await chrome.storage.local.set({ dbxAccess: '', dbxRefresh: '', dbxExpires: 0 });
  dbxUpdateUi();
  dbxLastSyncUi();
}

function b64url(bytes) {
  let s = '';
  for (const c of new Uint8Array(bytes)) s += String.fromCharCode(c);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function dbxGetAppKey() {
  const o = await chrome.storage.local.get('dbxAppKey'); // Fix 8: Use local storage for security
  return (o && o.dbxAppKey) || DBX_APP_KEY_FALLBACK || '';
}

function dbxValidAppKeyFmt(k) {
  // Dropbox app key: krótki lowercase id (typ. 15–26 znaków). 64-znakowy secret / wklejony
  // blok ustawień nie przejdzie — Dropbox zwraca wtedy "Invalid client_id: Too long".
  return /^[a-z0-9_-]{5,50}$/.test(k);
}

async function dbxAuthorize() {
  if (dbxState.authing) return;
  let DBX_APP_KEY = await dbxGetAppKey();
  if (DBX_APP_KEY && !dbxValidAppKeyFmt(DBX_APP_KEY)) {
    // zły key zapisany wcześniej (np. app secret) — wyczyść i pozwól wpisać ponownie
    await chrome.storage.local.remove('dbxAppKey'); // Fix 8
    DBX_APP_KEY = '';
  }
  if (!DBX_APP_KEY) {
    const k = ($('#dbx-appkey') && $('#dbx-appkey').value.trim()) || '';
    if (!k) { $('#dbx-status').textContent = '\u2717 Enter your Dropbox app key first (dropbox.com/developers/apps)'; return; }
    if (!dbxValidAppKeyFmt(k)) { $('#dbx-status').textContent = '\u2717 That does not look like an app key \u2014 copy the short "App key" from Settings (not the 64-char App secret)'; return; }
    await chrome.storage.local.set({ dbxAppKey: k }); // Fix 8
    DBX_APP_KEY = k;
  }
  dbxState.authing = true;
  $('#dbx-status').textContent = 'Connecting\u2026';
  try {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const authUrl = 'https://www.dropbox.com/oauth2/authorize?response_type=code&client_id=' + DBX_APP_KEY
      + '&redirect_uri=' + encodeURIComponent(DBX_REDIRECT)
      + '&code_challenge=' + challenge + '&code_challenge_method=S256&token_access_type=offline';
    const redirect = await new Promise((resolve, reject) => {
      chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true }, (respUrl) => {
        const err = chrome.runtime.lastError;
        if (err || !respUrl) reject(new Error((err && err.message) || 'auth cancelled'));
        else resolve(respUrl);
      });
    });
    const u = new URL(redirect);
    const code = u.searchParams.get('code') || new URLSearchParams(u.hash.slice(1)).get('code');
    if (!code) {
      const e = u.searchParams.get('error') || '';
      const ed = u.searchParams.get('error_description') || '';
      throw new Error(e ? ('auth: ' + e + (ed ? ' — ' + ed : '')) : 'no code in redirect');
    }
    const res = await fetch('https://api.dropboxapi.com/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: DBX_APP_KEY, redirect_uri: DBX_REDIRECT }),
    });
    if (!res.ok) {
      if (res.status === 400) await chrome.storage.local.remove('dbxAppKey'); // Fix 8
      const body = await res.text().catch(() => '');
      let detail = '';
      try { const j = JSON.parse(body); detail = j.error_description || j.error || ''; } catch { detail = body.slice(0, 140); }
      throw new Error('token exchange ' + res.status + (detail ? ': ' + detail : ''));
    }
    const t = await res.json();
    await dbxSaveTokens(t.access_token, t.refresh_token, t.expires_in);
    dbxUpdateUi();
    $('#dbx-status').textContent = '\u2713 Connected to Dropbox';
    dbxPush();
  } catch (e) {
    $('#dbx-status').textContent = '\u2717 ' + e.message;
  } finally {
    dbxState.authing = false;
  }
}

// Fix 9: Helper to parse Dropbox errors consistently
async function parseDropboxError(res) {
  let msg = res.status + ' ' + res.statusText;
  try {
    const e = await res.json();
    msg = (e.error_summary || '') + (e.error && e.error['.tag'] ? ' (' + e.error['.tag'] + ')' : '') || msg;
  } catch {
    try {
      const text = await res.text();
      msg += ' — ' + text.slice(0, 120);
    } catch {}
  }
  return msg;
}

async function dbxRefreshAccessToken() {
  const DBX_APP_KEY = await dbxGetAppKey();
  const res = await fetch('https://api.dropboxapi.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: dbxState.refreshToken, client_id: DBX_APP_KEY }),
  });
  if (!res.ok) throw new Error('token refresh failed: ' + res.status);
  const t = await res.json();
  await dbxSaveTokens(t.access_token, null, t.expires_in);
  return dbxState.accessToken;
}

async function dbxValidToken() {
  if (!dbxState.accessToken) return null;
  if (Date.now() > dbxState.expiresAt - 60000) {
    if (!dbxState.refreshToken) return null;
    // Fix 3: Serialize refresh requests
    if (!dbxState.refreshPromise) {
      dbxState.refreshPromise = dbxRefreshAccessToken().finally(() => {
        dbxState.refreshPromise = null;
      });
    }
    try { return await dbxState.refreshPromise; }
    catch {
      // refresh nie wyszedł (najpewniej token unieważniony, np. przy instalacji z nowego
      // folderu → inny chrome.runtime.id → storage.local wyczyszczone). Czyścimy martwe
      // tokeny, żeby UI pokazało "Not connected" i przycisk Connect, zamiast wisieć
      // na "Connected" i po cichu nie robić backupów.
      dbxClearTokens();
      return null;
    }
  }
  return dbxState.accessToken;
}

async function dbxPush(silent = false) {
  if (dbxState.busy) return;
  dbxState.busy = true; // review#5: ustawiamy PRZED await, żeby dwa równoległe wywołania nie przeszły oba
  try {
  const token = await dbxValidToken();
  if (!token) { if (!silent) $('#dbx-status').textContent = '\u2717 Not connected'; return; }
    const payload = new TextEncoder().encode(JSON.stringify({ groups: state.groups, savedAt: new Date().toISOString() }, null, 2));
    // sd4: każdy backup to nowy datowany plik (mode add — nigdy nie nadpisujemy)
    const res = await fetch('https://content.dropboxapi.com/2/files/upload', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': JSON.stringify({ path: dbxBackupPath(), mode: 'add', mute: true }),
      },
      body: payload,
    });
    if (!res.ok) {
      throw new Error('Dropbox: ' + await parseDropboxError(res)); // Fix 9
    }
    dbxState.lastPush = Date.now();
    dbxState.lastDaily = dbxState.lastPush; // sd2: każdy udany push spełnia wymóg kopii na dziś
    chrome.storage.local.set({ dbxLastPush: dbxState.lastPush, dbxLastDaily: dbxState.lastDaily });
    dbxLastSyncUi();
    dbxRotateBackups(token).catch(e => console.warn('dbx rotate:', e)); // sd5: rotacja, ale nie blokuje pusha
    if (!silent) $('#dbx-status').textContent = '\u2713 Saved to Dropbox (' + new Date().toLocaleTimeString() + ')';
  } catch (e) {
    if (!silent) $('#dbx-status').textContent = '\u2717 ' + e.message;
    else console.warn(e);
  } finally {
    dbxState.busy = false;
  }
}

// Lista datowanych backupów w DBX_DIR (najnowszy pierwszy — nazwy ISO są sortowalne)
async function dbxListBackups(token) {
  let entries = [];
  let res = await fetch('https://api.dropboxapi.com/2/files/list_folder', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: DBX_DIR, limit: 100 }),
  });
  if (!res.ok) throw new Error('Dropbox list: ' + await parseDropboxError(res));
  let data = await res.json();
  entries = entries.concat(data.entries || []);
  while (data.has_more) {
    res = await fetch('https://api.dropboxapi.com/2/files/list_folder/continue', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cursor: data.cursor }),
    });
    if (!res.ok) throw new Error('Dropbox list/continue: ' + await parseDropboxError(res));
    data = await res.json();
    entries = entries.concat(data.entries || []);
  }
  return entries
    .filter(e => e['.tag'] === 'file' && /^speed-dial_.*\.json$/.test(e.name || ''))
    .sort((a, b) => (b.name || '').localeCompare(a.name || ''));
}

// Czas utworzenia backupu: z nazwy pliku (lokalny zegar w momencie uploadu), fallback server_modified
function dbxEntryTime(e) {
  const m = /^speed-dial_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})\.json$/.exec(e.name || '');
  if (m) return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
  return Date.parse(e.server_modified || '') || 0;
}

// sd5: rotacja — usuwa backupy starsze niż 7 dni; rate-limit 6 h, żeby nie spamować API przy każdym pushu
async function dbxRotateBackups(token) {
  if (Date.now() - dbxState.lastRotate < 6 * 3600 * 1000) return;
  dbxState.lastRotate = Date.now();
  chrome.storage.local.set({ dbxLastRotate: dbxState.lastRotate });
  const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
  const backups = await dbxListBackups(token);
  for (const e of backups) {
    const t = dbxEntryTime(e);
    if (t > 0 && t < cutoff) { // review#1: nieznany czas (t=0) = nie usuwamy
      const res = await fetch('https://api.dropboxapi.com/2/files/delete_v2', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: e.path_display }),
      });
      if (!res.ok) throw new Error('Dropbox delete: ' + await parseDropboxError(res));
    }
  }
}

// sd2: automatyczna kopia raz dziennie — po starcie przeglądarki i przy każdej zmianie;
// sd3: istniejący backup-po-zmianie (debounce w dbxMaybeAutoBackup) pozostaje bez zmian
function dbxDailyTick() {
  if (!dbxState.auto || !dbxState.accessToken) return;
  if (Date.now() - dbxState.lastDaily < 24 * 3600 * 1000) return;
  dbxPush(true);
}

async function dbxRestore() {
  const token = await dbxValidToken();
  if (!token) { $('#dbx-status').textContent = '\u2717 Not connected'; return; }
  $('#dbx-status').textContent = 'Loading…';
  try {
    // sd4: najnowszy z datowanych backupów; fallback na legacy plik (<=0.3.17)
    let path = null;
    try {
      const list = await dbxListBackups(token);
      if (list.length) path = list[0].path_display;
    } catch (e) { console.warn('dbx list failed, trying legacy path:', e); }
    if (!path) path = DBX_PATH;
    const res = await fetch('https://content.dropboxapi.com/2/files/download', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Dropbox-API-Arg': JSON.stringify({ path }) },
    });
    if (!res.ok) {
      throw new Error(await parseDropboxError(res)); // Fix 9
    }
    const data = await res.json();
    state.groups = sanitizeGroups(data.groups);
    await save();
    render();
    $('#dbx-status').textContent = '\u2713 Loaded from Dropbox (' + data.savedAt + ')';
  } catch (e) {
    $('#dbx-status').textContent = '\u2717 ' + e.message;
  }
}

function dbxMaybeAutoBackup() {
  dbxDailyTick(); // sd2: okazja do dziennego backupu (przeglądarka otwarta >24 h)
  if (!dbxState.auto || !dbxState.accessToken) return;
  if (Date.now() - dbxState.lastPush < 5 * 60 * 1000) return;
  // Fix 5: Debounce auto-backup
  clearTimeout(dbxMaybeAutoBackup._timer);
  dbxMaybeAutoBackup._timer = setTimeout(() => {
    dbxPush(true);
  }, 3000);
}

function dbxUpdateUi() {
  const connected = !!dbxState.accessToken;
  $('#btn-dbx-connect').style.display = connected ? 'none' : '';
  $('#btn-dbx-disconnect').style.display = connected ? '' : 'none';
  $('#dbx-conn-state').textContent = connected ? 'Connected' : 'Not connected';
  chrome.storage.local.get('dbxAppKey').then(o => { // Fix 8
    const hasKey = !!(o && o.dbxAppKey);
    const inp = $('#dbx-appkey');
    if (inp) {
      inp.style.display = hasKey || connected ? 'none' : '';
      inp.value = '';
      inp.placeholder = 'Dropbox app key (one-time)';
    }
    const chg = $('#btn-dbx-changekey');
    if (chg) chg.style.display = hasKey ? '' : 'none';
  });
  dbxLastSyncUi();
}

function dbxLastSyncUi() {
  const el = $('#dbx-last-sync');
  // todo fix: jawne ostrzeżenie, gdy backup nie działa — wcześniej tryb cichy połykał problem
  let warn = '';
  if (dbxState.auto && !dbxState.accessToken) {
    warn = '⚠ Auto backup is ON but Dropbox is not connected — click Connect';
  } else if (dbxState.auto && dbxState.lastPush && Date.now() - dbxState.lastPush > 48 * 3600 * 1000) {
    const days = Math.floor((Date.now() - dbxState.lastPush) / 86400000);
    warn = '⚠ Last backup ' + days + ' day(s) ago — check Dropbox connection';
  }
  const dot = $('#backup-warn');
  if (dot) {
    dot.hidden = !warn;
    if (warn) dot.title = warn;
  }
  if (!el) return;
  if (dbxState.lastPush) {
    el.textContent = 'Last sync: ' + new Date(dbxState.lastPush).toLocaleString() + (warn ? '  ' + warn : '');
    el.style.display = '';
  } else if (warn) {
    el.textContent = warn;
    el.style.display = '';
  } else {
    el.style.display = 'none';
  }
}

function openBackupDialog() {
  const dlg = $('#dlg-backup');
  $('#f-dbx-auto').checked = dbxState.auto;
  $('#dbx-status').textContent = '';
  dbxUpdateUi();
  dlg.showModal();
  $('#dlg-backup-ok').onclick = async () => {
    dbxState.auto = $('#f-dbx-auto').checked;
    await chrome.storage.local.set({ dbxAuto: dbxState.auto });
    dlg.close();
    if (dbxState.accessToken) dbxPush();
  };
  $('#btn-dbx-connect').onclick = () => dbxAuthorize();
  $('#btn-dbx-disconnect').onclick = () => dbxDisconnect();
  const chgKey = $('#btn-dbx-changekey');
  if (chgKey) chgKey.onclick = async () => {
    await chrome.storage.local.remove('dbxAppKey'); // Fix 8
    $('#dbx-status').textContent = 'Enter a new app key and connect';
    dbxUpdateUi();
    const inp = $('#dbx-appkey');
    if (inp) inp.focus();
  };
  $('#btn-dbx-restore').onclick = () => dbxRestore();
}

/* ---------- import / export ---------- */

function exportJson() {
  const blob = new Blob([JSON.stringify({ groups: state.groups, savedAt: new Date().toISOString() }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  // pkt 47: nazwa pliku z datą YY-MM-DD i czasem HH-MM (dwukropek nielegalny w nazwach plików)
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  a.download = `speed-dial-backup_${pad(d.getFullYear() % 100)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}.json`; // sd1: data+czas+sekundy (unikalna nazwa)
  a.click();
  URL.revokeObjectURL(a.href);
}

/* Format oryginalnego Group Speed Dial: dataVersion/groups[].dials[]/___thumbnails[] */
function convertGsd(data) {
  if (!Array.isArray(data.groups)) throw new Error('bad format: no groups');
  const thumbs = {};
  if (Array.isArray(data.___thumbnails)) {
    for (const t of data.___thumbnails) if (t.url && t.img) thumbs[t.url] = t.img;
  }
  const PALETTE = ['var(--accent)', '#e5484d', '#46a758', '#00a2c7', '#ffb224', '#8e4ec6', '#f76b15', '#12a594', '#e93a82', '#3e63dd']; // pkt 22: rozszerzona paleta
  const groups = data.groups
    .filter(g => g && !g.archived && Array.isArray(g.dials))
    .map((g, i) => ({
      id: uid(),
      name: (g.name || `Group ${i + 1}`).trim(),
      color: PALETTE[i % PALETTE.length],
      open: true,
      tiles: g.dials
        .filter(t => t && typeof t.url === 'string' && t.url.startsWith('http'))
        .map(t => {
          const tile = { id: uid(), title: (t.name || '').trim() || hostOf(t.url), url: t.url };
          const th = thumbs[t.url];
          if (th) tile.thumb = th;
          return tile;
        }),
    }))
    .filter(g => g.tiles.length || g.name);
  return groups;
}

/* ---------- import sanitization ---------- */

const okUrl = (u) => typeof u === 'string' && /^https?:\/\//i.test(u);
const okColor = (c) => typeof c === 'string' && /^(#[0-9a-f]{3,8})$/i.test(c);

// filtruje grupy z niezaufanego JSON (import pliku / restore z Dropbox):
// wyrzuca całe niepoprawne grupy i pojedyncze kafelki ze złym URL-em
function sanitizeGroups(raw) {
  if (!Array.isArray(raw)) throw new Error('bad format');
  const out = [];
  for (const g of raw) {
    if (!g || typeof g.name !== 'string' || !Array.isArray(g.tiles)) continue;
    const tiles = g.tiles.filter(t => t && typeof t.title === 'string' && okUrl(t.url));
    if (!tiles.length) continue;
    out.push({
      id: typeof g.id === 'string' ? g.id : uid(),
      name: g.name,
      color: okColor(g.color) ? g.color : '#00a2c7',
      open: !!g.open,
      tiles: tiles.map(t => ({
        id: typeof t.id === 'string' ? t.id : uid(),
        title: t.title,
        url: t.url,
        ...(typeof t.thumb === 'string' && (okUrl(t.thumb) || t.thumb.startsWith('data:image/')) ? { thumb: t.thumb } : {}),
        ...(typeof t.img === 'string' && (okUrl(t.img) || t.img.startsWith('data:image/')) ? { img: t.img } : {}),
      })),
    });
  }
  if (!out.length) throw new Error('no valid groups in file');
  return out;
}

function importJson(file) {
  if (file.size > 50 * 1024 * 1024) { alert('File too large (50 MB limit).'); return; }
  file.text().then(async txt => {
    const data = JSON.parse(txt);
    let groups;
    if (data && typeof data.dataVersion === 'number' && Array.isArray(data.groups)) {
      groups = sanitizeGroups(convertGsd(data)); // backup oryginalnego Group Speed Dial
    } else if (Array.isArray(data.groups)) {
      groups = sanitizeGroups(data.groups); // nasz format
    } else {
      throw new Error('unknown format');
    }
    const tileCount = groups.reduce((n, g) => n + g.tiles.length, 0);
    const ok = await confirmDlg(
      'Import backup',
      'Import {groups} groups, {tiles} tiles? Current content will be replaced.'.replace('{groups}', groups.length).replace('{tiles}', tileCount)
    );
    if (!ok) return;
    state.groups = groups;
    if (modeIsTabs()) state.view.activeId = groups[0]?.id ?? null;
    await save();
    render();
    toast('Imported {groups} groups, {tiles} tiles — saved.'.replace('{groups}', groups.length).replace('{tiles}', tileCount));
  }).catch(err => alert('Import error: ' + err.message));
}

/* Własny confirm oparty o <dialog> — window.confirm bywa blokowane w MV3 new tab
   i wtedy po cichu zwraca false, przez co import nie zapisywał stanu. */
function confirmDlg(title, message) {
  return new Promise(resolve => {
    const dlg = $('#dlg-import');
    $('#dlg-import-title').textContent = title;
    $('#dlg-import-summary').textContent = message;
    const done = (v) => { dlg.close(); cleanup(); resolve(v); };
    const onBtn = (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      done(b.value === 'ok');
    };
    const onCancel = () => { cleanup(); resolve(false); };
    const cleanup = () => {
      dlg.removeEventListener('click', onBtn);
      dlg.removeEventListener('cancel', onCancel);
    };
    dlg.addEventListener('click', onBtn);
    dlg.addEventListener('cancel', onCancel);
    dlg.showModal();
  });
}

function toast(msg, ms = 4000) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms);
}

/* ---------- quick-add (Ctrl+Q, todo pkt 1) ---------- */

async function handleQuickAddHash() {
  if (location.hash !== '#quick-add') return false;
  history.replaceState(null, '', location.pathname + location.search); // usuń hash, by F5 nie otwierał dialogu
  let pre = null;
  try {
    const s = await chrome.storage.session.get('quick-add');
    if (s && s['quick-add']) {
      pre = s['quick-add'];
      await chrome.storage.session.remove('quick-add');
    }
  } catch { /* storage.session niedostępny (test env) — pusty dialog */ }
  openTileDialog(null, null, pre && (pre.pageUrl || pre.pageTitle) ? pre : null);
  return true;
}

/* ---------- init ---------- */

async function init() {
  await load();
  await dbxLoadSettings();
  dbxDailyTick(); // sd2: kopia raz dziennie po starcie przeglądarki
  dbxLastSyncUi(); // todo fix: pokaż od razu kropkę/ostrzeżenie, jeśli backup nie działa
  applyViewMode();
  syncViewMenu();
  await handleQuickAddHash(); // Ctrl+Q: otwórz "Add tile" z prefill po załadowaniu
  window.addEventListener('hashchange', () => handleQuickAddHash()); // skrót gdy newtab już otwarty

  // settings menu (gear, bottom-left)
  $('#btn-new-group').onclick = () => openGroupDialog(null); // pkt 30: stały + w prawym górnym rogu
  const menu = $('#settings-menu');
  $('#btn-settings').onclick = (e) => {
    e.stopPropagation();
    menu.hidden = !menu.hidden;
  };
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !menu.contains(e.target) && e.target !== $('#btn-settings')) menu.hidden = true;
  });
  menu.onclick = (e) => {
    const act = e.target.closest('button')?.dataset.act;
    if (!act) return;
    menu.hidden = true;
    if (act === 'import') $('#file-import').click();
    if (act === 'export') exportJson();
    if (act === 'backup') openBackupDialog();
    if (act === 'view') toggleViewMode();
    if (act === 'theme') toggleTheme();
    if (act === 'layout') {
      fCols.value = state.layout.cols;
      fRows.value = state.layout.rows;
      fPag.checked = state.layout.paginate;
      dlgLayout.showModal();
    }
    if (act === 'lock') toggleLockTiles();
  };
  syncLockMenu();

  // dialog układu kafelków (pkt 7–8)
  const dlgLayout = $('#dlg-layout');
  const fCols = $('#f-cols'), fRows = $('#f-rows'), fPag = $('#f-paginate');
  // zamknięcie: Esc/backdrop natywnie (closedby="any"), przyciski deklaratywnie (command/commandfor)
  dlgLayout.addEventListener('cancel', () => dlgLayout.close());
  $('#dlg-layout-ok').onclick = async () => {
    dlgLayout.close();
    state.layout = {
      cols: clampInt(parseInt(fCols.value, 10), 1, 12, LAYOUT_DEFAULTS.cols),
      rows: clampInt(parseInt(fRows.value, 10), 1, 12, LAYOUT_DEFAULTS.rows),
      paginate: fPag.checked,
    };
    state.view.pages = {};
    await saveLayout();
    render();
    toast('Layout: {c} × {r}'.replace('{c}', state.layout.cols).replace('{r}', state.layout.rows) + (state.layout.paginate ? ' + ' + 'pages' : ''));
  };

  $('#file-import').onchange = (e) => {
    if (e.target.files[0]) importJson(e.target.files[0]);
    e.target.value = '';
  };
}

/* ---------- 🔒 Lock tiles (0.4.6, todo) ---------- */
// LOCK ON: kafelków nie da się przestawiać — chroni układ przed bałaganem
// (przypadkowe przeciągnięcie = „usunięcie" kafelka z jego miejsca).

function toggleLockTiles() {
  state.lockTiles = !state.lockTiles;
  saveLock();
  syncLockMenu();
  toast(state.lockTiles ? '🔒 Tiles locked' : '🔓 Tiles unlocked');
}

function syncLockMenu() {
  const b = document.querySelector('#settings-menu [data-act="lock"]');
  if (!b) return;
  b.textContent = (state.lockTiles ? '🔒 Lock tiles: ON' : '🔓 Lock tiles: OFF');
  document.body.classList.toggle('tiles-locked', state.lockTiles);
}

document.addEventListener('DOMContentLoaded', init);
