/** `fn` over `items` with at most `limit` calls running at once, results in
 * input order. A limit below 1, or not a number, counts as 1. Without
 * `onError` the first call that throws rejects the whole run. The other workers
 * are not cancelled and go on through the rest of the items. With `onError` a
 * failed call is handed to it, its result stays `undefined` and the run goes
 * on. An `onError` that throws rejects the run. */
export function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]>;
export function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  options: { onError: (error: unknown, item: T) => void },
): Promise<(R | undefined)[]>;
export async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  options?: { onError: (error: unknown, item: T) => void },
): Promise<(R | undefined)[]> {
  const results: (R | undefined)[] = Array.from({
    length: items.length,
  });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = await fn(items[index]!, index);
      } catch (error) {
        if (!options) throw error;
        options.onError(error, items[index]!);
      }
    }
  };
  const workers = Math.min(Math.max(1, Math.floor(limit) || 1), items.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}
