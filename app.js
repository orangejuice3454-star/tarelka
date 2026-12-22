/* Тарелка — подсчёт калорий и белка.
   Данные хранятся в этом браузере (localStorage) и, после входа, в облаке Supabase —
   у каждого человека своя строка, чужие не видны. Без входа — только в браузере.
   Кроме облака в интернет уходят только цифры штрихкода — в открытую базу Open Food Facts. */
'use strict';

const STORE_KEY = 'tarelka.v1';
const MEALS = [
  { id: 'breakfast', name: 'Завтрак',  to: 'в завтрак', color: 'var(--breakfast)' },
  { id: 'lunch',     name: 'Обед',     to: 'в обед',    color: 'var(--lunch)' },
  { id: 'dinner',    name: 'Ужин',     to: 'в ужин',    color: 'var(--dinner)' },
  { id: 'snack',     name: 'Перекус',  to: 'в перекус', color: 'var(--snack)' },
];
const MEAL = Object.fromEntries(MEALS.map(m => [m.id, m]));

/* Справочник средних значений — в файле spravochnik.js (подключается перед этим файлом). */
const AVERAGES = (window.SPRAVOCHNIK || []).map(([name, kcal, protein, portion, unit, also]) => ({ name, kcal, protein, portion, unit: unit || 'шт', also: also || '', avg: true }));

/* ---------- данные ---------- */
function emptyState() {
  return { version: 1, goals: { kcal: 2200, protein: 140, weight: null }, products: [], entries: {}, recent: [], weights: {} };
}
function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return emptyState();
    return normalize(JSON.parse(raw));
  } catch (e) {
    console.warn('Не удалось прочитать данные', e);
    return emptyState();
  }
}
function normalize(d) {
  const s = emptyState();
  if (!d || typeof d !== 'object') throw new Error('Это не копия Тарелки');
  if (!Array.isArray(d.products) || typeof d.entries !== 'object' || d.entries === null) throw new Error('Это не копия Тарелки');
  s.goals.kcal = num(d.goals && d.goals.kcal) || s.goals.kcal;
  s.goals.protein = num(d.goals && d.goals.protein) || s.goals.protein;
  const gw = num(d.goals && d.goals.weight);
  s.goals.weight = gw >= 20 && gw <= 400 ? gw : null;
  if (d.weights && typeof d.weights === 'object') {
    for (const [day, w] of Object.entries(d.weights)) {
      const v = num(w);
      if (/^\d{4}-\d{2}-\d{2}$/.test(day) && v >= 20 && v <= 400) s.weights[day] = Math.round(v * 10) / 10;
    }
  }
  s.products = d.products.filter(p => p && p.id && p.name).map(p => ({
    id: String(p.id), name: String(p.name), kcal: num(p.kcal) || 0, protein: num(p.protein) || 0,
    portion: num(p.portion) || null, unit: p.unit ? String(p.unit) : 'шт',
    barcode: p.barcode ? String(p.barcode) : '', avg: !!p.avg,
    ...(p.dish ? {
      dish: true, dishWeight: num(p.dishWeight) || null,
      ingredients: Array.isArray(p.ingredients) ? p.ingredients.filter(x => x && x.name).map(x => ({
        name: String(x.name), kcal: num(x.kcal) || 0, protein: num(x.protein) || 0, grams: num(x.grams) || 0,
      })) : [],
    } : {}),
  }));
  for (const [day, list] of Object.entries(d.entries)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Array.isArray(list)) continue;
    s.entries[day] = list.filter(e => e && e.id && MEAL[e.meal]).map(e => ({
      id: String(e.id), meal: e.meal, productId: e.productId ? String(e.productId) : '',
      name: String(e.name || 'Без названия'), kcal: num(e.kcal) || 0, protein: num(e.protein) || 0,
      grams: num(e.grams) || 0, avg: !!e.avg, dish: !!e.dish,
    }));
  }
  s.recent = Array.isArray(d.recent) ? d.recent.map(String) : [];
  return s;
}
let state = load();
function saveLocal() { localStorage.setItem(STORE_KEY, JSON.stringify(state)); }
function save() { saveLocal(); cloudChanged(); }
const isEmptyState = s => !s.products.length && !Object.keys(s.entries).length && !Object.keys(s.weights).length;

/* ---------- облако (Supabase): вход по почте и паролю, данные — одна строка на человека ----------
   Ключ ниже — публичный (publishable): он рассчитан на открытый код. Чужие данные защищает
   правило базы «каждый видит только свою строку». Секретного ключа в коде нет и быть не должно. */
const CLOUD_URL = 'https://yzvszeifevnrflisicec.supabase.co';
const CLOUD_KEY = 'sb_publishable__HLKanAJyoL6-KZ866Zq2A_39B5eORr';
const CLOUD_META = 'tarelka.cloud';
let cloud = {};
try { cloud = JSON.parse(localStorage.getItem(CLOUD_META)) || {}; } catch (_) {}
let cloudState = 'idle';   // idle | busy | offline | error
let cloudError = '';
let cloudTimer = null, cloudRetry = null, cloudChain = Promise.resolve();
const saveCloudMeta = () => localStorage.setItem(CLOUD_META, JSON.stringify(cloud));
const loggedIn = () => !!(cloud.session && cloud.session.refresh_token);

