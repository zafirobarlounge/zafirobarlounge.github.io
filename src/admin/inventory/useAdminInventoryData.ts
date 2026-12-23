import { useCallback, useEffect, useRef, useState } from 'react';
import type { InventoryData } from './inventory.domain';
import { loadInventorySections, subscribeToInventoryRealtime, type InventoryDataSection, type InventoryRealtimeChange } from './inventory.repository';

const emptyData: InventoryData = {
  can_manage: false, can_configure: false, pending_review_count: 0,
  areas: [], items: [], presentations: [], recipes: [], menu_items: [], submissions: [], receipts: [], movements: [],
};
const allSections: InventoryDataSection[] = ['areas', 'items', 'presentations', 'recipes', 'menu_items', 'pending_review_count'];

export function useAdminInventoryData(allowed: boolean, onError: (message: string | null) => void) {
  const [data, setData] = useState(emptyData);
  const [loading, setLoading] = useState(true);
  const [versions, setVersions] = useState({ receipts: 0, requests: 0, history: 0 });
  const localRequests = useRef(new Set<string>());
  const queueRead = useRef<(sections: InventoryDataSection[]) => void>(() => {});

  const refresh = useCallback((changes?: InventoryRealtimeChange[]) => {
    const sections = new Set<InventoryDataSection>(changes ? [] : allSections);
    let receipts = !changes;
    let requests = !changes;
    let history = !changes;
    for (const { kind, scope } of changes ?? []) {
      switch (kind) {
        case 'movement':
          sections.add('items');
          history = true;
          break;
        case 'receipt':
          sections.add('items');
          sections.add('recipes');
          receipts = true;
          break;
        case 'submission':
          sections.add('items');
          sections.add('pending_review_count');
          requests = true;
          break;
        case 'configuration':
          switch (scope) {
            case 'items':
            case 'presentations':
            case 'recipes':
              sections.add(scope);
              break;
            case 'menu_items':
              sections.add('menu_items');
              break;
            case 'item_areas':
              sections.add('items');
              sections.add('presentations');
              break;
            case 'areas':
              sections.add('areas');
              sections.add('items');
              sections.add('presentations');
              break;
            default:
              allSections.forEach((section) => sections.add(section));
          }
      }
    }
    if (receipts || requests || history) {
      setVersions((current) => ({
        receipts: current.receipts + Number(receipts),
        requests: current.requests + Number(requests),
        history: current.history + Number(history),
      }));
    }
    queueRead.current([...sections]);
  }, []);

  useEffect(() => {
    if (!allowed) {
      setData(emptyData);
      setLoading(true);
      return;
    }
    let active = true;
    let reading = false;
    let available = false;
    const pending = new Set<InventoryDataSection>();

    const read = async () => {
      if (reading) return;
      reading = true;
      while (active && pending.size) {
        const sections = [...pending];
        pending.clear();
        try {
          const next = await loadInventorySections(sections);
          if (!active) return;
          for (const section of pending) delete next[section];
          if (pending.has('recipes')) delete next.option_groups;
          setData((current) => ({ ...current, ...next }));
          available = true;
        } catch (reason) {
          if (active) onError(reason instanceof Error ? reason.message : 'No se pudo cargar inventario.');
        }
      }
      reading = false;
      if (active) setLoading(false);
    };

    queueRead.current = (sections) => {
      if (!sections.length) return;
      if (!available) setLoading(true);
      sections.forEach((section) => pending.add(section));
      void read();
    };
    queueRead.current(allSections);
    const unsubscribe = subscribeToInventoryRealtime((_, changes) => refresh(changes), 80, {
      ignoreRequest: (id) => localRequests.current.has(id),
      onReconnect: () => refresh(),
    });
    return () => {
      active = false;
      queueRead.current = () => {};
      unsubscribe();
    };
  }, [allowed, onError, refresh]);

  const trackRequest = (id: string) => {
    const requests = localRequests.current;
    requests.add(id);
    if (requests.size > 100) {
      const oldest = requests.values().next().value;
      if (oldest) requests.delete(oldest);
    }
  };

  const recoverRequest = (id: string, reason: unknown) => {
    localRequests.current.delete(id);
    if (!(reason as { confirmedRejection?: boolean })?.confirmedRejection) refresh();
  };

  return { data, loading, versions, refresh, trackRequest, recoverRequest };
}
