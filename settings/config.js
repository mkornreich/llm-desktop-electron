// Read/write the launcher's dot files for the settings GUI.
//
// The one hard requirement: these files are mostly DOCUMENTATION — each carries the
// reasoning for why a setting exists and what breaks without it. So a write must replace
// only the `KEY=value` line and leave every other byte alone. Rewriting the file from the
// schema would silently delete all of that, which is why writeValues() does surgical line
// replacement and appends (with a marker comment) only when a key is genuinely absent.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const jsonc = require("../openai-proxy/jsonc.cjs");   // shared comment-preserving JSONC reader/editor

const ROOT = path.resolve(__dirname, "..");
const filePath = (f) => path.join(ROOT, f);

// Every parameter the launcher or the proxy actually reads. `file` is where it is persisted.
const SCHEMA = [
  { group: "Provider", file: ".provider", key: "PROVIDER", type: "enum",
    options: ["proxy", "anthropic"], default: "proxy",
    label: "Model backing the agent",
    help: "anthropic = the agent calls Anthropic directly with Claude (stock behaviour). proxy = route the agent through the local translation proxy (Anthropic Messages in, OpenAI out) to whichever upstream you choose below — OpenAI, an on-device Ollama, OpenRouter, Cohere or Gemini. A single turn can also run on any provider you hold a key for by picking a <provider>:<model> from the Code-tab model dropdown. Only the agent is affected; the chat window is always remote claude.ai." },
  { group: "Provider", file: ".provider", key: "DEFAULT_PROVIDER", type: "enum",
    options: [], default: "openai",   // filled from config.jsonc providers at load (see buildProviderSchema block)
    label: "Default upstream (proxy mode)",
    help: "In proxy mode, which upstream backs the DEFAULT (un-picked) turns, the background classifier and compaction. Configure each provider's model in its own group below (openai -> OpenAI model, ollama -> Ollama model, etc.) and put remote keys in .openai-key. Each turn can still route elsewhere by picking a <provider>:<model> in the Code-tab dropdown. Ignored in anthropic mode." },
  { group: "Provider", file: ".provider", key: "ON_DEVICE_ENGINE", type: "enum",
    options: ["freetoken", "ollama", "off"], default: "freetoken",
    label: "On-device engine",
    help: "Which local inference engine runs on the GPU — only ONE fits an 8GB card. 'freetoken' = the FreeToken engine on :1919; 'ollama' = the managed Ollama on :11435; 'off' = run NO on-device engine (the launcher starts neither, freeing the GPU — use this when you work entirely through cloud models / Composite). The selected engine is the one the launcher autostarts, the one an on-device default/classifier resolves to, and the ONLY one whose models appear in the Code-tab dropdown. When 'off', no local models are offered and a default (un-picked) turn falls back to the first cloud provider in your Composite chain that has a key. Restart (or relaunch) to apply." },

  // The local (on-device) model, its own file. .ollama-model reuses the OPENAI_MODEL/OPENAI_API
  // keys the proxy reads, so these entries carry a distinct `key` (the unique id the GUI tracks)
  // plus a `fileKey` (the actual line written to .ollama-model) to avoid colliding with the
  // .openai-model group above.
  { group: "Ollama model", file: ".ollama-model", key: "LOCAL_MODEL", fileKey: "OPENAI_MODEL",
    type: "ollama", default: "", placeholder: "qwen2.5:7b-instruct",
    label: "On-device model",
    help: "The Ollama model the agent runs when PROVIDER=ollama. The dropdown lists models installed in Ollama (managed :11435 and system :11434); pull more with `ollama pull <name>` and reopen this window. Give a model its context with a CONTEXT_<model>=<tokens> line in .ollama-model — run.sh sizes the managed instance from it." },
  { group: "Ollama model", file: ".ollama-model", key: "LOCAL_API", fileKey: "OPENAI_API",
    type: "enum", options: ["chat", "responses"], default: "chat",
    label: "API surface",
    help: "Ollama's OpenAI-compatible endpoint speaks Chat Completions, so this is normally 'chat'. Chat caps tools at 128 while this app sends 200+, so some are dropped — a limit of the local server, not the proxy." },
  { group: "Ollama model", file: ".ollama-model", key: "OLLAMA_AUTOSTART", type: "bool",
    default: "1", label: "Auto-start a managed Ollama",
    help: "On: run.sh brings up its own Ollama on the managed port with the context and GPU tuning below, sharing the system Ollama's models. Off: you run and size Ollama yourself and the proxy talks to OPENAI_BASE_URL from .ollama-model." },
  { group: "Ollama model", file: ".ollama-model", key: "LOCAL_CONTEXT", type: "ollama-context",
    default: "32768", label: "Context window (tokens)",
    help: "Per model: the tokens the managed Ollama loads the SELECTED model with. Saved as a CONTEXT_<model> line in .ollama-model — run.sh reads it and it overrides the OLLAMA_CONTEXT_LENGTH default. Picking a different model above shows that model's context. Bigger costs VRAM; the q8_0 KV cache and flash attention roughly halve it." },
  { group: "Ollama model", file: ".ollama-model", key: "OLLAMA_KEEP_ALIVE", type: "text",
    default: "30m", placeholder: "30m",
    label: "Keep the model loaded for",
    help: "How long Ollama keeps the model resident after the last request (e.g. 30m, 1h, 0 to unload immediately, -1 to keep forever). run.sh also unloads it from the GPU when the app exits." },
  { group: "Ollama model", file: ".ollama-model", key: "OLLAMA_MANAGED_PORT", type: "int",
    default: "11435", label: "Managed Ollama port",
    help: "The side port run.sh runs its own Ollama on, kept off the system Ollama's 11434 so the two never fight over a bound port." },

  { group: "OpenAI model", file: ".openai-model", key: "OPENAI_MODEL", type: "text",
    default: "gpt-5.6-sol", placeholder: "gpt-5.6-sol",
    suggestions: ["gpt-5.6-sol", "gpt-5.5", "gpt-5.3-codex", "gpt-5.4", "gpt-4.1"],
    label: "Model", help: "Any OpenAI model id. Measured on this app's real 236-tool request: gpt-5.6-sol answered in 4-7s with a >=622k context and accepted reasoning effort 'max'; gpt-5.3-codex took 54-105s with a 272k window and steps down to 'xhigh'. Names containing 'codex' route to Responses automatically — ANY OTHER model needs the API surface below set to 'responses', or it lands on Chat Completions and 108 of the 236 tools are dropped." },
  { group: "OpenAI model", file: ".openai-model", key: "OPENAI_API", type: "enum",
    options: ["", "chat", "responses"], default: "responses",
    label: "API surface",
    help: "Blank = auto, which only means Responses for models with 'codex' in the name. Set it to 'responses' for anything else, including the default gpt-5.6-sol: Chat Completions caps tools at 128 and this app sends 236, so 108 get dropped, and some models refuse outright ('Function tools with reasoning_effort are not supported for gpt-5.6-sol in /v1/chat/completions'). Responses has no observed tool cap (probed to 512) and is the only surface with reasoning controls." },
  { group: "OpenAI model", file: ".openai-model", key: "OPENAI_CLASSIFIER_MODEL", type: "classifiermodel",
    default: "gpt-4.1-mini", suggestions: ["gpt-4.1-mini", "gpt-5.4", "gpt-5.3-codex"],
    label: "Prefix-detection model",
    help: "For the Bash command-prefix detection call only. Latency-sensitive and low-stakes, so a small model is the point. Measured accuracy: gpt-4.1-mini 12/14, gpt-5.4 and gpt-5.3-codex 13/14." },
  { group: "OpenAI model", file: ".openai-model", key: "OPENAI_CLASSIFIER_SAFETY_MODEL", type: "composite", classifierChain: true,
    default: "", suggestions: ["freetoken:gemma-4-e2b", "gemini:gemini-3-flash-preview", "cohere:command-a-plus-05-2026", "gpt-5.4-2026-03-05"],
    placeholder: "freetoken:gemma-4-e2b,gemini:gemini-3-flash-preview",
    label: "Auto-mode safety-verdict model(s)",
    help: "An ordered FALLOVER CHAIN for the auto-mode safety verdict — add / remove / reorder members below. The proxy tries them in turn: a member's overflow or error falls over to the next, and EVERY member judges the full transcript (never shortened), so a fallover only tries a different model — it never weakens the check. The verdict fails closed only if ALL members fail. One member = single-shot; EMPTY = use the main model (accept the latency). Each member is a specific provider model you hold a key for, or a local one (freetoken:/local:). Order is the tradeoff: put the on-device gemma FIRST for privacy (it answers most verdicts, ~50s on an 8GB card, and falls over to the cloud only when it overflows/errors — instead of failing closed to manual approval); put a fast big-context cloud model FIRST for ~1-3s verdicts, at the cost of egressing the transcript on every verdict. Claude Code aborts a verdict at 60s and DENIES — a cloud member keeps you well under that. Changing this restarts the proxy." },
  { group: "OpenAI model", file: ".openai-model", key: "OPENAI_CLASSIFIER_MAX_TOOLS", type: "int",
    default: "4",
    label: "Classifier tool-count ceiling",
    help: "A classifier call is a verdict and carries no tools. Above this many tools, a prompt that matches the classifier contract is treated as a normal agent turn instead — which stops a session that merely quotes the contract from having its own turns misrouted. Raise only if a real classifier call starts being missed." },
  { group: "OpenAI model", file: ".openai-model", key: "OPENAI_PICKER_MODELS", type: "text",
    default: "", placeholder: "gpt-5.3-codex:GPT-5.3 Codex,gpt-5.4:GPT-5.4",
    label: "Models offered in the picker", help: "Comma-separated id:Label pairs served from the proxy's /v1/models. Blank uses the built-in list." },

  // Composite (fallback) model. OPENAI_COMPOSITE_MODELS is an ordered comma-separated member list edited by
  // the reorderable picker (type "composite"); it is stored as a single .openai-model line. The "Composite"
  // entry appears first in the Code-tab dropdown and is the default for new sessions.
  { group: "Composite model", file: ".openai-model", key: "OPENAI_COMPOSITE_MODELS", type: "composite",
    default: "", placeholder: "openai:gpt-5.6-sol,gemini:gemini-3-flash-preview,local:qwen3:8b",
    label: "Fallback chain (ordered)",
    help: "The models the 'Composite' entry tries in turn. When a turn runs on Composite — the FIRST entry in the Code-tab dropdown and the default for new sessions — the proxy calls each member until one answers, falling over on any transport/HTTP error and honoring Retry-After on 429s. Add / remove / reorder members below; each is a specific provider model you hold a key for (openai:/gemini:/cohere:/openrouter:) or a local Ollama model (local:). Empty = no Composite entry. Every OTHER model keeps its normal single-shot behaviour. Changing this restarts the proxy." },
  { group: "Composite model", file: ".openai-model", key: "OPENAI_COMPOSITE_MAX_WAIT_MS", type: "int",
    default: "30000",
    label: "Max wait when all members are rate-limited (ms)",
    help: "Fast-failover means a 429 never blocks while another member is still available. Only once EVERY member is rate-limited does the proxy wait — for the soonest member's Retry-After, capped here per-member and cumulatively — then retry. Past the cap it returns the 429 with Retry-After so the agent backs off. Default 30000 (30s)." },

  // Kaggle-only composite ("kaggle-composite"): a SECOND fallback chain whose members are all Kaggle Model
  // Proxy models. Stored at config.jsonc kaggleComposite; appears as a separate "Kaggle (fallback)" entry
  // in the Code-tab dropdown, but is NOT the default for new sessions.
  { group: "Composite model", file: ".openai-model", key: "OPENAI_KAGGLE_COMPOSITE_MODELS", type: "composite",
    default: "", placeholder: "kaggle:anthropic/claude-sonnet-5@default,kaggle:google/gemini-3.6-flash",
    label: "Kaggle fallback chain (ordered)",
    help: "The models the separate 'Kaggle (fallback)' dropdown entry tries in turn — all Kaggle Model Proxy models (pick the kaggle: entries below). Kaggle's AI quota is a daily/monthly USD inference budget minted from your ~/.kaggle/access_token, SEPARATE from the GPU/TPU accelerator hours, so this chain never spends GPU quota. Empty = no 'Kaggle (fallback)' entry. Changing this restarts the proxy." },

  { group: "Reasoning", file: ".openai-model", key: "OPENAI_REASONING_EFFORT", type: "enum",
    options: ["none", "minimal", "low", "medium", "high", "xhigh", "max"], default: "max",
    label: "Reasoning effort",
    help: "API-wide enum; each model supports only a subset and the proxy steps down to the highest it accepts (gpt-5.3-codex and gpt-5.4 cap at xhigh; gpt-5.6-sol accepts max). Effort is billed as output and mostly invisible — one xhigh turn billed 6,791 output tokens for a 1,365-character answer." },
  { group: "Reasoning", file: ".openai-model", key: "OPENAI_SHOW_THINKING", type: "bool",
    default: "1", label: "Show the model's thinking",
    help: "Maps OpenAI reasoning summaries to Anthropic thinking blocks. Summaries only — raw chain-of-thought is not available from the API at any setting." },
  { group: "Reasoning", file: ".openai-model", key: "OPENAI_THINKING_MIN_BUDGET", type: "int",
    default: "4000", label: "Minimum budget for thinking",
    help: "Reasoning shares max_output_tokens with the answer, so thinking is only requested above this budget. Set too low and small calls (e.g. 64-token title generation) come back empty." },

  { group: "Reasoning", file: ".openai-model", key: "OPENAI_VERBOSITY", type: "enum",
    options: ["", "low", "medium", "high"], default: "high",
    label: "Output verbosity",
    help: "Native OpenAI text.verbosity. gpt-5.3-codex is terse enough that tool-calling turns came back with zero prose — a bare tool chip and no explanation (issue #1). Blank omits the parameter." },

  { group: "Agent behaviour", file: ".openai-model", key: "OPENAI_PERSISTENCE", type: "bool",
    default: "1", label: "Persistence directive",
    help: "Tells the model to finish the request before ending its turn, and not to offer to act when it can just act. Note: A/B testing could not show this changes behaviour on its own." },
  { group: "Agent behaviour", file: ".openai-model", key: "OPENAI_BARE_MODE", type: "bool",
    default: "0", label: "Bare requests (no system prompt or tools)",
    help: "Sends ONLY the conversation messages upstream on a main turn — strips the whole system prompt and every tool (and tool_choice). For probing a model raw. Classifier and compaction turns are unaffected (they need their prompt). Off by default." },
  { group: "Agent behaviour", file: ".openai-model", key: "OPENAI_AUTO_CONTINUE", type: "bool",
    default: "1", label: "Auto-continue unfinished turns",
    help: "When a turn ends announcing an action but calling no tool, the proxy re-prompts and splices the result into the same message. Measured 6/6 acted with it on vs 4/6 off. Never fires on confirmation requests for destructive actions." },
  { group: "Agent behaviour", file: ".openai-model", key: "OPENAI_MAX_CONTINUATIONS", type: "int",
    default: "2", label: "Max continuations per turn", help: "Upper bound on the above." },
  { group: "Agent behaviour", file: ".openai-model", key: "OPENAI_OUTPUT_FIXUPS", type: "bool",
    default: "1", label: "Output shaping (math + SVG)",
    help: "Rewrites \\(…\\) to $…$ and \\[…\\] to $$…$$ (fence-aware), and tells the model to render images with the widget tool rather than pasting raw markup." },
  { group: "Agent behaviour", file: ".openai-model", key: "OPENAI_CLASSIFIER_SLOW_MS", type: "int",
    default: "20000", label: "Warn when a safety verdict takes this long (ms)",
    help: "Claude Code gives its auto-mode safety classifier a 60s wall-clock budget and fails CLOSED when it expires — you get \"<model> is temporarily unavailable, so auto mode cannot determine the safety of X\" and the action is denied. A verdict is about 11 output tokens, so anything near that budget means the proxy is the bottleneck. This only controls when the log warns." },
  { group: "Agent behaviour", file: ".openai-model", key: "OPENAI_EMPTY_RETRY", type: "bool",
    default: "1", label: "Retry a turn that came back empty",
    help: "Sometimes the upstream stream ends without reporting a result — no content, no usage, no completed/incomplete event. That used to surface as a diagnostic and stall the session: send a message, wait ~40s, get nothing. It now asks again (dropping reasoning, which shortens the silent phase that gets cut). Skipped for refusals, for hard upstream errors, and for truncated turns, which have their own resume path." },
  { group: "Agent behaviour", file: ".openai-model", key: "OPENAI_MAX_TRANSPORT_RETRIES", type: "int",
    default: "2", label: "Retries when the upstream connection drops",
    help: "A dropped socket is not an answer. undici reports one as TypeError('terminated') mid-stream, and until this existed nothing retried it: the proxy ended the turn, and the CLI could not step in because it had already been handed HTTP 200 and a partial stream — 97 turns in one log died that way. Scope is the Responses STREAMING path: retried only while NOTHING has been sent to the client yet, because past the first delta a fresh response would renumber content blocks the client already holds. A drop after that point, or one that outlives these retries, ends the turn with an explicit error event and stop_reason=error — never end_turn, and never a half-assembled tool call the agent might execute. Chat Completions streaming and the initial pre-header fetch are not covered. Never fires for an API refusal or a context-window error, which are answers rather than transport faults. 0 disables it. Separately, a dropped connection can no longer kill the proxy itself: process-level guards log it and keep serving other sessions (a read ETIMEDOUT took the whole proxy down on 08-13)." },
  { group: "Agent behaviour", file: ".openai-model", key: "OPENAI_MAX_EMPTY_RETRIES", type: "int",
    default: "2", label: "Max empty-turn retries",
    help: "How many times to re-ask before giving up and showing the diagnostic. Each retry costs a full request, so keep it small." },
  { group: "Agent behaviour", file: ".openai-model", key: "OPENAI_TASK_ECHO", type: "bool",
    default: "1", label: "Show the task list when it changes",
    help: "When the agent calls TaskCreate, TaskUpdate or TodoWrite, appends the actual list as a markdown checklist. The session otherwise shows only a collapsed label, and neither tool result carries the list — TaskUpdate returns just \"Updated task #3 status\". Rendered from the model's own tool arguments plus the task list the CLI puts in the transcript; never invented." },

  { group: "Claude CLI", file: ".openai-model", key: "CLAUDE_CODE_BG_CLASSIFIER_MODEL", type: "modelpicker",
    default: "gpt-4.1-mini",
    suggestions: ["gpt-4.1-mini", "groq:openai/gpt-oss-20b", "gemini:gemini-3-flash-preview", "mistral:mistral-small-latest", "cohere:command-r7b-12-2024"],
    label: "Background classifier model",
    help: "The small/fast model Claude Code uses for background classification. Pick from your providers' models (the list is your live catalog) or type any id: a bare id (e.g. gpt-4.1-mini) runs on the default upstream, while a <provider>:<model> pick routes to that provider. Prefer a small, cheap model. Forwarded to the agent in proxy mode only — it holds a non-Claude id, so Anthropic mode drops it deliberately." },
  { group: "Claude CLI", file: ".openai-model", key: "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY", type: "bool",
    default: "1", label: "Gateway model discovery",
    help: "Makes the app list the proxy's /v1/models in its picker. OpenAI mode only." },
  { group: "Claude CLI", file: ".openai-model", key: "OPENAI_CLAUDE_CODE_MODEL", type: "text",
    default: "claude-opus-4-8[1m]", placeholder: "claude-opus-4-8[1m]",
    label: "Claude Code internal identity",
    help: "Client capability identity, not the OpenAI answering model. In OpenAI mode the repository-owned disclaimer helper ignores whichever claude-* model Desktop selected and rewrites the bundled/cache Claude main-model argument to this value. The supported [1m] suffix activates Claude Code's 1M capability; Claude Code then strips it before /v1/messages, so the proxy receives claude-opus-4-8 and maps that normalized identity to the OpenAI Model setting. Subagents get the same identity through CLAUDE_CODE_SUBAGENT_MODEL, which the helper sets because subagents run in-process with no argv to rewrite — they were previously going out as claude-sonnet-5 with Sonnet's ordinary window, and caused 344 of 402 measured client-side compactions. Anthropic mode is an exact passthrough and injects nothing. Do not put an OpenAI model id here: proxy routing happens too late to affect the client's context resolver." },

  { group: "Output limits", file: ".openai-model", key: "OPENAI_CONTINUE_ON_TRUNCATION", type: "bool",
    default: "1", label: "Continue when cut off by the output cap",
    help: "When a turn ends truncated at max_output_tokens, the proxy resumes it and appends to the same message instead of handing back a half-finished answer (issue #8)." },
  { group: "Output limits", file: ".openai-model", key: "OPENAI_MAX_TURN_OUTPUT_TOKENS", type: "int",
    default: "56000", label: "Max total output per turn",
    help: "Ceiling on output tokens spliced into a single assistant message across continuations. Kept under the client's own per-response maximum, which reports 'Claude's response exceeded the 64000 output token maximum'." },
  { group: "Output limits", file: ".openai-model", key: "OPENAI_DEFAULT_MAX_TOKENS", type: "int",
    default: "8192", label: "Default budget when unspecified",
    help: "Used only when the client omits max_tokens. Previously inherited maxTokens=512 from ~/.dbeaver-ai-complete, a DBeaver setting, which starved such requests." },

  { group: "Compaction", file: ".openai-model", key: "OPENAI_MAX_TEXT_CHARS", type: "int",
    default: "400000", label: "Truncate an oversized message above (chars)",
    help: "Last resort when the context overflows and there are no tool results left to trim. Both compactors only touch tool results, so one giant message — a pasted log, a 300k-token document — used to make compaction give up entirely and fail the turn with no content. The largest text payload above this size is cut down, oldest first, never the most recent message, and the cut is stated in the text rather than hidden. 400000 chars is roughly 100k tokens." },
  { group: "Compaction", file: ".openai-model", key: "OPENAI_COMPACT_SUMMARY", type: "bool",
    default: "1", label: "Summarise instead of discarding",
    help: "When the context window fills, old tool output is compacted. With this on, a cheap model condenses what is being dropped into a factual digest — file paths, symbols, errors, conclusions — instead of replacing it with a placeholder. Costs one extra call per compaction and falls back to plain truncation on any failure." },
  { group: "Compaction", file: ".openai-model", key: "OPENAI_COMPACT_MODEL", type: "text",
    default: "gpt-4.1-mini", suggestions: ["gpt-4.1-mini", "gpt-4.1", "gpt-5.4"],
    label: "Summarising model (single, fallback)",
    help: "Used for compaction digests when the chain below is empty. Runs on the default upstream (auto-swapped to that upstream's own model when it isn't OpenAI). Small and fast is the point; it never answers the user. The 'Compaction model chain' below takes precedence when set." },
  { group: "Compaction", file: ".openai-model", key: "OPENAI_COMPACT_MODELS", type: "composite", responsesOnly: true,
    default: "",
    label: "Compaction model chain (ordered, responses-only)",
    help: "A composite/fallback chain for the compaction summariser: the models it tries in turn (each on its OWN provider + key) until one succeeds — so if your first choice is rate-limited or down, compaction still happens. Only models on providers that serve /responses can be chosen (OpenAI / Groq / Ollama Cloud / on-device Local); gemini/cohere/mistral are chat-only and excluded. Empty = the single Summarising model above on the default upstream. Add / remove / reorder with the picker; changing it restarts the proxy." },

  { group: "Privacy", file: ".privacy", key: "DISABLE_TELEMETRY", type: "bool", default: "1",
    label: "Disable all telemetry",
    help: "Three levers at once: env vars for the agent, PRIVACY_DISABLE_TELEMETRY plus bundle patches for the desktop shell (whose gates are otherwise MDM-only), and DNS sinkholing for the renderer's Datadog/Sentry and the first-party-proxied analytics hosts. Verified 0 bytes egress." },

  { group: "Compaction", file: ".openai-model", key: "CLAUDE_CODE_AUTO_COMPACT_WINDOW", type: "int",
    default: "900000", label: "Client context upper bound (tokens)",
    help: "An upper bound, not an unconditional override: Claude Code first resolves the capability of its internal identity, then clamps this value to it. Bundled 2.1.219 resolved unsuffixed claude-opus-4-8 over localhost to 200,000, so the 900,000 setting could not prevent ordinary auto-compaction near 167,000 (200k minus the 20k output reserve and 13k compaction reserve). With the supported [1m] internal identity, this 900,000 bound yields about 880,000 tokens shown as available after the output reserve and ordinary auto-compaction near 867,000 after the additional compaction reserve. gpt-5.6-sol accepted 920,011 measured input tokens and rejected 930,000; the lower bound leaves room for its 64k maximum response. Change this with the OpenAI answering model; per-model measurements are not interchangeable. OpenAI mode only. Proxy overflow compaction is a separate fallback after an upstream context error." },

  { group: "Sessions", file: ".sync", key: "SYNC_CLAUDE_SESSIONS", type: "bool",
    default: "1", label: "Share the session store with Claude Desktop",
    help: "Makes user-data/claude-code-sessions a symlink to Claude Desktop's store, so sessions are one set of files and travel both ways instantly (issue #3). This replaced a one-way copy that let the two stores drift apart — 13 sessions existed only in the real install and 64 only here. Two consequences: this build now writes into the real install's data, and deleting a session deletes it for both apps. Unmerged sessions block the link; run scripts/merge-sessions.mjs first." },
  { group: "Sessions", file: ".sync", key: "SYNC_CLAUDE_GROUPING", type: "bool",
    default: "1", label: "Merge sidebar grouping with Claude Desktop",
    help: "Merges the claude.ai sidebar grouping between both apps, in both directions, at launch and again after quit (issue #3). The authority is dframe-store.state.customGroupsByScope — the groups, the assignments map saying which session is in which group, and the per-group order — plus the groupBy mode and starred groups. LSS-persisted.dframe-group-scopes is only a legacy mirror the app regenerates: merging into it looked like it worked, then the app relaunched and put its own value straight back. Everything else is left alone, including sidebarWidth and which groups you have collapsed. This replaced a one-way whole-directory copy that replaced all ~371 of the destination's claude.ai keys to fix 3, and that discarded the other side's work: the real install had 69 assignments and this build 61, each with some the other lacked, for a union of 71. Deletions do not propagate — remove a group in one app and the merge restores it from the other. Local Storage still cannot be shared like the session store: LevelDB allows one process at a time, so a profile is only written while its own app is closed, and skipped with a note if not; reads use a snapshot and need no lock. Backs the directory up to Local Storage.grouping-bak and verifies by reading back. Needs node and classic-level." },

  // Tools. Whether the proxy forwards specific MCP tool groups to the model. Off strips the group
  // from every request (it never reaches the model and does not eat the tool budget / context).
  { group: "Tools", file: ".openai-model", key: "PROXY_SEND_CHROME_TOOLS", type: "bool",
    default: "1", label: "Send Chrome browser tools (mcp__claude-in-chrome)",
    help: "On: forward the Claude-for-Chrome browser tools (~22 tools) to the model. Off: strip them from every request, so they don't reach the model or consume its tool budget / context. Applies to any proxy mode (openai/local/openrouter); changing it restarts the proxy." },
  { group: "Tools", file: ".openai-model", key: "PROXY_SEND_IOS_TOOLS", type: "bool",
    default: "1", label: "Send iOS Simulator tools (mcp__Claude_Code_iOS)",
    help: "On: forward the Claude Code iOS Simulator tools to the model. Off: strip them from every request. Useful for shrinking the ~40k-token tool block a small local model has to fit in its context. Changing it restarts the proxy." },
  { group: "Tools", file: ".openai-model", key: "PROXY_WEB_SEARCH", type: "bool",
    default: "1", label: "Run web search locally",
    help: "On: the proxy executes Claude Code's WebSearch by fetching the search engines below (in order) and injecting the results, since a local model can't run Anthropic's server-side search. Off: WebSearch is left to the (unrunnable) server tool. Changing it restarts the proxy." },
  { group: "Tools", file: ".openai-model", key: "PROXY_WEB_SEARCH_ENGINES", type: "engines",
    default: JSON.stringify([
      { name: "Yep", url: "https://yep.com/?q=%s" },
      { name: "Qwant Lite", url: "https://lite.qwant.com/?q=%s" },
      { name: "Startpage", url: "https://www.startpage.com/sp/search?query=%s" },
      { name: "Swisscows", url: "https://swisscows.com/en/web?query=%s" },
      { name: "Brave Search", url: "https://search.brave.com/search?q=%s" },
      { name: "Bing", url: "https://www.bing.com/search?q=%s" },
    ]),
    label: "Web search engines (fallback order)",
    help: "Each engine is a name plus its results URL with %s where the search terms go (e.g. https://yep.com/?q=%s). They are tried top to bottom: the first that returns results answers, and a blocked, failing or empty one falls through to the next. An engine that answers with a bot check (Cloudflare, DataDome, a captcha) counts as blocked — measured from this machine, Yep, Qwant Lite, Startpage and Swisscows all do, so Brave and Bing at the end keep search working. Changing it restarts the proxy." },
  { group: "Tools", file: ".openai-model", key: "PROXY_WEB_SEARCH_PROXY", type: "text",
    default: "", placeholder: "http://host:port",
    label: "Web-search proxy (optional)",
    help: "Route the search-engine fetches through an HTTP/SOCKS proxy (e.g. http://host:port or socks5://host:port) when an engine blocks or rate-limits your IP. Empty = direct." },

  // Diagnostics. Both live in .diagnostics, which run.sh reads and exports into the launch
  // environment — DESKTOP_LOG_LEVEL for the app, PROXY_DUMP_TOOLS for the proxy.
  { group: "Diagnostics", file: ".diagnostics", key: "DESKTOP_LOG_LEVEL", type: "enum",
    options: ["error", "warn", "info", "debug"], default: "info",
    label: "App log level",
    help: "Verbosity of the desktop app's own logs (user-data/logs-dev/main.log and the console). The app reads DESKTOP_LOG_LEVEL at launch: 'debug' logs far more, 'warn'/'error' quieten it. Default 'info'. Restart the app to apply." },
  { group: "Diagnostics", file: ".diagnostics", key: "PROXY_DUMP_TOOLS", type: "bool",
    default: "0",
    label: "Dump the tool list of each request",
    help: "When on, the proxy writes the exact tool list of every request to openai-proxy/tools-dump.txt (overwritten each request) — useful for seeing which tools, and how many, reach the local model. Only the proxy (openai/local mode) reads it. Changing it restarts the proxy." },
  { group: "Diagnostics", file: ".diagnostics", key: "PROXY_RECORD_SESSION", type: "bool",
    default: "0",
    label: "Record session",
    help: "When on, the proxy appends every Code-tab turn — the full request AND the full response it returns — to openai-proxy/session-recording.jsonl (one JSON line per turn). A per-machine record of your own session; it can contain private content, so it is gitignored. Changing it restarts the proxy." },
  { group: "Diagnostics", file: ".diagnostics", key: "PROXY_LOG_CLASSIFIER", type: "bool",
    default: "0",
    label: "Log classifier calls",
    help: "When on, the proxy appends every security-classifier call (the Auto-mode safety verdict and the Bash-prefix detector) to openai-proxy/classifier-calls.jsonl — route, model, how long it took to run, input size, and the verdict — for monitoring. The verdict latency is always logged to the proxy log; this adds the per-call record. Gitignored (can contain session context). Changing it restarts the proxy." },

  // Code-mode behaviour. Also persisted in .diagnostics (run.sh reads it and exports into the app's
  // launch env). There is no CLAUDE_CODE_* env hook for ultracode, so run.sh maps this to LLMD_ULTRACODE
  // and a patch to the app's session-start (index.chunk-DT0P6tKR.js) injects ultracode:true from it.
  { group: "Code mode", file: ".diagnostics", key: "ULTRACODE_DEFAULT", type: "bool",
    default: "0",
    label: "Ultracode by default",
    help: "When on, EVERY Code-tab session starts in ultracode — xhigh effort plus standing dynamic-workflow orchestration on every turn, without typing the 'ultracode' keyword. (The composer has no ultracode toggle — that UI is served remotely by claude.ai — so this Settings switch is how you turn it on.) Requires an xhigh-capable model and workflows enabled; restart the app to apply." },

  { group: "Code mode", file: ".diagnostics", key: "PROXY_ASK_ON_BLOCK", type: "bool",
    default: "1",
    label: "Ask to run auto-mode-blocked commands",
    help: "In the Code tab's auto mode the safety classifier auto-DENIES risky commands inside the CLI and the agent silently works around them (no popup — auto mode never consults the app's permission dialog). When on, the proxy tells the agent to ASK you (via a question prompt) whether to run a blocked command, and to retry once if you approve. Your explicit approval clears an over-cautious or local block (e.g. removing your own files); a hard safety block (data exfiltration, or piping a remote script into a shell) stays blocked even if you approve. No effect outside auto mode. Restart the app to apply." },

  // The Code-tab model dropdown list. An ordered reorderable list of <provider>:<model> ids injected into
  // the picker (run.sh -> LLMD_DROPDOWN_MODELS -> the renderer-unlock preload). Empty = a short built-in
  // default. Reuses the reorderable "composite" widget + /api/composite-choices.
  { group: "Code mode", file: ".diagnostics", key: "DROPDOWN_MODELS", type: "composite",
    default: "",
    label: "Code-tab dropdown models (ordered)",
    help: "Which provider models appear in the Code-tab model dropdown, and in what order — the app assigns keys 1-9 to the first selectable entries (after Composite and Claude's own models). Add / remove / reorder with the picker (OpenAI / Gemini / Cohere / OpenRouter / Mistral / Groq / Ollama Cloud, plus live on-device Ollama). Empty = a short built-in default (one flagship per keyed provider). Your on-device local thinking models are always appended after this list. Restart the app to apply." },
];