function takeSession(j) {
  cloud.session = {
    access_token: j.access_token, refresh_token: j.refresh_token,
    expires_at: (j.expires_at ? j.expires_at * 1000 : Date.now() + (j.expires_in || 3600) * 1000),
    user_id: j.user && j.user.id, email: j.user && j.user.email,
  };
  saveCloudMeta();
}
async function authCall(grant, body) {
  const r = await fetch(`${CLOUD_URL}/auth/v1/token?grant_type=${grant}`, {
    method: 'POST', headers: { apikey: CLOUD_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error_code || j.msg || j.error_description || 'auth'); e.status = r.status; throw e; }
  return j;
}
async function accessToken() {
  const s = cloud.session;
  if (s.access_token && s.expires_at - Date.now() > 60000) return s.access_token;
  try {
    takeSession(await authCall('refresh_token', { refresh_token: s.refresh_token }));
  } catch (e) {
    // Вход протух или отозван — просим войти заново (данные в телефоне при этом остаются).
    if (e.status === 400 || e.status === 401) { cloud.session = null; saveCloudMeta(); showLogin(true); }
    throw e;
  }
  return cloud.session.access_token;
}
async function rest(path, opts = {}) {
  const r = await fetch(`${CLOUD_URL}/rest/v1/${path}`, {
    ...opts,
    headers: { apikey: CLOUD_KEY, Authorization: 'Bearer ' + await accessToken(), 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (!r.ok) { const t = await r.text().catch(() => ''); const e = new Error(`${r.status} ${t.slice(0, 120)}`); e.status = r.status; throw e; }
  return r;
}
async function pullRow() {
  const r = await rest(`tarelka_data?select=data,updated_at&user_id=eq.${cloud.session.user_id}`);
  const rows = await r.json();
  return rows[0] || null;
}
async function pushRow() {
  const changedAt = cloud.changedAt || Date.now();
  await rest('tarelka_data', {
    method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ user_id: cloud.session.user_id, data: state, updated_at: new Date(changedAt).toISOString() }),
  });
  if (cloud.changedAt === changedAt || !cloud.changedAt) cloud.dirty = false;
  cloud.syncedAt = Date.now(); cloud.syncedUser = cloud.session.user_id; saveCloudMeta();
}
function applyRemote(row, note) {
  const data = normalize(row.data);
  cloud.dirty = false; cloud.changedAt = Date.parse(row.updated_at) || Date.now();
  cloud.syncedAt = Date.now(); cloud.syncedUser = cloud.session.user_id; saveCloudMeta();
  if (JSON.stringify(data) === JSON.stringify(state)) return;
  if (!$('#sheet').hidden) closeSheet();
  state = data; saveLocal(); renderAll();
  if (note) toast(note);
}
/* Главная сверка: что новее — облако или телефон. */
async function syncNow() {
  if (!loggedIn()) return;
  const row = await pullRow();
  const me = cloud.session.user_id;
  if (!row) { await pushRow(); return; }                       // в облаке пусто — отправляем своё
  if (cloud.syncedUser !== me) {                               // первый вход на этом устройстве
    if (isEmptyState(state)) { applyRemote(row); return; }
    const remote = normalize(row.data);
    // В облаке пусто (например, вход сначала был с другого устройства) — без вопросов берём данные этого устройства.
    if (isEmptyState(remote)) { cloud.dirty = true; cloud.changedAt = Date.now(); await pushRow(); return; }
    const takeCloud = confirm(
      `В облаке уже есть ваши данные (продуктов и блюд: ${remote.products.length}, дней с едой: ${Object.keys(remote.entries).length}).\n` +
      `На этом устройстве тоже есть данные (продуктов и блюд: ${state.products.length}, дней с едой: ${Object.keys(state.entries).length}).\n\n` +
      `ОК — взять данные из облака (данные этого устройства заменятся).\nОтмена — оставить данные этого устройства (они заменят облачные).`);
    if (takeCloud) applyRemote(row, 'Данные взяты из облака'); else { cloud.dirty = true; cloud.changedAt = Date.now(); await pushRow(); }
    return;
  }
  const remoteAt = Date.parse(row.updated_at) || 0;
  if (!cloud.dirty) { applyRemote(row, 'Подтянуты свежие данные из облака'); return; }
  if (remoteAt > (cloud.changedAt || 0)) applyRemote(row, 'В облаке были более свежие данные — взяты они');
  else await pushRow();
}
function runCloud(job) {
  if (!loggedIn()) return Promise.resolve();
  if (!navigator.onLine) { cloudState = 'offline'; renderCloud(); return Promise.resolve(); }
  cloudChain = cloudChain.then(async () => {
    cloudState = 'busy'; renderCloud();
    try { await job(); cloudState = 'idle'; cloudError = ''; clearTimeout(cloudRetry); }
    catch (e) {
      console.warn('Облако:', e);
      cloudState = navigator.onLine ? 'error' : 'offline';
      cloudError = String(e.message || e);
      clearTimeout(cloudRetry); cloudRetry = setTimeout(() => runCloud(syncNow), 30000);
    }
    renderCloud();
  });
  return cloudChain;
}
function cloudChanged() {
  cloud.dirty = true; cloud.changedAt = Date.now(); saveCloudMeta();
  if (!loggedIn()) return;
  clearTimeout(cloudTimer);
  cloudTimer = setTimeout(() => runCloud(syncNow), 1200);
  renderCloud();
}
function agoText(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'только что';
  if (s < 3600) return `${Math.round(s / 60)} мин назад`;
  if (s < 86400) return `${Math.round(s / 3600)} ч назад`;
  return new Date(t).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
}
function renderCloud() {
  const box = $('#cloud-status'); if (!box) return;
  $('#cloud-in').hidden = !loggedIn(); $('#cloud-out').hidden = loggedIn();
  if (!loggedIn()) return;
  $('#cloud-email').textContent = cloud.session.email || '';
  let text;
  if (cloudState === 'busy') text = 'Сохраняю в облако…';
  else if (cloudState === 'offline') text = cloud.dirty ? 'Нет интернета: изменения сохранены в телефоне и уйдут в облако, когда он появится' : 'Нет интернета';
  else if (cloudState === 'error') text = 'Не получилось связаться с облаком — повторю сам через полминуты. Данные в телефоне целы.';
  else if (cloud.dirty) text = 'Есть изменения — сейчас уйдут в облако';
  else text = cloud.syncedAt ? `Сохранено в облаке: ${agoText(cloud.syncedAt)}` : 'Ещё не сохранялось';
  box.textContent = text;
  box.classList.toggle('is-warn', cloudState === 'error' || cloudState === 'offline');
}

/* Экран входа */
function showLogin(expired) {
  $('#login').hidden = false;
  $('#login-note').textContent = expired ? 'Вход устарел — войдите ещё раз. Данные в телефоне на месте.' : '';
  $('#login-error').textContent = '';
}
function hideLogin() { $('#login').hidden = true; }
async function doLogin(e) {
  e.preventDefault();
  // При вставке из заметок/почты часто прилипают пробел, перенос строки или невидимые символы — убираем их.
  const clean = v => v.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').replace(/\u00A0/g, ' ').trim();
  const email = clean($('#login-email').value), password = clean($('#login-password').value);
  const btn = $('#login-submit'), err = $('#login-error');
  if (!email || !password) { err.textContent = 'Впишите почту и пароль'; return; }
  if (!navigator.onLine) { err.textContent = 'Нет интернета — войти не получится. Можно пока пользоваться без входа.'; return; }
  btn.disabled = true; btn.textContent = 'Вхожу…'; err.textContent = '';
  try {
    const prevUser = cloud.syncedUser;
    takeSession(await authCall('password', { email, password }));
    // На устройстве были данные другого человека — не смешиваем их с этим аккаунтом.
    if (prevUser && prevUser !== cloud.session.user_id) { state = emptyState(); saveLocal(); renderAll(); }
    cloud.skip = false; saveCloudMeta();
    $('#login-password').value = '';
    hideLogin();
    await runCloud(syncNow);
    toast('Вы вошли — данные сохраняются в облаке');
  } catch (ex) {
    err.textContent = ex.status === 400 ? 'Неверная почта или пароль' : 'Не получилось связаться с облаком. Проверьте интернет и попробуйте ещё раз.';
  } finally { btn.disabled = false; btn.textContent = 'Войти'; }
}
async function doLogout() {
  if (cloud.dirty && loggedIn()) await runCloud(syncNow);
  const msg = cloud.dirty
    ? 'Не все изменения успели уйти в облако (нет связи). Если выйти сейчас, они пропадут. Всё равно выйти?'
    : 'Выйти? Данные с этого устройства уберутся, в облаке они останутся — вернутся при следующем входе.';
  if (!confirm(msg)) return;
  const tok = cloud.session && cloud.session.access_token;
  if (tok) fetch(`${CLOUD_URL}/auth/v1/logout?scope=local`, { method: 'POST', headers: { apikey: CLOUD_KEY, Authorization: 'Bearer ' + tok } }).catch(() => {});
  cloud = {}; saveCloudMeta();
  state = emptyState(); saveLocal();
  if (!$('#sheet').hidden) closeSheet();
  renderAll(); renderCloud(); show('day'); showLogin();
}
/* Свёрнутые приёмы пищи (Завтрак, Обед…) — отдельно от данных, в копию не попадает. */
const FOLD_KEY = 'tarelka.folded';
let folded = new Set();
try { folded = new Set(JSON.parse(localStorage.getItem(FOLD_KEY)) || []); } catch (_) {}
function setFolded(id, on) {
  on ? folded.add(id) : folded.delete(id);
  localStorage.setItem(FOLD_KEY, JSON.stringify([...folded]));
}
const recordsWord = n => n % 10 === 1 && n % 100 !== 11 ? 'запись' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'записи' : 'записей';

/* ---------- мелочи ---------- */
function num(v) {
  if (v === null || v === undefined || v === '') return NaN;
  const n = parseFloat(String(v).replace(',', '.').replace(/\s/g, ''));
  return Number.isFinite(n) ? n : NaN;
}
const fmt = n => Math.round(n).toLocaleString('ru-RU');
const fmt1 = n => (Math.round(n * 10) / 10).toLocaleString('ru-RU');
const inputNum = v => (v === undefined || v === null || v === '' || Number.isNaN(v)) ? '' : String(Math.round(v * 10) / 10).replace('.', ',');
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const norm = s => String(s).toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
const $ = sel => document.querySelector(sel);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
function dayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function fromKey(k) { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); }
function addDays(k, n) { const d = fromKey(k); d.setDate(d.getDate() + n); return dayKey(d); }
const todayKey = () => dayKey(new Date());
function dayTitle(k) {
  const t = todayKey();
  if (k === t) return 'Сегодня';
  if (k === addDays(t, -1)) return 'Вчера';
  const s = fromKey(k).toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });
  return s.charAt(0).toUpperCase() + s.slice(1);
}
const portionCalc = (p, grams) => ({ kcal: p.kcal * grams / 100, protein: p.protein * grams / 100 });
const calcText = (per100, grams, quiet) => {
  if (!(grams > 0)) return quiet ? '' : 'Впишите, сколько граммов съели';
  if (!(per100.kcal >= 0) || !(per100.protein >= 0)) return 'Впишите ккал и белок на 100 г';
  const c = portionCalc(per100, grams);
  return `${fmt(c.kcal)} ккал, белок ${fmt1(c.protein)} г`;
};
function dayTotals(k) {
  const list = state.entries[k] || [];
  const byMeal = Object.fromEntries(MEALS.map(m => [m.id, { kcal: 0, protein: 0 }]));
  let kcal = 0, protein = 0;
  for (const e of list) {
    const c = portionCalc(e, e.grams);
    byMeal[e.meal].kcal += c.kcal; byMeal[e.meal].protein += c.protein;
    kcal += c.kcal; protein += c.protein;
  }
  return { kcal, protein, byMeal, count: list.length };
}
let toastTimer;
function toast(msg, action) {
  const t = $('#toast');
  t.replaceChildren(h('span', {}, msg));
  if (action) {
    t.append(h('button', { class: 'toast-btn', onclick: () => { clearTimeout(toastTimer); t.classList.remove('is-on'); action.run(); } }, action.label));
  }
  t.classList.add('is-on');
  t.classList.toggle('has-action', !!action);
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('is-on'), action ? 6000 : 2200);
}

/* ---------- пиксельные картинки 16×16 ----------
   Каждая строка — ряд пикселей: o — оранжевый, d — тёмно-оранжевый, e — тёмный,
   w — светлый, g — серый, p — розовый, точка — пусто. */
const PIXEL_COLORS = { o: '#FF8A00', d: '#B85C00', e: '#141414', w: '#EDE6DA', g: '#9A9286', p: '#FF8FA3' };
const SPRITES = {
  // голодный котик с большими глазами мечтает о рыбке
  catHungry: [
    '................',
    '...........www.w',
    '..........wewwww',
    '...........www.w',
    '................',
    '.oo......oo.....',
    '.ooo....ooo.....',
    '.ooodoodooo.....',
    'oooooooooooo....',
    'ooweooooweoo....',
    'ooeeooooeeoo....',
    'oooooppooooo....',
    'oooooeeooooo....',
    '.ooooeeoooo.....',
    '..oooooooo......',
    '................',
  ],
  // сытый круглый котик, довольные глаза-дуги, рядом рыбий скелетик
  catFull: [
    '................',
    '..........w.w.w.',
    '.........wwwwwww',
    '..........w.w.w.',
    '.oo.......oo....',
    '.ooo.....ooo....',
    '.ooodooodooo....',
    'ooooooooooooo...',
    'ooooooooooooo...',
    'ooeoooooooeoo...',
    'oeoeoooooeoeo...',
    'oppooopoooppo...',
    'ooooeoooeoooo...',
    '.ooooeeeoooo....',
    '..ooooooooo.....',
    '................',
  ],
  // сердечко: в «Моих продуктах» / ещё нет
  heartOn: [
    '.oo.oo.',
    'ooooooo',
    'ooooooo',
    '.ooooo.',
    '..ooo..',
    '...o...',
  ],
  heartOff: [
    '.gg.gg.',
    'g..g..g',
    'g.....g',
    '.g...g.',
    '..g.g..',
    '...g...',
  ],
  // рыбий скелетик — белка ещё мало
  fishBone: [
    '................',
    '................',
    '................',
    '................',
    '................',
    '.ww..w.w.w.w..w.',
    'wwww.w.w.w.w.ww.',
    'wewwwwwwwwwwww..',
    'wwww.w.w.w.w.ww.',
    '.ww..w.w.w.w..w.',
    '................',
    '................',
    '................',
    '................',
    '................',
    '................',
  ],
  // целая рыбка — белок набран
  fish: [
    '................',
    '................',
    '................',
    '................',
    '....wwwwww......',
    '..wwwgwwwwww..w.',
    '.wewwgwwwwwww.ww',
    '.wwwwgwwwwwwwww.',
    '.wwwwgwwwwwww.ww',
    '..wwwgwwwwww..w.',
    '....wwwwww......',
    '................',
    '................',
    '................',
    '................',
    '................',
  ],
};
function spriteSvg(rows) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${rows[0].length} ${rows.length}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('aria-hidden', 'true');
  rows.forEach((row, y) => {
    // соседние пиксели одного цвета рисуем одним прямоугольником
    for (let x = 0; x < row.length;) {
      const c = row[x];
      let w = 1;
      while (row[x + w] === c) w++;
      if (PIXEL_COLORS[c]) {
        const r = document.createElementNS(NS, 'rect');
        r.setAttribute('x', x); r.setAttribute('y', y); r.setAttribute('width', w); r.setAttribute('height', 1);
        r.setAttribute('fill', PIXEL_COLORS[c]);
        svg.append(r);
      }
      x += w;
    }
  });
  return svg;
}
function drawSprites() {
  document.querySelectorAll('[data-sprite]').forEach(el => {
    const rows = SPRITES[el.dataset.sprite];
    if (rows) el.replaceChildren(spriteSvg(rows));
  });
}

/* ---------- экран «День» ---------- */
let currentDay = todayKey();

