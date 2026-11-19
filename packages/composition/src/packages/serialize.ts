/**
 * Minimal serial queue shared by the package state store and the operator
 * lifecycle. Tasks run one at a time in submission order; a failed task does
 * not block later tasks.
 */

export interface SerialQueue {
  serialize<T>(task: () => Promise<T>): Promise<T>;
}

export function createSerialQueue(): SerialQueue {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    serialize<T>(task: () => Promise<T>): Promise<T> {
      const next = queue.then(task, task);
      queue = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    },
  };
}
