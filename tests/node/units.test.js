const { test } = require('node:test');
const assert   = require('node:assert');
const path     = require('path');
const { APP, freshDataDir, fakeBridge } = require('./helpers');

const syntax = require(path.join(APP, 'core/actionSyntax'));
const music  = require(path.join(APP, 'intelligence/musicAnalysis'));
const { parseChatHistory } = require(path.join(APP, 'core/prompt'));

const parse = s => s.split(',').map(x => { const [p, st, d, v] = x.trim().split(':').map(Number); return { pitch: p, start: st, duration: d, velocity: v }; });

test('pipe escaping round-trips names containing "|"', () => {
  const parts = syntax.split('param_set | A-Reverb ¦ EQ Eight | EQ Eight | 1 Frequency A | 250 Hz');
  assert.strictEqual(parts[1], 'A-Reverb | EQ Eight');
  assert.strictEqual(syntax.esc('A | B'), 'A ¦ B');
});

test('unterminated action blocks are stripped', () => {
  const t = 'Plan.\n\n```action\ncreate_clip | Kit | 3 | 32\n```\n```action\nset_clip_notes | Kit | 3 | 36:0';
  const r = syntax.stripIncompleteBlock(t);
  assert.ok(r.hadIncomplete);
  assert.strictEqual(syntax.extractBlocks(r.text).length, 1);
});

test('chat log parsing drops timestamps', () => {
  const log = '# C\n\n### **You** — 22:08:08\n\nhola\n\n### **Addie** — 22:08:11\n\n**Bold** start\n';
  const m = parseChatHistory(log);
  assert.deepStrictEqual(m.map(x => x.content), ['hola', '**Bold** start']);
});

test('key detection: i–VI–III–VII resolves to the minor tonic, not the relative major', () => {
  const pad = parse('48:0:4:85,51:0:4:85,55:0:4:80,48:4:4:85,51:4:4:85,56:4:4:80,46:8:4:85,51:8:4:85,55:8:4:80,46:12:3.5:85,50:12:3.5:85,53:12:3.5:80');
  const a = music.analyzeNotes(pad);
  assert.strictEqual(a.key.key, 'C minor');
  assert.deepStrictEqual(a.chords, ['Cm', 'Ab', 'Eb', 'Bb']);
});

test('key detection: plain major cadence', () => {
  const maj = parse('60:0:1:100,64:1:1:100,67:2:1:100,65:4:1:100,69:5:1:100,72:6:1:100,67:8:1:100,71:9:1:100,74:10:1:100,60:12:4:100,64:12:4:100,67:12:4:100');
  assert.strictEqual(music.analyzeNotes(maj).key.key, 'C major');
});

test('executor: read data, JSON commands, notes with probability, save_note', async () => {
  const { dir } = freshDataDir();
  const fs = require('fs');
  require(path.join(APP, 'services/bridge')).isDetected = () => true;
  const sync = require(path.join(APP, 'core/sync'));
  const b = fakeBridge();
  sync.setBridgeFn(b.fn);
  const { executeActions } = require(path.join(APP, 'core/actions'));
  const reply = [
    '```action\nget_clip_notes | Bass | 0\n```',
    '```action\nset_clip_notes | Bass | 1 | 36:0:0.25:100:0.4:12\n```',
    '```action\nclip_edit | {"trackName":"Bass","slotIndex":0,"op":"quantize","grid":"1/16","amount":0.5}\n```',
    '```action\ncreate_automation | Bass | 0 | mixer | volume | points: 0:-40, 16:2.5 kHz\n```',
    '```action\nsave_note | project | ## Groove\n| Role | Pad |\n|---|---|\n| Kick | 36 |\n```',
  ].join('\n');
  const res = await executeActions(reply, b.fn, () => {}, {}, { project: 't' });
  assert.ok(res.every(r => r.success), JSON.stringify(res.filter(r => !r.success)));
  assert.match(res[0].readData, /36:0:0.5:110/);
  const notes = b.calls.find(([c]) => c === 'set_clip_notes')[1].notes;
  assert.deepStrictEqual([notes[0].probability, notes[0].velocityDeviation], [0.4, 12]);
  const ce = b.calls.find(([c]) => c === 'clip_edit')[1];
  assert.deepStrictEqual([ce.trackName, ce.op, ce.grid], ['Bass', 'quantize', '1/16']);
  const auto = b.calls.find(([c]) => c === 'create_automation')[1];
  assert.deepStrictEqual(auto.breakpoints, [[0, '-40'], [16, '2.5 kHz']]);
  const note = fs.readFileSync(path.join(dir, 'projects/t/knowledge/addie-notes.md'), 'utf8');
  assert.match(note, /\| Kick \| 36 \|/);
});