function renderMeter(prefix, eaten, goal, unit, digits) {
  const f = digits ? fmt1 : fmt;
  const shown = digits ? Math.round(eaten * 10) / 10 : Math.round(eaten);
  $(`#${prefix}-eaten`).textContent = f(eaten);
  $(`#${prefix}-goal`).textContent = fmt(goal);
  // шкала из 20 клеток: заполняем целыми клетками, как полоску здоровья в игре
  const CELLS = 20;
  const cells = Math.min(CELLS, Math.round((shown / goal) * CELLS));
  const fill = $(`#${prefix}-fill`);
  fill.style.width = (cells / CELLS) * 100 + '%';
  fill.style.setProperty('--cells', cells || 1);
  const meter = $(`#meter-${prefix}`);
  const [startIco, endIco] = meter.querySelectorAll('.sprite');
  const done = shown >= goal * 0.95;
  if (startIco) startIco.classList.toggle('is-dim', done);
  if (endIco) endIco.classList.toggle('is-dim', !done);
  const left = Math.round((goal - shown) * (digits ? 10 : 1)) / (digits ? 10 : 1);
  const over = left < 0;
  $(`#meter-${prefix}`).classList.toggle('is-over', over && prefix === 'kcal');
  $(`#${prefix}-left`).textContent = left === 0 ? 'цель достигнута'
    : over ? (prefix === 'kcal' ? `сверх цели ${f(-left)} ${unit}` : `цель перевыполнена на ${f(-left)} ${unit}`)
    : `осталось ${f(left)} ${unit}`;
}

function renderDay() {
  const tot = dayTotals(currentDay);
  $('#day-name').textContent = dayTitle(currentDay);
  $('#to-today').hidden = currentDay === todayKey();
  $('#next-day').style.visibility = currentDay >= todayKey() ? 'hidden' : '';
  renderMeter('kcal', tot.kcal, state.goals.kcal, 'ккал', false);
  renderMeter('protein', tot.protein, state.goals.protein, 'г', true);

  const meals = $('#meals');
  meals.replaceChildren();
  const list = state.entries[currentDay] || [];
  for (const m of MEALS) {
    const mine = list.filter(e => e.meal === m.id);
    const t = tot.byMeal[m.id];
    const isFolded = mine.length > 0 && folded.has(m.id);
    const card = h('section', { class: 'meal' + (isFolded ? ' is-folded' : ''), style: `--meal:${m.color}`, 'aria-label': m.name },
      h('div', { class: 'meal-head' },
        mine.length
          ? h('button', {
              class: 'grow meal-toggle', 'aria-expanded': isFolded ? 'false' : 'true',
              'aria-label': `${m.name}: ${isFolded ? 'развернуть' : 'свернуть'} список`,
              onclick: () => { setFolded(m.id, !isFolded); renderDay(); },
            },
              h('div', { class: 'meal-name' }, h('span', { class: 'fold-mark', 'aria-hidden': 'true' }, isFolded ? '▸' : '▾'), m.name),
              h('div', { class: 'meal-sum' }, `${fmt(t.kcal)} ккал, белок ${fmt1(t.protein)} г` + (isFolded ? ` · ${mine.length} ${recordsWord(mine.length)}` : '')),
            )
          : h('div', { class: 'grow' },
              h('div', { class: 'meal-name' }, m.name),
              h('div', { class: 'meal-sum' }, ''),
            ),
        h('button', { class: 'add-btn', onclick: () => openAdd(m.id), 'aria-label': `Добавить ${m.to}` }, '+ Добавить'),
      ),
    );
    if (mine.length && !isFolded) {
      card.append(h('ul', { class: 'entries' }, mine.map(e => {
        const c = portionCalc(e, e.grams);
        return h('li', { class: 'entry-row' },
          h('button', { class: 'entry', onclick: () => openEntry(e.id) },
            h('span', { class: 'name' }, e.name, e.dish ? h('span', { class: 'tag' }, 'блюдо') : e.avg ? h('span', { class: 'tag' }, 'среднее') : null),
            h('span', { class: 'grams' }, `${fmt(e.grams)} г`),
            h('span', { class: 'kcal' }, `${fmt(c.kcal)} ккал`),
          ),
          (() => {
            const fav = !!favProduct(e);
            return h('button', {
              class: 'fav-btn' + (fav ? ' is-on' : ''), onclick: () => toggleFavorite(e.id),
              'aria-label': fav ? `Убрать из «Моих продуктов»: ${e.name}` : `Добавить в «Мои продукты»: ${e.name}`,
              'aria-pressed': fav ? 'true' : 'false',
            }, spriteSvg(SPRITES[fav ? 'heartOn' : 'heartOff']));
          })(),
          h('button', { class: 'del-btn', onclick: () => deleteEntry(e.id), 'aria-label': `Удалить: ${e.name}` }, '✕'),
        );
      })));
    } else if (m.id === 'breakfast' && tot.count === 0 && state.products.length === 0) {
      card.append(h('p', { class: 'meal-empty' }, 'Нажмите «+ Добавить» и впишите, что съели. Если на продукте нет этикетки — начните писать название, и подставятся средние значения.'));
    }
    meals.append(card);
  }
}

function renderWeek() {
  const wrap = $('#week-bars');
  wrap.replaceChildren();
  const days = [];
  for (let i = 6; i >= 0; i--) days.push(addDays(todayKey(), -i));
  const vals = days.map(k => dayTotals(k));
  const goal = state.goals.kcal;
  const max = Math.max(goal * 1.15, ...vals.map(v => v.kcal));
  const BAR_H = 104;
  const line = h('div', { class: 'week-goal', style: `bottom:${(goal / max) * BAR_H + 36}px` });
  line.title = `Цель ${fmt(goal)} ккал`;
  wrap.append(line);
  days.forEach((k, i) => {
    const v = vals[i];
    const label = fromKey(k).toLocaleDateString('ru-RU', { weekday: 'short' }).replace('.', '');
    const cls = ['wday'];
    if (v.count) cls.push(v.kcal > goal * 1.05 ? 'is-over' : 'is-ok');
    if (k === todayKey()) cls.push('is-current');
    wrap.append(h('button', {
      class: cls.join(' '),
      onclick: () => { currentDay = k; show('day'); },
      'aria-label': `${dayTitle(k)}: ${v.count ? fmt(v.kcal) + ' ккал' : 'нет записей'}`,
    },
      h('span', { class: 'wv' }, v.count ? fmt(v.kcal) : ''),
      h('span', { class: 'col', style: `height:${v.count ? Math.max(4, (v.kcal / max) * BAR_H) : 3}px` }),
      h('span', { class: 'wl' }, label),
    ));
  });
  const filled = vals.filter(v => v.count);
  $('#week-avg').textContent = filled.length
    ? `в среднем ${fmt(filled.reduce((s, v) => s + v.kcal, 0) / filled.length)} ккал в день`
    : 'пока нет записей';
}

/* ---------- выезжающая панель ---------- */
let sheetOnClose = null;
function openSheet(title, body, onClose) {
  if (sheetOnClose && sheetOnClose !== onClose) { const f = sheetOnClose; sheetOnClose = null; f(); }
  $('#sheet-title').textContent = title;
  $('#sheet-body').replaceChildren(body);
  $('#sheet-body').scrollTop = 0;
  $('#sheet').hidden = false;
  $('#sheet-backdrop').hidden = false;
  document.body.style.overflow = 'hidden';
  sheetOnClose = onClose || null;
  const first = body.querySelector('[autofocus]');
  if (first && window.matchMedia('(hover: hover)').matches) setTimeout(() => first.focus(), 30);
}
function closeSheet() {
  $('#sheet').hidden = true;
  $('#sheet-backdrop').hidden = true;
  document.body.style.overflow = '';
  if (sheetOnClose) { const f = sheetOnClose; sheetOnClose = null; f(); }
}

function productMeta(p) {
  if (p.dish) return `${fmt1(p.kcal)} ккал, белок ${fmt1(p.protein)} г на 100 г` + (p.ingredients && p.ingredients.length ? `; ${p.ingredients.length} ингр.` : '');
  return `${fmt1(p.kcal)} ккал, белок ${fmt1(p.protein)} г на 100 г` + (p.portion ? `; 1 ${p.unit || 'шт'} ≈ ${fmt(p.portion)} г` : '');
}
function productTag(p) {
  return p.dish ? h('span', { class: 'tag' }, 'блюдо') : p.avg ? h('span', { class: 'tag' }, 'среднее') : null;
}
function productButton(p, onPick, onDelete) {
  return h('li', { class: onDelete ? 'item-row' : null },
    h('button', { class: 'list-item', onclick: () => onPick(p) },
      h('span', { class: 'grow' }, h('span', { class: 'title' }, p.name, productTag(p)), h('span', { class: 'meta' }, productMeta(p))),
    ),
    onDelete ? h('button', { class: 'del-btn', onclick: () => onDelete(p), 'aria-label': `Удалить: ${p.name}` }, '✕') : null,
  );
}
/* Удалить продукт из «Моих продуктов» (записи в днях остаются) — с «Вернуть». */
function deleteProduct(p) {
  const i = state.products.findIndex(x => x.id === p.id);
  if (i === -1) return;
  const [removed] = state.products.splice(i, 1);
  const recentPos = state.recent.indexOf(removed.id);
  state.recent = state.recent.filter(id => id !== removed.id);
  save(); closeSheet(); renderProducts(); renderDishes(); renderDay();
  toast(removed.dish ? `Блюдо удалено: ${removed.name}` : `Убрано из «Моих продуктов»: ${removed.name}`, {
    label: 'Вернуть',
    run: () => {
      state.products.splice(Math.min(i, state.products.length), 0, removed);
      if (recentPos !== -1) state.recent.splice(Math.min(recentPos, state.recent.length), 0, removed.id);
      save(); renderProducts(); renderDishes(); renderDay(); toast(removed.dish ? 'Блюдо возвращено' : 'Продукт возвращён');
    },
  });
}
function sortedProducts(q) {
  const query = norm(q);
  let list = state.products.slice();
  if (query) list = list.filter(p => norm(p.name).includes(query) || p.barcode === query);
  const rank = id => { const i = state.recent.indexOf(id); return i === -1 ? 1e9 : i; };
  return list.sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name, 'ru'));
}
/* Подсказки по названию: сначала свои продукты, потом справочник средних значений. */
function suggestions(q) {
  const query = norm(q);
  if (query.length < 2) return [];
  // «куриное» находит «куриная», «говядину» — «говядина»: сравниваем по основе слова
  const stem = w => (w.length >= 5 ? w.slice(0, w.length - 2) : w);
  const words = query.split(' ').filter(Boolean).map(stem);
  const hit = (name, also = '') => { const n = norm(name + ' ' + also).replace(/[(),]/g, ' '); return words.every(w => n.includes(w)); };
  const mine = state.products.filter(p => hit(p.name));
  const mineNames = new Set(mine.map(p => norm(p.name)));
  const avg = AVERAGES.filter(a => hit(a.name, a.also) && !mineNames.has(norm(a.name)));
  // выше — где название начинается с запроса, потом — где слово совпало целиком (в названии или других названиях)
  const full = query.split(' ').filter(Boolean);
  const score = x => {
    const words = norm(x.name + ' ' + (x.also || '')).split(/[\s(),]+/);
    const first = norm(x.name).split(/[\s(),]+/)[0];
    return (full.every(w => words.includes(w)) ? 4 : 0)   // слово совпало целиком
      + (first === full[0] ? 2 : 0)                         // и это первое слово названия
      + (norm(x.name).startsWith(query) ? 1 : 0);           // просто начинается так же
  };
  const starts = (a, b) => score(b) - score(a);
  return [...mine.sort(starts).map(p => ({ ...p, mine: true })), ...avg.sort(starts)].slice(0, 7);
}
function lastGrams(productId) {
  if (!productId) return null;
  const days = Object.keys(state.entries).sort().reverse();
  for (const d of days) {
    const e = state.entries[d].slice().reverse().find(x => x.productId === productId);
    if (e) return e.grams;
  }
  return null;
}