// Parse `KEY=value` lines, ignoring comments and blanks.
function readFile(f) {
  const out = {};
  let text = "";
  try { text = fs.readFileSync(filePath(f), "utf8"); } catch { return { values: out, exists: false }; }
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i > 0) out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return { values: out, exists: true };
}

// config.jsonc path for each SCHEMA key. The GUI still groups/dims settings by their `file` label, but the
// VALUES all live in the one config.jsonc now. LOCAL_CONTEXT is special — a per-model CONTEXT_<model> the
// picker generates from the selected model — and is handled in writeValues.
const PATHS = {
  PROVIDER: "mode", DEFAULT_PROVIDER: "defaultProvider", ON_DEVICE_ENGINE: "onDeviceEngine",
  LOCAL_MODEL: "providers.ollama.model", LOCAL_API: "providers.ollama.api",
  OLLAMA_AUTOSTART: "providers.ollama.managed.autostart", OLLAMA_KEEP_ALIVE: "providers.ollama.managed.keepAlive",
  OLLAMA_MANAGED_PORT: "providers.ollama.managed.managedPort",
  OPENAI_MODEL: "providers.openai.model", OPENAI_API: "providers.openai.api",
  // Every other provider's <ID>_MODEL / <ID>_API path is generated from config.jsonc below (buildProviderSchema).
  OPENAI_CLAUDE_CODE_MODEL: "providers.openai.claudeCodeModel",
  OPENAI_CLASSIFIER_MODEL: "classifier.prefix", OPENAI_CLASSIFIER_SAFETY_MODEL: "classifier.safety",
  OPENAI_CLASSIFIER_MAX_TOOLS: "classifier.maxTools", OPENAI_CLASSIFIER_SLOW_MS: "classifier.slowMs",
  CLAUDE_CODE_BG_CLASSIFIER_MODEL: "classifier.background",
  OPENAI_PICKER_MODELS: "picker.models", DROPDOWN_MODELS: "picker.dropdownModels",
  CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "picker.gatewayModelDiscovery",
  OPENAI_COMPOSITE_MODELS: "composite", OPENAI_COMPOSITE_MAX_WAIT_MS: "compositeMaxWaitMs", OPENAI_COMPACT_MODELS: "compact",
  OPENAI_KAGGLE_COMPOSITE_MODELS: "kaggleComposite",
  OPENAI_REASONING_EFFORT: "reasoning.effort", OPENAI_SHOW_THINKING: "reasoning.showThinking",
  OPENAI_THINKING_MIN_BUDGET: "reasoning.minBudget", OPENAI_VERBOSITY: "reasoning.verbosity",
  OPENAI_PERSISTENCE: "agent.persistence", OPENAI_AUTO_CONTINUE: "agent.autoContinue",
  OPENAI_MAX_CONTINUATIONS: "agent.maxContinuations", OPENAI_OUTPUT_FIXUPS: "agent.outputFixups", OPENAI_TASK_ECHO: "agent.taskEcho",
  OPENAI_BARE_MODE: "agent.bareMode",
  OPENAI_EMPTY_RETRY: "output.emptyRetry", OPENAI_MAX_TRANSPORT_RETRIES: "output.maxTransportRetries",
  OPENAI_MAX_EMPTY_RETRIES: "output.maxEmptyRetries", OPENAI_CONTINUE_ON_TRUNCATION: "output.continueOnTruncation",
  OPENAI_MAX_TURN_OUTPUT_TOKENS: "output.maxTurnOutputTokens", OPENAI_DEFAULT_MAX_TOKENS: "output.defaultMaxTokens",
  OPENAI_MAX_TEXT_CHARS: "compaction.maxTextChars", OPENAI_COMPACT_SUMMARY: "compaction.summary",
  OPENAI_COMPACT_MODEL: "compaction.model", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "compaction.autoCompactWindow",
  PROXY_SEND_CHROME_TOOLS: "tools.sendChromeTools", PROXY_SEND_IOS_TOOLS: "tools.sendIosTools",
  PROXY_WEB_SEARCH: "tools.webSearch", PROXY_WEB_SEARCH_PROXY: "tools.webSearchProxy",
  PROXY_WEB_SEARCH_ENGINES: "tools.webSearchEngines",
  DISABLE_TELEMETRY: "privacy.disableTelemetry",
  SYNC_CLAUDE_SESSIONS: "sync.sessions", SYNC_CLAUDE_GROUPING: "sync.grouping",
  DESKTOP_LOG_LEVEL: "diagnostics.logLevel", PROXY_DUMP_TOOLS: "diagnostics.dumpTools", PROXY_RECORD_SESSION: "diagnostics.recordSession", PROXY_LOG_CLASSIFIER: "diagnostics.logClassifier", PROXY_ASK_ON_BLOCK: "classifier.askOnBlock", ULTRACODE_DEFAULT: "diagnostics.ultracode",
};
const getPath = (o, dot) => String(dot).split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
const isArrayType = (t) => t === "composite";   // composite/compact/dropdown are JSON arrays; every other type is a scalar

