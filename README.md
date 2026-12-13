# pi-endpoint-model-memory

English | [中文](README.zh-CN.md)

Remember the last selected **provider + model + thinking level**, with API-endpoint validation and independent endpoint history. Useful when switching between custom endpoints and built-in providers. This is an independent project, not a fork of another Pi extension.

## Behavior

For a new interactive TUI session or `/new`:

1. Pi first selects its ordinary startup model.
2. The extension reads the last interactive choice: provider, model and thinking level.
3. If the model still matches the saved endpoint, has configured auth, and is in scope, it restores the model and then applies the saved thinking level, even if the model was already active. Pi clamps unsupported levels.
4. Otherwise it visibly keeps Pi’s original selection; it does not fall back to an older provider.

For example, selecting `zai-coding-cn/glm-5.3` after `codex-local/gpt-6.1-sol` restores `zai-coding-cn/glm-5.3` in the next fresh session. Endpoint identity still combines provider, configured model-catalog base URL, and API type. Models are never restored onto a different endpoint than the one they were selected on.

If there is no last-choice record yet, existing v0.1.0 endpoint files retain their original endpoint-only behavior. Older records without a thinking level still restore the model and leave thinking to Pi. After loading the update, change the thinking level once on the desired model to record it. Old timestamps are not used to guess the last provider.

### Selection precedence

- Explicit `--model`, `--models`, or `--api-key`: keep the explicit choice.
- `--provider` with `--model`: Pi 1.3 rejects a bare `--provider` (`--provider requires --model`), and the pair is an explicit selection, so Pi’s choice is kept and no other provider is queried.
- `--continue`, `--resume`, `--session`, `--fork`, or an existing conversation: retain the conversation model.
- `/resume`, `/fork`, and `/reload`: do not apply automatic restoration.
- New interactive sessions only: restore the saved choice after endpoint validation. An explicit `--thinking` takes precedence over the saved level.
- Pi’s native `Ctrl+S` can still save its global default; this extension never rewrites `settings.json`.

TUI model selections and effective thinking-level changes are remembered. Startup defaults, automatic restores, reloads and non-TUI runs are not saved. Pi’s public hooks do not distinguish built-in UI controls from another extension’s `setModel()` or `setThinkingLevel()`.

## Install

The `0.4.0` release adds per-endpoint and last-choice thinking-level memory alongside cross-provider restoration and session-local status diagnostics, targeting Pi `1.3.0-fork.1` or newer. Pi 0.99.x is no longer a supported development or runtime target. Verify the matching published tag and assets on GitHub Releases before installing the pinned version:

```bash
pi install git:github.com/chenhaoxiang/pi-endpoint-model-memory@v0.4.0
```

For source development, the moving maintained branch is `@main`; stable installations use verified fixed releases instead. Historical tags remain available for rollback, not as a current 0.99.x support promise. To try the current checkout without installing:

```bash
pi -e ./src/index.ts
```

Restart Pi after installation, or `/reload` in an existing session. Reload itself does not restore a model.

## Releases and maintenance

Current source version: **0.4.0**. Published artifacts and their actual availability are listed in GitHub Releases. This original project uses ordinary SemVer and `v<version>` tags; it does not invent a community version or an `upstream-main` branch. `main` is the maintained default and release branch, updated through pull requests.

[GitHub Releases](https://github.com/chenhaoxiang/pi-endpoint-model-memory/releases) provide an installable tarball, `release-manifest.json`, and `SHA256SUMS`. Verify checksums before installing downloaded assets. See [release maintenance](docs/releasing.md) for the per-version publishing and artifact installation process. A GitHub release does not imply npm publication or hot reload of active sessions.

## Inspect and clear memory

```text
/endpoint-model-memory status
/endpoint-model-memory forget
```

`status` displays the current endpoint record, globally last selected provider/model and thinking level, and last observed restore/skip reason (fixed codes, session-local only). `forget` deletes only that endpoint’s memory and clears the last-choice record if it points to that endpoint, without changing the active model or global default. A corrupt or unreadable last-choice record does not block status or deletion of a valid endpoint record; its bytes are preserved and a sanitized warning reports the incomplete global cleanup. Disable automatic behavior for one invocation:

```bash
pi --endpoint-model-memory off
```

## Storage and privacy

The default storage directory is `<PI_CODING_AGENT_DIR>/endpoint-model-memory/`, normally `~/.pi/agent/endpoint-model-memory/`. Each endpoint has a SHA-256-named file; `last-selection.json` holds the complete latest choice. Both use private temporary files and atomic rename. Same-process selections serialize; across processes, the last completed rename for each file wins. The last-choice record is authoritative, so endpoint history cannot override it. These files are not a multi-file transaction.

Records contain only schema version, endpoint digest, provider, model ID, optional thinking level, and update time. They never contain API keys, headers, prompts, conversation contents, or raw URLs. The extension does not run `!command` credential resolvers or probe real endpoints. Set `PI_CODING_AGENT_DIR` to relocate Pi’s agent directory and its endpoint memory. Tests do not access machine-wide memory.

## Requirements

- Pi `1.3.0-fork.1` or later, from the maintained `chenhaoxiang/pi` fork. Pi 0.99.x is no longer developed against or supported.
- Node.js 22.19 or later, as required by Pi.
- Only Pi’s public extension API is used.

## Development and verification

```bash
npm ci --ignore-scripts
npm run check
npm pack --dry-run --json
```

`devDependencies` and root `overrides` pin the immutable public release assets of `chenhaoxiang/pi` `v1.3.0-fork.1`; the lockfile records their URLs and integrity hashes, so no local absolute path is needed. The maintained SDK tarball ships no `npm-shrinkwrap.json`, and the fork sub-packages are not published to npm, so the root `overrides` resolve them from the same release. npm applies root `overrides` only in this checkout; they do not constrain anyone installing the extension.

`npm test`, and therefore `npm run check`, starts through `scripts/test-isolated.mjs`. Before any test process exists it creates an owned fixture under `tmp/test-isolation/`, points `HOME`, `PI_CODING_AGENT_DIR`, `XDG_CONFIG_HOME`/`XDG_CACHE_HOME`/`XDG_DATA_HOME`/`XDG_STATE_HOME` and `TMPDIR` there, and forwards only `PATH` plus locale and platform system keys. Inherited credentials, Pi overrides, `NODE_OPTIONS` and `npm_*` therefore never reach a test, and Google ADC discovery resolves inside the fixture. The wrapper logs only forwarded key names and fixed labels, writes `tmp/verification/test-isolation-receipt.json` (command, SDK versions, `homeIsRealHome: false`, cleanup result) and removes the fixture only when its ownership marker matches. `test/isolation.test.ts` fails if the suite is started outside this envelope, so run `npm test` rather than a bare test runner.

Tests use synthetic models, temporary directories, and provider-free state. They do not send model requests or read production credentials.

## Boundaries

This extension remembers the last selected provider/model/thinking level and retains endpoint-specific history. It does not provide model health checks, automatic fallback, endpoint restart, credential refresh, global settings edits, or production API acceptance.

## License

MIT
