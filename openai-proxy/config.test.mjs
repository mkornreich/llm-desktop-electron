// Tests for the canonical config resolver.
//   node --test openai-proxy/config.test.mjs
//
// The resolver was EXTRACTED from working expressions, so the only test that matters is
// whether it still resolves to the same values. Every case below was derived by hand from the
// expression it replaces, including the two quirks — a test that just restates the new code
// proves nothing, so these are written as "what should this input produce", not "what does the
// table say".
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  SETTINGS, resolve, snapshot, configHash, keyFingerprint, codeVersion, validate, loadKV,
  PROVIDERS, providerForBase, activeProviders, isNonToolModel, buildProviders, loadConfig,
} from "./config.mjs";

// Resolve against explicit sources so the developer's own dotfiles / config.jsonc cannot change a result.
// config:{} = an empty consolidated config, so a setting falls to its `project` override or its default.
const R = (env = {}, project = {}, home = {}, keyfile = {}) => resolve({ config: {}, env, project, home, keyfile }).values;
const S = (env = {}, project = {}, home = {}, keyfile = {}) => resolve({ config: {}, env, project, home, keyfile }).sources;

test("with nothing configured, every setting resolves to its documented default", () => {
  const v = R();
  assert.equal(v.OPENAI_MODEL, "gpt-4.1");
  assert.equal(v.OPENAI_API, "chat");                 // gpt-4.1 has no 'codex' in it
  assert.equal(v.OPENAI_BASE_URL, "https://api.openai.com/v1");
  assert.equal(v.PORT, 8123);
  assert.equal(v.OPENAI_CLASSIFIER_MODEL, "");
  assert.equal(v.OPENAI_CLASSIFIER_SAFETY_MODEL, "gpt-5.4-2026-03-05");   // a pinned snapshot
  assert.equal(v.OPENAI_CLASSIFIER_MAX_TOOLS, 4);
  assert.equal(v.OPENAI_DEFAULT_MAX_TOKENS, 8192);
  assert.equal(v.OPENAI_MAX_OUTPUT_TOKENS, 32768);
  assert.equal(v.OPENAI_MAX_TURN_OUTPUT_TOKENS, 56000);
  assert.equal(v.OPENAI_MAX_TOOLS, 128);
  assert.equal(v.OPENAI_MAX_TOOLS_RESPONSES, Infinity);
  assert.equal(v.OPENAI_REASONING_EFFORT, "high");
  assert.equal(v.OPENAI_VERBOSITY, "high");
  assert.equal(v.OPENAI_THINKING_MIN_BUDGET, 4000);
  assert.equal(v.OPENAI_MAX_TEXT_CHARS, 400000);
  assert.equal(v.OPENAI_COMPACT_MODEL, "gpt-4.1-mini");
  assert.equal(v.OPENAI_MAX_TRANSPORT_RETRIES, 2);
  assert.equal(v.OPENAI_MAX_EMPTY_RETRIES, 2);
  assert.equal(v.OPENAI_MAX_CONTINUATIONS, 2);
  assert.equal(v.CLAUDE_CODE_AUTO_COMPACT_WINDOW, 0);
  assert.equal(v.OPENAI_CLAUDE_CODE_MODEL, "");
  assert.equal(v.DEFAULT_TEMP, undefined);            // absent, not 0
  assert.equal(v.PROXY_DUMP_TOOLS, false);
  for (const k of ["OPENAI_OUTPUT_FIXUPS", "OPENAI_PERSISTENCE", "OPENAI_SHOW_THINKING",
                   "OPENAI_EMPTY_RETRY", "OPENAI_CONTINUE_ON_TRUNCATION", "OPENAI_AUTO_CONTINUE",
                   "OPENAI_TASK_ECHO", "OPENAI_COMPACT_SUMMARY"])
    assert.equal(v[k], true, `${k} defaults on`);
});

test("environment beats the project file, which beats the home file", () => {
  const project = { OPENAI_MODEL: "from-project", apiKey: "project-key" };
  const home = { model: "from-home", apiKey: "home-key" };
  assert.equal(R({ OPENAI_MODEL: "from-env" }, project, home).OPENAI_MODEL, "from-env");
  assert.equal(R({}, project, home).OPENAI_MODEL, "from-project");
  assert.equal(R({}, {}, home).OPENAI_MODEL, "from-home");
  assert.equal(R({}, {}, {}).OPENAI_MODEL, "gpt-4.1");
});

test("the API key resolves env > project > its own .openai-key file, not the home file", () => {
  const project = { apiKey: "project-key" };
  const keyfile = { apiKey: "keyfile-key" };
  assert.equal(R({ OPENAI_API_KEY: "e" }, project, {}, keyfile).OPENAI_API_KEY, "e");
  assert.equal(R({}, project, {}, keyfile).OPENAI_API_KEY, "project-key");
  assert.equal(R({}, {}, {}, keyfile).OPENAI_API_KEY, "keyfile-key");
  assert.equal(S({}, {}, {}, keyfile).OPENAI_API_KEY, "keyfile");
  // The home file (~/.dbeaver-ai-complete) no longer supplies the key: apiKey there is ignored.
  assert.equal(R({}, {}, { apiKey: "home-key" }, {}).OPENAI_API_KEY, "");
});

test("the legacy project key `model` is still honoured, below the current name", () => {
  assert.equal(R({}, { model: "legacy" }).OPENAI_MODEL, "legacy");
  assert.equal(R({}, { OPENAI_MODEL: "current", model: "legacy" }).OPENAI_MODEL, "current");
});

test("an empty value is treated as absent, exactly as `||` did", () => {
  assert.equal(R({ OPENAI_MODEL: "" }, { OPENAI_MODEL: "project" }).OPENAI_MODEL, "project");
  assert.equal(R({ OPENAI_VERBOSITY: "" }).OPENAI_VERBOSITY, "high");
});

