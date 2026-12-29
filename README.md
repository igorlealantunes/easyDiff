# EasyDiff

EasyDiff is a fast, resource-efficient macOS app for reviewing local Git changes, one step at a time. It’s built to stay responsive in very large codebases. Leave inline comments and copy your review as Markdown.

## Watch the walkthrough

[![Play the EasyDiff walkthrough showing the PHP file tree, controller and test diffs, and six comments copied into one Markdown review](docs/media/easydiff-walkthrough.png)](docs/media/easydiff-walkthrough.mp4)

The sample branch changes 6,623 PHP lines across three commits. [Open the 72-second MP4](docs/media/easydiff-walkthrough.mp4).

## Built for large codebases

- **Rust and Tauri** keep repository work off the UI thread. EasyDiff reuses Git processes and caches working trees to avoid repeating work, while Tauri uses the system webview.
- **`@pierre/diffs` and `@pierre/highlights`** render a small window of each large diff at a time and run WebAssembly syntax highlighting in background workers.
- **React and Zustand** let components subscribe to just the state they need, reducing unnecessary re-renders. The **CodeMirror** settings editor loads when you open it.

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
