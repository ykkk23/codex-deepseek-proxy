#!/usr/bin/env node
/**
 * codex-deepseek-proxy — Responses API ↔ Chat Completions bridge for Codex CLI → DeepSeek.
 *
 * Zero external dependencies.  Node.js 22+ built-ins only.
 *
 * Usage:
 *   DEEPSEEK_API_KEY=sk-... node codex-deepseek-proxy.mjs
 *
 * Env vars:
 *   DEEPSEEK_API_KEY     (required)
 *   DEEPSEEK_BASE_URL    default: https://api.deepseek.com/v1
 *   PROXY_PORT           default: 4446
 *   PROXY_MODEL          default: deepseek-v4-pro
 *   LOG_LEVEL            default: info  (silent|error|warn|info|debug)
 */

import http from "node:http";
import crypto from "node:crypto";

// ── Config ────────────────────────────────────────────────────────────────────

const DEEPSEEK_KEY = process.env.DEEPSEEK_API_KEY;
if (!DEEPSEEK_KEY) {
  console.error("DEEPSEEK_API_KEY is required");
  process.exit(1);
}

const DEEPSEEK_BASE = (process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1").replace(/\/+$/, "");
const PORT = parseInt(process.env.PROXY_PORT || "4446", 10);
const PROXY_MODEL = process.env.PROXY_MODEL || "deepseek-v4-pro";

const LOG_LEVELS = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };
const LOG_LEVEL = LOG_LEVELS[(process.env.LOG_LEVEL || "info").toLowerCase()] ?? LOG_LEVELS.info;

const log = {
  error: (...a) => LOG_LEVEL >= 1 && console.error("[proxy]", ...a),
  warn: (...a) => LOG_LEVEL >= 2 && console.warn("[proxy]", ...a),
  info: (...a) => LOG_LEVEL >= 3 && console.log("[proxy]", ...a),
  debug: (...a) => LOG_LEVEL >= 4 && console.log("[proxy]", ...a),
};

// ── Session store ─────────────────────────────────────────────────────────────

const STORE_MAX = 500;
const STORE_TTL = 60 * 60 * 1000; // 1 hour
const MAX_BODY_BYTES = 25 * 1024 * 1024;
const MAX_TOOL_OUTPUT = 2000;
const MAX_MESSAGES = 55;
const MAX_CONSECUTIVE_TC = 10; // circuit breaker threshold
const REASONING_STORE_MAX = 2000;

// session store: responseId → {messages, inputItems, outputItems, ts, prevId}
const sessions = new Map();
const reasoningByCallId = new Map(); // callId → reasoningContent

function uid() {
  return crypto.randomBytes(12).toString("base64url");
}

function evict() {
  const now = Date.now();
  for (const [id, entry] of sessions) {
    if (now - entry.ts > STORE_TTL) sessions.delete(id);
  }
  if (sessions.size > STORE_MAX) {
    const oldest = sessions.keys().next().value;
    sessions.delete(oldest);
  }
}

function saveSession(responseId, { messages, inputItems, outputItems, prevId }) {
  evict();
  sessions.set(responseId, { messages, inputItems, outputItems, prevId, ts: Date.now() });
}

function getHistory(responseId) {
  const entry = sessions.get(responseId);
  if (!entry) return [];
  // LRU refresh
  sessions.delete(responseId);
  sessions.set(responseId, { ...entry, ts: Date.now() });
  return entry.messages || [];
}

// Resolve previous_response_id chain → flat input items for local replay.
// Each stored response has its input and output items; we walk the chain,
// interleave them, and return the full list. This preserves the natural
// function_call ↔ function_call_output pairing that DeepSeek requires.
function resolveResponseChain(responseId) {
  const chain = [];
  let current = responseId;
  const visited = new Set();
  while (current && !visited.has(current)) {
    visited.add(current);
    const entry = sessions.get(current);
    if (!entry) break;
    chain.unshift(entry);
    current = entry.prevId;
  }
  const items = [];
  for (const entry of chain) {
    if (Array.isArray(entry.inputItems)) items.push(...entry.inputItems);
    if (Array.isArray(entry.outputItems)) items.push(...entry.outputItems);
  }
  return items;
}

function storeReasoning(callId, reasoning) {
  if (!reasoning || !callId) return;
  reasoningByCallId.set(callId, reasoning);
  while (reasoningByCallId.size > REASONING_STORE_MAX) {
    reasoningByCallId.delete(reasoningByCallId.keys().next().value);
  }
}

