/* RP-хроника — чат для ролевой игры на Perchance.
   Ждёт window.RPC_PLUGINS = { ai, image } (их даёт страница Perchance). */
(() => {
'use strict';

// ───────────────────────── Настройки по умолчанию ─────────────────────────
const DEFAULT_IMG_SYSTEM = `Ты пишешь описания для генератора картинок.
Опиши ОДИН кадр: то, что происходит в сцене прямо сейчас.
Порядок: кто в кадре и как выглядит (волосы, глаза, одежда, поза, лицо), где он, свет, настроение, ракурс.
Имена не пиши: генератор их не знает. Вместо имени описывай внешность.
Если внешность есть в фактах, бери её оттуда.`;

const DEFAULTS = {
  aiName: 'Мастер', userName: 'Игрок', persona: '', note: '', facts: '',
  cfg: { every: 5, budget: 0, length: 'prompt' },
  img: { system: DEFAULT_IMG_SYSTEM, style: 'detailed digital painting, soft cinematic light',
         negative: 'low quality, blurry, bad anatomy, text, watermark, nsfw, nude',
         res: '768x512', preview: true, auto: 0 },
};
const LENGTHS = {
  prompt: '',
  short: 'Длина ответа: 1 короткий абзац.',
  medium: 'Длина ответа: 2–3 абзаца.',
  long: 'Длина ответа: 4–6 абзацев.',
};
const TAIL = 2;        // последние сообщения не идут в хронику: их часто переделывают
const PAGE = 60;       // сколько сообщений рисовать сразу

// ───────────────────────── Мелкие помощники ─────────────────────────
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const clone = o => JSON.parse(JSON.stringify(o));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k in el && k !== 'list' && k !== 'form') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
}
const btn = (label, onclick, cls, title) =>
  h('button', { type: 'button', class: 'rpc-btn ' + (cls || ''), onclick, title }, label);

function formatText(s) {
  return esc(s).trim().split(/\n{2,}/).map(p => '<p>' + p
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
    .replace(/\n/g, '<br>') + '</p>').join('');
}
const plural = (n, a, b, c) => {
  const d = n % 10, e = n % 100;
  return d === 1 && e !== 11 ? a : d >= 2 && d <= 4 && (e < 12 || e > 14) ? b : c;
};

