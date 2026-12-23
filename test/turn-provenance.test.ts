import { it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { normalizeCodexRollout } from '../src/codex-parser.js';
import { parseConversation } from '../src/parser.js';
import { initDatabase, insertExchange } from '../src/db.js';
import { formatResults, searchConversationsDetailed, searchResultsToJson } from '../src/search.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-test-'));
process.env.TEST_DB_PATH = path.join(root, 'index.sqlite');
afterAll(() => {
  delete process.env.TEST_DB_PATH;
  fs.rmSync(root, { recursive: true, force: true });
});
function write(name: string, rows: unknown[]) {
  const file = path.join(root, name);
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n'));
  return file;
}
it('keeps model changes per response and does not carry unknown effort forward', async () => {
  const file = write('rollout.jsonl', [
    { type: 'session_meta', payload: { id: 'abc', cwd: root } },
    ...['first', 'second'].flatMap((model, i) => [
      { type: 'turn_context', payload: { model, effort: i ? undefined : 'medium' } },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'visibilitytest' }],
        },
      },
      { type: 'response_item', payload: { type: 'reasoning', content: 'omitthis' } },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'done' }],
        },
      },
    ]),
  ]);
  const data = await normalizeCodexRollout(file);
  expect(data.jsonl).not.toContain('omitthis');
  const target = path.join(root, 'codex.jsonl');
  fs.writeFileSync(target, data.jsonl);
  const turns = await parseConversation(target, 'sample', target);
  expect(turns.map((e) => [e.codingAgent, e.model, e.thinkingLevel])).toEqual([
    ['codex', 'first', 'medium'],
    ['codex', 'second', undefined],
  ]);
  const db = initDatabase();
  for (const e of turns) insertExchange(db, e, new Float32Array(384));
  db.close();
  const found = async (options: object) => (await searchConversationsDetailed('visibilitytest', { mode: 'text', ...options })).results;
  const hit = await found({ model: 'first', coding_agent: 'codex', effort: 'medium' });
  expect(hit.map((r) => r.exchange.model)).toEqual(['first']);
  expect(await formatResults(hit)).toContain(' @codex · first · medium]');
  expect(JSON.parse(searchResultsToJson(hit, {}, 'text')).results[0].exchange).toMatchObject({ codingAgent: 'codex', model: 'first', thinkingLevel: 'medium' });
  expect(await found({ model: 'second', effort: 'medium' })).toEqual([]);
  expect(await formatResults(await found({ model: 'second' }))).toContain(' @codex · second]');
});
it('uses the Claude response model and ignores synthetic placeholders', async () => {
  const f = write('claude.jsonl', [
    { type: 'user', message: { role: 'user', content: 'hello' } },
    { type: 'assistant', message: { role: 'assistant', model: 'claude-test', content: 'response' } },
    { type: 'assistant', message: { role: 'assistant', model: '<synthetic>', content: 'end' } },
  ]);
  expect((await parseConversation(f, 'sample', f))[0].model).toBe('claude-test');
});