test("a setting that opts into blankOk keeps an explicitly empty value", () => {
  // The one exception, and the reason the exception exists. Blank
  // OPENAI_CLASSIFIER_SAFETY_MODEL means "use the main model and accept the latency", which the
  // settings help has always promised — and which `||` could never express, because blank is
  // falsy and fell through to the default. ABSENT still takes the default; only a defined,
  // empty value survives, so the two cannot be confused.
  assert.equal(R().OPENAI_CLASSIFIER_SAFETY_MODEL, "gpt-5.4-2026-03-05", "absent -> default");
  assert.equal(R({}, { OPENAI_CLASSIFIER_SAFETY_MODEL: "" }).OPENAI_CLASSIFIER_SAFETY_MODEL, "",
    "defined-but-empty -> blank, meaning the main model");
  assert.equal(R({ OPENAI_CLASSIFIER_SAFETY_MODEL: "" }).OPENAI_CLASSIFIER_SAFETY_MODEL, "",
    "including from the environment");
  assert.equal(S({}, { OPENAI_CLASSIFIER_SAFETY_MODEL: "" }).OPENAI_CLASSIFIER_SAFETY_MODEL,
    "project", "and the source says where the blank came from");
  // Nothing else opts in: an empty value everywhere else still means "absent".
  const optedIn = SETTINGS.filter((s) => s.blankOk).map((s) => s.name);
  assert.deepEqual(optedIn, ["OPENAI_CLASSIFIER_SAFETY_MODEL"],
    "blankOk changes what an empty value means, so it must stay deliberate and rare");
});

test("a blank safety model is legal, and warned about", () => {
  // It is the configuration measured to miss the CLI's deadline, so it must be a visible choice
  // rather than an accident: median 12.2s, p90 54s, 2 of 27 past the 60s fail-closed cliff.
  const r = validate({ resolved: resolve({ config: {},
    env: { OPENAI_API_KEY: "k", OPENAI_API: "responses" },
    project: { OPENAI_CLASSIFIER_SAFETY_MODEL: "" }, home: {} }) });
  assert.deepEqual(r.errors, [], "blank is legal");
  assert.match(r.warnings.join(" "), /safety verdicts run on the main model/);
  assert.match(r.warnings.join(" "), /DENIES the action/);
  // The warning must state the MEASURED reason. It used to blame latency, from figures taken on a
  // different model; re-measuring showed latency is fine (p50 2.4s) and 8 of 14 verdicts come back
  // unparseable. Someone reading the old text would have chosen blank expecting a slow answer rather
  // than no answer.
  assert.match(r.warnings.join(" "), /UNPARSEABLE/);
  assert.match(r.warnings.join(" "), /eval\/reports\/safety-classifier\.md/,
    "a default's justification must point at the report that measured it");
  assert.ok(!/median 12\.2s/.test(r.warnings.join(" ")),
    "the superseded latency figures must not remain as the stated reason");
});

test("the API surface is auto-selected from the model name, and overridable", () => {
  assert.equal(R({ OPENAI_MODEL: "gpt-5.3-codex" }).OPENAI_API, "responses");
  assert.equal(R({ OPENAI_MODEL: "GPT-5.3-CODEX" }).OPENAI_API, "responses");  // case-insensitive
  assert.equal(R({ OPENAI_MODEL: "gpt-5.6-sol" }).OPENAI_API, "chat");
  assert.equal(R({ OPENAI_MODEL: "gpt-5.6-sol", OPENAI_API: "RESPONSES" }).OPENAI_API, "responses");
  assert.equal(R({}, { OPENAI_API: "responses" }).OPENAI_API, "responses");
  assert.equal(S({ OPENAI_MODEL: "gpt-5.6-sol" }).OPENAI_API, "derived");
  assert.equal(S({}, { OPENAI_API: "responses" }).OPENAI_API, "project");
});

test("the compaction model inherits the prefix classifier before its own default", () => {
  assert.equal(R({}, { OPENAI_CLASSIFIER_MODEL: "gpt-4.1-nano" }).OPENAI_COMPACT_MODEL,
    "gpt-4.1-nano");
  assert.equal(R({}, { OPENAI_CLASSIFIER_MODEL: "gpt-4.1-nano",
                       OPENAI_COMPACT_MODEL: "explicit" }).OPENAI_COMPACT_MODEL, "explicit");
  assert.equal(S({}, { OPENAI_CLASSIFIER_MODEL: "x" }).OPENAI_COMPACT_MODEL,
    "OPENAI_CLASSIFIER_MODEL");
});

test("local mode defaults the classifier, safety, and compact models to the model in use", () => {
  const env = { OPENAI_BASE_URL: "http://127.0.0.1:11435/v1", OPENAI_MODEL: "gemma4:latest" };
  // A remote classifier carried over from .openai-model (project) must not stick in local mode.
  const project = { OPENAI_CLASSIFIER_MODEL: "gpt-5.4-nano", OPENAI_COMPACT_MODEL: "gpt-4.1-mini" };
  const v = R(env, project), s = S(env, project);
  assert.equal(v.OPENAI_CLASSIFIER_MODEL, "gemma4:latest");
  assert.equal(v.OPENAI_CLASSIFIER_SAFETY_MODEL, "gemma4:latest");   // was the remote gpt-5.4 default
  assert.equal(v.OPENAI_COMPACT_MODEL, "gemma4:latest");
  assert.equal(s.OPENAI_CLASSIFIER_SAFETY_MODEL, "non-openai upstream -> model in use");
});

test("a non-OpenAI remote upstream (e.g. Cohere) also defaults the aux models to the model in use", () => {
  const env = { OPENAI_BASE_URL: "https://api.cohere.ai/compatibility/v1", OPENAI_MODEL: "command-a-03-2025",
                OPENAI_API_KEY: "x" };
  const project = { OPENAI_CLASSIFIER_MODEL: "gpt-5.4-nano" };   // bled over from .openai-model
  const v = R(env, project);
  assert.equal(v.OPENAI_CLASSIFIER_MODEL, "command-a-03-2025");
  assert.equal(v.OPENAI_CLASSIFIER_SAFETY_MODEL, "command-a-03-2025");
  assert.equal(v.OPENAI_COMPACT_MODEL, "command-a-03-2025");
});

test("an explicit env classifier model still wins on a non-OpenAI upstream", () => {
  const env = { OPENAI_BASE_URL: "http://127.0.0.1:11435/v1", OPENAI_MODEL: "gemma4:latest",
                OPENAI_CLASSIFIER_MODEL: "qwen3:8b" };
  const v = R(env);
  assert.equal(v.OPENAI_CLASSIFIER_MODEL, "qwen3:8b");               // env override respected
  assert.equal(v.OPENAI_CLASSIFIER_SAFETY_MODEL, "gemma4:latest");   // still defaults to the model in use
});

