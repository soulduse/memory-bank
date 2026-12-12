// One pass per invocation. launchd serializes runs. No background model API calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { grok, gemini, antigravity } from './turn-sources.mjs';
import {
  getArchiveDir,
  getExcludedProjects,
  isExcludedProject,
  isWorkerPromptMessage,
} from '../dist/paths.js';
import { slugifyPath } from '../dist/project-canon.js';
import { parseConversation } from '../dist/parser.js';
import { normalizeCodexRollout } from '../dist/codex-parser.js';
import { initDatabase, insertExchange } from '../dist/db.js';
import { shouldSkipConversation } from '../dist/sync.js';
import { getMaxMessageBytes, isOversizeExchange } from '../dist/message-size.js';
import { initEmbeddings, generateExchangeEmbedding } from '../dist/embeddings.js';

process.umask(0o077);
const home = process.env.MEMORY_BANK_SOURCE_HOME || os.homedir();
const db = initDatabase();
db.exec('CREATE TABLE IF NOT EXISTS turn_imports (file TEXT PRIMARY KEY, stamp TEXT NOT NULL)');
const done = db.prepare('INSERT OR REPLACE INTO turn_imports VALUES(?,?)');
const excluded = getExcludedProjects();
const limit = getMaxMessageBytes();
const candidates = [];
const previous = new Map(
  db
    .prepare('SELECT file,stamp FROM turn_imports')
    .all()
    .map((r) => [r.file, r.stamp]),
);
function collect(glob, agent, reader) {
  for (const name of fs.globSync(glob, { cwd: home })) {
    const file = path.resolve(home, name);
    const s = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!s?.isFile()) continue;
    const wal = file + '-wal';
    const journal = file.endsWith('.db') && fs.statSync(wal, { throwIfNoEntry: false });
    const walTime = journal && journal.size ? journal.mtimeMs : 0;
    const stamp = [s.size, s.mtimeMs, walTime || ''].join(':').replace(/:$/, '');
    if (previous.get(file) === stamp) continue;
    candidates.push({ file, agent, reader, stamp, time: s.mtimeMs });
  }
}
collect('.config/teamai/codex-home/sessions/**/rollout-*.jsonl', 'codex', normalizeCodexRollout);
collect('.codex/sessions/**/rollout-*.jsonl', 'codex', normalizeCodexRollout);
collect('.grok/sessions/*/*/chat_history.jsonl', 'grok', grok);
collect('.gemini/tmp/*/chats/session-*.json', 'gemini', gemini);
const agy = path.join(home, '.gemini/antigravity-cli');
const summaries = path.join(agy, 'conversation_summaries.db');
if (fs.existsSync(summaries)) {
  const meta = new Database(summaries, { readonly: true });
  try {
    const lookup = new Map(
      meta
        .prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries')
        .all()
        .map((r) => [r.conversation_id, r.workspace_uris]),
    );
    collect('.gemini/antigravity-cli/conversations/*.db', 'gemini', antigravity);
    for (const c of candidates.filter((x) => x.file.endsWith('.db'))) {
      c.reader = (file) => {
        const workspaces = lookup.get(path.basename(file, '.db'));
        if (!workspaces) return;
        const uri = JSON.parse(workspaces)[0];
        if (uri?.startsWith('file:///')) return antigravity(file, uri);
      };
    }
  } finally {
    meta.close();
  }
}
const counts = {};
let errors = 0,
  processed = 0;
async function index({ file, reader, agent }) {
  if (!file.endsWith('.db') && shouldSkipConversation(file)) return;
  const data = await reader(file);
  if (!data || !/^[a-z0-9_-]{1,128}$/i.test(data.sessionId ?? '') || !path.isAbsolute(data.cwd || ''))
    return;
  const project = slugifyPath(data.cwd);
  if (isExcludedProject(project, excluded)) return;
  const dir = path.join(getArchiveDir(), project);
  const dest = path.join(dir, agent + '-' + data.sessionId + '.jsonl');
  const text = data.jsonl ?? data.messages.join('\n') + '\n';
  if (!text.includes('"assistant"')) return;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = dest + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, text, { flag: 'wx' });
  try {
    if (shouldSkipConversation(tmp)) return;
    const all = await parseConversation(tmp, project, dest);
    const exchanges = all.filter(
      (e) => !isWorkerPromptMessage(e.userMessage) && !isOversizeExchange(e, limit),
    );
    if (!exchanges.length) return;
    const existing = new Map(
      db
        .prepare(
          'SELECT id,timestamp,model,thinking_level,user_message,assistant_message FROM exchanges WHERE archive_path=?',
        )
        .all(dest)
        .map((r) => [r.id, r]),
    );
    const pending = [];
    for (const e of exchanges) {
      e.codingAgent = agent;
      const prev = existing.get(e.id);
      if (
        prev &&
        prev.timestamp === e.timestamp &&
        prev.user_message === e.userMessage &&
        prev.assistant_message === e.assistantMessage
      ) {
        if (prev.model !== (e.model ?? null) || prev.thinking_level !== (e.thinkingLevel ?? null))
          db.prepare('UPDATE exchanges SET model=?,thinking_level=? WHERE id=?').run(
            e.model ?? null,
            e.thinkingLevel ?? null,
            e.id,
          );
        continue;
      }
      await initEmbeddings();
      const names = e.toolCalls?.map((t) => t.toolName);
      pending.push([
        e,
        await generateExchangeEmbedding(e.userMessage, e.assistantMessage, names),
        names,
      ]);
    }
    if (!pending.length && fs.existsSync(dest)) return;
    if (fs.statSync(file).size < 1) return;
    db.transaction(() => {
      for (const args of pending) insertExchange(db, ...args);
      // Only supersede a streaming response on the same input line.
      for (const e of exchanges) {
        if (!existing.size || existing.has(e.id)) continue;
        const old = db
          .prepare('SELECT id FROM exchanges WHERE archive_path=? AND line_start=? AND line_end<?')
          .all(dest, e.lineStart, e.lineEnd);
        for (const { id } of old) {
          db.prepare('DELETE FROM tool_calls WHERE exchange_id=?').run(id);
          db.prepare('DELETE FROM vec_exchanges WHERE id=?').run(id);
          db.prepare('DELETE FROM exchanges WHERE id=?').run(id);
        }
      }
      fs.renameSync(tmp, dest);
    }).immediate();
    counts[agent] = (counts[agent] || 0) + pending.length;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
// Check the freshest conversations on every pass, then retire the backlog.
const deadline = Date.now() + Number(process.env.MEMORY_BANK_SLICE_MS || 0);
const recent = Date.now() - 86400000;
const priority = (item) =>
  item.time > recent ? 0 : item.agent === 'grok' ? 1 : item.file.includes('/.config/teamai/') ? 2 : 3;
for (const item of candidates.sort((a, b) => priority(a) - priority(b) || b.time - a.time)) {
  if (process.env.MEMORY_BANK_SLICE_MS && Date.now() > deadline) break;
  try {
    await index(item);
    done.run(item.file, item.stamp);
  } catch (e) {
    errors++;
    if (errors <= 5) console.error(item.agent, path.basename(item.file), e.code ?? e.name);
  }
  if (++processed % 100 === 0) console.log({ processed, counts, errors });
}
console.log({ processed, counts, errors });
db.close();
if (errors) process.exitCode = 1;
