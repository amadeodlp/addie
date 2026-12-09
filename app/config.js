const { machineIdSync } = require('node-machine-id');
const fs   = require('fs');
const path = require('path');

const DEFAULTS = {
  machineId: null,
  model: {
    apiKey:   '',
    endpoint: '',
    modelId:  '',
  },
  ports: {
    ui:           3000,
    pythonBridge: 3001,
  },
  activeProject: 'default',
};

// ─── API KEY STORAGE ──────────────────────────────────────────────────────────
//
// In the packaged app, Electron's main process owns the API key: it is stored
// encrypted with the OS keychain (safeStorage — DPAPI on Windows, Keychain on
// macOS) in userData/secret.bin, handed to this process as ADDIE_API_KEY, and
// updated through process.parentPort messages. config.json never contains the
// key. Without a secret store (dev runs, or encryption unavailable) the key
// stays in config.json as before.

const SECRET_STORE = process.env.ADDIE_SECRET_STORE === '1' && !!process.parentPort;
let _lastStoredKey = null;

function _storeKey(value) {
  if (!SECRET_STORE || value === _lastStoredKey) return;
  _lastStoredKey = value;
  try { process.parentPort.postMessage({ type: 'store-api-key', value: value || '' }); }
  catch (e) { console.warn('[config] Could not hand the API key to the secret store:', e.message); }
}

function loadConfig(root) {
  const configPath = getConfigPath(root);
  let config = JSON.parse(JSON.stringify(DEFAULTS));

  if (fs.existsSync(configPath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      config = deepMerge(config, saved);
    } catch (e) {
      console.warn('[config] Could not parse config.json, using defaults.');
    }
  }

  if (SECRET_STORE) {
    // A plaintext key left in config.json (older versions) wins once and is
    // migrated into the secret store by the saveConfig below.
    if (!config.model.apiKey && process.env.ADDIE_API_KEY) config.model.apiKey = process.env.ADDIE_API_KEY;
    else if (config.model.apiKey === process.env.ADDIE_API_KEY) _lastStoredKey = config.model.apiKey;
  }

  config.machineId = machineIdSync();
  saveConfig(config, root);
  return config;
}

function saveConfig(config, root) {
  const configPath = getConfigPath(root);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  let toWrite = config;
  if (SECRET_STORE) {
    _storeKey(config.model?.apiKey || '');
    toWrite = { ...config, model: { ...config.model, apiKey: '' } };
  }
  fs.writeFileSync(configPath, JSON.stringify(toWrite, null, 2));
}

function getConfigPath(root) {
  // In production, ADDIE_USER_DATA points to the OS user data dir (writable).
  // In dev, fall back to the repo root so existing config.json still works.
  const base = process.env.ADDIE_USER_DATA || root || path.join(__dirname, '..');
  return path.join(base, 'config.json');
}

function deepMerge(base, override) {
  const result = { ...base };
  for (const key of Object.keys(override)) {
    if (typeof override[key] === 'object' && override[key] !== null && !Array.isArray(override[key])) {
      result[key] = deepMerge(base[key] || {}, override[key]);
    } else {
      result[key] = override[key];
    }
  }
  return result;
}

module.exports = { loadConfig, saveConfig };