/* ---------- подсказки под полем названия ----------
   Закрываются нажатием в любое место мимо них (как в обычных приложениях) или Esc;
   снова появляются, когда продолжают печатать. */
let liveSuggests = [];
document.addEventListener('pointerdown', e => {
  liveSuggests = liveSuggests.filter(s => document.contains(s.el));
  for (const s of liveSuggests) if (!s.el.contains(e.target) && e.target !== s.input) s.close();
}, true);
function makeSuggest(input, onPick) {
  const el = h('ul', { class: 'suggest', role: 'listbox' });
  let closed = false, filled = null;
  const s = {
    el, input,
    close() { closed = true; el.replaceChildren(); },
    setFilled(name) { filled = name ? norm(name) : null; el.replaceChildren(); },
    draw() {
      const quiet = closed || norm(input.value) === filled;
      const list = quiet ? [] : suggestions(input.value);
      if (!quiet && !list.length && norm(input.value).length >= 3) {
        el.replaceChildren(h('li', { class: 'suggest-none' }, 'В справочнике такого нет — впишите ккал и белок с упаковки (или найдите в интернете).'));
        return;
      }
      el.replaceChildren(...list.map(p => h('li', {}, h('button', {
        type: 'button', role: 'option',
        onclick: () => { s.setFilled(p.name); onPick(p); },
      },
        h('span', { class: 'title' }, p.name, h('span', { class: 'tag' }, p.mine ? (p.dish ? 'моё блюдо' : 'мой') : 'среднее')),
        h('span', { class: 'meta' }, productMeta(p)),
      ))));
    },
  };
  input.addEventListener('input', () => { closed = false; s.draw(); });
  input.addEventListener('keydown', e => { if (e.key === 'Escape' && el.children.length) { e.stopPropagation(); s.close(); } });
  liveSuggests.push(s);
  return s;
}

/* ---------- добавить еду (форма по умолчанию) ----------
   pre: { product } — продукт из базы, или { name, kcal, protein, portion, unit, barcode, avg, note }; fromBarcode — пришёл по штрихкоду */
function openAdd(meal, pre = {}) {
  const m = MEAL[meal];
  const src = pre.product || pre;
  let picked = pre.product ? pre.product : null;      // выбранный продукт из своей базы
  let avg = !!src.avg;                                   // значения из справочника средних
  let unit = src.unit || 'шт';
  let barcode = src.barcode || '';

  const name = h('input', { type: 'text', value: src.name || '', autocomplete: 'off', autofocus: !src.name, placeholder: 'Например, творог 5% или яблоко' });
  const kcal = h('input', { type: 'text', inputmode: 'decimal', value: inputNum(src.kcal) });
  const prot = h('input', { type: 'text', inputmode: 'decimal', value: inputNum(src.protein) });
  // граммы при открытии: продукт по штрихкоду — порция с упаковки (нет — 100 г); остальное — 0
  const startGrams = pre.fromBarcode && src.name ? (src.portion || 100) : 0;
  const grams = h('input', { type: 'text', inputmode: 'decimal', value: inputNum(startGrams), autofocus: !!src.name });
  const portion = h('input', { type: 'text', inputmode: 'decimal', value: inputNum(src.portion), placeholder: 'необязательно' });
  const chips = h('div', { class: 'chips' });
  const calc = h('div', { class: 'calc' });
  const avgNote = h('p', { class: 'hint' });
  const err = h('p', { class: 'error', hidden: true });
  const portionLabel = h('span', {});
  const portionField = h('label', { class: 'field' }, portionLabel, portion);
  const keep = h('input', { type: 'checkbox' });
  const keepText = h('span', {});
  const keepRow = h('label', { class: 'check' }, keep, keepText);
  let keepMode = null; // 'new' — продукта нет в базе; 'update' — есть, но цифры другие
  const baseMatch = () => picked || state.products.find(p => norm(p.name) === norm(name.value)) || null;
  // поля показывают цифры с точностью до десятых — сравниваем так же
  const same = (a, b) => Math.abs((a || 0) - (b || 0)) < 0.05;
  const syncKeep = () => {
    const base = baseMatch();
    const po = portion.value.trim() ? num(portion.value) : null;
    let mode = null;
    if (!base) mode = name.value.trim() ? 'new' : null;
    else if (base.dish) mode = null; // блюдо правится через состав во вкладке «Блюда»
    else if (!same(num(kcal.value), base.kcal) || !same(num(prot.value), base.protein) || !same(po || 0, base.portion || 0)) mode = 'update';
    if (mode !== keepMode) {
      keepMode = mode;
      keep.checked = mode === 'update';
      keepText.textContent = mode === 'update' ? 'Поменять цифры и в «Моих продуктах»' : 'Запомнить в «Моих продуктах»';
    }
    keepRow.hidden = !mode;
  };

  const upd = () => {
    calc.textContent = calcText({ kcal: num(kcal.value), protein: num(prot.value) }, num(grams.value), true);
    const po = num(portion.value);
    portionLabel.textContent = `1 ${unit}, г`;
    const dish = picked && picked.dish ? picked : null;
    portionField.hidden = !!dish;
    if (dish && dish.dishWeight > 0) {
      // блюдо: всё / половина / треть / четверть от веса готового блюда
      chips.replaceChildren(...[[1, 'всё блюдо'], [0.5, '½'], [1 / 3, '⅓'], [0.25, '¼']].map(([k, label]) => h('button', {
        class: 'chip', type: 'button',
        onclick: () => { grams.value = inputNum(Math.round(dish.dishWeight * k)); upd(); },
      }, label)));
    } else {
      chips.replaceChildren(...(po > 0 ? [0.5, 1, 2, 3].map(k => h('button', {
        class: 'chip', type: 'button',
        onclick: () => { grams.value = inputNum(Math.round(po * k)); upd(); },
      }, `${k === 0.5 ? '½' : k} ${unit}`)) : []));
    }
    avgNote.hidden = !avg;
    syncKeep();
    avgNote.textContent = 'Средние значения из справочника — это ориентир. Если на упаковке есть цифры, лучше вписать их.';
  };
  const fillFrom = p => {
    name.value = p.name;
    kcal.value = inputNum(p.kcal); prot.value = inputNum(p.protein);
    portion.value = inputNum(p.portion);
    unit = p.unit || 'шт';
    avg = !!p.avg;
    picked = p.mine ? state.products.find(x => x.id === p.id) : null;
    barcode = picked ? picked.barcode : '';
    // из справочника — средний вес 1 шт/порции (если он там есть); свой продукт и прочее — 0
    const g0 = !p.mine && p.avg && p.portion ? p.portion : 0;
    grams.value = g0 ? inputNum(g0) : ''; // пусто с серым «0»: курсор уже в поле, сразу пишешь граммы
    upd();
    grams.focus();
    grams.setSelectionRange(grams.value.length, grams.value.length); // курсор в конце, без выделения
  };
  const sugg = makeSuggest(name, fillFrom);
  sugg.setFilled(src.name);
  name.addEventListener('input', () => {
    // правят название — значит, это уже другой продукт
    if (picked && norm(name.value) !== norm(picked.name)) { picked = null; barcode = ''; }
    syncKeep();
  });
  for (const i of [kcal, prot]) i.addEventListener('input', () => { avg = false; upd(); });
  for (const i of [grams, portion]) i.addEventListener('input', upd);
  // 0 исчезает при нажатии на поле (без выделения) — сразу пишешь своё; ушёл с пустым полем — снова 0
  grams.placeholder = '0';
  grams.addEventListener('focus', () => { if (grams.value.trim() === '0') grams.value = ''; });
  grams.addEventListener('blur', () => { if (!grams.value.trim()) grams.value = '0'; });

  const fail = msg => { err.textContent = msg; err.hidden = false; };
  const add = () => {
    err.hidden = true;
    const n = name.value.trim();
    const k = num(kcal.value), pr = num(prot.value), g = num(grams.value);
    const po = portion.value.trim() ? num(portion.value) : null;
    if (!n) return fail('Впишите, что съели.');
    if (!(k >= 0) || k > 950) return fail('Ккал на 100 г — число от 0 до 950. Нет цифр? Выберите продукт из подсказок под названием.');
    if (!(pr >= 0) || pr > 100) return fail('Белок на 100 г — число от 0 до 100.');
    if (!(g > 0) || g > 5000) return fail('Сколько съели — от 1 до 5000 г.');
    if (po !== null && !(po > 0 && po <= 5000)) return fail(`Вес «1 ${unit}» — от 1 до 5000 г, или оставьте поле пустым.`);

    // в «Мои продукты» — только если отмечена галочка
    syncKeep();
    let prod = baseMatch();
    // цифры не меняли — берём точные значения из «Моих продуктов» (без округления до десятых)
    const exact = prod && keepMode !== 'update';
    const kk = exact ? prod.kcal : k, pp = exact ? prod.protein : pr;
    const data = { name: n, kcal: k, protein: pr, portion: po, unit, avg };
    let saved = '';
    if (prod) {
      if (keepMode === 'update' && keep.checked) { Object.assign(prod, data); saved = ', цифры в «Моих продуктах» обновлены'; }
      if (barcode && !prod.barcode && !state.products.some(p => p.barcode === barcode)) prod.barcode = barcode;
    } else if (keep.checked) {
      if (barcode && state.products.some(p => p.barcode === barcode)) barcode = '';
      prod = { id: uid(), ...data, barcode };
      state.products.push(prod);
      saved = ' и запомнено в «Моих продуктах»';
    }
    (state.entries[currentDay] ||= []).push({
      id: uid(), meal, productId: prod ? prod.id : '', name: n, kcal: kk, protein: pp, grams: g, avg,
      dish: !!(prod && prod.dish),
    });
    if (prod) state.recent = [prod.id, ...state.recent.filter(id => id !== prod.id)].slice(0, 30);
    setFolded(meal, false);
    save(); closeSheet(); renderDay();
    toast(`${n} — добавлено ${m.to}${saved}`);
  };
  grams.addEventListener('keydown', e => { if (e.key === 'Enter') add(); });

  const body = h('div', {},
    h('div', { class: 'top-actions' },
      h('button', { class: 'src-btn', type: 'button', onclick: () => openPick(meal), disabled: state.products.length ? null : true }, 'Мои продукты'),
      h('button', { class: 'src-btn', type: 'button', onclick: () => openBarcode(meal) }, 'Штрихкод'),
      h('button', { class: 'src-btn', type: 'button', onclick: () => openDishPick(meal) }, 'Блюдо'),
    ),
    pre.note ? h('p', { class: 'hint', style: 'margin:0 0 14px' }, pre.note) : null,
    h('label', { class: 'field' }, h('span', {}, 'Что съели'), name),
    sugg.el,
    h('div', { class: 'field-row' },
      h('label', { class: 'field' }, h('span', {}, 'Ккал на 100 г'), kcal),
      h('label', { class: 'field' }, h('span', {}, 'Белок на 100 г'), prot),
    ),
    avgNote,
    // поле «1 шт, г» в форме не показываем: вес штуки берётся из продукта или справочника (для кнопок «½ / 1 / 2 / 3 шт»)
    h('label', { class: 'field' }, h('span', {}, 'Сколько съели, г'), grams),
    chips, calc, keepRow, err,
    h('button', { class: 'btn btn-primary btn-wide', type: 'button', onclick: add }, `Добавить ${m.to}`),
  );
  upd();
  openSheet(`Добавить ${m.to}`, body);
}