test("the real OpenAI API keeps the remote classifier/compact defaults", () => {
  const env = { OPENAI_BASE_URL: "https://api.openai.com/v1", OPENAI_MODEL: "gpt-4.1", OPENAI_API_KEY: "x" };
  const v = R(env), s = S(env);
  assert.equal(v.OPENAI_CLASSIFIER_SAFETY_MODEL, "gpt-5.4-2026-03-05");
  assert.equal(v.OPENAI_COMPACT_MODEL, "gpt-4.1-mini");
  assert.notEqual(s.OPENAI_CLASSIFIER_MODEL, "non-openai upstream -> model in use");
});

test("providerForBase recognizes each provider's host", () => {
  assert.equal(providerForBase("https://generativelanguage.googleapis.com/v1beta/openai")?.id, "gemini");
  assert.equal(providerForBase("https://api.cohere.ai/compatibility/v1")?.id, "cohere");
  assert.equal(providerForBase("https://api.cohere.com/compatibility/v1")?.id, "cohere");
  assert.equal(providerForBase("https://openrouter.ai/api/v1")?.id, "openrouter");
  assert.equal(providerForBase("https://api.mistral.ai/v1")?.id, "mistral");
  assert.equal(providerForBase("https://api.groq.com/openai/v1")?.id, "groq");
  assert.equal(providerForBase("https://ollama.com/v1")?.id, "ollama-cloud");
  assert.equal(providerForBase("https://api.openai.com/v1")?.id, "openai");
  assert.equal(providerForBase("http://127.0.0.1:11435/v1")?.id, "ollama");   // managed port -> on-device Ollama
  assert.equal(providerForBase("http://localhost:11434/v1")?.id, "ollama");
  assert.equal(providerForBase("http://127.0.0.1:1919/v1")?.id, "freetoken"); // port-scoped, distinct from Ollama
});

test("buildProviders builds the registry entirely from config.jsonc providers (data-driven)", () => {
  const P = buildProviders({ providers: {
    acme: { endpoint: "https://api.acme.ai/v1", api: "chat", keyNames: ["acmeApiKey", "apiKey"], responses: false, label: "Acme" },
    fast: { endpoint: "https://api.fast.io/v1", api: "responses", keyNames: ["fastKey"], responses: true },
    box:  { endpoint: "http://127.0.0.1:9000/v1", api: "chat", keyNames: [], loopback: true },
    anon: { endpoint: "https://gw.anon.ai/api/gateway", api: "chat", keyNames: ["anonKey"], keyless: true },
  } });
  assert.equal(P.anon.keyless, true, "keyless (a REMOTE provider usable with no key) is carried into the registry");
  assert.equal(P.anon.loopback, false, "keyless is not loopback: no placeholder bearer, no loopback host match");
  assert.equal(P.acme.keyless, false, "keyless defaults to false");
  assert.equal(P.acme.label, "Acme");
  assert.equal(P.acme.baseURL, "https://api.acme.ai/v1");
  assert.deepEqual(P.acme.keyNames, ["acmeApiKey", "apiKey"]);
  assert.equal(P.acme.responses, false);
  assert.ok(P.acme.match.test("https://api.acme.ai/v1"), "match recognises its own endpoint host");
  assert.ok(!P.acme.match.test("https://api.other.ai/v1"), "and only its host");
  assert.equal(P.fast.responses, true);          // /responses CAPABILITY is the explicit flag
  assert.equal(P.fast.label, "fast");            // label defaults to the id
  assert.ok(P.box.match.test("http://127.0.0.1:9000/v1"), "loopback provider matches any loopback host");
});

test("activeProviders returns the registry entries whose named key is present, plus the keyless ones", () => {
  // A `keyless` remote provider (kilo) serves with no key, so it is ALWAYS active. Derived so a new one never breaks this.
  const keyless = Object.values(PROVIDERS).filter((p) => p.keyless).map((p) => p.id).sort();
  assert.ok(keyless.includes("kilo"), "kilo is keyless");
  assert.deepEqual(activeProviders({ googleApiKey: "a", cohereApiKey: "b" }).map((p) => p.id).sort(),
    [...new Set(["cohere", "gemini", ...keyless])].sort());
  assert.deepEqual(activeProviders({ apiKey: "a" }).map((p) => p.id).sort(),   // derived so a new provider never breaks it
    Object.values(PROVIDERS).filter((p) => p.keyless || p.keyNames.includes("apiKey")).map((p) => p.id).sort());   // generic apiKey satisfies every provider's fallback
  assert.deepEqual(activeProviders({}).map((p) => p.id).sort(), keyless, "with no keys at all, only the keyless providers");
});

test("kilo (Kilo Code Gateway) is a keyless provider that never borrows another provider's key", () => {
  const k = PROVIDERS.kilo;
  assert.ok(k, "providers.kilo is defined in config.jsonc");
  assert.equal(k.baseURL, "https://api.kilo.ai/api/gateway");
  assert.equal(k.api, "chat");
  assert.equal(k.keyless, true);
  // ONLY kiloApiKey: the gateway 401s INVALID_TOKEN on a bearer it doesn't know, so the generic apiKey
  // (an OpenAI key, typically) must never be sent to it.
  assert.deepEqual(k.keyNames, ["kiloApiKey"]);
  assert.equal(providerForBase("https://api.kilo.ai/api/gateway")?.id, "kilo");
  assert.ok(k.suggestions.includes("kilo-auto/free"), "kilo-auto/free is in the allowlist");
  assert.equal(loadConfig().providers.kilo.model, "kilo-auto/free");
  // The Code-tab dropdown offers it, and every kilo: dropdown entry is an allowlisted (free, verified) model.
  const dd = loadConfig().picker.dropdownModels;
  assert.ok(dd.includes("kilo:kilo-auto/free"), "picker.dropdownModels lists kilo:kilo-auto/free");
  for (const id of dd.filter((m) => m.startsWith("kilo:")))
    assert.ok(k.suggestions.includes(id.slice("kilo:".length)), `${id} is in providers.kilo.suggestions`);
});

