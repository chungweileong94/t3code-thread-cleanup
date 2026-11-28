# T3 Code thread cleanup

Run the tool directly on each Mac you want to clean. It defaults to a dry run.

```sh
t3code-thread-cleanup
t3code-thread-cleanup --apply --restart-desktop
```

Use `--days N` to change the seven-day inactivity cutoff. With `--restart-desktop`, the tool restarts ChatGPT Desktop only if it is already open. Omit the flag to skip the restart.

Cleanup requires T3 Code to mark a thread as settled, its last update to precede the inactivity cutoff, and all its runs to be inactive. Cleanup also keeps ancestors of retained threads. The tool rechecks eligibility immediately before requesting each deletion from the local T3 Code server. Worktree cleanup follows the local T3 Code settings.

Codex cleanup covers T3 Code sessions referenced by confirmed thread deletions and their descendant sessions. Surviving threads protect their referenced sessions and descendants. The tool backs up matching stale local sidebar entries under `~/.codex/sqlite/` before removing them. Sessions and sidebar entries with no link to a selected thread are preserved.

## Installation

Requires macOS, Node.js 24.12 or later, a running T3 Code server, and the Codex CLI. The TypeScript file uses Node.js's built-in SQLite and WebSocket support. It uses the standard `~/.t3` and `~/.codex` locations.

Clone the repository on each Mac. The symlink makes the command available when `~/.local/bin` is on your PATH.

```sh
mkdir -p ~/Developer
git clone https://github.com/chungweileong94/t3code-thread-cleanup.git ~/Developer/t3code-thread-cleanup
mkdir -p ~/.local/bin
ln -s ~/Developer/t3code-thread-cleanup/cleanup.mts ~/.local/bin/t3code-thread-cleanup
```

You can also run `node ~/Developer/t3code-thread-cleanup/cleanup.mts` directly. To update, run `git -C ~/Developer/t3code-thread-cleanup pull --ff-only`.

The T3 Code local WebSocket protocol and the Codex Desktop SQLite schema can change across releases. Run a dry run after updating either app.
