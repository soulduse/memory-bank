/**
 * Questions that a copy of the index on another computer answers (src/asked-elsewhere.ts): it gets what it needs to
 * answer as this one would, and whatever it does or does not do, the one who asked gets an answer.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetElsewhere } from '../src/asked-elsewhere.js';
import { initDatabase } from '../src/db.js';
import { computeInjectResult } from '../src/inject-core.js';
import { appendLedger, loadLedger } from '../src/inject-ledger.js';
import { getInjectLogPath } from '../src/inject-log.js';
import { projectsSeenFrom } from '../src/project-canon.js';
import { clearRepoRootCache, homeOf, tellHome } from '../src/project-family.js';
import { createMemoryBankServer } from '../src/server-core.js';
import { embedded } from './kit/embeddings.js';
import { addFact, addTurn } from './kit/rows.js';
import { GIT_HEAD, jsonLines, machine, makeWorktree, putFile, type Machine } from './kit/world.js';

vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));

const TOKEN = 'a-token-of-this-test';
const PROMPT = 'why do we deploy on a monday and never on a friday';
const minutesAgo = (n: number): string => new Date(Date.now() - n * 60_000).toISOString();
const today = (): string => new Date().toISOString().slice(0, 10);
interface Asked { url: string; token?: string; cwd?: string; home?: unknown; body: any }
let m: Machine;
let server: http.Server;
let asked: Asked[];
let instead: ((res: http.ServerResponse) => void) | undefined;
let copyOf: string | undefined;
let printed: string[];
/** A fact that is only in the index here. */
let own: string;

const said = (text: string, more = {}): object => ({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }], ...more } });
const fact = (id: string, sentence: string): object => ({ id, fact: sentence, category: 'decision', created_at: '2026-01-02T00:00:00Z', updated_at: '2026-01-02T00:00:00Z' });
const selection = (...facts: object[]): object => ({
  candidates: facts.length, searchTruncated: false, topMargins: facts.map(() => 0.1), gated: facts.map((f) => ({ fact: f, margin: 0.1 })),
  lines: facts.map((f) => ({ fact: f, note: '', origin: 'vec', margin: 0.1 })), relGatedOut: 0, relUnscored: 0, timings: { search_ms: 3 },
});
let answers: Record<string, () => unknown>;
const settings = (more = {}): void => putFile(path.join(m.index, 'originals.json'), JSON.stringify({
  url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tokenFile: path.join(m.dir, 'token'), search: true, ...more,
}));

beforeEach(async () => {
  m = machine();
  forgetElsewhere();
  clearRepoRootCache();
  embedded.length = 0;
  [asked, instead, copyOf, printed] = [[], undefined, minutesAgo(10), []];
  answers = { '/mcp': () => said('from there'), '/inject': () => ({ selection: selection(fact('there', 'deploys are on mondays')), embed_ms: 7 }) };
  vi.spyOn(console, 'error').mockImplementation((...args) => { printed.push(args.join(' ')); });
  server = http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const of = (name: string): string | undefined => (typeof req.headers[name] === 'string' ? decodeURIComponent(req.headers[name]) : undefined);
    asked.push({ url: req.url!, token: req.headers.authorization, cwd: of('x-session-cwd'), home: JSON.parse(of('x-session-home') ?? 'null'), body: JSON.parse(body) });
    if (instead) return instead(res);
    res.writeHead(200, copyOf === undefined ? {} : { 'x-copy-of': copyOf }).end(JSON.stringify(answers[req.url!]()));
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  putFile(path.join(m.dir, 'token'), `${TOKEN}\n`);
  settings();
  const db = initDatabase();
  addTurn(db, { id: 'here', project: '-work', cwd: '/work', userMessage: 'where are the deploys', assistantMessage: 'they are here' });
  own = addFact(db, { fact: `${PROMPT}: nobody is there on saturdays`, project: null });
  db.close();
});
afterEach(async () => { server.closeAllConnections(); await new Promise((done) => { server.close(done); }); });

/** What a tool answers a session that works in this folder. */
async function call(name: string, args: object, cwd: string | null = '/work'): Promise<string[]> {
  const transport: any = { start: async () => {}, close: async () => {} };
  const answer = new Promise<any>((resolve) => { transport.send = async (message: any) => resolve(message); });
  void createMemoryBankServer({ cwd, childEnv: {}, childEnvMissing: [], locale: 'en-US' }).connect(transport);
  transport.onmessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return (await answer).result.content.map((part: { text: string }) => part.text);
}
const search = (more = {}): Promise<string[]> => call('search', { query: 'deploys', mode: 'text', ...more });
const HERE = expect.stringContaining('where are the deploys');
const inject = () => computeInjectResult(PROMPT, '/work', 'daemon', 'session-1');

