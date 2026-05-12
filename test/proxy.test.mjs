import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { spawn } from "node:child_process";
import { test } from "node:test";

async function freePort() {
  const server = http.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

async function startMockUpstream(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}");
    requests.push(body);
    await handler(body, res, requests.length);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: async () => {
      server.close();
      await once(server, "close");
    },
  };
}

async function startProxy(upstreamUrl) {
  const port = await freePort();
  const child = spawn(process.execPath, ["proxy.mjs"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      DEEPSEEK_API_KEY: "test-key",
      DEEPSEEK_BASE_URL: upstreamUrl,
      PROXY_PORT: String(port),
      LOG_LEVEL: "silent",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return { child, baseUrl };
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  child.kill("SIGTERM");
  throw new Error("proxy did not start");
}

async function stopProxy(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    once(child, "exit"),
    new Promise((resolve) => setTimeout(resolve, 1000)),
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

function writeSse(res, chunks) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

test("translates streaming text output", async () => {
  const upstream = await startMockUpstream((_body, res) => {
    writeSse(res, [
      { choices: [{ delta: { content: "pong" } }] },
    ]);
  });
  const proxy = await startProxy(upstream.url);
  try {
    const res = await fetch(`${proxy.baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-pro", input: "ping", stream: true }),
    });
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.match(text, /event: response\.output_text\.delta/);
    assert.match(text, /"delta":"pong"/);
    assert.match(text, /event: response\.completed/);
    assert.equal(upstream.requests[0].messages.at(-1).content, "ping");
  } finally {
    await stopProxy(proxy.child);
    await upstream.close();
  }
});

test("translates streaming tool calls", async () => {
  const upstream = await startMockUpstream((_body, res) => {
    writeSse(res, [
      {
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: "call_weather",
              type: "function",
              function: { name: "get_weather", arguments: "{\"city\":\"Bei" },
            }],
          },
        }],
      },
      {
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              function: { arguments: "jing\"}" },
            }],
          },
        }],
      },
    ]);
  });
  const proxy = await startProxy(upstream.url);
  try {
    const res = await fetch(`${proxy.baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4-pro",
        input: "weather",
        stream: true,
        tools: [{
          type: "function",
          name: "get_weather",
          description: "Get weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        }],
      }),
    });
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.match(text, /event: response\.function_call_arguments\.delta/);
    assert.match(text, /"call_id":"call_weather"/);
    assert.match(text, /"arguments":"{\\\"city\\\":\\\"Beijing\\\"}"/);
    assert.equal(upstream.requests[0].tools[0].function.name, "get_weather");
  } finally {
    await stopProxy(proxy.child);
    await upstream.close();
  }
});

test("replays previous_response_id context", async () => {
  const upstream = await startMockUpstream((body, res, count) => {
    const content = count === 1 ? "first answer" : "second answer";
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: `chatcmpl-${count}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: body.model,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  const proxy = await startProxy(upstream.url);
  try {
    const firstRes = await fetch(`${proxy.baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-pro", input: "first", stream: false }),
    });
    const first = await firstRes.json();
    assert.equal(first.status, "completed");

    const secondRes = await fetch(`${proxy.baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4-pro",
        input: "second",
        stream: false,
        previous_response_id: first.id,
      }),
    });
    const second = await secondRes.json();
    assert.equal(second.status, "completed");

    const secondMessages = upstream.requests[1].messages;
    assert.deepEqual(secondMessages.map((m) => m.role), ["user", "assistant", "user"]);
    assert.equal(secondMessages[0].content, "first");
    assert.equal(secondMessages[1].content, "first answer");
    assert.equal(secondMessages[2].content, "second");
  } finally {
    await stopProxy(proxy.child);
    await upstream.close();
  }
});
