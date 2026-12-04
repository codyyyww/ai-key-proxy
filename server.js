// Personal API key proxy. Zero dependencies, Node 18+.
// Clients send a custom key shaped like the vendor's key. The proxy identifies
// the vendor from the prefix, checks the key against your allowed list, swaps
// in one of your real keys (round-robin, with failover) and streams the reply back.

const http = require("http");
const crypto = require("crypto");
const { Readable } = require("stream");

const PORT = process.env.PORT || 3000;
const MAX_BODY = 25 * 1024 * 1024; // 25 MB request limit
const COOLDOWN_429_MS = 60 * 1000; // rate limited key rests this long
const COOLDOWN_AUTH_MS = 10 * 60 * 1000; // 401/403 key rests longer
const RETRY_STATUS = new Set([401, 403, 429, 503]);

const list = (name) => (process.env[name] || "").split(/[\s,]+/).filter(Boolean);
const sha = (s) => crypto.createHash("sha256").update(s).digest();

function makeVendor(name, upstream, match, envPrefix) {
  const proxyKeys = list(`${envPrefix}_PROXY_KEYS`);
  return {
    name,
    upstream,
    match,
    real: list(`${envPrefix}_REAL_KEYS`),
    proxyHashes: proxyKeys.map(sha),
    cool: [], // cool[i] = timestamp until which real key i is resting
    counter: 0,
  };
}

// ORDER MATTERS: openrouter must come before openai (both start with "sk-").
// To add a vendor: add a line here + set <PREFIX>_REAL_KEYS and <PREFIX>_PROXY_KEYS.
//
// FIX #1: the google upstream is now ONLY the host.
// Before, it was ".../v1beta/openai/chat/completions". The app's own path
// (e.g. "/chat/completions") was then appended, giving a doubled/wrong URL.
// The correct path is now built by mapPath() below.
const VENDORS = [
  makeVendor("google", "https://generativelanguage.googleapis.com", (k) => k.startsWith("AIzaSy"), "GOOGLE"),
  makeVendor("openrouter", "https://openrouter.ai/api", (k) => k.startsWith("sk-or-v1-"), "OPENROUTER"),
  makeVendor("openai", "https://api.openai.com", (k) => k.startsWith("sk-"), "OPENAI"),
];

// FIX #2 (new): translate the path the client sent into the path Google expects.
//   "/" or ""                 -> /v1beta/openai/chat/completions
//   "/chat/completions"       -> /v1beta/openai/chat/completions
//   "/v1/chat/completions"    -> /v1beta/openai/chat/completions
//   "/v1/models"              -> /v1beta/openai/models
//   "/v1beta/..." (native)    -> left alone (native Gemini API)
// Other vendors are untouched.
function mapPath(v, p) {
  if (v.name !== "google") return p;
  if (p.startsWith("/v1beta/")) return p; // native Gemini API, pass through
  p = p.replace(/^\/v1(?=\/)/, ""); // drop a leading /v1
  if (p === "/" || p === "") p = "/chat/completions"; // app sent the bare URL
  return "/v1beta/openai" + p;
}

function findVendor(key) {
  const h = sha(key);
  for (const v of VENDORS) {
    if (!v.match(key)) continue;
    let ok = false;
    for (const p of v.proxyHashes) if (crypto.timingSafeEqual(h, p)) ok = true;
    if (ok) return v;
  }
  return null;
}

function extractKey(req, url) {
  const auth = req.headers["authorization"];
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    if (m) return m[1].trim();
  }
  return (
    req.headers["x-goog-api-key"] ||
    req.headers["x-api-key"] ||
    url.searchParams.get("key") ||
    null
  );
}

// Round-robin start point, rested keys pushed to the back as a last resort.
function pickOrder(v) {
  const n = v.real.length;
  const start = v.counter++ % n;
  const now = Date.now();
  const live = [];
  const resting = [];
  for (let j = 0; j < n; j++) {
    const i = (start + j) % n;
    (v.cool[i] && v.cool[i] > now ? resting : live).push(i);
  }
  return [...live, ...resting];
}

const FORWARD_HEADERS = ["content-type", "accept", "http-referer", "x-title", "openai-organization", "openai-beta"];

