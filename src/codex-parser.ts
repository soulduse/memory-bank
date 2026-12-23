import crypto from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline';
import { hasExclusionMarker } from './conversation-guard.js';

export const CODEX_NORMALIZATION_VERSION = 2;

const INJECTED_CONTEXT_PREFIXES = [
  '<recommended_plugins>',
  '# AGENTS.md instructions for ',
  '<environment_context>',
  '<permissions instructions>',
  '<skills_instructions>',
  '<apps_instructions>',
  '<plugins_instructions>',
  '<collaboration_mode>',
];

/** The folder of the archive a conversation goes into: as Claude Code names it for a path of plain letters. */
export const slugifyPath = (folder: string): string => folder.replace(/[/._]/g, '-');

interface CodexContentBlock {
  type?: string;
  text?: string;
}

interface CodexPayload {
  type?: string;
  role?: string;
  content?: CodexContentBlock[];
  id?: string;
  call_id?: string;
  name?: string;
  namespace?: string;
  input?: string;
  arguments?: string;
  cwd?: string;
  effort?: string;
  model?: string;
  cli_version?: string;
  source?: string;
  git?: {
    branch?: string;
  };
}

interface CodexRecord {
  type?: string;
  timestamp?: string;
  payload?: CodexPayload;
}

interface NormalizedMessage {
  role: 'user' | 'assistant';
  timestamp: string;
  text?: string;
  tool?: {
    id: string;
    name: string;
  };
  model?: string;
  thinkingLevel?: string;
}

export interface CodexNormalizationResult {
  /** The session it belongs to: for a sub-agent the one that started it. */
  sessionId: string;
  /** Its own id. A sub-agent's rollout has that of its session as well, in a second record. */
  rolloutId: string;
  /** A message of the user holds an exclusion marker, be it in what the host puts before the words, which is not kept. */
  excluded: boolean;
  cwd: string;
  project: string;
  cliVersion?: string;
  gitBranch?: string;
  source?: string;
  jsonl: string;
  messageCount: number;
}

export function isInjectedCodexContext(text: string): boolean {
  const normalized = text.trimStart();
  return INJECTED_CONTEXT_PREFIXES.some(prefix => normalized.startsWith(prefix));
}

/**
 * Best-effort redaction before Codex text is copied into Memory Bank's archive.
 * Tool inputs and outputs are omitted entirely; this covers common secrets that
 * can still appear in user or assistant prose.
 */
export function redactCodexSecrets(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{20,}/gi, '$1[REDACTED]')
    .replace(
      // Not \b in front: `_` is a letter for it, and OPENAI_API_KEY=… went through.
      /(?<![A-Za-z0-9])(api[_-]?key|access[_-]?token|auth[_-]?token|bot[_-]?token|secret[_-]?(?:access[_-]?)?key|password|private[_-]?key|client[_-]?secret)\b(["']?\s*[:=]\s*)("[^"\n]+"|'[^'\n]+'|[^\s,;]+)/gi,
      '$1$2[REDACTED]',
    );
}

function textFromContent(content: CodexContentBlock[] | undefined, role: 'user' | 'assistant'): string {
  if (!Array.isArray(content)) return '';

  const acceptedType = role === 'user' ? 'input_text' : 'output_text';
  return content
    .filter(block => block.type === acceptedType && typeof block.text === 'string')
    .map(block => block.text as string)
    .filter(text => role !== 'user' || !isInjectedCodexContext(text))
    .map(redactCodexSecrets)
    .filter(text => text.trim().length > 0)
    .join('\n\n');
}

function sessionIdFromFile(filePath: string): string {
  const match = filePath.match(/([0-9a-f]{8}-[0-9a-f-]{27,})\.jsonl$/i);
  return match?.[1] ?? crypto.createHash('sha256').update(filePath).digest('hex').slice(0, 32);
}

function toolName(payload: CodexPayload): string {
  const name = payload.name || 'unknown';
  return payload.namespace ? `${payload.namespace}.${name}` : name;
}

/**
 * Convert a Codex rollout into the Claude-compatible, sanitized JSONL shape
 * consumed by the existing Memory Bank parser. Developer/system context,
 * reasoning, tool inputs, and tool outputs are intentionally excluded.
 */
export async function normalizeCodexRollout(filePath: string): Promise<CodexNormalizationResult> {
  const rl = readline.createInterface({ input: fs.createReadStream(filePath), crlfDelay: Infinity });

  let sessionId = '';
  let rolloutId = '';
  let excluded = false;
  let cwd = '';
  let cliVersion: string | undefined;
  let gitBranch: string | undefined;
  let source: string | undefined;
  let model: string | undefined;
  let thinkingLevel: string | undefined;
  const messages: NormalizedMessage[] = [];

  for await (const line of rl) {
    try {
      const record = JSON.parse(line) as CodexRecord;
      const payload = record.payload;
      if (!payload) continue;

      if (record.type === 'session_meta') {
        sessionId = payload.id || sessionId;
        rolloutId ||= sessionId;
        cwd = payload.cwd || cwd;
        cliVersion = payload.cli_version || cliVersion;
        gitBranch = payload.git?.branch || gitBranch;
        source = payload.source || source;
        continue;
      }

      if (record.type === 'turn_context') {
        cwd = payload.cwd || cwd;
        thinkingLevel = payload.effort;
        model = payload.model;
        continue;
      }

      if (record.type !== 'response_item') continue;

      if (payload.type === 'message' && (payload.role === 'user' || payload.role === 'assistant')) {
        const role = payload.role;
        if (role === 'user' && Array.isArray(payload.content)) excluded ||= payload.content.some(({ text }) => typeof text === 'string' && hasExclusionMarker(text));
        const text = textFromContent(payload.content, role);
        if (!text) continue;
        messages.push({
          role,
          timestamp: record.timestamp || new Date(0).toISOString(),
          text,
          model,
          thinkingLevel,
        });
        continue;
      }

      if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        const callId = payload.call_id || payload.id || crypto.randomUUID();
        messages.push({
          role: 'assistant',
          timestamp: record.timestamp || new Date(0).toISOString(),
          tool: { id: callId, name: toolName(payload) },
          model,
          thinkingLevel,
        });
      }
    } catch {
      // Rollouts can be actively appended; ignore malformed or partial lines.
    }
  }

  sessionId ||= sessionIdFromFile(filePath);
  rolloutId ||= sessionId;
  const project = cwd ? slugifyPath(cwd) : '-unknown-codex-project';
  const header = JSON.stringify({
    type: 'codex-normalization',
    version: CODEX_NORMALIZATION_VERSION,
    sessionId,
    source: source || 'codex',
  });

  const normalized = messages.map(message => {
    const content = message.tool
      ? [{ type: 'tool_use', id: message.tool.id, name: message.tool.name, input: {} }]
      : message.text || '';

    return JSON.stringify({
      codingAgent: 'codex',
      type: message.role,
      timestamp: message.timestamp,
      sessionId,
      cwd: cwd || undefined,
      gitBranch,
      version: cliVersion,
      thinkingMetadata: message.thinkingLevel ? { level: message.thinkingLevel } : undefined,
      message: {
        role: message.role,
        model: message.model,
        content,
      },
    });
  });

  return {
    sessionId,
    rolloutId,
    excluded,
    cwd,
    project,
    cliVersion,
    gitBranch,
    source,
    jsonl: [header, ...normalized].join('\n') + '\n',
    messageCount: messages.length,
  };
}
