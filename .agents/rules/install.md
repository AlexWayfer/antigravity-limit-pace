---
trigger: always_on
---

# Project Rules

## Installing the plugin in Antigravity

- `scripts/install.mjs` (`npm run install-plugin`) copies built files to `~/.gemini/config/plugins/limit-pace` (outside the workspace) and calls `RefreshMcpServers` on the local Antigravity Language Server over HTTP.
- The Antigravity terminal sandbox blocks writes to `~/.gemini/config/plugins/limit-pace` (`EPERM`) and local network requests. Always run `node scripts\install.mjs` (on Linux/macOS: `node scripts/install.mjs`) directly with `BypassSandbox: true` as a standalone single command instead of trying it inside the sandbox first. Keep build and test commands inside the sandbox.
