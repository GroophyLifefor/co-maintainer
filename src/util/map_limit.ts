/** `fn` over `items` with at most `limit` calls running at once, results in
 * input order. A limit below 1 counts as 1. The first call that throws rejects
 * the whole run. The other workers are not cancelled and go on through the rest
 * of the items. A caller that wants to go on past a failure catches it in
 * `fn`. */
export async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!, index);
    }
  };
  const workers = Math.min(Math.max(1, Math.floor(limit) || 1), items.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}
