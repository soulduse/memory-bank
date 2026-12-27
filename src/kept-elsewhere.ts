import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalArchiveName, identityOf, identityOfForm } from './archive-io.js';
import { readJson } from './files.js';
import { getArchiveDir, getIndexDir, privateDir } from './paths.js';
import { messageOf } from './text.js';

/**
 * Conversations whose compressed file is kept on another computer, because it takes room here and is hardly ever read.
 * In its place in the archive is a link, `x.jsonl.zst` -> `.originals/<sha256 of the file>.zst`. What it leads to is
 * there only for a while after somebody has read the conversation: `bringBack` fetches it by that digest, from the
 * server that originals.json in the index folder names. A job outside this program moves files and makes the links.
 *
 * Kept elsewhere is not gone. A link that leads nowhere says nothing about its file (`isGone` in verify.ts), and what
 * goes through the whole archive - sync, verify, repair, rebuild - passes these by: it does not fetch them, does not
 * report them as broken, and takes no row of theirs out of the index.
 */
const FOLDER = '.originals';
const LINK = /^(?:\.\.\/)+\.originals\/([0-9a-f]{64})\.zst$/;

/** Whether a path is that of a fetched file: what a link leads to, and a conversation although it has no such name. */
export const isFetched = (file: string): boolean => /\/\.originals\/[0-9a-f]{64}\.zst$/.test(file);

const originalsDir = (): string => path.join(getArchiveDir(), FOLDER);

/** The digest of the file that a link stands for; null for every other file, and for a link of somebody else. */
export function digestInLink(link: string): string | null {
  try { return LINK.exec(fs.readlinkSync(link))?.[1] ?? null; } catch { return null; } // no link, or nothing at all
}

/** The digest of a conversation that is kept elsewhere. A plain file next to the link has gone on since, and is the one that is read. */
export function keptElsewhere(archivePath: string): string | null {
  const plain = canonicalArchiveName(archivePath);
  const digest = digestInLink(`${plain}.zst`);
  return digest !== null && !fs.existsSync(plain) ? digest : null;
}

/** What an archived file is known by. Of one that is kept elsewhere nothing: it does not change, whether it was fetched or not. */
export const archivedIdentity = (archivePath: string): string => (keptElsewhere(archivePath) === null ? identityOfForm(archivePath) : identityOf(undefined));

interface Server { url: string; tokenFile: string; allowHttp?: boolean }
/** Without a certificate the token and the conversation can be read on the way, so that has to be asked for: `allowHttp`, for a way that is encrypted by itself (a VPN). */
function server(): { url: string; token: string } {
  const file = path.join(getIndexDir(), 'originals.json');
  const { url, tokenFile, allowHttp } = readJson<Partial<Server>>(file) ?? {};
  const parsed = typeof url === 'string' && URL.canParse(url) ? new URL(url) : undefined;
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || typeof tokenFile !== 'string') {
    throw new Error(`${file} should say {"url": "https…", "tokenFile": "a file with the token"}`);
  }
  const isHere = /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(parsed.hostname);
  if (parsed.protocol === 'http:' && !isHere && allowHttp !== true) {
    throw new Error(`${file} names an http address, where the token can be read on the way: take https, or say "allowHttp": true if the way is encrypted by itself`);
  }
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  // What fetch says of a header it does not take has the header in it.
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error(`${tokenFile} should hold the token and nothing else`);
  return { url: parsed.href.replace(/\/+$/, ''), token };
}

const ANSWER_MS = 3_000; // configurable-ok: it is in the same house, or not to be had
const WHOLE_MS = 60_000; // configurable-ok: 1 GB there, 100 MB from outside
const KEPT_BYTES = 2 * 1024 * 1024 * 1024; // configurable-ok

function refuseMore(bytes: number): void {
  if (bytes > KEPT_BYTES) throw new Error('it sends more than the 2 GB that are kept here');
}

async function fetchTo(file: string, digest: string): Promise<void> {
  const { url, token } = server();
  const waiting = new AbortController();
  const timer = setTimeout(() => waiting.abort(new Error(`no answer within ${ANSWER_MS / 1000} s`)), ANSWER_MS);
  const staged = `${file}.${randomUUID()}.tmp`;
  try {
    const answer = await fetch(`${url}/originals/${digest}`, {
      headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.any([waiting.signal, AbortSignal.timeout(WHOLE_MS)]),
    });
    clearTimeout(timer);
    if (!answer.ok || !answer.body) throw new Error(`it answered ${answer.status}`);
    refuseMore(Number(answer.headers.get('content-length')));
    const hash = createHash('sha256');
    let received = 0;
    const out = fs.openSync(staged, 'wx', 0o600);
    try {
      for await (const chunk of answer.body as unknown as AsyncIterable<Uint8Array>) {
        refuseMore(received += chunk.length);
        hash.update(chunk);
        for (let done = 0; done < chunk.length;) done += fs.writeSync(out, chunk, done);
      }
    } finally {
      fs.closeSync(out);
    }
    if (hash.digest('hex') !== digest) throw new Error('it sent another file');
    fs.renameSync(staged, file);
  } finally {
    clearTimeout(timer);
    fs.rmSync(staged, { force: true });
  }
}

/** Let go of the files that were read longest ago, and of what a killed program left, until the rest fits. */
function makeRoom(dir: string, wanted: string): void {
  const files = fs.readdirSync(dir).flatMap((name) => {
    const stat = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
    return stat ? [{ file: path.join(dir, name), size: stat.size, readAt: stat.atimeMs }] : [];
  }).sort((a, b) => b.readAt - a.readAt);
  let held = 0;
  for (const { file, size, readAt } of files) {
    held += size;
    const isLeft = file.endsWith('.tmp') && Date.now() - readAt > WHOLE_MS;
    if (file !== wanted && (held > KEPT_BYTES || isLeft)) fs.rmSync(file, { force: true });
  }
}

const fetching = new Map<string, Promise<void>>();

/**
 * Have the file of a conversation here before it is opened. Nothing happens for one that is here anyway, and for any
 * path outside the archive or relative to some folder. Rejects with what to tell the reader when it cannot be had.
 */
export async function bringBack(archivePath: string): Promise<void> {
  if (!path.normalize(archivePath).startsWith(getArchiveDir() + path.sep)) return;
  const digest = keptElsewhere(archivePath);
  if (digest === null) return;
  const dir = privateDir(originalsDir());
  const file = path.join(dir, `${digest}.zst`);
  if (!fs.existsSync(file)) {
    const running = fetching.get(digest) ?? fetchTo(file, digest).finally(() => fetching.delete(digest));
    fetching.set(digest, running);
    await running.catch((error: unknown) => {
      const why = messageOf(error instanceof Error && error.cause instanceof Error ? error.cause : error);
      throw new Error(`This conversation is kept on another computer, which cannot be reached now (${why}). Search goes on without it: ${archivePath}`);
    });
  }
  // The ones that are read stay. And as the oldest file there is, it is never taken for newer than a plain one next to the link.
  fs.utimesSync(file, new Date(), 0);
  makeRoom(dir, file);
}