test("a keyless provider needs no .openai-key entry: no key error as default, no key warning as a member", () => {
  // As the DEFAULT provider: a remote base with no key is normally fatal; a keyless one is not.
  const asDefault = validate({ resolved: resolve({ config: {}, env: { OPENAI_BASE_URL: "https://api.kilo.ai/api/gateway", OPENAI_MODEL: "kilo-auto/free" }, project: {}, home: {}, keyfile: {} }) });
  assert.doesNotMatch(asDefault.errors.join(), /API key/, "keyless default provider must not require a key");
  // As a chain member with an EMPTY key file: no "needs a kilo key" warning (contrast: groq is warned).
  const asMember = validate({ resolved: resolve({ config: {}, env: {
    OPENAI_API_KEY: "k", OPENAI_COMPOSITE_MODELS: "kilo:kilo-auto/free,groq:openai/gpt-oss-120b",
  }, project: {}, home: {}, keyfile: {} }), keyfile: {} });
  assert.ok(!asMember.warnings.some((w) => /kilo/.test(w)), `no kilo warning, got: ${asMember.warnings.filter((w) => /kilo/.test(w))}`);
  assert.ok(asMember.warnings.some((w) => /composite member 'groq:openai\/gpt-oss-120b' needs a groq key/.test(w)), "a keyed provider without its key is still warned");
});

