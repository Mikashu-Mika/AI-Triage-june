/**
 * Send an exported chat history (CSV) into Sift AI through the real Chat Ingest API,
 * so the live bot analyses every conversation exactly like a chat from a chat platform.
 *
 * CSV columns: conversation_id, sender_type (customer|agent), sender_name, message_type
 * (text|image|video|audio|...), message_text, created_at_th. One conversation = one chat.
 *
 * - Uses the company's own client_id / client_secret, read from the database inside this script
 *   (never printed).
 * - Sends slowly: waits while the company still has --max-pending chats waiting for analysis, so
 *   the bot's AI (and the AI Jaika key it shares with live traffic) is never flooded.
 * - --jaika-hours (default on): only sends while the bot uses AI Jaika (JAIKA_OPEN_HOURS, Thai time),
 *   and pauses outside those hours, so every chat is analysed by Jaika and not by the fallback.
 * - Resumable: chats already sent are listed in the state file and skipped on the next run.
 *
 * Usage:
 *   node scripts/importChatsCsv.js <file.csv> --company UThai --dry-run       # build chats, send nothing
 *   node scripts/importChatsCsv.js <file.csv> --company UThai --limit 5       # pilot
 *   node scripts/importChatsCsv.js <file.csv> --company UThai                 # everything (resumes)
 *
 * Options:
 *   --company <name|uuid>   target company (required)
 *   --limit N               send at most N new chats in this run (0 = all)
 *   --max-pending 2         wait while the company has this many chats still pending
 *   --gap-ms 2000           pause between two sends
 *   --prefix csv            chat ids become "<prefix>-<conversation_id>" (letters only, so the BO
 *                           shows customers as "ลูกค้า #<first 8 chars of the conversation id>")
 *   --api http://localhost:<PORT>
 *   --no-jaika-hours        send at any time (the bot may then use Cloudflare / Ollama instead)
 *   --wait-min 30           after the last send, wait up to N minutes for the analysis to finish
 *   --dry-run               build the chats and print statistics; send nothing
 *   --with-admin            also send the admins' messages (default: customer messages only)
 *   --rewrite-sent          for chats already sent: replace their conversation with the one built now
 *                           (e.g. customer messages only) and have the bot analyse them again;
 *                           paced like a normal send. Nothing is deleted.
 */
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
dotenv.config();

const args = process.argv.slice(2);
const VALUE_FLAGS = new Set(['--company', '--limit', '--max-pending', '--gap-ms', '--prefix', '--api', '--wait-min']);
const argValue = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const csvPath = args.find((a, i) => !a.startsWith('--') && !(i > 0 && VALUE_FLAGS.has(args[i - 1])));
const companyArg = argValue('--company', '');
const limit = parseInt(argValue('--limit', '0'), 10);
const maxPending = parseInt(argValue('--max-pending', '2'), 10);
const gapMs = parseInt(argValue('--gap-ms', '2000'), 10);
const prefix = argValue('--prefix', 'csv');
const apiBase = argValue('--api', `http://localhost:${process.env.PORT || 4000}`).replace(/\/$/, '');
const jaikaHoursOnly = !args.includes('--no-jaika-hours');
const waitMin = parseInt(argValue('--wait-min', '30'), 10);
const dryRun = args.includes('--dry-run');
const withAdmin = args.includes('--with-admin');
const rewriteSent = args.includes('--rewrite-sent');

if (!csvPath || !companyArg) {
  console.error('Usage: node scripts/importChatsCsv.js <file.csv> --company <name|uuid> [--dry-run] [--limit N]');
  process.exit(1);
}
if (!/^[a-z]+$/i.test(prefix)) {
  console.error('--prefix must be letters only (e.g. "csv")');
  process.exit(1);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => new Date().toLocaleTimeString('th-TH', { timeZone: 'Asia/Bangkok', hour12: false });

// ---------- CSV -> conversations ----------
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field || row.length) { row.push(field.replace(/\r$/, '')); rows.push(row); }
  return rows.filter(r => r.length > 1 || r[0]);
}

const MEDIA_LABEL = { image: '[รูปภาพ]', video: '[วิดีโอ]', audio: '[เสียง]', sticker: '[สติกเกอร์]', file: '[ไฟล์]' };

