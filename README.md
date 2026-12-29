# EasyDiff

AI agents can write code faster than you can review it. EasyDiff is a fast, lightweight macOS app with a clean interface for reviewing local Git changes, even in large codebases. Work through changes one step at a time to keep the details manageable, understand what you ship, and avoid the vibe coding trap.

## Watch the walkthrough

![EasyDiff walkthrough showing the PHP file tree, controller and test diffs, and six comments copied into one Markdown review](docs/media/easydiff-walkthrough.gif)

## Suggested workflow

When an agent makes changes over several passes, it’s easy to lose track of what changed between reviews. **Steps** groups recent edits so you can review each round on its own.

1. Make a change with an AI agent, such as Claude Code.
2. Use **Uncommitted** for small or one-off changes, or **Steps** to review larger changes one step at a time.
3. Read the diff and leave comments by typing or using built-in voice dictation. Use **Copy review** to copy them all at once.
4. Paste the review back into your AI agent and repeat until the code looks right.

## Built for large codebases

- **Rust and Tauri** keep repository work off the UI thread. EasyDiff reuses Git processes and caches working trees to avoid repeating work, while Tauri uses the system webview.
- **`@pierre/diffs` and `@pierre/highlights`** render a small window of each large diff at a time and run WebAssembly syntax highlighting in background workers.
- **React and Zustand** let components subscribe to just the state they need, reducing unnecessary re-renders. The **CodeMirror** settings editor loads when you open it.

### Benchmarks

EasyDiff 0.1.1 on an Apple M5 Pro, reviewing uncommitted diffs in a synthetic PHP repository with 2.04 million lines across 5,000 files. Each row summarizes three runs.

| Changed lines | Files changed | First diff | Idle CPU / memory | Review CPU / memory | Peak review memory |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 10 | 1.74 s | 0.002 cores / 389 MiB | 0.32 cores / 546 MiB | 616 MiB |
| 50,000 | 500 | 1.23 s | 0.004 cores / 339 MiB | 0.42 cores / 557 MiB | 626 MiB |
| 100,000 | 1,000 | 2.23 s | 0.002 cores / 465 MiB | 0.63 cores / 701 MiB | 805 MiB |
| 200,000 | 2,000 | 2.13 s | 0.002 cores / 669 MiB | 1.00 core / 881 MiB | 979 MiB |

First diff is the time from launch to the first highlighted change. Idle is an eight-second sample after a three-second settling period. Review is a 12-second pass through eight files. CPU is average logical cores used. Memory includes EasyDiff and its WebKit processes.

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
