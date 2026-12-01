// Portable test runner: Node 18/20 on Windows do not expand globs, so list files ourselves.
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const list = (d) => readdirSync(d).filter((f) => f.endsWith('.test.js')).sort().map((f) => join(d, f));
// test/review/ holds the independent review's adversarial tests; they are part of the suite
const files = [...list(dir), ...list(join(dir, 'review'))];
const r = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
