/**
 * tools.js — Native tool-calling definitions.
 *
 * Every capability is a tool with a JSON schema:
 *   kind 'read'  — executed immediately inside the turn (no confirmation),
 *                  its text result is fed back to the model.
 *   kind 'write' — proposed to the producer; after confirmation it is turned
 *                  into one or more action bodies (`toBodies`) and executed by
 *                  the existing executor in actions.js, which keeps all runtime
 *                  compensation (resync, rename patching, slot redirects, retry,
 *                  read-back verification).
 *
 * Commands added for the creative features carry a JSON payload
 * ("clip_edit | {...}") — see JSON_COMMANDS in actions.js.
 */

const syntax  = require('./actionSyntax');
const sync    = require('./sync');
const music   = require('../intelligence/musicAnalysis');
const samples = require('../services/sampleLibrary');

const e = syntax.esc;
const str  = (description, extra = {}) => ({ type: 'string', description, ...extra });
const num  = (description, extra = {}) => ({ type: 'number', description, ...extra });
const int  = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const bool = (description) => ({ type: 'boolean', description });
const obj  = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const NOTES_DESC = 'Notes as "pitch:start:duration:velocity[:probability[:velocityDeviation]]", comma-separated. '
  + 'pitch = MIDI note (C3 = 60), start/duration in beats from the clip start, velocity 1-127, '
  + 'probability 0-1 (optional, Live 11+), velocityDeviation -127..127 (optional, random velocity range). '
  + 'Example: "36:0:0.25:120, 42:0.5:0.25:90:0.6"';

const json = (command, payload) => `${command} | ${JSON.stringify(payload)}`;
const value = (v) => String(v).trim();

// ─── WRITE TOOLS ──────────────────────────────────────────────────────────────

