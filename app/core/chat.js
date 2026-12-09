/**
 * chat.js — Chat pipeline orchestration.
 *
 * SYNC MODEL:
 *   - Full sync (session + browser + all device details) once per project per
 *     app session, on the first message.
 *   - Every later message self-heals: if the session overview or the full
 *     device snapshot was invalidated by a structural action, it is re-read
 *     before the prompt is built — the two caches are checked independently.
 *   - Clip layout (Session) and Arrangement are read for ALL tracks every turn.
 *
 * PIPELINE (per message):
 *   1. Sync / self-heal
 *   2. RAG retrieval
 *   3. Name-match — deterministic track mention detection
 *   4. fetchTrackDetails for mentioned tracks + get_clips + get_arrangement
 *   5. Main LLM call. Tools mode (default): native tool calling loop — read
 *      tools run immediately, write tools become a confirmable plan. Legacy
 *      mode: ```action blocks. History selected by character budget, read
 *      results from the previous turn injected, truncation handled.
 *   6. Confirmation gate → execution → wrap-up (results persisted to the log)
 */

const { getSession, fetchSession, snapshot: _snapshot, getFullSnapshot, fetchTrackDetails,
        invalidateBrowser, fetchBrowser, resetAll, formatSessionForPrompt } = require('./sync');
const tools = require('./tools');
const { newConvId, createConversation, listConversations, appendChat, readChatLog, flushChat,
        updateSessionFromSync } = require('../state/context');
const { chat } = require('../services/llm');
const { isDetected } = require('../services/bridge');
const { retrieve, formatForPrompt } = require('../services/rag');
const { executeActions } = require('./actions');
const { buildSystemPrompt, buildRagQuery, parseChatHistory } = require('./prompt');
const { extractPreferences } = require('../intelligence/preferences');
const syntax = require('./actionSyntax');

// History sent to the main LLM call is selected by size, not by count.
// ~60k chars ≈ 15k tokens: enough for long working sessions, well inside
// every supported model's context next to the system prompt.
const HISTORY_CHAR_BUDGET = 60000;
const MAIN_MAX_TOKENS     = 8192;
const WRAPUP_MAX_TOKENS   = 1200;
const LOG_RESULTS_MAX     = 8000;

// Project that has been fully synced this app session.
let _syncedProject = null;

// Pending action confirmations keyed by convId.
const _pendingActions = new Map();

// Data returned by read commands (get_clip_notes, read_automation, …) in the
// last executed batch, keyed by convId. Injected into the next turn's prompt
// once, then cleared.
const _lastReads = new Map();

// ── History selection ─────────────────────────────────────────────────────────

/**
 * Keep the most recent messages that fit in the character budget. Error
 * banners ("⚠ …") and cancellation notices are dropped — they are UI noise,
 * not conversation.
 */
function _selectHistory(messages, budget = HISTORY_CHAR_BUDGET) {
  const clean = messages.filter(m =>
    !(m.role === 'assistant' && (/^⚠/.test(m.content) || m.content === 'Actions cancelled.')));
  const out = [];
  let used = 0;
  for (let i = clean.length - 1; i >= 0; i--) {
    const len = clean[i].content.length;
    if (used + len > budget && out.length) break;
    out.unshift(clean[i]);
    used += len;
  }
  // Providers require the first message to be from the user.
  while (out.length && out[0].role !== 'user') out.shift();
  // Merge consecutive same-role messages (plan + wrap-up are logged separately).
  const merged = [];
  for (const m of out) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content += '\n\n' + m.content;
    else merged.push({ ...m });
  }
  return merged;
}

// ── Main entry ────────────────────────────────────────────────────────────────