test("a named key resolves the default provider's OPENAI_API_KEY (googleApiKey for gemini)", () => {
  // The keyfile holds googleApiKey/cohereApiKey, not the generic `apiKey`; the default provider is the
  // one whose host matches OPENAI_BASE_URL, and its key comes from that provider's keyName.
  const env = { OPENAI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai", OPENAI_MODEL: "gemini-3-flash-preview" };
  const keyfile = { googleApiKey: "AIzaTESTKEY", cohereApiKey: "cohereTESTKEY" };
  const { values: v, sources: s } = resolve({ config: {}, env, project: {}, home: {}, keyfile });
  assert.equal(v.OPENAI_API_KEY, "AIzaTESTKEY");
  assert.equal(s.OPENAI_API_KEY, "keyfile:googleApiKey");
});

test("local mode does not warn about a blank safety model (main-model verdicts are the intent there)", () => {
  const r = validate({ resolved: resolve({ config: {}, env: {
    OPENAI_BASE_URL: "http://127.0.0.1:11435/v1", OPENAI_MODEL: "gemma4:latest",
    OPENAI_CLASSIFIER_SAFETY_MODEL: "",
  } }) });
  assert.ok(!r.warnings.some((w) => /safety verdicts run on/.test(w)));
});

test("isNonToolModel flags the groq compound family (bare and prefixed), nothing else", () => {
  for (const id of ["groq:groq/compound", "groq:groq/compound-mini", "groq/compound", "compound", "compound-mini"])
    assert.equal(isNonToolModel(id), true, `${id} cannot tool-call`);
  for (const id of ["groq:openai/gpt-oss-120b", "mistral:codestral-latest", "local:gemma4:latest",
                    "gemini:gemini-3-flash-preview", "cohere:command-a-plus-05-2026", "some-bare-model"])
    assert.equal(isNonToolModel(id), false, `${id} can tool-call`);
});

test("validate warns that a non-tool-calling chain member will be skipped, on both chains", () => {
  const r = validate({ resolved: resolve({ config: {}, env: {
    OPENAI_API_KEY: "k",
    OPENAI_COMPOSITE_MODELS: "groq:openai/gpt-oss-120b,groq:groq/compound",
    OPENAI_COMPACT_MODELS: "groq:openai/gpt-oss-120b,groq:groq/compound-mini",
  }, project: {}, home: {} }) });
  assert.ok(r.warnings.some((w) => /composite member 'groq:groq\/compound' cannot do tool calling/.test(w)));
  assert.ok(r.warnings.some((w) => /compaction member 'groq:groq\/compound-mini' cannot do tool calling/.test(w)));
});

test("`0` means off where the original allowed it, and snaps back where it did not", () => {
  // These are the `|| zero` tails, one per setting. Getting one wrong silently re-enables a
  // retry loop the operator turned off, or disables a floor they never touched.
  assert.equal(R({ OPENAI_MAX_TRANSPORT_RETRIES: "0" }).OPENAI_MAX_TRANSPORT_RETRIES, 0);
  assert.equal(R({ OPENAI_MAX_EMPTY_RETRIES: "0" }).OPENAI_MAX_EMPTY_RETRIES, 0);
  assert.equal(R({ OPENAI_CLASSIFIER_MAX_TOOLS: "0" }).OPENAI_CLASSIFIER_MAX_TOOLS, 0);
  // QUIRK, pinned deliberately: 0 does NOT disable auto-continue — it resolves back to 2.
  // OPENAI_AUTO_CONTINUE=0 is the off switch.
  assert.equal(R({ OPENAI_MAX_CONTINUATIONS: "0" }).OPENAI_MAX_CONTINUATIONS, 2);
  // QUIRK, pinned deliberately: the default floor is 4000 but an explicit 0 gives 2000.
  assert.equal(R({ OPENAI_THINKING_MIN_BUDGET: "0" }).OPENAI_THINKING_MIN_BUDGET, 2000);
  assert.equal(R({ OPENAI_DEFAULT_MAX_TOKENS: "0" }).OPENAI_DEFAULT_MAX_TOKENS, 8192);
  assert.equal(R({ OPENAI_MAX_OUTPUT_TOKENS: "0" }).OPENAI_MAX_OUTPUT_TOKENS, 32768);
  assert.equal(R({ OPENAI_MAX_TOOLS: "0" }).OPENAI_MAX_TOOLS, 128);
  assert.equal(R({ OPENAI_MAX_TEXT_CHARS: "0" }).OPENAI_MAX_TEXT_CHARS, 400000);
  assert.equal(R({ OPENAI_CLASSIFIER_SLOW_MS: "0" }).OPENAI_CLASSIFIER_SLOW_MS, 20000);
  assert.equal(R({ OPENAI_MAX_TURN_OUTPUT_TOKENS: "0" }).OPENAI_MAX_TURN_OUTPUT_TOKENS, 56000);
  // 0 is the documented "no cap" value here, and Infinity is how the proxy spells that.
  assert.equal(R({ OPENAI_MAX_TOOLS_RESPONSES: "0" }).OPENAI_MAX_TOOLS_RESPONSES, Infinity);
});

test("a booleanish setting is off only for the exact string 0", () => {
  assert.equal(R({ OPENAI_PERSISTENCE: "0" }).OPENAI_PERSISTENCE, false);
  // Inherited and surprising, so pinned: these all read as ON.
  for (const s of ["false", "no", "off", "1", "yes"])
    assert.equal(R({ OPENAI_PERSISTENCE: s }).OPENAI_PERSISTENCE, true, `'${s}' is truthy`);
});

test("a diagnostic flag needs the exact string 1", () => {
  assert.equal(R({ PROXY_DUMP_TOOLS: "1" }).PROXY_DUMP_TOOLS, true);
  for (const s of ["0", "true", "yes", ""])
    assert.equal(R({ PROXY_DUMP_TOOLS: s }).PROXY_DUMP_TOOLS, false, `'${s}' does not enable it`);
});

test("a bad PORT stays NaN rather than silently becoming 8123", () => {
  // Listening on a port nobody asked for is how you get two proxies and a launcher trusting
  // the wrong one, so this must fail loudly at listen() instead of defaulting.
  assert.ok(Number.isNaN(R({ PORT: "abc" }).PORT));
  assert.equal(R({ PORT: "9000" }).PORT, 9000);
});

test("a trailing slash on the upstream base is removed", () => {
  assert.equal(R({ OPENAI_BASE_URL: "http://x/v1/" }).OPENAI_BASE_URL, "http://x/v1");
  assert.equal(R({ OPENAI_BASE_URL: "http://x/v1" }).OPENAI_BASE_URL, "http://x/v1");
});

test("temperature comes only from the home file, and absent is not zero", () => {
  assert.equal(R({}, {}, {}).DEFAULT_TEMP, undefined);
  assert.equal(R({}, {}, { temperature: "0" }).DEFAULT_TEMP, 0);
  assert.equal(R({}, {}, { temperature: "0.7" }).DEFAULT_TEMP, 0.7);
  // maxTokens is deliberately NOT read from the home file: it is a DBeaver setting carrying
  // 512, which starves any request that omits max_tokens.
  assert.equal(R({}, {}, { maxTokens: "512" }).OPENAI_DEFAULT_MAX_TOKENS, 8192);
});

test("sources say where each value came from, so a launch override is distinguishable", () => {
  const s = S({ OPENAI_MODEL: "x" }, { OPENAI_VERBOSITY: "low" }, { temperature: "0.5" });
  assert.equal(s.OPENAI_MODEL, "env");
  assert.equal(s.OPENAI_VERBOSITY, "project");
  assert.equal(s.DEFAULT_TEMP, "home");
  assert.equal(s.OPENAI_REASONING_EFFORT, "default");
});

// ---------- redaction ----------

test("the API key never appears in a snapshot, and its fingerprint is not the key", () => {
  const key = "sk-test-not-a-real-key-0123456789";
  const snap = snapshot({ resolved: resolve({ config: {}, env: { OPENAI_API_KEY: key }, project: {}, home: {} }) });
  const text = JSON.stringify(snap);
  assert.ok(!text.includes(key), "the key must not be in the snapshot");
  assert.ok(!text.includes("sk-test"), "not even a prefix of it");
  assert.ok(!("OPENAI_API_KEY" in snap.settings), "the key is not a reportable setting");
  assert.match(snap.apiKeyFingerprint, /^sha256:[0-9a-f]{12}$/);
  assert.ok(!snap.apiKeyFingerprint.includes(key));
  assert.equal(keyFingerprint(""), "none");
  assert.equal(keyFingerprint(null), "none");
});

test("the config hash reveals nothing about the key but still changes with it", () => {
  const base = { config: {}, env: {}, project: {}, home: {} };
  const a = configHash({ resolved: resolve({ ...base, env: { OPENAI_API_KEY: "key-aaa" } }) });
  const b = configHash({ resolved: resolve({ ...base, env: { OPENAI_API_KEY: "key-bbb" } }) });
  assert.notEqual(a, b, "a rotated key must invalidate the hash — otherwise the launcher " +
    "keeps a proxy that is still holding a revoked key");
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.ok(!a.includes("key-aaa"));
});

// ---------- the hash ----------

test("the same configuration always hashes the same, whatever order it arrived in", () => {
  const one = resolve({ config: {}, env: { OPENAI_MODEL: "m", OPENAI_VERBOSITY: "low" }, project: {}, home: {} });
  const two = resolve({ config: {}, env: { OPENAI_VERBOSITY: "low", OPENAI_MODEL: "m" }, project: {}, home: {} });
  assert.equal(configHash({ resolved: one }), configHash({ resolved: two }));
});

test("a value reached from a different source hashes the same — identity, not provenance", () => {
  // Moving a setting from the file to the environment does not change what the proxy does, so
  // it must not trigger a restart. The hash answers "is this the same behaviour", and `source`
  // answers "where did it come from"; conflating them makes every launch look stale.
  const viaEnv = resolve({ config: {}, env: { OPENAI_MODEL: "same" }, project: {}, home: {} });
  const viaFile = resolve({ config: {}, env: {}, project: { OPENAI_MODEL: "same" }, home: {} });
  assert.equal(configHash({ resolved: viaEnv }), configHash({ resolved: viaFile }));
});

test("every behaviour-affecting setting is part of the hash", () => {
  // The failure this prevents: add a setting, forget the hash, and the launcher happily reuses
  // a proxy that ignores it. Each setting is perturbed and the hash must move.
  const alt = {
    OPENAI_MODEL: "other-model", OPENAI_API: "responses", OPENAI_CLASSIFIER_MODEL: "c",
    OPENAI_CLASSIFIER_SAFETY_MODEL: "s", OPENAI_CLASSIFIER_MAX_TOOLS: "9",
    OPENAI_CLASSIFIER_SLOW_MS: "999", OPENAI_PICKER_MODELS: "a:A",
    OPENAI_BASE_URL: "http://other/v1", PORT: "9999", OPENAI_DEFAULT_MAX_TOKENS: "99",
    OPENAI_MAX_OUTPUT_TOKENS: "99", OPENAI_MAX_TURN_OUTPUT_TOKENS: "99", OPENAI_MAX_TOOLS: "99",
    OPENAI_MAX_TOOLS_RESPONSES: "99", OPENAI_OUTPUT_FIXUPS: "0", OPENAI_PERSISTENCE: "0",
    OPENAI_SHOW_THINKING: "0", OPENAI_REASONING_EFFORT: "low", OPENAI_THINKING_MIN_BUDGET: "99",
    OPENAI_VERBOSITY: "low", OPENAI_EMPTY_RETRY: "0", OPENAI_MAX_EMPTY_RETRIES: "9",
    OPENAI_CONTINUE_ON_TRUNCATION: "0", OPENAI_MAX_TRANSPORT_RETRIES: "9",
    OPENAI_AUTO_CONTINUE: "0", OPENAI_MAX_CONTINUATIONS: "9", OPENAI_TASK_ECHO: "0", OPENAI_BARE_MODE: "1",
    OPENAI_MAX_TEXT_CHARS: "99", OPENAI_COMPACT_SUMMARY: "0", OPENAI_COMPACT_MODEL: "cm",
    OPENAI_CLAUDE_CODE_MODEL: "claude-x", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "99",
    PROXY_DUMP_TOOLS: "1", PROXY_RECORD_SESSION: "1", PROXY_LOG_CLASSIFIER: "1", PROXY_ASK_ON_BLOCK: "1", OPENAI_API_KEY: "k2", OPENAI_EXTRA_HEADERS: "X-Test:1",
    PROXY_SEND_CHROME_TOOLS: "0", PROXY_SEND_IOS_TOOLS: "0", PROXY_WEB_SEARCH: "0",
    PROXY_WEB_SEARCH_PROXY: "http://p:1",
    PROXY_WEB_SEARCH_ENGINES: '[{"name":"Other","url":"https://other.test/?q=%s"}]',
    OPENAI_COMPOSITE_MODELS: "openai:gpt-5.6-sol,local:qwen3:8b", OPENAI_COMPOSITE_MAX_WAIT_MS: "9999",
    OPENAI_KAGGLE_COMPOSITE_MODELS: "kaggle:openai/gpt-oss-120b,kaggle:google/gemini-3.6-flash",
    OPENAI_UPSTREAM_HEADERS_TIMEOUT_MS: "9999",
    OPENAI_COMPACT_MODELS: "groq:openai/gpt-oss-20b,local:qwen3:8b",
  };
  const baseline = configHash({ resolved: resolve({ config: {}, env: {}, project: {}, home: {} }) });
  const missing = [];
  for (const s of SETTINGS) {
    const h = configHash({ resolved: resolve({ config: {}, env: { [s.env]: alt[s.name] }, project: {}, home: {} }) });
    if (h === baseline) missing.push(s.name);
  }
  // DEFAULT_TEMP has no env var, so it is checked through its own source.
  const temp = configHash({ resolved: resolve({ config: {}, env: {}, project: {}, home: { temperature: "0.9" } }) });
  if (temp === baseline) missing.push("DEFAULT_TEMP");
  assert.deepEqual(missing, [], `settings absent from the hash: ${missing.join(", ")}`);
});

test("the code version tracks the source, so stale logic is visible with identical settings", () => {
  assert.match(codeVersion(), /^[0-9a-f]{12}$/);
  assert.equal(codeVersion(), codeVersion(), "memoized and stable within a process");
  // And it is genuinely derived from the files rather than being a constant someone must
  // remember to bump.
  const src = fs.readFileSync(fileURLToPath(new URL("./config.mjs", import.meta.url)), "utf8");
  assert.ok(src.includes("createHash"), "the version must be computed from the sources");
});

// ---------- coverage against the real proxy ----------

test("every setting the proxy reads is declared here", () => {
  // The drift this catches: a new `process.env.OPENAI_*` added straight into proxy.mjs would
  // be invisible to /health, to the hash, and to the settings window — so a change to it
  // would never restart a stale proxy.
  const src = fs.readFileSync(fileURLToPath(new URL("./proxy.mjs", import.meta.url)), "utf8");
  const declared = new Set(SETTINGS.map((s) => s.env).filter(Boolean));
  // Runtime plumbing, not configuration: these select a test mode or are read for their own
  // sake and deliberately stay out of the identity of the process.
  const exempt = new Set(["PROXY_NO_LISTEN", "PROXY_FORCE_IPV4", "LLMD_LOCAL_BASE"]);
  const found = new Set();
  for (const m of src.matchAll(/process\.env\.([A-Z_][A-Z0-9_]*)/g)) found.add(m[1]);
  const undeclared = [...found].filter((k) => !declared.has(k) && !exempt.has(k));
  assert.deepEqual(undeclared, [],
    `proxy.mjs reads settings this table does not declare: ${undeclared.join(", ")}`);
});

test("the project dotfile on disk parses, and holds only declared keys", () => {
  // A typo'd key in .openai-model is silent: the file is a KEY=VALUE bag with no schema, so
  // OPENAI_VERBOSTY=low simply does nothing forever.
  const onDisk = loadKV(fileURLToPath(new URL("../.openai-model", import.meta.url)));
  const declared = new Set();
  for (const s of SETTINGS) for (const k of s.project || []) declared.add(k);
  // Keys the LAUNCHER forwards to the agent. The proxy never reads them, but they live in the
  // same file, so they are legitimate residents rather than typos.
  const launcherKeys = /^CLAUDE_CODE_/;
  const unknown = Object.keys(onDisk).filter((k) => !declared.has(k) && !launcherKeys.test(k));
  assert.deepEqual(unknown, [], `unrecognised keys in .openai-model: ${unknown.join(", ")}`);
});

// ---------- config.jsonc syntax ----------
//
// A config.jsonc that does not parse is a hard error naming file:line:column. The parser used to be
// lenient, and this exact hand-edit (one stray quote) was accepted as `"prefix": ""` plus an invented
// key `"penrouter2:z-ai/glm-5.3-flash": 0`: the prefix classifier silently fell back to the default
// provider, and --validate said nothing.
const TYPO_CONFIG = `{
  // classifier routing
  "classifier": {
    "prefix": ""openrouter2:z-ai/glm-5.3-flash",
    "maxTools": 4,
  },
}
`;

function withConfigFile(body, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "config-test-"));
  const file = path.join(dir, "config.jsonc");
  fs.writeFileSync(file, body);
  try { return fn(file, dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test("the stray-quote typo in classifier.prefix is a parse error at its line:column, not a junk key", () => {
  withConfigFile(TYPO_CONFIG, (file) => {
    assert.throws(() => loadConfig(file), (e) => {
      assert.equal(e.name, "JsoncSyntaxError");
      assert.ok(e instanceof SyntaxError);
      assert.equal(e.line, 4);
      assert.equal(e.column, 17, "the 'o' right after the empty string \"\"");
      assert.ok(e.message.startsWith(`${file}:4:17: expected ',' or '}' after the value of "prefix", found 'openrouter2'`), e.message);
      // The offending source line is quoted, with the caret under column 17.
      const [, src, caret] = e.message.split("\n");
      assert.match(src, /"prefix": ""openrouter2:z-ai\/glm-5\.3-flash",$/);
      assert.equal(caret.indexOf("^"), src.indexOf('""openrouter2') + 2);
      return true;
    });
  });
});

test("other malformed shapes are hard errors too, each at the offending line:column", () => {
  const cases = [
    // [shape, body, line, column, reason]
    ["a bare identifier as a value", `{\n  "mode": proxy\n}`, 2, 11, /expected a value .*found 'proxy'/],
    ["a bare identifier as a key", `{\n  mode: "proxy"\n}`, 2, 3, /expected a "quoted" property name or '}', found 'mode'/],
    ["two adjacent strings", `{\n  "mode": "proxy" "defaultProvider": "openai"\n}`, 2, 19,
      /expected ',' or '}' after the value of "mode", found '"'/],
    ["a missing comma at a line end", `{\n  "a": { "x": 1 }\n  // note\n  "b": 2\n}`, 4, 3,
      /after the value of "a", found '"' \(missing ',' at the end of line 2\?\)/],
    ["an unterminated string", `{\n  "mode": "proxy,\n  "defaultProvider": "openai"\n}`, 2, 11, /unterminated string/],
    ["an unterminated block comment", `{\n  "mode": "proxy" /* note\n}`, 2, 19, /unterminated \/\* comment/],
    ["an unclosed object", `{\n  "mode": "proxy",\n`, 3, 1, /unterminated object \(the '\{' at 1:1 is never closed\)/],
    ["a doubled comma", `{\n  "mode": "proxy",,\n}`, 2, 19, /expected a "quoted" property name or '}', found ','/],
  ];
  for (const [shape, body, line, column, reason] of cases) {
    withConfigFile(body, (file) => {
      assert.throws(() => loadConfig(file), (e) => {
        assert.equal(e.name, "JsoncSyntaxError", shape);
        assert.deepEqual([e.line, e.column], [line, column], `${shape}: ${e.message}`);
        assert.match(e.reason, reason, shape);
        return true;
      }, shape);
    });
  }
});

test("legitimate JSONC still loads: comments, trailing commas; and a missing file is still {}", () => {
  const body = `{\n  // line comment\n  "mode": "proxy", /* block */\n  "composite": ["a:b", "c:d",],\n` +
    `  "classifier": { "prefix": "openrouter2:z-ai/glm-5.3-flash", "maxTools": -1.5e3, },\n}\n`;
  withConfigFile(body, (file, dir) => {
    assert.deepEqual(loadConfig(file), {
      mode: "proxy", composite: ["a:b", "c:d"], classifier: { prefix: "openrouter2:z-ai/glm-5.3-flash", maxTools: -1500 },
    });
    assert.deepEqual(loadConfig(path.join(dir, "absent.jsonc")), {}, "a fresh checkout still degrades to defaults");
  });
});

// The CLI verbs, run against a hermetic copy of this module beside a broken config.jsonc (CONFIG_FILE is
// <module dir>/../config.jsonc, so the copy reads the scratch file, never the developer's own).
function runCli(body, verb) {
  return withConfigFile(body, (file, dir) => {
    fs.mkdirSync(path.join(dir, "openai-proxy"));
    for (const f of ["config.mjs", "jsonc.cjs", "websearch.mjs"])   // config.mjs's local imports
      fs.copyFileSync(fileURLToPath(new URL(f, import.meta.url)), path.join(dir, "openai-proxy", f));
    return spawnSync(process.execPath, [path.join(dir, "openai-proxy", "config.mjs"), verb],
      { encoding: "utf8", env: { ...process.env, HOME: dir } });
  });
}

test("--validate reports the typo as an error at its line:column and exits 1", () => {
  const r = runCli(TYPO_CONFIG, "--validate");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^error: \S*config\.jsonc:4:17: expected ',' or '}' after the value of "prefix"/);
  assert.match(r.stdout, /"prefix": ""openrouter2/, "the offending line is quoted");
  assert.doesNotMatch(r.stdout + r.stderr, /\n\s+at /, "a clean message, not a stack trace");
});

test("--env (what run.sh evals) prints nothing to eval, the error on stderr, and exits 1", () => {
  const r = runCli(TYPO_CONFIG, "--env");
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "", "nothing for run.sh to eval");
  assert.match(r.stderr, /^error: \S*config\.jsonc:4:17: /);
  // And a well-formed file still emits exports.
  const ok = runCli(`{ "mode": "anthropic", }\n`, "--env");
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^export LLMD_MODE='anthropic'$/m);
});

