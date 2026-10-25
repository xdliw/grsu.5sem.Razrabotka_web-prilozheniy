'use strict';
/* =====================================================================
   Веб-Дозор: симулятор блокировщика рекламы
   Хранилища:
     Cookie          — VIP-статус (сам исчезает через 5 минут)
     sessionStorage  — XP, трафик, очки (живут до закрытия вкладки)
     localStorage    — имя игрока и тема (живут всегда)
     IndexedDB       — журнал угроз threat_logs и коллекция сигнатур
   ===================================================================== */

const $ = sel => document.querySelector(sel);
const arena = $('#arena');
const quarantine = $('#quarantine');
const overlay = $('#overlay');

const CFG = {
  maxXP: 100,
  trafficLimit: 500,      // МБ, при превышении — проигрыш
  vipStreak: 10,          // закрытий подряд без промахов для VIP
  vipSeconds: 300,        // VIP живёт 5 минут
  captchaEvery: 60000     // капча раз в минуту
};

// Каталог сигнатур (что собирается в коллекцию IndexedDB)
const SIGNATURES = {
  popup:   { name: 'Adware.PopUp.Gen',   points: 10 },
  toast:   { name: 'Spam.PushNotify',    points: 8 },
  video:   { name: 'Adware.AutoPlay',    points: 15 },
  trojan:  { name: 'Trojan.FakeConfig',  points: 20 },
  captcha: { name: 'Phish.CaptchaTrap',  points: 25 }
};

const POPUP_TITLES = ['ВЫ ВЫИГРАЛИ!', 'Внимание!', 'Ваш ПК заражён', 'Срочно!', 'Только сегодня'];
const POPUP_TEXTS = [
  'Вы 1 000 000-й посетитель! Заберите iPhone прямо сейчас.',
  'Обнаружено 37 вирусов. Нажмите, чтобы удалить.',
  'Фильм в HD без регистрации — скачайте плеер.',
  'Горячие скидки 99% только в ближайшие 5 минут!',
  'Ваш браузер устарел. Обновите его немедленно.'
];
const TROJAN_FILES = [
  ['📄', 'config.ini.exe'], ['🗜️', 'crack_setup.zip'], ['📄', 'settings.bat'],
  ['🗜️', 'free_movie.rar'], ['📄', 'driver_update.js']
];

const rand = (a, b) => Math.random() * (b - a) + a;
const pick = arr => arr[Math.floor(Math.random() * arr.length)];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/* ================= sessionStorage: XP, трафик, очки ================= */
const session = {
  get: (key, def) => {
    const v = sessionStorage.getItem(key);
    return v === null ? def : Number(v);
  },
  set: (key, value) => sessionStorage.setItem(key, String(value))
};
let xp = session.get('wd_xp', CFG.maxXP);
let traffic = session.get('wd_traffic', 0);
let score = session.get('wd_score', 0);

function saveSession() {
  session.set('wd_xp', xp);
  session.set('wd_traffic', Math.round(traffic * 10) / 10);
  session.set('wd_score', score);
}

/* ================= Cookie: VIP-статус ================= */
function setVIP() {
  const until = Date.now() + CFG.vipSeconds * 1000;
  document.cookie = `wd_vip=${until}; max-age=${CFG.vipSeconds}; path=/; SameSite=Lax`;
}
function vipSecondsLeft() {
  const m = document.cookie.match(/(?:^|;\s*)wd_vip=(\d+)/);
  return m ? Math.max(0, Math.ceil((Number(m[1]) - Date.now()) / 1000)) : 0;
}
const isVIP = () => vipSecondsLeft() > 0;