const WRITE = [
  {
    name: 'set_parameter',
    description: 'Set a device parameter. Value in DISPLAY units with unit ("-18 dB", "350 Hz", "2.5 kHz", "400 ms", "1.5 s", "40 %") or the exact choice name for quantized parameters. For a plug-in inside a Rack set inner_device (the ┗ name shown in DEVICE PARAMETERS); otherwise you hit the Rack macros. Only for parameters you have seen (DEVICE PARAMETERS or get_track_details) — never guess names, never for a device loaded in this same batch.',
    parameters: obj({ track: str('Track name'), device: str('Device (or Rack) name on the track'), inner_device: str('Inner device inside the Rack (optional)'), parameter: str('Exact parameter name'), value: str('Target value in display units or choice name') }, ['track', 'device', 'parameter', 'value']),
    toBodies: a => [a.inner_device
      ? `param_set_inner | ${e(a.track)} | ${e(a.device)} | ${e(a.inner_device)} | ${e(a.parameter)} | ${value(a.value)}`
      : `param_set | ${e(a.track)} | ${e(a.device)} | ${e(a.parameter)} | ${value(a.value)}`],
  },
  {
    name: 'load_device',
    description: 'Load a device, plug-in or preset (exact item name from search_devices) at the end of the track\'s chain. The track must exist. Its parameters become visible next turn.',
    parameters: obj({ track: str('Track name (audio, MIDI, return or master)'), device: str('Exact item name from search_devices') }, ['track', 'device']),
    toBodies: a => [`browser_insert | ${e(a.track)} | ${e(a.device)}`],
  },
  {
    name: 'delete_device',
    description: 'Remove a device from a track.',
    parameters: obj({ track: str('Track'), device: str('Device name') }, ['track', 'device']),
    toBodies: a => [`delete_device | ${e(a.track)} | ${e(a.device)}`],
  },
  {
    name: 'move_device',
    description: 'Move a device to a new position (0 = first) in the track\'s chain.',
    parameters: obj({ track: str('Track'), device: str('Device name'), index: int('New position, 0-based') }, ['track', 'device', 'index']),
    toBodies: a => [`move_device | ${e(a.track)} | ${e(a.device)} | ${a.index}`],
  },
  {
    name: 'enable_device',
    description: 'Bypass (enabled=false) or re-enable a device, optionally an inner device inside a Rack.',
    parameters: obj({ track: str('Track'), device: str('Device or Rack name'), inner_device: str('Inner device (optional)'), enabled: bool('true = on, false = bypassed') }, ['track', 'device', 'enabled']),
    toBodies: a => [a.inner_device
      ? `enable_device | ${e(a.track)} | ${e(a.device)} | ${e(a.inner_device)} | ${!!a.enabled}`
      : `enable_device | ${e(a.track)} | ${e(a.device)} | ${!!a.enabled}`],
  },
  {
    name: 'create_track',
    description: 'Create an empty audio or MIDI track (appended at the end).',
    parameters: obj({ type: str('audio or midi', { enum: ['audio', 'midi'] }), name: str('Track name') }, ['type', 'name']),
    toBodies: a => [`create_track | ${a.type} | ${e(a.name)}`],
  },
  {
    name: 'delete_track',
    description: 'Delete a track. Only when the producer asked for it.',
    parameters: obj({ track: str('Track') }, ['track']),
    toBodies: a => [`delete_track | ${e(a.track)}`],
  },
  {
    name: 'rename_track',
    description: 'Rename a track. Never give two tracks the same name; never put a send letter ("C-") in a return name.',
    parameters: obj({ track: str('Current name'), new_name: str('New name') }, ['track', 'new_name']),
    toBodies: a => [`rename_track | ${e(a.track)} | ${e(a.new_name)}`],
  },
  {
    name: 'duplicate_track',
    description: 'Duplicate a track with its devices and clips.',
    parameters: obj({ track: str('Track') }, ['track']),
    toBodies: a => [`duplicate_track | ${e(a.track)}`],
  },
  {
    name: 'group_tracks',
    description: 'Group adjacent tracks.',
    parameters: obj({ tracks: { type: 'array', items: { type: 'string' }, description: 'Adjacent track names' }, name: str('Group name (optional)') }, ['tracks']),
    toBodies: a => [`group_tracks | ${a.tracks.map(e).join(', ')}${a.name ? ` | ${e(a.name)}` : ''}`],
  },
  {
    name: 'ungroup_tracks',
    description: 'Ungroup a group track.',
    parameters: obj({ track: str('Group track') }, ['track']),
    toBodies: a => [`ungroup_tracks | ${e(a.track)}`],
  },
  {
    name: 'set_mixer',
    description: 'Set volume, pan and/or sends of a track in display units. Check "Send slots" in SESSION OVERVIEW for which letter feeds which return.',
    parameters: obj({
      track: str('Track'),
      volume: str('e.g. "-6 dB"'),
      pan: str('e.g. "25L", "C", "10R"'),
      sends: { type: 'object', description: 'Send letter → level, e.g. {"A": "-18 dB", "B": "-inf dB"}', additionalProperties: { type: 'string' } },
    }, ['track']),
    toBodies: a => {
      const kv = [];
      if (a.volume != null) kv.push(`volume:${value(a.volume)}`);
      if (a.pan != null) kv.push(`pan:${value(a.pan)}`);
      for (const [k, v] of Object.entries(a.sends || {})) kv.push(`send_${k.toUpperCase()}:${value(v)}`);
      return kv.length ? [`set_mixer | ${e(a.track)} | ${kv.join(' ')}`] : [];
    },
  },
  {
    name: 'set_mute',
    description: 'Mute or unmute a track.',
    parameters: obj({ track: str('Track'), muted: bool('true = muted') }, ['track', 'muted']),
    toBodies: a => [`set_mute | ${e(a.track)} | ${!!a.muted}`],
  },
  {
    name: 'set_solo',
    description: 'Solo or unsolo a track.',
    parameters: obj({ track: str('Track'), solo: bool('true = soloed') }, ['track', 'solo']),
    toBodies: a => [`set_solo | ${e(a.track)} | ${!!a.solo}`],
  },
  {
    name: 'set_routing',
    description: 'Set input/output routing using the exact names from get_routing_options or the overview\'s [routing options].',
    parameters: obj({ track: str('Track'), output: str('Output type'), output_channel: str('Output channel'), input: str('Input type'), input_channel: str('Input channel') }, ['track']),
    toBodies: a => {
      const kv = [];
      if (a.output) kv.push(`output:${a.output}`);
      if (a.output_channel) kv.push(`output_channel:${a.output_channel}`);
      if (a.input) kv.push(`input:${a.input}`);
      if (a.input_channel) kv.push(`input_channel:${a.input_channel}`);
      return [`set_routing | ${e(a.track)} | ${kv.join(' | ')}`];
    },
  },
  {
    name: 'create_return',
    description: 'Create a return track (gets the next send letter). Name without a letter prefix.',
    parameters: obj({ name: str('Return name, e.g. "Room"') }, ['name']),
    toBodies: a => [`create_return | ${e(a.name)}`],
  },
  {
    name: 'delete_return',
    description: 'Delete a return track.',
    parameters: obj({ track: str('Return track') }, ['track']),
    toBodies: a => [`delete_return | ${e(a.track)}`],
  },
  {
    name: 'set_tempo',
    description: 'Set the song tempo.',
    parameters: obj({ bpm: num('Beats per minute') }, ['bpm']),
    toBodies: a => [`set_tempo | ${a.bpm}`],
  },
  {
    name: 'set_loop',
    description: 'Set the Arrangement loop.',
    parameters: obj({ enabled: bool('Loop on/off'), start: num('Start beat'), length: num('Length in beats') }, ['enabled']),
    toBodies: a => [`set_loop | enabled:${!!a.enabled}${a.start != null ? ` start:${a.start}` : ''}${a.length != null ? ` length:${a.length}` : ''}`],
  },
  {
    name: 'create_clip',
    description: 'Create a MIDI clip in a FREE Session slot (see CLIP LAYOUT), optionally with notes and a name — all in one step. length_beats must match the content (4 = 1 bar in 4/4).',
    parameters: obj({ track: str('MIDI track'), slot: int('Free slot index (0-based)'), length_beats: num('Clip length in beats'), name: str('Clip name'), notes: str(NOTES_DESC) }, ['track', 'slot', 'length_beats']),
    toBodies: a => [
      `create_clip | ${e(a.track)} | ${a.slot} | ${a.length_beats}`,
      ...(a.notes ? [`set_clip_notes | ${e(a.track)} | ${a.slot} | ${a.notes}`] : []),
      ...(a.name ? [`set_clip_name | ${e(a.track)} | ${a.slot} | ${e(a.name)}`] : []),
    ],
  },
  {
    name: 'write_notes',
    description: 'Replace ALL notes of an existing MIDI clip. Only when the producer asked to change that clip — prefer a new clip in a free slot otherwise.',
    parameters: obj({ track: str('Track'), slot: int('Slot index'), notes: str(NOTES_DESC) }, ['track', 'slot', 'notes']),
    toBodies: a => [`set_clip_notes | ${e(a.track)} | ${a.slot} | ${a.notes}`],
  },
  {
    name: 'rename_clip',
    description: 'Rename a Session clip.',
    parameters: obj({ track: str('Track'), slot: int('Slot index'), name: str('New name') }, ['track', 'slot', 'name']),
    toBodies: a => [`set_clip_name | ${e(a.track)} | ${a.slot} | ${e(a.name)}`],
  },
  {
    name: 'delete_clip',
    description: 'Delete a Session clip. Only when explicitly asked.',
    parameters: obj({ track: str('Track'), slot: int('Slot index') }, ['track', 'slot']),
    toBodies: a => [`delete_clip | ${e(a.track)} | ${a.slot}`],
  },
  {
    name: 'create_scene',
    description: 'Add a scene at the end.',
    parameters: obj({}),
    toBodies: () => ['create_scene'],
  },
  {
    name: 'write_automation',
    description: 'Write a clip envelope on a Session clip (ramps between points are interpolated). device = "mixer" for volume / pan / send_A…; for a Rack inner device use "RackName::InnerDevice". Values in display units ("-40", "2.5 kHz", "400 ms", "-inf").',
    parameters: obj({
      track: str('Track'), slot: int('Clip slot'), device: str('"mixer", a device name, or "Rack::Inner"'),
      parameter: str('Parameter name, or volume / pan / send_A for mixer'),
      points: { type: 'array', description: 'Breakpoints in clip beats', items: obj({ beat: num('Beat in the clip'), value: str('Value in display units') }, ['beat', 'value']) },
    }, ['track', 'slot', 'device', 'parameter', 'points']),
    toBodies: a => [`create_automation | ${e(a.track)} | ${a.slot} | ${e(a.device)} | ${e(a.parameter)} | points: ${a.points.map(p => `${p.beat}:${value(p.value)}`).join(', ')}`],
  },
  {
    name: 'clear_automation',
    description: 'Remove a clip envelope.',
    parameters: obj({ track: str('Track'), slot: int('Clip slot'), device: str('"mixer" or device name'), parameter: str('Parameter') }, ['track', 'slot', 'device', 'parameter']),
    toBodies: a => [`clear_automation | ${e(a.track)} | ${a.slot} | ${e(a.device)} | ${e(a.parameter)}`],
  },
  {
    name: 'arrangement_place_clip',
    description: 'Copy a Session clip (notes + clip envelopes) into the Arrangement at a beat (bar N = (N-1)*4 in 4/4).',
    parameters: obj({ track: str('Track'), slot: int('Session slot'), beat: num('Arrangement position in beats') }, ['track', 'slot', 'beat']),
    toBodies: a => [`arrangement_place_clip | ${e(a.track)} | ${a.slot} | ${a.beat}`],
  },
  {
    name: 'arrangement_create_midi_clip',
    description: 'Create a MIDI clip directly in the Arrangement (Live 12.1.10+). Note starts are relative to the clip.',
    parameters: obj({ track: str('MIDI track'), start_beat: num('Position'), length_beats: num('Length'), name: str('Clip name'), notes: str(NOTES_DESC) }, ['track', 'start_beat', 'length_beats', 'name']),
    toBodies: a => [`arrangement_create_midi_clip | ${e(a.track)} | ${a.start_beat} | ${a.length_beats} | ${e(a.name)}${a.notes ? ` | ${a.notes}` : ''}`],
  },
  {
    name: 'arrangement_delete_clip',
    description: 'Delete the Arrangement clip that starts at a beat.',
    parameters: obj({ track: str('Track'), start_beat: num('Clip start') }, ['track', 'start_beat']),
    toBodies: a => [`arrangement_delete_clip | ${e(a.track)} | ${a.start_beat}`],
  },
  {
    name: 'set_locator',
    description: 'Add or rename an Arrangement locator (section marker). Transport must be stopped.',
    parameters: obj({ beat: num('Position in beats'), name: str('Locator name') }, ['beat']),
    toBodies: a => [`set_locator | ${a.beat}${a.name ? ` | ${e(a.name)}` : ''}`],
  },
  {
    name: 'arrange_from_scenes',
    description: 'Build the Arrangement from Session scenes: each section plays one scene for N bars. Every clip in that scene is placed (repeated to fill the section) and a locator named after the section is added. Use scene names or indices from CLIP LAYOUT.',
    parameters: obj({
      start_bar: int('Bar where the first section starts (default 1)'),
      sections: { type: 'array', items: obj({ scene: str('Scene name or 0-based index'), bars: int('Section length in bars'), name: str('Locator name (default: scene name)') }, ['scene', 'bars']) },
    }, ['sections']),
    toBodies: (a, ctx) => expandScenes(a, ctx),
  },
  {
    name: 'copy_clip',
    description: 'Copy a Session clip to a free slot on the same or another track of the same type (MIDI→MIDI, audio→audio).',
    parameters: obj({ track: str('Source track'), slot: int('Source slot'), target_track: str('Target track'), target_slot: int('Free target slot') }, ['track', 'slot', 'target_track', 'target_slot']),
    toBodies: a => [json('copy_clip', { trackName: a.track, slotIndex: a.slot, targetTrack: a.target_track, targetSlot: a.target_slot })],
  },
  {
    name: 'edit_clip',
    description: 'Edit a Session clip: quantize (grid "1/4","1/8","1/8T","1/16","1/16T","1/32", amount 0-1), quantize_pitch (one pitch), duplicate_loop (MIDI), crop, or set properties (looping, loop_start, loop_end, gain 0-1 / pitch_coarse / pitch_fine / warp_mode for audio, launch_mode trigger|gate|toggle|repeat, legato, velocity_amount 0-1, groove = groove-pool name or "none").',
    parameters: obj({
      track: str('Track'), slot: int('Slot'),
      op: str('Operation', { enum: ['quantize', 'quantize_pitch', 'duplicate_loop', 'crop', 'set'] }),
      grid: str('Quantize grid'), amount: num('Quantize amount 0-1'), pitch: int('Pitch for quantize_pitch'),
      looping: bool('Loop on/off'), loop_start: num('Loop start beat'), loop_end: num('Loop end beat'),
      gain: num('Audio clip gain 0-1'), pitch_coarse: int('Audio transpose in semitones'), pitch_fine: num('Audio detune in cents'),
      warp_mode: str('beats|tones|texture|re-pitch|complex|complex pro'), launch_mode: str('trigger|gate|toggle|repeat'),
      legato: bool('Legato launch'), velocity_amount: num('Velocity → volume amount 0-1'), groove: str('Groove-pool groove name, or "none"'),
    }, ['track', 'slot', 'op']),
    toBodies: a => {
      const p = { trackName: a.track, slotIndex: a.slot, op: a.op };
      const map = { grid: 'grid', amount: 'amount', pitch: 'pitch', looping: 'looping', loop_start: 'loopStart', loop_end: 'loopEnd',
        gain: 'gain', pitch_coarse: 'pitchCoarse', pitch_fine: 'pitchFine', warp_mode: 'warpMode', launch_mode: 'launchMode',
        legato: 'legato', velocity_amount: 'velocityAmount', groove: 'groove' };
      for (const [k, v] of Object.entries(map)) if (a[k] !== undefined) p[v] = a[k];
      return [json('clip_edit', p)];
    },
  },
  {
    name: 'set_groove',
    description: 'Adjust a groove in the groove pool (amounts 0-100): timing, random, velocity, quantization, base grid. Apply it to clips with edit_clip op=set groove=<name>.',
    parameters: obj({ name: str('Groove name'), timing: num('0-100'), random: num('0-100'), velocity: num('0-100'), quantization: num('0-100'), base: str('1/4|1/8|1/8t|1/16|1/16t|1/32') }, ['name']),
    toBodies: a => [json('set_groove', a)],
  },
  {
    name: 'drum_pad',
    description: 'Drum Rack pads: op=choke puts pads (notes) in a choke group 1-16 (0 = none) so e.g. the closed hat cuts the open hat; op=copy_pad copies a pad (sample, devices) to another note; op=mute/solo a pad.',
    parameters: obj({
      track: str('Track with the Drum Rack'), op: str('choke|copy_pad|mute|solo', { enum: ['choke', 'copy_pad', 'mute', 'solo'] }),
      notes: { type: 'array', items: { type: 'integer' }, description: 'Pad notes for choke' }, group: int('Choke group'),
      from_note: int('copy_pad source'), to_note: int('copy_pad destination'), note: int('Pad for mute/solo'), value: bool('mute/solo state'),
    }, ['track', 'op']),
    toBodies: a => [json('drum_pad', { trackName: a.track, op: a.op, notes: a.notes, group: a.group, fromNote: a.from_note, toNote: a.to_note, note: a.note, value: a.value })],
  },
  {
    name: 'rack_variation',
    description: 'Rack macro variations (Live 11+): store the current macro settings as a new variation, recall/delete one by index, or randomize macros. Great for A/B-ing sounds.',
    parameters: obj({ track: str('Track'), rack: str('Rack name'), op: str('store|recall|delete|randomize', { enum: ['store', 'recall', 'delete', 'randomize'] }), index: int('Variation index for recall/delete') }, ['track', 'rack', 'op']),
    toBodies: a => [json('rack_variation', { trackName: a.track, deviceName: a.rack, op: a.op, index: a.index })],
  },
  {
    name: 'simpler',
    description: 'Simpler operations — on a Simpler on the track (device) or inside a Drum Rack pad (pad_note). op=load_sample loads an audio file (absolute path from search_samples) replacing the current sample; reverse; crop; warp_as (beats); warp_double; warp_half; set playback_mode classic|one-shot|slicing, voices, retrigger. A pad must already contain a Simpler (copy a filled pad first with drum_pad copy_pad).',
    parameters: obj({
      track: str('Track'), device: str('Simpler name (when not a pad)'), pad_note: int('Drum Rack pad note'),
      op: str('Operation', { enum: ['load_sample', 'reverse', 'crop', 'warp_as', 'warp_double', 'warp_half', 'set'] }),
      path: str('Absolute sample path for load_sample'), beats: int('warp_as length'),
      playback_mode: str('classic|one-shot|slicing'), voices: int('Voices'), retrigger: bool('Retrigger'),
    }, ['track', 'op']),
    toBodies: a => [json('simpler', { trackName: a.track, deviceName: a.device, padNote: a.pad_note, op: a.op, path: a.path, beats: a.beats, playbackMode: a.playback_mode, voices: a.voices, retrigger: a.retrigger })],
  },
  {
    name: 'create_audio_clip',
    description: 'Put an audio file (absolute path from search_samples) on an audio track — in a free Session slot, or in the Arrangement at a beat (Live 12).',
    parameters: obj({ track: str('Audio track'), path: str('Absolute file path'), slot: int('Free Session slot'), beat: num('Arrangement position instead of a slot') }, ['track', 'path']),
    toBodies: a => [json('create_audio_clip', { trackName: a.track, path: a.path, slotIndex: a.slot, beat: a.beat })],
  },
  {
    name: 'set_scale',
    description: 'Set Live\'s global scale (Live 12): root note, scale name (Major, Minor, Dorian, …) and whether Scale Mode is on.',
    parameters: obj({ root: str('Root note, e.g. "C", "Eb", "F#"'), scale: str('Scale name'), enabled: bool('Scale Mode on/off') }, []),
    toBodies: a => [json('set_scale', a)],
  },
  {
    name: 'capture_midi',
    description: 'Capture what the producer just played on a MIDI track (without recording) into a clip.',
    parameters: obj({ destination: str('session|arrangement', { enum: ['session', 'arrangement'] }) }, []),
    toBodies: a => [json('capture_midi', { destination: a.destination || 'session' })],
  },
  {
    name: 'save_note',
    description: 'Save durable knowledge: scope "project" → this project\'s addie-notes.md; "global" → producer.md for every project. Use whenever the producer asks to remember/record something. Markdown allowed.',
    parameters: obj({ scope: str('project|global', { enum: ['project', 'global'] }), text: str('Markdown text') }, ['scope', 'text']),
    toBodies: a => [`save_note | ${a.scope} | ${a.text}`],
  },
];

