/**
 * abletonOptions.js — Manages Ableton's Options.txt for Addie.
 *
 * -_PluginAutoPopulateThreshold=N makes Live expose ALL parameters of any
 * plug-in with ≤ N parameters automatically (no Configure mode needed).
 * Live's default is 64; the maximum is 128. Addie sets it to 128 so most
 * third-party effects are fully controllable out of the box.
 *
 * Scope and safety:
 *   - Only touches Preferences folders of Live 11 and 12 (the supported versions).
 *   - Never removes or reorders existing lines; only adds or raises the threshold.
 *   - Takes effect after Live restarts, and only for newly loaded plug-in instances.
 */

const fs   = require('fs');
const os   = require('os');
const path = require('path');

const KEY       = '-_PluginAutoPopulateThreshold';
const THRESHOLD = 128;

function _prefsRoots() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return [path.join(appData, 'Ableton')];
  }
  if (process.platform === 'darwin') {
    return [path.join(os.homedir(), 'Library', 'Preferences', 'Ableton')];
  }
  return [];
}

/** Absolute Preferences folders for every installed Live 11/12 version. */
function findPreferenceDirs() {
  const dirs = [];
  for (const root of _prefsRoots()) {
    if (!fs.existsSync(root)) continue;
    for (const name of fs.readdirSync(root)) {
      if (!/^Live 1[12](\.|\s|$)/.test(name)) continue;
      // Windows: Ableton/Live x.y/Preferences — macOS: Ableton/Live x.y (no subfolder)
      const win = path.join(root, name, 'Preferences');
      const dir = fs.existsSync(win) ? win : path.join(root, name);
      if (fs.existsSync(path.join(dir, 'Preferences.cfg'))) dirs.push(dir);
    }
  }
  return dirs;
}

/**
 * Ensure every Live 11/12 Options.txt has the threshold at 128.
 * Returns [{ dir, action: 'added'|'raised'|'unchanged', previous? }].
 */
function ensurePluginAutoPopulate() {
  const out = [];
  for (const dir of findPreferenceDirs()) {
    const file = path.join(dir, 'Options.txt');
    const raw  = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const lines = raw.split(/\r?\n/);
    const idx = lines.findIndex(l => l.trim().toLowerCase().startsWith(KEY.toLowerCase()));
    if (idx === -1) {
      const body = raw.trim() ? `${raw.replace(/\s*$/, '')}\n${KEY}=${THRESHOLD}\n` : `${KEY}=${THRESHOLD}\n`;
      fs.writeFileSync(file, body, 'utf8');
      out.push({ dir, action: 'added' });
      continue;
    }
    const current = parseInt(lines[idx].split('=')[1], 10);
    if (Number.isFinite(current) && current >= THRESHOLD) {
      out.push({ dir, action: 'unchanged', previous: current });
      continue;
    }
    lines[idx] = `${KEY}=${THRESHOLD}`;
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    out.push({ dir, action: 'raised', previous: Number.isFinite(current) ? current : null });
  }
  return out;
}

module.exports = { ensurePluginAutoPopulate, findPreferenceDirs, THRESHOLD };
