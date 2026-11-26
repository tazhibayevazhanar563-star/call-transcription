// Расшифровка звонков: очередь файлов, распознавание, переписка, ИИ-обработка, экспорт.
import { decode, segment, isAudio, FR, SR } from './audio.js';
import { onModel, loadModel, transcribe } from './asr.js';
import { createMasker } from './mask.js';
import { ROLE, SUMF, fmt, base, callText, allText, summaryCsv, download } from './export.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Типичные «галлюцинации» Whisper на тишине и шуме.
const HALL = /субтитр|dimatorzok|продолжение следует|спасибо за просмотр|подписывайтесь|редактор|корректор|amara\.org|игорь негода|^[\s.,!?…-]*$|^\s*[[(][^\])]*[\])]\s*$/i;

const calls = [];
let sel = null, nextId = 1, busy = false, modelReady = false;
let ai = { enabled: false, model: '' };

const toast = (t) => {
  const e = $('#toast');
  e.textContent = t; e.classList.add('on');
  clearTimeout(toast.h); toast.h = setTimeout(() => e.classList.remove('on'), 3000);
};
const current = () => calls.find((x) => x.id === sel);

// ---------- модель распознавания ----------
onModel({
  progress(p) {
    $('#mbar').hidden = false;
    $('#mbar i').style.width = Math.round(p * 100) + '%';
    $('#mtext').textContent = 'Загружаю модель распознавания… ' + Math.round(p * 100) + '%';
  },
  ready(threads) {
    modelReady = true; $('#mbar').hidden = true;
    $('#mtext').textContent = 'Модель готова. Распознавание работает на этом компьютере' + (threads > 1 ? ` (${threads} потока).` : '.');
  },
  fail(msg) { $('#mtext').innerHTML = '<span class="err">Не удалось загрузить модель: ' + esc(msg) + '</span>'; },
});

// ---------- очередь ----------
function addFiles(files) {
  const bad = files.filter((f) => !isAudio(f));
  if (bad.length) toast(`Не поддерживается: ${bad.map((f) => f.name).join(', ')}. Сохраните запись как MP3, WAV, OGG, M4A, WEBM или FLAC.`);
  for (const f of files.filter(isAudio)) {
    const c = { id: nextId++, name: f.name, file: f, url: URL.createObjectURL(f), dur: 0, stereo: false,
      status: 'queued', prog: 0, lines: [], summary: null, ai: '' };
    calls.push(c);
    if (!sel) sel = c.id;
  }
  if (!modelReady) loadModel();
  renderList(); renderPanel(); pump();
}

async function pump() {
  if (busy) return;
  const c = calls.find((x) => x.status === 'queued');
  if (!c) return;
  busy = true;
  try { await processCall(c); }
  catch (e) { c.status = 'error'; c.err = String(e?.message || e); }
  busy = false;
  renderList(); if (sel === c.id) renderPanel(); updateReport();
  pump();
}

async function processCall(c) {
  setStatus(c, 'decoding');
  let a;
  try { a = await decode(c.file); }
  catch { throw new Error('Не получилось прочитать файл. Попробуйте сохранить его как MP3 или WAV.'); }
  c.dur = a.dur; c.stereo = a.stereo;

  const segs = segment(a, $('#left').value);
  c.lines = segs.map((g) => ({ t0: g.s * FR / SR, t1: (g.e + 1) * FR / SR, ch: g.ch, role: g.role, text: '', pending: true }));
  setStatus(c, 'transcribing');

  const total = segs.reduce((n, g) => n + (g.e - g.s + 1), 0) || 1;
  let doneF = 0;
  const payload = segs.map((g, k) => ({ k, audio: a.chans[g.ch].slice(g.s * FR, (g.e + 1) * FR) }));
  await transcribe(payload, (k, text) => {
    const l = c.lines[k];
    l.pending = false;
    l.text = HALL.test(text) ? '' : text.replace(/\s+/g, ' ').trim();
    doneF += segs[k].e - segs[k].s + 1;
    c.prog = doneF / total;
    renderList(); if (sel === c.id) updateLine(c, k);
  });
  c.lines = c.lines.filter((l) => l.text);
  c.status = 'done'; c.prog = 1;
  toast('Готово: ' + c.name);
}

function setStatus(c, s) { c.status = s; renderList(); if (sel === c.id) renderPanel(); }

// ---------- ИИ: роли, правка, резюме (через локальный сервер) ----------
async function checkAI() {
  try {
    const r = await fetch('api/status');
    if (r.ok) ai = await r.json();
  } catch { /* страница открыта без сервера — ИИ недоступен */ }
  renderPanel(); updateReport();
}