// ---- provider model groups, GENERATED from config.jsonc (once, at load) ----
// Every provider EXCEPT openai (its model/api live in the shared "OpenAI model" group) and the loopback
// on-device ones (ollama has its hand-coded "Ollama model" group with the managed controls; freetoken is
// managed via config.jsonc) gets a uniform "<label> model" group — a MODEL + an API-surface field — plus
// its PATHS entries. So adding a keyed `providers.<id>` block to config.jsonc surfaces the provider in the
// Settings window with NO code change here. The `file` label (".<id>-model") drives the anthropic dimming.
function buildProviderSchema(provs) {
  const out = [];
  for (const [id, p] of Object.entries(provs)) {
    if (id === "openai" || p.loopback) continue;                  // openai shares a group; loopback ones are special
    const U = id.toUpperCase(), label = p.label || id, key0 = (p.keyNames || [])[0] || "apiKey";
    out.push({
      group: `${label} model`, file: `.${id}-model`, provider: id, key: `${U}_MODEL`, path: `providers.${id}.model`,
      type: "text", default: p.model || "", placeholder: p.model || "", suggestions: Array.isArray(p.suggestions) ? p.suggestions : [],
      label: `${label} model`,
      help: p.keyless
        // A keyless remote provider (Kilo) serves its free models anonymously — never tell the user a key is required.
        ? `A tool-capable ${label} model id (agent turns are tool calls end to end). No key needed for its free models; optionally put ${key0}= in .openai-key to unlock paid ones. Full list: GET ${p.endpoint || ""}/models.`
        : `A tool-capable ${label} model id (agent turns are tool calls end to end). Put your key in .openai-key as ${key0}=. Full list: GET ${p.endpoint || ""}/models with your key.`,
    });
    out.push({
      group: `${label} model`, file: `.${id}-model`, provider: id, key: `${U}_API`, path: `providers.${id}.api`,
      type: "enum", options: p.responses ? ["responses", "chat"] : ["chat"], default: p.api || "chat",
      label: "API surface",
      help: p.responses ? `${label} serves both. responses = /responses (no tool cap, reasoning). chat = /chat/completions (128-tool cap).` : `${label} serves /chat/completions only.`,
    });
    PATHS[`${U}_MODEL`] = `providers.${id}.model`;
    PATHS[`${U}_API`] = `providers.${id}.api`;
  }
  return out;
}
// Splice the generated groups in just before the "OpenAI model" group (their historical position), and
// make the DEFAULT_PROVIDER dropdown list exactly the configured providers. Done on the first successful
// read of config.jsonc — normally at load. A config.jsonc that does not parse must NOT stop this module
// (and so the Settings server) from loading: the window is where that syntax error gets shown. So a
// failed build is retried by the next /api/config, after the file is fixed.
let providerSchemaBuilt = false;
function ensureProviderSchema() {
  if (providerSchemaBuilt) return;
  const provs = jsonc.readConfig().providers || {};   // the one read; throws before SCHEMA is touched
  const at = SCHEMA.findIndex((s) => s.group === "OpenAI model");
  SCHEMA.splice(at < 0 ? SCHEMA.length : at, 0, ...buildProviderSchema(provs));
  const dp = SCHEMA.find((s) => s.key === "DEFAULT_PROVIDER");
  if (dp) dp.options = Object.keys(provs);
  providerSchemaBuilt = true;
}
try { ensureProviderSchema(); }
catch (e) { if (!(e instanceof jsonc.JsoncSyntaxError) && e.code !== "ENOENT") throw e; }

