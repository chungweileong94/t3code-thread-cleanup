# T3 Code thread cleanup

Run the tool directly on each Mac you want to clean. It defaults to a dry run.

```sh
t3code-thread-cleanup
t3code-thread-cleanup --apply --restart-desktop
```

Use `--days N` to change the seven-day inactivity cutoff. With `--restart-desktop`, the tool restarts ChatGPT Desktop only if it is already open and cleanup removed something. Omit the flag to skip the restart.

A thread must be explicitly settled, older than the cutoff, and have no unfinished runs. Both snooze fields must be cleared. A past snooze deadline alone does not qualify a thread. Missing snooze fields, conflicting settlement markers and unknown run states prevent deletion. **Pinned threads are excluded.** Cleanup requires an explicit null value for `pinnedAt`. A missing pin field also prevents deletion. Cleanup preserves ancestors of retained threads. Worktree cleanup follows the local T3 Code settings.

The tool rechecks these conditions and the thread's update timestamp immediately before each delete request. T3 Code cannot enforce these conditions atomically. A change after the final check can still race with deletion.

Codex cleanup covers T3 Code sessions referenced by confirmed thread deletions and their descendant sessions. Surviving threads protect their referenced sessions and descendants. The tool removes matching stale local sidebar entries without creating a backup. Sessions and sidebar entries with no link to a selected thread are preserved.

If cleanup is interrupted, run a dry run to inspect pending work, then rerun with `--apply`. The tool records only thread and session IDs and update timestamps in `~/.t3/userdata/thread-cleanup-*.json`. It resumes Codex cleanup only after confirming T3 marked the thread deleted. It skips changed sessions and sessions referenced by surviving threads. Successful verification clears the processed records.

## Installation

Requires macOS, Node.js 24.12 or later, a running T3 Code server, the T3 Code CLI (`t3`), and the Codex CLI (`codex`). The TypeScript file uses Node.js's built-in SQLite and WebSocket support. It uses the standard `~/.t3` and `~/.codex` locations.

Clone the repository on each Mac. The symlink makes the command available when `~/.local/bin` is on your PATH.

```sh
mkdir -p ~/Developer
git clone https://github.com/chungweileong94/t3code-thread-cleanup.git ~/Developer/t3code-thread-cleanup
mkdir -p ~/.local/bin
ln -s ~/Developer/t3code-thread-cleanup/cleanup.mts ~/.local/bin/t3code-thread-cleanup
```

You can also run `node ~/Developer/t3code-thread-cleanup/cleanup.mts` directly. To update, run `git -C ~/Developer/t3code-thread-cleanup pull --ff-only`.

The T3 Code local WebSocket protocol and the Codex Desktop SQLite schema can change across releases. Run a dry run after updating either app.

## Tests

Run `node --test cleanup.test.mjs`. The tests use temporary SQLite databases and simulate the T3 Code server, Codex CLI and desktop restart.
