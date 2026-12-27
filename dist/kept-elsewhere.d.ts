/** Whether a path is that of a fetched file: what a link leads to, and a conversation although it has no such name. */
export declare const isFetched: (file: string) => boolean;
/** The digest of the file that a link stands for; null for every other file, and for a link of somebody else. */
export declare function digestInLink(link: string): string | null;
/** The digest of a conversation that is kept elsewhere. A plain file next to the link has gone on since, and is the one that is read. */
export declare function keptElsewhere(archivePath: string): string | null;
/** What an archived file is known by. Of one that is kept elsewhere nothing: it does not change, whether it was fetched or not. */
export declare const archivedIdentity: (archivePath: string) => string;
/**
 * Have the file of a conversation here before it is opened. Nothing happens for one that is here anyway, and for any
 * path outside the archive or relative to some folder. Rejects with what to tell the reader when it cannot be had.
 */
export declare function bringBack(archivePath: string): Promise<void>;
