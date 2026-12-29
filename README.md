# EasyDiff

Review edits in a local Git repository, one step at a time. Leave inline comments and copy your review as Markdown.

## Install on macOS

Requires macOS 13+, Git 2.42+, Command Line Tools, Bun 1.4.5+, and Rust via `rustup`.

```sh
git clone https://github.com/igorlealantunes/easyDiff.git
cd easyDiff
bun install --frozen-lockfile
bun run install-app
```

Open **EasyDiff** from Spotlight, then choose a repository. Use **Uncommitted**, **Staged**, or **Branch** to review changes, or select a step from the timeline.

## Update

From your EasyDiff checkout:

```sh
git pull --ff-only
bun install --frozen-lockfile
bun run install-app
```

The installer replaces the app in `/Applications`. Your settings, review comments, and session data stay on your Mac.

[Usage](docs/usage.md) · [Privacy](docs/privacy.md) · [Development](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
