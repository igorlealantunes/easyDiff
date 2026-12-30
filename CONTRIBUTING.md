# Contributing

EasyDiff is maintained by its author. Bugs and suggestions are welcome through this repository's issues. The project does not accept unsolicited pull requests.

For a useful bug report, include the EasyDiff version, your operating system and its version, what you expected, and steps to reproduce it with sample data. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

For local development, follow the [prerequisites](README.md#install), then run:

```sh
bun install --frozen-lockfile
bun run tauri dev
```

To verify changes locally:

```sh
bun run typecheck
bun run test
bun run check:highlight
```

See [Architecture](docs/architecture.md) for the source layout.
