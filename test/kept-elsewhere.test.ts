/**
 * Conversations whose file is on another computer (src/kept-elsewhere.ts): who opens one has it fetched, and nothing
 * that goes through the archive takes them for gone, for broken, or for new.
 */
import { createHash, Hash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { archiveConversation } from '../src/archive-copy.js';
import { readArchiveFile } from '../src/archive-io.js';
import { bringBack, keptElsewhere } from '../src/kept-elsewhere.js';
import { initDatabase } from '../src/db.js';
import { dropUnusedPassageTexts, passageBackfillPending, recordPassageLines } from '../src/passage-backfill.js';
import { rebuildConversationIndex } from '../src/rebuild.js';
import { createMemoryBankServer } from '../src/server-core.js';
import { ask, conversationSources, syncConversations } from '../src/sync.js';
import { repairIndex, verifyIndex } from '../src/verify.js';
import { line, SESSION } from './kit/transcript.js';
import { machine, putFile, runNode, type Machine } from './kit/world.js';

vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
vi.mock('../src/summarizer.js', async (real) => ({ ...(await real<object>()), summarizeConversation: async () => 'a summary' }));

const TOKEN = 'a-token-of-this-test';
const said = (n: number): string => line('user', `question ${n}`) + line('assistant', `answer ${n}`);
let m: Machine;
let server: http.Server;
/** What the other computer has by digest, what it was asked for, and what it does instead of answering. */
let kept: Map<string, Buffer>;
let asked: string[];
let instead: ((res: http.ServerResponse) => void) | undefined;
let printed: string[];

beforeEach(async () => {
  m = machine();
  [kept, asked, instead, printed] = [new Map(), [], undefined, []];
  for (const method of ['log', 'error'] as const) vi.spyOn(console, method).mockImplementation((...args) => { printed.push(args.join(' ')); });
  server = http.createServer((req, res) => {
    asked.push(req.url!);
    if (instead) return instead(res);
    const file = kept.get(req.url!.replace('/originals/', ''));
    const isKnown = req.headers.authorization === `Bearer ${TOKEN}`;
    res.writeHead(isKnown ? (file ? 200 : 404) : 401).end(isKnown ? file : undefined);
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  putFile(path.join(m.dir, 'token'), `${TOKEN}\n`);
  putFile(path.join(m.index, 'originals.json'), JSON.stringify({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, tokenFile: path.join(m.dir, 'token') }));
});
afterEach(async () => { server.closeAllConnections(); await new Promise((done) => { server.close(done); }); });

const at = (name: string): string => path.join(m.archive, '-p', name);
/** Do what the job outside of this program does: keep the file elsewhere and leave a link to its digest. */
function sendAway(file: string): string {
  const packed = zstdCompressSync(fs.readFileSync(file));
  const digest = createHash('sha256').update(packed).digest('hex');
  kept.set(digest, packed);
  fs.rmSync(file);
  fs.symlinkSync(path.join(path.relative(path.dirname(file), m.archive), '.originals', `${digest}.zst`), `${file}.zst`);
  return digest;
}
/** An indexed conversation without a source, as an old one is. */
async function oldConversation(name = `${SESSION}.jsonl`, text = said(1) + said(2)): Promise<string> {
  const source = path.join(m.projects, '-p', name);
  putFile(source, text);
  expect((await syncConversations(conversationSources())).errors).toEqual([]);
  fs.rmSync(source);
  return at(name);
}
/** What the `read` tool answers a session that works in this folder. */
async function read(asked: string, cwd = '/work'): Promise<string> {
  const transport: any = { start: async () => {}, close: async () => {} };
  const answer = new Promise<any>((resolve) => { transport.send = async (message: any) => resolve(message); });
  await createMemoryBankServer({ cwd, childEnv: {}, childEnvMissing: [], locale: 'en-US' }).connect(transport);
  transport.onmessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read', arguments: { path: asked } } });
  return (await answer).result.content[0].text;
}
const rows = (): unknown[] => ask((db) => db.prepare('SELECT * FROM exchanges ORDER BY id').all());
const hereNow = (): string[] => (fs.existsSync(path.join(m.archive, '.originals')) ? fs.readdirSync(path.join(m.archive, '.originals')) : []);

describe('who opens a conversation', () => {
  it('gets the bytes that were sent away, asks for them once, and leaves nobody else a look at them', async () => {
    const file = await oldConversation();
    const text = fs.readFileSync(file, 'utf8');
    const digest = sendAway(file);
    for (const answer of await Promise.all([read(file), read(`${file}.zst`), read(path.basename(file), path.dirname(file))])) {
      expect(answer).toContain('question 2');
    }
    await bringBack(file);
    expect(readArchiveFile(file)).toBe(text);
    expect(asked).toEqual([`/originals/${digest}`]);
    expect(fs.statSync(path.join(m.archive, '.originals', `${digest}.zst`)).mode & 0o077).toBe(0);
    expect(runNode('dist/show-cli.js', [file]).out).toContain('question 2');
  });

  it('is told why it is not to be had, and nothing half is left', async () => {
    const file = await oldConversation();
    sendAway(file);
    const refusals: Array<[(res: http.ServerResponse) => void, RegExp]> = [
      [(res) => { res.writeHead(200).end('something else'); }, /it sent another file/],
      [(res) => { res.writeHead(503).end(); }, /it answered 503/],
      [(res) => { res.writeHead(302, { location: '/elsewhere' }).end(); }, /cannot be reached now/],
      [(res) => { res.writeHead(200, { 'content-length': '9999' }).write('begins'); setTimeout(() => res.destroy(), 20); }, /cannot be reached now/],
      [(res) => { res.writeHead(200, { 'content-length': String(3e9) }).write('begins'); }, /it sends more than the 2 GB/],
      [() => { /* says nothing */ }, /no answer within 3 s/],
    ];
    for (const [way, why] of refusals) {
      instead = way;
      await expect(bringBack(file)).rejects.toThrow(why);
      expect(hereNow()).toEqual([]);
    }
    instead = (res) => { res.writeHead(503).end(); };
    expect(await read(file)).toMatch(/kept on another computer, which cannot be reached now.*Search goes on without it/);
    fs.rmSync(path.join(m.index, 'originals.json'));
    await expect(bringBack(file)).rejects.toThrow(/originals\.json should say/);
  });

  it('stops a file that is too long, whatever its length was said to be', async () => {
    const file = await oldConversation();
    sendAway(file);
    const chunks = (async function* () { for (const length of [1.5e9, 1.5e9, 1.5e9]) yield { length }; })();
    const write = vi.spyOn(fs, 'writeSync').mockImplementation(((_: number, chunk: { length: number }, from: number) => chunk.length - from) as never);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, headers: new Headers(), body: chunks } as never);
    vi.spyOn(Hash.prototype, 'update').mockReturnThis();
    await expect(bringBack(file)).rejects.toThrow(/it sends more than the 2 GB/);
    expect(write).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
    expect(hereNow()).toEqual([]);
  });

  it('sends the token to nobody who should not have it, and never says it', async () => {
    const file = await oldConversation();
    sendAway(file);
    const settings = path.join(m.index, 'originals.json');
    const tokenFile = path.join(m.dir, 'token');
    const reach = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('not here'));
    const say = (more: object): void => fs.writeFileSync(settings, JSON.stringify({ tokenFile, ...more }));
    for (const url of ['http://192.0.2.1:1', 'http://127.0.0.1.example.com', 'http://localhost.example.com']) {
      say({ url });
      await expect(bringBack(file)).rejects.toThrow(/http address/);
      say({ url, allowHttp: 'yes' });
      await expect(bringBack(file)).rejects.toThrow(/http address/);
    }
    for (const url of ['https://name:hidden@example.com', 'ftp://example.com', 'example.com', 7]) {
      say({ url });
      const refusal = await bringBack(file).catch((error: Error) => error.message);
      expect(refusal).toMatch(/originals\.json should say/);
      expect(refusal).not.toContain('hidden');
    }
    expect(reach).not.toHaveBeenCalled();
    for (const more of [{ url: 'http://192.0.2.1:1', allowHttp: true }, { url: 'https://example.com' }, { url: 'http://[::1]:1' }, { url: 'http://localhost:1' }]) {
      say(more);
      await expect(bringBack(file)).rejects.toThrow(/not here/);
    }
    expect(reach).toHaveBeenCalledTimes(4);
    reach.mockRestore();
    say({ url: 'https://example.com' });
    fs.writeFileSync(tokenFile, 'hidden\nhidden');
    const refusal = await bringBack(file).catch((error: Error) => error.message);
    expect(refusal).toMatch(/should hold the token and nothing else/);
    expect(refusal).not.toContain('hidden');
  });

  it('has the ones that were read last at hand, up to 2 GB, and nothing a killed program left', async () => {
    const files = [];
    for (const n of [1, 2, 3]) files.push(await oldConversation(`${n}.jsonl`, said(n)));
    const digests = files.map(sendAway);
    const dir = path.join(m.archive, '.originals');
    for (const file of files.slice(0, 2)) await bringBack(file);
    putFile(path.join(dir, 'x.zst.1.tmp'), 'left');
    const long = new Date(Date.now() - 3_600_000);
    for (const [name, size] of [[`${digests[0]}.zst`, 1.5e9], [`${digests[1]}.zst`, 1e9], ['x.zst.1.tmp', 4]] as const) {
      fs.truncateSync(path.join(dir, name), size);
      fs.utimesSync(path.join(dir, name), name.startsWith(digests[1]) ? new Date(Date.now() - 1000) : long, 0);
    }
    await bringBack(files[2]);
    expect(hereNow().sort()).toEqual([`${digests[1]}.zst`, `${digests[2]}.zst`].sort());
  });

  it('a conversation that went on is read to its end, although what was sent away of it was fetched lately', async () => {
    const file = await oldConversation();
    sendAway(file);
    await bringBack(file);
    fs.writeFileSync(file, said(1) + said(2) + said(3));
    expect(readArchiveFile(file)).toContain('question 3');
  });

  it('nothing is fetched for a link of somebody else, a path outside the archive, or a conversation that went on since', async () => {
    const file = await oldConversation();
    const digest = sendAway(file);
    const outside = path.join(m.dir, 'out', '-p', 'x.jsonl');
    putFile(outside, '');
    fs.rmSync(outside);
    fs.symlinkSync(`../.originals/${digest}.zst`, `${outside}.zst`);
    fs.symlinkSync(`/somewhere/.originals/${digest}.zst`, `${at('absolute.jsonl')}.zst`);
    fs.symlinkSync('../../secret.zst', `${at('other.jsonl')}.zst`);
    for (const one of [outside, at('absolute.jsonl'), at('other.jsonl'), at('none.jsonl')]) await bringBack(one);
    fs.writeFileSync(file, said(1) + said(2) + said(3));
    expect(keptElsewhere(file)).toBeNull();
    await bringBack(file);
    expect(asked).toEqual([]);
    expect(readArchiveFile(file)).toContain('question 3');
  });
});