/* ---------- конструктор блюда (вкладка «Блюда») ----------
   Собрать или поправить блюдо и сохранить в «Мои блюда».
   opts.dish — блюдо для правки; opts.then(блюдо) — что сделать после сохранения
   (например, вернуться к добавлению в приём пищи). */
function openDish(opts = {}) {
  const editing = opts.dish || null;
  const items = editing && editing.ingredients ? editing.ingredients.map(x => ({ ...x })) : [];
  const title = h('input', { type: 'text', autocomplete: 'off', autofocus: !editing, placeholder: 'Например, плов', value: editing ? editing.name : '' });
  // мини-форма ингредиента
  const iname = h('input', { type: 'text', autocomplete: 'off', placeholder: 'Например, рис (сухой)' });
  const ikcal = h('input', { type: 'text', inputmode: 'decimal' });
  const iprot = h('input', { type: 'text', inputmode: 'decimal' });
  const igrams = h('input', { type: 'text', inputmode: 'decimal' });
  const ierr = h('p', { class: 'error', hidden: true });
  const isugg = makeSuggest(iname, p => {
    iname.value = p.name; ikcal.value = inputNum(p.kcal); iprot.value = inputNum(p.protein);
    igrams.value = inputNum(p.portion || '');
    igrams.focus();
  });
  const list = h('ul', { class: 'ingr' });
  const totals = h('div', { class: 'calc' });
  const sumW = items.reduce((a, x) => a + x.grams, 0);
  const weight = h('input', { type: 'text', inputmode: 'decimal',
    value: editing && editing.dishWeight && Math.round(editing.dishWeight) !== Math.round(sumW) ? inputNum(editing.dishWeight) : '' });
  const err = h('p', { class: 'error', hidden: true });

  const sum = () => {
    let k = 0, p = 0, g = 0;
    for (const it of items) { k += it.kcal * it.grams / 100; p += it.protein * it.grams / 100; g += it.grams; }
    const w = num(weight.value) > 0 ? num(weight.value) : g;
    return { k, p, g, w, per100: w > 0 ? { kcal: k / w * 100, protein: p / w * 100 } : null };
  };
  const draw = () => {
    list.replaceChildren(...items.map((it, i) => h('li', { class: 'ingr-row' },
      h('span', { class: 'grow' },
        h('span', { class: 'title' }, it.name),
        h('span', { class: 'meta' }, `${fmt(it.grams)} г — ${fmt(it.kcal * it.grams / 100)} ккал, белок ${fmt1(it.protein * it.grams / 100)} г`),
      ),
      h('button', { class: 'del-btn', type: 'button', 'aria-label': `Убрать: ${it.name}`, onclick: () => { items.splice(i, 1); draw(); } }, '✕'),
    )));
    const t = sum();
    weight.placeholder = t.g ? `${fmt(t.g)} — сумма ингредиентов` : 'сумма ингредиентов';
    totals.textContent = items.length
      ? `Всё блюдо: ${fmt(t.k)} ккал, белок ${fmt1(t.p)} г, вес ${fmt(t.w)} г. На 100 г: ${fmt1(t.per100.kcal)} ккал, белок ${fmt1(t.per100.protein)} г`
      : 'Добавьте ингредиенты — здесь появится итог блюда';
  };
  const addIngr = () => {
    ierr.hidden = true;
    const n = iname.value.trim(), k = num(ikcal.value), p = num(iprot.value), g = num(igrams.value);
    const fail = msg => { ierr.textContent = msg; ierr.hidden = false; };
    if (!n) return fail('Впишите ингредиент или выберите из подсказок.');
    if (!(k >= 0) || k > 950) return fail('Ккал на 100 г — число от 0 до 950. Нет цифр? Выберите из подсказок.');
    if (!(p >= 0) || p > 100) return fail('Белок на 100 г — число от 0 до 100.');
    if (!(g > 0) || g > 20000) return fail('Сколько граммов положили — от 1 до 20 000.');
    items.push({ name: n, kcal: k, protein: p, grams: g });
    iname.value = ikcal.value = iprot.value = igrams.value = '';
    isugg.setFilled(null);
    draw();
    iname.focus();
  };
  igrams.addEventListener('keydown', e => { if (e.key === 'Enter') addIngr(); });
  weight.addEventListener('input', draw);

  const save_ = () => {
    err.hidden = true;
    const fail = msg => { err.textContent = msg; err.hidden = false; };
    const n = title.value.trim();
    const t = sum();
    if (!n) return fail('Впишите название блюда.');
    if (!items.length) return fail('Добавьте хотя бы один ингредиент.');
    if (weight.value.trim() && !(num(weight.value) > 0)) return fail('Вес готового блюда — число граммов, или оставьте поле пустым.');
    const twin = state.products.find(x => norm(x.name) === norm(n) && (!editing || x.id !== editing.id));
    if (twin) return fail(twin.dish ? `Блюдо «${twin.name}» уже есть — откройте его во вкладке «Блюда».` : `Продукт «${twin.name}» уже есть в «Моих продуктах» — назовите блюдо по-другому.`);
    // без грубого округления — чтобы итог совпадал с расчётом
    const data = {
      name: n, kcal: Math.round(t.per100.kcal * 1000) / 1000, protein: Math.round(t.per100.protein * 1000) / 1000,
      portion: null, unit: 'шт', avg: false, dish: true, dishWeight: Math.round(t.w), ingredients: items.map(x => ({ ...x })),
    };
    let prod;
    if (editing) { prod = state.products.find(x => x.id === editing.id); Object.assign(prod, data); }
    else { prod = { id: uid(), barcode: '', ...data }; state.products.push(prod); }
    save(); renderDishes(); renderProducts();
    toast(editing ? `Блюдо «${n}» сохранено` : `Блюдо «${n}» добавлено в «Мои блюда»`);
    if (opts.then) opts.then(prod); else closeSheet();
  };

  const body = h('div', {},
    h('label', { class: 'field' }, h('span', {}, 'Название блюда'), title),
    h('div', { class: 'section-label' }, 'Ингредиенты'),
    list,
    h('div', { class: 'ingr-form' },
      h('label', { class: 'field' }, h('span', {}, 'Ингредиент'), iname),
      isugg.el,
      h('div', { class: 'field-row three' },
        h('label', { class: 'field' }, h('span', {}, 'Ккал / 100 г'), ikcal),
        h('label', { class: 'field' }, h('span', {}, 'Белок / 100 г'), iprot),
        h('label', { class: 'field' }, h('span', {}, 'Граммы'), igrams),
      ),
      ierr,
      h('button', { class: 'btn btn-wide', type: 'button', onclick: addIngr }, '+ Добавить ингредиент'),
    ),
    h('p', { class: 'hint' }, 'Взвешивайте и вписывайте ингредиенты в том виде, в каком кладёте: крупу — сухой, мясо — сырым.'),
    totals,
    h('label', { class: 'field' }, h('span', {}, 'Вес готового блюда, г'), weight),
    h('p', { class: 'hint' }, 'Взвесьте готовое блюдо без кастрюли: при варке вода выкипает или впитывается. Не знаете — оставьте пустым, посчитаем по сумме ингредиентов.'),
    err,
    h('div', { class: 'sheet-actions' },
      opts.back ? h('button', { class: 'btn', type: 'button', onclick: opts.back }, 'Назад') : null,
      h('button', { class: 'btn btn-primary', type: 'button', onclick: save_ }, 'Сохранить блюдо'),
    ),
  );
  draw();
  openSheet(editing ? 'Блюдо' : 'Собрать блюдо', body);
}

/* Выбрать блюдо для приёма пищи */
function openDishPick(meal) {
  const dishes = state.products.filter(p => p.dish);
  const search = h('input', { class: 'search', type: 'search', placeholder: 'Найти блюдо', autocomplete: 'off', autofocus: dishes.length > 6 });
  const list = h('ul', { class: 'list' });
  const empty = h('div', { class: 'empty' });
  const draw = () => {
    const q = norm(search.value);
    const items = dishes.filter(p => !q || norm(p.name).includes(q)).sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    list.replaceChildren(...items.map(p => productButton(p, pp => openAdd(meal, { product: pp }))));
    empty.hidden = items.length > 0;
    empty.replaceChildren(...(dishes.length
      ? [h('b', {}, 'Ничего не нашлось'), 'Попробуйте другое слово или соберите новое блюдо.']
      : [h('b', {}, 'Блюд пока нет'), 'Соберите блюдо из ингредиентов — оно сохранится во вкладке «Блюда».']));
  };
  search.addEventListener('input', draw);
  const body = h('div', {},
    dishes.length > 6 ? search : null, list, empty,
    h('div', { class: 'sheet-actions', style: 'margin-top:14px' },
      h('button', { class: 'btn', onclick: () => openAdd(meal) }, 'Назад'),
      h('button', { class: 'btn btn-primary', onclick: () => openDish({ back: () => openDishPick(meal), then: d => openAdd(meal, { product: d }) }) }, 'Собрать блюдо'),
    ),
  );
  draw();
  openSheet('Мои блюда', body);
}

