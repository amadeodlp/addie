/**
 * musicAnalysis.js — Deterministic analysis of MIDI notes. No LLM involved.
 *
 *   detectKey(notes)        Krumhansl-Kessler key profiles correlated against a
 *                           duration×velocity-weighted pitch-class histogram,
 *                           with a tonic tie-break for relative major/minor.
 *   chordsByBar(notes, bpb) Best-fitting chord per bar, spelled for the key.
 *   analyzeNotes(notes)     Key, chords, range, density, rhythm summary.
 *
 * The LLM receives these facts instead of guessing tonality from note numbers
 * (e.g. confusing C minor with D minor).
 */

const SHARPS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLATS  = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const NOTE_NAMES = SHARPS;

// Krumhansl & Kessler (1982) probe-tone profiles
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

// Keys conventionally spelled with flats
const FLAT_KEYS = { major: new Set([1, 3, 5, 8, 10]), minor: new Set([0, 2, 3, 5, 7, 10]) };
const KEY_SPELL = {
  major: ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'],
  minor: ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'],
};

const CHORD_TYPES = [
  { suffix: '',     iv: [0, 4, 7] },
  { suffix: 'm',    iv: [0, 3, 7] },
  { suffix: 'dim',  iv: [0, 3, 6] },
  { suffix: 'aug',  iv: [0, 4, 8] },
  { suffix: 'sus2', iv: [0, 2, 7] },
  { suffix: 'sus4', iv: [0, 5, 7] },
  { suffix: '7',    iv: [0, 4, 7, 10] },
  { suffix: 'maj7', iv: [0, 4, 7, 11] },
  { suffix: 'm7',   iv: [0, 3, 7, 10] },
  { suffix: '5',    iv: [0, 7] },
];

const noteName = (pitch, flats = false) => `${(flats ? FLATS : SHARPS)[pitch % 12]}${Math.floor(pitch / 12) - 2}`; // Ableton: C3 = 60

const _weight = (n) => Math.max(0.05, n.duration || 0.25) * ((n.velocity ?? 100) / 127);

function pitchClassHistogram(notes) {
  const h = new Array(12).fill(0);
  for (const n of notes) if (!n.mute) h[n.pitch % 12] += _weight(n);
  return h;
}