// ─── READ TOOLS ───────────────────────────────────────────────────────────────

const READ = [
  {
    name: 'get_track_details',
    description: 'Full device chains with every parameter (current values, ranges, choices) for the given tracks, read live. Call before changing parameters you have not seen this turn.',
    parameters: obj({ tracks: { type: 'array', items: { type: 'string' }, description: 'Track names' } }, ['tracks']),
    run: async (a) => {
      const r = await sync.fetchTrackDetails(a.tracks);
      return r.tracks?.length ? sync.formatDevicesForPrompt(r.tracks) : `No tracks found among: ${a.tracks.join(', ')}`;
    },
  },
  {
    name: 'search_devices',
    description: 'Search installed devices, plug-ins and presets (Ableton browser) by name or category. Returns exact names usable in load_device.',
    parameters: obj({ query: str('Words to match, e.g. "reverb", "valhalla", "drum rack", "eq"') }, ['query']),
    run: async (a) => searchBrowser(a.query),
  },
  {
    name: 'read_clip_notes',
    description: 'Read every note of a Session clip plus a deterministic analysis: key (with relative-key ambiguity), chord per bar, range, density, rhythm. Use it before rewriting, harmonizing, or writing parts against an existing clip.',
    parameters: obj({ track: str('Track'), slot: int('Slot'), drums: bool('true for drum clips (skips key/chords, counts hits per pad)') }, ['track', 'slot']),
    run: async (a, ctx) => {
      const r = await ctx.sendToBridge('get_clip_notes', { trackName: a.track, slotIndex: a.slot });
      const notes = (r.notes || []).sort((x, y) => x.start - y.start || x.pitch - y.pitch);
      const analysis = music.analyzeNotes(notes, { isDrums: !!a.drums, beatsPerBar: ctx.beatsPerBar || 4 });
      const fmt = n => `${n.pitch}:${+(+n.start).toFixed(3)}:${+(+n.duration).toFixed(3)}:${Math.round(n.velocity)}${n.probability != null ? `:${n.probability}` : ''}`;
      const body = notes.map(fmt).join(', ');
      return `${r.track} slot ${a.slot} — ${r.clipLength} beats, ${r.noteCount} notes\nANALYSIS: ${JSON.stringify(analysis)}\nNOTES (pitch:start:dur:vel[:prob]): ${body.length > 7000 ? body.slice(0, 7000) + ' …[truncated]' : body}`;
    },
  },
  {
    name: 'read_automation',
    description: 'Read a clip envelope.',
    parameters: obj({ track: str('Track'), slot: int('Slot'), device: str('"mixer" or device name'), parameter: str('Parameter') }, ['track', 'slot', 'device', 'parameter']),
    run: async (a, ctx) => {
      const p = a.device.toLowerCase() === 'mixer'
        ? { trackName: a.track, slotIndex: a.slot, mixerParam: a.parameter }
        : { trackName: a.track, slotIndex: a.slot, deviceName: a.device, paramName: a.parameter };
      return JSON.stringify(await ctx.sendToBridge('read_automation', p));
    },
  },
  {
    name: 'get_routing_options',
    description: 'Available input/output routing names for a track.',
    parameters: obj({ track: str('Track') }, ['track']),
    run: async (a, ctx) => JSON.stringify(await ctx.sendToBridge('get_routing_options', { trackName: a.track })),
  },
  {
    name: 'measure_levels',
    description: 'Listen to the session while the PRODUCER plays it (Addie never starts playback): samples every track\'s output meter for N seconds and returns peak and mean level per track (approx dBFS), L/R balance and clipping. Ask the producer to press play first. Use for gain staging and balance decisions instead of guessing.',
    parameters: obj({ seconds: int('Measurement window, 2-20 (default 8)') }, []),
    run: async (a, ctx) => {
      const seconds = Math.max(2, Math.min(20, a.seconds || 8));
      ctx.status?.(`Listening for ${seconds}s…`);
      await ctx.sendToBridge('meter_start', { seconds });
      await new Promise(r => setTimeout(r, seconds * 1000 + 600));
      let res = await ctx.sendToBridge('meter_result', {});
      for (let i = 0; res?.pending && i < 10; i++) { await new Promise(r => setTimeout(r, 500)); res = await ctx.sendToBridge('meter_result', {}); }
      if (res?.silent) return `No signal on any track during ${seconds}s (transport ${res.playing ? 'playing' : 'stopped'}). Ask the producer to start playback and measure again.`;
      return JSON.stringify(res);
    },
  },
  {
    name: 'search_samples',
    description: 'Search the producer\'s sample library on disk (Ableton User Library, Splice, configured folders) by words in file or folder names. Returns absolute paths for simpler load_sample and create_audio_clip.',
    parameters: obj({ query: str('e.g. "kick 909", "open hat", "vinyl crackle"'), limit: int('Max results (default 20)') }, ['query']),
    run: async (a) => {
      const r = samples.searchSamples(a.query, Math.min(50, a.limit || 20));
      return r.length ? r.map(x => `${x.name}  —  ${x.path}`).join('\n') : `No samples match "${a.query}".`;
    },
  },
  {
    name: 'get_grooves',
    description: 'List the grooves currently in Live\'s groove pool and their amounts.',
    parameters: obj({}),
    run: async (_, ctx) => JSON.stringify(await ctx.sendToBridge('get_grooves', {})),
  },
];