function getReasoning(callId) {
  return reasoningByCallId.get(callId) || "";
}

// ── Helpers ───────────────────────────────────────────────────────────────────

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    let bytes = 0;
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(new Error(`Request body too large; limit is ${MAX_BODY_BYTES} bytes`));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function sendError(res, status, message) {
  sendJson(res, status, { error: { message, type: "proxy_error" } });
}

// ── Tool format conversion ───────────────────────────────────────────────────

function convertTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const tool of tools) {
    const type = tool?.type;
    if (type === "function") {
      // Already nested format?
      if (tool.function) {
        out.push(tool);
      } else {
        // Flat format (Responses API style)
        out.push({
          type: "function",
          function: {
            name: tool.name || "",
            description: tool.description || "",
            parameters: tool.parameters || { type: "object", properties: {} },
          },
        });
      }
    }
  }
  return out;
}

function collapseContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p?.type === "input_text" || p?.text)
      .map((p) => p.text || "")
      .join("");
  }
  return "";
}

// ── Effort / reasoning translation ────────────────────────────────────────────

function applyReasoning(req, reasoning) {
  if (!reasoning?.effort) return;
  const e = String(reasoning.effort).toLowerCase();
  if (e === "none") {
    req.thinking = { type: "disabled" };
    return;
  }
  const map = { minimal: "low" };
  req.reasoning_effort = map[e] || e;
}

// ── Request translation: Responses API → Chat Completions ─────────────────────

function toChatMessages(input, instructions, previousResponseId) {
  let messages = [];

  // Prep instructions first (before any other messages)
  if (instructions) {
    messages.push({ role: "system", content: instructions });
  }

  // Resolve previous_response_id chain: prepend past input+output items
  // to the current input. This ensures function_call ↔ function_call_output
  // always stay paired, avoiding DeepSeek's "insufficient tool messages" 400.
  let effectiveInput;
  if (previousResponseId) {
    const chainItems = resolveResponseChain(previousResponseId);
    if (chainItems.length > 0) {
      effectiveInput = [...chainItems, ...(Array.isArray(input) ? input : [{ type: "message", role: "user", content: input || "" }])];
    } else {
      log.warn("previous_response_id not in store:", previousResponseId);
      effectiveInput = Array.isArray(input) ? input : [{ type: "message", role: "user", content: input || "" }];
    }
  } else {
    effectiveInput = Array.isArray(input) ? input : [{ type: "message", role: "user", content: input || "" }];
  }

  // Append current effective input as new messages
  if (typeof effectiveInput === "string") {
    messages.push({ role: "user", content: effectiveInput });
  } else if (Array.isArray(effectiveInput)) {
    let pendingTCs = [];

    const flushTCs = () => {
      if (pendingTCs.length === 0) return;
      const msg = { role: "assistant", content: null, tool_calls: pendingTCs };
      for (const tc of pendingTCs) {
        const r = getReasoning(tc.id);
        if (r) { msg.reasoning_content = r; break; }
      }
      messages.push(msg);
      pendingTCs = [];
    };

    for (const item of effectiveInput) {
      const itemType = item?.type || (item?.role ? "message" : undefined);

      if (itemType === "message") {
        flushTCs();
        let role = item.role || "user";
        if (role === "developer") role = "system";
        const content = collapseContent(item.content);
        messages.push({ role, content });
      } else if (itemType === "function_call") {
        const callId = item.call_id || item.id || "";
        pendingTCs.push({
          id: callId,
          type: "function",
          function: {
            name: item.name || "",
            arguments: typeof item.arguments === "string" ? item.arguments : "{}",
          },
        });
      } else if (itemType === "function_call_output") {
        flushTCs();
        messages.push({
          role: "tool",
          tool_call_id: item.call_id || "",
          content: typeof item.output === "string" ? item.output : JSON.stringify(item.output || ""),
        });
      }
    }
    flushTCs();
  }

  return messages;
}

