import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { redactCodexSecrets } from '../../dist/codex-parser.js';

function* records(file) {
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.trim()) yield JSON.parse(line);
  }
}

function conversation(agent, sessionId, cwd) {
  const messages = [];
  return {
    sessionId,
    cwd,
    messages,
    add(role, content, time, model, effort) {
      if (typeof content !== 'string' || !content.trim()) return;
      const timestamp = new Date(time).toISOString();
      messages.push(
        JSON.stringify({
          type: role,
          codingAgent: agent,
          sessionId,
          cwd,
          timestamp,
          effort: typeof effort === 'string' ? effort : undefined,
          message: {
            role,
            content: redactCodexSecrets(content),
            model: typeof model === 'string' ? model : undefined,
          },
        }),
      );
    },
  };
}

export function grok(file) {
  const dir = path.dirname(file);
  const summary = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'));
  const result = conversation('grok', path.basename(dir), summary.info.cwd);
  const turns = [];
  for (const event of records(path.join(dir, 'events.jsonl'))) {
    if (event.type === 'turn_started') turns.push(event.ts);
  }
  let turn = -1,
    prior = '';
  for (const m of records(file)) {
    if (!['user', 'assistant'].includes(m.type)) continue;
    let text = Array.isArray(m.content)
      ? m.content
          .filter((x) => x.type === 'text')
          .map((x) => x.text)
          .join('\n')
      : m.content;
    if (m.type === 'user') {
      if (/^\s*<(system-reminder|user_info|environment_context|context|instructions)[ >]/.test(text))
        continue;
      text = text?.match(/^\s*<user_query>([\s\S]*?)<\/user_query>/)?.[1].trim() ?? text;
      if (prior !== 'user') turn++;
    }
    prior = m.type;
    result.add(
      m.type,
      text,
      m.timestamp ?? turns[turn] ?? summary.created_at,
      m.model_id,
      m.reasoning_effort,
    );
  }
  return result;
}

export function gemini(file) {
  const { sessionId, messages } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const dir = path.dirname(path.dirname(file));
  const project = path.join(dir, '.project_root');
  const cwd = fs.existsSync(project) ? fs.readFileSync(project, 'utf8').trim() : undefined;
  const result = conversation('gemini', sessionId, cwd);
  for (const m of messages) {
    if (!['user', 'gemini'].includes(m.type)) continue;
    const text = Array.isArray(m.content)
      ? m.content
          .map((x) => x.text)
          .filter(Boolean)
          .join('\n')
      : m.content;
    result.add(
      m.type === 'gemini' ? 'assistant' : 'user',
      text,
      m.timestamp,
      m.model,
      m.reasoningEffort ?? m.thinkingConfig?.thinkingLevel,
    );
  }
  return result;
}

// Antigravity stores protobuf messages in SQLite. Decode only the allowlisted
// visible text fields. Never stringify raw payloads, tool arguments or reasoning.
function uint(buf, cursor) {
  let n = 0;
  for (let i = 0; i < 10 && cursor.pos < buf.length; i++) {
    const byte = buf[cursor.pos++];
    n += (byte & 127) * 2 ** (7 * i);
    if (byte < 128) return n;
  }
  throw Error('Malformed protobuf varint');
}
function field(buf, id) {
  if (!Buffer.isBuffer(buf)) return;
  const c = { pos: 0 };
  while (c.pos < buf.length) {
    const tag = uint(buf, c),
      wire = tag & 7;
    let value;
    if (wire === 0) value = uint(buf, c);
    else {
      const size = wire === 2 ? uint(buf, c) : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (size < 0 || size > buf.length - c.pos) throw Error('Unknown protobuf layout');
      value = buf.subarray(c.pos, c.pos + size);
      c.pos += size;
    }
    if (tag >>> 3 === id) return value;
  }
}
export function antigravity(file, uri) {
  const id = path.basename(file, '.db');
  const result = conversation('gemini', id, fileURLToPath(uri));
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const byStep = new Map();
    for (const { data } of db.prepare('SELECT data FROM gen_metadata').iterate()) {
      const gen = field(data, 1),
        steps = field(data, 2);
      const model = field(gen, 19)?.toString();
      const label = field(gen, 21)?.toString();
      const effort = label?.match(/\((none|low|medium|high|xhigh|max)\)$/i)?.[1].toLowerCase();
      if (!Buffer.isBuffer(steps)) continue;
      const c = { pos: 0 };
      while (c.pos < steps.length) byStep.set(uint(steps, c), { model, effort });
    }
    for (const row of db
      .prepare(
        'SELECT idx,step_type,step_payload FROM steps WHERE step_type IN (14,15) AND status=3 ORDER BY idx',
      )
      .iterate()) {
      const b = row.step_payload;
      if (field(b, 1) !== row.step_type) continue;
      const user = row.step_type === 14;
      const body = field(b, user ? 19 : 20);
      const text = field(body, user ? 2 : 1);
      const seconds = field(field(field(b, 5), 1), 1);
      if (!Buffer.isBuffer(text) || !Number.isInteger(seconds)) continue;
      const { model, effort } = byStep.get(row.idx) ?? {};
      result.add(user ? 'user' : 'assistant', text.toString(), seconds * 1000, model, effort);
    }
  } finally {
    db.close();
  }
  return result;
}
