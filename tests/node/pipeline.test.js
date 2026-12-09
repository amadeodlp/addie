const { test } = require('node:test');
const assert   = require('node:assert');
const path     = require('path');
const { APP, freshDataDir, scriptLLM, toolCall, toolReply, fakeBridge } = require('./helpers');

freshDataDir();
const bridge = require(path.join(APP, 'services/bridge'));
bridge.isDetected = () => true;

// The LLM must be scripted before chat.js captures llm.chat.
const script = [];
scriptLLM(script);
const sync = require(path.join(APP, 'core/sync'));
const chatMod = require(path.join(APP, 'core/chat'));

function harness() {
  const b = fakeBridge();
  sync.setBridgeFn(b.fn);
  const sent = [];
  const config = { activeProject: 't', activeConversation: null, model: { apiKey: 'x' } };
  const deps = { config, saveConfig: () => {}, sendToBridge: b.fn, send: (_ws, msg) => sent.push(msg) };
  return { b, sent, config, deps };
}

test('tool loop: reads run immediately, writes become a pending plan, confirm executes them', async () => {
  const h = harness();
  script.length = 0;
  script.push(
    toolReply('', [toolCall('read_clip_notes', { track: 'Bass', slot: 0 })]),
    (opts) => {
      const toolMsg = opts.messages.find(m => m.role === 'tool');
      assert.match(toolMsg.content, /ANALYSIS/);
      assert.match(toolMsg.content, /"key"/);
      return toolReply('Second bass in the same key, slot 1.', [
        toolCall('create_clip', { track: 'Bass', slot: 1, length_beats: 16, name: 'Bass B', notes: '36:0:0.5:110:0.5' }),
        toolCall('drum_pad', { track: 'Drum Kit', op: 'choke', notes: [49, 50], group: 1 }),
      ]);
    },
  );
  await chatMod.handleChat('write a second bass in the same key and choke the hats', null, h.deps);

  const pending = h.sent.find(m => m.type === 'action_pending');
  assert.ok(pending, 'plan proposed');
  assert.deepStrictEqual(pending.actions.map(a => a.command), ['create_clip', 'set_clip_notes', 'set_clip_name', 'drum_pad']);
  assert.ok(!h.b.calls.some(([c]) => c === 'create_clip'), 'nothing written before confirmation');

  script.push({ text: 'Done.', error: false, toolCalls: [] });   // wrap-up
  await chatMod.confirmActions(h.config.activeConversation);
  const cmds = h.b.calls.map(([c]) => c);
  assert.ok(cmds.includes('create_clip') && cmds.includes('set_clip_notes') && cmds.includes('drum_pad'));
  const notes = h.b.calls.find(([c]) => c === 'set_clip_notes')[1].notes;
  assert.strictEqual(notes[0].probability, 0.5);
  const choke = h.b.calls.find(([c]) => c === 'drum_pad')[1];
  assert.deepStrictEqual([choke.op, choke.group, choke.notes], ['choke', 1, [49, 50]]);
});

test('tool loop: writes requested together with reads are deferred, not executed', async () => {
  const h = harness();
  script.length = 0;
  script.push(
    toolReply('', [toolCall('search_devices', { query: 'reverb' }), toolCall('load_device', { track: 'Bass', device: 'Reverb' })]),
    (opts) => {
      const deferred = opts.messages.filter(m => m.role === 'tool').find(m => /Deferred/.test(m.content));
      assert.ok(deferred, 'write deferred');
      return { text: 'Hybrid Reverb is installed.', error: false, toolCalls: [] };
    },
  );
  await chatMod.handleChat('what reverbs do I have?', null, h.deps);
  assert.ok(!h.sent.some(m => m.type === 'action_pending'));
});

test('arrange_from_scenes expands scenes into placements and locators', async () => {
  const h = harness();
  script.length = 0;
  script.push(toolReply('Intro 8 bars, drop 8.', [toolCall('arrange_from_scenes', { sections: [{ scene: 'Intro', bars: 8 }, { scene: 'Drop', bars: 8 }] })]));
  await chatMod.handleChat('arrange it from the scenes', null, h.deps);
  const pending = h.sent.find(m => m.type === 'action_pending');
  const lines = pending.actions.map(a => `${a.command} | ${a.args}`);
  assert.ok(lines.includes('set_locator | 0 | Intro'));
  assert.ok(lines.includes('set_locator | 32 | Drop'));
  assert.strictEqual(lines.filter(l => l.startsWith('arrangement_place_clip | Drum Kit | 0')).length, 1);
  assert.deepStrictEqual(lines.filter(l => l.startsWith('arrangement_place_clip | Bass | 0')), ['arrangement_place_clip | Bass | 0 | 0', 'arrangement_place_clip | Bass | 0 | 16']);
  assert.deepStrictEqual(lines.filter(l => l.startsWith('arrangement_place_clip | Drum Kit | 1')), ['arrangement_place_clip | Drum Kit | 1 | 32', 'arrangement_place_clip | Drum Kit | 1 | 48']);
});

test('providers without tools fall back to text actions', async () => {
  const h = harness();
  script.length = 0;
  script.push(
    { text: 'tools not supported', error: true, toolsUnsupported: true },
    { text: 'Muting the bass.\n\n```action\nset_mute | Bass | true\n```', error: false, toolCalls: [] },
  );
  await chatMod.handleChat('mute the bass', null, h.deps);
  const pending = h.sent.find(m => m.type === 'action_pending');
  assert.deepStrictEqual(pending.actions.map(a => a.command), ['set_mute']);
});

test('truncated tool arguments are never proposed', async () => {
  const h = harness();
  script.length = 0;
  script.push({ text: '', error: false, truncated: true, toolCalls: [{ id: '1', name: 'create_clip', args: null, rawArgs: '{"track":"Ba', invalid: true }], assistantMessage: {} });
  await chatMod.handleChat('write a long bassline', null, h.deps);
  assert.ok(!h.sent.some(m => m.type === 'action_pending'));
  assert.match(h.sent.filter(m => m.type === 'chat').pop().text, /cut off/);
});
