// One pass per invocation. launchd serializes runs. No background model API calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { grok, gemini, antigravity } from './lib/turn-sources.mjs';
import { getArchiveDir, getExcludedProjects, isExcludedProject } from '../dist/paths.js';
import { normalizeCodexRollout, slugifyPath } from '../dist/codex-parser.js';
import { parseGuarded } from '../dist/conversation-guard.js';
import { exchangeProjectKeys } from '../dist/project-canon.js';
import { isSessionExcluded, markSessionExcluded } from '../dist/session-exclusion.js';
import { shouldIndexExchange } from '../dist/noise.js';
import { indexExchanges } from '../dist/index-exchanges.js';
import { initDatabase } from '../dist/db.js';
import { ensureNativeAbi } from '../dist/node-abi.js';

ensureNativeAbi('sync-turns');
process.umask(0o077);
const home = process.env.MEMORY_BANK_SOURCE_HOME || os.homedir();
const db = initDatabase();
db.exec('CREATE TABLE IF NOT EXISTS turn_imports (file TEXT PRIMARY KEY, stamp TEXT NOT NULL)');
const done = db.prepare('INSERT OR REPLACE INTO turn_imports VALUES(?,?)');
const excluded = getExcludedProjects();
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
const answeredBy = db.prepare('SELECT id, model, thinking_level AS effort FROM exchanges WHERE archive_path = ?');
const setAnsweredBy = db.prepare('UPDATE exchanges SET model = ?, thinking_level = ? WHERE id = ?');
/** A turn that has the same text can say another model or effort than when it was read first. Nothing is locked for none. */
function updateAnsweredBy(dest, turns) {
  const stored = new Map(answeredBy.all(dest).map((row) => [row.id, row]));
  const changed = turns
    .map(({ id, model = null, thinkingLevel = null }) => [model, thinkingLevel, id])
    .filter(([model, effort, id]) => stored.has(id) && (stored.get(id).model !== model || stored.get(id).effort !== effort));
  if (changed.length) db.transaction(() => changed.forEach((row) => setAnsweredBy.run(...row))).immediate();
}
/** The image-gen skill starts one `codex exec` for each picture, in a folder of its own: thousands a day, and nothing in them to look up. */
const IMAGE_RUN = /\/codex-imggen-[^/]+$/;
async function index({ file, reader, agent }) {
  const data = await reader(file);
  // A sub-agent is a file of its own in the archive, or it and its session would take turns in overwriting each other's.
  const own = data?.rolloutId ?? data?.sessionId ?? '';
  if (!/^[a-z0-9_-]{1,128}$/i.test(own) || !path.isAbsolute(data.cwd || '')) return;
  if (exchangeProjectKeys(data.cwd).some((name) => isExcludedProject(name, excluded))) return;
  if (IMAGE_RUN.test(data.cwd)) return;
  if (isSessionExcluded(db, data.sessionId)) return;
  const text = data.jsonl ?? data.messages.join('\n') + '\n';
  if (!text.includes('"assistant"') && !data.excluded) return;
  const project = slugifyPath(data.cwd);
  const dir = path.join(getArchiveDir(), project);
  const dest = path.join(dir, agent + '-' + own + '.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  const tmp = dest + '.tmp'; // the name by which the plugin's sync clears away what a killed run left
  fs.writeFileSync(tmp, text);
  try {
    const { exchanges, excluded: isMarked } = await parseGuarded(tmp, project, dest);
    if (isMarked || data.excluded) {
      if (own === data.sessionId) markSessionExcluded(db, data.sessionId); // a sub-agent takes only itself out
      return;
    }
    const turns = exchanges.filter(shouldIndexExchange);
    if (!turns.length) return;
    // First the archive: what a killed run leaves unindexed there, the next sync of the plugin finds.
    fs.renameSync(tmp, dest);
    const { indexed } = await indexExchanges(db, turns, { codingAgent: agent });
    updateAnsweredBy(dest, turns);
    counts[agent] = (counts[agent] || 0) + indexed;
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