function buildChats(file) {
  const rows = parseCsv(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const header = rows.shift().map(h => h.trim());
  const col = name => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`CSV is missing the column "${name}"`);
    return i;
  };
  const c = { conv: col('conversation_id'), sender: col('sender_type'), type: col('message_type'), text: col('message_text'), at: col('created_at_th') };

  const byConv = new Map();
  rows.forEach((r, idx) => {
    if (r.length !== header.length || !r[c.conv]) return;
    if (!byConv.has(r[c.conv])) byConv.set(r[c.conv], []);
    byConv.get(r[c.conv]).push({ sender: r[c.sender], type: r[c.type], text: (r[c.text] || '').trim(), at: r[c.at], idx });
  });

  const chats = [];
  for (const [conv, list] of byConv) {
    list.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.idx - b.idx));
    // One line per message, in the "ลูกค้า: / แอดมิน:" format the bot reads from chat platforms.
    // Only the customer's messages by default: the analysis is about what the customer needs.
    const lines = list
      .filter(m => withAdmin || m.sender === 'customer')
      .map(m => {
        const body = m.type === 'text' ? m.text.replace(/\s*\n\s*/g, ' ') : MEDIA_LABEL[m.type] || `[${m.type}]`;
        if (!body) return null;
        return `${m.sender === 'customer' ? 'ลูกค้า' : 'แอดมิน'}: ${body}`;
      })
      .filter(Boolean);
    if (!lines.some(l => l.startsWith('ลูกค้า:'))) continue; // nothing from the customer: nothing to analyse
    chats.push({
      id: `${prefix}-${conv}`,
      customer_id: `${prefix}-${conv}`,
      conversation: lines,
      firstAt: list[0].at,
      messages: list.length,
    });
  }
  chats.sort((a, b) => (a.firstAt < b.firstAt ? -1 : 1)); // replay in the order the day happened
  return { chats, conversations: byConv.size };
}

