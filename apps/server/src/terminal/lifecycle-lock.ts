const locks = new Map<string, Promise<void>>();

/** Serialize session creation/attachment with explicit terminal lifecycle actions. */
export async function withTerminalLifecycleLock<T>(
  projectId: string,
  terminalId: string,
  action: () => Promise<T>,
): Promise<T> {
  const key = `${projectId}:${terminalId}`;
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  locks.set(key, current);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (locks.get(key) === current) locks.delete(key);
  }
}