/* ================= localStorage: настройки ================= */
const SETTINGS_KEY = 'wd_settings';
function loadSettings() {
  try {
    return { theme: 'dark', name: '', ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch {
    return { theme: 'dark', name: '' };
  }
}
let settings = loadSettings();

// Настройки меняют классы на <body> без перезагрузки
function applySettings() {
  const body = document.body;
  body.classList.remove('theme-dark', 'theme-light', 'theme-matrix');
  body.classList.add('theme-' + settings.theme);
  body.classList.toggle('player-named', !!settings.name);
  body.classList.toggle('player-guest', !settings.name);
  $('#playerName').textContent = settings.name || 'Гость';
}
function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  applySettings();
}

$('#nameInput').value = settings.name;
$('#themeSelect').value = settings.theme;
$('#nameInput').addEventListener('input', e => { settings.name = e.target.value.trim(); saveSettings(); });
$('#themeSelect').addEventListener('change', e => { settings.theme = e.target.value; saveSettings(); });
// Если настройки изменили в другой вкладке
window.addEventListener('storage', e => {
  if (e.key !== SETTINGS_KEY) return;
  settings = loadSettings();
  $('#nameInput').value = settings.name;
  $('#themeSelect').value = settings.theme;
  applySettings();
});
applySettings();

/* ================= IndexedDB: журнал и сигнатуры ================= */
let db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('WebDozorDB', 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('threat_logs')) {
        const logs = d.createObjectStore('threat_logs', { keyPath: 'id', autoIncrement: true });
        logs.createIndex('type', 'type');
      }
      if (!d.objectStoreNames.contains('signatures')) {
        d.createObjectStore('signatures', { keyPath: 'type' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
const reqToPromise = req => new Promise((res, rej) => {
  req.onsuccess = () => res(req.result);
  req.onerror = () => rej(req.error);
});
const txDone = tx => new Promise((res, rej) => {
  tx.oncomplete = res;
  tx.onerror = () => rej(tx.error);
  tx.onabort = () => rej(tx.error);
});

// Асинхронная запись «пойманной угрозы»
async function logThreat(type, points) {
  if (!db) return;
  const tx = db.transaction(['threat_logs', 'signatures'], 'readwrite');
  const done = txDone(tx);
  const now = new Date().toISOString();
  tx.objectStore('threat_logs').add({
    type, signature: SIGNATURES[type].name, points, player: settings.name || 'Гость', time: now
  });
  const sigStore = tx.objectStore('signatures');
  const current = await reqToPromise(sigStore.get(type));
  sigStore.put(current
    ? { ...current, count: current.count + 1, lastSeen: now }
    : { type, name: SIGNATURES[type].name, count: 1, firstSeen: now, lastSeen: now });
  await done;
  renderDB();
}

async function renderDB() {
  if (!db) return;
  const tx = db.transaction(['threat_logs', 'signatures'], 'readonly');
  const logs = tx.objectStore('threat_logs');
  const [count, sigs] = await Promise.all([
    reqToPromise(logs.count()),
    reqToPromise(tx.objectStore('signatures').getAll())
  ]);
  // Последние 5 записей — курсор в обратном порядке
  const last = [];
  await new Promise(resolve => {
    const cur = logs.openCursor(null, 'prev');
    cur.onsuccess = () => {
      const c = cur.result;
      if (c && last.length < 5) { last.push(c.value); c.continue(); } else resolve();
    };
  });

  $('#logCount').textContent = count;
  const list = $('#logList');
  list.replaceChildren(...last.map(l =>
    el('li', '', `${new Date(l.time).toLocaleTimeString('ru-RU')} — ${l.signature} (+${l.points})`)));

  const found = Object.fromEntries(sigs.map(s => [s.type, s]));
  $('#signatures').replaceChildren(...Object.keys(SIGNATURES).map(type => {
    const li = el('li', found[type] ? '' : 'locked');
    li.append(el('span', '', found[type] ? SIGNATURES[type].name : '??? не обнаружена'),
              el('b', '', found[type] ? '×' + found[type].count : '0'));
    return li;
  }));
}

$('#clearDb').addEventListener('click', async () => {
  if (!db || !confirm('Удалить журнал и коллекцию сигнатур?')) return;
  const tx = db.transaction(['threat_logs', 'signatures'], 'readwrite');
  tx.objectStore('threat_logs').clear();
  tx.objectStore('signatures').clear();
  await txDone(tx);
  renderDB();
});

/* ================= Состояние игры ================= */
const ads = new Map();       // id -> объект угрозы
let uid = 0;
let running = false;
let captchaActive = false;
let streak = 0;
let elapsed = 0;             // секунд с начала игры
let speedMult = 1;           // «Разрешить» удваивает скорость появления
let spawnTimer = null, tickTimer = null, captchaTimer = null;

/* ================= Отрисовка HUD ================= */
function renderHUD() {
  const xpPct = Math.max(0, xp) / CFG.maxXP * 100;
  $('#xpBar').style.width = xpPct + '%';
  $('#xpBar').classList.toggle('low', xpPct <= 30);
  $('#xpText').textContent = Math.max(0, xp);
  $('#trafficText').textContent = `${Math.floor(traffic)} / ${CFG.trafficLimit} МБ`;
  $('#scoreText').textContent = score;
  $('#streakText').textContent = isVIP() ? 'VIP активен' : `${streak} / ${CFG.vipStreak}`;
  const left = vipSecondsLeft();
  $('#vipText').textContent = left
    ? `x2 очки, ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
    : 'нет';
  document.body.classList.toggle('vip', left > 0);
}

let msgTimer = null;
function flash(text, kind = '') {
  const m = $('#message');
  m.textContent = text;
  m.className = 'message show ' + kind;
  clearTimeout(msgTimer);
  msgTimer = setTimeout(() => m.classList.remove('show'), 1400);
}

/* ================= Изменение показателей ================= */
function damage(amount, text) {
  xp = Math.max(0, xp - amount);
  streak = 0;
  saveSession();
  renderHUD();
  flash(`${text} −${amount} XP`, 'bad');
  arena.classList.remove('shake');
  void arena.offsetWidth;            // перезапуск анимации
  arena.classList.add('shake');
  checkGameOver();
}
function addTraffic(mb) {
  traffic += mb;
  saveSession();
  checkGameOver();
}

/* ================= Генерация угроз (DOM) ================= */
function placeAd(ad) {
  ad.el.dataset.id = ad.id;
  ad.el.classList.add('ad', ad.type);
  ads.set(ad.id, ad);
  arena.append(ad.el);
  keepInside(ad);
  void ad.el.offsetWidth;            // чтобы сработал transition
  ad.el.classList.add('visible');
}

// Не даём баннеру и трояну выйти за края арены (например, после изменения размера окна)
function keepInside(ad) {
  if (ad.type !== 'popup' && ad.type !== 'trojan') return;
  const maxX = Math.max(0, arena.clientWidth - ad.el.offsetWidth);
  const x = parseFloat(ad.el.style.left) || 0;
  ad.el.style.left = Math.min(Math.max(0, x), maxX) + 'px';
  if (ad.type === 'popup') {         // троян падает сам, его по вертикали не трогаем
    const maxY = Math.max(0, arena.clientHeight - ad.el.offsetHeight);
    const y = parseFloat(ad.el.style.top) || 0;
    ad.el.style.top = Math.min(Math.max(0, y), maxY) + 'px';
  }
}
window.addEventListener('resize', () => ads.forEach(keepInside));

function createPopup() {
  const box = el('div');
  const real = Math.random() < 0.6;
  const head = el('div', 'ad-head');
  head.append(el('span', '', pick(POPUP_TITLES)));
  const x = el('button', 'ad-x', '✕');
  x.type = 'button';
  x.dataset.action = real ? 'close' : 'fake-close';
  if (!real) { x.classList.add('fake'); x.textContent = '[X]'; }
  head.append(x);
  const bait = el('button', 'ad-bait', 'Скачать бесплатно');
  bait.type = 'button';
  bait.dataset.action = 'bait';
  box.append(head, el('p', 'ad-text', pick(POPUP_TEXTS)), bait);
  if (!real) {
    // У обманного баннера настоящий крестик маленький и спрятан в углу
    const tiny = el('button', 'ad-x tiny', '✕');
    tiny.type = 'button';
    tiny.dataset.action = 'close';
    box.append(tiny);
  }
  box.style.left = rand(0, Math.max(0, arena.clientWidth - 250)) + 'px';
  box.style.top = rand(40, Math.max(40, arena.clientHeight - 200)) + 'px';
  placeAd({ id: String(++uid), type: 'popup', el: box, born: Date.now(), life: 9000 });
}

function createToast() {
  const box = el('div', pick(['tl', 'tr', 'bl']));
  box.append(el('b', '', 'free-films-hd.pirate'),
             el('div', '', 'запрашивает разрешение на показ уведомлений'));
  const actions = el('div', 'toast-actions');
  const allow = el('button', 'toast-allow', 'Разрешить');
  const block = el('button', 'toast-block', 'Блокировать');
  allow.type = block.type = 'button';
  allow.dataset.action = 'allow';
  block.dataset.action = 'block';
  actions.append(allow, block);
  box.append(actions);
  box.style.margin = `${rand(0, 60)}px ${rand(0, 40)}px`;   // чтобы не ложились ровно друг на друга
  placeAd({ id: String(++uid), type: 'toast', el: box, born: Date.now(), life: 6000 });
}

function createVideo() {
  const box = el('div');
  box.append(el('span', 'play', '▶'), el('span', '', 'Реклама: казино «Удача»'));
  const close = el('button', 'video-close', 'Закрыть рекламу');
  close.type = 'button';
  close.dataset.action = 'video-close';
  box.append(close);
  const ad = {
    id: String(++uid), type: 'video', el: box, born: Date.now(), life: 0,
    w: 170, cx: rand(150, arena.clientWidth - 150), cy: rand(120, arena.clientHeight - 120)
  };
  sizeVideo(ad);
  placeAd(ad);
}
function sizeVideo(ad) {
  const h = ad.w * 9 / 16;
  Object.assign(ad.el.style, {
    width: ad.w + 'px', height: h + 'px', left: (ad.cx - ad.w / 2) + 'px', top: (ad.cy - h / 2) + 'px'
  });
}

function createTrojan() {
  const [icon, name] = pick(TROJAN_FILES);
  const box = el('div');
  box.draggable = true;
  box.append(el('span', 'icon', icon), el('span', '', name), el('span', 'timer', ''));
  const ad = {
    id: String(++uid), type: 'trojan', el: box, born: Date.now(), life: 12000,
    y: -10, speed: rand(25, 55), dragging: false
  };
  box.style.left = rand(10, Math.max(10, arena.clientWidth - 260)) + 'px';   // не над карантином
  box.style.top = ad.y + 'px';
  placeAd(ad);
}

function spawnRandom() {
  const r = Math.random();
  if (r < 0.45) createPopup();
  else if (r < 0.65) createToast();
  else if (r < 0.8) createVideo();
  else createTrojan();
}

function scheduleSpawn() {
  const base = Math.max(700, 2200 - elapsed * 10);   // со временем быстрее
  spawnTimer = setTimeout(() => {
    if (!running) return;
    spawnRandom();
    scheduleSpawn();
  }, Math.max(250, base / speedMult));
}

/* ================= Удаление и обезвреживание ================= */
function removeAd(ad, instant = false) {
  if (!ads.has(ad.id)) return;
  ads.delete(ad.id);
  if (instant) { ad.el.remove(); return; }
  ad.el.classList.add('closing');
  setTimeout(() => ad.el.remove(), 260);
}

function neutralize(ad) {
  const points = SIGNATURES[ad.type].points * (isVIP() ? 2 : 1);
  score += points;
  streak++;
  if (streak >= CFG.vipStreak && !isVIP()) {
    setVIP();
    streak = 0;
    flash('VIP на 5 минут: очки x2', 'good');
  } else {
    flash(`${SIGNATURES[ad.type].name} обезврежен +${points}`, 'good');
  }
  saveSession();
  renderHUD();
  removeAd(ad);
  logThreat(ad.type, points).catch(console.error);
}

function infect(ad, amount, text) {
  removeAd(ad);
  damage(amount, text);
}

/* ================= Делегирование событий на #arena ================= */
arena.addEventListener('click', e => {
  if (!running) return;
  if (e.target.closest('.overlay, .captcha, .quarantine')) return;
  if (captchaActive) { flash('Баннеры неуязвимы, пока не решена капча', 'bad'); return; }

  const adEl = e.target.closest('.ad');
  if (!adEl) {                       // клик мимо баннера
    streak = 0;
    renderHUD();
    flash('Мимо: серия сброшена');
    return;
  }
  const ad = ads.get(adEl.dataset.id);
  if (!ad) return;
  const actionEl = e.target.closest('[data-action]');
  const action = actionEl ? actionEl.dataset.action : null;

  switch (action) {
    case 'close':
    case 'block':
    case 'video-close':
      neutralize(ad);
      break;
    case 'fake-close':
      actionEl.removeAttribute('data-action');   // повторно не наказываем за ту же кнопку
      actionEl.textContent = '☠';
      damage(15, 'Фальшивый крестик!');
      break;
    case 'bait':
      addTraffic(40);
      damage(10, 'Скачан вредоносный «плеер»!');
      break;
    case 'allow':
      speedMult = Math.min(speedMult * 2, 8);
      removeAd(ad);
      streak = 0;
      flash(`Уведомления разрешены: реклама x${speedMult}`, 'bad');
      break;
    default:
      if (ad.type === 'trojan') damage(10, 'Клик по трояну!');
      else damage(5, 'Промах по баннеру!');
  }
});

/* ================= Drag-and-Drop: карантин ================= */
arena.addEventListener('dragstart', e => {
  const t = e.target.closest('.trojan');
  if (!t || captchaActive || !running) { e.preventDefault(); return; }
  const ad = ads.get(t.dataset.id);
  if (!ad) { e.preventDefault(); return; }
  ad.dragging = true;
  t.classList.add('dragging');
  e.dataTransfer.setData('text/plain', t.dataset.id);
  e.dataTransfer.effectAllowed = 'move';
});
arena.addEventListener('dragend', e => {
  const t = e.target.closest('.trojan');
  if (!t) return;
  t.classList.remove('dragging');
  const ad = ads.get(t.dataset.id);
  if (ad) ad.dragging = false;
});
quarantine.addEventListener('dragover', e => { e.preventDefault(); quarantine.classList.add('over'); });
quarantine.addEventListener('dragleave', () => quarantine.classList.remove('over'));
quarantine.addEventListener('drop', e => {
  e.preventDefault();
  quarantine.classList.remove('over');
  const ad = ads.get(e.dataTransfer.getData('text/plain'));
  if (ad && ad.type === 'trojan') neutralize(ad);
});

/* ================= Капча-атака (pop-under) ================= */
function showCaptcha() {
  if (!running || captchaActive) return;
  captchaActive = true;
  arena.classList.add('locked');

  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code = '';
  for (let i = 0; i < 6; i++) code += letters[Math.floor(Math.random() * letters.length)];

  const modal = el('div', 'captcha');
  const codeBox = el('div', 'captcha-code');
  for (const ch of code) {
    const s = el('span', '', ch);
    s.style.transform = `rotate(${rand(-25, 25)}deg) translateY(${rand(-4, 4)}px)`;
    codeBox.append(s);
  }
  const input = el('input');
  input.type = 'text';
  input.maxLength = 6;
  input.placeholder = 'Введите символы';
  input.autocomplete = 'off';
  input.setAttribute('aria-label', 'Символы с картинки');
  const btn = el('button', 'btn', 'Проверить');
  btn.type = 'button';
  modal.append(el('h3', '', 'Подтвердите, что вы не робот'), codeBox, input, btn,
               el('p', 'captcha-hint', 'Пока капча не решена, баннеры неуязвимы, а трафик растёт'));
  arena.append(modal);
  void modal.offsetWidth;
  modal.classList.add('visible');
  input.focus();

  const check = () => {
    if (input.value.trim().toUpperCase() === code) {
      closeCaptcha(modal);
      score += SIGNATURES.captcha.points * (isVIP() ? 2 : 1);
      saveSession();
      renderHUD();
      flash('Капча пройдена', 'good');
      logThreat('captcha', SIGNATURES.captcha.points).catch(console.error);
    } else {
      closeCaptcha(modal);
      damage(5, 'Неверная капча!');
      if (running) showCaptcha();                // новая строка
    }
  };
  btn.addEventListener('click', check);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') check(); });
}
function closeCaptcha(modal) {
  modal.remove();
  captchaActive = false;
  arena.classList.remove('locked');
}

/* ================= Игровой цикл ================= */
function tick() {
  const now = Date.now();
  const dt = 0.1;
  elapsed += dt;

  // Трафик: каждый баннер качает данные, капча — стремительно
  addTraffic(ads.size * 0.15 + (captchaActive ? 2.5 : 0));
  if (!running) return;

  for (const ad of [...ads.values()]) {
    if (!running) break;               // игра могла закончиться внутри цикла
    if (!ads.has(ad.id)) continue;
    const age = now - ad.born;

    if (ad.type === 'video') {
      ad.w *= 1.006;
      sizeVideo(ad);
      if (ad.w >= arena.clientWidth * 0.95) { infect(ad, 20, 'Ролик занял весь экран!'); continue; }
    }

    if (ad.type === 'trojan') {
      ad.el.querySelector('.timer').textContent = Math.max(0, Math.ceil((ad.life - age) / 1000)) + ' с';
      if (!ad.dragging) {
        ad.y += ad.speed * dt;
        ad.el.style.top = ad.y + 'px';
      }
      if (ad.y + ad.el.offsetHeight >= arena.clientHeight) { infect(ad, 15, 'Троян достиг дна!'); continue; }
    }

    if (ad.type === 'toast' && ad.life - age < 2000) ad.el.classList.add('critical');

    if (ad.life && age >= ad.life) {
      const dmg = { popup: 8, toast: 5, trojan: 15 }[ad.type];
      infect(ad, dmg, ad.type === 'trojan' ? 'Таймер трояна истёк!' : 'Угроза проникла в систему!');
    }
  }
  renderHUD();
}

/* ================= Старт / конец игры ================= */
function showOverlay(title, text, buttons) {
  overlay.replaceChildren();
  const box = el('div');
  box.append(el('h2', '', title), el('p', '', text));
  buttons.forEach(([label, cmd, cls]) => {
    const b = el('button', 'btn ' + (cls || ''), label);
    b.type = 'button';
    b.dataset.cmd = cmd;
    box.append(b);
  });
  overlay.append(box);
  overlay.classList.add('visible');
}
overlay.addEventListener('click', e => {
  const cmd = e.target.dataset.cmd;
  if (cmd === 'new') { resetSession(); startGame(); }
  if (cmd === 'continue') startGame();
});

function resetSession() {
  xp = CFG.maxXP;
  traffic = 0;
  score = 0;
  saveSession();
}

function startGame() {
  overlay.classList.remove('visible');
  running = true;
  streak = 0;
  elapsed = 0;
  speedMult = 1;
  renderHUD();
  scheduleSpawn();
  tickTimer = setInterval(tick, 100);
  captchaTimer = setInterval(showCaptcha, CFG.captchaEvery);
}

function checkGameOver() {
  if (!running || (xp > 0 && traffic < CFG.trafficLimit)) return;
  running = false;
  clearTimeout(spawnTimer);
  clearInterval(tickTimer);
  clearInterval(captchaTimer);
  [...ads.values()].forEach(ad => removeAd(ad, true));
  const modal = arena.querySelector('.captcha');
  if (modal) closeCaptcha(modal);
  renderHUD();
  const reason = xp <= 0 ? 'Здоровье системы упало до нуля.' : 'Вредоносный трафик превысил лимит.';
  showOverlay('Система заражена', `${reason} Набрано очков: ${score}.`, [['Новая игра', 'new']]);
}

/* ================= Запуск ================= */
(async function init() {
  try {
    db = await openDB();
    await renderDB();
  } catch (err) {
    console.error('IndexedDB недоступна:', err);
  }
  renderHUD();
  const hasSession = sessionStorage.getItem('wd_xp') !== null && xp > 0 && traffic < CFG.trafficLimit;
  showOverlay(
    'Веб-Дозор',
    'Закрывайте баннеры настоящим крестиком, блокируйте уведомления, закрывайте ролики до того, как они займут экран, а файлы-трояны перетаскивайте в карантин.',
    hasSession
      ? [['Продолжить сессию', 'continue'], ['Новая игра', 'new', 'secondary']]
      : [['Начать игру', 'new']]
  );
})();
