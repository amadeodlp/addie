/**
 * bridgeToken.js — Shared secret between the Node backend and the Python bridge.
 *
 * The token lives in ~/.addie/bridge-token (readable only by the user). The
 * bridge rejects command POSTs whose X-Addie-Token header does not match, so a
 * web page open in a browser cannot drive Live through 127.0.0.1:3001.
 * Created once with a random value; reused across launches.
 */

const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const crypto = require('crypto');

const TOKEN_PATH = path.join(os.homedir(), '.addie', 'bridge-token');
let _token = null;

function getBridgeToken() {
  if (_token) return _token;
  try {
    if (fs.existsSync(TOKEN_PATH)) {
      const v = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
      if (v.length >= 32) return (_token = v);
    }
    fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
    const v = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(TOKEN_PATH, v, { encoding: 'utf8', mode: 0o600 });
    return (_token = v);
  } catch (e) {
    console.warn('[bridge-token] Could not create token (bridge stays unauthenticated):', e.message);
    return null;
  }
}

module.exports = { getBridgeToken, TOKEN_PATH };
