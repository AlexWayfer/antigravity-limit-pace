---
trigger: always_on
---

# Releases

- `plugin.json` is the source of truth for the plugin version; `scripts/build.mjs` injects it into `dist/app.html` and `dist/server.mjs` via esbuild `define` (`__APP_VERSION__`).
- Only bump versions or cut a release when the user explicitly requests or approves it.
- To create a release on a clean working tree: `node scripts/release.mjs <X.Y.Z|patch|minor|major>` (add `--push` to push `HEAD` and the tag right away). The script updates `plugin.json`, `package.json`, and `package-lock.json`, runs `npm run build` and `npm test`, stages the version files plus tracked build artifacts, commits `chore: release vX.Y.Z`, and creates annotated tag `vX.Y.Z`.
- On Windows, run `scripts/release.mjs` (it writes to `.git/`), `git tag`, `git push`, and `gh release create` with `BypassSandbox: true`.
- Publish GitHub Releases with `gh release create vX.Y.Z --title "vX.Y.Z" --notes "..."` (or `--generate-notes`). No separate `CHANGELOG.md` is kept.
