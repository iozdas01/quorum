import { newId, logger } from './utils.js';

// ---------------------------------------------------------------------------
// Nudge type — internally produced; no schema validation needed
// ---------------------------------------------------------------------------

export interface Nudge {
  id: string;
  timestamp: string;
  kind: 'timer_floor';
  message: string;
}

// ---------------------------------------------------------------------------
// NudgeScheduler interface
// ---------------------------------------------------------------------------

export interface NudgeScheduler {
  start(sessionId: string): void;
  pending(sessionId: string): Nudge[];
  drain(sessionId: string): Nudge[];
  stop(sessionId: string): void;
}

const FIVE_MINUTES_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// createNudgeScheduler
// ---------------------------------------------------------------------------

export function createNudgeScheduler(): NudgeScheduler {
  // In-memory queue: sessionId → Nudge[]
  const queues = new Map<string, Nudge[]>();
  // Active timer handles per session
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  function queue(sessionId: string): Nudge[] {
    let q = queues.get(sessionId);
    if (!q) {
      q = [];
      queues.set(sessionId, q);
    }
    return q;
  }

  function emit(sessionId: string, nudge: Nudge): void {
    queue(sessionId).push(nudge);
    logger.info('nudge emitted', { sessionId, kind: nudge.kind });
  }

  function scheduleTimer(sessionId: string): void {
    const handle = setTimeout(() => {
      emit(sessionId, {
        id: newId('nudge'),
        timestamp: new Date().toISOString(),
        kind: 'timer_floor',
        message: '5-minute checkpoint — quick scan of the panels.',
      });
      // Self-resetting: schedule the next 5-minute floor
      scheduleTimer(sessionId);
    }, FIVE_MINUTES_MS);

    timers.set(sessionId, handle);
  }

  return {
    start(sessionId: string): void {
      // Clear any existing timer before starting a fresh one
      const existing = timers.get(sessionId);
      if (existing !== undefined) {
        clearTimeout(existing);
        timers.delete(sessionId);
      }
      scheduleTimer(sessionId);
    },

    pending(sessionId: string): Nudge[] {
      return [...queue(sessionId)];
    },

    drain(sessionId: string): Nudge[] {
      const q = queue(sessionId);
      const drained = [...q];
      queues.set(sessionId, []);
      return drained;
    },

    stop(sessionId: string): void {
      const handle = timers.get(sessionId);
      if (handle !== undefined) {
        clearTimeout(handle);
        timers.delete(sessionId);
      }
    },
  };
}
