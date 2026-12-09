// Shared fakes for the Node test suite: an isolated data dir, a scripted LLM
// and an in-memory Live bridge.

const fs   = require('fs');
const os   = require('os');
const path = require('path');

const APP = path.join(__dirname, '..', '..', 'app');

function freshDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'addie-test-'));
  const context = require(path.join(APP, 'state/context'));
  context.init(dir);
  context.createProject('t');
  return { dir, context };
}

/** Replace llm.chat with a script: an array of responses (or functions of the call). */
function scriptLLM(script) {
  const llm = require(path.join(APP, 'services/llm'));
  const calls = [];
  llm.chat = async (opts) => {
    calls.push(opts);
    const next = script.shift();
    if (!next) return { text: 'ok', error: false, toolCalls: [] };
    return typeof next === 'function' ? next(opts) : next;
  };
  return calls;
}

const toolCall = (name, args, id = Math.random().toString(36).slice(2)) =>
  ({ id, name, args, rawArgs: JSON.stringify(args), invalid: false });

const toolReply = (text, calls) => ({
  text, error: false, provider: 'Test', toolCalls: calls,
  assistantMessage: { role: 'assistant', content: text, tool_calls: calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.rawArgs } })) },
});

/** Minimal Live session served by a fake bridge. Records every command. */
function fakeBridge() {
  const calls = [];
  const session = {
    tempo: 120, return_names: ['A-Reverb'],
    tracks: [
      { name: 'Drum Kit', type: 'midi', volume: 0.85, volumeDisplay: '0.0 dB', sends: [], devices: [{ name: 'Drum Rack' }] },
      { name: 'Bass', type: 'midi', volume: 0.85, volumeDisplay: '0.0 dB', sends: [], devices: [{ name: 'Addie - Diva' }] },
      { name: 'A-Reverb', type: 'return', volume: 0.85, volumeDisplay: '0.0 dB', sends: [], devices: [{ name: 'Reverb' }] },
    ],
  };
  const clips = {
    sceneCount: 3, scenes: ['Intro', 'Drop', ''], signature: [4, 4],
    tracks: [
      { name: 'Drum Kit', clipSlots: [{ slotIndex: 0, hasClip: true, clipName: 'Beat Main', length: 32 }, { slotIndex: 1, hasClip: true, clipName: 'Beat Push', length: 16 }, { slotIndex: 2, hasClip: false }] },
      { name: 'Bass', clipSlots: [{ slotIndex: 0, hasClip: true, clipName: 'Bass Roll', length: 16 }, { slotIndex: 1, hasClip: false }, { slotIndex: 2, hasClip: false }] },
    ],
  };
  const fn = async (cmd, params) => {
    calls.push([cmd, params]);
    switch (cmd) {
      case 'snapshot_tier1': return session;
      case 'snapshot':       return { tracks: [] };
      case 'browser_list':   return { audio_effects: { Reverb: ['Reverb', 'Hybrid Reverb'] }, plugins: { VST3: ['ValhallaRoom'] } };
      case 'get_clips':      return clips;
      case 'get_arrangement': return { ok: true, tracks: [], locators: [] };
      case 'get_clip_notes': return { ok: true, track: params.trackName, clipLength: 16, noteCount: 3,
        notes: [{ pitch: 36, start: 0, duration: 0.5, velocity: 110 }, { pitch: 32, start: 4, duration: 0.5, velocity: 110 }, { pitch: 39, start: 8, duration: 0.5, velocity: 110 }] };
      case 'param_get':      return { value: 0.5, display: '250 Hz' };
      default:               return { ok: true };
    }
  };
  return { fn, calls, session, clips };
}

module.exports = { APP, freshDataDir, scriptLLM, toolCall, toolReply, fakeBridge };
