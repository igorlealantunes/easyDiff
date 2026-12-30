# Architecture

The desktop UI lives in `src/`. It renders the current review, groups capture steps, and exports comments as Markdown. The preview uses sample data defined in `src/api/mock.ts`.

The local backend lives in `src-tauri/src/`. `git.rs` runs repository commands, `diff.rs` resolves file and line changes, and `watcher.rs` queues captures. Every diff is a comparison of two Git trees. Snapshots use a scratch index and a dedicated ref. Linked worktrees get separate session refs.

`store.rs` owns persistent settings, comments, approvals, and capture metadata. Changes are written as complete files. Comments are anchored to lines and can be reattached when nearby edits shift their positions.

`dictation.rs` handles microphone sessions and on-device transcription on macOS. The frontend receives text and status events. Review export is clipboard-based.
