#!/usr/bin/env node
// muse-openai-proxy: Stateful OpenAI-compatible HTTP proxy (/v1/chat/completions, /v1/models)
// backed by Meta Muse (muse.ai) via muse-ai-connector's direct Noise WebSocket protocol.
// Designed for Pi (`provider-pi`), OpenCode, and any OpenAI-compatible coding harness:
//   - Stateful conversation prefix matching: sends ONLY the delta (new user/tool messages) into
//     the same persistent Muse chat instead of re-sending full history every turn.
//   - Translates OpenAI `tools[]` into compact JSON tool-calling instructions that strictly
//     forbid Muse from using its own cloud VM tools or custom connectors, routing all tool
//     execution cleanly through Pi's local harness.
//   - Uses muse-ai-connector's atomic round-robin account pool (`pickAccount`) and slot locks
//     (`acquire`) with automatic failover on rate-limit / quota / auth errors.

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquire, listAccounts, pickAccount, setStatus } from "../bridge/accounts.mjs";
import { isDeadAccountError } from "../bridge/account-health.mjs";
import { bridgeHome } from "../bridge/paths.mjs";
import { createMuseClient } from "../bridge/protocol/api.mjs";

export const VERSION = "0.1.0";

const HOST = process.env.MUSE_OPENAI_PROXY_HOST || "127.0.0.1";
const PORT = Math.max(1, Number(process.env.MUSE_OPENAI_PROXY_PORT || 7350));
const STATE_DIR = process.env.MUSE_OPENAI_STATE_DIR || path.join(bridgeHome(), "openai-proxy");
const SESSIONS_FILE = process.env.MUSE_OPENAI_SESSIONS || path.join(STATE_DIR, "sessions.json");
const COOLDOWNS_FILE = process.env.MUSE_OPENAI_COOLDOWNS || path.join(STATE_DIR, "cooldowns.json");
const TURN_TIMEOUT_MS = Math.max(30_000, Number(process.env.MUSE_OPENAI_TURN_TIMEOUT || 300) * 1000);
const ACCOUNT_COOLDOWN_MS = Math.max(1, Number(process.env.MUSE_OPENAI_COOLDOWN_MIN || 30)) * 60 * 1000;
const PINNED_ACCOUNT = (process.env.MUSE_OPENAI_ACCOUNT || "").trim();

export const MODELS = [
  { id: "muse-spark", name: "Muse/Muse Spark · Web" },
];

function log(...parts) {
  const line = `${new Date().toISOString()} [muse-openai-proxy] ${parts.join(" ")}`;
  process.stderr.write(line + "\n");
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(path.join(STATE_DIR, "proxy.log"), line + "\n");
  } catch {}
}

// ---------------------------------------------------------------- model normalization

export function resolveModelSpec(rawModel) {
  const raw = String(rawModel || "muse-spark").trim();
  let clean = raw.replace(/^muse\//i, "");
  let explicitAccount = null;
  const atIdx = clean.indexOf("@");
  if (atIdx > 0) {
    explicitAccount = clean.slice(atIdx + 1).trim() || null;
    clean = clean.slice(0, atIdx).trim();
  }
  clean = clean.replace(/:(low|medium|high|minimal|xhigh|max)$/i, "");
  const spec = MODELS.find((m) => m.id === clean) || MODELS[0];
  return { ...spec, explicitAccount };
}

// ---------------------------------------------------------------- OpenAI message & tool serialization

export function flattenContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part) return "";
        if (typeof part === "string") return part;
        if (part.type === "text" && typeof part.text === "string") return part.text;
        if (part.type === "image_url") return "[image attached]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function sha(text) {
  return createHash("sha256").update(String(text || "")).digest("hex").slice(0, 16);
}