async function handleChat(userMessage, ws, deps) {
  const { config, saveConfig, sendToBridge, send } = deps;
  const project = config.activeProject;
  let convId    = config.activeConversation;

  if (!convId) {
    convId = newConvId(project);
    createConversation(project, convId, 'New conversation');
    config.activeConversation = convId;
    saveConfig(config);
    send(ws, { type: 'conversation_switched', conversation: convId, conversations: listConversations(project) });
  }

  // A new message supersedes any plan still waiting for confirmation.
  if (_pendingActions.has(convId)) cancelActions(convId);

  // History is read BEFORE this message is appended (it is passed separately).
  flushChat(project, convId);
  const priorMessages = parseChatHistory(readChatLog(project, convId));
  appendChat(project, convId, 'user', userMessage);

  // ── Step 1: Sync / self-heal ─────────────────────────────────────────────
  if (isDetected()) {
    try {
      if (_syncedProject !== project) {
        send(ws, { type: 'status', text: 'Reading session...' });
        await _doSync(project);
        _syncedProject = project;
      } else {
        // The overview (tempo, mixer, routing, chains) is cheap — re-read it
        // every message so manual changes in Live are never stale.
        await fetchSession();
        if (!getFullSnapshot()) {
          send(ws, { type: 'status', text: 'Re-reading devices...' });
          await _snapshot();
        }
      }
    } catch (e) {
      console.warn('[chat] Sync failed:', e.message);
    }
  }

  const session = getSession();

  // ── Step 2: RAG ───────────────────────────────────────────────────────────
  let ragChunks = [];
  try { ragChunks = await retrieve(buildRagQuery(userMessage, []), 5); }
  catch (e) { console.warn('[rag] Retrieval failed:', e.message); }

  // Tools mode (default): the model reads what it needs through read tools.
  // Legacy mode (config.model.legacyActions, or a provider without function
  // calling): the old text action blocks with the full snapshot in the prompt.
  let useTools = !config.model?.legacyActions;

  // ── Step 3: Deterministic name-match ─────────────────────────────────────
  let mentionedTracks = [];
  if (session?.tracks?.length) {
    const msg = userMessage.toLowerCase();
    mentionedTracks = session.tracks.filter(t => {
      const name     = t.name.toLowerCase();
      const stripped = name.replace(/^\d+-/, '').replace(/^addie\s*-\s*/i, '').trim();
      return msg.includes(name) || (stripped.length > 2 && msg.includes(stripped));
    }).map(t => t.name);
  }
  const allTargetTracks = [...new Set(mentionedTracks)].slice(0, 8);

  // ── Step 5: Fresh reads ───────────────────────────────────────────────────
  let trackDetails = [];
  let clipData = null, arrangementData = null;
  const deviceChanges = {};

  if (isDetected()) {
    if (allTargetTracks.length) {
      const preRefreshDevices = {};
      const snap = getFullSnapshot();
      if (snap?.tracks) {
        const targetSet = new Set(allTargetTracks.map(n => n.toLowerCase()));
        for (const t of snap.tracks) {
          if (targetSet.has(t.name.toLowerCase())) preRefreshDevices[t.name] = (t.devices || []).map(d => d.name);
        }
      }
      try {
        const result = await fetchTrackDetails(allTargetTracks);
        trackDetails = result.tracks || [];
        for (const t of trackDetails) {
          const before = preRefreshDevices[t.name];
          if (!before) continue;
          const after   = (t.devices || []).map(d => d.name);
          const added   = after.filter(n => !before.includes(n));
          const removed = before.filter(n => !after.includes(n));
          if (added.length || removed.length) deviceChanges[t.name] = { added, removed };
        }
      } catch (e) { console.warn('[chat] Track detail fetch failed:', e.message); }
    }

    // Clip layout and Arrangement for ALL tracks — slot choice and placement
    // must never depend on which tracks the message happened to mention.
    try { clipData = await sendToBridge('get_clips', {}, 8000); }
    catch (e) { console.warn('[chat] Clip fetch failed (non-fatal):', e.message); }
    try {
      arrangementData = await sendToBridge('get_arrangement', {}, 8000);
      if (arrangementData?.error) arrangementData = null;
    } catch (e) { console.warn('[chat] Arrangement fetch failed (non-fatal):', e.message); }
  }

  // Legacy mode: the full snapshot fills in every track not fetched this turn.
  // Tools mode keeps the prompt light — the model calls get_track_details.
  const fullSnap = getFullSnapshot();
  if (!useTools && fullSnap?.tracks?.length) {
    const fetchedNames = new Set(trackDetails.map(t => t.name.toLowerCase()));
    trackDetails = [...trackDetails, ...fullSnap.tracks.filter(t => !fetchedNames.has(t.name.toLowerCase()))];
  }

  if (/\b(just installed|new plugin|installed .+ plugin|added .+ vst|instal[eé] .+ plugin)\b/i.test(userMessage)) {
    invalidateBrowser();
    if (isDetected()) {
      try { await fetchBrowser(); } catch (e) { console.warn('[chat] Browser refresh failed:', e.message); }
    }
  }

  // ── Step 6: Main LLM call ─────────────────────────────────────────────────
  send(ws, { type: 'status', text: 'Thinking...' });

  const readResults = _lastReads.get(convId) || null;
  _lastReads.delete(convId);

  const freshDetailNames = new Set(trackDetails.map(t => t.name.toLowerCase()));
  const promptArgs = {
    project, session, trackDetails, ragChunks, clipData, arrangementData, freshDetailNames, readResults,
    deviceChanges: Object.keys(deviceChanges).length ? deviceChanges : null,
  };

  const messages = [..._selectHistory(priorMessages), { role: 'user', content: userMessage }];
  const llmArgs  = { apiKey: config.model.apiKey, baseURL: config.model.endpoint, modelId: config.model.modelId };

  let result = null;
  if (useTools) {
    result = await _runToolLoop({
      llmArgs, messages, systemPrompt: buildSystemPrompt({ ...promptArgs, mode: 'tools' }),
      ctx: { sendToBridge, clipData, beatsPerBar: clipData?.signature?.[0] || 4, status: (text) => send(ws, { type: 'status', text }) },
    });
    if (result.toolsUnsupported) {
      console.warn('[chat] Provider rejected tools — falling back to text actions for this turn.');
      useTools = false;
      if (fullSnap?.tracks?.length) {
        const fetchedNames = new Set(trackDetails.map(t => t.name.toLowerCase()));
        promptArgs.trackDetails = [...trackDetails, ...fullSnap.tracks.filter(t => !fetchedNames.has(t.name.toLowerCase()))];
      }
      result = null;
    }
  }

  let systemPrompt = null;
  if (!result) {
    systemPrompt = buildSystemPrompt({ ...promptArgs, mode: 'legacy' });
    result = await chat({ ...llmArgs, messages, systemPrompt, maxTokens: MAIN_MAX_TOKENS });
  }

  // Truncated reply (legacy text actions): retry once asking for a smaller
  // batch. A reply that was cut off is never executed.
  if (!useTools && !result.error && result.truncated) {
    console.warn('[chat] Main reply truncated — retrying with a smaller-batch instruction.');
    send(ws, { type: 'status', text: 'Reply too long — splitting the work...' });
    const retry = await chat({
      ...llmArgs, messages, maxTokens: MAIN_MAX_TOKENS,
      systemPrompt: systemPrompt + '\n\nOUTPUT LIMIT: your previous attempt at this reply exceeded the output limit and was discarded. Keep the explanation to at most 4 short sentences, never restate notes or tables in prose, and emit at most 15 action blocks. If the task needs more, do the first part now and say in one sentence what the next message will do.',
    });
    if (!retry.error) result = retry;
    if (!result.error && result.truncated) {
      const cut = syntax.stripIncompleteBlock(result.text).text;
      result = { ...result,
        text: `${syntax.planTextOf(cut)}\n\n⚠ The reply was cut off by the output limit, so nothing was executed. Ask for the work in smaller parts.`,
        noExecute: true };
    }
  }

  // ── Step 7: Actions + wrap-up ─────────────────────────────────────────────
  if (!result.error && !result.noExecute) {
    const safeText = syntax.stripIncompleteBlock(result.text).text;
    const blocks   = syntax.extractBlocks(safeText);

    if (blocks.length > 0) {
      const planText = syntax.planTextOf(safeText);
      const pendingActions = blocks.map(body => {
        const parts = syntax.splitRaw(body);
        return { command: parts[0], args: parts.slice(1).join(' | ') };
      });

      if (planText || result.readLog) {
        appendChat(project, convId, 'assistant', (planText || '(plan)') + _readsLogBlock(result.readLog));
      }
      if (planText) send(ws, { type: 'chat', role: 'assistant', text: planText, provider: result.provider });
      flushChat(project, convId);

      _pendingActions.set(convId, { llmReply: safeText, planText, ws, deps, userMessage, project, convId, proposedAt: Date.now() });
      send(ws, { type: 'action_pending', actions: pendingActions });
      return;
    }
  }

  // Simple reply (no actions). Never show raw action syntax in a bubble.
  const replyText = (result.error ? result.text : syntax.stripIncompleteBlock(result.text).text.trim()) || '…';
  appendChat(project, convId, 'assistant', replyText + _readsLogBlock(result.readLog));
  flushChat(project, convId);
  send(ws, { type: 'chat', role: 'assistant', text: replyText, provider: result.provider });

  if (!result.error) extractPreferences(userMessage, replyText, config.model).catch(() => {});
}

