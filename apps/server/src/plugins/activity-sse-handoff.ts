import type { SseEvent } from '@workdeck/shared';

interface ReplaySnapshot {
  events: SseEvent[];
  latestId: number;
}

interface ReplayHandoffOptions {
  subscribe(listener: (event: SseEvent) => void): () => void;
  snapshot(): ReplaySnapshot;
  lastEventId: string | undefined;
  emit(event: SseEvent): void;
  resyncEvent(): SseEvent;
}

/**
 * Subscribes before taking the replay snapshot. Events published while the
 * snapshot is replayed are buffered, then emitted once after the snapshot.
 */
export function startReplayHandoff(options: ReplayHandoffOptions): () => void {
  const buffered: SseEvent[] = [];
  let replaying = true;
  const unsubscribe = options.subscribe((event) => {
    if (replaying) buffered.push(event);
    else options.emit(event);
  });

  const snapshot = options.snapshot();
  let replay: SseEvent[] = [];
  let resyncRequired = false;
  if (options.lastEventId !== undefined) {
    const lastId = /^\d+$/.test(options.lastEventId) ? Number(options.lastEventId) : NaN;
    if (!Number.isSafeInteger(lastId)) resyncRequired = true;
    else if (
      lastId > snapshot.latestId ||
      (snapshot.events.length > 0 && lastId < Number(snapshot.events[0]!.id) - 1) ||
      (snapshot.events.length === 0 && lastId !== snapshot.latestId)
    ) {
      resyncRequired = true;
    } else {
      replay = snapshot.events.filter((event) => Number(event.id) > lastId);
    }
  }

  const emitted = new Set<string>();
  const writeOnce = (event: SseEvent): void => {
    if (emitted.has(event.id)) return;
    emitted.add(event.id);
    options.emit(event);
  };
  replay.forEach(writeOnce);

  // In a resync response, preserve all events published after the snapshot
  // before assigning the resync cursor, so IDs remain in server order.
  for (const event of buffered) {
    if (Number(event.id) > snapshot.latestId) writeOnce(event);
  }
  if (resyncRequired) writeOnce(options.resyncEvent());
  replaying = false;
  return unsubscribe;
}
