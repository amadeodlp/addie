/**
 * actionSyntax.js — Single source of truth for the pipe-delimited action syntax.
 *
 * Actions are fenced blocks:  ```action\ncommand | arg | arg\n```
 *
 * NAME ESCAPING: Live can produce names that contain "|" (e.g. an auto-named
 * return "A-Reverb | EQ Eight"). A raw pipe inside a name would split the
 * action into the wrong fields, making that track/device unaddressable.
 * Every name shown to the LLM is escaped with esc() ("|" → "¦"), and every
 * field parsed out of an action is unescaped with unesc() before it reaches
 * the bridge or is compared against session names. Action bodies keep the
 * escaped form while they are patched inside a batch.
 */

const PIPE_ESC = '¦';

const esc   = (s) => String(s ?? '').replace(/\|/g, PIPE_ESC);
const unesc = (s) => String(s ?? '').replace(/¦/g, '|');

const ACTION_BLOCK_RE = /```action\n([\s\S]+?)\n```/g;

/** Split an action body into trimmed, still-escaped fields. */
function splitRaw(body) {
  const b = String(body).trim();
  return b.includes('|') ? b.split('|').map(s => s.trim()) : b.split(/\s+/);
}

/** Split an action body into trimmed, unescaped fields (ready for the bridge). */
function split(body) {
  return splitRaw(body).map(unesc);
}

/** All complete action blocks in an LLM reply. */
function extractBlocks(text) {
  return [...String(text || '').matchAll(ACTION_BLOCK_RE)].map(m => m[1].trim());
}

/**
 * Remove an unterminated trailing ```action block (the reply was cut off
 * mid-block). Returns { text, hadIncomplete }.
 */
function stripIncompleteBlock(text) {
  const s = String(text || '');
  const lastOpen = s.lastIndexOf('```action');
  if (lastOpen === -1) return { text: s, hadIncomplete: false };
  const closeAfter = s.indexOf('\n```', lastOpen + '```action'.length);
  if (closeAfter !== -1) return { text: s, hadIncomplete: false };
  return { text: s.slice(0, lastOpen).trimEnd(), hadIncomplete: true };
}

/** Text before the first action block — what the producer sees as the plan. */
function planTextOf(text) {
  const s = String(text || '');
  const i = s.indexOf('```action');
  return (i === -1 ? s : s.slice(0, i)).trim();
}

module.exports = { PIPE_ESC, esc, unesc, splitRaw, split, extractBlocks, stripIncompleteBlock, planTextOf, ACTION_BLOCK_RE };