function normalizeMessages(messages, label) {
  const _dump = (msgs) => msgs.map(m => `${m.role}${m.tool_calls ? `[tc:${m.tool_calls.map(t=>t.id.slice(-12)).join(",")}]` : ""}${m.tool_call_id ? `[->...${m.tool_call_id.slice(-12)}]` : ""}`).join(" → ");

  // Merge consecutive same-role user/assistant messages
  const out = [];
  for (const msg of messages) {
    const prev = out[out.length - 1];
    if (
      prev && prev.role === msg.role && (msg.role === "user" || msg.role === "system") &&
      typeof prev.content === "string" && typeof msg.content === "string"
    ) {
      prev.content += "\n\n" + msg.content;
    } else if (
      prev && prev.role === "assistant" && msg.role === "assistant" &&
      !prev.tool_calls && !msg.tool_calls
    ) {
      prev.content = (prev.content || "") + "\n\n" + (msg.content || "");
    } else if (
      prev && prev.role === "assistant" && msg.role === "assistant" &&
      msg.tool_calls && !prev.tool_calls
    ) {
      // Replace previous assistant text with tool_call version
      out[out.length - 1] = msg;
    } else {
      out.push(msg);
    }
  }

  // Drop orphan tool messages (no preceding assistant with matching tool_calls)
  // Also strip tool_calls from assistant messages that lack matching tool responses.
  const validated = [];
  for (const msg of out) {
    if (msg.role === "tool") {
      const prev = validated[validated.length - 1];
      // Keep if prev is a tool message, OR prev is assistant with matching tool_calls
      if (prev && (prev.role === "tool" || (prev.role === "assistant" && prev.tool_calls?.some((tc) => tc.id === msg.tool_call_id)))) {
        validated.push(msg);
      }
    } else if (msg.role === "assistant" && msg.tool_calls?.length > 0) {
      // Collect all tool_call_ids that have tool responses later in the message array
      const matchedIds = new Set();
      for (const later of out.slice(out.indexOf(msg) + 1)) {
        if (later.role === "tool" && later.tool_call_id) {
          matchedIds.add(later.tool_call_id);
        } else if (later.role === "assistant" && later.tool_calls?.length > 0) {
          break; // stop at next assistant with tool_calls (new turn)
        }
      }
      const validCalls = msg.tool_calls.filter((tc) => matchedIds.has(tc.id));
      if (validCalls.length === 0) {
        // All tool_calls are orphan — drop this assistant message entirely
        log.warn("dropping assistant with all-orphan tool_calls:", msg.tool_calls.map((tc) => tc.id));
        continue;
      }
      if (validCalls.length < msg.tool_calls.length) {
        log.warn("stripping", msg.tool_calls.length - validCalls.length, "unmatched tool_calls");
        validated.push({ ...msg, tool_calls: validCalls });
      } else {
        validated.push(msg);
      }
    } else {
      validated.push(msg);
    }
  }

  if (validated.length !== messages.length) {
    log.warn(`${label||"normalize"}: ${messages.length} → ${validated.length} msgs:`, _dump(validated));
  }
  return validated;
}

function trimMessages(messages) {
  // Truncate old tool outputs
  for (let i = 0; i < Math.max(0, messages.length - 10); i++) {
    const msg = messages[i];
    if (msg.role === "tool" && typeof msg.content === "string" && msg.content.length > MAX_TOOL_OUTPUT) {
      msg.content = msg.content.slice(0, MAX_TOOL_OUTPUT) + `\n...[truncated ${msg.content.length - MAX_TOOL_OUTPUT} chars]`;
    }
  }

  if (messages.length <= MAX_MESSAGES) return messages;

  // Preserve head + recent tail with a context note
  const head = messages.slice(0, 2);
  let tail = messages.slice(-(MAX_MESSAGES - 3));
  while (tail.length > 0 && tail[0].role === "tool") tail.shift();

  const result = [
    ...head,
    {
      role: "user",
      content: "[Earlier conversation truncated. Continue with the current task. Do not repeat previous actions. If you have enough information, respond directly.]",
    },
    ...tail,
  ];
  log.info("trimmed", messages.length, "→", result.length, "messages");
  return normalizeMessages(result, "trim");
}

