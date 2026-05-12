# codex-deepseek-proxy

Local Responses API bridge for using DeepSeek with OpenAI Codex CLI.

This is not an official OpenAI or DeepSeek project.

GitHub:

- https://github.com/ykkk23/codex-deepseek-proxy

## What It Does

Codex CLI expects an OpenAI-compatible Responses API provider. DeepSeek's
official API exposes Chat Completions. This proxy runs on `127.0.0.1` and
translates the protocol boundary:

```text
Codex CLI -> http://127.0.0.1:4446/v1/responses -> codex-deepseek-proxy -> DeepSeek Chat Completions
```

The first version is intentionally small: a local process, a Codex config
snippet, an env example, and a few regression tests.

## Requirements

- Node.js 22+
- OpenAI Codex CLI
- DeepSeek API key

## Quick Start

```bash
npm install
cp proxy.env.example proxy.env
$EDITOR proxy.env
set -a
. ./proxy.env
set +a
npm start
```

In another terminal:

```bash
npm run check
```

Then merge `templates/codex-config.toml` into `~/.codex/config.toml`.

Important: update this line in the template to the absolute path of this repo:

```toml
model_catalog_json = "/absolute/path/to/codex-deepseek-proxy/model-catalog.json"
```

Run Codex with:

```bash
codex -p deepseek
```

## Codex Config

Use `templates/codex-config.toml` as the starting point. It defines:

- `profiles.deepseek`
- `model_providers.deepseek-local`
- `model_properties."deepseek-v4-pro"`
- `model_catalog_json`

`apps = false` is intentional. Codex app integration can depend on ChatGPT
connectivity, which is outside the scope of this local DeepSeek bridge.

## Environment

Use `proxy.env.example` as a template:

```bash
DEEPSEEK_API_KEY=sk-your-deepseek-api-key
DEEPSEEK_BASE_URL=https://api.deepseek.com/v1
PROXY_PORT=4446
PROXY_MODEL=deepseek-v4-pro
LOG_LEVEL=info
```

Do not commit `proxy.env`.

## Optional systemd User Service

Copy and edit the template:

```bash
mkdir -p ~/.config/systemd/user
cp templates/codex-deepseek-proxy.service ~/.config/systemd/user/
$EDITOR ~/.config/systemd/user/codex-deepseek-proxy.service
systemctl --user daemon-reload
systemctl --user enable --now codex-deepseek-proxy
```

Check status:

```bash
systemctl --user status codex-deepseek-proxy --no-pager
curl -sS http://127.0.0.1:4446/health
```

## Checks And Tests

Check a running proxy:

```bash
npm run check
```

Run local mock tests:

```bash
npm test
```

The tests start a mock DeepSeek-compatible upstream and do not call the real
DeepSeek API.

## Current Scope

Supported:

- local loopback service on `127.0.0.1`
- `POST /v1/responses`
- streaming text responses
- function/tool calls
- `previous_response_id` replay
- DeepSeek `reasoning_content` preservation for tool-call continuation

Not planned for the first version:

- interactive setup
- automatic edits to `~/.codex/config.toml`
- automatic uninstall
- public remote gateway mode
- multi-user hosting
- general multi-model proxy UI

## Troubleshooting

If `codex -p deepseek` cannot start:

- verify `npm run check`
- verify the proxy is listening on `127.0.0.1:4446`
- verify `DEEPSEEK_API_KEY` is available to the proxy process
- verify `~/.codex/config.toml` has the `deepseek` profile
- verify `model_catalog_json` points to this repo's `model-catalog.json`

If tool calls fail after a Codex upgrade, run `npm test` first. The most fragile
areas are streaming event translation, tool-call pairing, and
`previous_response_id` replay.

## Manual Cleanup

Stop any foreground process with `Ctrl-C`.

If using systemd:

```bash
systemctl --user disable --now codex-deepseek-proxy
rm ~/.config/systemd/user/codex-deepseek-proxy.service
systemctl --user daemon-reload
```

Then remove the `deepseek` profile from `~/.codex/config.toml` if you no longer
want Codex to use this provider.
