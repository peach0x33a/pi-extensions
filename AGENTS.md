# Repository Guidelines

## Structure

- Keep each extension in `packages/<kebab-case-name>`.
- Prefer `src/index.ts` as the extension entry point. Existing packages may keep a root-level `index.ts` when moving it would create unnecessary churn.
- Keep an extension independently installable as a Pi package with its own `package.json` and `pi.extensions` manifest.
- Put code shared by only one extension inside that extension. Introduce a shared workspace package only after at least two extensions need the same code.

## Dependencies

- Declare Pi-provided packages such as `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, and `typebox` as `peerDependencies` with a `*` range.
- Declare every third-party runtime dependency in the owning extension's `dependencies`; root development dependencies are not available when an individual package is installed.
- Keep generated extensions private until their publication metadata has been reviewed.

## Validation

- Run `bun run check` before considering repository changes complete.
- Add a package-level `test` script when an extension contains behavior that can be exercised outside the Pi TUI.
- Test an extension manually with `pi -e ./packages/<name>` when changing Pi lifecycle hooks or UI behavior.
