# T3 Code thread cleanup

Run the tool directly on each Mac you want to clean. It defaults to a dry run.

```sh
t3code-thread-cleanup
t3code-thread-cleanup --apply --restart-desktop
```

Use `--days N` to change the seven-day inactivity cutoff. With `--restart-desktop`, the tool restarts ChatGPT Desktop only if it is already open. Omit the flag to skip the restart.

The tool deletes inactive threads through the local T3 Code server. It then checks which Codex sessions the surviving T3 Code threads reference and runs `codex delete` for unreferenced sessions created by T3 Code. It backs up stale local Codex sidebar entries under `~/.codex/sqlite/` before removing them. Sidebar entries cached for a different Mac are left alone. Worktree cleanup follows the local T3 Code settings. The dry run includes pinned threads if they are old enough. Standalone Codex sessions and regular ChatGPT history are outside the cleanup.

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