describe('a tool', () => {
  it('answers from the copy, says of when that is, and tells the other computer who asks', async () => {
    putFile(path.join(m.home, 'repo', '.git', 'HEAD'), GIT_HEAD);
    makeWorktree(path.join(m.home, 'tree'), path.join(m.home, 'repo'));
    const cwd = path.join(m.home, 'tree');
    const [answer, note, ...rest] = await call('search', { query: 'deploys', limit: 3 }, cwd);
    expect([answer, rest]).toEqual(['from there', []]);
    expect(note).toMatch(/copy of the index, made \d{4}-\d\d-\d\d \d\d:\d\d\. /);
    expect(note).toContain(`search with after=${copyOf!.slice(0, 10)} `); // what that finds: test 'newer than the copy'
    expect(asked).toEqual([{
      url: '/mcp', token: `Bearer ${TOKEN}`, cwd, home: { folder: cwd, home: { top: cwd, repository: path.join(m.home, 'repo') } },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: { query: 'deploys', limit: 3 } } },
    }]);
    expect(embedded).toEqual([]); // that is what is slow here
  });

  it('asks about the folder of the project it is given', async () => {
    await call('search_facts', { query: 'deploys', project: '/other' });
    expect(asked[0]).toMatchObject({ cwd: '/work', home: { folder: '/other', home: null } });
    await call('search_facts', { query: 'deploys', project: '/other' }, null);
    expect(asked[1].cwd).toBeUndefined();
  });

  it.each([
    ['it is not said that the other computer searches', () => settings({ search: undefined }), {}],
    ['no other computer is named', () => fs.rmSync(path.join(m.index, 'originals.json')), {}],
    ['another index is asked for', () => { process.env.MEMORY_BANK_DB_PATH = m.dbFile; }, {}],
    ['what is looked for is newer than the copy', () => {}, { after: today() }],
  ])('answers here when %s', async (_, prepare, more) => {
    prepare();
    if ('after' in more) {
      const db = initDatabase();
      addTurn(db, { id: 'new', project: '-work', userMessage: 'today, where are the deploys', assistantMessage: 'here', timestamp: new Date().toISOString() });
      db.close();
    }
    expect(await search(more)).toEqual([HERE]);
    expect([asked, printed]).toEqual([[], []]);
  });

  it('is asked here when it writes, reads a file or looks for a tag', async () => {
    await call('tag_fact', { fact_id: own, add: ['mine'] });
    expect(await call('search_facts', { query: PROMPT, tags: ['mine'] })).toEqual([expect.stringContaining('nobody is there on saturdays')]);
    await call('list_tags', {});
    expect(asked).toEqual([]);
  });

  it.each<[string, () => void]>([
    ['refuses', () => { instead = (res) => res.writeHead(401).end(); }],
    ['sends another thing', () => { answers['/mcp'] = () => ({ hello: 1 }); }],
    ['sends no JSON', () => { instead = (res) => res.writeHead(200, { 'x-copy-of': copyOf! }).end('<html>'); }],
    ['sends one on', () => { instead = (res) => res.writeHead(302, { location: 'http://127.0.0.1:1/' }).end(); }],
    ['sends without end', () => { instead = (res) => res.writeHead(200, { 'x-copy-of': copyOf! }).end('x'.repeat(9 * 1024 * 1024)); }],
    ['has an old copy', () => { copyOf = minutesAgo(25 * 60); }],
    ['does not say of when its copy is', () => { copyOf = undefined; }],
    ['does not answer', () => { instead = () => {}; }],
    ['is gone', () => { settings({ url: 'http://127.0.0.1:1' }); }],
    ['is named wrongly', () => { settings({ url: 'http://10.1.2.3' }); }],
  ])('answers here when the other computer %s, and lets it rest for a while', async (_, prepare) => {
    prepare();
    expect(await search()).toEqual([HERE]);
    const count = asked.length;
    instead = undefined;
    expect(await search()).toEqual([HERE]);
    expect(asked).toHaveLength(count);
    expect(printed).toEqual([expect.stringMatching(/is not asked for 5 s \(.+\)$/)]);
    expect(printed.join()).not.toContain(TOKEN);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_001);
    settings();
    copyOf = minutesAgo(1);
    answers['/mcp'] = () => said('from there');
    expect((await search())[0]).toBe('from there');
  });

  it('rests longer each time it fails again, a minute at most, and not after an answer', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const rests = async (count: number): Promise<number[]> => {
      printed.length = 0;
      for (let i = 0; i < count; i++) { now = 4e12 + 1e9 * asked.length; copyOf = new Date(now).toISOString(); await search(); }
      return printed.map((text) => Number(/asked for (\d+) s/.exec(text)![1]));
    };
    instead = (res) => res.writeHead(500).end();
    expect(await rests(6)).toEqual([5, 10, 20, 40, 60, 60]);
    instead = undefined;
    expect(await rests(1)).toEqual([]);
    instead = (res) => res.writeHead(500).end();
    expect(await rests(1)).toEqual([5]);
  });

  it('reads an answer that came while this process was held up', async () => {
    let isThere: () => void;
    const answered = new Promise<void>((done) => { isThere = done; });
    // The other computer is in this process too: it answers, and in the same turn everything stands still past the time.
    instead = (res) => {
      res.writeHead(200, { 'x-copy-of': copyOf! }).end(JSON.stringify(answers['/inject']()));
      setImmediate(() => { for (const from = performance.now(); performance.now() - from < 1_500;) { /* held up */ } isThere(); });
    };
    const [{ context }] = await Promise.all([inject(), answered]);
    expect(context).toContain('deploys are on mondays');
    expect(printed).toEqual([]);
  });

  it('answers here when the other computer is busy or fails at the question, and goes on asking it', async () => {
    instead = (res) => res.writeHead(503).end();
    expect(await search()).toEqual([HERE]);
    instead = undefined;
    answers['/mcp'] = () => said('Error: it broke', { isError: true });
    expect(await search()).toEqual([HERE]);
    expect([asked.length, printed]).toEqual([2, []]);
  });
});

