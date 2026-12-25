/** The plugin for Codex (codex/): what it installs is small, and leads to the copy that Claude Code has installed. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { machine, putFile } from './kit/world.js';

const REPO = path.resolve(import.meta.dirname, '..');
const CODEX = path.join(REPO, 'codex');
const filesIn = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((entry) => !entry.isDirectory()).map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name))).sort();

/** A home in which Claude Code has a plugin that says how it was called; `null`: it has none. */
function home(installed: string | null, indent = 2): string {
  const { home: dir } = machine();
  const list = { version: 2, plugins: { 'other@x': [{ installPath: '/wrong' }], ...(installed && { 'memory-bank@memory-bank-dev': [{ scope: 'user', installPath: path.join(dir, installed) }] }) } };
  putFile(path.join(dir, '.claude/plugins/installed_plugins.json'), JSON.stringify(list, null, indent));
  if (installed) {
    const said = 'console.log(JSON.stringify([process.env.CLAUDE_PLUGIN_ROOT, ...process.argv.slice(2)])); process.exitCode = 3;';
    putFile(path.join(dir, installed, 'cli/memory-bank.js'), said);
    putFile(path.join(dir, installed, 'ui/server.cjs'), said);
    putFile(path.join(dir, installed, 'cli/mcp-server-wrapper.js'), 'console.log(process.env.CLAUDE_PLUGIN_ROOT);');
    putFile(path.join(dir, installed, 'hooks/inject-context.sh'), 'echo "$CLAUDE_PLUGIN_ROOT|$MEMORY_BANK_CLIENT|${BASH_SOURCE[0]}|$(cat)"; exit 0');
  }
  return dir;
}
const run = (dir: string, command: string, args: string[], input = '') => {
  const { status, stdout, stderr } = spawnSync(command, args, { encoding: 'utf8', input, env: { PATH: process.env.PATH, HOME: dir, CLAUDE_PLUGIN_ROOT: CODEX } });
  return { status, out: stdout.trim(), err: stderr.trim() };
};
const [command, ...args] = (({ command: c, args: a }) => [c, ...a])(JSON.parse(fs.readFileSync(path.join(CODEX, '.codex-plugin/mcp.json'), 'utf8')).mcpServers.memory_bank) as string[];

it('has the skills and commands of the plugin word for word, and nothing large or linked, which Codex would read or leave out', () => {
  for (const folder of ['skills', 'commands']) {
    expect(filesIn(path.join(CODEX, folder)), `cp -R ${folder} codex/`).toEqual(filesIn(path.join(REPO, folder)));
    for (const file of filesIn(path.join(REPO, folder))) {
      expect(fs.readFileSync(path.join(CODEX, folder, file), 'utf8'), `cp -R ${folder} codex/`).toBe(fs.readFileSync(path.join(REPO, folder, file), 'utf8'));
    }
  }
  const stats = filesIn(CODEX).map((file) => fs.lstatSync(path.join(CODEX, file)));
  expect(stats.every((stat) => stat.isFile())).toBe(true);
  expect(stats.reduce((sum, { size }) => sum + size, 0)).toBeLessThan(200_000);
});

it('every program that is there passes on to the installed one of the same name', () => {
  const programs = filesIn(CODEX).filter((file) => /\.(c?js|sh)$/.test(file));
  expect(programs).toEqual(['cli/memory-bank.js', 'hooks/inject-context.sh', 'scripts/backfill-extract-worker.js', 'ui/server.cjs']);
  for (const file of programs) expect(fs.existsSync(path.join(REPO, file)), file).toBe(true);
  const dir = home('in stalled/1.2.3');
  const root = path.join(dir, 'in stalled/1.2.3');
  for (const file of ['cli/memory-bank.js', 'ui/server.cjs']) {
    expect(run(dir, 'node', [path.join(CODEX, file), 'search', 'two words'])).toEqual({ status: 3, out: JSON.stringify([root, 'search', 'two words']), err: '' });
  }
  for (const at of [dir, home('in stalled/1.2.3', 0)]) { // the list in many lines, and in one
    const there = path.join(at, 'in stalled/1.2.3');
    expect(run(at, '/bin/bash', [path.join(CODEX, 'hooks/inject-context.sh')], 'a prompt').out).toBe(`${there}|codex|${there}/hooks/inject-context.sh|a prompt`);
  }
  expect(run(dir, command, args).out).toBe(root);
});

it('says so when Claude Code has no such plugin', () => {
  const dir = home(null);
  for (const [program, ...rest] of [['node', path.join(CODEX, 'cli/memory-bank.js')], ['bash', path.join(CODEX, 'hooks/inject-context.sh')], [command, ...args]]) {
    const { status, err } = run(dir, program, rest);
    expect([status, err.includes('memory-bank:') && err.includes('installed_plugins.json')], err).toEqual([1, true]);
  }
  const gone = home('old/1.0.0');
  fs.rmSync(path.join(gone, 'old'), { recursive: true });
  for (const [program, ...rest] of [['node', path.join(CODEX, 'cli/memory-bank.js')], ['bash', path.join(CODEX, 'hooks/inject-context.sh')], [command, ...args]]) {
    const { status, err } = run(gone, program, rest);
    expect([status, err.includes('memory-bank:')], err).toEqual([1, true]);
  }
});
