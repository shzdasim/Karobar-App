// WhatsApp blank-page regression (2026-12-18, Malik: opening WhatsApp
// from the top bar or sidebar showed a full white page in the desktop
// app). Root cause: WhatsAppInbox's doAction useCallback listed
// fetchConversations in its dependency array, but fetchConversations is
// a const declared ~140 lines later. Dependency arrays are evaluated
// during render, so React threw "Cannot access 'fetchConversations'
// before initialization" and the whole page/popup went blank. Static
// contract tests and the production build both passed — only a real
// render catches this. Pin the declaration order, and audit every
// dependency array in the inbox for the same TDZ trap.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');

test('doAction is declared after fetchConversations and fetchThreadRef', () => {
  const fetchConvs = inbox.indexOf('const fetchConversations = useCallback');
  const fetchThreadRef = inbox.indexOf('fetchThreadRef.current = fetchThread;');
  const doAction = inbox.indexOf('const doAction = useCallback');
  assert.ok(fetchConvs > -1 && fetchThreadRef > -1 && doAction > -1);
  assert.ok(doAction > fetchConvs, 'doAction deps reference fetchConversations — it must be declared first');
  assert.ok(doAction > fetchThreadRef, 'doAction body uses fetchThreadRef — keep it declared first');
});

test('no hook dependency array references a const declared later (TDZ blank page)', () => {
  const decl = new Map();
  for (const m of inbox.matchAll(/^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)/gm)) {
    if (!decl.has(m[1])) decl.set(m[1], m.index);
  }
  const offenders = [];
  for (const m of inbox.matchAll(/\},\s*\[([^\]]*)\]\s*\)/g)) {
    for (const dep of m[1].matchAll(/[A-Za-z_$][\w$]*/g)) {
      if (decl.has(dep[0]) && decl.get(dep[0]) > m.index) offenders.push(dep[0]);
    }
  }
  assert.deepEqual(offenders, []);
});
