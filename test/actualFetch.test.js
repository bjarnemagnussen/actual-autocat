import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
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
  const actualFetch = createActualFetch(new Set(["http://actual:5006"]), {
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

test("Sequential Actual requests use fresh connections and survive a blocked event loop", async (t) => {
  const remotePorts = [];
  let connections = 0;
  const { server, url, close } = await startServer(
    (req, res) => {
      remotePorts.push(req.socket.remotePort);
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ method: req.method, header: req.headers["x-test"], body }));
      });
    },
    () => {
      connections++;
    },
  );
  server.keepAliveTimeout = 50;
  t.after(close);

  const actualFetch = createActualFetch(new Set([new URL(url).origin]));
  const first = await actualFetch(`${url}/one`, {
    method: "POST",
    headers: { "x-test": "one", "content-type": "application/json" },
    body: '{"n":1}',
  });
  assert.deepEqual(await first.json(), { method: "POST", header: "one", body: '{"n":1}' });

  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);

  const second = await actualFetch(`${url}/two`, {
    method: "POST",
    headers: { "x-test": "two", "content-type": "application/json" },
    body: '{"n":2}',
  });
  assert.deepEqual(await second.json(), { method: "POST", header: "two", body: '{"n":2}' });
  assert.equal(remotePorts.length, 2);
  assert.notEqual(remotePorts[0], remotePorts[1]);
  assert.equal(connections, 2);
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
