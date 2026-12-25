/**
 * Demo seed for the ITEMS engine (CONTRACT §6). Builds a small, HONEST archive.org-shaped
 * instance so `/`, `/search`, `/details/{id}`, `/details/@{handle}` and `/advancedsearch.php`
 * all show real data on a fresh install:
 *
 *   • a NESTED collection tree — collections ARE items (mediatype=collection); membership is the
 *     multivalued `collection` metadata key (CONTRACT §6.1). A sub-collection is just a
 *     `mediatype:collection` item that itself carries `collection: <parent>`, so the parent's
 *     member grid lists its sub-collections (collections-of-collections):
 *
 *       softwarelibrary (Software Library)
 *         ├─ vintagesoftware (Vintage Software)        collection: softwarelibrary
 *         │    ├─ demo-sw-guessing-game                collection: vintagesoftware
 *         │    └─ demo-sw-maze-generator               collection: vintagesoftware
 *         └─ internetarcade (Internet Arcade)          collection: softwarelibrary
 *              └─ demo-sw-paddle-bounce                collection: internetarcade
 *       audio (Audio)
 *         └─ netlabels (Netlabels & Open Music)        collection: audio
 *              └─ demo-audio-sine-suite                collection: netlabels  (REAL playable audio)
 *       texts (Texts)
 *         ├─ demo-texts-the-time-machine               collection: texts
 *         └─ demo-texts-alices-adventures              collection: texts
 *       images (Community Images)
 *         └─ demo-image-blue-marble                    collection: images
 *
 *   • a REAL, browser-playable AUDIO item: `demo-audio-sine-suite` has three separate 16-bit PCM
 *     WAV tracks (synthesized sine tones, no external tool needed), so the item page's playlist
 *     player advances track→track and `GET /download/{id}/{file}` streams `audio/wav`.
 *
 *   • a demo USER (`@demo`) stamped as `createdById` on the content items, so profile pages
 *     (`/details/@demo`), the Uploads grid, and "Uploaded by …" links have real data; plus small,
 *     honest engagement stats (view/favorite/download counters + a Favorite and a few
 *     DownloadEvent rows) so the stats UI shows real numbers, not all zeros.
 *
 * Run (inside the project's dev container, against the LIVE dev DB + blob dir — load the dev env file the
 * running API uses, so the seeded bytes land in the SAME IA_BLOB_DIR it reads):
 *   set -a; . ./.env; set +a; \
 *     pnpm --filter @ia-foss/api exec tsx scripts/seed.ts
 *
 * SEED_ONLY=id1,id2 (re)creates JUST those demo items and touches nothing else — no reset of the other
 * demo items (which would drop their reviews / list memberships), no stats, no takedown. Use it to add
 * a newly introduced demo item to an existing dev database.
 *
 * Idempotent: it upserts the demo user, deletes the demo identifiers (and their files/revisions/
 * metadata/favorites/download-events) first, then recreates them — safe to re-run without piling
 * up duplicate revisions or stat rows. Blob bytes are content-addressed, so re-sealing is a no-op.
 */
import { Readable } from 'node:stream';
import { crc32, deflateRawSync } from 'node:zlib';
import { getPrisma } from '@ia-foss/db';
import { PrismaItemRepository } from '../src/repo/prisma.js';
import { createBlobStore } from '../src/storage/blobStore.js';
import type { MediaType, MetadataMap } from '@ia-foss/core';

const prisma = getPrisma();
const repo = new PrismaItemRepository(prisma);
const blobStore = createBlobStore();

const PUBLICDATE = '2026-11-12 00:00:00';

// ---------------------------------------------------------------------------
// File payloads — honest, tiny, real bytes (no dot-padded placeholders).
// ---------------------------------------------------------------------------

const utf8 = (s: string): Buffer => Buffer.from(s, 'utf8');

/**
 * A valid mono 16-bit PCM WAV of a sine tone — a canonical 44-byte RIFF/WAVE header followed by
 * the samples. Browsers play this natively (`audio/wav`), so no ffmpeg/codec is needed. A short
 * 10 ms fade in/out avoids the click at the tone's edges.
 */
function makeSineWav(freqHz: number, seconds: number, sampleRate = 22050): Buffer {
  const channels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const numSamples = Math.floor(seconds * sampleRate);
  const dataSize = numSamples * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4); // chunk size = header remainder + data
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // audioFormat = 1 (PCM)
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28); // byte rate
  buf.writeUInt16LE(channels * bytesPerSample, 32); // block align
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  const amplitude = 0.3 * 32767;
  const fade = Math.floor(sampleRate * 0.01); // 10 ms
  for (let i = 0; i < numSamples; i++) {
    let env = 1;
    if (i < fade) env = i / fade;
    else if (i > numSamples - fade) env = (numSamples - i) / fade;
    const sample = Math.round(amplitude * env * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
    buf.writeInt16LE(sample, 44 + i * bytesPerSample);
  }
  return buf;
}

