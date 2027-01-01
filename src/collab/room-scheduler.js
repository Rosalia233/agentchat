// The server may close and listen again while discovery is still pending.
// Give every listening period its own identity. Never abort an active run here.
export function createRoomScheduler({
  getRooms, isBusy, discover, launch, save, startup = [], timers = globalThis, now = Date.now,
}) {
  let current = null;
  // Tasks that already ran must not replay on rebind. Unstarted tasks are rearmed.
  const pending = new Set(startup);
  const ready = (room, due, time) => due && due.enabled !== false &&
    Number(due.nextRunAt) > 0 && time >= Number(due.nextRunAt) &&
    !isBusy(room) && room.members?.some(m => m && m.enabled !== false);

  async function tick(period) {
    if (period !== current || period.running) return;
    period.running = true;
    try {
      const time = now();
      for (const room of getRooms()) {
        if (current !== period) break;
        if (!Array.isArray(room?.schedules)) continue;
        try {
          const due = room.schedules.find(s => ready(room, s, time));
          if (!due) continue;
          await discover(room);
          if (current !== period) break;
          if (!getRooms().includes(room) || !room.schedules?.includes(due) || !ready(room, due, time)) continue;
          // A busy workspace or a stopped listener must not consume the due time.
          if (!launch(room, due, time)) continue;
          due.lastRunAt = time;
          due.nextRunAt = time + Math.max(5, Number(due.intervalMinutes) || 60) * 60000;
          save();
        } catch {
          // Keep the task due for a later sweep. Don't log user prompts or credentials.
          console.warn('[collab] scheduled room check failed');
        }
      }
    } finally {
      period.running = false;
    }
  }

  function start() {
    if (current) return;
    const period = { running: false, timeouts: new Set() };
    period.timer = timers.setInterval(() => tick(period).catch(() => {
      console.warn('[collab] schedule sweep failed');
    }), 30_000);
    current = period;
    for (const task of pending) {
      const timer = timers.setTimeout(async () => {
        if (period !== current || !pending.delete(task)) return;
        period.timeouts.delete(timer);
        try { await task.run(); }
        catch { console.warn('[collab] background startup task failed'); }
      }, task.delay);
      period.timeouts.add(timer);
      timer.unref?.();
    }
    period.timer.unref?.();
  }

  function stop() {
    if (!current) return;
    timers.clearInterval(current.timer);
    for (const timer of current.timeouts) timers.clearTimeout(timer);
    current = null;
  }
  return { start, stop };
}
