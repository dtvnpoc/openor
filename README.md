# OpenOR

OmniRoute integration for OpenCode V2. Discover gateway models, including combos, and see which upstream models actually ran.

## Install

Add to `~/.config/opencode/opencode.json` (keep your existing plugins):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:dtvnpoc/openor#main"]
}
```

If migrating from the standalone plugin, remove `openor-v2.ts` and the `openor-display/` folder from `~/.config/opencode/plugins/` after backing them up outside that directory. Reload OpenCode and enable the Desktop extension when prompted.

Use `/connect` (or `opencode auth login`) to select OmniRoute, enter your gateway's OpenAI-compatible base URL (including `/v1`), and supply its API key. Alternatively, set `OMNIROUTE_BASE_URL` and `OMNIROUTE_API_KEY` in the server's environment. A saved login takes precedence. No gateway or key is bundled.

## Features

- Automatic model discovery and refresh, including capabilities, token limits, pricing and reasoning-effort variants.
- Combo aliases remain selectable; resolved upstream models and providers appear in Desktop message footers when reported by the gateway.
- Optional provider-owned route metadata for [WakaCode](https://github.com/dtvnpoc/wakacode), without requiring WakaCode to inspect inference traffic.

Resolved routes are best-effort metadata for completed steps. OpenOR stores route identifiers and step ordering in OpenCode's plugin storage so Desktop footers survive restarts. History is scoped to the session and server location, retaining up to 4,096 steps per session and removing it when a session deletion is observed. No prompts, response text or credentials are stored. Missing or ambiguous observations are not guessed, and steps completed before this release cannot be reconstructed. OpenCode's native history still records the selected combo. Image and embedding endpoints are supported by the OpenAI-compatible runtime; unsupported endpoint types may be listed but not runnable.

## Develop

```sh
npm ci
npm run check
```

Commit regenerated `dist/` files with source changes for installation directly from Git. Targets OpenCode V2 (plugin SDK 2.6.6, Desktop contract 1.22).

MIT