// ---------- validation ----------

test("validation accepts the configuration this repository actually ships", () => {
  const project = loadKV(fileURLToPath(new URL("../.openai-model", import.meta.url)));
  // A key is supplied so the check under test is the shipped settings, not the developer's
  // keyring. Everything else comes from the file as committed.
  const { errors } = validate({ resolved: resolve({ config: {}, env: { OPENAI_API_KEY: "k" }, project, home: {} }) });
  assert.deepEqual(errors, [], `shipped .openai-model fails validation: ${errors.join("; ")}`);
});

test("validation rejects values that parse but cannot work", () => {
  const bad = (env) => validate({ resolved: resolve({ config: {}, env: { OPENAI_API_KEY: "k", ...env }, project: {}, home: {} }) }).errors;
  assert.match(bad({ PORT: "abc" }).join(), /PORT/);
  assert.match(bad({ PORT: "70000" }).join(), /PORT/);
  assert.match(bad({ PORT: "0" }).join(), /PORT/);
  assert.match(bad({ OPENAI_API: "grpc" }).join(), /OPENAI_API/);
  assert.match(bad({ OPENAI_REASONING_EFFORT: "extreme" }).join(), /REASONING_EFFORT/);
  assert.match(bad({ OPENAI_VERBOSITY: "shouty" }).join(), /VERBOSITY/);
  assert.match(bad({ OPENAI_BASE_URL: "not a url" }).join(), /BASE_URL/);
  // A missing key is an error, and it names every place it looked rather than just failing.
  const noKey = validate({ resolved: resolve({ config: {}, env: {}, project: {}, home: {}, keyfile: {} }) }).errors.join();
  assert.match(noKey, /API key/);
  assert.match(noKey, /\.openai-model/);
  assert.match(noKey, /\.openai-key/);
});