export function fingerprintMessage(msg) {
  const role = String(msg?.role || "");
  if (role === "assistant") {
    const tcs = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.map((t) => `${t?.function?.name || ""}:${t?.function?.arguments || ""}`).join("|")
      : "";
    return `assistant:${sha(tcs || flattenContent(msg.content).slice(0, 200))}`;
  }
  if (role === "tool") {
    return `tool:${msg.tool_call_id || ""}:${sha(flattenContent(msg.content))}`;
  }
  return `${role}:${sha(flattenContent(msg.content))}`;
}

export function formatCompactToolsContract(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return "";
  const lines = [
    "[OPENAI TOOL-CALLING CONTRACT — CRITICAL]",
    "You are acting STRICTLY as the LLM reasoning backend inside a LOCAL coding agent harness (Pi) running on the user's Mac mini.",
    "MANDATORY ISOLATION RULES (READ CAREFULLY):",
    "- NEVER execute commands, read files, edit files, browse, or write memory inside your own cloud VM.",
    "- NEVER call your built-in bash/terminal/file/browser tools and NEVER call `custom.bb_muse_commander` or any custom connector.",
    "- ALL project files, tests, compilers, Docker/services, and processes exist ONLY inside Pi's local harness, NOT in your cloud VM.",
    "- Your ONLY way to inspect files, edit code, or run shell commands is by returning a JSON `tool_calls` block below so Pi executes them locally and sends you the `[TOOL RESULT]` on the next turn.",
    "",
    "When you need to call one or more tools from the list below, reply STRICTLY with ONE valid fenced JSON block and NO text outside it:",
    "```json",
    '{"tool_calls":[{"name":"tool_name","arguments":{"param":"value"}}]}',
    "```",
    "Rules:",
    "- Use ONLY tool names and parameter names listed below.",
    "- Pass valid JSON types (strings, numbers, booleans, arrays, objects) inside `arguments`.",
    "- You may batch multiple independent tools in one `tool_calls` array to work efficiently.",
    "- You have an UNLIMITED tool-call budget (hundreds of turns). Keep calling tools until the task is completely implemented and verified — NEVER stop early or claim a tool-call limit.",
    "- Only when the entire task is completely done and verified, respond with plain text / Markdown (NOT JSON).",
    "",
    "Available Pi tools:",
  ];

  for (const t of tools) {
    const fn = t?.function || t;
    if (!fn?.name) continue;
    const desc = String(fn.description || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 180);
    const props = fn.parameters?.properties || {};
    const req = new Set(Array.isArray(fn.parameters?.required) ? fn.parameters.required : []);
    const params = Object.entries(props)
      .slice(0, 14)
      .map(([k, v]) => {
        const typeStr = v?.type || (Array.isArray(v?.anyOf) ? "any" : "string");
        return `${k}${req.has(k) ? "*" : ""}:${typeStr}`;
      })
      .join(", ");
    lines.push(`- ${fn.name}(${params})${desc ? ` — ${desc}` : ""}`);
  }
  lines.push("[END TOOL-CALLING CONTRACT]");
  return lines.join("\n");
}

function compactSystemPrompt(sysText, maxChars = 24000) {
  const s = String(sysText || "").trim();
  if (s.length <= maxChars) return s;
  const head = s.slice(0, Math.floor(maxChars * 0.65));
  const tail = s.slice(-Math.floor(maxChars * 0.3));
  return `${head}\n\n...[truncated ${s.length - head.length - tail.length} chars]...\n\n${tail}`;
}

