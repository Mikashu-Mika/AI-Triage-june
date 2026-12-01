// Team alerts for prod problems (ingest errors, failed or stuck triage, AI fallback, quota).
// Sent as plain text to the Telegram group in TELEGRAM_ALERT_CHAT_ID; without it alerts only go to the log.
// Alerts never include conversation text: only chat ids, company names, counts and a short error line.
import fs from 'fs';
import { supabase } from './supabase.js';

const DEFAULT_COOLDOWN_MIN = Number(process.env.ALERT_COOLDOWN_MIN) || 10;
const STUCK_MINUTES = Number(process.env.ALERT_STUCK_MINUTES) || 15;
// When each alert was last sent, kept on disk so a restart (node --watch reloads on every code change)
// does not send the same alert again inside its cooldown
const STATE_FILE = process.env.ALERT_STATE_FILE || '.alert-state.json';
const STATE_MAX_AGE_MS = 48 * 3600e3;

// key -> { lastSentAt, suppressed }
const sent = loadSentState();

function loadSentState() {
  const map = new Map();
  try {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const now = Date.now();
    for (const [key, lastSentAt] of Object.entries(saved || {})) {
      if (typeof lastSentAt === 'number' && now - lastSentAt < STATE_MAX_AGE_MS) map.set(key, { lastSentAt, suppressed: 0 });
    }
  } catch {
    // no file yet or unreadable: start empty
  }
  return map;
}

function saveSentState() {
  try {
    const out = {};
    for (const [key, entry] of sent) out[key] = entry.lastSentAt;
    fs.writeFileSync(STATE_FILE, JSON.stringify(out));
  } catch (e) {
    console.warn(`⚠️ [Alert] Could not save alert state: ${shortError(e)}`);
  }
}
const companyNames = new Map();

function ictTime(d = new Date()) {
  return new Date(d.getTime() + 7 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
}

/** First line of an error, cut short, so a long provider response never lands in the group. */
export function shortError(err) {
  const msg = String(err?.message ?? err ?? '').split('\n')[0];
  return msg.length > 160 ? msg.slice(0, 160) + '…' : msg;
}

export async function companyLabel(companyId) {
  if (!companyId) return 'ไม่ทราบบริษัท';
  if (companyNames.has(companyId)) return companyNames.get(companyId);
  try {
    const { data } = await supabase.from('companies').select('name').eq('id', companyId).maybeSingle();
    const name = data?.name || companyId;
    companyNames.set(companyId, name);
    return name;
  } catch {
    return companyId;
  }
}

async function postToTelegram(chatId, text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10000)
    });
    const body = await res.json().catch(() => ({}));
    if (!body.ok) console.warn(`⚠️ [Alert] Telegram rejected the alert: ${body.description || res.status}`);
    return !!body.ok;
  } catch (e) {
    console.warn(`⚠️ [Alert] Could not reach Telegram: ${shortError(e)}`);
    return false;
  }
}

/**
 * Send one alert. The same key is sent at most once per cooldown; repeats in between are counted
 * and reported with the next alert for that key. Never throws.
 */
export async function alertTeam(key, title, lines = [], { cooldownMin = DEFAULT_COOLDOWN_MIN } = {}) {
  try {
    const now = Date.now();
    const entry = sent.get(key);
    if (entry && now - entry.lastSentAt < cooldownMin * 60e3) {
      entry.suppressed += 1;
      return false;
    }
    const repeats = entry?.suppressed ?? 0;
    sent.set(key, { lastSentAt: now, suppressed: 0 });
    saveSentState();

    const text = [
      `🚨 Sift AI prod: ${title}`,
      ...lines.filter(Boolean),
      `เวลา ${ictTime()} น.`,
      repeats > 0 ? `(เกิดซ้ำอีก ${repeats} ครั้งหลังแจ้งเตือนครั้งก่อน)` : ''
    ].filter(Boolean).join('\n');

    console.warn(`🚨 [Alert] ${text.replace(/\n/g, ' | ')}`);
    const chatId = process.env.TELEGRAM_ALERT_CHAT_ID;
    if (!chatId) return false;
    return await postToTelegram(chatId, text);
  } catch (e) {
    console.warn(`⚠️ [Alert] Failed to build alert: ${shortError(e)}`);
    return false;
  }
}

/** Chats still pending STUCK_MINUTES after they last arrived. */
export async function checkStuckChats() {
  try {
    const cutoff = new Date(Date.now() - STUCK_MINUTES * 60e3).toISOString();
    const { data, error } = await supabase
      .from('chats')
      .select('id, company_id, created_at, last_ingested_at')
      .eq('status', 'pending')
      .lt('created_at', cutoff)
      .order('created_at', { ascending: true })
      .limit(200);
    if (error) throw error;
    const stuck = (data || []).filter(c => (c.last_ingested_at ?? c.created_at) < cutoff);
    if (stuck.length === 0) return 0;

    const byCompany = new Map();
    for (const c of stuck) byCompany.set(c.company_id, (byCompany.get(c.company_id) || 0) + 1);
    const companyLines = [];
    for (const [id, n] of byCompany) companyLines.push(`• ${await companyLabel(id)}: ${n} แชต`);
    await alertTeam('triage_stuck', `มี ${stuck.length} แชตค้างรอวิเคราะห์เกิน ${STUCK_MINUTES} นาที`, [
      ...companyLines,
      `แชตที่ค้างนานสุด: ${stuck[0].id}`
    ], { cooldownMin: 30 });
    return stuck.length;
  } catch (e) {
    console.warn(`⚠️ [Alert] Stuck-chat check failed: ${shortError(e)}`);
    return 0;
  }
}

let watchdog = null;
export function startAlertWatchdog() {
  if (watchdog) return;
  console.log(`🔔 [Alert] Watchdog on (stuck > ${STUCK_MINUTES} min). Telegram alerts ${process.env.TELEGRAM_ALERT_CHAT_ID ? 'on' : 'off: TELEGRAM_ALERT_CHAT_ID not set, log only'}.`);
  watchdog = setInterval(checkStuckChats, 5 * 60e3);
  watchdog.unref?.();
}