function _formatResultLines(actions) {
  return actions.map((a, i) => {
    const label = a.raw ? `${a.command} | ${a.args}` : a.command;
    const short = label.length > 160 ? label.slice(0, 160) + '…' : label;
    if (a.skipped) return `  [${i+1}] ⊘ SKIPPED: ${short} — ${a.error}`;
    if (a.success && a.redirected) {
      return `  [${i+1}] ↪ ${short}: redirected from slot ${a.originalSlot} → slot ${a.redirectedSlot} (slot was occupied)`;
    }
    if (a.success && a.retried) {
      const detail = a.verified != null ? `${a.verifiedDisplay || a.verified} (raw: ${a.verified})` : a.note || 'done';
      const warn   = a.warning ? ` ⚠ WARNING: ${a.warning}` : '';
      return `  [${i+1}] ✓ ${short}: ${detail}${warn} [self-corrected — original error: "${a.firstError}", corrected to: "${a.correctedAction}"]`;
    }
    if (a.success) {
      const detail = a.verified != null ? `${a.verifiedDisplay || a.verified} (raw: ${a.verified})`
        : a.verifiedDisplay || a.note || 'done';
      const conv   = a.conversion ? ` [${a.conversion}]` : '';
      const warn   = a.warning ? ` ⚠ WARNING: ${a.warning}` : (a.mismatch ? ' ⚠ MISMATCH: sent value ≠ result' : '');
      const icon   = (a.warning || a.mismatch) ? '⚠' : '✓';
      return `  [${i+1}] ${icon} ${short}: ${detail}${conv}${warn}`;
    }
    if (a.retryAction)  return `  [${i+1}] ✗ FAILED (2 attempts): ${short}\n      Attempt 1 error: ${a.error}\n      Retry action: ${a.retryAction}\n      Attempt 2 error: ${a.retryError}`;
    if (a.retrySkipped) return `  [${i+1}] ✗ FAILED (no fix found): ${short} — ${a.error}`;
    return `  [${i+1}] ✗ FAILED: ${short} — ${a.error}`;
  });
}