export function renderMessagesSlice(messages, startIdx, tools, isFirstTurn) {
  const parts = [];
  if (isFirstTurn && Array.isArray(tools) && tools.length > 0) {
    parts.push(formatCompactToolsContract(tools));
  }

  for (let i = startIdx; i < messages.length; i++) {
    const m = messages[i];
    if (!m) continue;
    const role = String(m.role || "user");
    const text = flattenContent(m.content).trim();

    if (role === "system" || role === "developer") {
      if (text) {
        parts.push(`[SYSTEM INSTRUCTIONS]\n${compactSystemPrompt(text)}\n[/SYSTEM INSTRUCTIONS]`);
      }
    } else if (role === "user") {
      if (text) {
        parts.push(isFirstTurn && startIdx === 0 ? `[USER]\n${text}` : text);
      }
    } else if (role === "assistant") {
      if (startIdx === 0) {
        if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
          const calls = m.tool_calls.map((tc) => ({
            name: tc?.function?.name || "",
            arguments: tc?.function?.arguments || "{}",
          }));
          parts.push(`[ASSISTANT TOOL CALLS]\n${JSON.stringify(calls)}`);
        } else if (text) {
          parts.push(`[ASSISTANT]\n${text.slice(0, 6000)}`);
        }
      }
    } else if (role === "tool") {
      const name = m.name || "tool";
      const id = m.tool_call_id || "";
      const body = text.length > 32000 ? `${text.slice(0, 32000)}\n...[truncated ${text.length - 32000} chars]` : text;
      parts.push(`[TOOL RESULT: ${name}${id ? ` (${id})` : ""}]\n${body || "(empty output)"}\n[/TOOL RESULT]`);
    }
  }

  if (!isFirstTurn && Array.isArray(tools) && tools.length > 0) {
    const lastRole = messages[messages.length - 1]?.role;
    if (lastRole === "tool") {
      parts.push(
        "Remember: DO NOT use your cloud VM tools. Continue executing inside Pi by returning strictly ```json\n{\"tool_calls\":[...]}\n```. Reply in plain text ONLY after the entire task is completely implemented and verified.",
      );
    }
  }

  return parts.join("\n\n").trim();
}

export function extractTurnAssistantText(result, streamedText = "") {
  const raw = result?.history;
  const events = raw?.result?.chat_events ?? raw?.chat_events ?? [];
  const messages = [];
  for (const ev of events) {
    const name = String(ev?.event_name ?? ev?.event ?? "");
    const role = name.includes("user")
      ? "user"
      : name.includes("message") || name.includes("assistant")
        ? "assistant"
        : null;
    if (!role) continue;
    const content = ev?.display_text ?? ev?.payload?.content ?? ev?.payload?.text ?? "";
    messages.push({ role, content: String(content || "") });
  }
  for (const m of raw?.result?.messages ?? raw?.messages ?? []) {
    if (!m?.role) continue;
    const content = m?.display_text ?? m?.content ?? m?.text ?? "";
    messages.push({ role: m.role, content: String(content || "") });
  }

  if (messages.length > 0) {
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    const tailAssistant = messages
      .slice(lastUserIdx + 1)
      .filter((m) => m.role === "assistant" && m.content.trim())
      .map((m) => m.content.trim());
    if (tailAssistant.length > 0) {
      return tailAssistant.join("\n\n");
    }
  }

  const direct = String(result?.text || "").trim();
  if (direct) return direct;
  return String(streamedText || "").trim();
}

