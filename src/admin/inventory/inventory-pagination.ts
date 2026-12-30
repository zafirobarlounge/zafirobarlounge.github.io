import { useEffect, useState } from 'react';
import type { InventoryCursor, InventoryCursorPage } from './inventory.domain';

type PageLoader<Row> = (cursor: InventoryCursor | null) => Promise<InventoryCursorPage<Row>>;

export async function loadFilteredInventoryPage<Row>(
  loadPage: PageLoader<Row>,
  cursor: InventoryCursor | null,
  cursorFor: (row: Row) => InventoryCursor,
  matches: (row: Row) => boolean,
  pageSize: number,
  isCurrent: () => boolean,
  beforeRange?: (row: Row) => boolean,
): Promise<InventoryCursorPage<Row>> {
  const rows: Row[] = [];
  let nextCursor = cursor;
  while (isCurrent()) {
    const result = await loadPage(nextCursor);
    if (!isCurrent()) break;
    for (const row of result.rows) {
      if (beforeRange?.(row)) return { rows, has_more: false };
      if (!matches(row)) continue;
      if (rows.length === pageSize) return { rows, has_more: true };
      rows.push(row);
    }
    const last = result.rows[result.rows.length - 1];
    if (!last || !result.has_more) break;
    nextCursor = cursorFor(last);
  }
  return { rows, has_more: false };
}

export function useInventoryPages<Row>(
  queryKey: string,
  version: number,
  loadPage: (cursor: InventoryCursor | null, isCurrent: () => boolean) => Promise<InventoryCursorPage<Row>>,
  cursorFor: (row: Row) => InventoryCursor,
  enabled = true,
) {
  const [navigation, setNavigation] = useState({ queryKey, page: 0, cursors: [null] as Array<InventoryCursor | null> });
  const firstPage = { queryKey, page: 0, cursors: [null] };
  if (navigation.queryKey !== queryKey) setNavigation(firstPage);
  const { page, cursors } = navigation.queryKey === queryKey ? navigation : firstPage;
  const cursor = cursors[page];
  const [result, setResult] = useState<{
    queryKey: string;
    cursor: InventoryCursor | null;
    version: number;
    data?: InventoryCursorPage<Row>;
    error?: string;
  } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void loadPage(cursor, () => active).then((data) => {
        if (active) setResult({ queryKey, cursor, version, data });
      }).catch((reason: unknown) => {
        if (active) setResult({ queryKey, cursor, version, error: reason instanceof Error ? reason.message : 'No se pudieron cargar los resultados.' });
      });
    }, 180);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [cursor, enabled, loadPage, queryKey, version]);

  const matching = result?.queryKey === queryKey && result.cursor === cursor ? result : null;
  const rows = matching?.data?.rows ?? [];
  const loading = enabled && matching?.version !== version;
  const previous = () => setNavigation({ queryKey, cursors, page: Math.max(page - 1, 0) });
  const next = () => {
    const last = rows[rows.length - 1];
    if (!last) return;
    setNavigation({ queryKey, cursors: [...cursors.slice(0, page + 1), cursorFor(last)], page: page + 1 });
  };
  const reset = () => setNavigation(firstPage);
  return { rows, page, loading, hasMore: matching?.data?.has_more ?? false, error: matching?.error, previous, next, reset };
}