test("a loopback OPENAI_BASE_URL makes the API key optional (on-device server)", () => {
  // `local` provider points the proxy at Ollama/llama.cpp on localhost, which serve the OpenAI
  // API without a key — so a missing key must NOT be an error there.
  for (const base of ["http://127.0.0.1:11434/v1", "http://localhost:8080/v1", "http://[::1]:1234/v1"]) {
    const errs = validate({ resolved: resolve({ config: {}, env: { OPENAI_BASE_URL: base }, project: {}, home: {}, keyfile: {} }) }).errors.join();
    assert.doesNotMatch(errs, /API key/, `loopback ${base} must not require a key`);
  }
  // But a remote endpoint with no key is still an error.
  const remote = validate({ resolved: resolve({ config: {}, env: { OPENAI_BASE_URL: "https://api.openai.com/v1" }, project: {}, home: {}, keyfile: {} }) }).errors.join();
  assert.match(remote, /API key/);
});

test("validation warns about the tool-dropping configuration, without blocking it", () => {
  const r = validate({ resolved: resolve({ config: {},
    env: { OPENAI_API_KEY: "k", OPENAI_MODEL: "gpt-5.6-sol", OPENAI_API: "chat" }, project: {}, home: {} }) });
  assert.deepEqual(r.errors, [], "it is legal, just usually wrong");
  assert.match(r.warnings.join(), /responses/);
});

