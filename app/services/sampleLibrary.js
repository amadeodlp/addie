/**
 * sampleLibrary.js — Finds audio files on disk for the producer's sample library.
 *
 * Roots: Ableton User Library (all usual locations), Splice's download folder,
 * plus any folders listed in config.sampleFolders. The index is built lazily on
 * the first search and refreshed after 10 minutes. Search is token-based over
 * the relative path, so "kick 909", "open hat", "vinyl" all work.
 */

const fs   = require('fs');
const os   = require('os');
const path = require('path');

const AUDIO_EXT = new Set(['.wav', '.aif', '.aiff', '.mp3', '.flac', '.ogg']);
const MAX_FILES = 60000;
const TTL_MS    = 10 * 60 * 1000;

let _index = null;   // [{ path, rel, lower }]
let _builtAt = 0;
let _extraRoots = [];

function setExtraRoots(roots) {
  _extraRoots = (roots || []).filter(Boolean);
  _index = null;
}

function defaultRoots() {
  const home = os.homedir();
  const docs = [
    path.join(home, 'Documents'),
    path.join(home, 'OneDrive', 'Documents'),
    path.join(home, 'OneDrive', 'Documentos'),
    path.join(home, 'Music'),
  ];
  const roots = [];
  for (const d of docs) {
    roots.push(path.join(d, 'Ableton', 'User Library'));
    roots.push(path.join(d, 'Splice'));
  }
  return roots;
}

function _walk(root, out) {
  const stack = [root];
  while (stack.length && out.length < MAX_FILES) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (AUDIO_EXT.has(path.extname(e.name).toLowerCase())) {
        const rel = path.relative(root, p);
        out.push({ path: p, rel: `${path.basename(root)}/${rel}`, lower: rel.toLowerCase().replace(/[_\-]+/g, ' ') });
      }
    }
  }
}

function buildIndex() {
  const out = [];
  const seen = new Set();
  for (const r of [...defaultRoots(), ..._extraRoots]) {
    const real = (() => { try { return fs.realpathSync(r); } catch { return null; } })();
    if (!real || seen.has(real)) continue;
    seen.add(real);
    _walk(real, out);
  }
  _index = out;
  _builtAt = Date.now();
  console.log(`[samples] Indexed ${out.length} audio files`);
  return out;
}

/** Token search. Returns up to `limit` { path, name, rel } best matches. */
function searchSamples(query, limit = 25) {
  if (!_index || Date.now() - _builtAt > TTL_MS) buildIndex();
  const tokens = String(query || '').toLowerCase().split(/[\s,_\-]+/).filter(Boolean);
  if (!tokens.length) return [];
  const scored = [];
  for (const f of _index) {
    let score = 0;
    for (const t of tokens) {
      if (!f.lower.includes(t)) { score = -1; break; }
      score += path.basename(f.lower).includes(t) ? 2 : 1;   // file-name hits weigh more than folder hits
    }
    if (score > 0) scored.push({ f, score });
  }
  scored.sort((a, b) => b.score - a.score || a.f.rel.length - b.f.rel.length);
  return scored.slice(0, limit).map(({ f }) => ({ name: path.basename(f.path), rel: f.rel, path: f.path }));
}

module.exports = { searchSamples, setExtraRoots, buildIndex, defaultRoots };
