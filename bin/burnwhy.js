#!/usr/bin/env node
import { main } from '../src/cli.js';

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`burnwhy: unexpected error: ${e && e.stack ? e.stack : e}\n`);
    process.exitCode = 1;
  },
);