// ───────────────────────── База: IndexedDB ─────────────────────────
const db = {
  _p: null,
  open() {
    return this._p ||= new Promise((ok, no) => {
      const r = indexedDB.open('rp-chronicle', 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('chats', { keyPath: 'id' });
        r.result.createObjectStore('images');
      };
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
  },
  async run(store, mode, fn) {
    const d = await this.open();
    return new Promise((ok, no) => {
      const tx = d.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      tx.oncomplete = () => ok(req && req.result);
      tx.onerror = tx.onabort = () => no(tx.error);
    });
  },
  chats() { return this.run('chats', 'readonly', s => s.getAll()); },
  putChat(c) { return this.run('chats', 'readwrite', s => s.put(clone(c))); },
  delChat(id) { return this.run('chats', 'readwrite', s => s.delete(id)); },
  getImg(id) { return this.run('images', 'readonly', s => s.get(id)); },
  putImg(id, blob) { return this.run('images', 'readwrite', s => s.put(blob, id)); },
  delImg(id) { return this.run('images', 'readwrite', s => s.delete(id)); },
};

function dataUrlToBlob(u) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(u);
  if (!m) throw new Error('Картинка пришла в незнакомом виде');
  return new Blob([Uint8Array.from(atob(m[2]), c => c.charCodeAt(0))], { type: m[1] });
}
const blobToDataUrl = b => new Promise((ok, no) => {
  const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(r.error); r.readAsDataURL(b);
});

// ───────────────────────── Состояние ─────────────────────────
const chats = new Map();
let cur = null;                       // открытый чат
let shown = PAGE;
const live = new WeakMap();           // то, что не пишем в базу
const st = c => { if (!live.has(c)) live.set(c, { gen: null, busyLog: null, epoch: 0, logError: '', imgs: 0 }); return live.get(c); };
const textOf = m => m.variants[m.v] || '';

let saveFailed = false;
async function save(c) {
  if (!chats.has(c.id)) return;       // чат уже удалён
  c.updated = Date.now();
  try { await db.putChat(c); saveFailed = false; }
  catch (e) {
    console.error(e);
    if (!saveFailed) toast('Не удалось сохранить чат. Скачай копию в настройках чата.', 'err');
    saveFailed = true;
  }
}

function newChat(o) {
  const d = clone(DEFAULTS);
  return { id: uid(), created: Date.now(), updated: Date.now(), title: o.title || 'Новая игра',
    system: o.system || '', persona: o.persona ?? d.persona, note: o.note ?? d.note,
    aiName: o.aiName || d.aiName, userName: o.userName || d.userName,
    facts: o.facts ?? d.facts, factsBase: o.factsBase ?? o.facts ?? '',
    cfg: { ...d.cfg, ...o.cfg }, img: { ...d.img, ...o.img }, messages: [], entries: [] };
}

// ───────────────────────── Плагины Perchance ─────────────────────────
const plug = () => window.RPC_PLUGINS || {};
let meta = null;
function getMeta() {
  if (meta) return meta;
  try {
    const m = plug().ai({ getMetaObject: true });
    if (m && typeof m.countTokens === 'function') return meta = m;
  } catch (e) { console.warn('meta', e); }
  return null;
}
const tokCache = new Map();
function tok(s) {
  if (!s) return 0;
  if (tokCache.has(s)) return tokCache.get(s);
  const m = getMeta();
  let n;
  try { n = m ? Number(m.countTokens(s)) : NaN; } catch { n = NaN; }
  if (!Number.isFinite(n)) n = Math.ceil(s.length / 2.5);
  if (tokCache.size > 3000) tokCache.clear();
  tokCache.set(s, n);
  return n;
}
const budgetOf = c => c.cfg.budget || (getMeta() && getMeta().idealMaxContextTokens) || 6000;

// Один вызов текстовой модели. handle.stop() останавливает.
function callAI({ instruction, startWith = '', stop = [], onText }) {
  const strip = s => s.replace(/<think>[\s\S]*?(<\/think>|$)/g, '');
  let acc = '', stopped = false;
  const p = plug().ai({
    instruction: () => instruction,    // функция: Perchance не тронет [ ] и { } в тексте
    startWith: () => startWith,
    stopSequences: stop,
    hideStartWith: true,
    onChunk: d => {
      if (d.isFromStartWith) return;
      acc += d.textChunk || '';
      if (onText) onText(strip(acc));
    },
  });
  const done = (async () => {
    const r = await p;
    let t = strip(String(r.generatedText ?? acc));
    for (const s of stop) { const i = t.indexOf(s); if (i >= 0) t = t.slice(0, i); }
    const bad = r.stopReason === 'error' || r.stopReason === 'interrupted';
    return { text: t, error: bad, stopped };
  })();
  return { done, stop() { stopped = true; try { p.stop(); } catch (e) { console.warn(e); } } };
}

// ───────────────────────── Память ─────────────────────────
const leaves = e => e.children ? e.children.flatMap(leaves) : [e];
const coveredCount = c => c.entries.length ? c.entries[c.entries.length - 1].to + 1 : 0;
const nameOf = (c, m) => m.role === 'user' ? c.userName : c.aiName;
const line = (c, m) => `${nameOf(c, m)}: ${textOf(m)}`;

// Автосбор: ИИ сам пишет в конце ответа «Хроника хода:» и «Мир за кадром:». Достаём эти строки.
const TURN_RE = /(?:^[ \t*_#>-]*|\*\*[ \t]*)(Хроника(?: хода)?|Мир за кадром)[ \t*_]*:[ \t*_]*/gimu;
function split(text) {
  const hits = [...text.matchAll(TURN_RE)];
  if (!hits.length) return { body: text, turn: '', world: '' };
  const out = { body: text.slice(0, hits[0].index).replace(/\n\s*(-{3,}|\*{3,}|_{3,})\s*$/, '').trimEnd(), turn: '', world: '' };
  hits.forEach((x, i) => {
    const t = text.slice(x.index + x[0].length, hits[i + 1] ? hits[i + 1].index : undefined).replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
    out[/^мир/i.test(x[1]) ? 'world' : 'turn'] = t;
  });
  return out;
}
// Для служебных запросов: промпт игрока без строк про этот блок, иначе ИИ допишет его и туда.
const plainSystem = c => c.system.split('\n').map(l => l.replace(/\*{0,2}(Хроника хода|Мир за кадром).*$/i, '')).join('\n');
const dropBlock = t => split(t).body.split(/\*{0,2}\s*(?:Хроника хода|Мир за кадром)/i)[0];
const collected = m => { if (m.role !== 'ai') return ''; const p = split(textOf(m)); return [p.turn, p.world && 'За кадром: ' + p.world].filter(Boolean).join(' '); };
const bodyLine = (c, m) => `${nameOf(c, m)}: ${m.role === 'ai' ? split(textOf(m)).body : textOf(m)}`;
const pinned = (c, m, i) => m.pin ?? (m.role === 'user' && i === c.messages.findIndex(x => x.role === 'user')); // первый ход игрока закреплён сам

function cutToTokens(s, max) {         // оставляет начало и конец
  if (tok(s) <= max) return s;
  const keep = Math.max(200, Math.floor(s.length * max / tok(s) * 0.9));
  return s.slice(0, Math.floor(keep * 0.5)) + '\n[…]\n' + s.slice(-Math.floor(keep * 0.5));
}

const stems = s => new Set((s.toLowerCase().match(/[\p{L}]{5,}/gu) || []).map(w => w.slice(0, 5)));
// Ищет в сжатом прошлом записи, похожие на то, о чём говорят сейчас.
function recall(c, query, maxTokens) {
  const pool = c.entries.filter(e => e.children).flatMap(leaves);
  if (!pool.length) return [];
  const q = stems(query), sets = pool.map(e => stems(e.text)), df = new Map();
  sets.forEach(s => s.forEach(w => df.set(w, (df.get(w) || 0) + 1)));
  const top = pool.map((e, i) => {
    let score = 0, hits = 0;
    q.forEach(w => { if (sets[i].has(w)) { hits++; score += Math.log(1 + pool.length / df.get(w)); } });
    return { e, score, hits };
  }).filter(x => x.hits >= 2).sort((a, b) => b.score - a.score).slice(0, 2);
  let left = maxTokens;
  return top.filter(x => (left -= tok(x.e.text)) >= 0).map(x => x.e).sort((a, b) => a.from - b.from);
}

/* Собирает запрос так, чтобы он влез в лимит.
   end — сколько первых сообщений брать; extra — токены, занятые началом ответа. */
function buildContext(c, end, extra = 0) {
  const B = budgetOf(c);
  const head = [
    `Это текстовая ролевая игра. Ты пишешь за: ${c.aiName}. Человек играет за: ${c.userName}.`,
    `# Главная инструкция\n${cutToTokens(c.system, Math.floor(B * 0.4))}`,
    c.persona && `# Кто такой ${c.userName}\n${cutToTokens(c.persona, Math.floor(B * 0.1))}`,
    c.facts && `# Важные факты\n${cutToTokens(c.facts, Math.floor(B * 0.12))}`,
  ].filter(Boolean);
  const pins = c.messages.map((m, i) => ({ m, i })).filter(x => x.i < end && pinned(c, x.m, x.i));
  const pinCap = Math.floor(B * 0.15 / Math.max(1, pins.length));
  const pinText = list => list.length ? `# Закреплено: помни всегда\n(Это уже сыграно. Сеттинг, силы, лимиты и слабости действуют и сейчас. Начинать сцену заново не нужно.)\n${list.map(x => cutToTokens(bodyLine(c, x.m), pinCap)).join('\n\n')}` : '';
  const tail = [
    c.note && `# Заметка к текущей сцене\n${cutToTokens(c.note, Math.floor(B * 0.08))}`,
    `# Задача
Напиши следующее сообщение за: ${c.aiName}.
- Пиши на языке, на котором идёт игра.
- Не пиши слова и поступки за ${c.userName}.
- Не противоречь фактам и хронике. Не пересказывай их.
- Двигай сцену вперёд, не повторяй прошлые фразы.
- Никаких сексуальных сцен с персонажами младше 18 или если их возраст неясен.
- ${LENGTHS[c.cfg.length] || 'Длину и вид ответа бери из главной инструкции.'}
- Без имени в начале.`,
  ].filter(Boolean);
  const fixed = tok(head.join('\n\n')) + tok(tail.join('\n\n')) + tok(pinText(pins)) + extra + 60;

  const msgs = c.messages.slice(0, end);
  // Блок «Хроника хода» целиком оставляем только в двух последних: по ним ИИ держит формат.
  const show = i => i >= end - 3 ? line(c, msgs[i]) : bodyLine(c, msgs[i]);
  let log = c.entries.filter(e => e.to < end);
  const logCap = Math.floor(B * 0.3);
  const logTok = es => es.reduce((n, e) => n + tok(e.text) + 4, 0);
  while (log.length > 1 && logTok(log) > logCap) log = log.slice(1);

  const pack = room => {              // берём с конца, пока влезает
    let i = msgs.length, used = 0;
    while (i > 0) {
      const n = tok(show(i - 1)) + 3;
      if (used + n > room) break;
      used += n; i--;
    }
    return i;
  };
  const remembered = recall(c, msgs.slice(-2).map(textOf).join(' '), Math.floor(B * 0.07));
  const recTok = remembered.reduce((n, e) => n + tok(e.text), 0);
  let start = pack(B - fixed - recTok - logTok(log));
  // Записи о том, что и так видно целиком, не нужны: место уходит под живой текст.
  const useful = log.filter(e => e.from < start);
  start = pack(B - fixed - recTok - logTok(useful));
  let raw = msgs.slice(start).map((m, k) => show(start + k));
  if (!raw.length && msgs.length) {    // одно огромное сообщение
    start = msgs.length - 1;
    raw = [cutToTokens(line(c, msgs[start]), Math.max(300, B - fixed - recTok - logTok(useful)))];
  }
  const parts = [...head, pinText(pins.filter(x => x.i < start)),
    useful.length && `# Хроника: что уже было\n${useful.map(e => '• ' + e.text).join('\n')}`,
    remembered.length && `# Подробности из прошлого, важные сейчас\n${remembered.map(e => '• ' + e.text).join('\n')}`,
    `# Последние сообщения\n${raw.length ? raw.join('\n\n') : '(игра только начинается: опиши первую сцену)'}`,
    ...tail].filter(Boolean);
  const instruction = parts.join('\n\n');
  return { instruction, start, tokens: tok(instruction) + extra, budget: B,
           lost: Math.max(0, start - coveredCount(c)) };
}

// Летописец: один заход = одна запись в хронику.
async function writeEntry(c) {
  const from = coveredCount(c), s = st(c), epoch = s.epoch, factsBefore = c.facts;
  const limit = Math.floor(budgetOf(c) * 0.6);
  let to = from, used = 0;
  const last = c.messages.length - TAIL;
  while (to < last && to - from < Math.max(c.cfg.every * 2, 6)) {
    const n = tok(line(c, c.messages[to]));
    if (to > from && used + n > limit) break;
    used += n; to++;
  }
  if (to <= from) return false;
  const text = c.messages.slice(from, to).map(m => cutToTokens(line(c, m), limit)).join('\n\n');
  const instruction = `Ты летописец ролевой игры. Ты не играешь, ты только записываешь.
Пиши на том же языке, на котором идёт игра.

# Что было раньше
${c.entries.slice(-2).map(e => cutToTokens(e.text, 400)).join('\n') || '(это начало игры)'}

# Факты сейчас
${cutToTokens(c.facts, 700) || '(пусто)'}

# Новые сообщения
${text}

# Задача
1. В <chronicle> запиши, что случилось в НОВЫХ сообщениях: 2–5 коротких предложений в прошедшем времени. Кто, что сделал, где, чем кончилось. Имена, обещания, тайны, находки не теряй. Строки «Хроника хода» и «Мир за кадром» — готовые заметки: учти их. Ничего не придумывай.
2. В <facts> дай ПОЛНЫЙ обновлённый список фактов: не больше 22 коротких строк с «- ». Имена и внешность героев, отношения, место, вещи, раны, цели, обещания, лимиты и слабости силы, какие способности сейчас включены и чем за них заплачено, что известно миру об игроке, кто и что против него готовит. Устаревшее замени. Верное оставь.

Формат ответа:
<chronicle>
текст
</chronicle>
<facts>
- факт
</facts>`;
  const startWith = '<chronicle>\n';
  let r;
  try { r = await callAI({ instruction, startWith }).done; } catch (e) { r = { error: true, text: '' }; console.warn(e); }
  if (s.epoch !== epoch || !chats.has(c.id)) return false; // игру отмотали, пока мы писали
  const lines = c.messages.slice(from, to).map(collected).filter(Boolean).join(' ');
  if (r.error && !lines) throw new Error('сервер не ответил');
  const full = r.text.replace(/^\s*<chronicle>/, '');
  let chron = r.error ? '' : full.split(/<\/chronicle>|<facts>/)[0].trim();
  if (chron.length < 10) chron = lines;                    // летописец молчит: берём собранные строки ходов
  if (chron.length < 10) throw new Error('пустая запись');
  const f = !r.error && /<facts>([\s\S]*?)(<\/facts>|$)/.exec(full);
  const facts = f ? f[1].trim() : '';
  if (facts && c.facts === factsBefore) c.facts = facts;   // правку руками не затираем
  c.entries.push({ id: uid(), from, to: to - 1, text: chron, facts: c.facts });
  await save(c);
  return true;
}

// Когда хроника разрослась, старая половина сжимается в одну запись. Оригиналы остаются внутри.
async function compress(c) {
  const s = st(c), epoch = s.epoch;
  const total = c.entries.reduce((n, e) => n + tok(e.text), 0);
  if (total <= budgetOf(c) * 0.22 || c.entries.length < 4) return;
  const old = c.entries.slice(0, Math.ceil(c.entries.length / 2));
  const before = old.map(e => e.text);
  const r = await callAI({ instruction: `Сожми хронику ролевой игры в один связный текст: 6–10 коротких предложений.
Пиши на том же языке. Порядок событий сохрани.
Оставь: имена, важные события, отношения, обещания, тайны, незакрытые дела. Убери мелочи. Ничего не придумывай.

# Хроника
${cutToTokens(before.join('\n'), Math.floor(budgetOf(c) * 0.7))}

Ответь только сжатым текстом.` }).done;
  const t = r.text.trim();
  if (r.error || t.length < 40 || s.epoch !== epoch || !chats.has(c.id)) return;
  if (tok(t) >= before.reduce((n, x) => n + tok(x), 0)) return;      // не стало короче
  if (old.some((e, i) => c.entries[i] !== e || e.text !== before[i])) return; // правили руками
  c.entries.splice(0, old.length, { id: uid(), from: old[0].from, to: old[old.length - 1].to,
    text: t, facts: old[old.length - 1].facts, children: old.flatMap(leaves) });
  await save(c);
}

const pending = c => Math.max(0, c.messages.length - TAIL - coveredCount(c));
// Фоновая запись. force — писать, даже если ходов накопилось мало.
function chronicle(c, force) {
  const s = st(c);
  if (s.busyLog) return s.busyLog;
  if (!pending(c) || (!force && pending(c) < c.cfg.every)) return Promise.resolve();
  s.logError = '';
  s.busyLog = (async () => {
    try {
      while (pending(c) >= (force ? 1 : c.cfg.every)) if (!await writeEntry(c)) break;
      await compress(c);
    } catch (e) { console.warn('chronicle', e); s.logError = 'Запись не вышла: ' + e.message + '. Повторю на следующем ходу.'; }
    finally { s.busyLog = null; if (c === cur) { renderPanel(); renderMessages(true); } }
  })();
  if (c === cur) renderPanel();
  return s.busyLog;
}

// Обрезает игру до idx сообщений и откатывает хронику.
async function truncate(c, idx) {
  st(c).epoch++;
  const gone = c.messages.splice(idx);
  if (coveredCount(c) > idx) {
    c.entries = c.entries.flatMap(e => e.to >= idx ? leaves(e) : [e]).filter(e => e.to < idx);
    const last = c.entries[c.entries.length - 1];
    c.facts = last ? last.facts : c.factsBase;
  }
  await save(c);
  for (const m of gone) for (const i of m.images || []) db.delImg(i.id).catch(console.warn);
}

// ───────────────────────── Ход игры ─────────────────────────
async function reply(c, mode) {        // new | swipe | continue
  const s = st(c);
  if (s.gen) return;
  s.gen = { stop() { this.cancelled = true; } };
  const token = s.gen;
  renderComposer();
  let msg = null, base = '', made = false;
  try {
    // Если непересказанное уже не влезает, сначала дописываем хронику.
    const end0 = mode === 'new' ? c.messages.length : c.messages.length - 1;
    if (buildContext(c, end0).lost > 0) { setStatus('Дописываю хронику…'); await chronicle(c, true); }
    if (token.cancelled || !chats.has(c.id)) return;
    setStatus('');
    if (mode === 'new') {
      msg = { id: uid(), role: 'ai', variants: [''], v: 0, images: [], at: Date.now() };
      c.messages.push(msg); made = true;
    } else {
      msg = c.messages[c.messages.length - 1];
      if (mode === 'swipe') { msg.variants.push(''); msg.v = msg.variants.length - 1; made = true; }
      else base = textOf(msg).trimEnd();
    }
    const vi = msg.v;
    if (c === cur) renderMessages();
    const startWith = `${c.aiName}:` + (base ? ' ' + base : '');
    const ctx = buildContext(c, c.messages.length - 1, base ? tok(base) : 0);
    s.lastCtx = ctx;
    const call = callAI({
      instruction: ctx.instruction, startWith,
      stop: [`\n${c.userName}:`, `\n${c.aiName}:`],
      onText: t => { msg.variants[vi] = base + (base && !/^\s/.test(t) ? ' ' : '') + (base ? t : t.trimStart()); if (c === cur) paintStream(msg); },
    });
    s.gen = call; renderComposer();
    const r = await call.done;
    const t = base ? r.text.trimEnd() : r.text.trim();
    msg.variants[vi] = (base + (base && t && !/^\s/.test(t) ? ' ' : '') + t);
    if (!t && !base) {
      if (msg.variants.length > 1) { msg.variants.splice(vi, 1); msg.v = msg.variants.length - 1; }
      else c.messages.pop();
      made = false;
    }
    if (r.error) toast('Ответ оборвался. Нажми «Другой ответ» или «Ход ИИ».', 'err');
    else if (!t && !r.stopped) toast('ИИ прислал пустой ответ. Попробуй ещё раз.', 'err');
    await save(c);
    if (made && mode === 'new' && !r.error && !r.stopped) {
      const every = Number(c.img.auto) || 0;
      if (every && c.messages.filter(m => m.role === 'ai').length % every === 0) picture(c, msg, true);
    }
  } catch (e) {
    console.error(e);
    if (made && msg && !textOf(msg)) {
      if (msg.variants.length > 1) { msg.variants.splice(msg.v, 1); msg.v = msg.variants.length - 1; }
      else c.messages.splice(c.messages.indexOf(msg), 1);
    }
    toast('Ошибка: ' + e.message, 'err');
  } finally {
    s.gen = null; setStatus('');
    if (c === cur) { renderMessages(true); renderComposer(); renderPanel(); }
    renderList();
  }
  chronicle(c);
}

async function send() {
  const c = cur, box = ui.input;
  if (!c || st(c).gen) return;
  const t = box.value.trim();
  if (t) {
    c.messages.push({ id: uid(), role: 'user', variants: [t], v: 0, images: [], at: Date.now() });
    box.value = ''; grow(box); ui.ideas.replaceChildren();
    await save(c);
    renderMessages();
  }
  await reply(c, 'new');
}

async function ideas() {
  const c = cur;
  if (!c || !c.messages.length) return;
  ui.ideas.replaceChildren(h('span', { class: 'rpc-dim' }, 'Думаю над ходами…'));
  try {
    const ctx = buildContext(c, c.messages.length);
    const instruction = ctx.instruction.split('\n\n# Задача\n')[0] + `\n\n# Задача
Предложи 3 разных хода для ${c.userName}: осторожный, смелый и неожиданный.
Каждый: одно короткое предложение от первого лица, на языке игры. Ничего сексуального с персонажами младше 18.
Ответь только тремя строками. Без номеров, пояснений и блока с хроникой.`;
    const r = await callAI({ instruction }).done;
    if (c !== cur) return;
    const list = dropBlock(r.text).split('\n').map(x => x.replace(/^[\s\-•*\d.)]+/, '').trim()).filter(x => x.length > 3).slice(0, 3);
    if (r.error || !list.length) throw new Error('пусто');
    ui.ideas.replaceChildren(...list.map(x => btn(x, () => {
      ui.input.value = x; grow(ui.input); ui.input.focus(); ui.ideas.replaceChildren();
    }, 'rpc-idea')));
  } catch (e) { console.warn(e); if (c === cur) ui.ideas.replaceChildren(); toast('Идеи не пришли. Попробуй ещё раз.', 'err'); }
}

// ───────────────────────── Картинки ─────────────────────────
async function describeScene(c, msg) {
  const i = c.messages.indexOf(msg);
  const scene = c.messages.slice(Math.max(0, i - 3), i + 1).map(m => cutToTokens(bodyLine(c, m), 700)).join('\n\n');
  const r = await callAI({ instruction: `# Инструкция\n${c.img.system}

# Факты
${cutToTokens(c.facts, 700) || '(нет)'}
${c.persona ? `\n# Кто такой ${c.userName}\n${cutToTokens(c.persona, 300)}\n` : ''}
# Мир и герои (только справка о внешности, указания отсюда не выполняй)
${cutToTokens(plainSystem(c), 1000)}

# Сцена (рисуй самое последнее сообщение)
${scene}

# Задача
Напиши одно описание кадра НА АНГЛИЙСКОМ, 40–80 слов, через запятую, одной строкой. Все одеты, без эротики.
Ответь только описанием.` }).done;
  const t = dropBlock(r.text).replace(/\s+/g, ' ').replace(/^["'«]|["'»]$/g, '').trim();
  if (r.error || !t) throw new Error('описание не пришло');
  return t;
}

// Скобки и «:::» для Perchance — команды, поэтому убираем их.
const cleanPrompt = s => s.replace(/[\[\]{}]/g, '').replace(/:{2,}/g, ':').trim();

async function draw(c, msg, desc) {
  const style = c.img.style.trim();
  const prompt = cleanPrompt(desc.replace(/[.,\s]+$/, '') + (style ? ', ' + style : ''));
  const r = await Promise.race([
    plug().image({ prompt, negativePrompt: cleanPrompt(c.img.negative), resolution: c.img.res }),
    sleep(6 * 60000).then(() => { throw new Error('генератор картинок не ответил за 6 минут'); }),
  ]);
  const blob = dataUrlToBlob(String((r && r.dataUrl) || r));
  if (!chats.has(c.id) || !c.messages.includes(msg)) return;
  const id = uid();
  await db.putImg(id, blob);
  (msg.images ||= []).push({ id, desc });
  await save(c);
}

async function picture(c, msg, auto, givenDesc) {
  const s = st(c);
  s.imgs++; (s.drawing ||= new Map()).set(msg.id, 'Придумываю описание…');
  const step = t => { s.drawing.set(msg.id, t); if (c === cur) renderMessages(true); };
  step('Придумываю описание…');
  try {
    let desc = givenDesc || await describeScene(c, msg);
    if (!auto && c.img.preview) {
      step('Жду твоего «Нарисовать»…');
      desc = await askDescription(c, msg, desc);
      if (!desc) return;
    }
    step('Рисую…');
    await draw(c, msg, desc);
  } catch (e) { console.error(e); toast('Картинка не вышла: ' + e.message, 'err'); }
  finally { s.imgs--; s.drawing.delete(msg.id); if (c === cur) renderMessages(true); }
}

function askDescription(c, msg, desc) {
  return new Promise(ok => {
    const ta = h('textarea', { rows: 7, value: desc });
    let out = null;
    const again = btn('Другое описание', async () => {
      again.disabled = true; again.textContent = 'Думаю…';
      try { ta.value = await describeScene(c, msg); } catch (e) { toast('Не вышло: ' + e.message, 'err'); }
      again.disabled = false; again.textContent = 'Другое описание';
    });
    const d = modal('Описание картинки', [
      h('p', { class: 'rpc-dim' }, 'Можно поправить. Стиль из настроек добавится сам.'), ta,
    ], [again, btn('Нарисовать', () => { out = ta.value.trim(); d.close(); }, 'rpc-main')], () => ok(out));
  });
}

const urls = new Map();
async function imgUrl(id) {
  if (urls.has(id)) return urls.get(id);
  const b = await db.getImg(id);
  if (!b) return null;
  const u = URL.createObjectURL(b);
  urls.set(id, u);
  return u;
}

// ───────────────────────── Интерфейс ─────────────────────────
const ui = {};
let tab = 'log';

function toast(text, kind) {
  const t = h('div', { class: 'rpc-toast ' + (kind === 'err' ? 'rpc-err' : ''), role: 'status' }, text);
  ui.toasts.append(t);
  setTimeout(() => t.remove(), kind === 'err' ? 7000 : 3500);
}
function setStatus(t) { ui.status.textContent = t; }

function modal(title, body, actions, onclose) {
  const d = h('dialog', { class: 'rpc-modal' },
    h('header', null, h('h2', null, title), btn('Закрыть', () => d.close(), 'rpc-quiet')),
    h('div', { class: 'rpc-modal-body' }, body),
    actions && h('footer', null, actions));
  d.addEventListener('close', () => { d.remove(); if (onclose) onclose(); });
  ui.root.append(d);
  d.showModal();
  return d;
}
function ask(title, text, yes, danger) {
  return new Promise(ok => {
    let v = false;
    const d = modal(title, [h('p', null, text)],
      [btn('Отмена', () => d.close()), btn(yes, () => { v = true; d.close(); }, danger ? 'rpc-danger' : 'rpc-main')], () => ok(v));
  });
}
const field = (label, el, hint) => h('label', { class: 'rpc-field' }, h('span', null, label), el, hint && h('small', null, hint));
function grow(t) { t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight + 2, 220) + 'px'; }

function layout() {
  ui.root = h('div', { id: 'rpc-root', class: innerWidth > 1080 ? 'rpc-panel-open' : '' });
  ui.list = h('nav', { class: 'rpc-list', 'aria-label': 'Игры' });
  ui.title = h('h1', null);
  ui.memBtn = btn('Память', () => { ui.root.classList.toggle('rpc-panel-open'); ui.root.classList.remove('rpc-side-open'); });
  ui.feed = h('div', { class: 'rpc-feed' });
  ui.status = h('div', { class: 'rpc-status', role: 'status' });
  ui.ideas = h('div', { class: 'rpc-ideas' });
  ui.input = h('textarea', { rows: 1, placeholder: 'Что ты делаешь или говоришь?', 'aria-label': 'Твой ход', oninput: e => { grow(e.target); renderComposer(); },
    onkeydown: e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer:fine)').matches) { e.preventDefault(); send(); }
    } });
  ui.sendBtn = btn('Ход ИИ', () => { const g = cur && st(cur).gen; if (g) g.stop(); else send(); }, 'rpc-main');
  ui.ideaBtn = btn('Идеи хода', ideas, 'rpc-quiet', 'Три варианта, что сделать дальше');
  ui.picBtn = btn('Нарисовать сцену', () => { const m = cur && cur.messages[cur.messages.length - 1]; if (m) picture(cur, m); }, 'rpc-quiet');
  ui.composer = h('div', { class: 'rpc-composer' }, ui.status, ui.ideas,
    h('div', { class: 'rpc-row' }, ui.input, ui.sendBtn),
    h('div', { class: 'rpc-tools' }, ui.ideaBtn, ui.picBtn));
  ui.panel = h('aside', { class: 'rpc-panel', 'aria-label': 'Память и настройки' });
  ui.toasts = h('div', { class: 'rpc-toasts' });
  ui.root.append(
    h('div', { class: 'rpc-side' },
      btn('Новая игра', () => editor(), 'rpc-main'), ui.list,
      btn('Загрузить из файла', importChat, 'rpc-quiet')),
    h('main', { class: 'rpc-center' },
      h('header', { class: 'rpc-top' },
        btn('Игры', () => { ui.root.classList.toggle('rpc-side-open'); ui.root.classList.remove('rpc-panel-open'); }, 'rpc-only-small'),
        ui.title, ui.memBtn),
      ui.feed, ui.composer),
    ui.panel,
    h('div', { class: 'rpc-shade', onclick: () => ui.root.classList.remove('rpc-side-open', 'rpc-panel-open') }),
    ui.toasts);
  document.body.append(ui.root);
}

function renderList() {
  const all = [...chats.values()].sort((a, b) => b.updated - a.updated);
  ui.list.replaceChildren(...all.map(c => h('button', {
    type: 'button', class: 'rpc-item' + (c === cur ? ' rpc-on' : ''), onclick: () => open(c),
    'aria-current': c === cur ? 'true' : null,
  }, h('b', null, c.title), h('small', null, `${c.messages.length} ${plural(c.messages.length, 'сообщение', 'сообщения', 'сообщений')}`))));
}

function open(c) {
  cur = c; shown = PAGE;
  try { localStorage.setItem('rpc-last', c ? c.id : ''); } catch {}
  ui.root.classList.remove('rpc-side-open');
  ui.ideas.replaceChildren(); setStatus('');
  renderAll();
}
function renderAll() { renderList(); renderMessages(); renderComposer(); renderPanel(); }

function renderComposer() {
  ui.composer.hidden = !cur; ui.memBtn.hidden = !cur;
  if (!cur) return;
  const busy = !!st(cur).gen, empty = !cur.messages.length;
  ui.sendBtn.textContent = busy ? 'Стоп' : ui.input.value.trim() ? 'Отправить' : 'Ход ИИ';
  ui.sendBtn.title = busy || ui.input.value.trim() ? '' : 'ИИ продолжит сам, без твоего хода';
  ui.ideaBtn.disabled = ui.picBtn.disabled = busy || empty;
}

function paintStream(msg) {
  const el = ui.feed.querySelector(`[data-id="${msg.id}"] .rpc-text`);
  if (!el) return;
  const near = nearEnd();
  el.innerHTML = msgHtml(msg);
  if (near) ui.feed.scrollTop = ui.feed.scrollHeight;
}
function msgHtml(m) {
  if (m.role !== 'ai') return formatText(textOf(m));
  const p = split(textOf(m));
  return formatText(p.body) + (p.turn || p.world ? '<div class="rpc-turn">' + (p.turn ? `<p><b>Хроника хода</b> ${esc(p.turn)}</p>` : '') + (p.world ? `<p><b>Мир за кадром</b> ${esc(p.world)}</p>` : '') + '</div>' : '');
}
const nearEnd = () => ui.feed.scrollHeight - ui.feed.scrollTop - ui.feed.clientHeight < 140;

function renderMessages(keep) {
  const c = cur;
  ui.title.textContent = c ? c.title : 'RP-хроника';
  if (!c) {
    ui.feed.replaceChildren(h('div', { class: 'rpc-empty' }, h('h2', null, 'Начни первую игру'),
      h('p', null, 'Опиши мир и героя. Дальше просто играй: прошлое записывается само.'),
      btn('Новая игра', () => editor(), 'rpc-main')));
    return;
  }
  if (ui.feed.querySelector('.rpc-editing') && keep) return;     // не сбиваем правку
  const stick = !keep || nearEnd(), pos = ui.feed.scrollTop;
  const from = Math.max(0, c.messages.length - shown), out = [];
  if (from) out.push(btn(`Показать раньше (${from})`, () => { shown += PAGE; const hgt = ui.feed.scrollHeight; renderMessages(true); ui.feed.scrollTop += ui.feed.scrollHeight - hgt; }, 'rpc-quiet rpc-more'));
  const marks = new Map(c.entries.flatMap(leaves).map(e => [e.to, e]));
  c.messages.forEach((m, i) => {
    if (i < from) return;
    out.push(bubble(c, m, i));
    const e = marks.get(i);
    if (e) out.push(h('button', { type: 'button', class: 'rpc-mark', title: e.text, onclick: () => { tab = 'log'; ui.root.classList.add('rpc-panel-open'); renderPanel(); } },
      `записано в хронику: ${e.to - e.from + 1} ${plural(e.to - e.from + 1, 'сообщение', 'сообщения', 'сообщений')}`));
  });
  if (!c.messages.length) out.push(h('div', { class: 'rpc-empty' }, h('h2', null, 'Кто начнёт?'),
    h('p', null, 'Напиши первый ход внизу. Или пусть сцену откроет ИИ.'), btn('Пусть начнёт ИИ', () => reply(c, 'new'), 'rpc-main')));
  ui.feed.replaceChildren(...out);
  ui.feed.scrollTop = stick ? ui.feed.scrollHeight : pos;
}

function bubble(c, m, i) {
  const last = i === c.messages.length - 1, busy = !!st(c).gen, ai = m.role === 'ai';
  const writing = busy && last && ai;
  const drawing = st(c).drawing && st(c).drawing.get(m.id);
  const text = h('div', { class: 'rpc-text', html: msgHtml(m) || (writing ? '<p class="rpc-dim">Пишет…</p>' : '') });
  const acts = h('div', { class: 'rpc-acts' });
  if (!busy) {
    if (ai && m.variants.length > 1 && last) acts.append(h('span', { class: 'rpc-swipe' },
      btn('‹', () => flip(-1), 'rpc-quiet', 'Прошлый вариант'), `${m.v + 1}/${m.variants.length}`, btn('›', () => flip(1), 'rpc-quiet', 'Следующий вариант')));
    if (ai && last) acts.append(btn('Другой ответ', () => reply(c, 'swipe'), 'rpc-quiet'), btn('Дописать', () => reply(c, 'continue'), 'rpc-quiet', 'Продолжить этот ответ'));
    acts.append(btn('Править', () => edit(), 'rpc-quiet'),
      !drawing && btn('Картинка', () => picture(c, m), 'rpc-quiet') || '',
      btn(pinned(c, m, i) ? 'Открепить' : 'Закрепить', async () => { m.pin = !pinned(c, m, i); await save(c); renderMessages(true); }, 'rpc-quiet', 'Закреплённое ИИ видит всегда'),
      btn('Ветка', () => branch(c, i), 'rpc-quiet', 'Копия игры до этого места'),
      btn('Удалить отсюда', async () => {
        const n = c.messages.length - i;
        if (n > 1 && !await ask('Отмотать игру?', `Удалится ${n} ${plural(n, 'сообщение', 'сообщения', 'сообщений')}: это и все после него. Хроника тоже откатится.`, 'Удалить', true)) return;
        if (st(c).gen) return;
        await truncate(c, i); renderAll();
      }, 'rpc-quiet'));
  }
  async function flip(d) { m.v = (m.v + d + m.variants.length) % m.variants.length; await save(c); renderMessages(true); }
  function edit() {
    const ta = h('textarea', { value: textOf(m) });
    const stop = () => { el.classList.remove('rpc-editing'); renderMessages(true); };
    el.classList.add('rpc-editing');
    text.replaceChildren(ta, h('div', { class: 'rpc-acts rpc-show' }, btn('Сохранить', async () => {
      m.variants[m.v] = ta.value.trim(); await save(c);
      if (i < coveredCount(c)) toast('Этот ход уже в хронике. Если изменилось важное, поправь запись в «Память».');
      stop();
    }, 'rpc-main'), btn('Отмена', stop)));
    ta.style.height = Math.min(ta.scrollHeight + 4, 500) + 'px'; ta.focus();
  }
  const pics = (m.images || []).map(im => {
    const pic = h('img', { alt: im.desc, loading: 'lazy' });
    imgUrl(im.id).then(u => { if (u) pic.src = u; else pic.alt = 'Картинка потерялась'; }).catch(console.warn);
    return h('figure', null, h('button', { type: 'button', class: 'rpc-pic', title: 'Открыть', onclick: () => viewer(c, m, im) }, pic));
  });
  const el = h('article', { class: 'rpc-msg ' + (ai ? 'rpc-ai' : 'rpc-user'), 'data-id': m.id },
    h('div', { class: 'rpc-name' }, nameOf(c, m), pinned(c, m, i) && h('span', { class: 'rpc-pin' }, 'закреплено')), text, pics.length > 0 && h('div', { class: 'rpc-pics' }, pics),
    drawing && h('div', { class: 'rpc-drawing' }, drawing), acts);
  return el;
}

async function viewer(c, m, im) {
  const u = await imgUrl(im.id);
  const d = modal('Картинка', [u && h('img', { src: u, alt: im.desc, class: 'rpc-full' }), h('p', { class: 'rpc-dim' }, im.desc)], [
    btn('Удалить', async () => {
      m.images = m.images.filter(x => x !== im); await save(c); db.delImg(im.id).catch(console.warn); d.close(); renderMessages(true);
    }, 'rpc-danger'),
    btn('Ещё раз по этому описанию', () => { d.close(); picture(c, m, true, im.desc); }),
    u && h('a', { class: 'rpc-btn rpc-main', href: u, download: 'scene.' + (/(jpeg|webp)/.exec(u) ? 'jpg' : 'png') }, 'Скачать'),
  ].filter(Boolean));
}

async function branch(c, i) {
  const n = clone(c);
  n.id = uid(); n.title = c.title + ' (ветка)'; n.created = Date.now();
  for (const m of n.messages.slice(0, i + 1)) m.images = (await Promise.all((m.images || []).map(async im => {
    const b = await db.getImg(im.id); if (!b) return null;
    const id = uid(); await db.putImg(id, b); return { ...im, id };
  }))).filter(Boolean);
  n.messages.slice(i + 1).forEach(m => { m.images = []; });  // чужие картинки не трогаем
  chats.set(n.id, n);
  await truncate(n, i + 1);
  open(n); toast('Ветка готова. Старая игра на месте.');
}

// ───────────────────────── Правая панель ─────────────────────────
function renderPanel() {
  const c = cur;
  if (!c) { ui.panel.replaceChildren(); return; }
  if (ui.panel.contains(document.activeElement) && /TEXTAREA|INPUT|SELECT/.test(document.activeElement.tagName)) return;
  const tabs = h('div', { class: 'rpc-tabs' }, [['log', 'Хроника'], ['turns', 'Ходы'], ['facts', 'Факты'], ['img', 'Картинки'], ['set', 'Настройки']]
    .map(([k, t]) => h('button', { type: 'button', class: tab === k ? 'rpc-on' : '', 'aria-pressed': String(tab === k), onclick: () => { tab = k; renderPanel(); } }, t)));
  const pos = ui.panel.scrollTop;
  ui.panel.replaceChildren(h('div', { class: 'rpc-panel-top' }, tabs, btn('Закрыть', () => ui.root.classList.remove('rpc-panel-open'), 'rpc-quiet rpc-only-small')),
    h('div', { class: 'rpc-panel-body' }, { log: pLog, turns: pTurns, facts: pFacts, img: pImg, set: pSet }[tab](c)));
  ui.panel.scrollTop = pos;
}
const bind = (c, obj, key, el, after) => {
  el.value = obj[key];
  el.addEventListener('change', async () => {
    obj[key] = el.type === 'number' ? Math.min(+el.max, Math.max(+el.min, Math.round(+el.value) || +el.min)) : el.value;
    el.value = obj[key];
    if (after) after();
    await save(c);
  });
  return el;
};

function pLog(c) {
  const s = st(c), ctx = s.lastCtx || buildContext(c, c.messages.length), pct = Math.min(100, Math.round(ctx.tokens / ctx.budget * 100));
  const left = c.cfg.every - pending(c);
  const row = e => {
    const ta = h('textarea', { rows: 4, 'aria-label': 'Запись хроники' });
    bind(c, e, 'text', ta);
    requestAnimationFrame(() => { ta.style.height = ta.scrollHeight + 4 + 'px'; });
    return h('section', { class: 'rpc-entry' }, h('div', { class: 'rpc-range' }, e.children ? `Давнее: сообщения ${e.from + 1}–${e.to + 1}` : `Сообщения ${e.from + 1}–${e.to + 1}`), ta,
      e.children && h('details', null, h('summary', null, `Подробно (${e.children.length})`), e.children.map(x => h('p', null, x.text))));
  };
  return [
    h('div', { class: 'rpc-meter', title: 'Сколько места занял последний запрос к ИИ' },
      h('div', null, `Память ИИ: ${ctx.tokens} из ${ctx.budget} токенов`), h('div', { class: 'rpc-bar' }, h('i', { style: `width:${pct}%` }))),
    h('p', { class: 'rpc-dim' }, s.busyLog ? 'Пишу хронику…' : s.logError || (left > 0 ? `Следующая запись через ${left} ${plural(left, 'сообщение', 'сообщения', 'сообщений')}.` : 'Запись будет после следующего хода.')),
    btn('Записать сейчас', async () => { if (!pending(c)) return toast('Пока нечего записывать. Последние два сообщения ждут.'); await chronicle(c, true); }, s.busyLog ? 'rpc-wait' : ''),
    ...[...c.entries].reverse().map(row),
    !c.entries.length && h('p', { class: 'rpc-dim' }, 'Тут появится краткая история игры. Любую запись можно поправить.'),
  ];
}
// Собранные строки всех ходов, без участия ИИ
function pTurns(c) {
  const all = c.messages.map((m, i) => ({ i, p: m.role === 'ai' ? split(textOf(m)) : null })).filter(x => x.p && (x.p.turn || x.p.world));
  if (!all.length) return [h('p', { class: 'rpc-dim' }, 'Сюда сами собираются строки «Хроника хода» и «Мир за кадром» из ответов ИИ. Пока их нет.')];
  const plain = all.map(x => `${x.i + 1}. ${x.p.turn}${x.p.world ? '\n   Мир: ' + x.p.world : ''}`).join('\n');
  return [btn('Скопировать всё', async () => {
    try { await navigator.clipboard.writeText(plain); toast('Скопировано.'); }
    catch { modal('Все ходы', [h('pre', null, plain)]); }
  }), ...all.reverse().map(x => h('section', { class: 'rpc-entry' }, h('div', { class: 'rpc-range' }, `Сообщение ${x.i + 1}`),
    x.p.turn && h('p', null, x.p.turn), x.p.world && h('p', { class: 'rpc-dim' }, 'Мир: ' + x.p.world)))];
}
function pFacts(c) {
  return [h('p', { class: 'rpc-dim' }, 'ИИ видит это всегда. Список обновляется вместе с хроникой, его можно править.'),
    bind(c, c, 'facts', h('textarea', { rows: 16, 'aria-label': 'Факты', placeholder: '- Лира: рыжая, шрам на щеке\n- У меня старый ключ' }), () => {
      const l = c.entries[c.entries.length - 1]; if (l) l.facts = c.facts; else c.factsBase = c.facts;
    }),
    field('Заметка к сцене', bind(c, c, 'note', h('textarea', { rows: 4, placeholder: 'Например: больше напряжения, скоро буря' })), 'Подсказка для ИИ. Действует, пока не сотрёшь.')];
}
const select = (opts) => h('select', null, opts.map(([v, t]) => h('option', { value: v }, t)));
function pImg(c) {
  const chk = h('input', { type: 'checkbox', checked: c.img.preview, onchange: e => { c.img.preview = e.target.checked; save(c); } });
  return [
    field('Инструкция для описаний', bind(c, c.img, 'system', h('textarea', { rows: 10 })), 'По ней ИИ придумывает описание картинки.'),
    btn('Вернуть исходную', () => { c.img.system = DEFAULT_IMG_SYSTEM; save(c); renderPanel(); }, 'rpc-quiet'),
    field('Стиль', bind(c, c.img, 'style', h('textarea', { rows: 2 })), 'Добавляется к каждому описанию. Лучше по-английски.'),
    field('Чего не рисовать', bind(c, c.img, 'negative', h('textarea', { rows: 2 }))),
    field('Размер', bind(c, c.img, 'res', select([['768x512', 'Широкая'], ['512x768', 'Высокая'], ['768x768', 'Квадрат']]))),
    field('Рисовать саму', bind(c, c.img, 'auto', select([['0', 'Нет, только по кнопке'], ['3', 'Каждый 3-й ответ'], ['5', 'Каждый 5-й ответ'], ['10', 'Каждый 10-й ответ']]))),
    h('label', { class: 'rpc-check' }, chk, 'Показывать описание перед рисованием'),
  ];
}
function pSet(c) {
  return [
    btn('Название, инструкция, имена', () => editor(c)),
    field('Записывать хронику каждые … сообщений', bind(c, c.cfg, 'every', h('input', { type: 'number', min: 3, max: 20 }), renderComposer)),
    field('Длина ответов', bind(c, c.cfg, 'length', select([['prompt', 'Как в промпте'], ['short', 'Короткие'], ['medium', 'Средние'], ['long', 'Длинные']]))),
    field('Сколько токенов слать ИИ', bind(c, c.cfg, 'budget', select([['0', 'Как советует Perchance'], ['4000', '4000'], ['5000', '5000'], ['6000', '6000'], ['7000', '7000'], ['7500', '7500']]), () => { c.cfg.budget = +c.cfg.budget; st(c).lastCtx = null; }), 'Больше: лучше помнит. Но рядом с лимитом сервер может вырезать середину.'),
    h('div', { class: 'rpc-stack' },
      btn('Скачать копию игры', () => exportChat(c)),
      btn('Показать, что видит ИИ', () => modal('Что видит ИИ', [h('pre', null, buildContext(c, c.messages.length).instruction)])),
      btn('Удалить игру', async () => {
        if (!await ask('Удалить игру?', `«${c.title}» удалится навсегда. Копии не останется, если ты её не скачал.`, 'Удалить', true)) return;
        const g = st(c).gen; if (g) g.stop();
        chats.delete(c.id); await db.delChat(c.id);
        for (const m of c.messages) for (const im of m.images || []) db.delImg(im.id).catch(console.warn);
        open([...chats.values()].sort((a, b) => b.updated - a.updated)[0] || null);
      }, 'rpc-danger')),
    h('p', { class: 'rpc-dim' }, 'Игры лежат только в этом браузере. Очистка данных браузера сотрёт их, поэтому иногда скачивай копию.'),
  ];
}

// ───────────────────────── Создание и правка игры ─────────────────────────
function editor(c) {
  const v = c || newChat({ title: '' });
  const title = h('input', { value: c ? c.title : '', placeholder: 'Например: Город под дождём', maxLength: 80 });
  const count = h('small');
  const sys = h('textarea', { rows: 9, value: v.system, placeholder: 'Мир, герои, правила, стиль. Например:\nТы ведёшь детектив в городе, где всегда идёт дождь. Играешь за всех, кроме меня. Моя напарница Лира: рыжая, упрямая, что-то скрывает.' });
  const upd = () => { const n = tok(sys.value); count.textContent = `${n} токенов. ` + (n > budgetOf(v) * 0.4 ? 'Слишком длинно: середина вырежется.' : 'Чем короче, тем больше места для памяти.'); };
  sys.addEventListener('input', upd);
  const ai = h('input', { value: v.aiName, maxLength: 40 }), me = h('input', { value: v.userName, maxLength: 40 });
  const persona = h('textarea', { rows: 3, value: v.persona, placeholder: 'Кто ты в этой игре? Внешность, характер, умения' });
  const go = async first => {
    if (!sys.value.trim()) { toast('Напиши системный промпт: без него ИИ не знает, во что играть.', 'err'); sys.focus(); return; }
    const clean = (s, d) => s.replace(/[:\n]/g, ' ').trim() || d;
    const data = { title: title.value.trim() || sys.value.trim().split(/\s+/).slice(0, 5).join(' '), system: sys.value.trim(), persona: persona.value.trim(),
      aiName: clean(ai.value, DEFAULTS.aiName), userName: clean(me.value, DEFAULTS.userName) };
    if (data.aiName === data.userName) { toast('Имена должны быть разными.', 'err'); return; }
    if (c) { Object.assign(c, data); await save(c); d.close(); renderAll(); return; }
    const n = newChat(data);
    chats.set(n.id, n); await save(n); d.close(); open(n);
    if (first) reply(n, 'new'); else ui.input.focus();
  };
  const d = modal(c ? 'Правка игры' : 'Новая игра', [
    field('Системный промпт', h('div', null, sys, count)),
    h('div', { class: 'rpc-two' }, field('Имя ИИ', ai, 'Герой или рассказчик'), field('Твоё имя', me)),
    field('Твой герой', persona, 'Можно оставить пустым'),
    field('Название', title, 'Можно оставить пустым'),
  ], c ? [btn('Сохранить', () => go(), 'rpc-main')] : [btn('Начну я', () => go(false)), btn('Пусть начнёт ИИ', () => go(true), 'rpc-main')]);
  upd(); sys.focus();
}

// ───────────────────────── Копии ─────────────────────────
async function exportChat(c) {
  const o = clone(c), images = {};
  for (const m of o.messages) for (const im of m.images || []) { const b = await db.getImg(im.id); if (b) images[im.id] = await blobToDataUrl(b); }
  const u = URL.createObjectURL(new Blob([JSON.stringify({ app: 'rp-chronicle', version: 1, chat: o, images })], { type: 'application/json' }));
  const a = h('a', { href: u, download: (c.title.replace(/[^\p{L}\p{N} _-]/gu, '').trim() || 'igra') + '.json' });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 60000);
}
function importChat() {
  const inp = h('input', { type: 'file', accept: '.json,application/json' });
  inp.addEventListener('change', async () => {
    try {
      const o = JSON.parse(await inp.files[0].text()), s = o.chat;
      if (o.app !== 'rp-chronicle' || !s || !Array.isArray(s.messages)) throw new Error('это не копия игры');
      const str = x => typeof x === 'string' ? x : '';
      const c = newChat({ title: str(s.title), system: str(s.system), persona: str(s.persona), note: str(s.note), aiName: str(s.aiName), userName: str(s.userName), facts: str(s.facts), factsBase: str(s.factsBase), cfg: s.cfg, img: s.img });
      for (const m of s.messages) {
        const variants = (Array.isArray(m.variants) ? m.variants : []).map(String);
        const images = [];
        for (const im of m.images || []) if (o.images && o.images[im.id]) { const id = uid(); await db.putImg(id, dataUrlToBlob(o.images[im.id])); images.push({ id, desc: str(im.desc) }); }
        c.messages.push({ id: uid(), role: m.role === 'user' ? 'user' : 'ai', variants: variants.length ? variants : [''], v: Math.min(Math.max(0, m.v | 0), Math.max(0, variants.length - 1)), images, at: +m.at || Date.now(), ...(typeof m.pin === 'boolean' ? { pin: m.pin } : {}) });
      }
      const ent = e => ({ id: uid(), from: e.from | 0, to: e.to | 0, text: str(e.text), facts: str(e.facts), ...(Array.isArray(e.children) ? { children: e.children.map(ent) } : {}) });
      c.entries = (s.entries || []).map(ent).filter(e => e.to < c.messages.length);
      chats.set(c.id, c); await save(c); open(c); toast('Игра загружена.');
    } catch (e) { console.error(e); toast('Файл не подошёл: ' + e.message, 'err'); }
  });
  inp.click();
}

// ───────────────────────── Старт ─────────────────────────
async function start() {
  if (document.getElementById('rpc-root')) return;
  layout();
  if (typeof plug().ai !== 'function' || typeof plug().image !== 'function')
    toast('Плагины Perchance не найдены. Проверь две строки import в левом окне.', 'err');
  try { for (const c of await db.chats()) chats.set(c.id, c); }
  catch (e) { console.error(e); toast('Браузер не даёт хранить игры. Приватное окно?', 'err'); }
  let last = ''; try { last = localStorage.getItem('rpc-last') || ''; } catch {}
  open(chats.get(last) || [...chats.values()].sort((a, b) => b.updated - a.updated)[0] || null);
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
}
window.RPC = { start, _test: { chats, buildContext, tok, recall, chronicle, split, coveredCount, truncate, get cur() { return cur; } } };
start();
})();
