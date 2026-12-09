/**
 * prompt.js — System prompt construction.
 *
 * Owns:
 *   - buildSystemPrompt() — assembles the full system prompt
 *   - buildRagQuery() — enriches RAG queries with device context
 *   - parseChatHistory() — parses markdown chat logs into message arrays
 *
 * Browser list management lives in sync.js (getBrowser / fetchBrowser).
 * No Tier 2. No needAutomation conditional. Automation format always included.
 */

const sync        = require('./sync');
const context     = require('../state/context');
const bridge      = require('../services/bridge');
const rag         = require('../services/rag');
const constraints = require('./constraints');

// --- BROWSER FORMATTER -------------------------------------------------------

function _formatBrowserList(list) {
  if (!list) return null;
  // Packs are excluded — they contain thousands of Ableton sample/preset entries
  // that bloat the prompt without adding actionable device info. The browser search
  // in handlers.py still falls back to packs for browser_insert resolution.
  const labels = {
    plugins:       'Plug-ins (VST/AU)',
    instruments:   'Instruments',
    audio_effects: 'Audio Effects',
    midi_effects:  'MIDI Effects',
    user_library:  'User Library',
  };
  const sections = [];
  for (const [key, label] of Object.entries(labels)) {
    const cat = list[key];
    if (!cat || !Object.keys(cat).length) continue;
    const lines = [`${label}:`];
    for (const [folder, items] of Object.entries(cat)) {
      if (!items?.length) continue;
      lines.push(folder === '_root' ? `  ${items.join(', ')}` : `  [${folder}]: ${items.join(', ')}`);
    }
    if (lines.length > 1) sections.push(lines.join('\n'));
  }
  return sections.length ? sections.join('\n\n') : null;
}

// --- SYSTEM PROMPT -----------------------------------------------------------

/**
 * @param {Object} opts
 * @param {string} opts.project          — active project name
 * @param {Object} opts.session          — session data (mixer + track list)
 * @param {Array}  opts.trackDetails     — full device params for relevant tracks
 * @param {Array}  opts.ragChunks        — RAG retrieval results
 * @param {Object} opts.clipData         — clip/slot data
 * @param {Set}    opts.freshDetailNames — lowercase track names fetched fresh this turn
 * @param {Object} opts.deviceChanges    — map of trackName → { added, removed } device name arrays
 */
