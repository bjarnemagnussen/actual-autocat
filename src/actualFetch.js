import { Agent, fetch as undiciFetch } from "undici";

const noKeepAlive = new Agent({ pipelining: 0 });
const installed = new WeakMap();

function urlOf(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input === "object" && typeof input.url === "string") return input.url;
  return null;
}

function originOf(value) {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * @param {Set<string>} origins server URLs or origins; normalized to origins in place
 * @param {{originalFetch?: typeof fetch, fetchImpl?: typeof fetch, dispatcher?: object}} [deps]
 * @returns {typeof fetch}
 */
export function createActualFetch(
  origins,
  { originalFetch = globalThis.fetch, fetchImpl = undiciFetch, dispatcher = noKeepAlive } = {},
) {
  for (const value of [...origins]) {
    const origin = originOf(value);
    origins.delete(value);
    if (origin) origins.add(origin);
  }
  return (input, init) => {
    const origin = originOf(urlOf(input));
    if (origin && origins.has(origin)) return fetchImpl(input, { ...init, dispatcher });
    return originalFetch(input, init);
  };
}

/**
 * Routes requests for the configured Actual server origin through a non-keepalive
 * connection, installing the wrapper once per fetch host.
 * @param {string} serverUrl
 * @param {{target?: {fetch: typeof fetch}, fetchImpl?: typeof fetch, dispatcher?: object}} [deps]
 */
export function installActualFetch(serverUrl, { target = globalThis, ...deps } = {}) {
  const origin = originOf(serverUrl);
  if (!origin) return;
  let state = installed.get(target);
  if (!state) {
    state = { origins: new Set() };
    state.wrapper = createActualFetch(state.origins, { originalFetch: target.fetch, ...deps });
    installed.set(target, state);
    target.fetch = state.wrapper;
  }
  state.origins.add(origin);
}
