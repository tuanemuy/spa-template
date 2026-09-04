/**
 * Runs tasks one at a time in submission order. A task's rejection is
 * delivered to its own caller and does not stall the queue.
 */
export type SerialQueue = Readonly<{
  run<T>(task: () => Promise<T>): Promise<T>;
}>;

export function createSerialQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run: (task) => {
      const next = tail.then(task, task);
      tail = next.catch(() => {});
      return next;
    },
  };
}
