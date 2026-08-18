# pi-extensions

English | [简体中文](README.zh-CN.md)

A personal collection of Pi extensions managed as a Bun workspace. Each extension is an independent Pi package; shared code lives in standard workspace packages without Pi entry points. The repository root aggregates all extensions so the entire repository can be loaded at once.

## Extension Directory

| Extension                                                       | Status    | Description                                                                                                                                  |
| --------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [`autofill-model-metadata`](./packages/autofill-model-metadata) | Available | Completes model metadata for custom Pi providers using [models.dev](https://models.dev).                                                     |
| [`gpt-enhance`](./packages/gpt-enhance)                         | Available | Adds Responses request enhancements, including experimental server-side compaction, Fast mode, prompt promotion, and optional `apply_patch`. |

Codex metadata is maintained in the standalone [`pi-codex-gpt-metadata`](./packages/codex-gpt-metadata) catalog and registered by [`pi-autofill-model-metadata`](./packages/autofill-model-metadata). The catalog is a regular npm dependency rather than a Pi extension, so it intentionally does not appear in the Pi package gallery. `pi-gpt-enhance` neither provides nor depends on that metadata package.

> [!WARNING]
> Server-side compaction in `pi-gpt-enhance` is still experimental and currently has known issues. Keep Pi's native local-compaction fallback available.

> [!TIP]
> We are looking for a polished Pi status bar and a one-click compatibility path for `gpt-enhance` statuses. If you maintain or recommend one, please [open an issue](https://github.com/peach0x33a/pi-extensions/issues).

## Directory Structure

```text
.
├── packages/                 # Independent extensions and shared packages without Pi entry points
├── scripts/                  # Repository maintenance scripts
├── package.json              # Root workspace and repository-wide Pi manifest
├── bun.lock                  # The repository's single dependency lockfile
└── tsconfig.base.json        # TypeScript configuration shared by all extensions
```

## Requirements

- Node.js 22.19 or later
- Bun 1.3.8 or later
- Pi 0.83 or a compatible version

## Getting Started

Install dependencies:

```bash
bun install
```

Create an extension:

```bash
bun run new my-extension
```

To specify an npm package name, pass it as the second argument:

```bash
bun run new my-extension @your-scope/pi-my-extension
```

The scaffolding command creates `packages/my-extension`. After editing `src/index.ts`, you can load the extension temporarily:

```bash
pi -e ./packages/my-extension
```

You can also temporarily load every extension in the repository:

```bash
pi -e .
```

## Common Commands

```bash
bun run check          # Check formatting, types, and tests
bun run format         # Format the repository
bun run typecheck      # Check every workspace with a typecheck script
bun run test           # Test every workspace with a test script
```

## Package Conventions

- New extensions use `packages/<name>/src/index.ts` as their standard entry point; existing extensions migrated into the repository may temporarily retain a root-level `index.ts`.
- Shared workspace packages must not declare `pi.extensions` or use a `src/index.ts` entry point that would be matched by the root manifest.
- Pi-provided packages belong in `peerDependencies` with a `*` version range to avoid installing duplicate runtimes.
- Third-party runtime dependencies belong in the corresponding extension's `dependencies`; declaring them only at the repository root is not sufficient.
- New extensions include `"private": true` by default. Remove this field and add license, repository, and publishing configuration before publishing to npm.
- Pi loads extension TypeScript directly, so a build step is generally unnecessary.

## Installing the Entire Repository

Use `pi -e .` for local development. For a persistent installation, provide the repository's absolute path:

```bash
pi install /absolute/path/to/pi-extensions
```

Install all extensions in the repository globally from GitHub:

```bash
pi install git:github.com/peach0x33a/pi-extensions
```

Write the installation only to the current project's `.pi/settings.json`:

```bash
pi install -l git:github.com/peach0x33a/pi-extensions
```

Try it temporarily without writing any configuration:

```bash
pi -e git:github.com/peach0x33a/pi-extensions
```

After installation, update to the repository's latest version:

```bash
pi update --extensions
```

To pin a version, append a tag or commit to the address, for example `git:github.com/peach0x33a/pi-extensions@v0.1.0`.

### Enabling Only One Extension

Once published to npm, an individual extension can be installed without downloading the monorepo:

```bash
pi install npm:pi-autofill-model-metadata
```

When installing through Git, Pi treats the entire repository as the installation unit for a Git package. It therefore still downloads the full repository, but you can configure Pi to load only a specific extension. After installation, run `pi config` and disable any unwanted extensions in the resource list.

Alternatively, merge the following package filter into the global `~/.pi/agent/settings.json` to enable only `autofill-model-metadata`:

```json
{
  "packages": [
    {
      "source": "git:github.com/peach0x33a/pi-extensions",
      "extensions": ["packages/autofill-model-metadata/index.ts"]
    }
  ]
}
```

To enable it only in the current project, add the same configuration to the project's `.pi/settings.json`. Entry-point paths for other extensions can be found by opening their directories from the [Extension Directory](#extension-directory) above and checking the `pi.extensions` field in each `package.json`.

## Publishing to npm

The [Publish packages](./.github/workflows/publish.yml) workflow performs the following steps when a GitHub Release is published or the workflow is triggered manually:

1. Installs locked dependencies and runs `bun run check`.
2. Automatically discovers every workspace that does not set `"private": true`.
3. Runs `npm pack --dry-run` using each package's `files` allowlist.
4. Skips any version that already exists on npm.
5. Publishes the remaining packages with npm provenance.

A trusted publisher cannot be configured before an npm package's first release. First, create an npm granular access token with read and write access to the package and permission to bypass 2FA, then save it as a repository secret:

```bash
gh secret set NPM_TOKEN --repo peach0x33a/pi-extensions
```

After the first successful release, add a GitHub Actions trusted publisher in the npm package settings:

- Organization or user: `peach0x33a`
- Repository: `pi-extensions`
- Workflow filename: `publish.yml`
- Allowed action: `npm publish`

After confirming that OIDC publishing succeeds, delete the long-lived token:

```bash
gh secret delete NPM_TOKEN --repo peach0x33a/pi-extensions
```

The workflow uses the token while `NPM_TOKEN` exists. After the secret is deleted, the npm CLI uses trusted publishing through the `id-token: write` permission. To publish a new version, first update the `version` in the corresponding extension's `package.json`, then publish a GitHub Release; alternatively, run `Publish packages` manually from the Actions page. Because Pi loads TypeScript source directly, the build process here consists of type checking, tests, and npm tarball content validation; it does not generate a JavaScript build directory.

## Acknowledgments and Sources

The design and implementation of `autofill-model-metadata` were inspired by [opencode-auto-model-config](https://github.com/chisaato/opencode-auto-model-config), a plugin that provides similar automatic model-metadata completion for OpenCode. Thanks to the original author, chisaato, for their work and inspiration.

Model metadata comes from [models.dev](https://models.dev) or the standalone `pi-codex-gpt-metadata` catalog based on the [OpenAI Codex CLI](https://github.com/openai/codex), and is registered by `pi-autofill-model-metadata`. Data accuracy and update frequency are determined by the respective upstream sources. Actual proxy-service limits may differ; refer to the provider's documentation and use user override fields in `models.json` to make corrections.

## License

Each extension declares its license independently. `autofill-model-metadata` is released under the [MIT License](./packages/autofill-model-metadata/LICENSE) in its directory. Extensions without a declared license grant no redistribution rights by default.
