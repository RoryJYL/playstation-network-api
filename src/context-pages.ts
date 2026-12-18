type Page<T> = {
  items: T[];
  totalItemCount?: number;
  nextOffset?: number;
};

// Played games and trophies expose totals. The grants API only exposes
// a start index and page size. Offsets count raw rows, including duplicates.
export async function allPages<T>(
  limit: number,
  read: (offset: number, limit: number) => Promise<Page<T>>,
  id: (item: T) => string,
) {
  const result = new Map<string, T>();
  let offset = 0;
  for (;;) {
    const { items, totalItemCount, nextOffset } = await read(offset, limit);
    const before = result.size;
    for (const item of items) {
      const key = id(item);
      if (!result.has(key)) result.set(key, item);
    }
    const end = offset + items.length;
    const done =
      totalItemCount == null
        ? items.length < limit && nextOffset == null
        : end >= totalItemCount;
    if (done) return [...result.values()];
    const next = nextOffset ?? end;
    if (next <= offset || result.size === before)
      throw Error("Incomplete PSN pagination");
    offset = next;
  }
}
