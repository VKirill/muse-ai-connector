import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import test from "node:test";
import { WebSocketServer } from "ws";
import { isAuthRefused, isDeadAccountError } from "../bridge/account-health.mjs";
import { connectGateway, defaultSocketFactory } from "../bridge/protocol/gateway.mjs";
import { createHandshake } from "../bridge/protocol/noise.mjs";

const flightHtml = fs.readFileSync(new URL("./fixtures/muse-flight.html", import.meta.url), "utf8");

async function fakeFetch(url) {
  return String(url).replace(/\/$/, "") === "https://muse.ai"
    ? new Response(flightHtml, { status: 200, headers: { "content-type": "text/html" } })
    : new Response('{"status":"ok"}', { status: 200, headers: { "content-type": "application/json" } });
}

async function statusServer(statuses, t) {
  const srv = http.createServer();
  const sockets = new WebSocketServer({ noServer: true });
  let dials = 0;
  srv.on("upgrade", (req, socket, head) => {
    const status = statuses[Math.min(dials++, statuses.length - 1)];
    if (status !== 101) {
      socket.end(`HTTP/1.1 ${status} Test response\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      const responder = createHandshake({ initiator: false });
      ws.once("message", (first) => {
        responder.readMessage(first);
        ws.send(responder.writeMessage());
        ws.once("message", (last) => responder.readMessage(last));
      });
    });
  });
  t.after(() => {
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
    return new Promise((resolve) => srv.close(resolve));
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const url = `ws://127.0.0.1:${srv.address().port}/v1/noise`;
  return { dialCount: () => dials, socketFactory: () => defaultSocketFactory(url) };
}

test("connectGateway recovers after 502 and 429 with a fresh bootstrap for every dial", async (t) => {
  const server = await statusServer([502, 429, 101], t);
  let bootstraps = 0;
  const gateway = await connectGateway({
    cookies: [],
    fetchImpl: (url) => {
      if (url === "https://muse.ai/") bootstraps += 1;
      return fakeFetch(url);
    },
    socketFactory: server.socketFactory,
  });
  t.after(() => gateway.close());
  assert.equal(server.dialCount(), 3);
  assert.equal(bootstraps, 3);
});

for (const status of [400, 401, 403]) {
  test(`connectGateway does not retry ${status} or classify it as an account auth failure`, async (t) => {
    const server = await statusServer([status], t);
    await assert.rejects(
      connectGateway({ cookies: [], fetchImpl: fakeFetch, socketFactory: server.socketFactory }),
      (err) => {
        assert.equal(err.code, "gateway_dial_failed");
        assert.equal(err.dialStatus, status);
        assert.equal(err.status, undefined);
        assert.equal(isAuthRefused(err), false);
        assert.equal(isDeadAccountError(err), true);
        return true;
      },
    );
    assert.equal(server.dialCount(), 1);
  });
}

const deadlineError = { code: "gateway_dial_failed", message: /connection deadline exceeded/ };

test("the gateway deadline cancels bootstrap, without starting a dial", async () => {
  let bootstrapSignal;
  let dials = 0;
  await assert.rejects(
    connectGateway({
      cookies: [],
      fetchImpl: async (_url, { signal }) => {
        bootstrapSignal = signal;
        await once(signal, "abort");
        throw signal.reason;
      },
      socketFactory: () => { dials += 1; },
      connectTimeoutMs: 150,
    }),
    deadlineError,
  );
  assert.equal(bootstrapSignal?.aborted, true);
  assert.equal(dials, 0);
});

for (const [phase, readyState] of [["upgrade", 0], ["Noise handshake", 1]]) {
  test(`the gateway deadline shuts down a socket stalled during the ${phase}`, async () => {
    let terminated = 0;
    await assert.rejects(
      connectGateway({
        cookies: [],
        fetchImpl: fakeFetch,
        socketFactory: () => Object.assign(new EventTarget(), {
          readyState,
          send() {},
          terminate() { terminated += 1; },
        }),
        connectTimeoutMs: 150,
      }),
      deadlineError,
    );
    assert.equal(terminated, 1);
  });
}

test("retries stop when the shared deadline expires during backoff", async () => {
  let dials = 0;
  await assert.rejects(
    connectGateway({
      cookies: [],
      fetchImpl: fakeFetch,
      socketFactory: () => {
        dials += 1;
        const socket = Object.assign(new EventTarget(), { readyState: 0, close() {} });
        queueMicrotask(() => socket.dispatchEvent(new Event("error")));
        return socket;
      },
      connectTimeoutMs: 150,
    }),
    deadlineError,
  );
  assert.equal(dials, 1);
});
