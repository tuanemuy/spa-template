// Serialises write paths per `Database` handle within one process.
//
// The embedded libSQL driver executes statements synchronously. An
// interactive transaction holds SQLite's write lock across `await`s, and a
// second writer on the same thread spins inside the driver's busy handler —
// blocking the event loop the first writer needs in order to commit — until
// the busy timeout expires as `SQLITE_BUSY`. Queueing writers here keeps
// in-process contention out of the driver; the busy timeout remains the
// guard against other processes.
const tails = new WeakMap<object, Promise<void>>();

export function withWriteLock<T>(
  key: object,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  tails.set(
    key,
    previous.then(() => held),
  );
  return previous.then(fn).finally(() => release());
}
