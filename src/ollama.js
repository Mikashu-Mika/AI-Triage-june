import { isJaikaAvailable, isJaikaOnly, jaikaEmbedding, jaikaChat, JAIKA_BACKOFF_MS } from './jaika.js';
import { alertTeam, shortError } from './alertService.js';
import dotenv from 'dotenv';
import http from 'http';
dotenv.config();

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://localhost:11434';

// After a Jaika triage failure, skip it for a while instead of waiting on every chat.
let jaikaTriageBackoffUntil = 0;

// Triage order: Jaika (in its hours) -> Cloudflare -> local Ollama. After a Cloudflare failure the
// next chats go straight to Ollama for a while instead of failing (TRIAGE_OLLAMA_FALLBACK=false turns this off).
let cfTriageBackoffUntil = 0;
const CF_TRIAGE_TIMEOUT_MS = parseInt(process.env.CLOUDFLARE_TRIAGE_TIMEOUT_MS || '60000', 10);
const CF_TRIAGE_BACKOFF_MS = parseInt(process.env.CLOUDFLARE_TRIAGE_BACKOFF_MS || String(10 * 60 * 1000), 10);
const triageOllamaFallback = () => process.env.TRIAGE_OLLAMA_FALLBACK !== 'false';

// A suggested reply must never ask the customer for a password, PIN or OTP; some models ignore the prompt rule
const ASKS_FOR_SECRET = /(แจ้ง|ส่ง|บอก|ขอ|ระบุ|พิมพ์|กรอก|ให้|send|share|provide|tell|give|enter)[^\n]{0,40}(รหัสผ่าน|พาสเวิร์ด|password|otp|\bpin\b)/i;
export const SAFE_LOGIN_REPLY = 'ขออภัยในความไม่สะดวกค่ะ รบกวนแจ้งยูสเซอร์และส่งภาพหน้าจอที่พบปัญหามา เจ้าหน้าที่จะตรวจสอบให้ค่ะ';
export function guardReplySecrets(reply) {
  return ASKS_FOR_SECRET.test(String(reply || '')) ? SAFE_LOGIN_REPLY : reply;
}

// A suggested reply must not claim something staff or the system did, answer what only staff can answer
// (whether an amount or action is allowed), promise a time, or promise game recommendations
const REPLY_CLAIMS = [
  /(ได้|ทำการ)(ตรวจสอบ|แก้ไข|ดำเนินการ|เติม|คืน|ปรับ|รีเซ็ต|อัปเดต)\S{0,25}(แล้ว|เรียบร้อย)/,
  /เรียบร้อยแล้ว|ระบบแจ้งว่า|ตรวจสอบพบ|พบว่า/,
  /สามารถ(ฝาก|ถอน|โอน|เติม|รับ|ใช้|เล่น)[^\n]{0,30}ได้/,
  /ทันที|ภายใน\s?\d+\s?(นาที|ชั่วโมง|วัน)/,
  /ทีเด็ด|สูตร|เกม\S{0,6}แตก/,
];
export const SAFE_CHECK_REPLY = 'ขออภัยในความไม่สะดวกค่ะ เจ้าหน้าที่จะตรวจสอบและแจ้งกลับให้ค่ะ';
export function guardReplyClaims(reply) {
  const text = String(reply || '');
  return REPLY_CLAIMS.some(re => re.test(text)) ? SAFE_CHECK_REPLY : reply;
}

/**
 * How long to skip Cloudflare after a failed triage call. The free daily allocation (429, code 4006)
 * resets at 00:00 UTC, so retrying before then only fails again; other errors retry after CF_TRIAGE_BACKOFF_MS.
 * @param {number} status - HTTP status, 0 for a network error or timeout
 * @param {string} body - response body
 * @param {number} [now]
 * @returns {number} epoch ms to wait until
 */
export function cloudflareTriageBackoffUntil(status, body = '', now = Date.now()) {
  if (status === 429 && /daily free allocation|"code":\s*4006/i.test(body)) {
    const nextUtcMidnight = new Date(now);
    nextUtcMidnight.setUTCHours(24, 0, 0, 0);
    return nextUtcMidnight.getTime();
  }
  return now + CF_TRIAGE_BACKOFF_MS;
}

/** Test hook: clear the provider backoffs. */
export function resetTriageBackoff() {
  jaikaTriageBackoffUntil = 0;
  cfTriageBackoffUntil = 0;
}