/* Выбрать из своих продуктов */
function openPick(meal) {
  const search = h('input', { class: 'search', type: 'search', placeholder: 'Найти в моих продуктах', autocomplete: 'off', autofocus: true });
  const list = h('ul', { class: 'list' });
  const empty = h('div', { class: 'empty' }, h('b', {}, 'Ничего не нашлось'), 'Вернитесь назад и впишите продукт.');
  const draw = () => {
    const items = sortedProducts(search.value).filter(p => !p.dish);
    list.replaceChildren(...items.map(p => productButton(p, pp => openAdd(meal, { product: pp }))));
    empty.hidden = items.length > 0;
  };
  search.addEventListener('input', draw);
  const body = h('div', {},
    search, list, empty,
    h('button', { class: 'btn btn-wide', style: 'margin-top:14px', onclick: () => openAdd(meal) }, 'Назад'),
  );
  draw();
  openSheet('Мои продукты', body);
}

/* ---------- запись: граммы, ккал и белок ---------- */
function deleteEntry(id) {
  const list = state.entries[currentDay] || [];
  const i = list.findIndex(x => x.id === id);
  if (i === -1) return;
  const [removed] = list.splice(i, 1);
  const day = currentDay;
  if (!list.length) delete state.entries[day];
  save(); closeSheet(); renderDay();
  toast(`Удалено: ${removed.name}`, {
    label: 'Вернуть',
    run: () => {
      const back = (state.entries[day] ||= []);
      back.splice(Math.min(i, back.length), 0, removed);
      save(); renderDay(); toast('Запись возвращена');
    },
  });
}
/* Есть ли продукт этой записи в «Моих продуктах» (по связи или по названию). */
function favProduct(e) {
  return state.products.find(p => p.id === e.productId) || state.products.find(p => norm(p.name) === norm(e.name)) || null;
}
function toggleFavorite(id) {
  const e = findEntry(id);
  if (!e) return;
  const prod = favProduct(e);
  if (prod) { deleteProduct(prod); return; }
  const p = { id: uid(), name: e.name, kcal: e.kcal, protein: e.protein, portion: null, unit: 'шт', barcode: '', avg: !!e.avg, ...(e.dish ? { dish: true, ingredients: [] } : {}) };
  state.products.push(p);
  // связываем с продуктом все записи с таким же названием
  for (const list of Object.values(state.entries)) for (const x of list) if (!x.productId && norm(x.name) === norm(p.name)) x.productId = p.id;
  state.recent = [p.id, ...state.recent.filter(x => x !== p.id)].slice(0, 30);
  save(); renderDay(); renderProducts();
  toast(`${p.name} — в «Моих продуктах»`);
}
function findEntry(id) { return (state.entries[currentDay] || []).find(e => e.id === id); }
function openEntry(id) {
  const e = findEntry(id);
  if (!e) return;
  const prod = state.products.find(p => p.id === e.productId);
  const grams = h('input', { type: 'text', inputmode: 'decimal', value: inputNum(e.grams), autofocus: true });
  const kcal = h('input', { type: 'text', inputmode: 'decimal', value: inputNum(e.kcal) });
  const prot = h('input', { type: 'text', inputmode: 'decimal', value: inputNum(e.protein) });
  const alsoProduct = h('input', { type: 'checkbox', checked: true });
  const calc = h('div', { class: 'calc' });
  const err = h('p', { class: 'error', hidden: true });
  const upd = () => { calc.textContent = calcText({ kcal: num(kcal.value), protein: num(prot.value) }, num(grams.value)); };
  for (const i of [grams, kcal, prot]) i.addEventListener('input', upd);
  const fail = msg => { err.textContent = msg; err.hidden = false; };
  const saveIt = () => {
    const g = num(grams.value), k = num(kcal.value), pr = num(prot.value);
    if (!(g > 0) || g > 5000) return fail('Сколько съели — от 1 до 5000 г.');
    if (!(k >= 0) || k > 950) return fail('Ккал на 100 г — число от 0 до 950.');
    if (!(pr >= 0) || pr > 100) return fail('Белок на 100 г — число от 0 до 100.');
    const changed = k !== e.kcal || pr !== e.protein;
    if (changed) e.avg = false;
    e.grams = g; e.kcal = k; e.protein = pr;
    if (changed && prod && alsoProduct.checked) { prod.kcal = k; prod.protein = pr; prod.avg = false; }
    save(); closeSheet(); renderDay(); toast('Запись сохранена');
  };
  const del = () => deleteEntry(id);
  grams.addEventListener('keydown', ev => { if (ev.key === 'Enter') saveIt(); });
  const body = h('div', {},
    h('div', { class: 'picked' }, h('b', {}, e.name), h('span', { class: 'muted' }, MEAL[e.meal].name)),
    h('label', { class: 'field' }, h('span', {}, 'Сколько съели, г'), grams),
    h('div', { class: 'field-row' },
      h('label', { class: 'field' }, h('span', {}, 'Ккал на 100 г'), kcal),
      h('label', { class: 'field' }, h('span', {}, 'Белок на 100 г'), prot),
    ),
    prod ? h('label', { class: 'check' }, alsoProduct, 'Поменять эти цифры и в «Моих продуктах»') : null,
    calc, err,
    h('div', { class: 'sheet-actions' },
      h('button', { class: 'btn btn-danger', onclick: del }, 'Удалить запись'),
      h('button', { class: 'btn btn-primary', onclick: saveIt }, 'Сохранить'),
    ),
  );
  upd();
  openSheet('Запись', body);
}

/* ---------- продукт в базе (экран «Продукты») ---------- */
function openProduct(p) {
  const editing = !!(p && p.id);
  const d = p || {};
  const inp = (val, extra = {}) => h('input', { type: 'text', value: typeof val === 'number' ? inputNum(val) : (val || ''), ...extra });
  const name = inp(d.name, { autocomplete: 'off', autofocus: true });
  const kcal = inp(d.kcal, { inputmode: 'decimal' });
  const prot = inp(d.protein, { inputmode: 'decimal' });
  const portion = inp(d.portion, { inputmode: 'decimal', placeholder: 'необязательно' });
  const barcode = inp(d.barcode, { inputmode: 'numeric', placeholder: 'необязательно' });
  const err = h('p', { class: 'error', hidden: true });
  const fail = msg => { err.textContent = msg; err.hidden = false; };
  const unit = d.unit || 'шт';
  const saveIt = () => {
    const n = name.value.trim();
    const k = num(kcal.value), pr = num(prot.value);
    const po = portion.value.trim() ? num(portion.value) : null;
    const bc = barcode.value.replace(/\D/g, '');
    if (!n) return fail('Впишите название продукта.');
    if (!(k >= 0) || k > 950) return fail('Ккал на 100 г — число от 0 до 950.');
    if (!(pr >= 0) || pr > 100) return fail('Белок на 100 г — число от 0 до 100.');
    if (po !== null && !(po > 0 && po <= 5000)) return fail(`Вес «1 ${unit}» — от 1 до 5000 г, или оставьте поле пустым.`);
    if (bc) {
      const twin = state.products.find(x => x.barcode === bc && x.id !== d.id);
      if (twin) return fail(`Этот штрихкод уже есть у продукта «${twin.name}».`);
    }
    const twinName = state.products.find(x => norm(x.name) === norm(n) && x.id !== d.id);
    if (twinName) return fail(`Продукт «${twinName.name}» уже есть в списке.`);
    const changed = !editing || k !== d.kcal || pr !== d.protein;
    const data = { name: n, kcal: k, protein: pr, portion: po, unit, barcode: bc, avg: changed ? false : !!d.avg };
    if (editing) Object.assign(state.products.find(x => x.id === d.id), data);
    else state.products.push({ id: uid(), ...data });
    save(); closeSheet(); renderProducts(); renderDay();
    toast(editing ? 'Продукт сохранён' : 'Продукт добавлен');
  };
  const del = () => deleteProduct(d);
  const body = h('div', {},
    h('label', { class: 'field' }, h('span', {}, 'Название'), name),
    h('div', { class: 'field-row' },
      h('label', { class: 'field' }, h('span', {}, 'Ккал на 100 г'), kcal),
      h('label', { class: 'field' }, h('span', {}, 'Белок на 100 г'), prot),
    ),
    h('div', { class: 'field-row' },
      h('label', { class: 'field' }, h('span', {}, `1 ${unit}, г`), portion),
      h('label', { class: 'field' }, h('span', {}, 'Штрихкод'), barcode),
    ),
    err,
    h('div', { class: 'sheet-actions' },
      editing ? h('button', { class: 'btn btn-danger', onclick: del }, 'Удалить') : null,
      h('button', { class: 'btn btn-primary', onclick: saveIt }, 'Сохранить продукт'),
    ),
  );
  openSheet(editing ? 'Продукт' : 'Добавить продукт', body);
}

/* ---------- штрихкод: своя база, потом Open Food Facts ---------- */
/* Ответ базы в понятный вид. null — продукта в базе нет. */
function parseOff(j) {
  if (!j || j.status !== 1 || !j.product) return null;
  const pr = j.product, n = pr.nutriments || {};
  let kcal = num(n['energy-kcal_100g']);
  if (!Number.isFinite(kcal) && Number.isFinite(num(n.energy_100g))) kcal = num(n.energy_100g) / 4.184;
  const name = [pr.product_name_ru || pr.product_name || pr.product_name_nl || pr.product_name_en, pr.brands && pr.brands.split(',')[0]]
    .filter(Boolean).join(', ');
  return {
    name: name || '',
    kcal: Number.isFinite(kcal) ? Math.round(kcal * 10) / 10 : '',
    protein: Number.isFinite(num(n.proteins_100g)) ? Math.round(num(n.proteins_100g) * 10) / 10 : '',
    portion: num(pr.serving_quantity) > 0 ? Math.round(num(pr.serving_quantity)) : '',
    unit: 'порция',
  };
}
/* Open Food Facts иногда отвечает ошибкой при перегрузке — пробуем до трёх раз,
   в том числе через второй адрес той же базы. */
