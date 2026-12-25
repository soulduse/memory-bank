/** The conversations of other agents on their way into the archive and the index (scripts/sync-turns.mjs). */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { redactCodexSecrets } from '../src/codex-parser.js';
import { EXCLUSION_MARKERS } from '../src/conversation-guard.js';
import { machine, putFile, runNode } from './kit/world.js';

const id = (n: number): string => `0000000${n}-1111-7222-8333-444444444444`;
const said = (role: 'user' | 'assistant', text: string) =>
  ({ type: 'response_item', timestamp: '2026-12-01T00:00:00Z', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
const meta = (n: number, cwd = '/w/app') => ({ type: 'session_meta', payload: { id: id(n), cwd } });
const answeredBy = (model: string, effort?: string) => ({ type: 'turn_context', payload: { model, effort } });

it('each rollout is a file of its own under its session, and is left out for what the user wrote and for nothing else', () => {
  const m = machine();
  const rollout = (n: number, ...records: object[]): void =>
    putFile(path.join(m.home, `.codex/sessions/2026/12/01/rollout-2026-12-01T00-00-00-${id(n)}.jsonl`), records.map((r) => `${JSON.stringify(r)}\n`).join(''));
  const sync = (): string => {
    const { status, out, err } = runNode('scripts/sync-turns.mjs', [], { env: { MEMORY_BANK_SOURCE_HOME: m.home } });
    expect([status, err.includes('Error')], err).toEqual([0, false]);
    return out;
  };
  const rows = (sql: string): unknown[] => {
    const db = new Database(m.dbFile, { readonly: true });
    try { return db.prepare(sql).raw().all(); } finally { db.close(); }
  };
  const turns = () => rows(`SELECT replace(archive_path, '${m.archive}/', ''), session_id, assistant_message, model, thinking_level, coding_agent FROM exchanges ORDER BY 1, line_start`);
  putFile(path.join(m.index, 'exclude.txt'), '-w----secret-app\n');

  const parent = [meta(1), answeredBy('m-1', 'high'), said('user', 'zebra question'), said('assistant', 'answer of the parent')];
  rollout(1, ...parent);
  rollout(2, meta(2), meta(1), answeredBy('m-2'), said('user', 'zebra task'), said('assistant', 'answer of the sub-agent'));
  rollout(3, meta(3), said('user', 'look at the guard'), said('assistant', `it says ${EXCLUSION_MARKERS[0]}`)); // read, not said by the user
  rollout(4, meta(4), said('user', `<environment_context>${EXCLUSION_MARKERS[0]}`), said('user', 'q'), said('assistant', 'private'));
  rollout(5, meta(5, '/w/비밀/secret.app'), said('user', 'q'), said('assistant', 'private'));
  rollout(6, meta(6, '/var/folders/x/T/codex-imggen-ab12'), said('user', 'generate one image'), said('assistant', 'saved as out.png'));
  sync();
  const expected = [
    [`-w-app/codex-${id(1)}.jsonl`, id(1), 'answer of the parent', 'm-1', 'high', 'codex'],
    [`-w-app/codex-${id(2)}.jsonl`, id(1), 'answer of the sub-agent', 'm-2', null, 'codex'],
    [`-w-app/codex-${id(3)}.jsonl`, id(3), `it says ${EXCLUSION_MARKERS[0]}`, null, null, 'codex'],
  ];
  expect(turns()).toEqual(expected);
  expect(rows('SELECT session_id, extracted FROM extraction_log')).toEqual([[id(4), -5]]);
  expect(fs.readdirSync(path.join(m.archive, '-w-app')).sort()).toEqual([1, 2, 3].map((n) => `codex-${id(n)}.jsonl`));

  expect(sync()).toContain('processed: 0');
  rollout(1, parent[0], answeredBy('m-1', 'low'), ...parent.slice(2)); // the same words
  sync();
  expect(turns()).toEqual([[...expected[0].slice(0, 4), 'low', 'codex'], ...expected.slice(1)]);
  rollout(1, ...parent, said('user', EXCLUSION_MARKERS[0]), said('assistant', 'from here on nothing is kept'));
  sync();
  expect(rows(`SELECT extracted FROM extraction_log WHERE session_id = '${id(1)}'`)).toEqual([[-5]]);
  expect(JSON.stringify(turns())).not.toContain('from here on');
});

it('a credential is not kept, whatever stands before its name', () => {
  for (const text of ['api_key=abcd1234', 'OPENAI_API_KEY=abcd1234', 'DB_PASSWORD: abcd1234', 'export AWS_SECRET_ACCESS_KEY="abcd1234"', '{"client_secret": "abcd1234"}', 'TELEGRAM_BOT_TOKEN=abcd1234']) {
    expect(redactCodexSecrets(text), text).not.toContain('abcd1234');
  }
  for (const text of ['the password was changed', 'monkey = 3', 'keyboard: abcd1234']) expect(redactCodexSecrets(text)).toBe(text);
});