// A real (if stylized) SVG so the image item's inline viewer actually renders something — an
// illustrated "blue marble", not the NASA photograph. SVG is text, needs no image toolchain,
// and is served as image/svg+xml, which <img> renders.
/** A simple titled plate (sun over a horizon) at a given size — distinct shapes for the carousel. */
function plateSvg(label: string, w: number, h: number, light: string, dark: string): Buffer {
  const r = Math.round(Math.min(w, h) * 0.18);
  return utf8(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${label}">
  <defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${dark}"/><stop offset="100%" stop-color="${light}"/></linearGradient></defs>
  <rect width="${w}" height="${h}" fill="url(#sky)"/>
  <circle cx="${Math.round(w / 2)}" cy="${Math.round(h * 0.62)}" r="${r}" fill="${light}" stroke="#fff" stroke-opacity="0.6" stroke-width="2"/>
  <rect y="${Math.round(h * 0.7)}" width="${w}" height="${Math.round(h * 0.3)}" fill="${dark}" opacity="0.82"/>
  <text x="${Math.round(w / 2)}" y="${Math.round(h * 0.9)}" text-anchor="middle" font-family="sans-serif" font-size="${Math.max(12, Math.round(Math.min(w, h) * 0.09))}" fill="#fff">${label}</text>
</svg>
`,
  );
}

const blueMarbleSvg = utf8(
  `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640" viewBox="0 0 640 640" role="img" aria-label="Stylized Blue Marble">
  <defs>
    <radialGradient id="space" cx="50%" cy="50%" r="75%">
      <stop offset="0%" stop-color="#0b1026"/><stop offset="100%" stop-color="#000"/>
    </radialGradient>
    <radialGradient id="ocean" cx="38%" cy="32%" r="72%">
      <stop offset="0%" stop-color="#9fd3ff"/><stop offset="45%" stop-color="#2f7fd6"/><stop offset="100%" stop-color="#0a2f66"/>
    </radialGradient>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="78%" stop-color="#8fc2ff" stop-opacity="0"/><stop offset="100%" stop-color="#8fc2ff" stop-opacity="0.55"/>
    </radialGradient>
  </defs>
  <rect width="640" height="640" fill="url(#space)"/>
  <circle cx="320" cy="320" r="252" fill="url(#glow)"/>
  <circle cx="320" cy="320" r="236" fill="url(#ocean)"/>
  <g fill="#3f9b57" opacity="0.92">
    <path d="M196 196c42-24 96-20 120 8 20 24 2 52-28 66-36 16-44 44-78 44-30 0-56-30-50-66 4-26 14-40 36-52z"/>
    <path d="M360 150c40 6 74 34 70 66-4 28-36 30-54 54-16 22-10 54-40 62-26 6-40-22-34-50 8-40 18-66 42-92 4-4 4-30 16-40z"/>
    <path d="M300 372c34-10 70 2 86 30 14 24-2 52-30 64-34 14-40 48-74 44-30-4-44-40-32-72 10-28 22-56 50-66z"/>
  </g>
  <circle cx="320" cy="320" r="236" fill="none" stroke="#0a2f66" stroke-opacity="0.5" stroke-width="2"/>
</svg>
`,
);

const guessingGameBas = utf8(
  `10 REM NUMBER GUESSING GAME — IA-FOSS demo software (public domain / CC0)
20 N = INT(RND(1) * 100) + 1
30 PRINT "I'M THINKING OF A NUMBER BETWEEN 1 AND 100."
40 T = 0
50 INPUT "YOUR GUESS"; G
60 T = T + 1
70 IF G < N THEN PRINT "TOO LOW." : GOTO 50
80 IF G > N THEN PRINT "TOO HIGH." : GOTO 50
90 PRINT "CORRECT! YOU GOT IT IN"; T; "GUESSES."
100 END
`,
);

const mazeGeneratorPy = utf8(
  `#!/usr/bin/env python3
"""ASCII maze generator — IA-FOSS demo software (public domain / CC0).

Carves a perfect maze with a randomized depth-first search and prints it with box-drawing
characters. No dependencies; runs on any Python 3.
"""
import random


def generate(width=15, height=9):
    grid = [["#"] * (2 * width + 1) for _ in range(2 * height + 1)]
    stack = [(0, 0)]
    seen = {(0, 0)}
    while stack:
        x, y = stack[-1]
        grid[2 * y + 1][2 * x + 1] = " "
        nbrs = [(x + dx, y + dy) for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1))
                if 0 <= x + dx < width and 0 <= y + dy < height and (x + dx, y + dy) not in seen]
        if not nbrs:
            stack.pop()
            continue
        nx, ny = random.choice(nbrs)
        grid[y + ny + 1][x + nx + 1] = " "
        seen.add((nx, ny))
        stack.append((nx, ny))
    return "\\n".join("".join(row) for row in grid)


if __name__ == "__main__":
    print(generate())
`,
);

const paddleBounceJs = utf8(
  `// Paddle Bounce — IA-FOSS demo software (public domain / CC0). A tiny Pong-flavoured tribute,
// not the arcade original: a ball bounces between two walls and you nudge a paddle to keep it in.
const W = 40, H = 12;
let ballX = 20, ballY = 6, vx = 1, vy = 1, paddle = 5;
function step(input) {
  if (input === 'up') paddle = Math.max(1, paddle - 1);
  if (input === 'down') paddle = Math.min(H - 2, paddle + 1);
  ballX += vx; ballY += vy;
  if (ballY <= 0 || ballY >= H - 1) vy = -vy;
  if (ballX >= W - 1) vx = -vx;
  if (ballX <= 1) return Math.abs(ballY - paddle) <= 1 ? (vx = -vx, 'bounce') : 'miss';
  return 'play';
}
module.exports = { step };
`,
);

const readme = (title: string, body: string): Buffer =>
  utf8(`${title}\n${'='.repeat(title.length)}\n\n${body}\n\nSeeded by the IA-FOSS demo seed. Content is original and released under CC0 / public domain.\n`);

const timeMachineTxt = utf8(
  `The Time Machine (1895), by H. G. Wells — public domain.

[Opening excerpt]

The Time Traveller (for so it will be convenient to speak of him) was expounding a recondite
matter to us. His pale grey eyes shone and twinkled, and his usually pale face was flushed and
animated. The fire burnt brightly, and the soft radiance of the incandescent lights in the lilies
of silver caught the bubbles that flashed and passed in our glasses.

— Full public-domain text available from Project Gutenberg. This is a short excerpt seeded for the
IA-FOSS demo instance.
`,
);

const aliceTxt = utf8(
  `Alice's Adventures in Wonderland (1865), by Lewis Carroll — public domain.

[Opening excerpt]

Alice was beginning to get very tired of sitting by her sister on the bank, and of having nothing
to do: once or twice she had peeped into the book her sister was reading, but it had no pictures or
conversations in it, "and what is the use of a book," thought Alice, "without pictures or
conversations?"