async function lookupBarcode(code) {
  const c = encodeURIComponent(code);
  const fields = 'fields=product_name,product_name_ru,product_name_nl,product_name_en,brands,nutriments,serving_quantity';
  const urls = [
    `https://world.openfoodfacts.org/api/v2/product/${c}.json?${fields}`,
    `https://world.openfoodfacts.org/api/v0/product/${c}.json?${fields}`,
    `https://ru.openfoodfacts.org/api/v2/product/${c}.json?${fields}`,
  ];
  let reason = '';
  for (let i = 0; i < urls.length; i++) {
    if (i) await new Promise(r => setTimeout(r, 800));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const r = await fetch(urls[i], { signal: ctrl.signal, cache: 'no-store' });
      if (r.status === 404) {
        // «не найдено» тоже приходит как 404 — но только с ответом в виде JSON
        const j = await r.json().catch(() => null);
        if (j && j.status === 0) return null;
        reason = 'ошибка базы 404';
        continue;
      }
      if (!r.ok) { reason = `ошибка базы ${r.status}`; continue; }
      const j = await r.json().catch(() => null);
      if (!j) { reason = 'база прислала непонятный ответ'; continue; }
      return parseOff(j);
    } catch (e) {
      reason = e.name === 'AbortError' ? 'база долго не отвечала' : 'нет ответа от базы';
      console.warn('Штрихкод, попытка ' + (i + 1), e);
    } finally { clearTimeout(timer); }
  }
  const err = new Error(reason || 'нет ответа от базы');
  err.reason = reason;
  throw err;
}
function openBarcode(meal) {
  const code = h('input', { type: 'text', inputmode: 'numeric', placeholder: 'Цифры под штрихкодом', autocomplete: 'off', autofocus: true, 'aria-label': 'Штрихкод' });
  const err = h('p', { class: 'error', hidden: true });
  const findBtn = h('button', { class: 'btn btn-primary' }, 'Найти');
  let stream = null, scanning = false;
  const stopCam = () => { scanning = false; if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; } };
  const video = h('video', { class: 'scan-video', playsinline: true, muted: true, hidden: true });

  const find = async () => {
    const c = code.value.replace(/\D/g, '');
    err.hidden = true;
    if (c.length < 8) { err.textContent = 'В штрихкоде обычно 8 или 13 цифр — проверьте ещё раз.'; err.hidden = false; return; }
    stopCam();
    const mine = state.products.find(p => p.barcode === c);
    if (mine) { toast('Нашёлся в «Моих продуктах»'); return openAdd(meal, { product: mine, fromBarcode: true }); }
    findBtn.disabled = true; findBtn.textContent = 'Ищу…';
    try {
      const found = await lookupBarcode(c);
      if (!found) openAdd(meal, { barcode: c, note: 'В открытой базе этого штрихкода нет. Впишите данные с упаковки — в следующий раз продукт найдётся сразу.' });
      else openAdd(meal, { ...found, barcode: c, fromBarcode: true, note: 'Нашлось в открытой базе Open Food Facts. Сверьте цифры с упаковкой.' });
    } catch (e) {
      console.warn('Поиск по штрихкоду не удался', e);
      err.replaceChildren(
        `База штрихкодов сейчас не отвечает (${e.reason || 'нет ответа'}; пробовали 3 раза). Попробуйте ещё раз через минуту или впишите продукт сами — цифры штрихкода сохранятся.`,
        h('button', { class: 'btn btn-wide', style: 'margin-top:10px', onclick: () => openAdd(meal, { barcode: c, note: 'Впишите данные с упаковки.' }) }, 'Вписать вручную'),
      );
      err.hidden = false;
      findBtn.disabled = false; findBtn.textContent = 'Найти ещё раз';
    }
  };
  findBtn.addEventListener('click', find);
  code.addEventListener('keydown', e => { if (e.key === 'Enter') find(); });

  // Камера: на iPhone распознаёт подключённый сканер из vendor/ (в Safari своего нет), в Chrome — встроенный
  let camBtn = null;
  const scanHint = h('p', { class: 'hint', hidden: true, style: 'margin:0 0 12px' }, 'Наведите камеру на штрихкод — продукт найдётся сам.');
  const stopScan = () => { stopCam(); video.hidden = true; scanHint.hidden = true; if (camBtn) { camBtn.textContent = 'Сканировать'; camBtn.disabled = false; } };
  if ('BarcodeDetector' in window && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    camBtn = h('button', { class: 'btn btn-primary btn-wide', style: 'margin-bottom:14px' }, 'Сканировать');
    camBtn.addEventListener('click', async () => {
      if (scanning) return stopScan();
      err.hidden = true;
      camBtn.disabled = true; camBtn.textContent = 'Включаю камеру…';
      try {
        const det = new BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e'] });
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        video.srcObject = stream; video.hidden = false; scanHint.hidden = false; await video.play();
        camBtn.disabled = false; camBtn.textContent = 'Остановить камеру';
        scanning = true;
        const tick = async () => {
          if (!scanning) return;
          try {
            const res = await det.detect(video);
            if (res.length) { code.value = res[0].rawValue; return find(); }
          } catch (_) { /* кадр не распознан — пробуем следующий */ }
          setTimeout(tick, 250);
        };
        tick();
      } catch (e) {
        console.warn('Камера', e);
        stopScan();
        err.textContent = e && e.name === 'NotAllowedError'
          ? 'Нет разрешения на камеру. Разрешите доступ к камере (на iPhone: Настройки → Safari → Камера) или впишите цифры вручную.'
          : 'Камера недоступна. Впишите цифры штрихкода вручную.';
        err.hidden = false;
      }
    });
  }
  if (camBtn) code.removeAttribute('autofocus'); // есть камера — не открываем сразу клавиатуру
  const body = h('div', {},
    h('p', { class: 'hint', style: 'margin:0 0 14px' }, camBtn
      ? 'Отсканируйте штрихкод камерой или впишите цифры под полосками. Сначала ищем в «Моих продуктах», потом в открытой базе Open Food Facts.'
      : 'Впишите цифры под полосками штрихкода. Сначала ищем в «Моих продуктах», потом в открытой базе Open Food Facts.'),
    camBtn,
    scanHint,
    video,
    h('label', { class: 'field' }, h('span', {}, 'Штрихкод'), code),
    err,
    h('div', { class: 'sheet-actions' },
      h('button', { class: 'btn', onclick: () => { stopCam(); openAdd(meal); } }, 'Назад'),
      findBtn,
    ),
  );
  openSheet('Штрихкод', body, stopCam);
}

/* ---------- экран «Продукты» ---------- */
function renderProducts() {
  const q = norm($('#products-search').value);
  const list = $('#products-list');
  const all = state.products.filter(p => !p.dish);
  const items = all.filter(p => !q || norm(p.name).includes(q) || p.barcode === q)
    .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  list.replaceChildren(...items.map(p => productButton(p, pp => openProduct(pp), deleteProduct)));
  let empty = $('#products-empty');
  if (!empty) { empty = h('div', { class: 'empty', id: 'products-empty' }); list.after(empty); }
  empty.hidden = items.length > 0;
  empty.replaceChildren(...(all.length
    ? [h('b', {}, 'Ничего не нашлось'), 'Попробуйте другое слово.']
    : [h('b', {}, 'Здесь будут ваши продукты'), 'Отметьте «Запомнить в „Моих продуктах“» при добавлении еды или нажмите «Добавить продукт» — в следующий раз продукт найдётся в пару нажатий.']));
}

/* ---------- экран «Блюда» ---------- */
function renderDishes() {
  const list = $('#dishes-list');
  const items = state.products.filter(p => p.dish).sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  list.replaceChildren(...items.map(p => productButton(p, pp => openDish({ dish: pp }), deleteProduct)));
  $('#dishes-empty').hidden = items.length > 0;
  $('#dishes-hint').hidden = !items.length;
}

