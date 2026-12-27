/**
 * Which folders belong together. A fact is kept under the folder of its project; a session in a sub-folder of a
 * repository, or in a linked worktree of it, sees the facts of the repository, and the repository those of its
 * sub-folders and of the worktrees inside it.
 *
 * All of it is read from the disk, without git: a hook that has no time to start a process asks too. What cannot be
 * told is not of the family. The facts of another repository would be read as decisions of this one, so a folder that
 * is gone, cannot be read or is reached through a link belongs to nothing: it may have been, or become, any repository.
 */
/** Where worktrees are put inside a repository. */
export declare const WORKTREE_CONTAINERS: readonly string[];
/** The work tree a folder is in, and the folder of its repository, which for a linked worktree is another one. */
export interface Home {
    top: string;
    repository: string;
}
export declare function homeOf(folder: string): Home | null;
/**
 * For a server that answers another computer (asked-elsewhere.ts): what that one sees on its disk of the folder it
 * asks for, `{ folder, home }`. The folder can be newer than all this server was told of that disk.
 */
export declare function tellHome(said: unknown): void;
/** For tests: what is known of folders is kept for a minute. */
export declare const clearRepoRootCache: () => void;
/** The work tree `cwd` is in, then the repository it was made from if that is another folder; none without a repository. */
export declare function resolveRepoRoots(cwd: string): string[];
/**
 * Whether a session in `project` sees the facts of another project: those of the same folder, however its path is
 * written, and with `family` those of folders in the same repository that are below its work tree or its repository.
 * Without a project every fact is seen.
 */
export declare function scopeMatcher(project: string | null, family: boolean): (scopeProject: string | null) => boolean;
