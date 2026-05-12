# codex-deepseek-proxy Handoff

Last updated: 2026-05-12

## Current State

This project is the productized copy of the working local service at:

- `/data/service/codex-deepseek-proxy`

The service directory remains the stable machine-specific runtime. This project
directory is the publishable product workspace.

GitHub repository:

- https://github.com/ykkk23/codex-deepseek-proxy

Current git state:

- local branch: `main`
- remote: `origin`
- latest pushed commit: `0c42950 Initial productized proxy`

## What Exists

- `proxy.mjs`
  - copied from the working service implementation
  - still a single-file Node.js 22+ proxy
- `package.json`
  - `npm start`
  - `npm run check`
  - `npm test`
- `README.md`
  - manual configuration path
  - Codex config instructions
  - optional systemd user service
  - troubleshooting and cleanup
- `proxy.env.example`
  - safe env template, no real API key
- `templates/codex-config.toml`
  - snippet to merge into `~/.codex/config.toml`
- `templates/codex-deepseek-proxy.service`
  - optional user-level systemd service template
- `model-catalog.json`
  - minimal model catalog containing only `deepseek-v4-pro`
- `scripts/check.mjs`
  - checks Node.js, env presence, `/health`, and a minimal Responses API probe
- `test/proxy.test.mjs`
  - mock upstream tests for streaming text, streaming tool calls, and
    `previous_response_id` replay

## Validation

Passed on 2026-05-12:

```bash
node --check proxy.mjs
node --check scripts/check.mjs
node --check test/proxy.test.mjs
npm test
npm run check
```

`npm test` result:

- 3 tests passed
- 0 failed

`npm run check` verified the currently running local proxy at
`http://127.0.0.1:4446`.

## Next Steps

1. Decide whether the package should remain `private: true` or be prepared for
   npm/GitHub release.
2. Review README on a clean machine or clean shell.
3. Consider adding one more mock test for non-streaming tool-call output.
4. Add a small release checklist.