/* ---------- экран «Статистика»: вес ---------- */
let weightRange = localStorage.getItem('tarelka.wrange') || '30';
const shortDate = k => fromKey(k).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }).replace('.', '');
const signed = n => (n > 0 ? '+' : n < 0 ? '−' : '') + fmt1(Math.abs(n));
function renderStats() {
  renderWeek();
  const date = $('#weight-date');
  date.max = todayKey();
  if (!date.value || date.value > todayKey()) date.value = todayKey();
  syncWeightForm();
  document.querySelectorAll('#weight-range button').forEach(b => {
    const on = b.dataset.range === weightRange;
    b.classList.toggle('is-on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  renderWeightChart();
  renderWeightList();
}
/* Если на выбранную дату вес уже записан — подставляем его, кнопка «Обновить». */
function syncWeightForm() {
  const w = state.weights[$('#weight-date').value];
  $('#weight-val').value = w ? inputNum(w) : '';
  $('#weight-save').textContent = w ? 'Обновить вес' : 'Записать вес';
}
function saveWeight() {
  const day = $('#weight-date').value, v = num($('#weight-val').value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > todayKey()) { toast('Выберите дату — сегодня или раньше'); return; }
  if (!(v >= 20 && v <= 400)) { toast('Вес — число от 20 до 400 кг, например 82,4'); return; }
  state.weights[day] = Math.round(v * 10) / 10;
  save(); renderStats();
  toast(`Вес ${fmt1(state.weights[day])} кг — ${day === todayKey() ? 'сегодня' : shortDate(day)}`);
}
function deleteWeight(day) {
  const was = state.weights[day];
  if (was === undefined) return;
  delete state.weights[day]; save(); renderStats();
  toast(`Удалено: ${shortDate(day)}, ${fmt1(was)} кг`, {
    label: 'Вернуть', run: () => { state.weights[day] = was; save(); renderStats(); toast('Запись возвращена'); },
  });
}
function renderWeightList() {
  const days = Object.keys(state.weights).sort().reverse().slice(0, 14);
  $('#weight-list-title').hidden = !days.length;
  $('#weight-list').replaceChildren(...days.map((k, i) => {
    const prev = Object.keys(state.weights).sort().reverse()[i + 1];
    const diff = prev ? state.weights[k] - state.weights[prev] : null;
    return h('li', { class: 'item-row' },
      h('button', { class: 'list-item', onclick: () => { $('#weight-date').value = k; syncWeightForm(); $('#weight-form').scrollIntoView({ behavior: 'smooth', block: 'start' }); } },
        h('span', { class: 'grow' },
          h('span', { class: 'title' }, `${fmt1(state.weights[k])} кг`),
          h('span', { class: 'meta' }, dayTitle(k) + (diff !== null && Math.abs(diff) >= 0.05 ? ` · ${signed(diff)} кг` : '')),
        ),
      ),
      h('button', { class: 'del-btn', onclick: () => deleteWeight(k), 'aria-label': `Удалить вес за ${shortDate(k)}` }, '✕'),
    );
  }));
}
/* Диаграмма веса: точки по дням, линия цели. Рисуем сами (SVG), без библиотек. */
function renderWeightChart() {
  const box = $('#weight-chart'), sum = $('#weight-summary');
  const all = Object.keys(state.weights).sort();
  const today = todayKey();
  const from = weightRange === 'all' ? (all[0] || today) : addDays(today, -(Number(weightRange) - 1));
  const pts = all.filter(k => k >= from && k <= today).map(k => ({ k, v: state.weights[k] }));
  const goal = state.goals.weight;
  const last = all.length ? state.weights[all[all.length - 1]] : null;

  if (last === null) sum.textContent = 'Запишите вес — здесь появится, сколько осталось до цели.';
  else if (!goal) sum.textContent = `Сейчас ${fmt1(last)} кг. Цель по весу можно задать в «Настройках».`;
  else {
    const d = Math.round((goal - last) * 10) / 10;
    sum.textContent = `Сейчас ${fmt1(last)} кг · цель ${fmt1(goal)} кг · ` + (d === 0 ? 'цель достигнута' : `осталось ${d < 0 ? 'сбросить' : 'набрать'} ${fmt1(Math.abs(d))} кг`);
  }
  if (!pts.length) {
    box.replaceChildren(h('div', { class: 'wchart-empty' }, all.length ? 'За этот срок записей веса нет' : 'Пока нет записей веса'));
    return;
  }
  const W = 640, H = 300, L = 64, R = 34, T = 50, B = 44;
  const vals = pts.map(p => p.v).concat(goal ? [goal] : []);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = Math.max(0.6, (hi - lo) * 0.15);
  lo -= pad; hi += pad;
  if (hi - lo < 2) { const c = (hi + lo) / 2; lo = c - 1; hi = c + 1; }
  const spanDays = Math.max(1, (fromKey(today) - fromKey(from)) / 864e5);
  const x = k => pts.length === 1 && from === today ? L + (W - L - R) / 2 : L + ((fromKey(k) - fromKey(from)) / 864e5) / spanDays * (W - L - R);
  const y = v => T + (hi - v) / (hi - lo) * (H - T - B);
  const step = [0.5, 1, 2, 5, 10, 20].find(s => (hi - lo) / s <= 5) || 50;
  let svg = '';
  for (let g = Math.ceil(lo / step) * step; g <= hi; g += step) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(g)}" y2="${y(g)}" class="wc-grid"/><text x="${L - 10}" y="${y(g) + 7}" text-anchor="end" class="wc-ax">${fmt1(g)}</text>`;
  }
  svg += `<text x="${L}" y="${H - 8}" class="wc-ax">${shortDate(from)}</text><text x="${W - R}" y="${H - 8}" text-anchor="end" class="wc-ax">${shortDate(today)}</text>`;
  if (pts.length > 1) svg += `<polyline class="wc-line" points="${pts.map(p => `${x(p.k)},${y(p.v)}`).join(' ')}"/>`;
  // линия цели — поверх линии веса (иначе вес её закрывает, когда опускается ниже цели), но под точками
  if (goal) svg += `<line x1="${L}" x2="${W - R}" y1="${y(goal)}" y2="${y(goal)}" class="wc-goal"/>`;
  const sz = pts.length > 45 ? 6 : 10;
  for (const p of pts) svg += `<rect class="wc-dot" x="${x(p.k) - sz / 2}" y="${y(p.v) - sz / 2}" width="${sz}" height="${sz}"><title>${shortDate(p.k)}: ${fmt1(p.v)} кг</title></rect>`;
  // подпись текущего веса — на тёмной плашке; над точкой, а если линия приходит сверху или мало места — под ней
  const lp = pts[pts.length - 1], prev = pts[pts.length - 2];
  const txt = fmt1(lp.v), bw = txt.length * 15 + 16, bh = 32;
  const px = x(lp.k), py = y(lp.v);
  const bx = Math.min(Math.max(px - bw / 2, L), W - 4 - bw);
  // сколько точек и отрезков линии попадёт под плашку — выбираем место, где их меньше
  const hits = by => {
    if (by < 2 || by + bh > H - B + 8) return 1e6;
    let n = 0;
    const inBox = (qx, qy) => qx >= bx - 8 && qx <= bx + bw + 8 && qy >= by - 8 && qy <= by + bh + 8;
    for (let i = 0; i < pts.length; i++) {
      const ax = x(pts[i].k), ay = y(pts[i].v);
      if (inBox(ax, ay)) n++;
      if (i) { const bx2 = x(pts[i - 1].k), by2 = y(pts[i - 1].v); if (inBox((ax + bx2) / 2, (ay + by2) / 2)) n++; }
    }
    if (goal && y(goal) >= by - 4 && y(goal) <= by + bh + 4) n += 2;   // не класть плашку на линию цели
    return n;
  };
  const up = py - 14 - bh, down = py + 14;
  // варианты: над точкой, под точкой, а если рядом линия цели — целиком над ней или под ней
  const cands = [[up, hits(up) + (prev && prev.v > lp.v ? 1 : 0)], [down, hits(down)]];
  if (goal) { const gy0 = y(goal); cands.push([gy0 - 10 - bh, hits(gy0 - 10 - bh) + 0.5], [gy0 + 10, hits(gy0 + 10) + 0.5]); }
  const by = cands.reduce((a, b) => (b[1] < a[1] ? b : a))[0];
  svg += `<rect class="wc-last-bg" x="${bx}" y="${by}" width="${bw}" height="${bh}"/><text x="${bx + bw / 2}" y="${by + 24}" text-anchor="middle" class="wc-last">${txt}</text>`;
  // подпись цели — на тёмной плашке, в том углу у линии цели, где нет точек, линии веса и плашки текущего веса
  if (goal) {
    const gt = `цель ${fmt1(goal)}`, gw = gt.length * 12 + 12, gh = 26, gy = y(goal);
    const busy = (rx, ry) => {
      if (ry < 2 || ry + gh > H - B + 8) return 1e6;
      const inBox = (qx, qy, m) => qx >= rx - m && qx <= rx + gw + m && qy >= ry - m && qy <= ry + gh + m;
      let n = 0;
      for (let i = 0; i < pts.length; i++) {
        const ax = x(pts[i].k), ay = y(pts[i].v);
        if (inBox(ax, ay, 8)) n += 2;
        if (i) for (let t = 1; t < 8; t++) {           // отрезок линии веса — по нескольким точкам на нём
          const qx = ax + (x(pts[i - 1].k) - ax) * t / 8, qy = ay + (y(pts[i - 1].v) - ay) * t / 8;
          if (inBox(qx, qy, 4)) { n++; break; }
        }
      }
      if (rx < bx + bw + 6 && rx + gw > bx - 6 && ry < by + bh + 6 && ry + gh > by - 6) n += 5;
      return n;
    };
    const spots = [[W - R - gw, gy - 6 - gh], [W - R - gw, gy + 6], [L + 4, gy - 6 - gh], [L + 4, gy + 6]];
    let best = spots[0], bestN = busy(...spots[0]);
    for (const sp of spots.slice(1)) { const n = busy(...sp); if (n < bestN) { best = sp; bestN = n; } }
    const [gx, gyy] = best;
    svg += `<rect class="wc-goal-bg" x="${gx}" y="${gyy}" width="${gw}" height="${gh}"/><text x="${gx + gw / 2}" y="${gyy + 19}" text-anchor="middle" class="wc-goal-t">${gt}</text>`;
  }
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Изменение веса: ${pts.length} записей, последняя ${fmt1(lp.v)} кг">${svg}</svg>`;
}

/* ---------- экран «Настройки» ---------- */
function renderSettings() {
  renderCloud();
  $('#goal-kcal').value = state.goals.kcal;
  $('#goal-protein').value = state.goals.protein;
  $('#goal-weight').value = state.goals.weight ? inputNum(state.goals.weight) : '';
}
function exportData() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `tarelka-kopiya-${todayKey()}.json` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('Копия скачана');
}
function importData(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = normalize(JSON.parse(reader.result));
      const days = Object.keys(data.entries).length;
      const wn = Object.keys(data.weights).length;
      if (!confirm(`Заменить текущие данные копией? В копии ${data.products.length} продуктов, записи еды за ${days} дн.${wn ? ` и ${wn} записей веса` : ''}.`)) return;
      state = data; save();
      renderAll();
      toast('Копия загружена');
    } catch (e) {
      toast('Этот файл не подходит: нужна копия, скачанная из Тарелки');
    }
  };
  reader.readAsText(file);
}

/* ---------- переключение экранов ---------- */
function show(screen) {
  for (const s of ['day', 'products', 'dishes', 'stats', 'settings']) $('#screen-' + s).hidden = s !== screen;
  document.querySelectorAll('.tab').forEach(t => {
    const on = t.dataset.screen === screen;
    t.classList.toggle('is-active', on);
    if (on) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
  });
  if (screen === 'products') renderProducts();
  if (screen === 'dishes') renderDishes();
  if (screen === 'settings') renderSettings();
  if (screen === 'stats') renderStats();
  if (screen === 'day') renderDay();
  window.scrollTo(0, 0);
}
function renderAll() { renderDay(); renderProducts(); renderDishes(); renderStats(); renderSettings(); }

document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => show(t.dataset.screen)));
$('#prev-day').addEventListener('click', () => { currentDay = addDays(currentDay, -1); renderDay(); });
$('#next-day').addEventListener('click', () => { if (currentDay < todayKey()) { currentDay = addDays(currentDay, 1); renderDay(); } });
$('#to-today').addEventListener('click', () => { currentDay = todayKey(); renderDay(); });
$('#sheet-close').addEventListener('click', closeSheet);
$('#sheet-backdrop').addEventListener('click', closeSheet);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#sheet').hidden) closeSheet(); });
$('#products-search').addEventListener('input', renderProducts);
$('#new-product-top').addEventListener('click', () => openProduct(null));
$('#new-dish-top').addEventListener('click', () => openDish());
$('#goals-form').addEventListener('submit', e => {
  e.preventDefault();
  const k = num($('#goal-kcal').value), p = num($('#goal-protein').value);
  const wRaw = $('#goal-weight').value.trim(), w = num(wRaw);
  if (!(k >= 500 && k <= 10000) || !(p >= 10 && p <= 500)) { toast('Цель: калории от 500 до 10 000, белок от 10 до 500 г'); return; }
  if (wRaw && !(w >= 20 && w <= 400)) { toast('Цель по весу — от 20 до 400 кг, или оставьте поле пустым'); return; }
  state.goals = { kcal: Math.round(k), protein: Math.round(p), weight: wRaw ? Math.round(w * 10) / 10 : null };
  save(); renderDay(); renderStats(); toast('Цели сохранены');
});
$('#export-btn').addEventListener('click', exportData);
$('#weight-form').addEventListener('submit', e => { e.preventDefault(); saveWeight(); });
$('#weight-date').addEventListener('change', syncWeightForm);
$('#weight-range').addEventListener('click', e => {
  const b = e.target.closest('button[data-range]'); if (!b) return;
  weightRange = b.dataset.range; localStorage.setItem('tarelka.wrange', weightRange); renderStats();
});
$('#import-btn').addEventListener('click', () => $('#import-file').click());
$('#import-file').addEventListener('change', e => { const f = e.target.files[0]; if (f) importData(f); e.target.value = ''; });
let lastToday = todayKey();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') runCloud(syncNow);
  if (document.visibilityState === 'visible' && todayKey() !== lastToday) {
    if (currentDay === lastToday) currentDay = todayKey();
    lastToday = todayKey(); renderDay(); $('#weight-date').value = ''; renderStats();
  }
});

$('#login-form').addEventListener('submit', doLogin);
$('#login-skip').addEventListener('click', () => { cloud.skip = true; saveCloudMeta(); hideLogin(); renderCloud(); });
$('#cloud-login').addEventListener('click', () => showLogin());
$('#cloud-logout').addEventListener('click', doLogout);
window.addEventListener('online', () => runCloud(syncNow));
window.addEventListener('offline', () => { if (loggedIn()) { cloudState = 'offline'; renderCloud(); } });

drawSprites();
renderAll();
if (loggedIn()) runCloud(syncNow);
else if (!cloud.skip) showLogin();