— Full public-domain text available from Project Gutenberg. This is a short excerpt seeded for the
IA-FOSS demo instance.
`,
);

/**
 * A VALID multi-page PDF, hand-written byte-for-byte (no PDF library — honest demo bytes, no new
 * deps). It is a classic PDF 1.4 file: a Catalog → a Pages tree → eight Page objects, each with its
 * own Contents stream that draws wrapped text with the base-14 `Helvetica` Type1 font and a
 * "Page N of M" footer, `MediaBox [0 0 612 792]` (US Letter). The cross-reference table carries the
 * real byte offset of every object and the trailer points `startxref` at it, so pdf.js (and any
 * conformant reader) parses it. Content is a public-domain excerpt of *Alice's Adventures in
 * Wonderland*, Chapter I — one screenful of text per page — so the in-browser reader has real,
 * multi-page content to page/zoom/thumbnail through.
 */
const ALICE_PARAS: string[] = [
  "Alice was beginning to get very tired of sitting by her sister on the bank, and of having nothing to do: once or twice she had peeped into the book her sister was reading, but it had no pictures or conversations in it, 'and what is the use of a book,' thought Alice 'without pictures or conversations?'",
  'So she was considering in her own mind (as well as she could, for the hot day made her feel very sleepy and stupid), whether the pleasure of making a daisy-chain would be worth the trouble of getting up and picking the daisies, when suddenly a White Rabbit with pink eyes ran close by her.',
  "There was nothing so very remarkable in that; nor did Alice think it so very much out of the way to hear the Rabbit say to itself, 'Oh dear! Oh dear! I shall be late!' (when she thought it over afterwards, it occurred to her that she ought to have wondered at this, but at the time it all seemed quite natural); but when the Rabbit actually took a watch out of its waistcoat-pocket, and looked at it, and then hurried on, Alice started to her feet, for it flashed across her mind that she had never before seen a rabbit with either a waistcoat-pocket, or a watch to take out of it, and burning with curiosity, she ran across the field after it, and fortunately was just in time to see it pop down a large rabbit-hole under the hedge.",
  'In another moment down went Alice after it, never once considering how in the world she was to get out again.',
  'The rabbit-hole went straight on like a tunnel for some way, and then dipped suddenly down, so suddenly that Alice had not a moment to think about stopping herself before she found herself falling down a very deep well.',
  "Either the well was very deep, or she fell very slowly, for she had plenty of time as she went down to look about her and to wonder what was going to happen next. First, she tried to look down and make out what she was coming to, but it was too dark to see anything; then she looked at the sides of the well, and noticed that they were filled with cupboards and book-shelves; here and there she saw maps and pictures hung upon pegs. She took down a jar from one of the shelves as she passed; it was labelled 'ORANGE MARMALADE', but to her great disappointment it was empty: she did not like to drop the jar for fear of killing somebody, so managed to put it into one of the cupboards as she fell past it.",
  "'Well!' thought Alice to herself, 'after such a fall as this, I shall think nothing of tumbling down stairs! How brave they'll all think me at home! Why, I wouldn't say anything about it, even if I fell off the top of the house!' (Which was very likely true.)",
  "Down, down, down. Would the fall never come to an end? 'I wonder how many miles I've fallen by this time?' she said aloud. 'I must be getting somewhere near the centre of the earth. Let me see: that would be four thousand miles down, I think--'",
  "'--yes, that's about the right distance--but then I wonder what Latitude or Longitude I've got to?' (Alice had no idea what Latitude was, or Longitude either, but thought they were nice grand words to say.)",
  "Presently she began again. 'I wonder if I shall fall right through the earth! How funny it'll seem to come out among the people that walk with their heads downward! The Antipathies, I think--' (she was rather glad there WAS no one listening, this time, as it didn't sound at all the right word) '--but I shall have to ask them what the name of the country is, you know. Please, Ma'am, is this New Zealand or Australia?' (and she tried to curtsey as she spoke--fancy curtseying as you're falling through the air! Do you think you could manage it?)",
  "'And what an ignorant little girl she'll think me for asking! No, it'll never do to ask: perhaps I shall see it written up somewhere.'",
  "Down, down, down. There was nothing else to do, so Alice soon began talking again. 'Dinah'll miss me very much to-night, I should think!' (Dinah was the cat.) 'I hope they'll remember her saucer of milk at tea-time. Dinah my dear! I wish you were down here with me! There are no mice in the air, I'm afraid, but you might catch a bat, and that's very like a mouse, you know. But do cats eat bats, I wonder?' And here Alice began to get rather sleepy, and went on saying to herself, in a dreamy sort of way, 'Do cats eat bats? Do cats eat bats?' and sometimes, 'Do bats eat cats?' for, you see, as she couldn't answer either question, it didn't much matter which way she put it.",
  "She felt that she was dozing off, and had just begun to dream that she was walking hand in hand with Dinah, and saying to her very earnestly, 'Now, Dinah, tell me the truth: did you ever eat a bat?' when suddenly, thump! thump! down she came upon a heap of sticks and dry leaves, and the fall was over.",
  "Alice was not a bit hurt, and she jumped up on to her feet in a moment: she looked up, but it was all dark overhead; before her was another long passage, and the White Rabbit was still in sight, hurrying down it. There was not a moment to be lost: away went Alice like the wind, and was just in time to hear it say, as it turned a corner, 'Oh my ears and whiskers, how late it's getting!' She was close behind it when she turned the corner, but the Rabbit was no longer to be seen: she found herself in a long, low hall, which was lit up by a row of lamps hanging from the roof.",
  'There were doors all round the hall, but they were all locked; and when Alice had been all the way down one side and up the other, trying every door, she walked sadly down the middle, wondering how she was ever to get out again.',
  "Suddenly she came upon a little three-legged table, all made of solid glass; there was nothing on it except a tiny golden key, and Alice's first thought was that it might belong to one of the doors of the hall; but, alas! either the locks were too large, or the key was too small, but at any rate it would not open any of them. However, on the second time round, she came upon a low curtain she had not noticed before, and behind it was a little door about fifteen inches high: she tried the little golden key in the lock, and to her great delight it fitted!",
];

/** Greedy word-wrap a paragraph to at most `width` characters per line. */
function wrapText(text: string, width: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    if (line === '') line = w;
    else if (`${line} ${w}`.length <= width) line += ` ${w}`;
    else {
      lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** Escape a text run for a PDF literal string: backslash and the two parens. */
function pdfEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/** Build ONE page's content stream (text + footer). The title is drawn on page 1 only. */
function pdfPageContent(lines: string[], pageNo: number, total: number, title?: string): string {
  let c = '';
  let top = 740;
  if (title) {
    c += `BT\n/F1 20 Tf\n72 760 Td\n(${pdfEscape(title)}) Tj\nET\n`;
    top = 722;
  }
  c += `BT\n/F1 12 Tf\n16 TL\n72 ${top} Td\n`;
  for (const line of lines) c += `(${pdfEscape(line)}) Tj\nT*\n`;
  c += 'ET\n';
  c += `BT\n/F1 10 Tf\n72 36 Td\n(Page ${pageNo} of ${total}) Tj\nET\n`;
  return c;
}

function makeSamplePdf(): Buffer {
  // Wrap every paragraph, separating paragraphs with a blank line, then paginate to 8 pages
  // (111 wrapped+blank lines / 15 per page = 8). ~72 chars keeps each line within the 468pt text
  // column (612pt page − 2×72pt margins) at 12pt Helvetica.
  const WIDTH = 72;
  const LINES_PER_PAGE = 15;
  const allLines: string[] = [];
  for (const p of ALICE_PARAS) {
    for (const l of wrapText(p, WIDTH)) allLines.push(l);
    allLines.push('');
  }
  const pageLines: string[][] = [];
  for (let i = 0; i < allLines.length; i += LINES_PER_PAGE) {
    pageLines.push(allLines.slice(i, i + LINES_PER_PAGE));
  }
  const pages = pageLines.slice(0, 8);
  const total = pages.length;

  // --- Assemble the file, recording each object's byte offset for the xref table. ---
  const chunks: Buffer[] = [];
  let offset = 0;
  const offsets: number[] = [];
  const push = (data: string | Buffer): void => {
    const b = typeof data === 'string' ? Buffer.from(data, 'latin1') : data;
    chunks.push(b);
    offset += b.length;
  };
  const startObj = (num: number): void => {
    offsets[num] = offset;
  };

  push('%PDF-1.4\n');
  push(Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])); // binary marker comment

  const pageObjNum = (i: number): number => 4 + i * 2;
  const contentObjNum = (i: number): number => 5 + i * 2;
  const lastObj = contentObjNum(total - 1);

  // 1: Catalog.
  startObj(1);
  push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  // 2: Pages tree.
  startObj(2);
  const kids = pages.map((_, i) => `${pageObjNum(i)} 0 R`).join(' ');
  push(`2 0 obj\n<< /Type /Pages /Kids [ ${kids} ] /Count ${total} >>\nendobj\n`);

  // 3: Shared Helvetica font (base-14 Type1 — no embedded font bytes needed).
  startObj(3);
  push(
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
  );

  // Page + Contents object pairs.
  for (let i = 0; i < total; i += 1) {
    const pnum = pageObjNum(i);
    const cnum = contentObjNum(i);
    startObj(pnum);
    push(
      `${pnum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
        `/Resources << /Font << /F1 3 0 R >> >> /Contents ${cnum} 0 R >>\nendobj\n`,
    );
    const content = pdfPageContent(
      pages[i]!,
      i + 1,
      total,
      i === 0 ? "Alice's Adventures in Wonderland" : undefined,
    );
    const contentBuf = Buffer.from(content, 'latin1');
    startObj(cnum);
    push(`${cnum} 0 obj\n<< /Length ${contentBuf.length} >>\nstream\n`);
    push(contentBuf);
    push('\nendstream\nendobj\n');
  }

  // Cross-reference table (20-byte entries, object 0 is the free head) + trailer.
  const xrefOffset = offset;
  let xref = `xref\n0 ${lastObj + 1}\n0000000000 65535 f\r\n`;
  for (let n = 1; n <= lastObj; n += 1) {
    xref += `${String(offsets[n] ?? 0).padStart(10, '0')} 00000 n\r\n`;
  }
  push(xref);
  push(`trailer\n<< /Size ${lastObj + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return Buffer.concat(chunks);
}

const sampleBookPdf = makeSamplePdf();

// ---------------------------------------------------------------------------
// Demo user (uploader identity for profile pages / "Uploaded by" links).
// ---------------------------------------------------------------------------

const DEMO_USER = {
  // Obviously-fake address on the reserved `.test` TLD — no real PII (CONTRACT: honest demo data).
  // It must be a valid email SHAPE: the old `demo@localhost` had no TLD and Better-Auth rejected it
  // at sign-in, so the account could never be logged into to reach the owner profile view.
  email: 'demo@demo.test',
  username: 'demo',
  name: 'IA-FOSS Demo',
  bio: 'Demo uploader for a fresh IA-FOSS instance. Seeds a small, archive.org-shaped library of public-domain and CC0 items.',
};

// A demo MODERATOR so the roles + moderation workflow (slice g) is testable on a fresh instance.
// role=moderator ⇒ this account can open the /moderation queue and uphold/reject/revert reports;
// a signed-in viewer/uploader cannot. Role ASSIGNMENT is out of scope (no admin UI), so the demo
// moderator is seeded here. CREDENTIAL: email `moderator@demo.test` (see the seed log). Password
// login goes through the normal Better-Auth email+password flow (set a password via sign-up/reset on
// the instance); the role is what makes the moderation surface reachable once signed in.
const DEMO_MODERATOR = {
  email: 'moderator@demo.test',
  username: 'moderator',
  name: 'IA-FOSS Moderator',
  bio: 'Demo moderator account (role=moderator) for exercising the moderation queue / HTTP 451 darkening.',
};

// ---------------------------------------------------------------------------
// The tree.
// ---------------------------------------------------------------------------

interface SeedFile {
  filename: string;
  format: string;
  bytes: Buffer;
}
interface SeedItem {
  identifier: string;
  mediatype: MediaType;
  metadata: MetadataMap;
  files: SeedFile[];
  /** Stamp the demo user as createdById (content items only; collections stay unowned). */
  owned?: boolean;
}

const COLLECTIONS: SeedItem[] = [
  {
    identifier: 'softwarelibrary',
    mediatype: 'collection',
    metadata: {
      title: ['Software Library'],
      description: [
        'Historical and demonstration software. A top-level collection whose members are themselves collections (Vintage Software, Internet Arcade).',
      ],
      'collection-type': ['hierarchy'],
      publicdate: [PUBLICDATE],
    },
    files: [],
  },
  {
    identifier: 'vintagesoftware',
    mediatype: 'collection',
    metadata: {
      title: ['Vintage Software'],
      description: ['Small, self-contained vintage-style programs and listings.'],
      collection: ['softwarelibrary'],
      publicdate: [PUBLICDATE],
    },
    files: [],
  },
  {
    identifier: 'internetarcade',
    mediatype: 'collection',
    metadata: {
      title: ['Internet Arcade'],
      description: ['Playable arcade-style demos.'],
      collection: ['softwarelibrary'],
      publicdate: [PUBLICDATE],
    },
    files: [],
  },
  {
    identifier: 'audio',
    mediatype: 'collection',
    metadata: {
      title: ['Audio'],
      description: ['Sound recordings and music. Its sub-collections group audio by source.'],
      'collection-type': ['hierarchy'],
      publicdate: [PUBLICDATE],
    },
    files: [],
  },
  {
    identifier: 'netlabels',
    mediatype: 'collection',
    metadata: {
      title: ['Netlabels & Open Music'],
      description: ['Original, openly-licensed music and sound released directly to the public.'],
      collection: ['audio'],
      publicdate: [PUBLICDATE],
    },
    files: [],
  },
  {
    identifier: 'texts',
    mediatype: 'collection',
    metadata: {
      title: ['Texts'],
      description: ['Books and documents, including public-domain literature.'],
      'collection-type': ['hierarchy'],
      publicdate: [PUBLICDATE],
    },
    files: [],
  },
  {
    identifier: 'images',
    mediatype: 'collection',
    metadata: {
      title: ['Community Images'],
      description: ['Illustrations and photographs contributed to the archive.'],
      'collection-type': ['hierarchy'],
      publicdate: [PUBLICDATE],
    },
    files: [],
  },
];

/** A small real ZIP (deflated members), so the "View Contents" page has something to open. */
function zipOf(members: { name: string; bytes: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const m of members) {
    const name = Buffer.from(m.name, 'utf8');
    const data = deflateRawSync(m.bytes);
    const crc = crc32(m.bytes);
    const head = (sig: number, fixed: number): Buffer => {
      const b = Buffer.alloc(fixed);
      b.writeUInt32LE(sig, 0);
      return b;
    };
    const local = head(0x04034b50, 30);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0x6000, 10); // 12:00:00
    local.writeUInt16LE(((2026 - 1980) << 9) | (1 << 5) | 1, 12); // 2026-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(m.bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = head(0x02014b50, 46);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    local.copy(central, 8, 6, 30); // flags … name length share one layout
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const CONTENT: SeedItem[] = [
  // --- Software ---
  {
    identifier: 'demo-sw-basic-bundle',
    mediatype: 'software',
    owned: true,
    metadata: {
      title: ['BASIC and Python Listings (ZIP bundle)'],
      creator: ['IA-FOSS Demo'],
      subject: ['software', 'basic', 'python', 'zip'],
      description: ['The demo listings packed in one ZIP — open it with “View Contents”.'],
      collection: ['vintagesoftware'],
      language: ['eng'],
      licenseurl: ['https://creativecommons.org/publicdomain/zero/1.0/'],
      publicdate: [PUBLICDATE],
    },
    files: [
      {
        filename: 'listings.zip',
        format: 'ZIP',
        bytes: zipOf([
          { name: 'readme.txt', bytes: readme('Listings bundle', 'Two small programs.') },
          { name: 'basic/guess.bas', bytes: guessingGameBas },
          { name: 'python/maze.py', bytes: mazeGeneratorPy },
        ]),
      },
    ],
  },
  {
    identifier: 'demo-sw-guessing-game',
    mediatype: 'software',
    owned: true,
    metadata: {
      title: ['Number Guessing Game (BASIC)'],
      creator: ['IA-FOSS Demo'],
      subject: ['software', 'basic', 'games'],
      description: ['A tiny BASIC listing: guess the computer’s number between 1 and 100.'],
      collection: ['vintagesoftware'],
      language: ['eng'],
      licenseurl: ['https://creativecommons.org/publicdomain/zero/1.0/'],
      downloads: ['214'],
      publicdate: [PUBLICDATE],
    },
    files: [
      { filename: 'guess.bas', format: 'BASIC source', bytes: guessingGameBas },
      {
        filename: 'readme.txt',
        format: 'Text',
        bytes: readme('Number Guessing Game', 'Run guess.bas in any BASIC interpreter.'),
      },
    ],
  },
  {
    identifier: 'demo-sw-maze-generator',
    mediatype: 'software',
    owned: true,
    metadata: {
      title: ['ASCII Maze Generator'],
      creator: ['IA-FOSS Demo'],
      subject: ['software', 'python', 'mazes'],
      description: ['A dependency-free Python 3 script that carves and prints a random ASCII maze.'],
      collection: ['vintagesoftware'],
      language: ['eng'],
      licenseurl: ['https://creativecommons.org/publicdomain/zero/1.0/'],
      downloads: ['97'],
      publicdate: [PUBLICDATE],
    },
    files: [
      { filename: 'maze.py', format: 'Python source', bytes: mazeGeneratorPy },
      {
        filename: 'readme.txt',
        format: 'Text',
        bytes: readme('ASCII Maze Generator', 'Run: python3 maze.py'),
      },
    ],
  },
  {
    identifier: 'demo-sw-paddle-bounce',
    mediatype: 'software',
    owned: true,
    metadata: {
      title: ['Paddle Bounce (Pong Tribute)'],
      creator: ['IA-FOSS Demo'],
      subject: ['software', 'games', 'arcade'],
      description: ['A tiny original Pong-flavoured tribute in JavaScript — bounce the ball off your paddle.'],
      collection: ['internetarcade'],
      language: ['eng'],
      licenseurl: ['https://creativecommons.org/publicdomain/zero/1.0/'],
      downloads: ['331'],
      publicdate: [PUBLICDATE],
    },
    files: [
      { filename: 'paddle.js', format: 'JavaScript source', bytes: paddleBounceJs },
      {
        filename: 'readme.txt',
        format: 'Text',
        bytes: readme('Paddle Bounce', 'require("./paddle.js").step(input) advances one frame.'),
      },
    ],
  },

  // --- Audio (the REAL playable item) ---
  {
    identifier: 'demo-audio-sine-suite',
    mediatype: 'audio',
    owned: true,
    metadata: {
      title: ['Sine Tone Suite (Demo Audio)'],
      creator: ['IA-FOSS Demo'],
      subject: ['audio', 'test tones', 'demo', 'cc0'],
      description: [
        'Three short synthesized sine tones (A, C and E), provided as separate WAV tracks so the item page’s playlist player advances from one to the next. Released CC0. Generated at seed time — honest demo audio, not a field recording.',
      ],
      collection: ['netlabels'],
      language: ['zxx'],
      licenseurl: ['https://creativecommons.org/publicdomain/zero/1.0/'],
      downloads: ['58'],
      publicdate: [PUBLICDATE],
    },
    files: [
      { filename: '01_Tone_in_A_440Hz.wav', format: 'WAVE', bytes: makeSineWav(440.0, 2.5) },
      { filename: '02_Tone_in_C_523Hz.wav', format: 'WAVE', bytes: makeSineWav(523.25, 2.5) },
      { filename: '03_Tone_in_E_659Hz.wav', format: 'WAVE', bytes: makeSineWav(659.25, 2.5) },
    ],
  },

  // --- Audio album: 20 short tracks + cover art (exercises the player's 16-per-page track list,
  //     its paging arrows/dots, and the cover pane beside the player) ---
  {
    identifier: 'demo-audio-chromatic-album',
    mediatype: 'audio',
    owned: true,
    metadata: {
      title: ['Chromatic Steps (Demo Album)'],
      creator: ['IA-FOSS Demo'],
      subject: ['audio', 'test tones', 'demo', 'cc0'],
      description: [
        'Twenty one-second sine tones climbing a chromatic scale from A3, with a cover image — a long enough playlist to page (16 tracks per page) and an album cover for the player. Generated at seed time; released CC0.',
      ],
      collection: ['netlabels'],
      language: ['zxx'],
      licenseurl: ['https://creativecommons.org/publicdomain/zero/1.0/'],
      publicdate: [PUBLICDATE],
    },
    files: [
      { filename: 'cover.svg', format: 'SVG', bytes: plateSvg('Chromatic Steps', 600, 600, '#7ad7c4', '#102a43') },
      ...Array.from({ length: 20 }, (_, i) => {
        const names = ['A', 'A#', 'B', 'C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#'];
        const note = `${names[i % 12]}${i < 3 ? 3 : i < 15 ? 4 : 5}`;
        const nn = String(i + 1).padStart(2, '0');
        return {
          filename: `${nn}_Step_${note.replace('#', 'sharp')}.wav`,
          format: 'WAVE',
          bytes: makeSineWav(220 * 2 ** (i / 12), 1),
        };
      }),
    ],
  },

  // --- Texts ---
  {
    identifier: 'demo-texts-the-time-machine',
    mediatype: 'texts',
    owned: true,
    metadata: {
      title: ['The Time Machine'],
      creator: ['H. G. Wells'],
      subject: ['science fiction', 'time travel', 'fiction'],
      description: ['An 1895 scientific romance; a Victorian scientist travels to the year 802,701.'],
      language: ['eng'],
      date: ['1895'],
      collection: ['texts'],
      downloads: ['1284'],
      publicdate: [PUBLICDATE],
    },
    files: [{ filename: 'the-time-machine.txt', format: 'Text', bytes: timeMachineTxt }],
  },
  {
    identifier: 'demo-texts-alices-adventures',
    mediatype: 'texts',
    owned: true,
    metadata: {
      title: ["Alice's Adventures in Wonderland"],
      creator: ['Lewis Carroll'],
      subject: ['fiction', 'fantasy', "children's literature"],
      description: ['The 1865 classic; Alice follows a White Rabbit down a hole into Wonderland.'],
      language: ['eng'],
      date: ['1865'],
      collection: ['texts'],
      downloads: ['2041'],
      publicdate: [PUBLICDATE],
    },
    files: [{ filename: 'alices-adventures-in-wonderland.txt', format: 'Text', bytes: aliceTxt }],
  },
  {
    // A real multi-page PDF so the in-browser document reader (pdf.js) can be exercised end to end.
    // The bytes are hand-written at seed time (makeSamplePdf) — honest, valid, no new deps.
    identifier: 'demo-texts-pdf-sample',
    mediatype: 'texts',
    owned: true,
    metadata: {
      title: ['Alice in Wonderland (PDF Sample)'],
      creator: ['Lewis Carroll'],
      subject: ['fiction', 'fantasy', 'pdf', 'book reader'],
      description: [
        "A multi-page PDF excerpt of Alice's Adventures in Wonderland (Chapter I), generated at seed time so the in-browser document reader (pdf.js) renders real, paged content — page/zoom/thumbnail/fullscreen all have something to show. Released into the public domain.",
      ],
      language: ['eng'],
      date: ['1865'],
      collection: ['texts'],
      downloads: ['73'],
      publicdate: [PUBLICDATE],
    },
    files: [{ filename: 'sample-book.pdf', format: 'PDF', bytes: sampleBookPdf }],
  },

  // --- Image ---
  {
    identifier: 'demo-image-blue-marble',
    mediatype: 'image',
    owned: true,
    metadata: {
      title: ['The Blue Marble'],
      creator: ['NASA / Apollo 17 crew'],
      subject: ['earth', 'photography', 'space'],
      description: [
        'A stylized illustration of the fully illuminated Earth, after the 1972 Apollo 17 photograph.',
      ],
      date: ['1972-12-07'],
      collection: ['images'],
      downloads: ['5309'],
      publicdate: [PUBLICDATE],
    },
    files: [{ filename: 'blue-marble.svg', format: 'SVG', bytes: blueMarbleSvg }],
  },

  // --- Image (several pictures → the theater carousel: arrows + "1 / N") ---
  {
    identifier: 'demo-image-orbit-gallery',
    mediatype: 'image',
    owned: true,
    metadata: {
      title: ['Orbit Gallery (Demo Images)'],
      creator: ['IA-FOSS Demo'],
      subject: ['space', 'illustration', 'demo', 'cc0'],
      description: [
        'Five small illustrated plates in different shapes (square, wide, tall), generated at seed time so the item page’s image carousel has several pictures of differing aspect ratios to step through. Released CC0.',
      ],
      collection: ['images'],
      licenseurl: ['https://creativecommons.org/publicdomain/zero/1.0/'],
      publicdate: [PUBLICDATE],
    },
    files: [
      { filename: '01-dawn.svg', format: 'SVG', bytes: plateSvg('Dawn', 960, 540, '#ff9e6b', '#2b1a4f') },
      { filename: '02-noon.svg', format: 'SVG', bytes: plateSvg('Noon', 640, 640, '#8fd3ff', '#0a3a7a') },
      { filename: '03-dusk.svg', format: 'SVG', bytes: plateSvg('Dusk', 480, 800, '#f76d8e', '#1b1033') },
      { filename: '04-midnight.svg', format: 'SVG', bytes: plateSvg('Midnight', 1200, 400, '#6f7bd9', '#03040c') },
      { filename: '05-icon.svg', format: 'SVG', bytes: plateSvg('Icon', 160, 160, '#ffe27a', '#3a2a00') },
    ],
  },

  // --- Login-gated (access-restricted-item, archive.org parity) ---
  // A public item whose file BYTES require a signed-in viewer (like archive.org's tiny-11). The
  // /details and /download pages show a sign-in wall to anonymous visitors; the ITEMS engine
  // rejects unsigned byte/ZIP requests with 403 (see routes/download.ts + compress.ts). Seeded so
  // the login wall + signed-download path can be verified end to end.
  {
    identifier: 'demo-restricted-field-recordings',
    mediatype: 'audio',
    owned: true,
    metadata: {
      title: ['Field Recordings, Vol. 1 (Members Only)'],
      creator: ['IA-FOSS Demo'],
      subject: ['audio', 'field recording', 'demo', 'restricted'],
      description: [
        'A members-only demo item: the files are available to logged-in members only. Anonymous visitors see a sign-in wall; signed-in members get signed download links. Demonstrates the access-restricted-item flow (archive.org parity).',
      ],
      collection: ['netlabels'],
      language: ['zxx'],
      'access-restricted-item': ['true'],
      downloads: ['12'],
      publicdate: [PUBLICDATE],
    },
    files: [
      { filename: 'dawn_chorus.wav', format: 'WAVE', bytes: makeSineWav(392.0, 2.5) },
      { filename: 'rain_on_tin.wav', format: 'WAVE', bytes: makeSineWav(466.16, 2.5) },
    ],
  },
];

const ITEMS: SeedItem[] = [...COLLECTIONS, ...CONTENT];

/**
 * Identifiers from earlier revisions of this seed that the current tree no longer creates. Cleared
 * on every run so an instance seeded by an older version converges on the new tree instead of
 * leaving orphaned rows (e.g. the former flat `demo-library` collection).
 */
const LEGACY_IDENTIFIERS = ['demo-library'];

// ---------------------------------------------------------------------------
// Engagement stats (honest, small). Applied after the items exist.
// ---------------------------------------------------------------------------

interface StatSpec {
  identifier: string;
  viewCount: number;
  downloadCount: number;
  /** Filenames to append DownloadEvent rows for (one row each); should sum to downloadCount. */
  downloadEvents: string[];
  /** The demo user stars this item (one Favorite row; favoriteCount set to 1). */
  favorited?: boolean;
}

const STATS: StatSpec[] = [
  {
    identifier: 'demo-texts-the-time-machine',
    viewCount: 37,
    downloadCount: 3,
    downloadEvents: ['the-time-machine.txt', 'the-time-machine.txt', 'the-time-machine.txt'],
    favorited: true,
  },
  {
    identifier: 'demo-audio-sine-suite',
    viewCount: 21,
    downloadCount: 2,
    downloadEvents: ['01_Tone_in_A_440Hz.wav', '02_Tone_in_C_523Hz.wav'],
  },
  {
    identifier: 'demo-image-blue-marble',
    viewCount: 58,
    downloadCount: 1,
    downloadEvents: ['blue-marble.svg'],
  },
];

// ---------------------------------------------------------------------------
// Seed logic.
// ---------------------------------------------------------------------------

async function upsertDemoUser(): Promise<string> {
  const user = await prisma.user.upsert({
    where: { email: DEMO_USER.email },
    update: {
      username: DEMO_USER.username,
      name: DEMO_USER.name,
      bio: DEMO_USER.bio,
      emailVerified: true,
      role: 'uploader',
    },
    create: {
      email: DEMO_USER.email,
      username: DEMO_USER.username,
      name: DEMO_USER.name,
      bio: DEMO_USER.bio,
      emailVerified: true,
      role: 'uploader',
    },
    select: { id: true },
  });
  return user.id;
}

/**
 * Seed the demo moderator — but ONLY on a self-host / dev instance, and NEVER by promoting an
 * account that already exists.
 *
 * Why the guard: `moderator@demo.test` is a published, predictable address. On a PUBLIC
 * open-registration instance an attacker could register it first; a seed that upserted role=moderator
 * would then hand them the moderation surface. So:
 *   - PUBLIC mode (IA_MODE=public) ⇒ skip entirely. A public instance grants moderator through a real
 *     admin action, not a seed.
 *   - The email already exists ⇒ leave the row UNTOUCHED (never elevate a pre-existing account). We
 *     return its id only when it is ALREADY a moderator (i.e. a prior dev seed created it), so the
 *     log can point at a usable account; otherwise null.
 *   - Absent (the normal dev case) ⇒ create it fresh with role=moderator.
 *
 * Returns the moderator user id, or null when none was seeded/usable.
 */
async function upsertDemoModerator(): Promise<string | null> {
  if (process.env.IA_MODE === 'public') {
    // eslint-disable-next-line no-console
    console.log(
      `[seed] IA_MODE=public — skipping demo moderator (${DEMO_MODERATOR.email}); ` +
        'grant moderator via an admin action, not a seed, so a pre-registered account is never elevated.',
    );
    return null;
  }
  const existing = await prisma.user.findUnique({
    where: { email: DEMO_MODERATOR.email },
    select: { id: true, role: true },
  });
  if (existing) {
    // Do NOT promote a pre-existing account — seeding must never elevate someone who registered first.
    // eslint-disable-next-line no-console
    console.log(
      `[seed] ${DEMO_MODERATOR.email} already exists (role=${existing.role}); leaving it unchanged ` +
        '(seed never promotes a pre-existing account).',
    );
    return existing.role === 'moderator' ? existing.id : null;
  }
  const user = await prisma.user.create({
    data: {
      email: DEMO_MODERATOR.email,
      username: DEMO_MODERATOR.username,
      name: DEMO_MODERATOR.name,
      bio: DEMO_MODERATOR.bio,
      emailVerified: true,
      role: 'moderator',
    },
    select: { id: true },
  });
  return user.id;
}

/**
 * Seed ONE open report so the moderation queue is non-empty on a fresh instance (the moderator can
 * immediately Uphold → darken → see HTTP 451, then Revert). Idempotent: `reset()` cascades the demo
 * items' takedowns, so a re-run never piles up duplicates. The report targets a demo content item and
 * is attributed to the demo user as the reporter.
 */
async function seedDemoTakedown(reporterUserId: string): Promise<void> {
  const target = 'demo-sw-guessing-game';
  const item = await prisma.item.findUnique({ where: { identifier: target }, select: { id: true } });
  if (!item) return;
  await prisma.takedown.create({
    data: {
      itemId: item.id,
      target,
      reason: 'copyright',
      reporterEmail: DEMO_USER.email,
      actor: reporterUserId,
      status: 'open',
    },
  });
}

async function reset(identifiers: string[]): Promise<void> {
  const existing = await prisma.item.findMany({
    where: { identifier: { in: identifiers } },
    select: { id: true },
  });
  const ids = existing.map((i) => i.id);
  if (ids.length === 0) return;
  // Delete children before parents, revisions before files (so item_file.current_revision_id is
  // never left dangling), and engagement rows before the item they point at. Favorite/DownloadEvent
  // would cascade on item delete too, but deleting them explicitly keeps the reset deterministic.
  await prisma.$transaction([
    prisma.favorite.deleteMany({ where: { itemId: { in: ids } } }),
    prisma.downloadEvent.deleteMany({ where: { itemId: { in: ids } } }),
    prisma.fileRevision.deleteMany({ where: { itemId: { in: ids } } }),
    prisma.itemFile.deleteMany({ where: { itemId: { in: ids } } }),
    prisma.metadataField.deleteMany({ where: { itemId: { in: ids } } }),
    prisma.item.deleteMany({ where: { id: { in: ids } } }),
  ]);
}

async function applyStats(userId: string): Promise<void> {
  for (const s of STATS) {
    const item = await prisma.item.findUnique({
      where: { identifier: s.identifier },
      select: { id: true },
    });
    if (!item) continue;

    // Per-file download tallies derived from the events we are about to write.
    const perFile = new Map<string, number>();
    for (const f of s.downloadEvents) perFile.set(f, (perFile.get(f) ?? 0) + 1);

    await prisma.$transaction(async (tx) => {
      await tx.item.update({
        where: { id: item.id },
        data: {
          viewCount: s.viewCount,
          downloadCount: s.downloadCount,
          favoriteCount: s.favorited ? 1 : 0,
        },
      });
      for (const [filename, count] of perFile) {
        await tx.itemFile.updateMany({
          where: { itemId: item.id, filename },
          data: { downloadCount: count },
        });
      }
      for (const filename of s.downloadEvents) {
        await tx.downloadEvent.create({ data: { itemId: item.id, filename } });
      }
      if (s.favorited) {
        await tx.favorite.create({ data: { itemId: item.id, userId } });
      }
    });
  }
}

async function main(): Promise<void> {
  const userId = await upsertDemoUser();
  const only = (process.env.SEED_ONLY ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const unknown = only.filter((id) => !ITEMS.some((i) => i.identifier === id));
  if (unknown.length > 0) throw new Error(`SEED_ONLY: not a demo identifier: ${unknown.join(', ')}`);
  const items = only.length > 0 ? ITEMS.filter((i) => only.includes(i.identifier)) : ITEMS;
  const moderatorId = only.length > 0 ? null : await upsertDemoModerator();
  await reset(
    only.length > 0 ? only : [...ITEMS.map((i) => i.identifier), ...LEGACY_IDENTIFIERS],
  );

  for (const item of items) {
    await repo.ensureItem({
      identifier: item.identifier,
      mediatype: item.mediatype,
      visibility: 'public',
      metadata: item.metadata,
      ...(item.owned ? { createdById: userId } : {}),
      createIfAbsent: true,
    });
    for (const f of item.files) {
      // Seal the bytes at their content address first (idempotent by address), then record the
      // revision with the SEALED checksums/size — so the row the download route resolves (by
      // sha256) always has backing bytes in IA_BLOB_DIR.
      const sealed = await blobStore.put(Readable.from(f.bytes));
      await repo.putFileRevision({
        identifier: item.identifier,
        filename: f.filename,
        source: 'original',
        format: f.format,
        sha256: sealed.sha256,
        md5: sealed.md5,
        sha1: sealed.sha1,
        size: BigInt(sealed.size),
      });
    }
    // eslint-disable-next-line no-console
    console.log(
      `seeded ${item.identifier} (${item.mediatype}) with ${item.files.length} file(s)`,
    );
  }

  if (only.length > 0) {
    // eslint-disable-next-line no-console
    console.log(`\nSEED_ONLY: (re)created ${only.join(', ')}; everything else left untouched.`);
    return;
  }

  await applyStats(userId);
  // One open report so the moderation queue is testable immediately (uphold → 451 → revert).
  await seedDemoTakedown(userId);

  const moderatorLine = moderatorId
    ? `\nDemo moderator: @${DEMO_MODERATOR.username} <${DEMO_MODERATOR.email}> role=moderator (${moderatorId})`
    : `\nDemo moderator: not seeded (public mode, or ${DEMO_MODERATOR.email} already exists — see log above)`;
  // eslint-disable-next-line no-console
  console.log(
    `\nDemo user: @${DEMO_USER.username} (${userId})` +
      moderatorLine +
      `\nCollections: ${COLLECTIONS.map((i) => i.identifier).join(', ')}` +
      `\nContent items: ${CONTENT.map((i) => i.identifier).join(', ')}` +
      `\nApplied engagement stats to: ${STATS.map((s) => s.identifier).join(', ')}` +
      `\nSeeded 1 open takedown (target demo-sw-guessing-game) for the moderation queue.`,
  );
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    await prisma.$disconnect();
    process.exit(1);
  });
