/**
 * Offline test: can past admin replies answer new customer messages? (retrieval part of a RAG)
 *
 * Reads an exported chat CSV (conversation_id, sender_type, sender_name, message_type,
 * message_text, created_at_th), turns each conversation into pairs of
 *   customer turn -> the admin reply that followed,
 * keeps ~20% of the conversations aside as the test set, embeds the rest as the "knowledge",
 * and for each test customer turn retrieves the most similar past customer turns.
 * A retrieval is good when the past admin reply means the same as the real reply
 * (cosine similarity of the two replies >= --threshold).
 *
 * Nothing is written to the database. Embeddings come from ONE provider, never a mix
 * (vectors from different providers are not comparable):
 *   --provider ollama (default)  local Ollama bge-m3; no shared quota is used
 *   --provider jaika             AI Jaika bge-m3. The API key and its limits (60 requests/min,
 *                                100,000 tokens/min) are SHARED with the live bot, so this script
 *                                sends batches slowly (--rpm, --tpm) and pauses when Jaika reports
 *                                few requests left.
 * Results and the embedding cache go to scratch/rag-eval/ (chat data: never commit it).
 *
 * Usage:
 *   node scripts/evalRagReplies.js <file.csv> --dry-run        # parse + pair stats only, no AI calls
 *   node scripts/evalRagReplies.js <file.csv> [options]
 *
 * Options:
 *   --dry-run            only parse the CSV and print pair statistics (no embeddings)
 *   --test-ratio 0.2     share of conversations held out as the test set
 *   --limit-test 200     evaluate at most N test pairs (0 = all)
 *   --limit-train 0      use at most N knowledge pairs (0 = all)
 *   --k 5                how many past pairs to retrieve per test message
 *   --threshold 0.8      reply similarity that counts as "the same answer"
 *   --context 0          also put the N turns before the customer turn into the query
 *   --keep-filler        keep pairs whose reply is only a greeting / "please wait"
 *   --keep-promo         keep reply lines that push the customer to keep playing (cut by default)
 *   --samples 30         how many examples to write to samples.md
 *   --provider ollama    ollama | jaika
 *   --batch 32           texts per embedding request
 *   --rpm 15             jaika only: max requests per minute from this script
 *   --tpm 30000          jaika only: max estimated tokens per minute from this script
 *   --out scratch/rag-eval
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import dotenv from 'dotenv';
dotenv.config();

// ---------- options ----------
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] !== undefined ? args[idx + 1] : fallback;
};
const VALUE_FLAGS = new Set(['--provider', '--rpm', '--tpm', '--test-ratio', '--limit-test', '--limit-train', '--k', '--threshold', '--context', '--samples', '--batch', '--out']);
const csvPath = args.find((a, i) => !a.startsWith('--') && !(i > 0 && VALUE_FLAGS.has(args[i - 1])));
const dryRun = args.includes('--dry-run');
const keepFiller = args.includes('--keep-filler');
const keepPromo = args.includes('--keep-promo');
const testRatio = parseFloat(argValue('--test-ratio', '0.2'));
const limitTest = parseInt(argValue('--limit-test', '200'), 10);
const limitTrain = parseInt(argValue('--limit-train', '0'), 10);
const topK = parseInt(argValue('--k', '5'), 10);
const threshold = parseFloat(argValue('--threshold', '0.8'));
const contextTurns = parseInt(argValue('--context', '0'), 10);
const sampleCount = parseInt(argValue('--samples', '30'), 10);
const batchSize = parseInt(argValue('--batch', '32'), 10);
const outDir = argValue('--out', 'scratch/rag-eval');
const provider = argValue('--provider', 'ollama');
const jaikaRpm = parseInt(argValue('--rpm', '15'), 10);
const jaikaTpm = parseInt(argValue('--tpm', '30000'), 10);

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://localhost:11434';
const OLLAMA_MODEL = (process.env.MODEL_EMBEDDING || 'bge-m3').startsWith('@cf/')
  ? 'bge-m3'
  : process.env.MODEL_EMBEDDING || 'bge-m3';
const EMBED_MODEL = provider === 'jaika' ? process.env.JAIKA_MODEL_EMBEDDING || 'bge-m3' : OLLAMA_MODEL;
const MAX_TEXT = 2000; // characters per text sent for embedding

if (!['ollama', 'jaika'].includes(provider)) {
  console.error(`Unknown --provider "${provider}" (use ollama or jaika)`);
  process.exit(1);
}
if (!csvPath) {
  console.error('Usage: node scripts/evalRagReplies.js <file.csv> [--dry-run] [options]');
  process.exit(1);
}

// ---------- CSV ----------
/** RFC 4180 CSV: quoted fields may hold commas, quotes ("") and newlines */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field || row.length) { row.push(field.replace(/\r$/, '')); rows.push(row); }
  return rows.filter(r => r.length > 1 || r[0]);
}

