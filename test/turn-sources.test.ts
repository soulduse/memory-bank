import { it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { grok, gemini } from '../scripts/lib/turn-sources.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-source-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const save = (name, ...rows) => {
  const file = path.join(root, name);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n'));
  return file;
};
const timestamp = '2026-12-12T06:00:00Z';
it('only archives Grok visible text with response-level provenance', () => {
  save('summary.json', { info: { cwd: root }, current_model_id: 'new-default' });
  save('events.jsonl', { type: 'turn_started', ts: timestamp });
  const source = save(
    'chat_history.jsonl',
    { type: 'user', content: '<user_info>private' },
    { type: 'user', content: [{ type: 'text', text: '<user_query>hello</user_query>' }] },
    { type: 'reasoning', content: 'private' },
    { type: 'assistant', content: 'hello', model_id: 'grok-test', reasoning_effort: 'high' },
    { type: 'tool_result', content: 'private' },
  );
  const rows = grok(source).messages;
  expect(rows).toHaveLength(2);
  expect(rows.join('')).not.toContain('private');
  expect(JSON.parse(rows[1])).toMatchObject({
    codingAgent: 'grok',
    effort: 'high',
    message: { model: 'grok-test' },
  });
});
it('preserves unknown Gemini effort instead of reusing previous settings', () => {
  const source = save('session-1.json', {
    sessionId: 'one',
    messages: [
      { type: 'user', timestamp, content: [{ text: 'question' }] },
      {
        type: 'gemini',
        timestamp,
        content: 'first',
        model: 'gemini-test',
        thinkingConfig: { thinkingLevel: 'high' },
      },
      { type: 'gemini', timestamp, content: 'second', model: 'another' },
    ],
  });
  const data = gemini(source).messages.map((r) => JSON.parse(r));
  expect(data.map((x) => x.effort)).toEqual([undefined, 'high', undefined]);
  expect(data[2].message.model).toEqual('another');
});
