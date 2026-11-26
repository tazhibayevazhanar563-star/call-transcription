// Распознавание речи в браузере: Whisper (base, q8) через transformers.js.
// Все файлы модели лежат рядом со страницей — никаких внешних запросов.
import { pipeline, env } from './lib/transformers.min.js';

const BASE = new URL('./', self.location.href).href;
const MODEL = 'Xenova/whisper-base';
const CACHE_NAME = 'call-stt-whisper-base-v1';

// Какие файлы модели где лежат (декодер разрезан на части из-за лимита размера файла).
const MAP = {
  'onnx/encoder_model_quantized.onnx': ['m/enc.0.wasm', 'm/enc.1.wasm'],
  'onnx/decoder_model_merged_quantized.onnx': ['m/dec.0.wasm', 'm/dec.1.wasm', 'm/dec.2.wasm'],
};
const PLAIN = ['config.json', 'generation_config.json', 'preprocessor_config.json', 'tokenizer.json',
  'tokenizer_config.json', 'vocab.json', 'merges.txt', 'added_tokens.json', 'special_tokens_map.json', 'normalizer.json'];
for (const f of PLAIN) MAP[f] = ['m/' + f];

// Примерные размеры — для полосы загрузки.
const TOTAL = 23200850 + 53707539 + 21596019 + 4500000;
let loaded = 0;
const post = (m) => self.postMessage(m);
// Число потоков: ?threads=N в адресе воркера (для проверки), по умолчанию 1.
const THREADS = Math.max(1, +new URL(self.location.href).searchParams.get('threads') || 1);
const bump = (n) => { loaded += n; post({ type: 'progress', loaded: Math.min(loaded, TOTAL), total: TOTAL }); };

// Кэш открывается лениво: верхнеуровневый await задерживал установку
// обработчика сообщений, и первое сообщение «load» могло потеряться.
let cache = null;
let cacheReady = null;
const openCache = () => cacheReady || (cacheReady = caches.open(CACHE_NAME).then((c) => { cache = c; }, () => { cache = null; }));

async function fetchCounted(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('Не удалось загрузить ' + url + ' (' + r.status + ')');
  if (!r.body) { const b = await r.arrayBuffer(); bump(b.byteLength); return new Blob([b]); }
  const reader = r.body.getReader(); const parts = [];
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); bump(value.byteLength); }
  return new Blob(parts);
}

async function getAssembled(rel) {
  const files = MAP[rel];
  if (!files) return undefined;
  const key = BASE + 'cache/' + rel;
  if (cache) {
    try { const hit = await cache.match(key); if (hit) { const b = await hit.blob(); bump(b.size); return new Response(b, { headers: { 'content-length': String(b.size) } }); } } catch (e) {}
  }
  const blobs = [];
  for (const f of files) blobs.push(await fetchCounted(BASE + f));
  const blob = new Blob(blobs);
  if (cache) { try { await cache.put(key, new Response(blob)); } catch (e) {} }
  return new Response(blob, { headers: { 'content-length': String(blob.size) } });
}

env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = BASE + 'm-none/';
env.useBrowserCache = false;
env.useCustomCache = true;
env.customCache = {
  async match(key) {
    const k = typeof key === 'string' ? key : key.url;
    const i = k.indexOf(MODEL + '/');
    if (i < 0) return undefined;
    return getAssembled(k.slice(i + MODEL.length + 1));
  },
  async put() {},
};

// Среда выполнения ONNX — тоже с собственного адреса страницы.
let wasmBlobUrl = null;
async function prepWasm() {
  const onnx = env.backends.onnx;
  let blob = null;
  if (cache) { try { const hit = await cache.match(BASE + 'cache/ort.wasm'); if (hit) { blob = await hit.blob(); bump(blob.size); } } catch (e) {} }
  if (!blob) {
    blob = new Blob([await fetchCounted(BASE + 'lib/ort.0.wasm'), await fetchCounted(BASE + 'lib/ort.1.wasm')]);
    if (cache) { try { await cache.put(BASE + 'cache/ort.wasm', new Response(blob)); } catch (e) {} }
  }
  wasmBlobUrl = URL.createObjectURL(new Blob([blob], { type: 'application/wasm' }));
  const wasmUrl = wasmBlobUrl;
  onnx.wasm.wasmPaths = { mjs: BASE + 'lib/ort-wasm-simd-threaded.jsep.mjs', wasm: wasmUrl };
  onnx.wasm.numThreads = THREADS;
  onnx.wasm.proxy = false;
}

let asr = null;
let loading = null;
async function load() {
  if (asr) return asr;
  if (!loading) loading = (async () => {
    await openCache();
    await prepWasm();
    asr = await pipeline('automatic-speech-recognition', MODEL, { dtype: 'q8', device: 'wasm' });
    post({ type: 'ready', threads: env.backends.onnx.wasm.numThreads });
    return asr;
  })().catch((e) => { loading = null; throw e; });
  return loading;
}

let queue = Promise.resolve();
self.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'load') {
    load().catch((e) => post({ type: 'error', message: String(e && e.message || e) }));
  } else if (m.type === 'transcribe') {
    queue = queue.then(async () => {
      try {
        const p = await load();
        for (const s of m.segments) {
          const out = await p(s.audio, { language: 'russian', task: 'transcribe', max_new_tokens: 220 });
          post({ type: 'seg', job: m.job, k: s.k, text: (out && out.text || '').trim() });
        }
        post({ type: 'done', job: m.job });
      } catch (e) {
        post({ type: 'error', job: m.job, message: String(e && e.message || e) });
      }
    });
  }
};