// ─── HELPERS ──────────────────────────────────────────────────────────────────

function searchBrowser(query) {
  const list = sync.getBrowser();
  if (!list) return 'Device list not available yet (bridge not synced).';
  const tokens = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  const hits = [];
  for (const [cat, folders] of Object.entries(list)) {
    if (cat === 'packs') continue;
    for (const [folder, items] of Object.entries(folders || {})) {
      for (const item of items || []) {
        const hay = `${cat} ${folder} ${item}`.toLowerCase();
        if (tokens.every(t => hay.includes(t))) hits.push(`${item}   [${cat}${folder !== '_root' ? ' > ' + folder : ''}]`);
      }
    }
  }
  if (!hits.length) return `No installed device matches "${query}". Try a shorter or different word.`;
  return hits.slice(0, 60).join('\n') + (hits.length > 60 ? `\n… ${hits.length - 60} more — refine the query` : '');
}

/**
 * arrange_from_scenes → one arrangement_place_clip per clip and repetition,
 * plus a locator per section. Uses the CLIP LAYOUT read this turn.
 */
function expandScenes(a, ctx) {
  const clipData = ctx.clipData;
  if (!clipData?.tracks) throw new Error('arrange_from_scenes needs the clip layout — the bridge is not connected');
  const beatsPerBar = ctx.beatsPerBar || 4;
  const scenes = clipData.scenes || [];
  let pos = Math.max(0, ((a.start_bar || 1) - 1) * beatsPerBar);
  const bodies = [];
  for (const sec of a.sections) {
    const idx = /^\d+$/.test(String(sec.scene))
      ? parseInt(sec.scene, 10)
      : scenes.findIndex(n => n.toLowerCase().trim() === String(sec.scene).toLowerCase().trim());
    if (idx < 0) throw new Error(`scene "${sec.scene}" not found. Scenes: ${scenes.map((n, i) => `${i} "${n}"`).join(', ')}`);
    const sectionBeats = sec.bars * beatsPerBar;
    const label = sec.name || scenes[idx] || `Scene ${idx + 1}`;
    bodies.push(`set_locator | ${pos} | ${e(label)}`);
    for (const t of clipData.tracks) {
      const slot = (t.clipSlots || [])[idx];
      if (!slot?.hasClip || !slot.length) continue;
      for (let b = 0; b < sectionBeats - 1e-6; b += slot.length) {
        bodies.push(`arrangement_place_clip | ${e(t.name)} | ${idx} | ${pos + b}`);
      }
    }
    pos += sectionBeats;
  }
  return bodies;
}

const ALL  = [...WRITE.map(t => ({ ...t, kind: 'write' })), ...READ.map(t => ({ ...t, kind: 'read' }))];
const BY_NAME = new Map(ALL.map(t => [t.name, t]));

/** OpenAI-compatible tool list. */
function toolSchemas() {
  return ALL.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

function getTool(name) { return BY_NAME.get(name) || null; }

module.exports = { toolSchemas, getTool, expandScenes, searchBrowser, WRITE, READ };