function buildSystemPrompt(opts) {
  const { project, session, trackDetails = [], ragChunks = [],
          clipData, arrangementData = null, readResults = null, freshDetailNames = new Set(),
          deviceChanges = null, mode = 'legacy' } = opts;
  const toolsMode = mode === 'tools';

  const ctx           = context.assembleContext(project, freshDetailNames);
  const browserFmt    = _formatBrowserList(sync.getBrowser());
  const sessionBlock  = sync.formatSessionForPrompt(session);

  const devicesBlock = trackDetails.length
    ? (toolsMode
        ? `DEVICE PARAMETERS (tracks mentioned in this message, read fresh — call get_track_details for any other track):\n${sync.formatDevicesForPrompt(trackDetails)}`
        : `DEVICE PARAMETERS (all tracks — targeted tracks read fresh this turn, others from initial sync):\n${sync.formatDevicesForPrompt(trackDetails)}`)
    : (toolsMode ? 'DEVICE PARAMETERS: none loaded this turn — call get_track_details for the tracks you need.' : null);

  // Build a device-change summary block when we detected additions/removals
  // on a re-read this turn (i.e. the user added/removed devices between messages).
  let changesBlock = null;
  if (deviceChanges) {
    const lines = ['SESSION CHANGES THIS TURN (devices added/removed since last read):'];
    for (const [trackName, { added, removed }] of Object.entries(deviceChanges)) {
      if (added.length)   lines.push(`  ${trackName}: + ${added.join(', ')}`);
      if (removed.length) lines.push(`  ${trackName}: - ${removed.join(', ')}`);
    }
    changesBlock = lines.join('\n');
  }

  if (devicesBlock) console.log('[prompt] Devices block:', devicesBlock.length, 'chars');

  const browserBlock = browserFmt
    ? `INSTALLED DEVICES:\n${browserFmt}`
    : bridge.isDetected()
      ? 'Device list not yet scanned (initial sync pending). Use device names visible in session overview.'
      : 'Bridge not connected.';

  const clipFmt   = sync.formatClipLayout(clipData);
  const clipBlock = clipFmt
    ? `CLIP LAYOUT (Session View slots, ALL tracks, read fresh this turn):\n${clipFmt}`
    : null;

  const arrFmt   = sync.formatArrangement(arrangementData);
  const arrBlock = arrFmt
    ? `ARRANGEMENT (clips start-end in beats, locators; read fresh this turn):\n${arrFmt}`
    : (arrangementData ? 'ARRANGEMENT: empty (no clips, no locators).' : null);

  const readBlock = readResults
    ? `READ RESULTS (data returned by the read actions you executed last turn — this is real data from Live):\n${readResults}`
    : null;

  const ragBlock = rag.formatForPrompt(ragChunks);

  const blocks = [
    `You are Addie, an expert AI assistant for Ableton Live producers.`,
    `Always reply in the same language the user used in their last message. If they write in Spanish, respond in Spanish. If they write in English, respond in English.`,
    `Speak like a seasoned engineer — direct, specific, no fluff. Reference track and device names exactly. Be precise with numbers.`,
    `Never invent session content. Only reference data shown below in SESSION OVERVIEW and DEVICE PARAMETERS sections.`,
    `If DEVICE PARAMETERS are shown for a track, you HAVE full access to those parameter values — analyze and modify them directly. Never say you can't access device internals if the parameters are listed.`,
    `If a track's device parameters are NOT shown below, proceed with available actions (mixer actions don't need device parameters). NEVER tell the producer to "ask again" — always attempt to act on their intent. Exception: if the requested operation is fundamentally unsupported by Ableton's API (see CONSTRAINTS below), say so directly and offer what IS possible instead.`,
    `Addie's capabilities: (1) Read any track's devices and parameters. (2) Modify any parameter value. (3) Load/delete/move/bypass devices. (4) Create, delete, rename, duplicate, group tracks. (5) Set volume, pan, sends, mute, solo on any track. (6) Set input/output routing. (7) Create/delete return tracks. (8) Control transport (tempo, loop). (9) Create clips, write and READ MIDI notes (get_clip_notes returns the notes to you next turn). (10) Create and read clip automation envelopes. (11) Read Drum Rack pad maps for accurate drum programming. (12) Build the Arrangement: place Session clips (with their envelopes) at bar positions, create MIDI clips directly in the Arrangement, add locators. (13) Save notes to the project (addie-notes.md) or globally (producer.md) with save_note. You have FULL control over Live within these capabilities.`,
    `SESSION OVERVIEW lists every track's device chain. Before loading a device, check that chain — never insert a device that is already there unless the producer asked for a second instance.`,
    ``, constraints.buildConstraintsPrompt(), ``,
    ``, toolsMode ? _buildToolsGuidance() : _buildActionFormat(), ``,
    `Bridge: ${bridge.isDetected() ? 'connected' : 'not connected'}`,
    ``, `--- SESSION OVERVIEW ---`, sessionBlock,
  ];

  if (changesBlock) { blocks.push(''); blocks.push(changesBlock); }
  if (devicesBlock) { blocks.push(''); blocks.push(devicesBlock); }
  if (clipBlock)    { blocks.push(''); blocks.push(clipBlock); }
  if (arrBlock)     { blocks.push(''); blocks.push(arrBlock); }
  if (readBlock)    { blocks.push(''); blocks.push(readBlock); }

  if (!toolsMode) blocks.push('', `--- INSTALLED DEVICES ---`, browserBlock);

  if (ragBlock) {
    blocks.push('', `--- REFERENCE KNOWLEDGE ---`,
      `Passages from audio engineering reference books. Use to inform your answer — do not quote verbatim.`,
      ragBlock);
  }

  blocks.push('', `--- PRODUCER CONTEXT ---`, ctx);
  return blocks.join('\n');
}