// ---------- main ----------
async function main() {
  const { chats, conversations } = buildChats(csvPath);
  const sizes = chats.map(c => c.messages).sort((a, b) => a - b);
  console.log(`=== Import ${path.basename(csvPath)} -> Sift AI ===`);
  console.log(`Conversations: ${conversations}, chats to send: ${chats.length} ` +
    `(skipped ${conversations - chats.length} with no customer message)`);
  console.log(`Messages per chat: min ${sizes[0]}, median ${sizes[sizes.length >> 1]}, max ${sizes[sizes.length - 1]}`);
  const biggest = Math.max(...chats.map(c => Buffer.byteLength(JSON.stringify(c.conversation))));
  console.log(`Largest request body: ~${(biggest / 1024).toFixed(0)} KB (API limit 1 MB)`);

  const { supabase } = await import('../src/supabase.js');
  const isUuid = /^[0-9a-f-]{36}$/i.test(companyArg);
  const { data: companies, error: compErr } = await (isUuid
    ? supabase.from('companies').select('id, name, client_id, client_secret').eq('id', companyArg)
    : supabase.from('companies').select('id, name, client_id, client_secret').ilike('name', companyArg));
  if (compErr) throw new Error(`Could not read the company: ${compErr.message}`);
  if (!companies || companies.length !== 1) throw new Error(`Expected one company named "${companyArg}", found ${companies?.length || 0}`);
  const company = companies[0];
  if (!company.client_id || !company.client_secret) throw new Error(`${company.name} has no API credentials`);
  console.log(`Company: ${company.name} (${company.id})`);

  const stateFile = path.join('scratch', `import-${company.id}-${prefix}.json`);
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { sent: {} };
  const todo = chats.filter(c => !state.sent[c.id]);
  const batch = limit > 0 ? todo.slice(0, limit) : todo;
  console.log(`Already sent: ${Object.keys(state.sent).length}, left: ${todo.length}, this run: ${batch.length}`);
  console.log(`Settings: max ${maxPending} pending, ${gapMs} ms between sends, ` +
    `${jaikaHoursOnly ? 'only while the bot uses AI Jaika' : 'any time'}, API ${apiBase}`);

  if (dryRun) {
    console.log('\n--dry-run: nothing was sent. First chat:');
    const first = batch[0] || chats[0];
    console.log(`  id ${first.id}\n  ` + first.conversation.slice(0, 8).join('\n  ') + (first.conversation.length > 8 ? '\n  …' : ''));
    return;
  }

  const { isJaikaOpenNow, isJaikaConfigured } = await import('../src/jaika.js');
  if (jaikaHoursOnly && !isJaikaConfigured()) throw new Error('AI Jaika is not configured in .env');

  // The bot must be up before anything is sent
  const health = await fetch(`${apiBase}/health`).catch(() => null);
  if (!health?.ok) throw new Error(`Sift AI bot is not reachable at ${apiBase}/health`);

  const pendingCount = async () => {
    const { count, error } = await supabase
      .from('chats').select('id', { count: 'exact', head: true })
      .eq('company_id', company.id).eq('status', 'pending');
    if (error) throw new Error(`Could not count pending chats: ${error.message}`);
    return count ?? 0;
  };
  const saveState = () => {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  };

  const waitForBot = async () => {
    for (let waited = 0; (await pendingCount()) >= maxPending; waited++) {
      if (waited === 0) process.stdout.write(`   ${now()} waiting for the bot (≥${maxPending} pending)…`);
      await sleep(5000);
      if (waited > 120) throw new Error('The bot has not analysed anything for 10 minutes; stopping. Check the bot terminal.');
    }
  };

  if (rewriteSent) {
    // Replace the stored conversation of chats already sent, then let the bot analyse them again
    // (setting status back to pending is what the BO "retry" button does; the bot picks it up in realtime)
    const byId = new Map(chats.map(c => [c.id, c]));
    const targets = Object.entries(state.sent)
      .filter(([id, s]) => !s.rewrittenAt && byId.has(id))
      .slice(0, limit > 0 ? limit : undefined);
    console.log(`\nRewriting ${targets.length} chats already sent (${withAdmin ? 'with' : 'without'} admin messages)`);
    let done = 0;
    for (const [id, s] of targets) {
      if (jaikaHoursOnly && !isJaikaOpenNow()) {
        console.log(`\n⏸️  ${now()} outside JAIKA_OPEN_HOURS; pausing. Run again later to continue.`);
        break;
      }
      await waitForBot();
      const { data, error } = await supabase
        .from('chats')
        .update({ conversation: byId.get(id).conversation.join('\n'), status: 'pending' })
        .eq('id', s.chatId || id)
        .eq('company_id', company.id)
        .select('id');
      if (error) throw new Error(`Could not rewrite ${id}: ${error.message}`);
      if (!data?.length) { console.log(`⚠️ ${id} not found in ${company.name}; skipped`); continue; }
      s.rewrittenAt = new Date().toISOString();
      saveState();
      done++;
      process.stdout.write(`\r🔁 ${now()} rewritten ${done}/${targets.length} ${id.slice(0, 22)}…        \n`);
      await sleep(gapMs);
    }
    console.log(`Rewritten this run: ${done}`);
    return;
  }

  const started = Date.now();
  let sent = 0, failed = 0;
  for (const chat of batch) {
    // Only while the bot is using AI Jaika
    if (jaikaHoursOnly && !isJaikaOpenNow()) {
      console.log(`\n⏸️  ${now()} outside JAIKA_OPEN_HOURS (${process.env.JAIKA_OPEN_HOURS || '15:00-18:00'}); ` +
        `pausing. Sent ${sent} this run; run again later to continue.`);
      break;
    }
    // Backpressure: let the bot finish what it has
    await waitForBot();

    const res = await fetch(`${apiBase}/api/chats/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Client-ID': company.client_id,
        'X-Client-Secret': company.client_secret,
      },
      body: JSON.stringify({ id: chat.id, customer_id: chat.customer_id, conversation: chat.conversation }),
    }).catch(err => ({ ok: false, status: 0, json: async () => ({ error: err.message }) }));
    const body = await res.json().catch(() => ({}));

    if (res.ok) {
      sent++;
      state.sent[chat.id] = { at: new Date().toISOString(), status: res.status, chatId: body?.chat_id || chat.id, queued: body?.triage_queued };
      saveState();
      process.stdout.write(`\r✅ ${now()} sent ${sent}/${batch.length} (${chat.messages} msgs) ${chat.id.slice(0, 22)}…        \n`);
    } else {
      failed++;
      console.log(`❌ ${now()} ${chat.id}: HTTP ${res.status} ${body?.error || ''}`);
      if (res.status === 401 || res.status === 429) throw new Error(`Stopping: HTTP ${res.status} (credentials or monthly quota)`);
      if (failed >= 5) throw new Error('Stopping after 5 failed sends');
    }
    await sleep(gapMs);
  }

  // Wait for the analysis of everything sent so far, then report
  const ids = Object.values(state.sent).map(s => s.chatId);
  const deadline = Date.now() + waitMin * 60000;
  while (Date.now() < deadline && (await pendingCount()) > 0) await sleep(10000);

  const statuses = {};
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await supabase.from('chats').select('id, status').in('id', ids.slice(i, i + 200));
    for (const row of data || []) statuses[row.status || 'pending'] = (statuses[row.status || 'pending'] || 0) + 1;
  }
  console.log(`\n=== Done in ${((Date.now() - started) / 60000).toFixed(1)} min ===`);
  console.log(`Sent this run: ${sent}, failed to send: ${failed}, total sent so far: ${ids.length} of ${chats.length}`);
  console.log('Analysis status of everything sent:', statuses);
  console.log(`State: ${stateFile}`);
}

main().catch(err => {
  console.error(`\n❌ ${err.message}`);
  process.exit(1);
});
