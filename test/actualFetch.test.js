import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Worker } from "node:worker_threads";
import { createActualFetch, installActualFetch } from "../src/actualFetch.js";

function startServer(handler, onConnection) {
  const server = createServer(handler);
  if (onConnection) server.on("connection", onConnection);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        url: `http://127.0.0.1:${server.address().port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

async function startWorkerServer() {
  const signal = new SharedArrayBuffer(4);
  const worker = new Worker(
    `
    const { parentPort, workerData } = require("node:worker_threads");
    const { createServer } = require("node:http");
    const flag = new Int32Array(workerData.signal);
    const sockets = new Set();
    let connections = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          method: req.method,
          connection: req.headers.connection,
          header: req.headers["x-test"],
          body,
          connections,
        }));
      });
    });
    server.on("connection", (socket) => {
      connections++;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    parentPort.on("message", (message) => {
      if (message !== "close") return;
      for (const socket of sockets) socket.destroy();
      Atomics.store(flag, 0, 1);
      Atomics.notify(flag, 0);
    });
    server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
    `,
    { eval: true, workerData: { signal } },
  );
  const port = await new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  return { worker, url: `http://127.0.0.1:${port}`, signal: new Int32Array(signal) };
}

test("Actual-origin requests use the dispatcher and preserve method, headers, body, signal and input type", async () => {
  const seen = [];
  const dispatcher = { name: "no-keepalive" };
  const originalFetch = async () => {
    throw new Error("original fetch used");
  };
  const fetchImpl = async (input, init) => {
    seen.push({ input, init });
    return new Response("ok", { status: 201 });
  };
  const actualFetch = createActualFetch(new Set(["HTTP://ACTUAL:5006/some/path/"]), {
    originalFetch,
    fetchImpl,
    dispatcher,
  });

  const controller = new AbortController();
  const init = {
    method: "POST",
    headers: { "x-test": "yes" },
    body: "payload",
    signal: controller.signal,
  };
  const res = await actualFetch("http://actual:5006/a", init);
  assert.equal(res.status, 201);
  assert.equal(await res.text(), "ok");
  assert.equal(seen[0].input, "http://actual:5006/a");
  assert.equal(seen[0].init.method, "POST");
  assert.equal(seen[0].init.body, "payload");
  assert.equal(seen[0].init.headers["x-test"], "yes");
  assert.equal(seen[0].init.signal, controller.signal);
  assert.equal(seen[0].init.dispatcher, dispatcher);

  const url = new URL("http://actual:5006/b");
  await actualFetch(url);
  const request = new Request("http://actual:5006/c");
  await actualFetch(request);
  assert.equal(seen[1].input, url);
  assert.equal(seen[2].input, request);
  assert.equal(seen[1].init.dispatcher, dispatcher);
  assert.equal(seen[2].init.dispatcher, dispatcher);
});

test("Requests to other origins go to the original fetch unchanged", async () => {
  const calls = [];
  const originalFetch = async (input, init) => {
    calls.push([input, init]);
    return new Response("original");
  };
  const fetchImpl = async () => {
    throw new Error("Actual fetch used for a non-Actual URL");
  };
  const actualFetch = createActualFetch(new Set(["http://actual:5006"]), {
    originalFetch,
    fetchImpl,
  });
  const init = { method: "POST", body: "x" };
  const res = await actualFetch("http://example.com/x", init);
  assert.equal(await res.text(), "original");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "http://example.com/x");
  assert.equal(calls[0][1], init);
});

test("Actual requests send connection: close and survive an idle close while the event loop is blocked", async (t) => {
  const { worker, url, signal } = await startWorkerServer();
  t.after(() => worker.terminate());

  const actualFetch = createActualFetch(new Set([url]));
  const first = await actualFetch(`${url}/one`, {
    method: "POST",
    headers: { "x-test": "one", "content-type": "application/json" },
    body: '{"n":1}',
  });
  assert.deepEqual(await first.json(), {
    method: "POST",
    connection: "close",
    header: "one",
    body: '{"n":1}',
    connections: 1,
  });

  await new Promise((resolve) => setImmediate(resolve));
  worker.postMessage("close");
  assert.equal(Atomics.wait(signal, 0, 0, 2000), "ok");

  const second = await actualFetch(`${url}/two`, {
    method: "POST",
    headers: { "x-test": "two", "content-type": "application/json" },
    body: '{"n":2}',
  });
  assert.deepEqual(await second.json(), {
    method: "POST",
    connection: "close",
    header: "two",
    body: '{"n":2}',
    connections: 2,
  });
});

test("Abort signals are preserved on Actual requests", async (t) => {
  const { url, close } = await startServer(() => {});
  t.after(close);
  const actualFetch = createActualFetch(new Set([new URL(url).origin]));
  const controller = new AbortController();
  const pending = actualFetch(url, { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, (err) => err.name === "AbortError");
});

test("installActualFetch installs one wrapper per target and extends intercepted origins", async () => {
  const calls = [];
  const originalFetch = async (input) => {
    calls.push(["original", String(input)]);
    return new Response("original");
  };
  const fetchImpl = async (input) => {
    calls.push(["actual", String(input)]);
    return new Response("actual");
  };
  const target = { fetch: originalFetch };

  installActualFetch("http://actual-a:5006/path", { target, fetchImpl });
  const wrapper = target.fetch;
  installActualFetch("http://actual-a:5006/other", { target, fetchImpl });
  assert.equal(target.fetch, wrapper);
  installActualFetch("http://actual-b:5006", { target, fetchImpl });
  assert.equal(target.fetch, wrapper);

  assert.equal(await (await target.fetch("http://actual-b:5006/x")).text(), "actual");
  assert.equal(await (await target.fetch("http://other.example/x")).text(), "original");
  assert.deepEqual(calls, [
    ["actual", "http://actual-b:5006/x"],
    ["original", "http://other.example/x"],
  ]);

  const untouched = { fetch: originalFetch };
  installActualFetch("not a url", { target: untouched, fetchImpl });
  assert.equal(untouched.fetch, originalFetch);
});