function toChatRequest(body) {
  const messages = toChatMessages(body.input, body.instructions, body.previous_response_id);
  const normalized = normalizeMessages(messages, "step1");
  const final = trimMessages(normalized);

  const req = {
    model: body.model || PROXY_MODEL,
    messages: final,
    stream: body.stream ?? true,
  };

  if (body.tools?.length) {
    const tools = convertTools(body.tools);
    if (tools.length) req.tools = tools;
  }

  if (body.temperature != null) req.temperature = body.temperature;
  if (body.top_p != null) req.top_p = body.top_p;
  req.max_tokens = body.max_output_tokens || 16384;

  applyReasoning(req, body.reasoning);

  // Safety: if assistant has tool_calls without reasoning_content in thinking mode,
  // force disable thinking to avoid 400 from DeepSeek
  const hasUnreasonedTCs = final.some(
    (m) => m.role === "assistant" && m.tool_calls?.length > 0 && !m.reasoning_content
  );
  if (hasUnreasonedTCs && req.thinking?.type !== "disabled") {
    req.thinking = { type: "disabled" };
    delete req.reasoning_effort;
    log.info("forcing thinking=disabled: assistant tool_calls without reasoning_content");
  }

  return { req, messages: final };
}

// ── Response translation: Chat Completions → Responses API ────────────────────