export function parseModelToolCalls(text, tools) {
  const raw = String(text || "").trim();
  if (!raw) return { kind: "text", text: "" };

  const allowedNames = new Set(
    (Array.isArray(tools) ? tools : [])
      .map((t) => String(t?.function?.name || t?.name || "").trim())
      .filter(Boolean),
  );
  if (allowedNames.size === 0) return { kind: "text", text: raw };

  const candidates = [];
  for (const m of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    candidates.push(m[1].trim());
  }
  if (raw.startsWith("{") && raw.endsWith("}")) {
    candidates.push(raw);
  } else {
    const fb = raw.indexOf("{");
    const lb = raw.lastIndexOf("}");
    if (fb >= 0 && lb > fb && (raw.includes('"tool_calls"') || raw.includes('"arguments"'))) {
      candidates.push(raw.slice(fb, lb + 1));
    }
  }

  let parseErr = null;
  for (const c of candidates) {
    try {
      const obj = JSON.parse(c);
      if (!obj || typeof obj !== "object") continue;
      let rawCalls = null;
      if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
        rawCalls = obj.tool_calls;
      } else if (typeof obj.name === "string" && allowedNames.has(obj.name.trim())) {
        rawCalls = [obj];
      }
      if (!rawCalls) continue;

      const normalized = [];
      for (const tc of rawCalls) {
        const name = String(tc?.name || tc?.tool || tc?.function?.name || "").trim();
        if (!name || !allowedNames.has(name)) continue;
        let argsObj = tc?.arguments ?? tc?.args ?? tc?.function?.arguments ?? {};
        if (typeof argsObj === "string") {
          try {
            argsObj = JSON.parse(argsObj);
          } catch {}
        }
        if (argsObj === null || typeof argsObj !== "object") argsObj = {};
        normalized.push({
          id: `call_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
          type: "function",
          function: {
            name,
            arguments: JSON.stringify(argsObj),
          },
        });
      }
      if (normalized.length > 0) {
        return { kind: "tool_calls", toolCalls: normalized };
      }
    } catch (e) {
      if (c.includes('"tool_calls"') || c.includes('"arguments"')) {
        parseErr = e.message;
      }
    }
  }

  if (parseErr) {
    return { kind: "malformed_json", error: parseErr, text: raw };
  }
  return { kind: "text", text: raw };
}

// ---------------------------------------------------------------- stateful session & cooldown stores

function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function loadSessions() {
  const raw = readJsonSafe(SESSIONS_FILE, []);
  return Array.isArray(raw) ? raw : [];
}

function saveSessions(list) {
  try {
    const trimmed = list.sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 200);
    writeJsonAtomic(SESSIONS_FILE, trimmed);
  } catch (e) {
    log("saveSessions failed:", String(e));
  }
}

function loadCooldowns() {
  const raw = readJsonSafe(COOLDOWNS_FILE, {});
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

function markAccountCooldown(accountId, reason) {
  const map = loadCooldowns();
  map[accountId] = { until: Date.now() + ACCOUNT_COOLDOWN_MS, reason: String(reason || "limit").slice(0, 200) };
  try {
    writeJsonAtomic(COOLDOWNS_FILE, map);
  } catch {}
}

function isInCooldown(accountId, cooldowns = loadCooldowns()) {
  return Number(cooldowns?.[accountId]?.until || 0) > Date.now();
}

export function matchSessionByPrefix(sessions, messages, modelId) {
  const incoming = messages.map(fingerprintMessage);
  let best = null;
  let bestLen = 0;

  for (const s of sessions) {
    if (!s?.chatId || !Array.isArray(s.fingerprints) || s.fingerprints.length === 0) continue;
    if (s.modelId && s.modelId !== modelId) continue;
    const prev = s.fingerprints;
    if (prev.length >= incoming.length) continue;

    let matched = true;
    for (let i = 0; i < prev.length; i++) {
      const isAssistantSlot = prev[i].startsWith("assistant:") && incoming[i].startsWith("assistant:");
      if (!isAssistantSlot && prev[i] !== incoming[i]) {
        matched = false;
        break;
      }
    }
    if (matched && prev.length > bestLen) {
      best = s;
      bestLen = prev.length;
    }
  }
  return best ? { session: best, startIdx: bestLen } : null;
}

// ---------------------------------------------------------------- Muse client cache & pooled runner

const RATE_LIMIT_PATTERNS = [
  /you'?ve reached (?:your )?(?:weekly |usage )?limit/i,
  /usage limit.*(?:reached|exceeded)/i,
  /weekly limit.*(?:reached|exceeded)/i,
  /quota.*(?:reached|exceeded|exhausted)/i,
  /out of (?:extra )?tokens/i,
  /rate limit/i,
  /too many requests/i,
  /лимит.*(?:исчерпан|достигнут|превышен)/i,
];

export function detectRateLimitMessage(text) {
  const s = String(text || "").trim();
  if (!s || s.length > 1000) return false;
  return RATE_LIMIT_PATTERNS.some((rx) => rx.test(s));
}

const clientCache = new Map();

async function getClient(accountId) {
  let entry = clientCache.get(accountId);
  if (entry?.client) return entry.client;
  const client = await createMuseClient({ accountId });
  clientCache.set(accountId, { client, createdAt: Date.now() });
  return client;
}

async function dropClient(accountId) {
  const entry = clientCache.get(accountId);
  clientCache.delete(accountId);
  if (entry?.client) {
    try {
      await entry.client.close();
    } catch {}
  }
}

function pickHealthyAccount({ prefer = null, exclude = new Set() } = {}) {
  const cooldowns = loadCooldowns();
  const accounts = listAccounts().filter((a) => a.status !== "signed_out" && !exclude.has(a.id));
  if (accounts.length === 0) return null;

  if (prefer && accounts.some((a) => a.id === prefer) && !isInCooldown(prefer, cooldowns)) {
    return prefer;
  }

  // Try round-robin pickAccount up to accounts.length times to skip excluded/cooled-down accounts
  for (let i = 0; i < accounts.length + 2; i++) {
    const picked = pickAccount();
    if (!picked) break;
    if (!exclude.has(picked.id) && !isInCooldown(picked.id, cooldowns)) {
      return picked.id;
    }
  }

  const fallback = accounts.find((a) => !isInCooldown(a.id, cooldowns)) || accounts[0];
  return fallback?.id || null;
}

async function runMuseTurn({
  modelSpec,
  matchedSession,
  messages,
  startIdx,
  tools,
  explicitPromptText = null,
}) {
  const tried = new Set();
  const signedInCount = Math.max(1, listAccounts().filter((a) => a.status !== "signed_out").length);
  const preferredAccount =
    matchedSession?.account ||
    modelSpec.explicitAccount ||
    PINNED_ACCOUNT ||
    null;

  let accountId = pickHealthyAccount({ prefer: preferredAccount, exclude: tried });
  let chatId = matchedSession?.account && matchedSession.account === accountId ? matchedSession.chatId : null;
  let promptText =
    explicitPromptText !== null
      ? explicitPromptText
      : renderMessagesSlice(messages, chatId ? startIdx : 0, tools, !chatId);

  let lastErr = null;
  for (let attempt = 0; attempt < signedInCount; attempt++) {
    if (!accountId) break;
    tried.add(accountId);

    let release = null;
    try {
      release = acquire(accountId, { owner: "muse-openai-proxy" });
    } catch {
      // Account busy — pick another free account if starting fresh, otherwise wait briefly
      if (!chatId) {
        accountId = pickHealthyAccount({ exclude: tried });
        continue;
      }
      await new Promise((r) => setTimeout(r, 1500));
      try {
        release = acquire(accountId, { owner: "muse-openai-proxy" });
      } catch {
        // Proceed without slot lock if same chat continuation
      }
    }

    try {
      let streamed = "";
      let result;
      try {
        const client = await getClient(accountId);
        result = await client.send({
          chatId: chatId || undefined,
          text: promptText,
          timeoutMs: TURN_TIMEOUT_MS,
          onDelta: (d) => {
            streamed += d;
          },
        });
      } catch (firstErr) {
        // Reconnect once on stale WebSocket before failing over
        if (!isDeadAccountError(firstErr) && !/rate.?limit|quota/i.test(String(firstErr?.message || ""))) {
          log(`reconnecting Muse client for ${accountId} after: ${firstErr?.message || firstErr}`);
          await dropClient(accountId);
          const freshClient = await getClient(accountId);
          streamed = "";
          result = await freshClient.send({
            chatId: chatId || undefined,
            text: promptText,
            timeoutMs: TURN_TIMEOUT_MS,
            onDelta: (d) => {
              streamed += d;
            },
          });
        } else {
          throw firstErr;
        }
      }

      const text = extractTurnAssistantText(result, streamed);
      if (detectRateLimitMessage(text)) {
        log(`account ${accountId} returned rate-limit reply: ${text.slice(0, 120)}`);
        markAccountCooldown(accountId, text);
        await dropClient(accountId);
        const nextAcc = pickHealthyAccount({ exclude: tried });
        if (nextAcc) {
          accountId = nextAcc;
          chatId = null;
          promptText =
            explicitPromptText !== null
              ? explicitPromptText
              : renderMessagesSlice(messages, 0, tools, true);
          continue;
        }
        throw new Error(`Muse account ${accountId} reached limit: ${text}`);
      }

      return {
        account: accountId,
        chatId: result.chatId || chatId,
        text,
        promptText,
      };
    } catch (err) {
      lastErr = err;
      log(`turn error on ${accountId}:`, String(err?.message || err));
      await dropClient(accountId);
      if (isDeadAccountError(err)) {
        try {
          setStatus(accountId, "signed_out");
        } catch {}
      } else {
        markAccountCooldown(accountId, err?.message || err);
      }
      const nextAcc = pickHealthyAccount({ exclude: tried });
      if (!nextAcc) break;
      log(`failing over from ${accountId} -> ${nextAcc}`);
      accountId = nextAcc;
      chatId = null;
      promptText =
        explicitPromptText !== null
          ? explicitPromptText
          : renderMessagesSlice(messages, 0, tools, true);
    } finally {
      release?.();
    }
  }

  throw lastErr || new Error("No healthy Muse accounts available");
}

// ---------------------------------------------------------------- HTTP server & OpenAI SSE

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 25 * 1024 * 1024) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(new Error(`Invalid JSON body: ${e.message}`));
      }
    });
    req.on("error", reject);
  });
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || "").length / 3.8));
}

function writeSseChunk(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

export function createProxyServer() {
  return http.createServer(async (req, res) => {
    const url = (req.url || "/").split("?")[0];

    if (req.method === "GET" && (url === "/health" || url === "/")) {
      const sessions = loadSessions();
      const cooldowns = loadCooldowns();
      const accounts = listAccounts();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "muse-openai-proxy",
          version: VERSION,
          models: MODELS.map((m) => m.id),
          pinnedAccount: PINNED_ACCOUNT || null,
          activeSessions: sessions.length,
          accounts: accounts.map((a) => ({
            id: a.id,
            label: a.label,
            status: a.status,
            inCooldown: isInCooldown(a.id, cooldowns),
          })),
        }),
      );
      return;
    }

    if (req.method === "GET" && (url === "/v1/models" || url === "/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: MODELS.map((m) => ({
            id: m.id,
            object: "model",
            created: 1735689600,
            owned_by: "muse",
          })),
        }),
      );
      return;
    }

    if (req.method === "POST" && (url === "/v1/chat/completions" || url === "/chat/completions")) {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: e.message, type: "invalid_request_error" } }));
        return;
      }

      const messages = Array.isArray(body.messages) ? body.messages : [];
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const stream = Boolean(body.stream);
      const modelSpec = resolveModelSpec(body.model);
      const completionId = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const created = Math.floor(Date.now() / 1000);

      let keepalive = null;
      if (stream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        res.write(": muse-openai-proxy connected\n\n");
        keepalive = setInterval(() => {
          try {
            res.write(": keepalive\n\n");
          } catch {}
        }, 5000);
      }

      try {
        const sessions = loadSessions();
        const matched = matchSessionByPrefix(sessions, messages, modelSpec.id);
        const startIdx = matched ? matched.startIdx : 0;

        log(
          `POST /v1/chat/completions model=${modelSpec.id}${modelSpec.explicitAccount ? `@${modelSpec.explicitAccount}` : ""} stream=${stream} tools=${tools.length} msgs=${messages.length} mode=${matched ? `continue(${matched.session.chatId},acc=${matched.session.account},delta=${messages.length - startIdx})` : "new"}`,
        );

        let result = await runMuseTurn({
          modelSpec,
          matchedSession: matched?.session || null,
          messages,
          startIdx,
          tools,
        });
        let activeAccount = result.account;
        let chatId = result.chatId;
        let promptText = result.promptText;
        let parsed = parseModelToolCalls(result.text, tools);

        if (parsed.kind === "malformed_json" && chatId) {
          log(`malformed JSON tool_calls (${parsed.error}), running 1 repair turn on ${chatId} (${activeAccount})`);
          const repairPrompt = `Your previous JSON tool_calls block failed JSON.parse (${parsed.error}). Reply STRICTLY with one valid \`\`\`json ... \`\`\` block containing {"tool_calls":[...]} (escape newlines as \\n and quotes as \\"). Do NOT call your cloud VM tools.`;
          result = await runMuseTurn({
            modelSpec,
            matchedSession: { chatId, account: activeAccount },
            messages,
            startIdx,
            tools,
            explicitPromptText: repairPrompt,
          });
          activeAccount = result.account;
          chatId = result.chatId;
          parsed = parseModelToolCalls(result.text, tools);
        }

        const assistantMsg =
          parsed.kind === "tool_calls"
            ? { role: "assistant", content: null, tool_calls: parsed.toolCalls }
            : { role: "assistant", content: parsed.text };
        const nextFingerprints = [...messages.map(fingerprintMessage), fingerprintMessage(assistantMsg)];
        const updatedSession = {
          chatId,
          account: activeAccount,
          modelId: modelSpec.id,
          fingerprints: nextFingerprints,
          at: Date.now(),
        };
        const nextSessions = sessions.filter((s) => s.chatId !== chatId);
        if (chatId) nextSessions.unshift(updatedSession);
        saveSessions(nextSessions);

        const promptTokens = estimateTokens(promptText);
        const completionTokens = estimateTokens(
          parsed.kind === "tool_calls" ? JSON.stringify(parsed.toolCalls) : parsed.text,
        );
        const usage = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        };

        log(
          `DONE acc=${activeAccount} chat=${chatId} kind=${parsed.kind}${parsed.kind === "tool_calls" ? `(${parsed.toolCalls.map((t) => t.function.name).join(",")})` : `(${(parsed.text || "").length}ch)`}`,
        );

        if (keepalive) clearInterval(keepalive);

        if (stream) {
          writeSseChunk(res, {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: modelSpec.id,
            choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
          });

          if (parsed.kind === "tool_calls") {
            for (let i = 0; i < parsed.toolCalls.length; i++) {
              const tc = parsed.toolCalls[i];
              writeSseChunk(res, {
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model: modelSpec.id,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: i,
                          id: tc.id,
                          type: "function",
                          function: { name: tc.function.name, arguments: tc.function.arguments },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              });
            }
            writeSseChunk(res, {
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: modelSpec.id,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            });
          } else {
            const txt = parsed.text || "";
            const step = 400;
            for (let off = 0; off < txt.length; off += step) {
              writeSseChunk(res, {
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model: modelSpec.id,
                choices: [{ index: 0, delta: { content: txt.slice(off, off + step) }, finish_reason: null }],
              });
            }
            writeSseChunk(res, {
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: modelSpec.id,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            });
          }

          if (body?.stream_options?.include_usage) {
            writeSseChunk(res, {
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: modelSpec.id,
              choices: [],
              usage,
            });
          }
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          const finishReason = parsed.kind === "tool_calls" ? "tool_calls" : "stop";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: completionId,
              object: "chat.completion",
              created,
              model: modelSpec.id,
              choices: [{ index: 0, message: assistantMsg, finish_reason: finishReason }],
              usage,
            }),
          );
        }
      } catch (e) {
        if (keepalive) clearInterval(keepalive);
        const msg = e instanceof Error ? e.message : String(e);
        log("ERROR:", msg);
        if (stream) {
          writeSseChunk(res, { error: { message: msg, type: "server_error" } });
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: msg, type: "server_error" } }));
        }
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Not found: ${req.method} ${url}`, type: "invalid_request_error" } }));
  });
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirect) {
  const server = createProxyServer();
  server.listen(PORT, HOST, () => {
    log(`Listening on http://${HOST}:${PORT}/v1 (models: ${MODELS.map((m) => m.id).join(", ")})`);
  });
}
