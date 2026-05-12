#!/usr/bin/env node

const proxyUrl = (process.env.PROXY_URL || `http://127.0.0.1:${process.env.PROXY_PORT || "4446"}`).replace(/\/+$/, "");
const minNodeMajor = 22;

let failed = false;

function ok(message) {
  console.log(`ok - ${message}`);
}

function warn(message) {
  console.warn(`warn - ${message}`);
}

function fail(message) {
  failed = true;
  console.error(`fail - ${message}`);
}

const nodeMajor = Number(process.versions.node.split(".")[0]);
if (nodeMajor >= minNodeMajor) {
  ok(`Node.js ${process.version}`);
} else {
  fail(`Node.js ${process.version}; expected >= ${minNodeMajor}`);
}

if (process.env.DEEPSEEK_API_KEY) {
  ok("DEEPSEEK_API_KEY is set in this shell");
} else {
  warn("DEEPSEEK_API_KEY is not set in this shell; systemd or another launcher may still provide it");
}

try {
  const res = await fetch(`${proxyUrl}/health`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    fail(`/health returned HTTP ${res.status}`);
  } else {
    const body = await res.json();
    ok(`/health ${JSON.stringify(body)}`);
  }
} catch (err) {
  fail(`cannot reach ${proxyUrl}/health: ${err.message}`);
}

try {
  const res = await fetch(`${proxyUrl}/v1/responses`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "deepseek-v4-pro", input: [], stream: false }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    fail(`Responses API probe returned HTTP ${res.status}`);
  } else {
    const body = await res.json();
    const text = body.output?.[0]?.content?.[0]?.text;
    if (body.status === "completed" && text === "ok") {
      ok("Responses API probe completed");
    } else {
      fail(`unexpected probe response: ${JSON.stringify(body)}`);
    }
  }
} catch (err) {
  fail(`Responses API probe failed: ${err.message}`);
}

process.exit(failed ? 1 : 0);