function loadMessages(file) {
  const rows = parseCsv(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const header = rows.shift().map(h => h.trim());
  const col = name => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`CSV is missing the column "${name}" (found: ${header.join(', ')})`);
    return i;
  };
  const c = {
    conv: col('conversation_id'), sender: col('sender_type'), type: col('message_type'),
    text: col('message_text'), at: col('created_at_th'),
  };
  let skipped = 0;
  const messages = [];
  rows.forEach((r, idx) => {
    if (r.length !== header.length) { skipped++; return; }
    messages.push({
      conv: r[c.conv], sender: r[c.sender], type: r[c.type],
      text: (r[c.text] || '').trim(), at: r[c.at], idx,
    });
  });
  return { messages, skipped };
}

// ---------- conversations -> pairs ----------
const MEDIA_LABEL = { image: '[รูปภาพ]', video: '[วิดีโอ]', audio: '[เสียง]', sticker: '[สติกเกอร์]', file: '[ไฟล์]' };

/** Greetings / "please wait" lines: replies made only of these say nothing about the problem */
const FILLER_PATTERNS = [
  /สวัสดี/, /ยินดีให้บริการ/, /รอสักครู่/, /รบกวนรอ/, /สักครู่นะ/, /ขอบคุณ/, /^รับทราบ/,
  /ตรวจสอบให้/, /กำลังตรวจสอบ/, /เช็คให้/, /เช็กให้/, /ขออนุญาต/, /^(ค่ะ|คะ|ครับ|จ้า|จ้ะ)\s*(พี่|คุณพี่)?$/, /^ได้(เลย)?(ค่ะ|ครับ)/, /ทักมาแค่ 1 ?ไลน์/,
];
// Keep \p{M}: Thai vowels and tone marks (ั ่ ี) are combining marks, not decoration
const stripDecoration = s => s.replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
/**
 * Replies that push the customer to keep playing / betting ("try old games", "big win is coming",
 * "don't give up"). They are excluded from the knowledge set and the test set so the RAG never
 * learns or suggests them. --keep-promo keeps them (only to measure their effect).
 */
const PROMO_PATTERNS = [
  /เกม\S{0,6}แตก/, /แตกหนัก/, /แตกง่าย/, /แตกทุกเกม/, /ไล่เบท/, /ไม่ยอมแพ้/, /ยอดใหญ่/,
  /เกมเก่า/, /แนะนำเกม/, /เกมลับ/, /เกมฮิต/, /ทิค/, /ปั่น/, /ซื้อฟรี/, /เอาใจช่วย/,
  /ลองเล่น/, /เล่นต่อ/, /ลุ้น/,
];
const isPromoReply = text => PROMO_PATTERNS.some(p => p.test(stripDecoration(text)));

/**
 * Good-luck wishes tacked onto a real answer ("credit added, good luck with every bet").
 * Only the wish is cut; the rest of the line (the real answer) stays.
 */