// config.jsonc's syntax error (a JsoncSyntaxError naming line:column), or null when it parses. A MISSING
// file is not a syntax error: the proxy's resolver degrades to defaults for that.
function configSyntaxError(file = jsonc.CONFIG_FILE) {
  try { jsonc.readConfig(file); return null; }
  catch (e) {
    if (e instanceof jsonc.JsoncSyntaxError) return e;
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

// JSONC native value -> the string form the GUI widgets use (bool -> "1"/"0", array -> comma-joined,
// a structured list such as the search engines -> its JSON text).
function toGui(v, type) {
  if (v === undefined || v === null) return undefined;
  if (type === "engines") return JSON.stringify(Array.isArray(v) ? v : []);
  if (isArrayType(type)) return Array.isArray(v) ? v.join(",") : String(v);
  if (type === "bool") return v ? "1" : "0";
  return String(v);
}
// GUI string -> the JSONC native value to store.
function toNative(s, type) {
  if (type === "engines") {
    let a; try { a = JSON.parse(String(s)); } catch { a = []; }
    return (Array.isArray(a) ? a : []).filter((e) => e && typeof e === "object")
      .map((e) => ({ name: String(e.name ?? "").trim(), url: String(e.url ?? "").trim() }))
      .filter((e) => e.name || e.url);
  }
  if (isArrayType(type)) return String(s).split(",").map((x) => x.trim()).filter(Boolean);
  if (type === "bool") return String(s) !== "0";
  if (type === "int" || type === "ollama-context") { const n = parseInt(s, 10); return Number.isNaN(n) ? 0 : n; }
  return String(s);
}

// Current value of every parameter (in GUI string form), falling back to the schema default.
function readValues(file = jsonc.CONFIG_FILE) {
  const C = jsonc.readConfig(file);
  const result = {};
  for (const item of SCHEMA) {
    const p = PATHS[item.key];
    const gui = toGui(p ? getPath(C, p) : undefined, item.type);   // LOCAL_CONTEXT + any unmapped -> default
    result[item.key] = { value: gui === undefined ? item.default : gui, fromFile: gui !== undefined };
  }
  return result;
}

// Write each changed value into config.jsonc, preserving every comment / blank line / key order
// (jsonc.editConfig edits one value span in place). The path is passed as an ARRAY so a model name that
// itself contains a dot (e.g. CONTEXT_granite4.1:8b) is one path segment, not two.
function writeValues(updates, file = jsonc.CONFIG_FILE) {
  let wrote = false;
  for (const [key, value] of Object.entries(updates)) {
    const item = SCHEMA.find((s) => s.key === key);
    let pathArr;
    if (item && PATHS[key]) pathArr = PATHS[key].split(".");
    else if (/^CONTEXT_.+/.test(key)) pathArr = ["providers", "ollama", "context", key.slice(8)];   // per-model context
    else continue;                                          // unknown key
    jsonc.editConfig(file, pathArr, toNative(value, item ? item.type : "ollama-context"));
    wrote = true;
  }
  return wrote ? ["config.jsonc"] : [];
}

// A flat, KV-shaped view of the local provider's settings — for the GUI's per-model context widget and the
// /api/config `localModel` payload (index.html's modelCtx/maxCtx read CONTEXT_<model> + OLLAMA_CONTEXT_LENGTH,
// and the ollama-models endpoint reads OPENAI_SHOW_THINKING). Rebuilt from config.jsonc so it survives the
// dotfile removal.
function localModelValues(file = jsonc.CONFIG_FILE) {
  const C = jsonc.readConfig(file);
  const local = (C.providers && C.providers.ollama) || {};
  const out = {};
  for (const [m, ctx] of Object.entries(local.context || {})) out["CONTEXT_" + m] = String(ctx);
  const ol = local.managed || {};
  if (ol.contextLength) out.OLLAMA_CONTEXT_LENGTH = String(ol.contextLength);
  if (ol.managedPort) out.OLLAMA_MANAGED_PORT = String(ol.managedPort);
  if (C.reasoning && C.reasoning.showThinking !== undefined) out.OPENAI_SHOW_THINKING = C.reasoning.showThinking ? "1" : "0";
  return out;
}
// The configured model id for a provider (for the composite / model-picker catalog).
function providerModel(id, file = jsonc.CONFIG_FILE) {
  const C = jsonc.readConfig(file);
  return (C.providers && C.providers[id] && C.providers[id].model) || "";
}
// config.jsonc with the GUI `updates` applied to a fresh copy — for pre-write validation (wouldBreak).
function previewConfig(updates, file = jsonc.CONFIG_FILE) {
  const C = jsonc.readConfig(file);   // a fresh object each call, safe to mutate
  const setPath = (o, parts, val) => { let x = o; for (let i = 0; i < parts.length - 1; i++) { if (typeof x[parts[i]] !== "object" || x[parts[i]] == null) x[parts[i]] = {}; x = x[parts[i]]; } x[parts[parts.length - 1]] = val; };
  for (const [key, value] of Object.entries(updates)) {
    const item = SCHEMA.find((s) => s.key === key);
    let parts;
    if (item && PATHS[key]) parts = PATHS[key].split(".");
    else if (/^CONTEXT_.+/.test(key)) parts = ["providers", "ollama", "context", key.slice(8)];
    else continue;
    setPath(C, parts, toNative(value, item ? item.type : "ollama-context"));
  }
  return C;
}

module.exports = {
  SCHEMA, ROOT, readFile, readValues, writeValues, filePath, PATHS, CONFIG_FILE: jsonc.CONFIG_FILE,
  readConfig: jsonc.readConfig, localModelValues, providerModel, previewConfig,
  ensureProviderSchema, configSyntaxError, JsoncSyntaxError: jsonc.JsoncSyntaxError,
};