function _pearson(a, b) {
  const n = a.length;
  const ma = a.reduce((s, x) => s + x, 0) / n;
  const mb = b.reduce((s, x) => s + x, 0) / n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da  += (a[i] - ma) ** 2;
    db  += (b[i] - mb) ** 2;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

/** Pitch class of the lowest note sounding on each bar's downbeat, most
 *  frequent across bars (the first bar weighs a little more). */
function _bassDownbeatPc(notes, beatsPerBar = 4) {
  const end  = Math.max(...notes.map(n => n.start + n.duration));
  const bars = Math.max(1, Math.ceil(end / beatsPerBar - 1e-6));
  const h = new Array(12).fill(0);
  for (let b = 0; b < bars; b++) {
    const t = b * beatsPerBar;
    const sounding = notes.filter(n => !n.mute && n.start <= t + 0.01 && n.start + n.duration > t + 0.01);
    if (!sounding.length) continue;
    const low = sounding.reduce((a, n) => (n.pitch < a.pitch ? n : a));
    h[low.pitch % 12] += b === 0 ? 1.5 : 1;
  }
  const max = Math.max(...h);
  return max > 0 ? h.indexOf(max) : -1;
}

function detectKey(notes, beatsPerBar = 4) {
  const live = notes.filter(n => !n.mute);
  const hist = pitchClassHistogram(live);
  if (hist.every(v => v === 0)) return null;

  const scores = [];
  for (let tonic = 0; tonic < 12; tonic++) {
    const rot = (p) => p.map((_, i) => p[(i - tonic + 12) % 12]);
    scores.push({ tonic, mode: 'major', r: _pearson(hist, rot(MAJOR)) });
    scores.push({ tonic, mode: 'minor', r: _pearson(hist, rot(MINOR)) });
  }
  scores.sort((a, b) => b.r - a.r);

  // Tie-break between close candidates (typically relative major/minor):
  // the key whose tonic is the first bar's chord root and/or the bass's
  // strong-beat note is where the music sits.
  const firstChordRoot = _chordRootPc(live, 0, beatsPerBar);
  const bassPc = _bassDownbeatPc(live, beatsPerBar);
  const best0 = scores[0].r;
  const candidates = scores.filter(s => best0 - s.r <= 0.12).map(s => ({
    ...s,
    adj: s.r + (s.tonic === firstChordRoot ? 0.1 : 0) + (s.tonic === bassPc ? 0.05 : 0),
  }));
  candidates.sort((a, b) => b.adj - a.adj);
  const best = candidates[0];
  const second = candidates.find(s => !(s.tonic === best.tonic && s.mode === best.mode))
    || scores.find(s => !(s.tonic === best.tonic && s.mode === best.mode));

  const fmt = (s) => `${KEY_SPELL[s.mode][s.tonic]} ${s.mode}`;
  const relative = best.mode === 'minor'
    ? { tonic: (best.tonic + 3) % 12, mode: 'major' }
    : { tonic: (best.tonic + 9) % 12, mode: 'minor' };
  const ambiguousWithRelative = second.tonic === relative.tonic && second.mode === relative.mode && Math.abs(best.r - second.r) < 0.12;

  return {
    key: fmt(best),
    tonic: best.tonic,
    mode: best.mode,
    confidence: +best.r.toFixed(2),
    runnerUp: fmt(second),
    note: ambiguousWithRelative
      ? `same notes as ${fmt(second)} (relative key) — tonic chosen from the first chord and the bass`
      : undefined,
    flats: FLAT_KEYS[best.mode].has(best.tonic),
  };
}

function _chordHistogram(notes, lo, hi) {
  const h = new Array(12).fill(0);
  for (const n of notes) {
    if (n.mute) continue;
    const overlap = Math.min(hi, n.start + n.duration) - Math.max(lo, n.start);
    if (overlap > 0) h[n.pitch % 12] += overlap * ((n.velocity ?? 100) / 127);
  }
  return h;
}

function _bestChord(hist) {
  const total = hist.reduce((s, x) => s + x, 0);
  if (!total) return null;
  let best = null;
  for (let root = 0; root < 12; root++) {
    for (const t of CHORD_TYPES) {
      const pcs = t.iv.map(i => (root + i) % 12);
      const inside  = pcs.reduce((s, pc) => s + hist[pc], 0);
      const missing = pcs.filter(pc => hist[pc] === 0).length;
      const score = inside / total - 0.5 * ((total - inside) / total) - 0.15 * missing + (hist[root] / total) * 0.3
        - (t.iv.length === 2 ? 0.05 : 0) - (t.iv.length === 4 ? 0.04 : 0);
      if (!best || score > best.score) best = { root, suffix: t.suffix, score };
    }
  }
  return best && best.score > 0.25 ? best : null;
}

function _chordRootPc(notes, bar, beatsPerBar) {
  const c = _bestChord(_chordHistogram(notes, bar * beatsPerBar, (bar + 1) * beatsPerBar));
  return c ? c.root : -1;
}

function chordsByBar(notes, beatsPerBar = 4, flats = false) {
  const live = notes.filter(n => !n.mute);
  if (!live.length) return [];
  const end  = Math.max(...live.map(n => n.start + n.duration));
  const bars = Math.max(1, Math.ceil(end / beatsPerBar - 1e-6));
  const names = flats ? FLATS : SHARPS;
  const out = [];
  for (let b = 0; b < bars; b++) {
    const c = _bestChord(_chordHistogram(live, b * beatsPerBar, (b + 1) * beatsPerBar));
    out.push(c ? names[c.root] + c.suffix : '—');
  }
  return out;
}

function analyzeNotes(notes, { beatsPerBar = 4, isDrums = false } = {}) {
  const live = notes.filter(n => !n.mute);
  if (!live.length) return { empty: true };
  const pitches = live.map(n => n.pitch);
  const end = Math.max(...live.map(n => n.start + n.duration));
  const offbeat    = live.filter(n => Math.abs((n.start % 1) - 0.5) < 0.01).length / live.length;
  const sixteenths = live.filter(n => [0.25, 0.75].some(f => Math.abs((n.start % 1) - f) < 0.01)).length / live.length;
  const result = {
    notes: live.length,
    lengthBeats: +end.toFixed(2),
    density: `${(live.length / Math.max(end, 1)).toFixed(2)} notes/beat`,
    rhythm: { offbeatShare: +offbeat.toFixed(2), sixteenthShare: +sixteenths.toFixed(2) },
  };
  if (live.some(n => n.probability != null && n.probability < 1)) {
    result.probabilityNotes = live.filter(n => n.probability != null && n.probability < 1).length;
  }
  if (isDrums) {
    const byPitch = {};
    for (const n of live) byPitch[n.pitch] = (byPitch[n.pitch] || 0) + 1;
    result.hitsPerPad = byPitch;
    return result;
  }
  const key = detectKey(live, beatsPerBar);
  result.key    = key;
  result.range  = `${noteName(Math.min(...pitches), key?.flats)}–${noteName(Math.max(...pitches), key?.flats)}`;
  result.chords = chordsByBar(live, beatsPerBar, key?.flats);
  return result;
}

module.exports = { detectKey, chordsByBar, analyzeNotes, pitchClassHistogram, noteName, NOTE_NAMES };
