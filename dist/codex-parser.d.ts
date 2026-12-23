export declare const CODEX_NORMALIZATION_VERSION = 2;
/** The folder of the archive a conversation goes into: as Claude Code names it for a path of plain letters. */
export declare const slugifyPath: (folder: string) => string;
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
export declare function isInjectedCodexContext(text: string): boolean;
/**
 * Best-effort redaction before Codex text is copied into Memory Bank's archive.
 * Tool inputs and outputs are omitted entirely; this covers common secrets that
 * can still appear in user or assistant prose.
 */
export declare function redactCodexSecrets(text: string): string;
/**
 * Convert a Codex rollout into the Claude-compatible, sanitized JSONL shape
 * consumed by the existing Memory Bank parser. Developer/system context,
 * reasoning, tool inputs, and tool outputs are intentionally excluded.
 */
export declare function normalizeCodexRollout(filePath: string): Promise<CodexNormalizationResult>;