const WISH_PATTERNS = [
  /ขอให้\s*(โชคดี|เฮง|ปัง|รวย)[^\n]*/g,
  /(เฮง\s*ๆ*\s*)+(ปัง\s*ๆ*\s*)*(รวย\s*ๆ*\s*)*(นะ\s*)?(คะ|ค่ะ|ครับ|จ้า|น๊า|น้า)?/g,
  /โชคดีทุกการเดิมพัน[^\n]*/g,
];
function stripWishes(line) {
  if (!WISH_PATTERNS.some(p => { p.lastIndex = 0; return p.test(line); })) return line;
  let out = line;
  for (const p of WISH_PATTERNS) { p.lastIndex = 0; out = out.replace(p, ' '); }
  return out.replace(/[ \t]+/g, ' ').trim();
}
const hasContent = line => stripDecoration(line).length > 0;

const isFillerLine = line => {
  const plain = stripDecoration(line);
  return !plain || (plain.length <= 80 && FILLER_PATTERNS.some(p => p.test(plain)));
};

function buildPairs(messages) {
  const byConv = new Map();
  for (const m of messages) {
    if (!byConv.has(m.conv)) byConv.set(m.conv, []);
    byConv.get(m.conv).push(m);
  }

  const pairs = [];
  const stats = { conversations: byConv.size, turns: 0, noReply: 0, mediaOnlyQuestion: 0, fillerOnlyReply: 0, promoOnlyReply: 0, promoLines: 0, promoFreq: new Map(), wishLines: 0, wishFreq: new Map() };

  for (const [conv, list] of byConv) {
    list.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.idx - b.idx));

    // Consecutive messages from the same side form one turn
    const turns = [];
    for (const m of list) {
      const line = m.type === 'text' ? m.text : MEDIA_LABEL[m.type] || `[${m.type}]`;
      if (!line) continue;
      const last = turns[turns.length - 1];
      if (last && last.sender === m.sender) last.lines.push({ line, isText: m.type === 'text' });
      else turns.push({ sender: m.sender, lines: [{ line, isText: m.type === 'text' }] });
    }
    stats.turns += turns.length;

    turns.forEach((turn, i) => {
      if (turn.sender !== 'customer') return;
      const reply = turns[i + 1];
      if (!reply || reply.sender !== 'agent') { stats.noReply++; return; }

      const question = turn.lines.map(l => l.line).join('\n');
      if (!turn.lines.some(l => l.isText)) { stats.mediaOnlyQuestion++; return; }

      // One message can hold several lines (a template with steps): judge each line on its own
      const textLines = reply.lines
        .filter(l => l.isText)
        .flatMap(l => l.line.split('\n'))
        .map(l => l.trim())
        .filter(Boolean);
      // Lines that push the customer to keep playing are cut out of the reply first;
      // good-luck wishes are cut out of the line and the real answer around them is kept
      const promoLines = keepPromo ? [] : textLines.filter(isPromoReply);
      stats.promoLines += promoLines.length;
      promoLines.forEach(l => stats.promoFreq.set(l, (stats.promoFreq.get(l) || 0) + 1));
      const replyLines = textLines
        .filter(l => !promoLines.includes(l))
        .map(l => {
          if (keepPromo) return l;
          const cleaned = stripWishes(l);
          if (cleaned !== l) {
            stats.wishLines++;
            stats.wishFreq.set(`${l}  →  ${cleaned || '(ทั้งบรรทัด)'}`, (stats.wishFreq.get(`${l}  →  ${cleaned || '(ทั้งบรรทัด)'}`) || 0) + 1);
          }
          return cleaned;
        })
        .filter(hasContent);
      if (textLines.length > 0 && replyLines.length === 0) { stats.promoOnlyReply++; return; }

      const contentLines = replyLines.filter(l => !isFillerLine(l));
      const fillerOnly = contentLines.length === 0;
      if (fillerOnly) stats.fillerOnlyReply++;
      if (fillerOnly && !keepFiller) return;

      const context = contextTurns > 0
        ? turns.slice(Math.max(0, i - contextTurns), i)
            .map(t => {
              const lines = t.lines.map(l => l.line).filter(l => keepPromo || t.sender === 'customer' || !isPromoReply(l));
              return lines.length ? `${t.sender === 'customer' ? 'ลูกค้า' : 'แอดมิน'}: ${lines.join(' ')}` : '';
            })
            .filter(Boolean)
            .join('\n')
        : '';

      pairs.push({
        id: `${conv}#${i}`,
        conv,
        question,
        query: context ? `${context}\nลูกค้า: ${question}` : question,
        // Compare replies by their content; keep the full reply for reading
        answer: (keepFiller ? replyLines : contentLines).join('\n'),
        fullAnswer: replyLines.join('\n'),
      });
    });
  }
  return { pairs, stats };
}

