import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import zlib from "node:zlib";
import WebSocket from "ws";
import { cookieHeader } from "../cookies.mjs";
import { decodeFrame, encodeBodyChunk, encodeRequest } from "./envelope.mjs";

export const BODY_CHUNK_LIMIT = 48 * 1024;
import { createHandshake } from "./noise.mjs";
import { createStreamDecoder, decodeBody } from "./ndjson.mjs";

const ZSTD_MAGIC = 0xfd2fb528;

function decodeBytes(chunks, contentEncoding) {
  const raw = Buffer.concat((chunks ?? []).map((chunk) => Buffer.from(chunk)));
  const encoding = String(contentEncoding ?? "").toLowerCase();
  if (encoding.includes("zstd") || (raw.length >= 4 && raw.readUInt32LE(0) === ZSTD_MAGIC)) {
    return zlib.zstdDecompressSync(raw);
  }
  return raw;
}

const MUSE_ORIGIN = "https://muse.ai";
export const DEFAULT_WS = "wss://hatch.metaaivm.com/v1/noise";
const APP_ID = "hatch-web";
const CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function authError(status) {
  const err = new Error("Muse API unauthorized");
  err.code = "auth_failed";
  err.status = status;
  return err;
}

function deadSocketError() {
  const err = new Error("Muse gateway socket closed");
  err.code = "gateway_closed";
  return err;
}

/**
 * @param {{
 *   base: string,
 *   vmId: string,
 *   authToken: string,
 *   appId?: string,
 *   requestId: string,
 *   notaryToken?: string,
 * }} opts
 */
export function buildGatewayUrl({ base, vmId, authToken, appId, requestId, notaryToken }) {
  const url = new URL(base);
  url.searchParams.set("vm_id", vmId);
  url.searchParams.set("auth_token", authToken);
  url.searchParams.set("app_id", appId ?? APP_ID);
  url.searchParams.set("request_id", requestId);
  if (notaryToken) url.searchParams.set("notary_token", notaryToken);
  return url.toString();
}

