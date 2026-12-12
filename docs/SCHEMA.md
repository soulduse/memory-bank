# Database Schema

## Tables

### `exchanges`

Core conversation exchanges (user-agent pairs).

```sql
CREATE TABLE exchanges (
  id TEXT PRIMARY KEY,

  -- Content
  user_message TEXT NOT NULL,
  assistant_message TEXT NOT NULL,

  -- Location
  project TEXT NOT NULL,
  archive_path TEXT NOT NULL,
  line_start INTEGER NOT NULL,
  line_end INTEGER NOT NULL,

  -- Timing
  timestamp TEXT NOT NULL,
  last_indexed INTEGER,

  -- Conversation structure
  parent_uuid TEXT,           -- Links to parent exchange
  is_sidechain BOOLEAN,       -- True if subagent conversation

  -- Session context
  session_id TEXT,
  cwd TEXT,                   -- Working directory
  git_branch TEXT,
  claude_version TEXT,

  -- Thinking metadata
  thinking_level TEXT,        -- "none", "high", etc.
  thinking_disabled BOOLEAN,
  thinking_triggers TEXT      -- JSON array of trigger info
);
```

### `tool_calls`

Tool usage tracking for searchable tool patterns.

```sql
CREATE TABLE tool_calls (
  id TEXT PRIMARY KEY,
  exchange_id TEXT NOT NULL,  -- Foreign key to exchanges.id
  tool_name TEXT NOT NULL,
  tool_input TEXT,            -- JSON of tool parameters
  tool_result TEXT,           -- Result content
  is_error BOOLEAN,
  timestamp TEXT NOT NULL,

  FOREIGN KEY (exchange_id) REFERENCES exchanges(id)
);

CREATE INDEX idx_tool_name ON tool_calls(tool_name);
CREATE INDEX idx_exchange_id ON tool_calls(exchange_id);
```

### `vec_exchanges`

Vector embeddings for semantic search (sqlite-vec).

```sql
CREATE VIRTUAL TABLE vec_exchanges USING vec0(
  id TEXT PRIMARY KEY,
  embedding FLOAT[384]
);
```

## Indexes

```sql
-- Time-based sorting
CREATE INDEX idx_timestamp ON exchanges(timestamp DESC);

-- Session lookups
CREATE INDEX idx_session_id ON exchanges(session_id);

-- Project filtering
CREATE INDEX idx_project ON exchanges(project);

-- Sidechain filtering
CREATE INDEX idx_sidechain ON exchanges(is_sidechain);

-- Branch filtering
CREATE INDEX idx_git_branch ON exchanges(git_branch);
```

## Schema Evolution

Schema changes are applied via migrations in `src/db.ts`:

1. Check for missing columns using `pragma_table_info()`
2. Add new columns with `ALTER TABLE`
3. Populate with data from re-indexing if needed

Migrations are idempotent - safe to run multiple times.

## Response provenance

An exchange stores `coding_agent` (claude-code, codex, grok, gemini), `model`
(the recorded model ID), and `thinking_level` (the reported reasoning effort).
The last identified assistant model in the exchange wins. Missing fields remain
NULL. The display value `unknown` is not a model ID. A session can contain
multiple models. Search JSON returns `codingAgent`, `model`, and `thinkingLevel`.
MCP search filters are `coding_agent`, `model`, and `effort`. All are optional
and match exact values.

```sh
node dist/search-cli.js --text --agent codex --model gpt-6.3-astra --effort medium '피드백'
```

Claude Code uses the ordinary plugin sync. After building with Node 24,
`node scripts/sync-turns.mjs` imports visible messages from local Codex and
TeamAI rollouts, Grok chat histories, Gemini CLI JSON sessions and Antigravity
CLI SQLite sessions with a file workspace. Antigravity uses a version-dependent
protobuf layout. Unknown layouts must not fall back to extracting arbitrary
strings. No model or effort is inferred from current CLI defaults.

The importer stores normalized transcripts in the local conversation archive
and checkpoints file size and modification time in `turn_imports(file, stamp)`.
Schedule one instance per account. Set `MEMORY_BANK_SLICE_MS` to bound a pass
between files. `MEMORY_BANK_SOURCE_HOME` overrides the home scanned by the
importer. Set `MEMORY_BANK_CONFIG_DIR` separately to isolate the destination.
An existing exclusion list and do-not-index markers are respected. Treat the
archive and index as private conversation data.

`node scripts/backfill-turns.mjs` fills missing models from existing archives
or the Codex source map when the response line and timestamp agree. It does
not re-embed or change the conversation text. Old Codex archives without a
matching original rollout may lack the model ID.
