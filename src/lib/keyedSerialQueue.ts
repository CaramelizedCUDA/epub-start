// Runs async work for the same key in call order. Different keys stay independent,
// and a rejected task never blocks the next task queued for that key.
export type KeyedSerialQueue = <T>(key: string, task: () => Promise<T>) => Promise<T>;

export function createKeyedSerialQueue(): KeyedSerialQueue {
  const tails = new Map<string, Promise<void>>();

  return <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const previous = tails.get(key);
    const start = (): Promise<T> => {
      try {
        return task();
      } catch (error) {
        return Promise.reject(error);
      }
    };
    const result = previous ? previous.then(start) : start();
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  };
}
