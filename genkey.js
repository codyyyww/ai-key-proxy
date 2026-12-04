// Usage: node genkey.js <google|openrouter|openai> [count]
// Prints random custom keys in each vendor's format. Paste them into
// <VENDOR>_PROXY_KEYS on Render (comma separated).
const crypto = require("crypto");

const pick = (chars, n) => {
  const b = crypto.randomBytes(n);
  let s = "";
  for (let i = 0; i < n; i++) s += chars[b[i] % chars.length];
  return s;
};
const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

const makers = {
  google: () => "AIzaSy" + pick(B64URL, 33), // 39 chars like a real one
  openrouter: () => "sk-or-v1-" + crypto.randomBytes(32).toString("hex"),
  openai: () => "sk-proj-" + pick(B64URL, 64),
};

const vendor = process.argv[2];
const count = parseInt(process.argv[3] || "1", 10);
if (!makers[vendor]) {
  console.error("Usage: node genkey.js <google|openrouter|openai> [count]");
  process.exit(1);
}
for (let i = 0; i < count; i++) console.log(makers[vendor]());