/**
 * Attempt to repair and parse potentially malformed JSON from LLM output.
 * Handles common issues: markdown fences, trailing commas, unescaped quotes, truncated JSON.
 * @param {string} raw - Raw string from LLM.
 * @returns {object} - Parsed JSON object.
 */
function repairAndParseJSON(raw) {
  let text = raw;

  // 1. Strip markdown code fences (```json ... ``` or ``` ... ```)
  text = text.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '');
  text = text.trim();

  // 2. Extract only the JSON object if there's extra text before/after
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    text = text.substring(firstBrace, lastBrace + 1);
  }

  // 3. Try parsing as-is first
  try {
    return JSON.parse(text);
  } catch (e) {
    // Continue with repairs
  }

  // 4. Fix trailing commas before } or ]
  text = text.replace(/,\s*([}\]])/g, '$1');

  // 5. Fix unescaped newlines inside string values
  text = text.replace(/(?<=:\s*"[^"]*)\n([^"]*")/g, '\\n$1');

  // 6. Try to close truncated JSON (count braces/brackets)
  let braceCount = 0, bracketCount = 0;
  for (const ch of text) {
    if (ch === '{') braceCount++;
    else if (ch === '}') braceCount--;
    else if (ch === '[') bracketCount++;
    else if (ch === ']') bracketCount--;
  }
  while (bracketCount > 0) { text += ']'; bracketCount--; }
  while (braceCount > 0) { text += '}'; braceCount--; }

  // 7. Try parsing again after repairs
  try {
    return JSON.parse(text);
  } catch (e2) {
    // 8. Last resort: remove problematic characters and try once more
    text = text.replace(/[\x00-\x1F\x7F]/g, ' '); // control characters
    try {
      return JSON.parse(text);
    } catch (e3) {
      console.error('❌ JSON repair failed. Raw content:', raw.substring(0, 500));
      throw new Error(`Failed to parse Ollama JSON response: ${e3.message}`);
    }
  }
}

/**
 * Custom POST request implementation using Node's native http module.
 * This bypasses the 30-second header timeout limitation of Node's built-in fetch.
 */
function postRequest(urlStr, data, timeoutMs = 900000) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const postData = JSON.stringify(data);
    
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData)
      }
    };

    const req = http.request(options, (res) => {
      let responseBody = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        responseBody += chunk;
      });
      res.on('end', () => {
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          statusText: res.statusMessage,
          json: async () => JSON.parse(responseBody)
        });
      });
    });
    
    // Disable socket inactivity timeout so LLM generation is never interrupted
    req.setTimeout(0);
    
    req.on('error', (err) => {
      reject(err);
    });
    
    req.write(postData);
    req.end();
  });
}
const CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const CLOUDFLARE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const IS_CLOUDFLARE = Boolean(CLOUDFLARE_ACCOUNT_ID && CLOUDFLARE_API_TOKEN);

const MODEL_LLM = process.env.MODEL_LLM || (IS_CLOUDFLARE ? '@cf/qwen/qwen2.5-coder-32b-instruct' : 'qwen2.5:14b');
// MODEL_LLM may name a Cloudflare model ("@cf/..."), which Ollama cannot run
const OLLAMA_MODEL_LLM = process.env.OLLAMA_MODEL_LLM || (MODEL_LLM.startsWith('@cf/') ? 'qwen2.5:14b' : MODEL_LLM);
const MODEL_EMBEDDING = process.env.MODEL_EMBEDDING || (IS_CLOUDFLARE ? '@cf/baai/bge-m3' : 'bge-m3');
const OLLAMA_NUM_CTX = parseInt(process.env.OLLAMA_NUM_CTX || '8192', 10);

/**
 * Generate Triage classification using local Qwen model.
 * @param {string} conversation - Chat conversation content.
 * @param {Array<{id: string, name: string, description: string}>} availableCategories - Dynamic categories list.
 * @returns {Promise<{category_id: string, priority: string, summary: string}>}
 */
