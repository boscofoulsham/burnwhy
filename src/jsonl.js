// Streaming JSONL reader. Session files can be hundreds of MB, so we never read a whole file
// into memory: lines are parsed one at a time and handed to a callback.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

/**
 * Calls onObject(obj, lineNo) for every line that parses as a JSON object.
 * Blank lines are skipped; lines that fail to parse (a half-written last line while the agent
 * is still running, or corruption) are counted and skipped, never fatal.
 * Handles CRLF line endings (readline strips \r\n).
 * @returns {Promise<{lines:number, bad:number}>}
 */
export async function readJsonl(path, onObject) {
  const stream = createReadStream(path, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let lines = 0;
  let bad = 0;
  try {
    for await (const raw of rl) {
      lines++;
      const line = raw.trim();
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        bad++;
        continue;
      }
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) onObject(obj, lines);
      else bad++;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return { lines, bad };
}

/** Reads only the first non-empty line of a file (cheap peek for session headers). */
export async function readFirstObject(path) {
  const stream = createReadStream(path, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const raw of rl) {
      const line = raw.trim();
      if (!line) continue;
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    }
    return null;
  } finally {
    rl.close();
    stream.destroy();
  }
}