// ── Tool loop ─────────────────────────────────────────────────────────────────

const TOOL_LOOP_MAX_STEPS = 8;
const TOOL_RESULT_MAX     = 12000;

/**
 * Run the model with native tools.
 * - Read tools execute immediately; their results go back to the model and
 *   the loop continues (up to TOOL_LOOP_MAX_STEPS model calls).
 * - When the model calls write tools, the loop stops: the writes are turned
 *   into action bodies and returned as fenced ```action blocks appended to
 *   the model's text, so the confirmation gate and the executor downstream
 *   work exactly as for text actions.
 * - Write calls made in the same step as reads are deferred (the model is told
 *   to re-issue them after seeing the data).
 * Returns { text, provider, error, toolsUnsupported, readLog }.
 */
async function _runToolLoop({ llmArgs, messages, systemPrompt, ctx }) {
  const schemas = tools.toolSchemas();
  const convo   = [...messages];
  const readLog = [];
  let last = null;

  for (let step = 0; step < TOOL_LOOP_MAX_STEPS; step++) {
    const res = await chat({ ...llmArgs, messages: convo, systemPrompt, maxTokens: MAIN_MAX_TOKENS, tools: schemas });
    if (res.error) return res;
    last = res;

    const calls  = res.toolCalls || [];
    const reads  = calls.filter(c => tools.getTool(c.name)?.kind === 'read');
    const writes = calls.filter(c => tools.getTool(c.name)?.kind === 'write');
    const unknown = calls.filter(c => !tools.getTool(c.name));

    if (!calls.length) {
      return { text: res.text, provider: res.provider, readLog, truncated: res.truncated };
    }

    // Truncated tool arguments are never executed.
    if (res.truncated || calls.some(c => c.invalid)) {
      return {
        text: `${res.text ? res.text + '\n\n' : ''}⚠ The reply was cut off by the output limit, so nothing was executed. Ask for the work in smaller parts.`,
        provider: res.provider, readLog,
      };
    }

    if (!reads.length && !unknown.length) {
      // Only writes → build the plan.
      const bodies = [];
      const errors = [];
      for (const c of writes) {
        try { bodies.push(...tools.getTool(c.name).toBodies(c.args || {}, ctx)); }
        catch (e) { errors.push(`${c.name}: ${e.message}`); }
      }
      if (errors.length && !bodies.length) {
        // Nothing valid to propose — let the model see why and try again.
        convo.push(res.assistantMessage);
        for (const c of writes) convo.push({ role: 'tool', tool_call_id: c.id, content: `Not proposed: ${errors.join('; ')}` });
        continue;
      }
      const note = errors.length ? `\n\n⚠ Some calls could not be prepared: ${errors.join('; ')}` : '';
      const blocks = bodies.map(b => '```action\n' + b + '\n```').join('\n');
      return { text: `${(res.text || '').trim()}${note}\n\n${blocks}`, provider: res.provider, readLog };
    }

    // Reads present: execute them, defer writes, loop.
    convo.push(res.assistantMessage);
    for (const c of calls) {
      const tool = tools.getTool(c.name);
      let content;
      if (!tool) {
        content = `Unknown tool "${c.name}".`;
      } else if (tool.kind === 'write') {
        content = 'Deferred: not executed because it was requested together with read tools. Re-issue it after reviewing the data, if still needed.';
      } else {
        ctx.status?.(`Reading: ${c.name.replace(/_/g, ' ')}…`);
        try {
          content = await tool.run(c.args || {}, ctx);
        } catch (e) {
          content = `Error: ${e.message}`;
        }
        content = String(content ?? '');
        if (content.length > TOOL_RESULT_MAX) content = content.slice(0, TOOL_RESULT_MAX) + ' …[truncated]';
        readLog.push(`• ${c.name} ${JSON.stringify(c.args || {})}\n${content.slice(0, 2500)}`);
      }
      convo.push({ role: 'tool', tool_call_id: c.id, content });
    }
  }

  return { text: (last?.text || '') + '\n\n⚠ Stopped after too many read steps — ask again more specifically.', provider: last?.provider, readLog };
}

