/**
 * Runs the file with the same path in the copy of the plugin that Claude Code has installed, with the same arguments.
 * Codex reads every byte of a plugin before each prompt to see that it is still the one that was trusted: with
 * node_modules in it that took 3 to 6 seconds. So this folder has only what Codex itself looks at, and the names that
 * the skills and commands call.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const list = path.join(os.homedir(), '.claude/plugins/installed_plugins.json');
let root;
try { root = JSON.parse(fs.readFileSync(list, 'utf8')).plugins['memory-bank@memory-bank-dev'][0].installPath; } catch { /* said below */ }
const file = path.relative(path.dirname(fileURLToPath(import.meta.url)), fs.realpathSync(process.argv[1]));
if (!root || !fs.existsSync(path.join(root, file))) {
  console.error(`memory-bank: ${file} not found in the plugin of Claude Code (${root ?? `none in ${list}`})`);
  process.exit(1);
}
const child = spawn(process.execPath, [path.join(root, file), ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, CLAUDE_PLUGIN_ROOT: root } });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
child.on('error', (error) => { console.error(`memory-bank: ${error.message}`); process.exit(1); });
child.on('exit', (code, signal) => process.exit(signal ? 128 + os.constants.signals[signal] : code));
