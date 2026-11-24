// Make an evaluation run hermetic. IMPORTED FOR ITS SIDE EFFECTS, and it must be evaluated BEFORE
// openai-proxy/config.mjs (and so jsonc.cjs) is first loaded anywhere in the process. jsonc.cjs fixes the
// config path when it loads, so setting LLMD_CONFIG_FILE any later is silently ignored. report.mjs imports
// config.mjs for its metadata, and doing this inside run() let the developer's real config.jsonc leak into
// a freeze. harness.mjs imports this module first, and run() checks that the path took effect.
//
// A baseline that depends on local state is not a baseline. The local state is:
//   - the side-effect stores (usage ledger, provenance, manifest), which an evaluation must neither
//     write into nor read;
//   - the developer's config.jsonc. It sets the default provider and model, the classifier fallover chains
//     (whose "<provider>:<model>" members route PAST the fake upstream to the real providers, on the real
//     .openai-key keys), tools.dropGroups and the provider registry;
//   - the ambient environment, for the settings the baseline was recorded under.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The settings the frozen baseline was recorded under: the checked-in .openai-model at the original freeze
// (3e767e4, 2026-08-13), plus that day's safety-classifier default. They used to arrive implicitly, from
// whatever project file the machine had. Pinned here, the baseline measures the CODE, and a settings edit
// on the developer's machine can no longer pass for a behaviour change (or hide one). They are pinned in env
// (which outranks config.jsonc) because resolve() rewrites the gpt-5.x classifier defaults to the main model
// on a non-OpenAI base (the fake upstream is loopback) unless they are set explicitly.
export const RECORDED_UNDER = Object.freeze({
  OPENAI_MODEL: "gpt-5.6-sol",
  OPENAI_API: "responses",
  OPENAI_CLASSIFIER_MODEL: "gpt-5.4-nano",
  OPENAI_CLASSIFIER_SAFETY_MODEL: "gpt-5.4-2026-03-05",
  OPENAI_REASONING_EFFORT: "max",
  OPENAI_VERBOSITY: "high",
  OPENAI_COMPACT_MODEL: "gpt-4.1-mini",
  OPENAI_OUTPUT_FIXUPS: "1", OPENAI_PERSISTENCE: "1", OPENAI_AUTO_CONTINUE: "1", OPENAI_MAX_CONTINUATIONS: "2",
  OPENAI_MAX_TRANSPORT_RETRIES: "2", OPENAI_SHOW_THINKING: "1", OPENAI_COMPACT_SUMMARY: "1",
  OPENAI_DEFAULT_MAX_TOKENS: "8192", OPENAI_CONTINUE_ON_TRUNCATION: "1", OPENAI_MAX_TURN_OUTPUT_TOKENS: "56000",
});

process.env.PROXY_NO_LISTEN = "1";
process.env.OPENAI_API_KEY = "eval-not-a-real-key";
Object.assign(process.env, RECORDED_UNDER);

export const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "eval-"));
process.env.PROXY_USAGE_FILE = `${SCRATCH}/usage.json`;
process.env.PROXY_PROVENANCE_DIR = `${SCRATCH}/provenance`;
process.env.PROXY_MANIFEST_FILE = `${SCRATCH}/manifest.json`;
// An empty config: every setting is RECORDED_UNDER's value or the shipped default, on any machine.
process.env.LLMD_CONFIG_FILE = `${SCRATCH}/config.jsonc`;
fs.writeFileSync(process.env.LLMD_CONFIG_FILE, "{}\n");
