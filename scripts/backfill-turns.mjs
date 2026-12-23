// Enrich existing records by exact archive line range. Never re-embed or replace prose.
import { initDatabase } from '../dist/db.js';
import { readArchiveFile } from '../dist/archive-io.js';
import { normalizeCodexRollout } from '../dist/codex-parser.js';
import { ensureNativeAbi } from '../dist/node-abi.js';
import { getExcludedProjects, getIndexDir, isExcludedProject } from '../dist/paths.js';
import fs from 'node:fs';
import path from 'node:path';

ensureNativeAbi('backfill-turns');
const db = initDatabase();
const excluded = getExcludedProjects();
const state = path.join(getIndexDir(), 'codex-sync-state.json');
const original = new Map();
if (fs.existsSync(state)) {
  for (const [src, entry] of Object.entries(JSON.parse(fs.readFileSync(state)).sessions)) {
    if (fs.existsSync(src)) original.set(entry.destination, src);
  }
}
const rows = db
  .prepare(
    `SELECT id, archive_path, project, coding_agent, line_start, line_end, timestamp
  FROM exchanges WHERE model IS NULL AND coding_agent IN ('claude-code','codex')
  ORDER BY coding_agent DESC, archive_path, line_start`,
  )
  .all();
const update = db.prepare(
  'UPDATE exchanges SET model=?, thinking_level=COALESCE(thinking_level,?) WHERE id=? AND model IS NULL AND timestamp=?',
);
const flush = db.transaction((items) => {
  for (const args of items) updated += update.run(...args).changes;
});
let updated = 0,
  skipped = 0,
  batch = [];
for (let i = 0; i < rows.length;) {
  const file = rows[i].archive_path;
  const start = i;
  while (i < rows.length && rows[i].archive_path === file) i++;
  if (isExcludedProject(rows[start].project, excluded)) continue;
  try {
    const raw = original.get(file);
    const text = raw ? (await normalizeCodexRollout(raw)).jsonl : readArchiveFile(file);
    const lines = text.split('\n');
    for (let n = start; n < i; n++) {
      const r = rows[n];
      const end = JSON.parse(lines[r.line_end - 1]);
      if (end.timestamp !== r.timestamp || end.message?.role !== 'assistant') continue;
      const model = end.message.model;
      if (typeof model !== 'string' || !model || model === '<synthetic>') continue;
      const effort = end.effort ?? end.reasoning_effort ?? end.thinkingMetadata?.level;
      batch.push([model, typeof effort === 'string' ? effort : null, r.id, r.timestamp]);
    }
  } catch {
    skipped++;
  }
  if (batch.length >= 100) {
    flush(batch);
    batch = [];
  }
  if (i % 5000 < i - start) console.log({ processed: i, updated, skipped });
}
flush(batch);
console.log({ processed: rows.length, updated, skipped });
db.close();
