# key-proxy

A tiny, zero-dependency Node.js proxy that keeps your real AI API keys private.

You store your real vendor keys as server-side environment variables. You then generate your own **custom keys** that look like each vendor's key format and hand those out to third-party sites and apps. The proxy recognizes the vendor from the key prefix, swaps in one of your real keys, forwards the request, and streams the response back. If a custom key leaks, you delete it from an env var. Your real keys never leave the server.

Built to run on the Render free tier, but it works on anything that runs Node 18+.

## Features

- **Zero dependencies.** One file, uses only Node built-ins (`http`, `fetch`, `crypto`).
- **Vendor detection by key prefix:** Google AI Studio (`AIzaSy...`), OpenRouter (`sk-or-v1-...`), OpenAI (`sk-...`).
- **Key rotation and failover.** Real keys are used round-robin. On 401, 403, 429 or 503 (or a network error) the request is retried with the next key, and the failing key is rested for a while.
- **Streaming.** SSE and normal responses both pass through untouched.
- **CORS enabled**, so browser-based third-party apps can call it.
- **Constant-time key checks.** Custom keys are compared by hash with `timingSafeEqual`.
- **Unknown keys are rejected** with a plain `401` and never forwarded.
- **Easy to extend** with other vendors.

## How it works

```
client (custom key)  ->  key-proxy  ->  vendor API (real key)
AIzaSy<yours>             match prefix       generativelanguage.googleapis.com
sk-or-v1-<yours>          check allowlist    openrouter.ai
sk-proj-<yours>           pick real key      api.openai.com
                          stream response back
```

The custom key can be sent in any of these places:

- `Authorization: Bearer <key>`
- `x-goog-api-key: <key>`
- `x-api-key: <key>`
- `?key=<key>` query parameter

## Quick start

### 1. Generate custom keys

```bash
node genkey.js google 3       # AIzaSy... (39 chars, like a real one)
node genkey.js openrouter 3   # sk-or-v1-<64 hex>
node genkey.js openai 3       # sk-proj-...
```

You can also write your own keys by hand, as long as they use the right prefix.

### 2. Configure environment variables

Each vendor uses two variables, both comma-separated lists:

| Variable | Meaning |
|---|---|
| `<VENDOR>_REAL_KEYS` | Your real vendor keys (rotated and failed over) |
| `<VENDOR>_PROXY_KEYS` | The custom keys you allow clients to use |

Vendors: `GOOGLE`, `OPENROUTER`, `OPENAI`.

```env
GOOGLE_REAL_KEYS=AIza...real1,AIza...real2
GOOGLE_PROXY_KEYS=AIzaSy...custom1,AIzaSy...custom2

OPENROUTER_REAL_KEYS=sk-or-v1-...real1
OPENROUTER_PROXY_KEYS=sk-or-v1-...custom1

OPENAI_REAL_KEYS=sk-...real1
OPENAI_PROXY_KEYS=sk-proj-...custom1
```

A vendor with no keys configured is simply unavailable.

### 3. Run locally

```bash
GOOGLE_REAL_KEYS=... GOOGLE_PROXY_KEYS=... node server.js
```

The server listens on `PORT` (default `3000`). `GET /health` returns `ok`.

### 4. Deploy to Render

1. Fork or push this repo to GitHub.
2. In Render, create a **New > Web Service** and connect the repo.
3. Set **Build Command** to `npm install` and **Start Command** to `npm start`.
4. Add the environment variables above under **Environment** (use them as secrets, never commit them).
5. Deploy, then use `https://<your-service>.onrender.com` as the base URL.

> **Free tier note:** Render free services sleep after about 15 minutes of inactivity, so the first request after a pause can take 30-50 seconds. Pinging `/health` on a schedule keeps it awake.

## Usage

Point any client at your proxy as its base URL and use a custom key.

**Google Gemini (native)**

```bash
curl "https://your-proxy.onrender.com/v1beta/models/gemini-2.0-flash:generateContent" \
  -H "x-goog-api-key: AIzaSy<your-custom-key>" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"parts":[{"text":"Hello"}]}]}'
```

**Google Gemini (OpenAI-compatible)**

```bash
curl "https://your-proxy.onrender.com/v1beta/openai/chat/completions" \
  -H "Authorization: Bearer AIzaSy<your-custom-key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"gemini-2.0-flash","messages":[{"role":"user","content":"Hello"}]}'
```

**OpenRouter**

```bash
curl "https://your-proxy.onrender.com/v1/chat/completions" \
  -H "Authorization: Bearer sk-or-v1-<your-custom-key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"openai/gpt-4o-mini","messages":[{"role":"user","content":"Hello"}]}'
```

**OpenAI**

```bash
curl "https://your-proxy.onrender.com/v1/chat/completions" \
  -H "Authorization: Bearer sk-proj-<your-custom-key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Hello"}]}'
```

Add `"stream": true` to the body for streaming responses.

## Routing

The request path is forwarded unchanged to the vendor:

| Vendor | Upstream base |
|---|---|
| Google | `https://generativelanguage.googleapis.com` |
| OpenRouter | `https://openrouter.ai/api` |
| OpenAI | `https://api.openai.com` |

## Rotation and failover details

- Each request starts at the next real key in round-robin order.
- Retry statuses: `401`, `403`, `429`, `503`, plus network errors. Each real key is tried at most once per request.
- A key that returns `429` rests for 1 minute. A key that returns `401` or `403` rests for 10 minutes. Resting keys are tried last.
- If the last key also fails, its response is returned to the client as-is.
- Rotation state lives in memory and resets when the service restarts or sleeps.

## Adding a vendor

In `server.js`, add one line to the `VENDORS` array:

```js
makeVendor("mistral", "https://api.mistral.ai", (k) => k.startsWith("mk-"), "MISTRAL"),
```

Then set `MISTRAL_REAL_KEYS` and `MISTRAL_PROXY_KEYS`. Order matters when prefixes overlap (OpenRouter is listed before OpenAI because both start with `sk-`). If a vendor needs a different auth header, adjust `buildHeaders`.

## Security notes

- **Never commit real or custom keys.** Keep them in environment variables only. This repo ships with a `.gitignore` that excludes `.env` files.
- Custom keys are still secrets. Anyone holding one can spend your quota. Use a separate custom key per site or app so you can revoke one without affecting the rest.
- Revoking a key means removing it from `<VENDOR>_PROXY_KEYS` and redeploying.
- The proxy does not log keys, request bodies or responses. It logs only vendor, method, path, status and the index of the real key used.
- There is no per-key rate limiting or path allowlist. If you expose it widely, consider adding them.
- Check each vendor's terms of service for rules about sharing or proxying access.

## Limits

- Request bodies are capped at 25 MB.
- Free-tier hosting means cold starts and shared resources.

## License

MIT. Add a `LICENSE` file before publishing if you want it to apply.