/** Hidden log block with what the read tools returned this turn. */
function _readsLogBlock(readLog) {
  if (!readLog?.length) return '';
  let s = readLog.join('\n\n');
  if (s.length > LOG_RESULTS_MAX) s = s.slice(0, LOG_RESULTS_MAX) + '\n… [truncated]';
  return `\n\n\`\`\`results\nREADS THIS TURN:\n${s}\n\`\`\``;
}

function _formatReadBlock(actions) {
  const reads = actions.filter(a => a.success && a.readData);
  if (!reads.length) return null;
  return reads.map(a => `• ${a.command} | ${a.args}\n${a.readData}`).join('\n\n');
}

// ── Confirmation gate ─────────────────────────────────────────────────────────

async function confirmActions(convId) {
  const pending = _pendingActions.get(convId);
  if (!pending) return;
  _pendingActions.delete(convId);
  const { llmReply, planText, ws, deps, userMessage, project, proposedAt } = pending;
  const { config, sendToBridge, send } = deps;
  await _executeConfirmedActions({ llmReply, planText, ws, config, sendToBridge, send, userMessage, project, convId, proposedAt });
}

function cancelActions(convId) {
  const pending = _pendingActions.get(convId);
  if (!pending) return;
  _pendingActions.delete(convId);
  const { ws, deps, project } = pending;
  const msg = 'Actions cancelled.';
  appendChat(project, convId, 'assistant', msg);
  flushChat(project, convId);
  deps.send(ws, { type: 'chat', role: 'assistant', text: msg });
}