async function askAI(c) {
  if (!ai.enabled || c.ai === 'busy' || !c.lines.length) return;
  c.ai = 'busy'; renderPanel(); renderList();
  const masker = createMasker();
  const useMask = $('#mask').checked;
  const lines = c.lines.map((l, i) => ({
    i, t: fmt(l.t0),
    ...(c.stereo ? { channel: l.ch === 0 ? 'A' : 'B' } : {}),
    text: useMask ? masker.mask(l.text) : l.text,
  }));
  try {
    const r = await fetch('api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ stereo: c.stereo, lines }),
    });
    const out = await r.json().catch(() => null);
    if (!r.ok) throw new Error(out?.error || 'сервер ответил ' + r.status);
    if (!out || !Array.isArray(out.lines)) throw new Error('неожиданный ответ');
    for (const x of out.lines) {
      const l = c.lines[x.i];
      if (!l) continue;
      if (x.role === 'op' || x.role === 'cl') l.role = x.role;
      if (typeof x.text === 'string' && x.text.trim()) l.text = useMask ? masker.unmask(x.text.trim()) : x.text.trim();
    }
    if (out.summary && typeof out.summary === 'object') {
      c.summary = {};
      for (const [k] of SUMF) c.summary[k] = masker.anonymize(String(out.summary[k] || 'не указано'));
    }
    c.ai = 'done';
  } catch (e) {
    c.ai = 'error';
    toast('ИИ не ответил: ' + (e?.message || e));
  }
  renderPanel(); renderList(); updateReport();
}

async function askAIAll() {
  const todo = calls.filter((c) => c.status === 'done' && c.ai !== 'done' && c.lines.length);
  if (!todo.length) { toast('Резюме уже составлены для всех готовых звонков'); return; }
  $('#aiAll').disabled = true;
  for (const c of todo) await askAI(c);
  $('#aiAll').disabled = false;
  toast('Резюме составлены: ' + todo.filter((c) => c.ai === 'done').length + ' из ' + todo.length);
}

// ---------- отрисовка ----------
function statusText(c) {
  if (c.status === 'queued') return 'в очереди';
  if (c.status === 'decoding') return 'читаю файл…';
  if (c.status === 'transcribing') return 'распознаётся ' + Math.round(c.prog * 100) + '%';
  if (c.status === 'error') return 'ошибка';
  if (c.ai === 'busy') return 'ИИ обрабатывает…';
  return c.ai === 'done' ? 'готово · резюме' : 'готово';
}

function renderList() {
  if (!calls.length) return;
  $('#list').innerHTML = calls.map((c) => `
    <button class="item${c.id === sel ? ' on' : ''}${c.status === 'error' ? ' bad' : ''}" data-id="${c.id}">
      <span class="n">${esc(c.name)}</span>
      <span class="s"><span>${esc(statusText(c))}</span><span>${c.dur ? fmt(c.dur) : ''}</span></span>
      ${c.status === 'transcribing' ? `<div class="bar"><i style="width:${Math.round(c.prog * 100)}%"></i></div>` : ''}
    </button>`).join('');
}

function updateReport() {
  $('#report').hidden = !calls.some((c) => c.status === 'done');
  $('#aiAll').hidden = !ai.enabled;
}

function lineHTML(l, k, prev) {
  const cont = prev && prev.role === l.role;
  const body = l.pending ? '<span class="spin"></span>' : esc(l.text);
  const edit = l.pending ? '' : 'contenteditable="plaintext-only" spellcheck="false"';
  return `<div class="msg ${l.role}${cont ? ' cont' : ''}" data-k="${k}">
    <div class="who"><b>${ROLE[l.role]}</b></div>
    <div class="bub"><button class="ts" data-t="${l.t0}" title="Прослушать с этого места">${fmt(l.t0)}</button><span class="txt" ${edit} data-k="${k}">${body}</span></div>
  </div>`;
}

function updateLine(c, k) {
  const m = document.querySelector(`.msg[data-k="${k}"]`);
  if (!m) return renderPanel();
  const l = c.lines[k];
  if (!l.text) { m.remove(); return; }
  const prev = c.lines.slice(0, k).reverse().find((x) => x.pending || x.text);
  m.outerHTML = lineHTML(l, k, prev);
}