// NOTE: "pathname" here must be the MAPPED upstream path (upPath), not the
// path the client sent. That was the original bug: the client sent "/", which
// doesn't start with "/v1beta/openai", so the real key went into the
// x-goog-api-key header. But Google's OpenAI-compatible endpoint only reads
// "Authorization: Bearer ...", hence "Missing or invalid Authorization header".
//   - native Gemini paths (/v1beta/models/...) -> x-goog-api-key
//   - OpenAI-compatible paths (/v1beta/openai/...) -> Authorization: Bearer
function buildHeaders(req, v, pathname, realKey) {
  const h = {};
  for (const n of FORWARD_HEADERS) if (req.headers[n]) h[n] = req.headers[n];
  if (v.name === "google" && !pathname.startsWith("/v1beta/openai")) h["x-goog-api-key"] = realKey;
  else h["authorization"] = `Bearer ${realKey}`;
  return h;
}

const SKIP_RESPONSE_HEADERS = new Set([
  "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie",
]);

function pipeResponse(up, res) {
  const h = {};
  up.headers.forEach((val, k) => {
    if (SKIP_RESPONSE_HEADERS.has(k) || k.startsWith("access-control-")) return;
    h[k] = val;
  });
  h["x-accel-buffering"] = "no"; // keep SSE unbuffered
  res.writeHead(up.status, h);
  if (!up.body) return res.end();
  Readable.fromWeb(up.body)
    .on("error", () => res.destroy())
    .pipe(res);
}

function setCors(req, res) {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("access-control-allow-headers", req.headers["access-control-request-headers"] || "*");
  res.setHeader("access-control-max-age", "86400");
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new Error("too_large");
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

const server = http.createServer(async (req, res) => {
  setCors(req, res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/health") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("ok");
  }

  // 1. identify vendor + validate your custom key
  const key = extractKey(req, url);
  const vendor = key && findVendor(key);
  if (!vendor) return sendJson(res, 401, { error: "unauthorized" });
  if (vendor.real.length === 0) return sendJson(res, 503, { error: `no real keys configured for ${vendor.name}` });

  // 2. buffer body so we can retry with another key
  let body;
  const hasBody = !["GET", "HEAD"].includes(req.method);
  if (hasBody) {
    try {
      body = await readBody(req);
    } catch (e) {
      return sendJson(res, 413, { error: "request too large" });
    }
  }

  // 3. strip your custom key from the query, build upstream URL
  url.searchParams.delete("key");
  // FIX #3: build the upstream path with mapPath(), and reuse it for the headers.
  const upPath = mapPath(vendor, url.pathname);
  const target = vendor.upstream + upPath + url.search;

  const ac = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) ac.abort();
  });

  // 4. try real keys: rotate, fail over on 401/403/429/503/network error
  const order = pickOrder(vendor);
  for (let n = 0; n < order.length; n++) {
    const idx = order[n];
    const isLast = n === order.length - 1;
    let up;
    try {
      up = await fetch(target, {
        method: req.method,
        // FIX #3 (cont.): pass upPath (mapped), not url.pathname (what the client sent)
        headers: buildHeaders(req, vendor, upPath, vendor.real[idx]),
        body: hasBody ? body : undefined,
        signal: ac.signal,
        redirect: "manual",
      });
    } catch (e) {
      if (ac.signal.aborted) return;
      if (isLast) return sendJson(res, 502, { error: "upstream unreachable" });
      continue;
    }

    if (up.status === 429) vendor.cool[idx] = Date.now() + COOLDOWN_429_MS;
    else if (up.status === 401 || up.status === 403) vendor.cool[idx] = Date.now() + COOLDOWN_AUTH_MS;

    // Log shows the upstream path too, so you can see what was really called.
    console.log(`${vendor.name} ${req.method} ${url.pathname} -> ${upPath} = ${up.status} (real key #${idx})`);

    if (RETRY_STATUS.has(up.status) && !isLast) {
      try { await up.body?.cancel(); } catch (_) {}
      continue;
    }
    return pipeResponse(up, res);
  }
});

server.keepAliveTimeout = 120 * 1000;
server.listen(PORT, () => {
  for (const v of VENDORS) {
    console.log(`${v.name}: ${v.real.length} real key(s), ${v.proxyHashes.length} custom key(s)`);
  }
  console.log(`proxy listening on ${PORT}`);
});
