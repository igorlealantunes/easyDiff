# EasyDiff

AI agents can write code faster than you can review it. EasyDiff is a fast, lightweight macOS and Linux app with a clean interface for reviewing local Git changes, even in large codebases. Work through changes one step at a time to keep the details manageable, understand what you ship, and avoid the vibe coding trap.

## Suggested workflow

When an agent makes changes over several passes, it’s easy to lose track of what changed between reviews. **Steps** groups recent edits so you can review each round on its own.

1. Make a change with an AI agent, such as Claude Code.
2. Use **Uncommitted** for small or one-off changes, or **Steps** to review larger changes one step at a time.
3. Read the diff and leave comments by typing or, on macOS, using built-in voice dictation. Use **Copy review** to copy them all at once.
4. Paste the review back into your AI agent and repeat until the code looks right.

## Languages

EasyDiff highlights over 170 languages and file formats. These also come with filters by role:

| Language | Filters include |
| --- | --- |
| JavaScript, TypeScript | Routes, components, hooks, tests |
| Python | Migrations, models, routes, tests |
| PHP | Migrations, models, controllers, tests |
| Ruby | Migrations, models, controllers, tests |
| Go | Handlers, models, commands, tests |
| Rust | Binaries, examples, tests |
| Java, Kotlin, C# | Controllers, services, models, tests |
| C, C++ | Headers, tests |
| Swift | Views, models, tests |
| Dart | Widgets, models, tests |

To add another, open settings (**⌘,** on macOS, **Ctrl+,** on Linux) and add its extensions and path patterns:

```json
{
  "extension_groups": {
    "Elixir": ["ex", "exs"]
  },
  "subgroups": {
    "Elixir": {
      "LiveViews": ["**/live/**"],
      "Tests": ["*_test.exs"]
    }
  }
}
```

## Built for large codebases

- **Rust and Tauri** keep repository work off the UI thread. EasyDiff reuses Git processes and caches working trees to avoid repeating work, while Tauri uses the system webview.
- **`@pierre/diffs` and `@pierre/highlights`** render a small window of each large diff at a time and run WebAssembly syntax highlighting in background workers.
- **React and Zustand** let components subscribe to just the state they need, reducing unnecessary re-renders. The **CodeMirror** settings editor loads when you open it.

### Benchmarks

Three runs per diff size on an Apple M5 Pro using a 2.04-million-line benchmark repository.

| Changed lines | Files changed | Time to first diff | Idle CPU / memory | Review CPU / memory | Peak review memory |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 10 | 1.74 s | 0.002 cores / 389 MiB | 0.32 cores / 546 MiB | 616 MiB |
| 50,000 | 500 | 1.23 s | 0.004 cores / 339 MiB | 0.42 cores / 557 MiB | 626 MiB |
| 100,000 | 1,000 | 2.23 s | 0.002 cores / 465 MiB | 0.63 cores / 701 MiB | 805 MiB |
| 200,000 | 2,000 | 2.13 s | 0.002 cores / 669 MiB | 1.00 core / 881 MiB | 979 MiB |

## Install

You need Git 2.42+, Bun 1.4.5+, and Rust via `rustup`, plus:

- **macOS 13+:** Command Line Tools.
- **Linux:** a C compiler and the WebKitGTK 4.1 development libraries. On Debian 13+ or Ubuntu 24.04+:

  ```sh
  sudo apt install build-essential curl libwebkit2gtk-4.1-dev librsvg2-dev libssl-dev libxdo-dev
  ```

  Other distributions: see [Tauri’s package list](https://v2.tauri.app/start/prerequisites/#linux).

Then, on either system:

```sh
git clone https://github.com/igorlealantunes/easyDiff.git
cd easyDiff
bun install --frozen-lockfile
bun run install-app
```

Open **EasyDiff** from Spotlight or your app launcher, then choose a repository. Use **Uncommitted**, **Staged**, or **Branch** to review changes, or select a step from the timeline.

Linux support is new. Voice dictation is only available on macOS.

## Update

From your EasyDiff checkout:

```sh
git pull --ff-only
bun install --frozen-lockfile
bun run install-app
```

The installer replaces the app in `/Applications` on macOS, or in `~/.local/bin` on Linux. Your settings, review comments, and session data stay on your computer.

## Support

EasyDiff is free and open source. If it helps you, you can [buy me a coffee on Ko-fi](https://ko-fi.com/igorlealantunes).

## Acknowledgments

Thanks to the maintainers of the open source projects EasyDiff builds on.

- The desktop app, folder picker, and clipboard use [Tauri](https://tauri.app/) and its [plugin workspace](https://github.com/tauri-apps/plugins-workspace).
- Diff rendering and syntax highlighting use [Pierre Diffs and Highlights](https://github.com/pierrecomputer/pierre).
- The JSON settings editor uses [CodeMirror](https://codemirror.net/) and [Lezer](https://lezer.codemirror.net/).
- The interface uses [React](https://react.dev/), [Zustand](https://github.com/pmndrs/zustand), [Tailwind CSS](https://tailwindcss.com/), and [Lucide](https://lucide.dev/).
- File watching and macOS dictation use [Notify](https://github.com/notify-rs/notify) and [objc2](https://github.com/madsmtm/objc2). The Rust backend also uses [Serde](https://serde.rs/), [serde_json](https://github.com/serde-rs/json), [IndexMap](https://github.com/indexmap-rs/indexmap), [anyhow](https://github.com/dtolnay/anyhow), and [tempfile](https://github.com/Stebalien/tempfile).
- The frontend build uses [Vite](https://vite.dev/), its [React plugin](https://github.com/vitejs/vite-plugin-react), [TypeScript](https://www.typescriptlang.org/), and types from [DefinitelyTyped](https://github.com/DefinitelyTyped/DefinitelyTyped).

[Usage](docs/usage.md) · [Privacy](docs/privacy.md) · [Development](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
