---
name: Scheduling
description: Guide for scheduling tasks, reminders, and recurring jobs
triggers: schedule, remind, cron, timer, alarm, recurring, every, later, minutes
---
When scheduling tasks:

1. For reminders: use `schedule_type: "at"` with `schedule: "in X minutes"` and `delete_after_run: true`
2. For recurring checks: use `schedule_type: "every"` with intervals like "5m", "1h", "1d"
3. For precise schedules: use `schedule_type: "cron"` with standard cron expressions
4. Always set `action_type: "message"` for reminders and notifications
5. Use `action_type: "command"` only for automated monitoring (e.g., disk space checks)
6. Use `list_schedules` to show all active schedules
7. Use `delete_schedule` with the ID to remove a schedule

Common cron patterns:
- `*/5 * * * *` = every 5 minutes
- `0 */2 * * *` = every 2 hours
- `0 9 * * 1-5` = weekdays at 9 AM
- `0 0 * * *` = daily at midnight
