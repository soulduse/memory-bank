import { type InjectLogEntry } from './inject-log.js';
/** Who asked, for the log. */
export type InjectRequestMeta = Pick<InjectLogEntry, 'client' | 'entrypoint' | 'fallback_reason' | 'req_id' | 'client_impl'>;
export interface InjectResult {
    /** The block, '' when there is nothing to show. */
    context: string;
    /** What the session's ledger has to say once the block is out. Whoever delivers the block writes it, after that. */
    ledgerKeys: string[];
    /** Nothing is shown because something failed. */
    failed?: boolean;
}
/** The facts near a prompt in the index of this process. A server that answers for another computer calls it too. */
export declare function selectHere(query: string, project: string): Promise<{
    selection: import("./inject-select.js").InjectSelection;
    embed_ms: number;
    embedding: number[];
}>;
/** What to show with a prompt: facts near it that the session does not know yet. */
export declare function computeInjectResult(userPrompt: string, project: string, via: 'daemon' | 'fallback', sessionId?: string, meta?: InjectRequestMeta): Promise<InjectResult>;