function jsonOrThrow(res, payload) {
  if (res.status === 401 || res.status === 403) throw authError(res.status);
  if (!res.ok) {
    const err = new Error(`Muse bootstrap failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return payload;
}

async function readJson(res) {
  const text = await res.text();
  if (!text) return {};
  return JSON.parse(text);
}

function pick(obj, ...keys) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const key of keys) {
    if (obj[key] != null) return obj[key];
  }
  return undefined;
}

function parseJsonAt(text, start) {
  const open = text[start];
  if (open !== "{" && open !== "[") return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) {
        esc = false;
        continue;
      }
      if (c === "\\") {
        esc = true;
        continue;
      }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      continue;
    }
    if (c === "{" || c === "[") depth += 1;
    else if (c === "}" || c === "]") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function flightChunks(html) {
  const chunks = [];
  const re = /__next_f\.push\(\[\s*\d+\s*,\s*"((?:\\.|[^"\\])*)"/g;
  let match;
  while ((match = re.exec(html))) {
    try {
      chunks.push(JSON.parse(`"${match[1]}"`));
    } catch {
      chunks.push(match[1].replace(/\\"/g, '"').replace(/\\n/g, "\n"));
    }
  }
  return chunks;
}

function openingBraceBefore(text, pos) {
  const stack = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < pos; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) {
        esc = false;
        continue;
      }
      if (c === "\\") {
        esc = true;
        continue;
      }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      continue;
    }
    if (c === "{" || c === "[") stack.push({ i, c });
    else if ((c === "}" || c === "]") && stack.length) stack.pop();
  }
  for (let j = stack.length - 1; j >= 0; j--) {
    if (stack[j].c === "{") return stack[j].i;
  }
  return -1;
}

function objectsContaining(text, needle) {
  const found = [];
  const seen = new Set();
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf(needle, from);
    if (at < 0) break;
    const start = openingBraceBefore(text, at);
    from = at + needle.length;
    if (start < 0 || seen.has(start)) continue;
    seen.add(start);
    const obj = parseJsonAt(text, start);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) found.push(obj);
  }
  return found;
}

function contextFromFlightText(text) {
  const candidates = [
    ...objectsContaining(text, '"authToken"'),
    ...objectsContaining(text, '"auth_token"'),
    ...objectsContaining(text, '"cvmMigrationInventorySnapshot"'),
  ];
  const withAuth = candidates.filter((obj) => pick(obj, "authToken", "auth_token"));
  const withBoth = withAuth.filter((obj) => pick(obj, "gatewayUrl", "gateway_url"));
  const withGateway = candidates.filter((obj) => pick(obj, "gatewayUrl", "gateway_url"));
  return [...new Set([...withBoth, ...withAuth, ...withGateway])];
}

// window.__HATCH_GATEWAY_INIT__ carries the token but no vmId; its gateway host is the VM id.
function vmIdFromGateway(url) {
  return /^wss:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.metaaivm\.com/i.exec(url ?? "")?.[1];
}

function pickVm(ctx) {
  const vms = ctx?.cvmMigrationInventorySnapshot?.vms;
  if (!Array.isArray(vms) || vms.length === 0) return null;
  const named = ctx.vmName ? vms.find((vm) => vm.vmName === ctx.vmName) : null;
  const running = vms.find((vm) => vm.vmState === "RUNNING");
  return named ?? running ?? vms[0];
}

/**
 * @param {string} html
 * @returns {{ vmId: string, vmName?: string, gatewayUrl: string, authToken?: string, notaryToken?: string, backendAuthStatus?: string } | null}
 */
export function parseBootstrapFromHtml(html) {
  if (!html) return null;
  const chunks = flightChunks(html);
  const text = chunks.length > 0 ? chunks.join("\n") : String(html).replace(/\\"/g, '"');
  for (const ctx of contextFromFlightText(text)) {
    const vm = pickVm(ctx);
    const gatewayUrl = pick(ctx, "gatewayUrl", "gateway_url") ?? vm?.gatewayUrl;
    const vmId = vm?.vmId ?? pick(ctx, "vmId", "vm_id") ?? vmIdFromGateway(gatewayUrl);
    if (!vmId || !gatewayUrl) continue;
    return {
      vmId,
      vmName: ctx.vmName ?? vm?.vmName,
      gatewayUrl,
      authToken: pick(ctx, "authToken", "auth_token"),
      notaryToken: pick(ctx, "noiseNotaryToken", "notary_token", "notaryToken"),
      backendAuthStatus: ctx.backendAuthStatus,
    };
  }
  return null;
}

function cookieHdr(cookies) {
  const header = cookieHeader(cookies ?? [], `${MUSE_ORIGIN}/`);
  return header || undefined;
}

function apiHeaders(cookies) {
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    Origin: MUSE_ORIGIN,
    Referer: `${MUSE_ORIGIN}/`,
    "User-Agent": CHROME_UA,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    "x-app-id": APP_ID,
  };
  const cookie = cookieHdr(cookies);
  if (cookie) headers.Cookie = cookie;
  return headers;
}

function assignmentFromToken(payload, pageCtx) {
  const ctx = payload?.gatewayContext ?? payload?.context ?? payload;
  const vmId = pick(ctx, "vmId", "vm_id") ?? pick(ctx?.vmAssignment, "vmId", "vm_id") ?? pageCtx?.vmId;
  const gatewayUrl = pick(ctx, "gatewayUrl", "gateway_url") ?? pageCtx?.gatewayUrl ?? DEFAULT_WS;
  const authToken = pick(ctx, "token", "authToken", "auth_token");
  const notaryToken = pick(ctx, "notary_token", "noiseNotaryToken", "notaryToken");
  const vmName = pick(ctx, "vmName", "vm_name") ?? pageCtx?.vmName;
  if (!vmId || !authToken) return null;
  return { vmId, gatewayUrl, authToken, notaryToken, vmName };
}

async function postApi(fetchImpl, path, cookies, body, signal) {
  const res = await fetchImpl(`${MUSE_ORIGIN}${path}`, {
    method: "POST",
    headers: apiHeaders(cookies),
    body: JSON.stringify(body),
    signal,
  });
  if (res.status === 401 || res.status === 403) throw authError(res.status);
  return res;
}

export async function bootstrapHttps({ cookies, fetchImpl = globalThis.fetch, signal } = {}) {
  const pageHeaders = {
    Accept: "text/html,application/xhtml+xml",
    "User-Agent": CHROME_UA,
  };
  const cookie = cookieHdr(cookies);
  if (cookie) pageHeaders.Cookie = cookie;

  const pageRes = await fetchImpl(`${MUSE_ORIGIN}/`, { method: "GET", headers: pageHeaders, signal });
  if (pageRes.status === 401 || pageRes.status === 403) throw authError(pageRes.status);
  const html = await pageRes.text();
  let ctx = parseBootstrapFromHtml(html);
  const authStatus = ctx?.backendAuthStatus;
  if (authStatus && /unauth|signed.?out|logged.?out|anonymous/i.test(authStatus)) {
    throw authError(403);
  }

  if (!ctx?.authToken || (authStatus != null && authStatus !== "authenticated")) {
    const tokenBody = ctx
      ? {
          vmAddress: ctx.gatewayUrl ?? `wss://${ctx.vmId}.metaaivm.com/`,
          vmName: ctx.vmName ?? ctx.vmId,
          force_refresh: true,
        }
      : {};
    const tokenRes = await postApi(fetchImpl, "/api/hatch/token", cookies, tokenBody, signal);
    ctx = assignmentFromToken(jsonOrThrow(tokenRes, await readJson(tokenRes)), ctx);
  }

  if (!ctx?.vmId || !ctx?.authToken) {
    const err = new Error("Muse bootstrap did not return a VM assignment");
    err.status = 403;
    throw err;
  }

  await postApi(fetchImpl, "/api/hatch/vm/wake", cookies, {
    vm_id: ctx.vmId,
    retry_count: 0,
    connect_attempt_id: randomUUID(),
  }, signal);
  await postApi(fetchImpl, "/api/hatch/stateful-sharing", cookies, {}, signal);

  return {
    gatewayUrl: DEFAULT_WS,
    vmGatewayUrl: ctx.gatewayUrl,
    vmId: ctx.vmId,
    vmName: ctx.vmName,
    authToken: ctx.authToken,
    notaryToken: ctx.notaryToken,
  };
}

