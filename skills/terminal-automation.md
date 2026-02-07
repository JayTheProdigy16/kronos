---
name: Terminal Automation
description: Tips for background processes, polling, and Claude Code orchestration
triggers: background, process, automation, claude code, long running, poll
---
When running long tasks:

1. Use `background: true` for commands that take more than 30 seconds
2. Poll with `check_process` using the `wait` parameter to avoid extra sleep commands
3. For Claude Code tasks: start as background, poll with `wait: 20` until status is "done"
4. Use `list_processes` to see all running processes before starting new ones
5. Use `send_input` for interactive processes that need stdin
6. Auto-background with `yield_timeout` for uncertain-duration commands
