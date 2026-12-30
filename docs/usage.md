# Using EasyDiff

Open a local repository with the folder button. EasyDiff reopens the last repository on launch.

- **Uncommitted** compares the current working tree to the latest commit. It includes tracked edits and non-ignored untracked files.
- **Staged** compares the staging area to the latest commit.
- **Branch** compares the working tree to the merge base with the selected branch.
- **Steps** group captures by pauses between edits. Use the gap slider to regroup, the camera button to capture now, or **Approve** to mark a step reviewed.

Use the **+** next to a changed line to comment. Drag from it to pick a range, or use the file header to leave a file comment. The **Review** panel collects comments and lets you copy them as Markdown. Search with **⌘F** and open settings with **⌘,**.

On Linux, use **Ctrl** instead of **⌘**.

| Shortcut | Action |
| --- | --- |
| `n` / `p` | Next or previous file |
| `1` / `2` / `3` / `4` | Uncommitted, staged, branch, or latest step |
| `[` / `]` | Previous or next step |
| `a` | Approve or undo approval |
| `⌘↵` | Save a comment |
| `⌘⇧C` | Copy the review |

For a named capture, write a label to EasyDiff's checkpoint file in the current repository:

```sh
checkpoint="$(git rev-parse --git-dir)/easydiff/checkpoint"
mkdir -p "$(dirname "$checkpoint")"
printf '%s\n' 'Ready to review' > "$checkpoint"
```

On macOS, use the microphone button in a comment box for on-device dictation. On first use, allow microphone and speech recognition permissions. If your language has no on-device model, you can type your comment.

EasyDiff shows unified diffs. Large or binary files may show a placeholder.

## Large repositories on Linux

Linux limits how many folders a program can watch. If changes stop appearing on their own in a very large repository, raise the limit:

```sh
echo fs.inotify.max_user_watches=1048576 | sudo tee /etc/sysctl.d/60-easydiff.conf
sudo sysctl --system
```

Then restart EasyDiff.