/** Same conversation always lands on the same side, so a test message never sees its own chat */
function isTestConversation(conv) {
  const h = crypto.createHash('sha1').update(conv).digest().readUInt32BE(0);
  return h / 0xffffffff < testRatio;
}

// ---------- embeddings (local Ollama, cached on disk) ----------
const cacheFile = path.join(outDir, `embeddings.${provider}.${EMBED_MODEL.replace(/[^\w.-]/g, '_')}.jsonl`);
const cache = new Map();
const textKey = t => crypto.createHash('sha1').update(t).digest('hex');

function loadCache() {
  if (!fs.existsSync(cacheFile)) return;
  for (const line of fs.readFileSync(cacheFile, 'utf8').split('\n')) {
    if (!line) continue;
    try { const { k, v } = JSON.parse(line); cache.set(k, Float32Array.from(v)); } catch { /* skip a broken line */ }
  }
}

function normalize(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return Float32Array.from(v, x => x / n);
}

async function ollamaEmbed(texts) {
  // Newer Ollama: /api/embed takes a batch. Older: /api/embeddings, one text per call.
  const res = await fetch(`${OLLAMA_URL}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: EMBED_MODEL, input: texts }),
    signal: AbortSignal.timeout(120000),
  });
  if (res.ok) {
    const data = await res.json();
    if (Array.isArray(data.embeddings) && data.embeddings.length === texts.length) return data.embeddings;
    throw new Error('Ollama /api/embed returned an unexpected shape');
  }
  if (res.status !== 404) throw new Error(`Ollama /api/embed ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const out = [];
  for (const prompt of texts) {
    const r = await fetch(`${OLLAMA_URL}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: EMBED_MODEL, prompt }),
      signal: AbortSignal.timeout(60000),
    });
    if (!r.ok) throw new Error(`Ollama /api/embeddings ${r.status}: ${(await r.text()).slice(0, 200)}`);
    out.push((await r.json()).embedding);
  }
  return out;
}

// ---------- AI Jaika (shared key: paced, batched) ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jaikaRecent = []; // { at, tokens } of this script's requests in the last minute
let jaikaClient = null;

async function jaikaEmbed(texts) {
  if (!jaikaClient) {
    const { getJaikaClient, isJaikaConfigured } = await import('../src/jaika.js');
    if (!isJaikaConfigured()) throw new Error('AI Jaika is not configured (JAIKA_BASE_URL / JAIKA_API_KEY in .env)');
    jaikaClient = getJaikaClient();
  }
  const estTokens = Math.ceil(texts.reduce((n, t) => n + t.length, 0) / 2); // Thai ~2 chars per token

  // Wait until this request fits this script's own per-minute budget
  for (;;) {
    const now = Date.now();
    while (jaikaRecent.length && now - jaikaRecent[0].at >= 60000) jaikaRecent.shift();
    const used = jaikaRecent.reduce((n, r) => n + r.tokens, 0);
    if (jaikaRecent.length < jaikaRpm && (used + estTokens <= jaikaTpm || jaikaRecent.length === 0)) break;
    await sleep(Math.max(250, 60000 - (now - jaikaRecent[0].at)));
  }
  jaikaRecent.push({ at: Date.now(), tokens: estTokens });

  for (let attempt = 1; ; attempt++) {
    try {
      const { data, response } = await jaikaClient.embeddings
        .create({ model: EMBED_MODEL, input: texts }, { timeout: 120000 })
        .withResponse();
      // The server's count includes the live bot: back off when few requests are left this minute
      const remaining = parseInt(response?.headers?.get('x-ratelimit-remaining-requests') ?? '', 10);
      if (Number.isFinite(remaining) && remaining <= 10) {
        console.warn(`\n⏸️  Jaika has ${remaining} requests left this minute (shared with the live bot); waiting 60 s`);
        await sleep(60000);
      }
      const vectors = [...(data.data || [])].sort((a, b) => a.index - b.index).map(d => d.embedding);
      if (vectors.length !== texts.length || vectors.some(v => !Array.isArray(v))) {
        throw new Error(`Jaika returned ${vectors.length} vectors for ${texts.length} texts`);
      }
      return vectors;
    } catch (err) {
      const retryable = [429, 500, 502, 503, 504].includes(err?.status) ||
        /timed? ?out|ECONNRESET|fetch failed/i.test(err?.message || '');
      if (!retryable || attempt >= 6) throw err;
      const retryAfter = parseInt(err.headers?.get?.('retry-after') ?? '', 10);
      const waitMs = Number.isFinite(retryAfter) ? retryAfter * 1000 : Math.min(60000, 5000 * attempt);
      console.warn(`\n⚠️ Jaika ${err.status || ''} ${err.message}; retrying in ${waitMs / 1000}s (attempt ${attempt + 1}/6)`);
      await sleep(waitMs);
    }
  }
}

const embedBatch = texts => (provider === 'jaika' ? jaikaEmbed(texts) : ollamaEmbed(texts));

async function embedAll(texts, label) {
  const unique = [...new Set(texts.map(t => t.slice(0, MAX_TEXT)))];
  const missing = unique.filter(t => !cache.has(textKey(t)));
  console.log(`🧮 ${label}: ${unique.length} texts, ${unique.length - missing.length} cached, ${missing.length} to embed`);
  const started = Date.now();
  for (let i = 0; i < missing.length; i += batchSize) {
    const batch = missing.slice(i, i + batchSize);
    const vectors = await embedBatch(batch);
    const lines = batch.map((t, j) => {
      const v = normalize(vectors[j]);
      cache.set(textKey(t), v);
      return JSON.stringify({ k: textKey(t), v: Array.from(v, x => +x.toFixed(6)) });
    });
    fs.appendFileSync(cacheFile, lines.join('\n') + '\n');
    const done = Math.min(i + batchSize, missing.length);
    const rate = done / ((Date.now() - started) / 1000);
    process.stdout.write(`\r   ${done}/${missing.length} (${rate.toFixed(1)}/s)   `);
  }
  if (missing.length) process.stdout.write('\n');
  return t => cache.get(textKey(t.slice(0, MAX_TEXT)));
}

const dot = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

// ---------- main ----------
async function main() {
  const { messages, skipped } = loadMessages(csvPath);
  const { pairs, stats } = buildPairs(messages);
  const test = pairs.filter(p => isTestConversation(p.conv));
  let train = pairs.filter(p => !isTestConversation(p.conv));
  if (limitTrain > 0) train = train.slice(0, limitTrain);
  const testSet = limitTest > 0 ? test.slice(0, limitTest) : test;

  console.log('=== RAG reply test: data ===');
  console.log(`Messages: ${messages.length}${skipped ? ` (skipped ${skipped} malformed rows)` : ''}`);
  console.log(`Conversations: ${stats.conversations}, turns: ${stats.turns}`);
  console.log(`Pairs customer -> admin: ${pairs.length}`);
  console.log(`  dropped: no admin reply ${stats.noReply}, image-only question ${stats.mediaOnlyQuestion}, ` +
    `greeting/wait-only reply ${keepFiller ? '0 (kept: --keep-filler)' : stats.fillerOnlyReply}, ` +
    `play-more-only reply ${keepPromo ? '0 (kept: --keep-promo)' : stats.promoOnlyReply}`);
  if (!keepPromo) {
    console.log(`  admin lines cut for pushing to keep playing: ${stats.promoLines}; ` +
      `good-luck wishes cut from ${stats.wishLines} lines (rest of the line kept)`);
  }
  console.log(`Knowledge (train): ${train.length} pairs | test: ${testSet.length} of ${test.length} pairs`);
  console.log(`Settings: k=${topK}, threshold=${threshold}, context=${contextTurns}, provider=${provider}, model=${EMBED_MODEL}` +
    (provider === 'jaika' ? `, pace ≤${jaikaRpm} req/min, ≤${jaikaTpm} tokens/min` : ` @ ${OLLAMA_URL}`));

  if (dryRun) {
    console.log('\n--dry-run: no embeddings were requested.');
    const texts = new Set([...train, ...testSet].flatMap(p => [p.query.slice(0, MAX_TEXT), p.answer.slice(0, MAX_TEXT)]));
    const chars = [...texts].reduce((n, t) => n + t.length, 0);
    const requests = Math.ceil(texts.size / batchSize);
    console.log(`A real run embeds ${texts.size} unique texts (~${Math.ceil(chars / 2).toLocaleString()} tokens) in ${requests} requests of ${batchSize}` +
      (provider === 'jaika'
        ? `; at ≤${jaikaRpm} req/min and ≤${jaikaTpm} tokens/min that is about ${Math.ceil(Math.max(requests / jaikaRpm, chars / 2 / jaikaTpm))} min of Jaika`
        : ''));
    const freq = new Map();
    for (const p of train) freq.set(p.answer, (freq.get(p.answer) || 0) + 1);
    const top = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
    console.log('\nMost repeated admin replies in the knowledge set (a sign of templates):');
    top.forEach(([a, n]) => console.log(`  ${String(n).padStart(4)} × ${a.replace(/\n/g, ' / ').slice(0, 100)}`));
    if (!keepPromo) {
      console.log('\nMost common admin lines that were cut (check nothing useful is caught):');
      [...stats.promoFreq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)
        .forEach(([l, n]) => console.log(`  ${String(n).padStart(4)} × ${l.slice(0, 100)}`));
      console.log('\nMost common lines with a good-luck wish cut out (before  →  after):');
      [...stats.wishFreq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
        .forEach(([l, n]) => console.log(`  ${String(n).padStart(4)} × ${l.slice(0, 140)}`));
    }
    return;
  }
  if (testSet.length === 0 || train.length === 0) throw new Error('Not enough pairs to test (check --test-ratio)');

  fs.mkdirSync(outDir, { recursive: true });
  loadCache();
  const vec = await embedAll(
    [...train.map(p => p.query), ...testSet.map(p => p.query), ...train.map(p => p.answer), ...testSet.map(p => p.answer)],
    'questions + replies'
  );

  const trainQ = train.map(p => vec(p.query));
  const trainA = train.map(p => vec(p.answer));

  // Baseline: always give the most common reply in the knowledge set
  const freq = new Map();
  train.forEach((p, i) => { const e = freq.get(p.answer) || { n: 0, i }; e.n++; freq.set(p.answer, e); });
  const commonIdx = [...freq.values()].sort((a, b) => b.n - a.n)[0].i;

  let seed = 42;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

  const results = [];
  for (const p of testSet) {
    const q = vec(p.query);
    const a = vec(p.answer);
    const scored = trainQ.map((v, i) => ({ i, s: dot(q, v) })).sort((x, y) => y.s - x.s).slice(0, topK);
    const replySims = scored.map(({ i }) => dot(a, trainA[i]));
    // Best possible: the closest reply anywhere in the knowledge set (does the answer exist at all?)
    let oracle = -1;
    for (const v of trainA) { const s = dot(a, v); if (s > oracle) oracle = s; }
    results.push({
      p, scored, replySims, oracle,
      top1: replySims[0],
      bestK: Math.max(...replySims),
      random: dot(a, trainA[Math.floor(rand() * trainA.length)]),
      common: dot(a, trainA[commonIdx]),
    });
  }

  const mean = xs => xs.reduce((s, x) => s + x, 0) / xs.length;
  const rate = xs => (100 * xs.filter(x => x >= threshold).length) / xs.length;
  const row = (label, xs) => `${label.padEnd(34)} mean ${mean(xs).toFixed(3)}   ≥${threshold}: ${rate(xs).toFixed(1)}%`;

  const summary = {
    csv: path.basename(csvPath), model: EMBED_MODEL, k: topK, threshold, context: contextTurns,
    train: train.length, test: results.length,
    top1: { mean: mean(results.map(r => r.top1)), hitRate: rate(results.map(r => r.top1)) },
    bestOfK: { mean: mean(results.map(r => r.bestK)), hitRate: rate(results.map(r => r.bestK)) },
    oracle: { mean: mean(results.map(r => r.oracle)), hitRate: rate(results.map(r => r.oracle)) },
    randomBaseline: { mean: mean(results.map(r => r.random)), hitRate: rate(results.map(r => r.random)) },
    mostCommonBaseline: { mean: mean(results.map(r => r.common)), hitRate: rate(results.map(r => r.common)) },
    questionSimTop1: mean(results.map(r => r.scored[0].s)),
  };

  console.log('\n=== Results: similarity of the retrieved past reply to the real reply ===');
  console.log(row('RAG top-1', results.map(r => r.top1)));
  console.log(row(`RAG best of top-${topK}`, results.map(r => r.bestK)));
  console.log(row('Best possible (any past reply)', results.map(r => r.oracle)));
  console.log(row('Baseline: random past reply', results.map(r => r.random)));
  console.log(row('Baseline: most common reply', results.map(r => r.common)));
  console.log(`Question similarity of top-1 match: mean ${summary.questionSimTop1.toFixed(3)}`);
  console.log('\nRead it as: RAG top-1 should be clearly above both baselines; the gap to "best possible"\n' +
    'is what better retrieval could still win; a low "best possible" means the answers are not in the data.');

  // Examples: worst first, so problems are easy to see
  const show = [...results].sort((a, b) => a.top1 - b.top1);
  const pick = [...show.slice(0, Math.ceil(sampleCount / 2)), ...show.slice(-Math.floor(sampleCount / 2))];
  const oneLine = s => s.replace(/\n/g, ' / ').slice(0, 300);
  let md = `# RAG reply test: examples\n\n${results.length} test messages, k=${topK}, threshold=${threshold}. ` +
    `Lowest reply similarity first, then the highest.\n\n`;
  pick.forEach((r, n) => {
    const best = train[r.scored[0].i];
    md += `## ${n + 1}. reply similarity ${r.top1.toFixed(3)} (question match ${r.scored[0].s.toFixed(3)})\n\n` +
      `- **ลูกค้าถาม:** ${oneLine(r.p.query)}\n` +
      `- **แอดมินตอบจริง:** ${oneLine(r.p.fullAnswer)}\n` +
      `- **คำถามเก่าที่ค้นเจอ:** ${oneLine(best.query)}\n` +
      `- **คำตอบเก่าที่ RAG จะเสนอ:** ${oneLine(best.fullAnswer)}\n\n`;
  });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  fs.writeFileSync(path.join(outDir, `report-${stamp}.json`), JSON.stringify({
    summary,
    results: results.map(r => ({
      id: r.p.id, top1: +r.top1.toFixed(4), bestK: +r.bestK.toFixed(4), oracle: +r.oracle.toFixed(4),
      retrieved: r.scored.map(({ i, s }, j) => ({ id: train[i].id, questionSim: +s.toFixed(4), replySim: +r.replySims[j].toFixed(4) })),
    })),
  }, null, 2));
  fs.writeFileSync(path.join(outDir, `samples-${stamp}.md`), md);
  console.log(`\n📄 Saved ${path.join(outDir, `report-${stamp}.json`)} and samples-${stamp}.md (contains chat text: do not commit)`);
}

main().catch(err => {
  console.error(`❌ ${err.message}`);
  if (provider === 'ollama' && /fetch failed|ECONNREFUSED/i.test(err.message)) {
    console.error(`   Is Ollama running at ${OLLAMA_URL} with "${EMBED_MODEL}" pulled? (ollama pull ${EMBED_MODEL})`);
  }
  process.exit(1);
});