function hasPendingActions(convId) { return _pendingActions.has(convId); }

// ── Pre-execution plan review ─────────────────────────────────────────────────
// Runs when the producer confirms more than 30 s after the plan was proposed.
// Pass 1 (deterministic): remap "N-Name" tracks renamed by Ableton by numeric
// prefix. Pass 2 (LLM): only when track names remain genuinely unresolved.

const NO_TRACK_COMMANDS = ['create_scene', 'set_tempo', 'set_loop', 'set_time_signature', 'create_return',
                           'set_locator', 'get_arrangement', 'save_note', 'create_track', ...require('./actions').JSON_COMMANDS];

async function _reviewPlanBeforeExecution({ llmReply, userMessage, freshTier1, modelConfig }) {
  const freshTracks = freshTier1?.tracks || [];
  const freshByName = new Map(freshTracks.map(t => [t.name.toLowerCase(), t.name]));

  const plannedCreations = new Set();
  for (const body of syntax.extractBlocks(llmReply)) {
    const parts = syntax.split(body);
    if (parts[0] === 'create_track' && parts[2]) plannedCreations.add(parts[2].toLowerCase());
    if (parts[0] === 'create_return' && parts[1]) plannedCreations.add(parts[1].toLowerCase());
  }

  let revisedReply = llmReply;
  let remapped = false;

  for (const body of syntax.extractBlocks(llmReply)) {
    const parts = syntax.split(body);
    if (NO_TRACK_COMMANDS.includes(parts[0])) continue;
    const trackName = parts[1];
    if (!trackName || freshByName.has(trackName.toLowerCase()) || plannedCreations.has(trackName.toLowerCase())) continue;

    const prefix = trackName.match(/^(\d+)/)?.[1];
    if (!prefix) continue;
    const candidate = freshTracks.find(t => t.name.match(/^(\d+)/)?.[1] === prefix);
    if (!candidate) continue;

    const escapedOld = syntax.esc(trackName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re   = new RegExp(`(\\|\\s*)${escapedOld}(\\s*\\|)`, 'gi');
    const next = revisedReply.replace(re, (_, pre, post) => `${pre}${syntax.esc(candidate.name)}${post}`);
    if (next !== revisedReply) {
      console.log(`[chat] Pre-execution remap: "${trackName}" → "${candidate.name}"`);
      revisedReply = next;
      remapped = true;
    }
  }

  const unresolved = syntax.extractBlocks(revisedReply).some(body => {
    const parts = syntax.split(body);
    if (NO_TRACK_COMMANDS.includes(parts[0])) return false;
    const tn = parts[1];
    return tn && !freshByName.has(tn.toLowerCase()) && !plannedCreations.has(tn.toLowerCase());
  });
  const settled = remapped ? { status: 'adjusted', revisedReply } : { status: 'ok' };
  if (!unresolved) return settled;

  const currentTracks = freshTracks.map(t => `${syntax.esc(t.name)} (${t.type})`).join(', ');
  const creationsNote = plannedCreations.size
    ? `\nTracks that the plan will CREATE (do not flag these as missing): ${[...plannedCreations].join(', ')}` : '';

  const prompt = `A producer confirmed an action plan for Ableton Live. Before executing, check whether the current session state is compatible with the plan.

User request: "${userMessage}"

Actions to execute:
${syntax.extractBlocks(revisedReply).join('\n')}

Current session tracks (freshly read from Live):
${currentTracks}${creationsNote}

Check if any track names in the actions don't exist in the current session and cannot be inferred. Only flag genuine ambiguities.

Reply with EXACTLY one of these JSON formats:
- {"status":"ok"}
- {"status":"needs_clarification","message":"<concise message, in the user's language, explaining what's missing>"}

Return raw JSON only, no markdown.`;

  const result = await chat({
    apiKey: modelConfig.apiKey, baseURL: modelConfig.endpoint, modelId: modelConfig.modelId,
    messages: [{ role: 'user', content: prompt }],
    systemPrompt: 'You are a precise JSON-only responder. Be conservative — only flag real blockers.',
    maxTokens: 300,
  });
  if (result.error || !result.text) return settled;
  try {
    const parsed = JSON.parse(result.text.trim().replace(/^```json?\n?/, '').replace(/\n?```$/, '').trim());
    if (parsed.status === 'needs_clarification' && parsed.message) return parsed;
  } catch { /* fall through */ }
  return settled;
}

async function _executeConfirmedActions({ llmReply, planText, ws, config, sendToBridge, send, userMessage, project, convId, proposedAt }) {
  const REVIEW_STALENESS_MS = 30_000;
  const age = proposedAt ? (Date.now() - proposedAt) : Infinity;

  let activeReply = llmReply;
  if (isDetected() && age > REVIEW_STALENESS_MS) {
    send(ws, { type: 'status', text: 'Checking session before executing...' });
    try {
      const freshTier1 = await fetchSession();
      const review = await _reviewPlanBeforeExecution({ llmReply, userMessage, freshTier1, modelConfig: config.model });
      if (review.status === 'needs_clarification') {
        appendChat(project, convId, 'assistant', review.message);
        flushChat(project, convId);
        send(ws, { type: 'chat', role: 'assistant', text: review.message });
        return;
      }
      if (review.status === 'adjusted') activeReply = review.revisedReply;
    } catch (e) {
      console.warn('[chat] Pre-execution review failed (non-fatal), proceeding:', e.message);
    }
  }

  let actions = syntax.extractBlocks(activeReply).map(body => {
    const parts = syntax.splitRaw(body);
    return { command: parts[0], args: parts.slice(1).join(' | '), raw: body };
  });

  send(ws, { type: 'action_started', actions: actions.map(a => ({ command: a.command, args: a.args, success: null })) });

  const sendStatus    = (text) => send(ws, { type: 'status', text });
  const actionResults = await executeActions(activeReply, sendToBridge, sendStatus, config.model, { project });

  if (actionResults?.length) {
    actions = actionResults.map((r, i) => ({
      command: r.command || actions[i]?.command || 'unknown',
      args:    r.args    || actions[i]?.args    || '',
      raw:     r.raw     || actions[i]?.raw     || '',
      ...r,
    }));
  }

  send(ws, {
    type: 'action_complete',
    verification: {
      actions: actions.map(a => ({
        command: a.command, args: a.args,
        success: a.success ?? null, error: a.error || null, skipped: !!a.skipped,
        verified: a.verified ?? null, verifiedDisplay: a.verifiedDisplay || null,
        warning: a.warning || null, mismatch: !!a.mismatch, note: a.note || null,
        retried: !!a.retried, firstError: a.firstError || null, correctedAction: a.correctedAction || null,
        retryAction: a.retryAction || null, retryError: a.retryError || null, retrySkipped: !!a.retrySkipped,
      })),
    },
  });

  const resultLines = _formatResultLines(actions);
  const readBlock   = _formatReadBlock(actions);
  if (readBlock) _lastReads.set(convId, readBlock);

  const anyFailed   = actions.some(a => a.success === false && !a.skipped);
  const anySkipped  = actions.some(a => a.skipped);
  const anyRetried  = actions.some(a => a.retried);
  const anyMismatch = actions.some(a => a.warning || a.mismatch);

  send(ws, { type: 'status', text: 'Wrapping up...' });

  // Fresh overview so the wrap-up reasons about the real session, not guesses.
  let overview;
  try { overview = formatSessionForPrompt(isDetected() ? await fetchSession() : getSession()); }
  catch { overview = formatSessionForPrompt(getSession()); }

  const readNote = readBlock
    ? `\n\nDATA RETURNED BY READ ACTIONS (you will also have this next turn):\n${readBlock}` : '';

  const wrapUpPrompt = (anyFailed || anySkipped || anyMismatch)
    ? `Actions executed in order:\n${resultLines.join('\n')}${readNote}\n\n⊘ = skipped because a prior structural failure made it unsafe to continue. ✗ = attempted and failed. Reason causally across the numbered sequence using the SESSION OVERVIEW — explain the root failure and what it caused to cascade. Do not state facts that are not in the results or the overview. Wrap up for the producer: what succeeded, what failed and why, what was skipped, and one concrete next step. 3-6 sentences.`
    : `Actions executed in order:\n${resultLines.join('\n')}${readNote}\n\nBriefly wrap up for the producer — what succeeded${anyRetried ? ' (mention any self-corrections)' : ''}${readBlock ? ', and the key facts from the data that was read' : ''}, and what to do next. 2-4 sentences, no fluff.`;

  const followUp = await chat({
    apiKey: config.model.apiKey, baseURL: config.model.endpoint, modelId: config.model.modelId,
    messages: [
      { role: 'user',      content: userMessage },
      { role: 'assistant', content: planText || '(executing the requested actions)' },
      { role: 'user',      content: wrapUpPrompt },
    ],
    systemPrompt: `You are Addie, an AI assistant for Ableton Live. Be direct and honest. Reply in the same language the producer used in their request. Never write action blocks here. When actions failed, reflect on what went wrong and offer practical alternatives.\n\n--- SESSION OVERVIEW (read from Live after execution) ---\n${overview}`,
    maxTokens: WRAPUP_MAX_TOKENS,
  });

  const wrapUp = followUp.error ? null : syntax.planTextOf(syntax.stripIncompleteBlock(followUp.text).text);

  // Persist the outcome: the visible wrap-up plus a machine-readable results
  // block (hidden by the UI) so later turns know exactly what was executed.
  let resultsBlock = resultLines.join('\n') + (readBlock ? `\n\nREAD DATA:\n${readBlock}` : '');
  if (resultsBlock.length > LOG_RESULTS_MAX) resultsBlock = resultsBlock.slice(0, LOG_RESULTS_MAX) + '\n… [truncated]';
  appendChat(project, convId, 'assistant', `${wrapUp || 'Actions executed.'}\n\n\`\`\`results\n${resultsBlock}\n\`\`\``);
  flushChat(project, convId);
  send(ws, { type: 'chat', role: 'assistant', text: wrapUp || 'Actions executed.' });

  extractPreferences(userMessage, wrapUp || planText, config.model).catch(() => {});
}

// ── Sync helpers ──────────────────────────────────────────────────────────────

async function _doSync(project) {
  const tier1    = await fetchSession();
  await fetchBrowser();
  const snapshot = await _snapshot();
  console.log('[chat] Project sync complete.');
  try {
    if (updateSessionFromSync(project, tier1, snapshot)) console.log('[chat] session.md updated from sync.');
  } catch (e) {
    console.warn('[chat] session.md update failed (non-fatal):', e.message);
  }
}

/** Called by server.js when the active project changes. Sync stays lazy. */
async function initConversation(project) {
  resetAll();
  _syncedProject = null;
  console.log('[chat] Project changed — caches cleared, sync deferred to first message.');
}

/** Called when the bridge goes down — next message re-syncs. */
function resetConversation() {
  _syncedProject = null;
}

module.exports = { handleChat, confirmActions, cancelActions, hasPendingActions, initConversation, resetConversation, _selectHistory };