export function gatewaySocketOptions() {
  return {
    headers: { Origin: MUSE_ORIGIN, "User-Agent": CHROME_UA },
    perMessageDeflate: false,
  };
}

export function defaultSocketFactory(url, Socket = WebSocket) {
  const socket = new Socket(url, gatewaySocketOptions());
  socket.binaryType = "arraybuffer";
  return socket;
}

function dialFailed(reason, status) {
  const dialStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
  const err = new Error(`gateway dial failed: ${dialStatus ?? reason}`);
  err.code = "gateway_dial_failed";
  // The generic status field is reserved for account/bootstrap authorization handling.
  if (dialStatus != null) err.dialStatus = dialStatus;
  return err;
}

const DIAL_RETRY_DELAYS_MS = [1000, 2500, 5000];
const GATEWAY_CONNECT_TIMEOUT_MS = 20_000;

function isTransientDial(err) {
  if (err?.code !== "gateway_dial_failed") return false;
  return err.dialStatus == null || err.dialStatus === 429 || err.dialStatus >= 500;
}

function waitEvent(target, name, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    function finish(fn, value) {
      target.removeEventListener?.(name, onOk);
      target.removeEventListener?.("error", onFailure);
      target.removeEventListener?.("close", onFailure);
      signal.removeEventListener("abort", onAbort);
      fn(value);
    }
    const onOk = (ev) => finish(resolve, ev);
    const onFailure = () => finish(reject, deadSocketError());
    const onAbort = () => finish(reject, signal.reason);
    target.addEventListener(name, onOk, { once: true });
    target.addEventListener("error", onFailure, { once: true });
    target.addEventListener("close", onFailure, { once: true });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function waitDial(ws, signal) {
  signal.throwIfAborted();
  if (ws.readyState === 1) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      ws.removeEventListener?.("open", onOpen);
      ws.removeEventListener?.("error", onError);
      ws.removeEventListener?.("close", onClose);
      ws.off?.("unexpected-response", onUnexpected);
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    const onOpen = () => finish(() => resolve());
    const onError = () => finish(() => reject(dialFailed("socket error")));
    const onClose = () => finish(() => reject(dialFailed("socket closed")));
    const onUnexpected = (_req, res) => finish(() => reject(dialFailed("unexpected upgrade response", res?.statusCode)));
    const onAbort = () => finish(() => reject(signal.reason));
    ws.addEventListener("open", onOpen, { once: true });
    ws.addEventListener("error", onError, { once: true });
    ws.addEventListener("close", onClose, { once: true });
    ws.on?.("unexpected-response", onUnexpected);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function handshake(ws, signal) {
  if (ws.readyState !== 1) await waitDial(ws, signal);
  signal.throwIfAborted();
  const hs = createHandshake({ initiator: true });
  ws.send(hs.writeMessage());
  const msg2 = await waitEvent(ws, "message", signal);
  hs.readMessage(Buffer.from(msg2.data));
  ws.send(hs.writeMessage());
  process.stderr.write("Noise server identity not verified\n");
  return hs.split();
}

function headerList(headers) {
  const extra = headers ?? [];
  if (Array.isArray(extra)) return extra;
  return Object.entries(extra);
}

function defaultHeaders(headers, hasBody) {
  const list = [
    ["x-request-id", randomUUID()],
    ["x-app-id", APP_ID],
    ["Accept-Language", "en-US"],
    ["Accept-Encoding", "zstd"],
    ...headerList(headers),
  ];
  if (hasBody && !list.some(([name]) => name.toLowerCase() === "content-type")) {
    list.push(["Content-Type", "application/json"]);
  }
  return list;
}

function headerValue(headers, name) {
  const want = name.toLowerCase();
  for (const [key, value] of headers ?? []) {
    if (String(key).toLowerCase() === want) return value;
  }
  return "";
}

function encodeBody(body) {
  if (body == null) return undefined;
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) return body;
  if (typeof body === "string") return Buffer.from(body);
  return Buffer.from(JSON.stringify(body));
}

function openTunnel(ws, sendCipher, recvCipher) {
  let nextStreamId = 1;
  const pending = new Map();
  const pushHandlers = [];
  let closed = false;

  function failAll(err) {
    for (const stream of pending.values()) stream.reject(err);
    pending.clear();
  }

  function handlePlain(bytes) {
    const frame = decodeFrame(bytes);
    if (frame.response) {
      const stream = pending.get(frame.response.streamId);
      if (!stream) return;
      if (frame.response.status != null) {
        stream.status = frame.response.status;
        stream.resHeaders = frame.response.headers ?? [];
      }
      if (frame.response.chunk) stream.onChunk?.(frame.response.chunk);
      if (frame.response.end) {
        pending.delete(frame.response.streamId);
        stream.resolve({
          status: stream.status,
          headers: stream.resHeaders,
          chunks: stream.chunks,
        });
      }
      return;
    }
    if (frame.request) {
      for (const cb of pushHandlers) cb(frame.request);
    }
  }

  ws.addEventListener("message", (ev) => {
    try {
      handlePlain(recvCipher.decrypt(Buffer.from(ev.data)));
    } catch (err) {
      failAll(err);
    }
  });
  ws.addEventListener("close", () => {
    closed = true;
    failAll(deadSocketError());
  });

  function sendRequest({ method, path, headers, body, onChunk }) {
    if (closed || ws.readyState !== 1) return Promise.reject(deadSocketError());
    const streamId = nextStreamId++;
    const payload = encodeBody(body);
    const chunks = [];
    const result = new Promise((resolve, reject) => {
      pending.set(streamId, {
        resolve,
        reject,
        onChunk: (chunk) => {
          chunks.push(chunk);
          onChunk?.(chunk);
        },
        chunks,
        status: 0,
        resHeaders: [],
      });
    });
    if (payload && payload.length > BODY_CHUNK_LIMIT) {
      ws.send(
        sendCipher.encrypt(
          encodeRequest({
            streamId,
            method,
            path,
            headers: defaultHeaders(headers, true),
            body: null,
            end: false,
          }),
        ),
      );
      for (let off = 0; off < payload.length; off += BODY_CHUNK_LIMIT) {
        const part = payload.subarray(off, off + BODY_CHUNK_LIMIT);
        ws.send(sendCipher.encrypt(encodeBodyChunk({ streamId, chunk: part, end: off + BODY_CHUNK_LIMIT >= payload.length })));
      }
    } else {
      ws.send(
        sendCipher.encrypt(
          encodeRequest({
            streamId,
            method,
            path,
            headers: defaultHeaders(headers, payload != null),
            body: payload,
          }),
        ),
      );
    }
    return result;
  }

  return {
    closed: () => closed || ws.readyState !== 1,
    onEvent(handler) {
      pushHandlers.push(handler);
    },
    close() {
      closed = true;
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      failAll(deadSocketError());
    },
    async request({ method, path, headers, body } = {}) {
      const result = await sendRequest({ method, path, headers, body });
      if (result.status === 401 || result.status === 403) throw authError(result.status);
      return {
        status: result.status,
        headers: result.headers,
        json() {
          return decodeBody(result.chunks, headerValue(result.headers, "content-encoding"));
        },
        bytes() {
          return decodeBytes(result.chunks, headerValue(result.headers, "content-encoding"));
        },
      };
    },
    stream({ method, path, headers, body } = {}, onEvent) {
      const decoder = createStreamDecoder();
      let stopped = false;
      decoder.onEvent((event) => {
        if (!stopped) onEvent?.(event);
      });
      let stop;
      const finished = new Promise((resolve, reject) => {
        stop = () => {
          stopped = true;
          resolve();
        };
        sendRequest({
          method,
          path,
          headers,
          body,
          onChunk: (chunk) => {
            if (!stopped) decoder.push(chunk);
          },
        })
          .then(async () => {
            if (!stopped) await decoder.flush();
            resolve();
          })
          .catch((err) => {
            if (stopped) resolve();
            else reject(err);
          });
      });
      return {
        stop,
        finished,
      };
    },
  };
}

async function openSocket(url, socketFactory, signal) {
  const ws = socketFactory ? socketFactory(url) : defaultSocketFactory(url);
  try {
    const [sendCipher, recvCipher] = await handshake(ws, signal);
    return openTunnel(ws, sendCipher, recvCipher);
  } catch (err) {
    // ws emits "closed before the connection was established" as an 'error' when a
    // CONNECTING socket is closed; without a listener that crashes the process.
    ws.on?.("error", () => {});
    ws.addEventListener?.("error", () => {});
    try {
      if (signal.aborted && typeof ws.terminate === "function") ws.terminate();
      else ws.close();
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * @param {{ cookies: object[], fetchImpl?: typeof fetch, socketFactory?: (url: string) => WebSocket, connectTimeoutMs?: number }} opts
 */
export async function connectGateway({ cookies, fetchImpl, socketFactory, connectTimeoutMs = GATEWAY_CONNECT_TIMEOUT_MS } = {}) {
  let tunnel = null;

  async function connect() {
    const deadline = new AbortController();
    const { signal } = deadline;
    const timer = setTimeout(() => deadline.abort(dialFailed("connection deadline exceeded")), connectTimeoutMs);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await connectOnce(signal);
        } catch (err) {
          if (signal.aborted || attempt >= DIAL_RETRY_DELAYS_MS.length || !isTransientDial(err)) throw err;
          const detail = err.dialStatus == null ? "socket failure" : `HTTP ${err.dialStatus}`;
          process.stderr.write(`gateway dial failed (${detail}); retry ${attempt + 1}/${DIAL_RETRY_DELAYS_MS.length}\n`);
          await delay(DIAL_RETRY_DELAYS_MS[attempt], undefined, { signal });
        }
      }
    } catch (err) {
      signal.throwIfAborted();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function connectOnce(signal) {
    const ctx = await bootstrapHttps({ cookies, fetchImpl, signal });
    signal.throwIfAborted();
    const url = buildGatewayUrl({
      base: ctx.gatewayUrl,
      vmId: ctx.vmId,
      authToken: ctx.authToken,
      appId: APP_ID,
      requestId: randomUUID(),
      notaryToken: ctx.notaryToken,
    });
    return openSocket(url, socketFactory, signal);
  }

  async function reconnect() {
    try {
      tunnel?.close();
    } catch {
      /* ignore */
    }
    return connect();
  }

  async function withReconnect(fn) {
    try {
      return await fn(tunnel);
    } catch (err) {
      if (err?.code === "auth_failed") throw err;
      tunnel = await reconnect();
      return fn(tunnel);
    }
  }

  tunnel = await connect();

  return {
    onEvent(handler) {
      tunnel.onEvent(handler);
    },
    close() {
      tunnel.close();
    },
    request(opts) {
      return withReconnect((t) => t.request(opts));
    },
    stream(opts, onEvent) {
      return withReconnect((t) => {
        if (t.closed()) throw deadSocketError();
        return t.stream(opts, onEvent);
      });
    },
  };
}
