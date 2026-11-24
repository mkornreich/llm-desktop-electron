// End-to-end test for the keyless Kilo Code Gateway provider.
//   node --test openai-proxy/kilo-provider.test.mjs
//
// Boots the real proxy, points providers.kilo at a fake gateway (the same runtime baseURL override the
// Kaggle token manager uses), and drives a Code-tab-shaped turn — model "kilo:kilo-auto/free" plus a
// tool — through /v1/messages. Asserts on what reaches the UPSTREAM (that is where the keyless contract
// lives: the real gateway 401s INVALID_TOKEN on any bearer it doesn't recognise, so with no kiloApiKey the
// request must carry NO Authorization header) and on what the CLIENT gets back (a translated tool_use).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

process.env.PROXY_NO_LISTEN = "1";
// The DEFAULT provider gets a dummy key so its own startup path is the ordinary keyed one; the pick below
// must route AWAY from it, to kilo, and must not carry this key along.
process.env.OPENAI_API_KEY = "default-provider-key-not-for-kilo";
process.env.OPENAI_BASE_URL = "http://127.0.0.1:9/v1";   // never called: the turn is routed to kilo

let seen = null;   // { path, headers, body } of the last upstream request
const upstream = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    seen = { path: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null };
    // An OpenAI chat-completions stream that makes one tool call, shaped like the real gateway's.
    res.writeHead(200, { "Content-Type": "text/event-stream", "x-kilo-resolved-model": "nvidia/nemotron-3.5-super-vl:free" });
    const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    const base = { id: "gen-1", object: "chat.completion.chunk", created: 1, model: "nvidia/nemotron-3.5-super-vl:free" };
    send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
    send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_k1", type: "function",
      function: { name: "get_weather", arguments: "" } }] }, finish_reason: null }] });
    send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"city\":\"Paris\"}" } }] }, finish_reason: null }] });
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
    send({ ...base, choices: [], usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138, cost: 0 } });
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));

const { PROVIDERS, providerKeys } = await import("./config.mjs");
const realBase = PROVIDERS.kilo?.baseURL;
PROVIDERS.kilo.baseURL = `http://127.0.0.1:${upstream.address().port}`;
const { server } = await import("./proxy.mjs");
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

test.after(() => { server.close(); upstream.close(); if (realBase) PROVIDERS.kilo.baseURL = realBase; });

test("a kilo:kilo-auto/free turn with a tool routes to the keyless gateway with no Authorization header", async () => {
  const r = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "kilo:kilo-auto/free", max_tokens: 1024, stream: true,
      messages: [{ role: "user", content: "What's the weather in Paris? Use the get_weather tool." }],
      tools: [{ name: "get_weather", description: "Get the current weather for a city",
                input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }],
    }),
  });
  const text = await r.text();
  assert.equal(r.status, 200, text.slice(0, 400));

  // Upstream side: the right surface, model and tools — and the keyless auth contract.
  assert.ok(seen, "the fake Kilo gateway was called");
  assert.equal(seen.path, "/chat/completions", "kilo is a chat-surface provider");
  assert.equal(seen.body.model, "kilo-auto/free", "the kilo: prefix is stripped");
  assert.ok(seen.body.tools?.some((t) => t.function?.name === "get_weather"), "the tool definition is forwarded");
  const key = providerKeys().kiloApiKey;
  if (key) assert.equal(seen.headers.authorization, `Bearer ${key}`, "an optional kiloApiKey is sent when present");
  else assert.equal(seen.headers.authorization, undefined, "no key -> NO Authorization header (not a placeholder, not the default key)");
  assert.ok(!String(seen.headers.authorization || "").includes("default-provider-key"), "the default provider's key never leaks to kilo");

  // Client side: the OpenAI tool call came back as an Anthropic tool_use.
  assert.match(text, /"type":"tool_use"/);
  assert.match(text, /"name":"get_weather"/);
  assert.match(text, /Paris/);
  assert.match(text, /"stop_reason":"tool_use"/);
});