function toResponsesOutput(choice) {
  const output = [];
  const msg = choice.message;

  if (msg.tool_calls?.length) {
    for (const tc of msg.tool_calls) {
      output.push({
        type: "function_call",
        id: "fc_" + uid(),
        call_id: tc.id,
        name: tc.function?.name || "",
        arguments: tc.function?.arguments || "{}",
        status: "completed",
      });
    }
  }

  const text = (msg.content || "").trim();
  if (text) {
    output.push({
      type: "message",
      id: "msg_" + uid(),
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  }

  let status = "completed";
  let incompleteDetails = null;
  if (choice.finish_reason === "length") {
    status = "incomplete";
    incompleteDetails = { reason: "max_output_tokens" };
  }

  return { output, status, incompleteDetails };
}

function toResponsesResponse(chatResp, model, previousResponseId, responseId) {
  const choice = chatResp.choices?.[0];
  if (!choice) {
    return {
      id: responseId,
      object: "response",
      status: "completed",
      model,
      output: [],
      usage: translateUsage(chatResp.usage),
    };
  }

  const { output, status, incompleteDetails } = toResponsesOutput(choice);

  return {
    id: responseId,
    object: "response",
    created_at: chatResp.created || Math.floor(Date.now() / 1000),
    status,
    model,
    output,
    previous_response_id: previousResponseId || null,
    usage: translateUsage(chatResp.usage),
    incomplete_details: incompleteDetails,
  };
}

function translateUsage(u) {
  if (!u) return { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  return {
    input_tokens: u.prompt_tokens || 0,
    output_tokens: u.completion_tokens || 0,
    total_tokens: u.total_tokens || 0,
  };
}

// ── Streaming translation ─────────────────────────────────────────────────────

async function handleStream(req, res, chatReq, requestMessages, model, previousResponseId, rawInputItems) {
  const responseId = "resp_" + uid();
  const msgItemId = "msg_" + uid();

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const respond = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  respond("response.created", {
    type: "response.created",
    response: { id: responseId, status: "in_progress", model },
  });

  // Proxy to upstream
  let upstreamRes;
  try {
    upstreamRes = await fetch(`${DEEPSEEK_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${DEEPSEEK_KEY}`,
      },
      body: JSON.stringify(chatReq),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (err) {
    respond("response.failed", {
      type: "response.failed",
      response: { id: responseId, status: "failed", error: { message: err.message } },
    });
    res.end();
    return;
  }

  if (!upstreamRes.ok) {
    const errBody = await upstreamRes.text();
    log.error("upstream error:", upstreamRes.status, errBody);
    respond("response.failed", {
      type: "response.failed",
      response: { id: responseId, status: "failed", error: { code: String(upstreamRes.status), message: errBody } },
    });
    res.end();
    return;
  }

  // Cancel upstream when client disconnects
  res.on("close", () => {
    try {
      const p = upstreamRes.body?.cancel?.();
      if (p?.catch) p.catch(() => {});
    } catch {}
  });

  const decoder = new TextDecoder();
  let buffer = "";
  let accumulatedText = "";
  let accumulatedReasoning = "";
  let messageItemEmitted = false;
  let streamDone = false;
  const toolCalls = new Map(); // index → {id, callId, name, arguments}

  try {
    for await (const chunk of upstreamRes.body) {
      if (res.destroyed) break;
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();

      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const raw = line.slice(6).trim();
        if (!raw || raw === "[DONE]") { streamDone = true; continue; }

        let parsed;
        try { parsed = JSON.parse(raw); } catch { continue; }

        const delta = parsed.choices?.[0]?.delta;
        if (!delta) continue;

        // Reasoning content — capture but don't forward (Codex can't use it)
        if (delta.reasoning_content) {
          accumulatedReasoning += delta.reasoning_content;
        }

        // Tool call deltas
        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            if (!toolCalls.has(idx)) {
              const callId = tc.id || "call_" + uid();
              const fcId = "fc_" + uid();
              toolCalls.set(idx, { id: fcId, callId, name: tc.function?.name || "", arguments: "" });
              respond("response.output_item.added", {
                type: "response.output_item.added",
                output_index: messageItemEmitted ? 1 + idx : idx,
                item: { type: "function_call", id: fcId, call_id: callId, name: tc.function?.name || "", arguments: "", status: "in_progress" },
              });
            }
            const entry = toolCalls.get(idx);
            if (tc.function?.name) entry.name = tc.function.name;
            if (tc.function?.arguments) {
              entry.arguments += tc.function.arguments;
              respond("response.function_call_arguments.delta", {
                type: "response.function_call_arguments.delta",
                item_id: entry.id,
                output_index: messageItemEmitted ? 1 + idx : idx,
                delta: tc.function.arguments,
              });
            }
          }
        }

        // Text content
        let text = "";
        if (delta.content) {
          text = delta.content.replace(/<\/?think>/g, ""); // strip lingering think tags
        }
        if (text) {
          if (!messageItemEmitted) {
            respond("response.output_item.added", {
              type: "response.output_item.added",
              output_index: 0,
              item: { type: "message", id: msgItemId, role: "assistant", status: "in_progress", content: [] },
            });
            messageItemEmitted = true;
          }
          accumulatedText += text;
          respond("response.output_text.delta", {
            type: "response.output_text.delta",
            item_id: msgItemId,
            output_index: 0,
            delta: text,
          });
        }
      }
    }
  } catch (err) {
    log.error("stream read error:", err.message);
  }

  if (streamDone) {
    // Emit done events
    if (messageItemEmitted && accumulatedText.trim()) {
      respond("response.output_item.done", {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "message", id: msgItemId, role: "assistant", status: "completed", content: [{ type: "output_text", text: accumulatedText.trim(), annotations: [] }] },
      });
    }

    const outputItems = [];
    if (messageItemEmitted && accumulatedText.trim()) {
      outputItems.push({ type: "message", id: msgItemId, role: "assistant", status: "completed", content: [{ type: "output_text", text: accumulatedText.trim(), annotations: [] }] });
    }

    const sortedTCs = [...toolCalls.entries()].sort(([a], [b]) => a - b);
    for (const [idx, tc] of sortedTCs) {
      respond("response.output_item.done", {
        type: "response.output_item.done",
        output_index: messageItemEmitted ? 1 + idx : idx,
        item: { type: "function_call", id: tc.id, call_id: tc.callId, name: tc.name, arguments: tc.arguments, status: "completed" },
      });
      outputItems.push({ type: "function_call", id: tc.id, call_id: tc.callId, name: tc.name, arguments: tc.arguments, status: "completed" });
    }

    // Store reasoning per call_id
    for (const tc of toolCalls.values()) {
      if (tc.callId) storeReasoning(tc.callId, accumulatedReasoning);
    }

    // Save session
    const assistantMsg = {
      role: "assistant",
      content: accumulatedText.trim() || null,
      reasoning_content: accumulatedReasoning || undefined,
      tool_calls: toolCalls.size > 0
        ? [...toolCalls.values()].map((tc) => ({
            id: tc.callId,
            type: "function",
            function: { name: tc.name, arguments: tc.arguments },
          }))
        : undefined,
    };
    const fullMessages = [...requestMessages, assistantMsg].filter(
      (m) => m.content || m.tool_calls
    );
    saveSession(responseId, {
      messages: fullMessages,
      inputItems: rawInputItems,
      outputItems,
      prevId: previousResponseId,
    });

    respond("response.completed", {
      type: "response.completed",
      response: {
        id: responseId,
        status: "completed",
        model,
        output: outputItems,
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      },
    });
  } else {
    respond("response.failed", {
      type: "response.failed",
      response: { id: responseId, status: "failed", error: { code: "incomplete_stream", message: "stream disconnected before [DONE]" } },
    });
  }

  res.end();
}

// ── Non-streaming handler ─────────────────────────────────────────────────────

