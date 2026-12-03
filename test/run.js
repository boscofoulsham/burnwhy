// Portable test runner: lists the test files itself rather than relying on the shell or node to
// expand globs (Windows shells do not).
// Every test process gets its own temp folder (TMPDIR/TMP/TEMP), which is removed afterwards, so a
// run leaves nothing behind even if a test fails or is interrupted before its own cleanup runs.
import { readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const list = (d) => readdirSync(d).filter((f) => f.endsWith('.test.js')).sort().map((f) => join(d, f));
// test/review/ holds the independent review's adversarial tests; they are part of the suite
const files = [...list(dir), ...list(join(dir, 'review'))];
const tmp = mkdtempSync(join(tmpdir(), 'burnwhy-test-'));
const cleanup = () => rmSync(tmp, { recursive: true, force: true });
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    cleanup();
    process.exit(130);
  });
}
let status = 1;
try {
  const r = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit', env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp } });
  status = r.status ?? 1;
} finally {
  cleanup();
}
process.exit(status);
