// Аудио: декодирование в 16 кГц и поиск реплик по паузам (энергетический VAD).
export const SR = 16000;   // частота, которую ждёт Whisper
export const FR = 480;     // кадр 30 мс

export const FORMATS = /\.(mp3|wav|ogg|oga|opus|m4a|aac|mp4|webm|flac)$/i;
export const isAudio = (f) => /^audio\//.test(f.type) || /^video\/webm/.test(f.type) || FORMATS.test(f.name);

// Возвращает { stereo, chans: Float32Array[], dur }.
// Стерео считается «настоящим», только если каналы заметно различаются
// (иначе это моно, записанное в два одинаковых канала).
export async function decode(file) {
  const buf = await file.arrayBuffer();
  const ctx = new OfflineAudioContext(2, SR, SR);
  const ab = await ctx.decodeAudioData(buf);
  const chans = [];
  for (let c = 0; c < Math.min(2, ab.numberOfChannels); c++) chans.push(ab.getChannelData(c).slice());
  let stereo = false;
  if (chans.length === 2) {
    let d = 0, s = 0;
    const [A, B] = chans;
    for (let i = 0; i < A.length; i += 7) { d += (A[i] - B[i]) ** 2; s += (A[i] + B[i]) ** 2; }
    stereo = d > 0.05 * s;
  }
  let mono = chans[0];
  if (chans.length === 2 && !stereo) {
    mono = new Float32Array(chans[0].length);
    for (let i = 0; i < mono.length; i++) mono[i] = (chans[0][i] + chans[1][i]) / 2;
  }
  return { stereo, chans: stereo ? chans : [mono], dur: ab.duration };
}

export function rmsFrames(x) {
  const n = Math.floor(x.length / FR), r = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let s = 0;
    for (let i = f * FR, e = i + FR; i < e; i++) s += x[i] * x[i];
    r[f] = Math.sqrt(s / FR);
  }
  return r;
}

function pct(arr, p) {
  const a = Array.from(arr).sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(p * a.length))] || 0;
}

// Отрезки речи [начальный кадр, конечный кадр].
// r — энергия канала, other — энергия второго канала (для подавления «эха» в стерео),
// gap — сколько кадров тишины разрывает реплику.
export function speech(r, other, gap) {
  const thr = Math.max(pct(r, 0.15) * 3, pct(r, 0.97) * 0.1, 0.003);
  const on = new Uint8Array(r.length);
  for (let f = 0; f < r.length; f++) on[f] = r[f] > thr && !(other && other[f] > r[f] * 4) ? 1 : 0;

  const segs = [];
  let s = -1, last = -1;
  for (let f = 0; f < r.length; f++) {
    if (!on[f]) continue;
    if (s < 0) s = f;
    else if (f - last > gap) { segs.push([s, last]); s = f; }
    last = f;
  }
  if (s >= 0) segs.push([s, last]);

  const out = [];
  for (let [a, b] of segs) {
    if (b - a < 8) continue;                    // короче 0,25 с — щелчок, не речь
    a = Math.max(0, a - 6); b = Math.min(r.length - 1, b + 6);
    while (b - a > 830) {                        // длиннее 25 с — режем в самом тихом месте
      let cut = a + 500, mn = Infinity;
      for (let f = a + 500; f < a + 830; f++) if (r[f] < mn) { mn = r[f]; cut = f; }
      out.push([a, cut]); a = cut;
    }
    out.push([a, b]);
  }
  return out;
}

// Разбивает запись на реплики. Моно — роль пока неизвестна ('nb'),
// стерео — роль по каналу.
export function segment(a, leftRole) {
  const rightRole = leftRole === 'op' ? 'cl' : 'op';
  const R = a.chans.map(rmsFrames);
  const segs = [];
  if (a.stereo) {
    speech(R[0], R[1], 20).forEach(([s, e]) => segs.push({ ch: 0, s, e, role: leftRole }));
    speech(R[1], R[0], 20).forEach(([s, e]) => segs.push({ ch: 1, s, e, role: rightRole }));
  } else {
    speech(R[0], null, 16).forEach(([s, e]) => segs.push({ ch: 0, s, e, role: 'nb' }));
  }
  return segs.sort((x, y) => x.s - y.s);
}
