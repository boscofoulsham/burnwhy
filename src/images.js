// Image and document blocks: their token cost, in tokens, not characters.
//
// The transcript shows an image or a PDF only as a block of base64 data. Its cost depends on its
// pixel size (or a PDF's page count), not on its characters, and the text tokenizer does not change
// it. So each block is counted in tokens here, from its pixel size when the data gives one, and kept
// out of the characters-per-token rate fit (src/attribute.js).
//
// Claude: "Claude processes images in patches instead of pixels. Each patch is a 28x28-pixel block
// of the image ... An image, therefore, costs ceil(width / 28) x ceil(height / 28) visual tokens."
// Images larger than the model's tier are scaled down, keeping their aspect ratio, to the largest
// size that fits both limits:
//   high-resolution tier, Claude 4.7 and later models: 2,576 px long edge, 4,784 visual tokens
//   standard tier, all other models:                  1,568 px long edge, 1,568 visual tokens
// (https://platform.claude.com/docs/en/build-with-claude/vision, "Resolution and token cost",
// checked 3 Dec 2026; the function below reproduces every row of that page's cost table.)
//
// PDFs: "Each page's image uses at most 1,568 visual tokens on every model", plus "1,500-3,000
// tokens" of text per page (https://platform.claude.com/docs/en/build-with-claude/pdf-support). The
// page count is not read from the data, so a document block counts as one page image (DOC_TOKENS);
// the rest of a PDF shows up as a jump in reported input and is found as a hidden step.
//
// Codex (OpenAI models): patch-based sizing, ceil(width/32) x ceil(height/32) patches after fitting
// the image in 2,048 px, within a patch budget, and a per-model multiplier (1.2 for gpt-5.2 and later
// gpt-5.x models) (https://developers.openai.com/api/docs/guides/images-vision, "Calculating costs",
// checked 3 Dec 2026). ASSUMED: every Codex model is sized like gpt-5.2 in that table (2,048 px,
// 6,144 patches, x1.2); the table differs by model and Codex does not record which applies.
//
// Where the data gives no size (not base64, cut off, or a file path in place of the data, as some
// Claude in Chrome screenshots record: https://claudeissues.com/issue/35310), an image is counted as
// a 1280x720 screenshot (ASSUMED: Playwright's default viewport, the common browser-automation
// size): 1,196 tokens on Claude (both tiers), 1,104 on Codex. It is not sized from the session
// (src/attribute.js says why); the report says when such images could be a large share of the
// input, judged at MAX_IMAGE_TOKENS each.

export const TIERS = {
  standard: { edge: 1568, max: 1568 },
  high: { edge: 2576, max: 4784 },
};
export const DOC_TOKENS = 1568;
export const DEFAULT_SIZE = [1280, 720];
const OAI = { edge: 2048, mult: 1.2 };

/** Visual tokens of a w x h image on a Claude tier ('standard' or 'high'), after any downscaling. */
export function claudeImageTokens(w, h, tier = 'standard') {
  const { edge, max } = TIERS[tier] || TIERS.standard;
  const L = Math.max(w, h), S = Math.min(w, h);
  if (!(L > 0 && S > 0)) return 0;
  const cost = (l) => {
    const s = l === L ? S : Math.max(1, Math.round((S * l) / L));
    return Math.ceil(l / 28) * Math.ceil(s / 28);
  };
  let hi = Math.min(L, edge);
  if (cost(hi) <= max) return cost(hi);
  // the cost only grows with the long edge: find the largest long edge that fits the token limit
  let lo = 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cost(mid) <= max) lo = mid;
    else hi = mid - 1;
  }
  return cost(lo);
}

/** Input tokens of a w x h image on a Codex (OpenAI) model, sized like gpt-5.2 (see above). */
export function codexImageTokens(w, h) {
  if (!(w > 0 && h > 0)) return 0;
  const fit = Math.min(1, OAI.edge / Math.max(w, h));
  if (fit < 1) {
    w = Math.max(1, Math.floor(w * fit));
    h = Math.max(1, Math.floor(h * fit));
  }
  // the 6,144-patch budget is never reached: 2,048 x 2,048 px is 4,096 patches
  return Math.ceil(Math.ceil(w / 32) * Math.ceil(h / 32) * OAI.mult);
}

// Base64 needed to see the header: PNG, GIF and WebP give their size in the first 30 bytes; a JPEG
// gives it in its frame header, after any metadata segments (EXIF with a thumbnail can be ~64 kB).
const HEAD_B64 = 64;
const JPEG_B64 = 4 * 1024 * 1024;

