# Privacy and local data

EasyDiff keeps your code, comments, and dictation on your computer. It has no account, telemetry, or upload service. If you copy a review, EasyDiff puts the text and any included code snippets on your clipboard. You choose where to paste it.

## Repositories and reviews

EasyDiff reads the repository you open. To capture edits, it uses a private staging index and stores snapshots as Git objects under `refs/easydiff/`. This keeps your working files, branches, and staging area intact. Captures can include non-ignored untracked files. EasyDiff disables Git transports and file filters for its operations. Objects absent from a partial clone must be fetched separately before EasyDiff can read them.

Settings, comments, approvals, the last repository path, and session metadata are stored in `~/Library/Application Support/dev.easydiff.app/` on macOS and `~/.local/share/dev.easydiff.app/` on Linux. Updating the app does not remove this folder. EasyDiff retains session metadata when a repository is temporarily unavailable. Back up this folder and the corresponding repositories, including their EasyDiff refs, if you want to retain the full review history.

**New session** replaces the current capture timeline with a new baseline. Comments have separate controls for deletion. Old capture objects may remain in the repository's object store until Git removes unreachable objects.

## Audio

Dictation is only available on macOS. The app uses the microphone only while you dictate. Speech recognition requires an on-device language model and never falls back to network recognition. The development preview uses sample data and has no dictation. EasyDiff does not save audio recordings. Dictated text is handled like typed text and is persisted if you save the comment.
