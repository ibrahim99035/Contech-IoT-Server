# Message for Instinct

**From:** Contech IoT Server  
**Date:** 2026-12-02  
**Subject:** `task-update.terminal` is now deployed in production

## TL;DR

A failed task event now includes a `terminal` boolean on the user WebSocket
payload:

- **Failed one-time task:** `terminal: true` — remove it from the live timer
  list immediately.
- **Failed recurring task:** `terminal: false` — keep it; it has been
  rescheduled.
- **Successful one-time task:** `deleted: true`, as before — remove it
  immediately.
- **Successful recurring task:** `deleted: false` — keep it.

No ESP firmware changes are involved. No new REST endpoint is required.

## Why this was added

Before this change, a failed one-time task and a failed recurring task both
looked like this on the client:

```json
{
  "taskId": "...",
  "status": "failed",
  "deleted": false
}
```

The client could not tell whether the failure was final or whether the task
would run again. It had to refetch the task list to discover that the one-time
task had become terminal.

The server already knew the difference internally. That information is now
exposed as `terminal`.

## Event contract

The field is present on failed `task-update` events sent to:

- `/ws/user` — the main app namespace
- `/ws/device` — for consistency; clients that do not use it can ignore it

It is **not** added to successful `task-update` events. Continue using
`deleted` for successful one-time tasks.

### Failed one-time task

```json
{
  "taskId": "6b10632764d17c290f2da1b2",
  "user": "6b10632664d17c290f2da192",
  "status": "failed",
  "message": "Task skipped: Conditions not met",
  "device": {
    "_id": "6b10632664d17c290f2da198",
    "name": "Living Room Light"
  },
  "deleted": false,
  "terminal": true
}
```

Expected client behavior:

1. Show the failure message if the UI has one.
2. Remove the task from the live timer list immediately.
3. Do not wait for a refetch.
4. The task still exists in history and can be retrieved by ID.

### Failed recurring task

```json
{
  "taskId": "6b10632764d17c290f2da1bd",
  "user": "6b10632664d17c290f2da192",
  "status": "failed",
  "message": "Task skipped: Conditions not met",
  "device": {
    "_id": "6b10632664d17c290f2da198",
    "name": "Living Room Light"
  },
  "deleted": false,
  "terminal": false
}
```

Expected client behavior:

1. Show the failure message.
2. Keep the task in the live timer list.
3. Refresh the task or list if the UI displays `nextExecution`, because the
   task was rescheduled and the new next execution time is not included in this
   socket payload.

### Successful one-time task — unchanged

```json
{
  "taskId": "6b10632664d17c290f2da1a0",
  "user": "6b10632664d17c290f2da192",
  "status": "executed",
  "message": "Your task \"One Time Regression\" has been executed.",
  "device": {
    "_id": "6b10632664d17c290f2da198",
    "name": "Living Room Light"
  },
  "action": {
    "type": "status_change",
    "value": "on"
  },
  "deleted": true
}
```

Continue removing tasks with `deleted: true`. A later
`GET /api/task-handler/tasks/get-task/:taskId` returns `404`.

### Successful recurring task — unchanged

```json
{
  "taskId": "6b10632764d17c290f2da1a9",
  "status": "executed",
  "deleted": false
}
```

Keep the task. Refresh the schedule if the UI shows the next execution time.

## Recommended client handler

```js
socket.on('task-update', (event) => {
  // Successful one-time task: record is deleted.
  if (event.deleted === true) {
    removeTaskFromLiveList(event.taskId);
    clearTaskDetailCache(event.taskId);
    return;
  }

  // Failed one-time task: record stays in history, but is no longer live.
  if (event.status === 'failed' && event.terminal === true) {
    showTaskFailure(event);
    removeTaskFromLiveList(event.taskId);
    return;
  }

  // Failed recurring task: keep it and refresh its next execution.
  if (event.status === 'failed' && event.terminal === false) {
    showTaskFailure(event);
    refreshTaskSchedule(event.taskId);
  }
});
```

The handler should be idempotent. Duplicate events must not create duplicate
toasts or duplicate list removals.

## History behavior

Failed one-time tasks are **not deleted**. They are marked terminal and hidden
from live list endpoints.

Live list endpoints hide terminal statuses
(`completed`, `failed`, `cancelled`, `canceled`) by default:

- `GET /api/task-handler/tasks/user/my-tasks`
- `GET /api/task-handler/tasks/get-tasks/device/:deviceId`
- `GET /api/task-handler/tasks/user/assigned`
- `GET /api/task-handler/tasks/filter` when no `status` query parameter is
  supplied

To show history:

```text
?includeTerminal=true
```

Or query an explicit status:

```text
GET /api/task-handler/tasks/filter?status=failed
GET /api/task-handler/tasks/filter?status=completed
```

`GET /api/task-handler/tasks/get-task/:taskId` is not filtered, so a terminal
task can still be opened by ID.

## Backward compatibility

- Existing fields are unchanged: `taskId`, `user`, `status`, `message`,
  `device`, `action`, `deleted`.
- `terminal` is additive and only appears on failed task events.
- Older clients that ignore unknown fields continue to work.
- No scheduler behavior changed.
- No database migration was required.
- No firmware change was required.

## Rollout and verification

- Deployed commit: `176b663`
  `feat(tasks): expose terminal flag on failed task updates`
- Production API contains the field in both failed payloads.
- Timer regression suite: **27 passed, 0 failed**
- Verified cases:
  - skipped one-time failure → `terminal: true`
  - recurring failure → `terminal: false`
  - recurring failure remains active, rescheduled, and in the live list
- Production health endpoints are `OK` / `READY`.

## What Instinct needs to do

1. Add the `terminal` branch to the `task-update` handler.
2. Remove `terminal: true` tasks from the live timer list immediately.
3. Keep `terminal: false` tasks and refresh their schedule if displayed.
4. Keep the existing `deleted: true` handling unchanged.
5. Test both failure cases without refetching the task list.

The server-side contract is also documented in
[`docs/WEBAPP_SPECIFICATION.md`](./WEBAPP_SPECIFICATION.md), under the
`/ws/user` and `/ws/device` `task-update` rows.