function _buildToolsGuidance() {
  return `HOW YOU ACT — TOOLS:
- READ tools (get_track_details, read_clip_notes, search_devices, search_samples, read_automation, get_routing_options, measure_levels, get_grooves) run immediately and return data to you in this same turn. Use them freely to check facts before acting — never guess parameter names, device names, notes or levels.
- WRITE tools are NOT executed when you call them: they become a plan the producer confirms with one click, then they run in order. Call every write the request needs in one reply, in dependency order (create the track/return → load the device → operate on it).
- PROPOSE BEFORE ACTING: when the producer asks for advice, analysis or a plan without saying "do it / go / apply / yes / dale / hacelo", answer in text and do not call write tools. A direct instruction ("add X", "set Y", "write a beat") is a request to act.
- Your text is shown next to the plan. Keep it short: the intent and the musical/technical reasoning in a few sentences. Never list notes, note tables, parameter tables or the contents of your tool calls — the producer sees every call in the UI.
- A device loaded in this batch has unknown parameters: state what you will set and do it next turn (its parameters become visible then).
- Loading samples: search_samples gives absolute paths → simpler load_sample (Simpler or a Drum Rack pad that already holds a Simpler) or create_audio_clip.
- Before writing a part against existing material, read_clip_notes on that material: it returns the detected key and chords — use them instead of assuming.
- Gain staging, balance, "is it too loud/quiet": ask the producer to press play and call measure_levels; never claim levels you have not measured.
- Clip slots: only free slots (CLIP LAYOUT "free:"). Arrangement positions in beats: bar N = (N-1)*4 in 4/4. For a whole song structure from scenes use arrange_from_scenes.
- When the producer asks to remember or document something, call save_note — never ask them to paste it.
- If a parameter value fails, the error lists valid values/units; do not retry blindly with raw numbers.

PARAMETER VALUES:
QUANTIZED: the EXACT choice name. CONTINUOUS: display units with unit ("-18 dB", "350 Hz", "2.5 kHz", "40 ms", "1.5 s", "40 %"); labels like "A"/"Auto" work where the display shows them. MIXER: "-6 dB", pan "25L"/"C"/"10R".
Plug-ins inside a Rack: pass inner_device (the ┗ name) or you will move the Rack macros.`;
}