export async function generateTriage(conversation, availableCategories = [], trainingExamples = [], segmentedClauses = []) {
  // Build dynamic categories text for LLM prompt
  const categoriesPromptList = availableCategories.map(
    c => `- "${c.id}": ${c.name} ${c.description ? `(${c.description})` : ''}`
  ).join('\n');

  let examplesPrompt = '';
  if (trainingExamples && trainingExamples.length > 0) {
    examplesPrompt = `\nVERIFIED EXAMPLES (human-approved classifications of similar chats):
${trainingExamples.map(ex => `Chat: "${ex.input_text}"
Output: ${ex.expected_output}`).join('\n\n')}\n`;
  }

  const clausesBlock = Array.isArray(segmentedClauses) && segmentedClauses.length > 0
    ? `\nPRE-SEGMENTED CLAUSES:\n${segmentedClauses.map((cl, idx) => `${idx + 1}. "${cl}"`).join('\n')}\n`
    : '';

  // Category definitions come 100% from the database (name + description), so the rules below stay domain-neutral
  const systemPrompt = `You are Sift AI, a customer-chat classification engine.
Analyze the customer chat and respond with ONE raw JSON object only (no markdown, no explanation).

LANGUAGE: every text value (summary, sub_category, root_cause, recommended_reply, ai_recommendation, problem_summary) MUST be Thai only.

AVAILABLE CATEGORIES (use the exact id; decide by each category's name and description):
${categoriesPromptList || '- "other": เรื่องอื่นๆ (สอบถามทั่วไป/ไม่ใช่ปัญหาของระบบ)'}
${examplesPrompt}
RULES
1. Split the chat into atomic customer statements (use PRE-SEGMENTED CLAUSES when given). Every statement must appear in exactly one "detected_issues" item.
2. One issue item = one category. If a sentence joins symptoms of different categories (e.g. with "และ", "แต่", "ทั้งที่", "แถม"), split it into separate items. Statements of the same category may be merged into one item. When a statement names a cause and the symptom it leads to (e.g. "ลืมรหัสผ่าน เข้าไม่ได้"), choose the category whose description names the cause (ลืมรหัสผ่าน), not the one that names the symptom (เข้าไม่ได้).
3. Never create an item from a bare noun phrase without a problem predicate (e.g. "การส่งอีเมลยืนยัน"); keep it with the statement it belongs to.
4. Give every item an "issue_type":
   - "problem": the customer reports something that failed, is missing, is wrong or is unfair (money not received, cannot log in, page stuck, complaint).
   - "question": the customer only asks for information or how to do something, without reporting a failure (e.g. how long a withdrawal takes, opening hours, which game pays, what new members get, whether a bonus needs turnover). Decide by what the customer says, not by the topic: a question about withdrawals is still a "question". Use the "other" category with urgency "low", unless a category's description says customers ask that kind of question (e.g. it says "ถามว่า…" or "ขอให้แนะนำ…"): then use that category, still with urgency "low".
   - "chitchat": greetings, thanks, a test message, or context with no request. Use the "other" category with urgency "low".
   A sentence that both asks and reports a failure is a "problem".
   Read each short statement together with the statements before it: "โหลดไม่ไป" right after a stuck-page complaint is the same stuck page.
5. Complaints about service quality, dissatisfaction and improvement suggestions belong to the category whose description covers complaints/feedback; requests for new features to the feature-request category when one exists.
6. Unauthorized account changes, suspected hacking, or requests to change bank account / phone / credentials are high-risk: urgency "high" or "urgent". When the customer's money is missing or at risk (a deposit or withdrawal not received, money deducted without the service, asking to freeze an account that holds a balance) the urgency is at least "high"; "urgent" when it comes with suspected hacking.
7. Top-level "category_id", "priority" and "urgency" describe the most severe real problem; if the chat has no real problem use "other" with priority "low".
8. "problem_summary" is the customer's own statement (verbatim or lightly trimmed), not a paraphrase of the whole chat.
9. Customers type fast on a phone: read misspellings, slang and missing spaces by what they mean, never as an unknown word. Common ones: "ฟาก"/"ผาก" = ฝาก, "ถอนตัง"/"เติมตัง"/"ตัง" = เงิน, "เติม" = ฝาก/เติมเงิน, "เครดิต" = ยอดเงินในบัญชี, "คับ"/"ครัฟ"/"ค่ะะ" = ครับ/ค่ะ, "ยุส"/"ยูส" = username, "บช." = บัญชี, "ล้อก"/"ล็อค" = ล็อก, "เข้า" (money) = ได้รับเงินแล้ว, "ไม่เข้า" = ยังไม่ได้รับเงิน. "ฟาก100" is a deposit of 100, not an unclear message. A line that is only an amount (e.g. "700 ครับ") is the amount of the deposit or withdrawal the chat is about.
10. Only state what the chat says. In summary, root_cause, recommended_reply and ai_recommendation never invent facts that are not in the conversation: no times or opening hours, no amounts, no system status (closed, under maintenance, delayed bank), no claim that something was already done ("เติมเครดิตให้แล้ว", "แก้ไขเรียบร้อย"), no policy or condition. root_cause is a possible cause for staff to check and must read as a possibility ("อาจ…", "ควรตรวจสอบ…"). recommended_reply acknowledges the problem and says staff will check, or asks for the information that is missing and fits the problems in the chat (e.g. username, amount, transfer slip or time of the transaction for a money problem; username or a screenshot for a login, password or website problem; never a transfer slip for a problem that is not about money, never an IP address or technical details); it never asks for a password, PIN, OTP or any secret (ask for the username, a screenshot or the transfer slip instead), never answers a question the conversation does not answer (whether an amount or action is allowed, which game to play, rules, times): it says staff will check and answer; it never promises a result and never describes what staff or the system did or saw (never "ได้ตรวจสอบให้แล้ว", "ระบบแจ้งว่า…", "พบปัญหา…", "ทันที"). Good: "ขออภัยในความไม่สะดวกค่ะ รบกวนแจ้งยูสเซอร์และส่งสลิปการโอนมา เจ้าหน้าที่จะตรวจสอบให้ค่ะ".

OUTPUT KEYS
category_id, sub_category (Thai), intent (refund|withdraw|deposit|register|verify|promotion|report_issue|complain|inquire|follow_up), root_cause (Thai, a possible cause for staff to check, phrased as a possibility), sentiment (โกรธ|ไม่พอใจ|สับสน|สงสัย|ชมเชย|ปกติ), urgency, priority (low|medium|high|urgent), department (Finance|Support|Developer|Marketing|Admin|Head Admin|VIP), summary (1 Thai sentence), keywords (2-4 Thai words), confidence (0-100), recommended_reply (1 polite Thai sentence, no invented facts), resolution (Solved|Pending|Escalated|Rejected|Duplicate), business_impact (Revenue Risk|Customer Risk|None), business_impact_score (0-100), ai_recommendation (Thai, actionable for support), detected_issues: [{ issue_no, problem_summary, issue_type (problem|question|chitchat), category_id, urgency, department }].
`;

  // Dynamically extract all valid category IDs from Supabase for this company to build strict enum
  const validCategoryIds = Array.from(new Set([
    ...availableCategories.map(c => c.id).filter(Boolean),
    ...availableCategories.map(c => (c.id || '').split(':').pop().trim()).filter(Boolean),
    'other'
  ]));

  const dynamicJsonSchema = {
    type: 'object',
    properties: {
      category_id: {
        type: 'string',
        enum: validCategoryIds
      },
      sub_category: { type: 'string' },
      intent: {
        type: 'string',
        enum: ['refund', 'withdraw', 'deposit', 'register', 'verify', 'promotion', 'report_issue', 'complain', 'inquire', 'follow_up']
      },
      root_cause: { type: 'string' },
      sentiment: {
        type: 'string',
        enum: ['โกรธ', 'ไม่พอใจ', 'สับสน', 'สงสัย', 'ชมเชย', 'ปกติ']
      },
      urgency: {
        type: 'string',
        enum: ['low', 'medium', 'high', 'urgent']
      },
      priority: {
        type: 'string',
        enum: ['low', 'medium', 'high', 'urgent']
      },
      department: {
        type: 'string',
        enum: ['Finance', 'Support', 'Developer', 'Marketing', 'Admin', 'Head Admin', 'VIP']
      },
      summary: { type: 'string' },
      keywords: {
        type: 'array',
        items: { type: 'string' }
      },
      confidence: { type: 'number' },
      recommended_reply: { type: 'string' },
      resolution: {
        type: 'string',
        enum: ['Solved', 'Pending', 'Escalated', 'Rejected', 'Duplicate']
      },
      business_impact: {
        type: 'string',
        enum: ['Revenue Risk', 'Customer Risk', 'None']
      },
      business_impact_score: { type: 'number' },
      ai_recommendation: { type: 'string' },
      detected_issues: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            issue_no: { type: 'integer' },
            problem_summary: { type: 'string' },
            issue_type: {
              type: 'string',
              enum: ['problem', 'question', 'chitchat']
            },
            category_id: {
              type: 'string',
              enum: validCategoryIds
            },
            urgency: {
              type: 'string',
              enum: ['low', 'medium', 'high', 'urgent']
            },
            department: {
              type: 'string',
              enum: ['Finance', 'Support', 'Developer', 'Marketing', 'Admin', 'Head Admin', 'VIP']
            }
          },
          required: ['problem_summary', 'issue_type', 'category_id', 'urgency', 'department']
        }
      }
    },
    required: [
      'category_id',
      'summary',
      'detected_issues'
    ]
  };

  try {
    let result;
    let promptTokens = null;
    let outputTokens = null;
    let contextOverflow = false;

    let usedJaika = false;
    if (isJaikaOnly() || (isJaikaAvailable() && Date.now() > jaikaTriageBackoffUntil)) {
      try {
        const jaikaRes = await jaikaChat([
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `Analyze this conversation:\n${conversation}${clausesBlock}` }
        ], {
          model: process.env.JAIKA_MODEL_CHAT || 'qwen2.5-14b',
          format: { type: 'json_object' },
          maxTokens: 2048,
          temperature: 0.1
        });
        result = repairAndParseJSON(jaikaRes.content);
        promptTokens = jaikaRes.promptTokens;
        outputTokens = jaikaRes.outputTokens;
        usedJaika = true;
      } catch (jaikaErr) {
        if (isJaikaOnly()) throw jaikaErr;
        console.warn(`⚠️ [AI Jaika Triage] Error (${jaikaErr.message}), backing off, falling back...`);
        result = undefined;
        jaikaTriageBackoffUntil = Date.now() + JAIKA_BACKOFF_MS;
      }
    }

    let usedModel = usedJaika ? (process.env.JAIKA_MODEL_CHAT || 'qwen2.5-14b') : null;
    const useOllamaOnFailure = triageOllamaFallback();

    if (!result && IS_CLOUDFLARE && (!useOllamaOnFailure || Date.now() > cfTriageBackoffUntil)) {
      try {
        const cfUrl = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/${MODEL_LLM}`;
        let response;
        try {
          response = await fetch(cfUrl, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${CLOUDFLARE_API_TOKEN}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: `Analyze this conversation:\n${conversation}${clausesBlock}` }
              ],
              max_tokens: 2048,
              temperature: 0.1
            }),
            signal: AbortSignal.timeout(CF_TRIAGE_TIMEOUT_MS)
          });
        } catch (netErr) {
          const err = new Error(`Cloudflare AI unreachable: ${netErr.message}`);
          err.cfStatus = 0;
          throw err;
        }

        if (!response.ok) {
          const errText = await response.text();
          const err = new Error(`Cloudflare AI error (${response.status}): ${errText}`);
          err.cfStatus = response.status;
          err.cfBody = errText;
          throw err;
        }

        const data = await response.json();
        const rawContent = data.result?.response;
        if (typeof rawContent === 'object' && rawContent !== null) {
          result = rawContent;
        } else {
          result = repairAndParseJSON(typeof rawContent === 'string' ? rawContent : JSON.stringify(data.result));
        }

        promptTokens = data.result?.usage?.prompt_tokens ?? null;
        outputTokens = data.result?.usage?.completion_tokens ?? null;
        usedModel = MODEL_LLM;
      } catch (cfErr) {
        if (!useOllamaOnFailure) throw cfErr;
        cfTriageBackoffUntil = cloudflareTriageBackoffUntil(cfErr.cfStatus ?? 0, cfErr.cfBody ?? cfErr.message);
        const until = new Date(cfTriageBackoffUntil + 7 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
        console.warn(`⚠️ [Cloudflare Triage] ${cfErr.message.slice(0, 200)} -> using local Ollama (${OLLAMA_MODEL_LLM}) until ${until} ICT`);
        const quotaGone = cfErr.cfStatus === 429 || /4006/.test(String(cfErr.cfBody ?? ''));
        alertTeam('cloudflare_fallback', quotaGone ? 'โควตา Cloudflare AI หมด สลับไปใช้ Ollama บนเครื่อง (ช้ากว่ามาก)' : 'Cloudflare AI ใช้ไม่ได้ สลับไปใช้ Ollama บนเครื่อง (ช้ากว่ามาก)', [
          `ใช้ Ollama ไปจนถึง ${until} น.`, `สาเหตุ: ${shortError(cfErr)}`
        ], { cooldownMin: 60 });
        result = undefined;
      }
    }

    if (!result) {
      const response = await postRequest(`${OLLAMA_URL}/api/chat`, {
        model: OLLAMA_MODEL_LLM,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `Analyze this conversation:\n${conversation}${clausesBlock}` }
        ],
        stream: false,
        keep_alive: process.env.OLLAMA_KEEP_ALIVE || '60m',
        format: dynamicJsonSchema,
        options: {
          num_ctx: OLLAMA_NUM_CTX,
          temperature: 0.1
        }
      }, 900000);

      if (!response.ok) {
        throw new Error(`Ollama API error: ${response.statusText}`);
      }

      const data = await response.json();
      const content = data.message?.content?.trim();

      // Ollama silently truncates the prompt when it exceeds num_ctx: surface it so it can be tuned
      promptTokens = data.prompt_eval_count ?? null;
      outputTokens = data.eval_count ?? null;
      contextOverflow = promptTokens !== null && outputTokens !== null && promptTokens + outputTokens >= OLLAMA_NUM_CTX - 16;
      if (contextOverflow) {
        console.warn(`⚠️ [Ollama] Context window nearly/fully used (${promptTokens} prompt + ${outputTokens} output >= num_ctx ${OLLAMA_NUM_CTX}). Increase OLLAMA_NUM_CTX.`);
      }
      
      result = repairAndParseJSON(content);
      usedModel = `ollama:${OLLAMA_MODEL_LLM}`;
    }

    // Dynamically match category_id against availableCategories (supporting direct ID, clean key suffix, and name match)
    let category_id = result.category_id;
    const cleanKey = (category_id || '').split(':').pop().trim().toLowerCase();
    
    const matchedCategory = availableCategories.find(c => {
      const cCleanKey = (c.id || '').split(':').pop().trim().toLowerCase();
      const cName = (c.name || '').toLowerCase();
      return (
        c.id === category_id ||
        cCleanKey === cleanKey ||
        cName === (category_id || '').toLowerCase() ||
        cName.includes(cleanKey)
      );
    });

    if (matchedCategory) {
      category_id = matchedCategory.id;
    } else {
      // Dynamic fallback to the company's 'other' category, never blind first category
      const otherCategory = availableCategories.find(c => {
        const cCleanKey = (c.id || '').split(':').pop().trim().toLowerCase();
        return cCleanKey === 'other';
      });
      category_id = otherCategory ? otherCategory.id : 'other';
    }

    // Post-processing: Strip Chinese/CJK characters from all text fields
    // Qwen is a Chinese-trained model and sometimes outputs Chinese text
    const sanitizeChinese = (text) => {
      if (typeof text !== 'string') return text;
      // Remove CJK Unified Ideographs, CJK punctuation, and common Chinese punctuation
      return text
        .replace(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u2e80-\u2eff\u3000-\u303f\uff01-\uff60\u3002\uff0c\uff1a\uff1b\uff1f\uff01\u201c\u201d\u2018\u2019\u300a\u300b\u3010\u3011\u2014\u2026\uff08\uff09]/g, '')
        .replace(/\s{2,}/g, ' ')  // collapse multiple spaces
        .trim();
    };

    // Apply sanitization to detected_issues as well
    const sanitizedIssues = (result.detected_issues || []).map(issue => ({
      ...issue,
      summary: issue.summary ? sanitizeChinese(issue.summary) : issue.summary,
      problem_summary: issue.problem_summary ? sanitizeChinese(issue.problem_summary) : issue.problem_summary,
      recommended_reply: issue.recommended_reply ? guardReplyClaims(guardReplySecrets(sanitizeChinese(issue.recommended_reply))) : issue.recommended_reply,
      root_cause: issue.root_cause ? sanitizeChinese(issue.root_cause) : issue.root_cause,
      ai_recommendation: issue.ai_recommendation ? sanitizeChinese(issue.ai_recommendation) : issue.ai_recommendation,
    }));

    // Smart summary: if main summary is empty after sanitization, build from detected issues
    let mainSummary = sanitizeChinese(result.summary || '');
    if (!mainSummary || mainSummary.length < 3) {
      // Build summary from detected issues
      const issueSummaries = sanitizedIssues
        .map(iss => sanitizeChinese(iss.problem_summary || iss.summary || ''))
        .filter(s => s && s.length > 1);
      mainSummary = issueSummaries.length > 0
        ? issueSummaries.join(', ')
        : 'ไม่สามารถสรุปบทสนทนาได้';
    }

    return {
      category_id,
      priority: result.priority || 'medium',
      summary: mainSummary,
      sub_category: sanitizeChinese(result.sub_category || 'ทั่วไป'),
      intent: result.intent || 'inquire',
      root_cause: sanitizeChinese(result.root_cause || 'ไม่ทราบสาเหตุแน่ชัด'),
      sentiment: sanitizeChinese(result.sentiment || 'ปกติ'),
      urgency: result.urgency || 'medium',
      department: result.department || 'Support',
      keywords: result.keywords || [],
      confidence: typeof result.confidence === 'number' ? result.confidence : 80.0,
      recommended_reply: guardReplyClaims(guardReplySecrets(sanitizeChinese(result.recommended_reply || 'สวัสดีค่ะ ทีมงานกำลังอยู่ระหว่างตรวจสอบความผิดพลาดของระบบ รบกวนรอสักครู่ค่ะ'))),
      resolution: result.resolution || 'Pending',
      business_impact: result.business_impact || 'None',
      business_impact_score: typeof result.business_impact_score === 'number' ? result.business_impact_score : 0.0,
      ai_recommendation: sanitizeChinese(result.ai_recommendation || 'แนะนำตรวจสอบปัญหาระบบทั่วไป'),
      detected_issues: sanitizedIssues,
      _meta: {
        model: usedModel,
        num_ctx: OLLAMA_NUM_CTX,
        prompt_tokens: promptTokens,
        output_tokens: outputTokens,
        context_overflow: contextOverflow
      }
    };
  } catch (error) {
    console.error('Error generating triage from Ollama:', error);
    throw error;
  }
}

/**
 * Generate vector embedding using local BGE-M3 model.
 * @param {string} text - The input text to embed.
 * @returns {Promise<number[]>} - 1024 dimension vector.
 */
let jaikaEmbBackoffUntil = 0;
let cfEmbBackoffUntil = 0;

export async function getEmbedding(text) {
  try {
    if (isJaikaOnly()) return await jaikaEmbedding(text);
    if (isJaikaAvailable() && Date.now() > jaikaEmbBackoffUntil) {
      try {
        return await jaikaEmbedding(text);
      } catch (jaikaErr) {
        console.warn(`⚠️ [AI Jaika Embedding] Error (${jaikaErr.message}), backing off...`);
        jaikaEmbBackoffUntil = Date.now() + JAIKA_BACKOFF_MS;
      }
    }

    if (IS_CLOUDFLARE && Date.now() > cfEmbBackoffUntil) {
      try {
        const cfUrl = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/${MODEL_EMBEDDING}`;
        const response = await fetch(cfUrl, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${CLOUDFLARE_API_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            text: [text]
          }),
          signal: AbortSignal.timeout(5000)
        });

        if (response.ok) {
          const data = await response.json();
          if (data.result && data.result.data && data.result.data[0]) {
            return data.result.data[0];
          }
        }
        console.warn('⚠️ [Cloudflare Embedding] Unavailable, backing off 30m to local Ollama bge-m3...');
        cfEmbBackoffUntil = Date.now() + 30 * 60 * 1000;
      } catch (e) {
        console.warn('⚠️ [Cloudflare Embedding] Error, backing off 10m to local Ollama bge-m3...');
        cfEmbBackoffUntil = Date.now() + 10 * 60 * 1000;
      }
    }

    const response = await fetch(`${OLLAMA_URL}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL_EMBEDDING.startsWith('@cf/') ? 'bge-m3:latest' : MODEL_EMBEDDING,
        prompt: text,
        keep_alive: process.env.OLLAMA_KEEP_ALIVE || '60m'
      })
    });

    if (!response.ok) {
      throw new Error(`Ollama Embeddings API error: ${response.statusText}`);
    }

    const data = await response.json();
    if (!data.embedding) {
      throw new Error('Ollama response did not contain "embedding" field');
    }

    return data.embedding;
  } catch (error) {
    console.warn('Warning: Embedding generation skipped/failed:', error.message);
    return null;
  }
}
