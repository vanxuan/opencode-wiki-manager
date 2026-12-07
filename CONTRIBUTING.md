# Contributing

Contributions are welcome. Please keep the deterministic wiki logic independent of the host.

## Development loop

```sh
npm install
npm run check
```

`npm run check` runs the TypeScript typecheck and the `node:test` suite. Both must pass before a PR.

## Guidelines

- Keep page parsing, graph, git, staleness, lint, status, and prompt text in `src/wiki/`; test them without an OpenCode server.
- Keep host integration in `src/index.ts` and the structural types in `src/context.ts`.
- Treat all `ctx.options` values as untrusted; extend `parseOptions` and add a test.
- The markdown files are the only source of truth. Do not add a persisted graph or database.
- Verify behavior against the official OpenCode 2 docs at <https://opencode.ai/docs/build/plugins>; do not use V1 plugin examples as a source of truth.

## Reporting issues

Open an issue at <https://github.com/vanxuan/opencode-wiki-manager/issues>.

Include the OpenCode version (`opencode --version`), the plugin version, your `opencode.jsonc` (redact secrets), relevant `~/.local/share/opencode/log/opencode.log` lines (`role=server`), and a minimal session reproduction.