test("validation catches the cross-field mistakes that are hard to attribute later", () => {
  const warn = (env) => validate({ resolved: resolve({ config: {},
    env: { OPENAI_API_KEY: "k", OPENAI_API: "responses", ...env }, project: {}, home: {} }) }).warnings.join(" | ");
  assert.match(warn({ OPENAI_MAX_TURN_OUTPUT_TOKENS: "1000" }), /below the single-call cap/);
  assert.match(warn({ OPENAI_DEFAULT_MAX_TOKENS: "999999" }), /clamped/);
  assert.match(warn({ OPENAI_THINKING_MIN_BUDGET: "99999" }), /thinking will never be requested/);
  assert.match(warn({ OPENAI_CLASSIFIER_SLOW_MS: "60000" }), /fail-closed/);
});

test("web-search engines: config.jsonc's array, env JSON, the Yep-first default, and an explicit []", () => {
  const r = (config, env = {}) => resolve({ config, env, project: {}, home: {} });
  const dflt = r({});
  assert.deepEqual(dflt.values.PROXY_WEB_SEARCH_ENGINES.map((e) => e.name),
    ["Yep", "Qwant Lite", "Startpage", "Swisscows", "Brave Search", "Bing"]);
  assert.equal(dflt.values.PROXY_WEB_SEARCH_ENGINES[0].url, "https://yep.com/?q=%s");
  const mine = [{ name: "Mine", url: "https://mine.test/?q=%s" }];
  const fromCfg = r({ tools: { webSearchEngines: mine } });
  assert.deepEqual(fromCfg.values.PROXY_WEB_SEARCH_ENGINES, mine);
  assert.equal(fromCfg.sources.PROXY_WEB_SEARCH_ENGINES, "config");
  const fromEnv = r({ tools: { webSearchEngines: mine } }, { PROXY_WEB_SEARCH_ENGINES: '[{"name":"Env","url":"https://env.test/%s"}]' });
  assert.deepEqual(fromEnv.values.PROXY_WEB_SEARCH_ENGINES, [{ name: "Env", url: "https://env.test/%s" }], "env wins");
  // Emptying the list in Settings is a choice, not "unset": it must not snap back to the defaults.
  assert.deepEqual(r({ tools: { webSearchEngines: [] } }).values.PROXY_WEB_SEARCH_ENGINES, []);
  assert.notEqual(configHash({ resolved: dflt }), configHash({ resolved: fromCfg }), "a new engine list restarts the proxy");
});

test("validation warns about unusable web-search engines and an engine-less search", () => {
  const warn = (cfg, env = {}) => validate({ resolved: resolve({ config: cfg,
    env: { OPENAI_API_KEY: "k", OPENAI_API: "responses", ...env }, project: {}, home: {} }) }).warnings.join(" | ");
  const bad = warn({ tools: { webSearchEngines: [{ name: "NoTerm", url: "https://a.test/?q=" }, { name: "Ok", url: "https://b.test/?q=%s" }] } });
  assert.match(bad, /web-search engine 'NoTerm' has no %s for the search terms — it will be skipped/);
  assert.doesNotMatch(bad, /no usable web-search engine/);
  assert.match(warn({ tools: { webSearchEngines: [] } }), /no usable web-search engine is configured/);
  assert.doesNotMatch(warn({ tools: { webSearchEngines: [] } }, { PROXY_WEB_SEARCH: "0" }), /web-search/, "search off -> no warning");
  assert.doesNotMatch(warn({}), /web-search/, "the defaults are all usable");
});

test("every table entry is well formed", () => {
  const names = new Set();
  for (const s of SETTINGS) {
    assert.ok(s.name, "a setting needs a name");
    assert.ok(!names.has(s.name), `duplicate setting ${s.name}`);
    names.add(s.name);
    if (s.derived) continue;
    assert.ok(["str", "strBlankOk", "int", "bool01", "flag1", "engines"].includes(s.type),
      `${s.name} has type '${s.type}'`);
    if (s.type === "int" || s.type === "str" || s.type === "strBlankOk" || s.type === "bool01" || s.type === "engines")
      assert.equal(typeof s.default, "string", `${s.name} default must be the raw string form`);
    if (s.type === "int" && "zero" in s)
      assert.ok(typeof s.zero === "number", `${s.name} zero must be numeric`);
  }
});
