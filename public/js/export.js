// Экспорт: текст одного звонка, общий файл расшифровок, сводная таблица CSV.
import { scrub } from './mask.js';

export const ROLE = { op: 'Оператор', cl: 'Клиент', nb: 'Собеседник' };
export const SUMF = [
  ['topic', 'Тема'],
  ['reason', 'Причина обращения'],
  ['actions', 'Что сделал оператор'],
  ['result', 'Итог'],
  ['next', 'Следующие шаги'],
  ['mood', 'Настроение клиента'],
  ['quality', 'Работа оператора'],
];

export const fmt = (sec) => {
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60), s = sec % 60;
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
};
export const base = (n) => n.replace(/\.[^.]+$/, '');

export function callText(c) {
  const out = ['Звонок: ' + c.name, 'Длительность: ' + fmt(c.dur), ''];
  if (c.summary) {
    out.push('РЕЗЮМЕ');
    for (const [k, n] of SUMF) out.push(n + ': ' + (c.summary[k] || 'не указано'));
    out.push('');
  }
  out.push('ПЕРЕПИСКА');
  for (const l of c.lines) out.push('[' + fmt(l.t0) + '] ' + ROLE[l.role] + ': ' + l.text);
  return out.join('\r\n');
}

export function allText(calls) {
  return calls.map(callText).join('\r\n\r\n' + '—'.repeat(30) + '\r\n\r\n');
}

const csvCell = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';

// CSV для русского Excel: разделитель «;», UTF-8 с BOM.
export function summaryCsv(calls, hideNumbers) {
  const clean = hideNumbers ? scrub : (x) => x ?? '';
  const head = ['Файл', 'Длительность', ...SUMF.map((f) => f[1]), 'Реплик'];
  const rows = calls.map((c) => [
    c.name, fmt(c.dur),
    ...SUMF.map(([k]) => (c.summary ? clean(c.summary[k] || 'не указано') : 'резюме не составлено')),
    c.lines.length,
  ]);
  return '﻿' + [head, ...rows].map((r) => r.map(csvCell).join(';')).join('\r\n');
}

export function download(name, text, type = 'text/plain;charset=utf-8') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
