import type { InjectSelection } from './inject-select.js';
import type { SessionContext } from './session-context.js';
/** For tests. */
export declare const forgetElsewhere: () => void;
type Said = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
};
/** The answer of a tool. `args` have been checked. */
export declare function askElsewhere(name: string, args: Record<string, unknown>, ctx: SessionContext): Promise<Said | null>;
/** The facts near a prompt (selectHere in inject-core.ts). */
export declare function selectElsewhere(query: string, project: string): Promise<{
    selection: InjectSelection;
    embed_ms: number;
} | null>;
export {};