/** Pixel size {w, h} of a base64 PNG, JPEG, GIF or WebP image, or null when it can't be read. */
export function imageSize(b64) {
  if (typeof b64 !== 'string' || b64.length < 16) return null;
  let buf = Buffer.from(b64.slice(0, HEAD_B64), 'base64');
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.toString('latin1', 12, 16) === 'IHDR') {
    return ok(buf.readUInt32BE(16), buf.readUInt32BE(20));
  }
  if (buf.length >= 10 && /^GIF8[79]a$/.test(buf.toString('latin1', 0, 6))) return ok(buf.readUInt16LE(6), buf.readUInt16LE(8));
  if (buf.length >= 30 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    const kind = buf.toString('latin1', 12, 16);
    if (kind === 'VP8 ') return ok(buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff);
    if (kind === 'VP8L') {
      const b1 = buf[22], b2 = buf[23], b3 = buf[24];
      return ok(1 + (((b1 & 0x3f) << 8) | buf[21]), 1 + (((b3 & 0xf) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)));
    }
    if (kind === 'VP8X') return ok(1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3));
    return null;
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    buf = Buffer.from(b64.slice(0, JPEG_B64 - (JPEG_B64 % 4)), 'base64');
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const m = buf[i + 1];
      if (m === 0xff) {
        i++; // fill byte
        continue;
      }
      // start-of-frame markers (not DHT C4, JPG C8 or DAC CC) carry the frame size
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return ok(buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5));
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
        i += 2; // markers with no length
        continue;
      }
      if (m === 0xd9 || m === 0xda) return null; // end of image or start of scan before any frame header
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}

function ok(w, h) {
  return w > 0 && h > 0 && w <= 65535 && h <= 65535 ? { w, h } : null;
}

/** The base64 data of an image block (Claude `source`, or a Codex `image_url` data URL), or null. */
export function imageData(block) {
  if (!block || typeof block !== 'object') return null;
  const src = block.source;
  if (src && typeof src === 'object' && src.type === 'base64' && typeof src.data === 'string') return src.data;
  const url = typeof block.image_url === 'string' ? block.image_url : block.image_url && typeof block.image_url.url === 'string' ? block.image_url.url : null;
  if (url) {
    const m = /^data:[^;,]*;base64,/.exec(url.slice(0, 100));
    if (m) return url.slice(m[0].length);
  }
  return null;
}

/** Token cost of a w x h image on each pricing scheme. */
export function imageTokens(w, h) {
  return { std: claudeImageTokens(w, h, 'standard'), high: claudeImageTokens(w, h, 'high'), oai: codexImageTokens(w, h) };
}
export const DEFAULT_IMAGE_TOKENS = imageTokens(...DEFAULT_SIZE);
// the most one image can cost on each scheme (Codex: 2,048 x 2,048 px, 64 x 64 patches x 1.2)
export const MAX_IMAGE_TOKENS = { std: TIERS.standard.max, high: TIERS.high.max, oai: codexImageTokens(OAI.edge, OAI.edge) };

/**
 * One image or document block: its token cost on each pricing scheme, or `guessed` for an image
 * whose size the data does not give (counted at DEFAULT_SIZE in src/attribute.js).
 */
export function mediaOf(block, kind = 'image') {
  if (kind === 'document') return { std: DOC_TOKENS, high: DOC_TOKENS, oai: DOC_TOKENS, guessed: false, doc: true };
  const size = imageSize(imageData(block));
  if (!size) return { std: 0, high: 0, oai: 0, guessed: true };
  return { ...imageTokens(size.w, size.h), guessed: false };
}

/**
 * Adds one block into an item's totals: n blocks, gN of them images of unknown size, oN of them
 * documents, and the tokens of the rest per scheme.
 */
export function addMedia(into, m) {
  const t = into || { n: 0, gN: 0, oN: 0, std: 0, high: 0, oai: 0 };
  t.n++;
  if (m.guessed) t.gN++;
  if (m.doc) t.oN++;
  t.std += m.std;
  t.high += m.high;
  t.oai += m.oai;
  return t;
}

/** Which scheme a request's images are priced on: 'oai' for Codex, else the Claude tier of its model. */
export function schemeOf(agent, tokenizer) {
  if (agent === 'codex') return 'oai';
  return tokenizer === 'claude-new' ? 'high' : 'std';
}

/**
 * The scheme whose MAX_IMAGE_TOKENS bounds an image of unknown size on a request (the image note).
 * A Claude model id burnwhy does not recognise (an alias such as `opus`, a gateway's own name) may
 * be on the high-resolution tier, so its bound is that tier's 4,784, not the standard 1,568: a
 * bound that is too low would keep the note quiet. Only models recognised as Sonnet 4.6 and earlier
 * are bounded at the standard tier.
 */
export function capSchemeOf(agent, tokenizer) {
  if (agent === 'codex') return 'oai';
  return tokenizer === 'claude-old' ? 'std' : 'high';
}
