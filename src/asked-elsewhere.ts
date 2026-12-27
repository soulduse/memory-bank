import type { InjectSelection } from './inject-select.js';
import { isSearchedElsewhere, otherComputer } from './other-computer.js';
import { isUsualDb } from './paths.js';
import { homeOf } from './project-family.js';
import type { SessionContext } from './session-context.js';
import { messageOf } from './text.js';

/**
 * Questions that a copy of the index on another computer answers, because this one is busy or slow. The index here stays
 * the one that is written to, and everything the other one cannot or does not answer in time is answered here: a caller
 * gets null and goes on as if nobody had been asked.
 *
 * The other computer runs this program on the copy. It is told where the copy comes from in time (`x-copy-of`), and what
 * folder is asked for: which repository that belongs to is read from a disk (project-family.ts), and the folder is here.
 */
const TOOLS = new Set(['search', 'search_facts', 'trace_fact', 'cross_project_insights', 'explore_graph']);
const TOOL_MS = 5_000; // configurable-ok: a search takes one second there, two when the copy is new
const PROMPT_MS = 1_200; // configurable-ok: the hook waits 3 s in all (ANSWER_WAIT_MS), and the index here needs some of it
/** After a failure nobody asks for a while, so that not every question waits for it: this long, and twice as long after each further one. */
const FIRST_REST_MS = 5_000; // configurable-ok
const LONGEST_REST_MS = 60_000; // configurable-ok
/** How long an answer that came while this process was busy with something else is given to be read. */
const LATE_MS = 300; // configurable-ok
const LONGEST_ANSWER_BYTES = 8 * 1024 * 1024; // configurable-ok
/** An older copy than this is not asked: whatever makes it has stopped. */
const OLDEST_COPY_MS = 24 * 3_600_000; // configurable-ok

let restsUntil = 0;
let failures = 0;
/** When the copy was made, as far as the last answer told. */
let copyOf: Date | undefined;
/** For tests. */
export const forgetElsewhere = (): void => { restsUntil = 0; failures = 0; copyOf = undefined; };

const isElsewhere = (): boolean =>
  // Another index than the usual one has no copy. The server that answers from a copy has its own path set: it asks nobody.
  isUsualDb() && Date.now() >= restsUntil && isSearchedElsewhere();

/**
 * Ends a request that takes too long. This process can be held up by a search or an indexing run for seconds: then the
 * time is over before anybody has looked for the answer, which may have been there long ago.
 */
function patienceOf(ms: number): { signal: AbortSignal; end: () => void } {
  const waiting = new AbortController();
  const giveUp = (): void => waiting.abort(new Error(`no answer within ${ms} ms`));
  const due = performance.now() + ms;
  let timer = setTimeout(() => {
    if (performance.now() - due > LATE_MS / 3) timer = setTimeout(giveUp, LATE_MS);
    else giveUp();
  }, ms);
  return { signal: waiting.signal, end: () => clearTimeout(timer) };
}

async function textOf(answer: Response): Promise<string> {
  const parts: Uint8Array[] = [];
  let received = 0;
  for await (const part of (answer.body ?? []) as AsyncIterable<Uint8Array>) {
    if ((received += part.length) > LONGEST_ANSWER_BYTES) throw new Error('it sends too much');
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

/** What it answers, null when the index here has to do. */
async function post<T>(route: string, body: unknown, headers: Record<string, string>, patience: number, take: (said: any) => T | null): Promise<T | null> {
  if (!isElsewhere()) return null;
  const { signal, end } = patienceOf(patience);
  try {
    const { url, token } = otherComputer();
    const answer = await fetch(url + route, {
      method: 'POST', redirect: 'error', signal, body: JSON.stringify(body),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    });
    if (answer.status === 503) return null; // busy just now
    if (!answer.ok) throw new Error(`it answered ${answer.status}`);
    const said = take(JSON.parse(await textOf(answer)));
    const at = new Date(answer.headers.get('x-copy-of') ?? NaN);
    if (!(Date.now() - at.getTime() < OLDEST_COPY_MS)) throw new Error(`its copy is of ${answer.headers.get('x-copy-of') ?? 'no known time'}`);
    copyOf = at;
    failures = 0;
    return said;
  } catch (error) {
    const rest = Math.min(LONGEST_REST_MS, FIRST_REST_MS * 2 ** failures++);
    restsUntil = Date.now() + rest;
    const why = messageOf(error instanceof Error && error.cause instanceof Error ? error.cause : error);
    console.error(`[${new Date().toISOString()}] memory-bank: the other computer is not asked for ${rest / 1000} s (${why})`);
    return null;
  } finally {
    end();
  }
}

const homeTold = (folder: string): { folder: string; home: ReturnType<typeof homeOf> } => ({ folder, home: homeOf(folder) });
const two = (n: number): string => String(n).padStart(2, '0');
/** The day a search counts a moment to: its `after` is compared with times of UTC. */
const dayOf = (at: Date): string => at.toISOString().slice(0, 10);
const clockOf = (at: Date): string => `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;

type Said = { content: Array<{ type: 'text'; text: string }> };

/** The answer of a tool. `args` have been checked. */
export async function askElsewhere(name: string, args: Record<string, unknown>, ctx: SessionContext): Promise<Said | null> {
  if (!TOOLS.has(name) || args.tags !== undefined) return null; // a tag of a moment ago is only here
  if (typeof args.after === 'string' && args.after >= dayOf(copyOf ?? new Date())) return null;
  const folder = [args.project, args.current_project, ctx.cwd].find((value) => typeof value === 'string') as string | undefined;
  const headers = {
    ...(ctx.cwd === null ? {} : { 'x-session-cwd': encodeURIComponent(ctx.cwd) }),
    ...(folder === undefined ? {} : { 'x-session-home': encodeURIComponent(JSON.stringify(homeTold(folder))) }),
  };
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
  const content = await post('/mcp', call, headers, TOOL_MS, (said): Said['content'] | null => {
    const texts = said?.result?.content;
    if (!Array.isArray(texts) || !texts.every((part) => part?.type === 'text' && typeof part.text === 'string')) throw new Error('its answer is not that of a tool');
    return said.result.isError ? null : texts.map(({ text }) => ({ type: 'text', text })); // the index here says the same, or knows better
  });
  if (content === null) return null;
  const at = copyOf!;
  const note = `_From a copy of the index, made ${clockOf(at)}. What came after that is not in it`
    + `${name === 'search' ? `: search with after=${dayOf(at)} to look for it` : ''}._`;
  return { content: [...content, { type: 'text', text: note }] };
}

/** The facts near a prompt (selectHere in inject-core.ts). */
export async function selectElsewhere(query: string, project: string): Promise<{ selection: InjectSelection; embed_ms: number } | null> {
  return post('/inject', { query, project, ...homeTold(project) }, {}, PROMPT_MS, (said) => {
    const { selection, embed_ms } = said ?? {};
    const isFact = (line: any): boolean => typeof line?.fact?.id === 'string' && typeof line.fact.fact === 'string';
    if (![selection?.lines, selection?.gated].every((lines) => Array.isArray(lines) && lines.every(isFact)) || !Array.isArray(selection.topMargins)) {
      throw new Error('its answer is not that of a prompt');
    }
    return { selection, embed_ms: Number(embed_ms) || 0 };
  });
}
