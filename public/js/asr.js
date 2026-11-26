// Обёртка над воркером распознавания (worker.js, Whisper base в браузере).
const threads = new URLSearchParams(location.search).get('threads') || '1';
const worker = new Worker(new URL('../worker.js?threads=' + threads, import.meta.url), { type: 'module' });
const jobs = new Map();
let jobN = 0;
let handlers = { progress() {}, ready() {}, fail() {} };

worker.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'progress') handlers.progress(m.loaded / m.total);
  else if (m.type === 'ready') handlers.ready(m.threads);
  else {
    const j = jobs.get(m.job);
    if (j) j(m);
    else if (m.type === 'error') handlers.fail(m.message);
  }
};

worker.onerror = (e) => {
  const msg = e.message || 'воркер распознавания не запустился';
  handlers.fail(msg);
  for (const [, j] of jobs) j({ type: 'error', message: msg });
  jobs.clear();
};

export function onModel(h) { handlers = { ...handlers, ...h }; }
export function loadModel() { worker.postMessage({ type: 'load' }); }

// segments: [{ k, audio: Float32Array }]; onSeg(k, text) вызывается по мере готовности.
export function transcribe(segments, onSeg) {
  return new Promise((res, rej) => {
    const job = ++jobN;
    jobs.set(job, (m) => {
      if (m.type === 'seg') onSeg(m.k, m.text);
      else if (m.type === 'done') { jobs.delete(job); res(); }
      else { jobs.delete(job); rej(new Error(m.message)); }
    });
    worker.postMessage({ type: 'transcribe', job, segments }, segments.map((s) => s.audio.buffer));
  });
}
