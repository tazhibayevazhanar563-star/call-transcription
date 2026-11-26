// Маскирование персональных данных перед отправкой текста во внешний ИИ.
// Номера карт и телефонов заменяются метками вида [КАРТА-1], [ТЕЛ-2].
// Таблица соответствия остаётся в браузере; после ответа ИИ метки в репликах
// возвращаются к исходным номерам, а в резюме — к обезличенным «[телефон]» / «[карта]».

const CARD = /(?<!\d)(?:\d[ -]?){15,18}\d(?!\d)/g;
const PHONE = /(?<!\d)(?:\+?7|8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d)/g;

export function createMasker() {
  const map = new Map();          // метка -> исходный текст
  const seen = new Map();         // исходный текст -> метка
  let nCard = 0, nTel = 0;
  const tag = (kind, value) => {
    const key = value.replace(/\D/g, '');
    if (seen.has(key)) return seen.get(key);
    const t = kind === 'card' ? `[КАРТА-${++nCard}]` : `[ТЕЛ-${++nTel}]`;
    seen.set(key, t); map.set(t, value);
    return t;
  };
  return {
    mask(text) {
      return text.replace(CARD, (m) => tag('card', m)).replace(PHONE, (m) => tag('tel', m));
    },
    unmask(text) {
      return text.replace(/\[(?:КАРТА|ТЕЛ)-\d+\]/g, (t) => map.get(t) ?? t);
    },
    anonymize(text) {
      return text.replace(/\[КАРТА-\d+\]/g, '[карта]').replace(/\[ТЕЛ-\d+\]/g, '[телефон]');
    },
    get count() { return map.size; },
  };
}

// Для сводного отчёта: скрыть номера в произвольном тексте.
export function scrub(text) {
  return String(text ?? '').replace(CARD, '[карта]').replace(PHONE, '[телефон]');
}