describe('the facts of a prompt', () => {
  const logged = (): any => jsonLines(getInjectLogPath()).at(-1);

  it('come from the copy, but not the ones the session has seen', async () => {
    const { context, ledgerKeys } = await inject();
    expect(context).toContain('deploys are on mondays');
    expect(asked).toMatchObject([{ url: '/inject', token: `Bearer ${TOKEN}`, body: { query: PROMPT, project: '/work', folder: '/work', home: null } }]);
    expect([logged(), embedded]).toMatchObject([{ status: 'injected', elsewhere: true, embed_ms: 7, search_ms: 3, injected: 1 }, []]);
    appendLedger('session-1', loadLedger('session-1'), ledgerKeys);
    expect((await inject()).context).toBe('');
    expect(logged()).toMatchObject({ status: 'deduped', elsewhere: true });
  });

  it.each<[string, unknown]>([
    ['no selection', {}], ['a fact without its sentence', { selection: selection({ id: 'x' }) }], ['no margins', { selection: { lines: [], gated: [] } }],
  ])('come from here when the other computer sends %s', async (_, answer) => {
    answers['/inject'] = () => answer;
    expect((await inject()).context).toContain('nobody is there on saturdays');
    expect(logged()).toMatchObject({ status: 'injected' });
    expect(logged().elsewhere).toBeUndefined();
  });

  it('come from here when repeats are to be found, which takes the vector', async () => {
    process.env.MEMORY_BANK_REPEAT_DETECT = '1';
    try { await inject(); } finally { delete process.env.MEMORY_BANK_REPEAT_DETECT; }
    expect(asked).toEqual([]);
  });
});

it('a server that answers another computer sees the family of a folder it does not have', () => {
  const repo = path.join(m.home, 'repo');
  putFile(path.join(repo, '.git', 'HEAD'), GIT_HEAD);
  const db = initDatabase();
  addFact(db, { fact: 'x', project: repo });
  const tree = path.join(repo, '.wt', 'new-since');
  expect(projectsSeenFrom(db, tree)).toEqual([]);
  for (const wrong of [null, 'x', { folder: 'relative', home: null }, { folder: tree }, { folder: tree, home: { top: tree } }, { folder: tree, home: { top: 'a', repository: repo } }]) tellHome(wrong);
  expect(projectsSeenFrom(db, tree)).toEqual([]);
  tellHome({ folder: tree, home: { top: tree, repository: repo } });
  expect(projectsSeenFrom(db, tree)).toEqual([repo]);
  tellHome({ folder: tree, home: null });
  expect(homeOf(tree)).toBeNull();
  db.close();
});