describe('what goes through the whole archive', () => {
  it('leaves the index, the summary and the link alone, whether the file was fetched or not, and asks the other computer for nothing', async () => {
    const file = await oldConversation();
    await oldConversation('still-here.jsonl', said(7));
    fs.writeFileSync(file.replace(/\.jsonl$/, '-summary.txt'), 'made long ago');
    const before = rows();
    sendAway(file);
    // As after a new way to cut passages: which lines the answers are in has to be looked up again.
    const waitForLines = (): void => { const db = initDatabase(); db.exec('UPDATE passage_owners SET answers = NULL'); db.close(); };
    const linesOf = (one: string): unknown => ask((db) => db.prepare('SELECT DISTINCT o.answers FROM passage_owners o JOIN exchanges e ON e.id = o.exchange_id WHERE e.archive_path = ?').pluck().all(one));
    for (const isFetched of [false, true]) {
      if (isFetched) await bringBack(file);
      asked = [];
      const run = await syncConversations(conversationSources());
      expect(run).toMatchObject({ copied: 0, indexed: 0, errors: [] });
      expect(run.read).not.toContain(file);
      const found = await verifyIndex();
      expect(found).toMatchObject({ notIndexed: [], outdated: [], orphaned: [], corrupted: [] });
      await repairIndex(found, { pruneMissing: true, yes: true });
      await rebuildConversationIndex({ yes: true, resetSummaries: true });
      expect(rows()).toEqual(before);
      expect(fs.readFileSync(file.replace(/\.jsonl$/, '-summary.txt'), 'utf8')).toBe('made long ago');
      waitForLines();
      const db = initDatabase();
      dropUnusedPassageTexts(db);
      expect(passageBackfillPending(db)).toBe(true);
      await recordPassageLines(db);
      expect(passageBackfillPending(db), 'nobody is started for what cannot be done').toBe(false);
      db.close();
      expect(linesOf(file), 'not known, which is not the same as not to be had').toEqual([null]);
      expect(linesOf(at('still-here.jsonl'))).not.toContain(null);
      expect(fs.lstatSync(`${file}.zst`).isSymbolicLink()).toBe(true);
      expect(asked).toEqual([]);
    }
    expect(printed.join('\n')).toContain('kept on another computer: 1 conversations');
    expect(printed.join('\n')).toContain('Left as they are: 2 exchanges of 1 conversation(s) kept on another computer');
  });

  it('a source that comes back is compared with what was sent away: the same is not copied again, more of it is, another one gets its own name', async () => {
    const file = await oldConversation();
    const text = said(1) + said(2);
    sendAway(file);
    const source = path.join(m.projects, '-p', `${SESSION}.jsonl`);
    putFile(source, text);
    expect(await syncConversations(conversationSources())).toMatchObject({ copied: 0, errors: [] });
    fs.rmSync(path.join(m.archive, '.originals'), { recursive: true });
    asked = [];
    expect(await syncConversations(conversationSources())).toMatchObject({ copied: 0, skipped: 1, errors: [] });
    expect(asked, 'what is known is not fetched again').toEqual([]);
    expect(keptElsewhere(file)).not.toBeNull();

    putFile(source, line('user', 'begins in another way'));
    expect((await archiveConversation(source, file)).file).toBe(file.replace(/\.jsonl$/, '.2.jsonl'));
    putFile(source, text + said(3));
    expect((await syncConversations(conversationSources())).errors).toEqual([]);
    expect(readArchiveFile(file)).toBe(text + said(3));
    expect(rows()).toHaveLength(3);
  });

  it('a source whose archived file cannot be fetched is not archived over it: that is reported, and done when it can be', async () => {
    const file = await oldConversation();
    sendAway(file);
    const source = path.join(m.projects, '-p', `${SESSION}.jsonl`);
    putFile(source, line('user', 'another beginning') + said(5));
    instead = (res) => { res.writeHead(500).end(); };
    expect((await syncConversations(conversationSources())).errors).toHaveLength(1);
    expect(fs.existsSync(file)).toBe(false);
    instead = undefined;
    expect(await syncConversations(conversationSources())).toMatchObject({ copied: 1, errors: [] });
    expect(readArchiveFile(file.replace(/\.jsonl$/, '.2.jsonl'))).toContain('question 5');
    expect(keptElsewhere(file)).not.toBeNull();
  });
});