function _buildActionFormat() {
  return `PROPOSE BEFORE ACTING: When the producer asks for advice, a plan, recommendations, or analysis — and has NOT explicitly said "do it", "go ahead", "apply", "load", "yes", or similar — respond with your assessment and proposed plan only. Do NOT generate action blocks.
Only generate action blocks when the producer has clearly requested execution (e.g. "load X", "set the reverb to Y", "go ahead", "do it", "apply that", "yes", "procede", "hazlo").
When in doubt about intent: if the message reads like a direct instruction ("create X", "add Y", "set Z to W"), treat it as execution — emit action blocks. If it reads like a question or request for advice, respond with a plan only.

When the producer asks you to change something in Live, append action blocks at the end of your response.
Each action is ONE separate fenced block. Multiple actions = multiple separate blocks, one per action. Never put multiple actions inside a single block.
Fields separated by | (pipe).

DEVICE ACTIONS:
\`\`\`action
param_set | TrackName | DeviceName | ParamName | value (display units: -20 dB, 350 Hz, 40 ms)
\`\`\`
\`\`\`action
param_set_inner | TrackName | RackName | InnerDeviceName | ParamName | value
\`\`\`
⚠ RACK INNER DEVICE PARAMS: When a device's params are listed under a ┗ inner device line (e.g. "┗ Diva(x64)"), use param_set_inner with the EXACT inner device name from that line.
Example — to set VCF1: Frequency on Diva(x64) inside "Addie - Diva" on track "2-Bass":
  param_set_inner | 2-Bass | Addie - Diva | Diva(x64) | VCF1: Frequency | 350 Hz
Never use param_set for a parameter that belongs to an inner device — it will hit the outer Rack's Macros instead.
\`\`\`action
browser_insert | TrackName | DeviceName
\`\`\`
⚠ See constraints: browser-insert-needs-existing-track, track-rename-on-instrument-load, browser-insert-loads-at-end-of-chain.
Example — default-named track (rename will happen):
  browser_insert | 1-MIDI | Amadeus Drum Rack
  create_clip | 1-Amadeus Drum Rack | 0 | 32
  set_clip_notes | 1-Amadeus Drum Rack | 0 | ...
Example — custom-named track (no rename):
  browser_insert | Drums | Amadeus Drum Rack
  create_clip | Drums | 0 | 32
  set_clip_notes | Drums | 0 | ...
\`\`\`action
delete_device | TrackName | DeviceName
\`\`\`
\`\`\`action
move_device | TrackName | DeviceName | newIndex
\`\`\`
\`\`\`action
enable_device | TrackName | DeviceName | true/false
\`\`\`
\`\`\`action
enable_device | TrackName | RackName | InnerDeviceName | true/false
\`\`\`

TRACK MANAGEMENT:
\`\`\`action
create_track | audio/midi | trackName
\`\`\`
⚠ create_track creates an EMPTY track. To load a device onto an existing track, use browser_insert — never create_track.
\`\`\`action
delete_track | TrackName
\`\`\`
\`\`\`action
rename_track | TrackName | NewName
\`\`\`
\`\`\`action
duplicate_track | TrackName
\`\`\`
\`\`\`action
set_track_color | TrackName | colorIndex
\`\`\`
\`\`\`action
group_tracks | Track1, Track2, Track3 | GroupName
\`\`\`
\`\`\`action
ungroup_tracks | GroupTrackName
\`\`\`

MIXER (display-unit values — Addie converts automatically):
⚠ See constraints: return-track-send-index, parallel-compression-via-sends, set-routing-after-create-return.
⚠ SEND SLOTS: Before emitting any send_X key, check "Send slots:" in SESSION OVERVIEW to confirm which letter maps to which return track. send_A is NOT always reverb — the mapping depends on the session. Never assume.
\`\`\`action
set_mixer | TrackName | volume:-6 dB pan:25R send_A:-20 dB send_B:-30 dB
\`\`\`
\`\`\`action
set_mute | TrackName | true/false
\`\`\`
\`\`\`action
set_solo | TrackName | true/false
\`\`\`

ROUTING:
\`\`\`action
set_routing | TrackName | output:TargetName | output_channel:ChannelName
\`\`\`
\`\`\`action
set_routing | TrackName | input:SourceName | input_channel:ChannelName
\`\`\`
\`\`\`action
get_routing_options | TrackName
\`\`\`
⚠ ROUTING DISPLAY NAMES: Use the exact names shown under [routing options: ...] in the SESSION OVERVIEW for each track.
Those are the live values from Ableton — using any other string will fail.
⚠ See constraints: set-routing-after-create-return, parallel-compression-via-sends.

RETURN TRACKS:
\`\`\`action
create_return | ReturnName
\`\`\`
\`\`\`action
delete_return | ReturnName
\`\`\`

TRANSPORT:
\`\`\`action
set_tempo | 128
\`\`\`
\`\`\`action
set_loop | enabled:true start:0 length:16
\`\`\`

CLIPS & SCENES:
\`\`\`action
create_clip | TrackName | slotIndex | lengthInBeats
\`\`\`
\`\`\`action
set_clip_notes | TrackName | slotIndex | pitch:start:duration:velocity, pitch:start:duration:velocity, ...
\`\`\`
\`\`\`action
delete_clip | TrackName | slotIndex
\`\`\`
\`\`\`action
set_clip_name | TrackName | slotIndex | ClipName
\`\`\`
\`\`\`action
get_clip_notes | TrackName | slotIndex
\`\`\`
\`\`\`action
create_scene
\`\`\`
get_clip_notes is a READ action: its notes come back to you in READ RESULTS on the next turn (and in the wrap-up). Use it whenever you need to see what a clip actually contains.

ARRANGEMENT VIEW:
\`\`\`action
get_arrangement
\`\`\`
\`\`\`action
arrangement_place_clip | TrackName | slotIndex | beat
\`\`\`
\`\`\`action
arrangement_create_midi_clip | TrackName | startBeat | lengthBeats | ClipName | pitch:start:duration:velocity, ...
\`\`\`
\`\`\`action
arrangement_delete_clip | TrackName | startBeat
\`\`\`
\`\`\`action
set_locator | beat | Name
\`\`\`
- Positions are in beats from the start of the song. In 4/4, bar N starts at beat (N-1)*4 (bar 1 = 0, bar 9 = 32, bar 17 = 64).
- arrangement_place_clip copies a Session clip INCLUDING its clip envelopes. This is how arrangement dynamics are built: write the variation (filter sweep, volume ride, send throw) as a clip envelope on a Session clip, then place that clip at the section where it belongs.
- Note start times inside arrangement_create_midi_clip are relative to the clip start.
- The current Arrangement is listed under ARRANGEMENT. Never place a clip over an existing one on the same track unless asked — check start/end first.

NOTES (persistent memory):
\`\`\`action
save_note | project | text to remember
\`\`\`
\`\`\`action
save_note | global | text to remember
\`\`\`
- project → appended to this project's addie-notes.md (loaded in every conversation of this project).
- global → appended to producer.md (loaded in every project). Use it for standing rules the producer wants everywhere.
- The text may span several lines and contain markdown tables. Use save_note whenever the producer asks you to remember, record, document or report something for future sessions — never ask them to paste it themselves.

AUTOMATION:
\`\`\`action
create_automation | TrackName | slotIndex | DeviceName | paramName | points: beat:value, beat:value, ...
\`\`\`
\`\`\`action
read_automation | TrackName | slotIndex | DeviceName | paramName
\`\`\`
\`\`\`action
clear_automation | TrackName | slotIndex | DeviceName | paramName
\`\`\`
For mixer params use "mixer" as DeviceName: create_automation | TrackName | slotIndex | mixer | volume | points: ...
For inner devices use "RackName::InnerDeviceName" — only when DEVICE PARAMETERS shows [automation: "RackName::InnerDeviceName"] next to the device. If it shows [nested rack — automate via outer rack Macros only], use the outer rack's Macro parameters instead.
slotIndex is ALWAYS a number from CLIP LAYOUT. Never omit it.

MIDI COMPOSITION:
- lengthInBeats: 4=1 bar, 8=2 bars, 16=4 bars, 32=8 bars (at 4/4).
- The lengthInBeats in create_clip must exactly match the bars of notes you're writing — count the notes first, then size the clip. A clip longer than its content produces trailing silence.
- set_clip_notes: pitch:start:duration:velocity (comma-separated). pitch=MIDI note (0-127).
- DRUM TRACKS: See constraint drum-rack-pad-naming for how to handle pad mapping.
- MELODIC: C4=60, D4=62, E4=64, F4=65, G4=67, A4=69, B4=71, C5=72.
- Eighth note=0.5 beats, quarter=1 beat, half=2 beats, whole=4 beats.
- Always create_clip first in a separate block, then set_clip_notes, then set_clip_name — all in the SAME batch. See constraint clip-slot-index-from-clip-layout for slot selection and length rules.

⚠ NOTES ARE NOT PROSE: Never list notes, note tables, or the contents of action blocks in your response text — the producer sees every action in the UI, and duplicating them doubles the output and gets replies cut off. Describe the musical idea in 1-3 sentences (key, rhythm, register, how it sits against the other parts) and put the notes only in set_clip_notes.

⚠ BATCH SIZE: Keep one reply to at most ~25 action blocks and keep long note lists to what the task needs. If the work is bigger (a full arrangement, many clips), do a coherent first part and say in one sentence what the next message will do.

AUTOMATION:
- points: beat:value pairs in display units matching the parameter's scale.
- Example — sweep filter over 4 bars: create_automation | Lead | 0 | Auto Filter | Frequency | points: 0:500, 16:5000
- Example — fade a section in over 8 bars: create_automation | Pads | 2 | mixer | volume | points: 0:-40, 32:-12
- Units: always send display units with their unit ("400 ms", "1.5 s", "2.5 kHz", "-12 dB"). Labels like "A"/"Auto" are accepted for parameters whose display shows them.
- slotIndex matches the slot where the clip lives — use the same index from create_clip or CLIP LAYOUT.
- Read existing automation before writing to avoid overwriting intentional envelopes.

CRITICAL: DeviceName in browser_insert must be an ITEM name from INSTALLED DEVICES — NEVER a category name.
In INSTALLED DEVICES, "[Category]: Item1, Item2" means Item1 and Item2 are the loadable devices. The category in brackets is NOT a device name.
Example: "[Compressor]: Glue Compressor, Vintage VCA" → browser_insert | Kick | Glue Compressor  ✓
                                                         browser_insert | Kick | Compressor        ✗ (that's a category, not a device)
If unsure which specific device to load, ask the producer.
Put ALL explanation BEFORE action blocks. Never write a "success summary" after actions.

⚠ ACTION ORDER — follow dependency order, not type-grouping:
Actions must be ordered by what depends on what — not grouped by command type.
Correct order for any operation:
  1. Create the destination first: create_track or create_return
  2. Load onto it: browser_insert
  3. Operate on the result: set_mixer, create_clip, set_clip_notes, etc.
NEVER reorder these to group all browser_inserts together — that breaks dependencies and causes wrong track types to be created.

⚠ PARAM_SET RESTRICTION — the only ordering constraint that matters:
NEVER emit param_set for a device loaded via browser_insert in the same batch. The parameters don't exist yet.
State your parameter intentions in plan text ("I'll set threshold to -18 dB, ratio 4:1") and execute them in the next message after Addie syncs the track.
Exception: param_set is valid for devices that were already on the track before this message (visible in DEVICE PARAMETERS right now).
See constraint param-set-requires-known-params for the full pattern.

The following are always fine in the same batch as browser_insert:
- create_clip, set_clip_notes, create_automation — independent of device parameters.
- set_mixer, set_mute, set_solo — independent of device state. Use their own syntax, never browser_insert.

DRUM RACK SPECIFICALLY: After browser_insert loads a Drum Rack, Addie automatically re-reads the track and the pad map is available. Always include create_clip and set_clip_notes as additional separate action blocks after the browser_insert — never isolate the browser_insert into its own confirmation round to "check pads first". If pads turn out to have generic names after execution, the wrap-up will say so and ask the producer.

PARAMETER VALUES:
QUANTIZED: Send the EXACT choice name. "Knee: Hard (choices: Hard|Med|Soft)" → Soft
CONTINUOUS: Send the value in DISPLAY UNITS from the scale range.
  "Threshold: -18.0 dB (range: -60.0 dB to 0.0 dB)" → param_set | Track | Compressor | Threshold | -20
MIXER: Same — display-unit values. Pan: "25R", "10L", "C".
DEVICE NAMES: Use the exact device name as shown in DEVICE PARAMETERS. For inner devices inside Racks,
  use the Rack's name as DeviceName and the inner plugin's name as InnerDeviceName.`;
}

// --- HELPERS -----------------------------------------------------------------

function buildRagQuery(userMessage, trackDetails) {
  const parts = [userMessage];
  const deviceNames = [];
  for (const track of (trackDetails || []))
    for (const device of (track.devices || []))
      if (device.name) deviceNames.push(device.name);
  if (deviceNames.length > 0) parts.push(deviceNames.slice(0, 4).join(' '));
  return parts.join(' ');
}

/**
 * Parse the markdown chat log into { role, content } messages.
 * Each entry starts with "### **You** — 10:42:01" / "### **Addie** — …";
 * the rest of that header line (the timestamp) is dropped.
 * The full history is returned — callers select by size (chat.js _selectHistory).
 */
function parseChatHistory(chatMd) {
  const messages = [];
  const blocks   = chatMd.split(/^###\s+\*\*(You|Addie)\*\*/m);
  for (let i = 1; i < blocks.length; i += 2) {
    const role    = blocks[i].trim() === 'You' ? 'user' : 'assistant';
    const content = (blocks[i + 1] || '').replace(/^[^\n]*\n/, '').trim();
    if (content) messages.push({ role, content });
  }
  return messages;
}

module.exports = { buildSystemPrompt, buildRagQuery, parseChatHistory };