function renderPanel() {
  const c = current(), p = $('#panel');
  if (!c) return;
  if (c.status === 'error') {
    p.innerHTML = `<div class="ph"><h2>${esc(c.name)}</h2></div><div class="empty err">${esc(c.err)}</div>`;
    return;
  }
  const done = c.status === 'done';
  const aiLabel = c.ai === 'busy' ? '<span class="spin"></span> ИИ читает…'
    : c.ai === 'done' ? 'Обновить резюме'
    : c.stereo ? 'Резюме и правка текста' : 'Роли, правка и резюме';
  const aiBtn = done && c.lines.length
    ? `<button class="acc" id="ai" ${!ai.enabled || c.ai === 'busy' ? 'disabled' : ''} title="${ai.enabled ? 'Текст расшифровки будет отправлен в ИИ' : 'ИИ не настроен — см. README'}">${aiLabel}</button>`
    : '';
  const sum = c.summary
    ? `<div class="sum"><h2>Резюме звонка</h2><dl>${SUMF.map(([k, n]) => `<dt>${n}</dt><dd>${esc(c.summary[k] || 'не указано')}</dd>`).join('')}</dl></div>`
    : '';

  let prev = null;
  const msgs = c.lines.map((l, k) => {
    if (!l.pending && !l.text) return '';
    const h = lineHTML(l, k, prev); prev = l; return h;
  }).join('');
  const body = c.status === 'queued' || c.status === 'decoding'
    ? `<div class="empty"><span class="spin"></span> ${c.status === 'queued' ? 'Ждёт своей очереди' : 'Читаю аудиофайл…'}</div>`
    : msgs || `<div class="empty">${done ? 'Речь в записи не найдена.' : '<span class="spin"></span> Ищу речь…'}</div>`;

  let hint = '';
  if (done && !c.stereo && c.ai !== 'done' && c.lines.length) {
    hint = `<div class="note">Запись моно — реплики пока не разделены по ролям. ${ai.enabled
      ? 'Нажмите «Роли, правка и резюме», чтобы ИИ разметил Оператора и Клиента.'
      : 'Для разметки ролей настройте ИИ (см. README).'}</div>`;
  }

  p.innerHTML = `
    <div class="ph">
      <div><h2>${esc(c.name)}</h2><div class="meta">${c.dur ? fmt(c.dur) + ' · ' : ''}${c.stereo ? 'стерео: каналы разделены' : 'моно'} · ${esc(statusText(c))}</div></div>
      <div class="tools">${aiBtn}${done ? `<button id="swap" title="Если роли перепутаны">Поменять роли</button><button id="cp">Копировать</button><button class="pri" id="dl">Скачать .txt</button>` : ''}</div>
    </div>
    <div class="player"><audio id="aud" controls preload="metadata" src="${esc(c.url)}"></audio></div>
    ${sum}<div class="chat" id="chat">${body}</div>${hint}
    <div class="note">Текст реплик можно поправить прямо в переписке. Нажмите на время — запись зазвучит с этого места.</div>`;
}

async function copy(t) {
  try { await navigator.clipboard.writeText(t); toast('Скопировано'); }
  catch { toast('Не удалось скопировать'); }
}

// ---------- события ----------
$('#file').addEventListener('change', (e) => {
  if (e.target.files.length) addFiles([...e.target.files]);
  e.target.value = '';
});
const drop = $('#drop');
['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('over')));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  const files = [...e.dataTransfer.files];
  if (files.length) addFiles(files);
});

$('#list').addEventListener('click', (e) => {
  const b = e.target.closest('.item');
  if (!b) return;
  sel = +b.dataset.id; renderList(); renderPanel();
});

$('#panel').addEventListener('click', (e) => {
  const c = current();
  if (!c) return;
  const t = e.target.closest('.ts');
  if (t) { const a = $('#aud'); a.currentTime = +t.dataset.t; a.play().catch(() => {}); return; }
  const id = e.target.closest('button')?.id;
  if (id === 'ai') askAI(c);
  else if (id === 'swap') {
    for (const l of c.lines) l.role = l.role === 'op' ? 'cl' : l.role === 'cl' ? 'op' : l.role;
    renderPanel();
  }
  else if (id === 'cp') copy(callText(c));
  else if (id === 'dl') download(base(c.name) + ' — расшифровка.txt', '﻿' + callText(c));
});

$('#panel').addEventListener('input', (e) => {
  const t = e.target.closest('.txt');
  const c = current();
  if (t && c && c.lines[+t.dataset.k]) c.lines[+t.dataset.k].text = t.textContent;
});

$('#panel').addEventListener('timeupdate', (e) => {
  if (e.target.id !== 'aud') return;
  const c = current();
  if (!c) return;
  const now = e.target.currentTime;
  let k = -1;
  c.lines.forEach((l, i) => { if (l.text && now >= l.t0 && now <= l.t1 + 0.3) k = i; });
  document.querySelectorAll('.msg.playing').forEach((m) => { if (+m.dataset.k !== k) m.classList.remove('playing'); });
  if (k >= 0) document.querySelector(`.msg[data-k="${k}"]`)?.classList.add('playing');
}, true);

const doneCalls = () => calls.filter((c) => c.status === 'done');
$('#aiAll').addEventListener('click', askAIAll);
$('#csvAll').addEventListener('click', () => download('Сводка по звонкам.csv', summaryCsv(doneCalls(), $('#mask').checked), 'text/csv;charset=utf-8'));
$('#txtAll').addEventListener('click', () => download('Расшифровки звонков.txt', '﻿' + allText(doneCalls())));

window.addEventListener('beforeunload', (e) => {
  if (calls.some((c) => c.status === 'done' || c.status === 'transcribing')) e.preventDefault();
});

checkAI();