async function handleBlocking(req, res, chatReq, requestMessages, model, previousResponseId, rawInputItems) {
  let upstreamRes;
  try {
    upstreamRes = await fetch(`${DEEPSEEK_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${DEEPSEEK_KEY}`,
      },
      body: JSON.stringify(chatReq),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (err) {
    sendError(res, 502, err.message);
    return;
  }

  if (!upstreamRes.ok) {
    const errBody = await upstreamRes.text();
    log.error("upstream error:", upstreamRes.status, errBody);
    res.writeHead(upstreamRes.status, { "Content-Type": "application/json" });
    res.end(errBody);
    return;
  }

  const chatResp = await upstreamRes.json();
  const responseId = "resp_" + uid();

  // Store reasoning per call_id
  const choice = chatResp.choices?.[0];
  if (choice?.message?.reasoning_content && choice.message.tool_calls) {
    for (const tc of choice.message.tool_calls) {
      storeReasoning(tc.id, choice.message.reasoning_content);
    }
  }

  // Save session
  const fullMessages = [...requestMessages, choice?.message].filter(Boolean);
  const payload = toResponsesResponse(chatResp, model, previousResponseId, responseId);
  saveSession(responseId, {
    messages: fullMessages,
    inputItems: rawInputItems,
    outputItems: payload.output,
    prevId: previousResponseId,
  });

  sendJson(res, 200, payload);
}

// ── Circuit breaker check ─────────────────────────────────────────────────────

function hasConsecutiveToolCallLoop(responseId) {
  let id = responseId;
  let count = 0;
  const seen = new Set();
  while (id && !seen.has(id)) {
    seen.add(id);
    const entry = sessions.get(id);
    if (!entry) break;
    const msgs = entry.messages;
    const last = msgs[msgs.length - 1];
    if (last?.role === "assistant" && last.tool_calls?.length > 0 && !last.content) {
      count++;
    } else {
      break;
    }
    id = null; // We don't have previous_response_id chain easily, just check one level
  }
  return count;
}

// ── HTTP server ───────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const { method, url } = req;

  // Parse path (ignore query params)
  const path = url.split("?")[0];

  // Health check
  if (method === "GET" && (path === "/health" || path === "/")) {
    return sendJson(res, 200, { status: "ok", proxy: "codex-deepseek-proxy", model: PROXY_MODEL, upstream: DEEPSEEK_BASE });
  }

  // Model list
  if (method === "GET" && (path === "/v1/models" || path === "/models")) {
    const modelList = [{
      id: PROXY_MODEL,
      slug: PROXY_MODEL,
      object: "model",
      display_name: "DeepSeek V4 Pro",
      description: "DeepSeek V4 Pro — 262K context, strong reasoning and coding",
      owned_by: "deepseek",
      created: Math.floor(Date.now() / 1000),
      shell_type: "shell_command",
      visibility: "list",
      default_reasoning_level: "medium",
      priority: 0,
      supported_in_api: true,
      supported_reasoning_levels: [
        { effort: "low", description: "Fast responses with lighter reasoning" },
        { effort: "medium", description: "Balances speed and reasoning depth" },
        { effort: "high", description: "Greater reasoning depth for complex problems" },
        { effort: "xhigh", description: "Maximum reasoning depth" },
      ],
      supports_reasoning_summaries: true,
      default_reasoning_summary: "none",
      support_verbosity: true,
      default_verbosity: "low",
      supports_parallel_tool_calls: true,
      supports_search_tool: false,
      supports_reasoning: true,
      supports_tool_calls: true,
      supports_vision: false,
      supports_image_detail_original: false,
      context_window: 262144,
      max_context_window: 1048576,
      effective_context_window_percent: 95,
      experimental_supported_tools: [],
      input_modalities: ["text"],
      output_modalities: ["text"],
      apply_patch_tool_type: "freeform",
      web_search_tool_type: "text_and_image",
      truncation_policy: { mode: "tokens", limit: 262144 },
      base_instructions: "You are an AI coding assistant powered by DeepSeek. Work directly with the user to complete their tasks. Read the codebase before making changes. Be precise and thorough.",
    }];
    return sendJson(res, 200, {
      object: "list",
      data: modelList,
      models: modelList,
    });
  }

  // Main endpoint — /v1/responses
  if (method === "POST" && (path === "/v1/responses" || path === "/responses")) {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      return sendError(res, 400, err.message === "Unexpected end of JSON input" ? "Invalid JSON" : err.message);
    }

    // Log input structure for debugging tool call issues
    if (Array.isArray(body.input)) {
      log.info("RAW input items:", body.input.map(it => `${it.type || "?"}${it.call_id ? `[${it.call_id.slice(0,20)}]` : ""}${it.name ? ` ${it.name}` : ""}`).join(", "));
    } else if (typeof body.input === "string") {
      log.info("RAW input: string len=", body.input.length, "preview:", body.input.slice(0, 100));
    }
    if (body.previous_response_id) log.info("prev_resp_id:", body.previous_response_id.slice(0, 30));
    if (body.tools?.length) log.info("tool count:", body.tools.length, "types:", body.tools.map(t => t.type).join(","));

    // Empty input probe → synthetic response
    const hasInput = body.input && (typeof body.input === "string" ? body.input.trim().length > 0 : body.input.length > 0);
    if (!hasInput && !body.previous_response_id) {
      log.info("probe short-circuit");
      return sendJson(res, 200, {
        id: "resp_probe_" + uid(),
        object: "response",
        created_at: Math.floor(Date.now() / 1000),
        status: "completed",
        model: body.model || PROXY_MODEL,
        output: [{ type: "message", id: "msg_" + uid(), status: "completed", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      });
    }

    const previousResponseId = body.previous_response_id || null;

    // Circuit breaker
    if (previousResponseId) {
      const entry = sessions.get(previousResponseId);
      if (entry) {
        const lastMsg = entry.messages[entry.messages.length - 1];
        const isToolCallOnly = lastMsg?.role === "assistant" && lastMsg.tool_calls?.length > 0 && !lastMsg.content;
        const consecutive = (entry._consecutiveTC || 0) + (isToolCallOnly ? 1 : 0);

        if (consecutive >= MAX_CONSECUTIVE_TC + 3) {
          log.warn("HARD CIRCUIT BREAKER: stripping tools");
          body.tools = [];
          body.tool_choice = "none";
          entry._consecutiveTC = 0;
        } else if (consecutive >= MAX_CONSECUTIVE_TC) {
          log.warn("Circuit breaker warning: injecting stop-nudge");
          const nudge = { type: "message", role: "user", content: "[SYSTEM: You have made many consecutive tool calls. You MUST now provide a text response summarizing progress. Do not issue more tool calls.]" };
          if (Array.isArray(body.input)) {
            body.input = [...body.input, { type: "message", role: "user", content: [{ type: "input_text", text: nudge.content }] }];
          } else if (typeof body.input === "string") {
            body.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: body.input }] }, { type: "message", role: "user", content: [{ type: "input_text", text: nudge.content }] }];
          }
          entry._consecutiveTC = consecutive;
        } else {
          entry._consecutiveTC = consecutive;
        }
      }
    }

    // Snapshot raw input items for session storage (before chain resolution)
    const rawInputItems = Array.isArray(body.input) ? body.input : [{ type: "message", role: "user", content: body.input || "" }];

    const { req: chatReq, messages: requestMessages } = toChatRequest(body);
    const model = body.model || PROXY_MODEL;

    log.info(`${body.stream ? "stream" : "blocking"} model=${chatReq.model} msgs=${chatReq.messages.length} tools=${chatReq.tools?.length || 0}`);
    log.debug("msgs summary:", chatReq.messages.map(m => `${m.role}${m.tool_calls ? `[tc:${m.tool_calls.map(t=>t.id).join(",")}]` : ""}${m.tool_call_id ? `[->${m.tool_call_id}]` : ""}`).join(" → "));

    if (body.stream !== false) {
      return await handleStream(req, res, chatReq, requestMessages, model, previousResponseId, rawInputItems);
    } else {
      return await handleBlocking(req, res, chatReq, requestMessages, model, previousResponseId, rawInputItems);
    }
  }

  // 404
  sendError(res, 404, "Not found. Use POST /v1/responses");
});

// ── Startup ───────────────────────────────────────────────────────────────────

server.timeout = 0;
server.keepAliveTimeout = 300_000;
server.headersTimeout = 300_000;
server.requestTimeout = 0;

server.listen(PORT, "127.0.0.1", () => {
  console.error(`codex-deepseek-proxy ready on http://127.0.0.1:${PORT}`);
  console.error(`upstream: ${DEEPSEEK_BASE}  model: ${PROXY_MODEL}`);
});
