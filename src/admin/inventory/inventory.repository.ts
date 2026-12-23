import { getSupabaseClient } from '../../integrations/supabase/client';
import type { RealtimeChannel, RealtimePostgresChangesPayload } from '@supabase/supabase-js';
import type { InventoryArea, InventoryCursor, InventoryCursorPage, InventoryData, InventoryMenuAlert, InventoryMovement, InventoryReceipt, InventorySubmission, InventorySubmissionKind, InventorySubmissionReceiptApplication, InventoryUsageType, PosInventoryArea } from './inventory.domain';
import type { InventoryConfiguration, InventoryImportPayload } from './inventory-import';

export type InventoryRealtimeEventKind = 'movement' | 'submission' | 'receipt' | 'configuration';
export type InventoryDataSection = 'areas' | 'items' | 'presentations' | 'recipes' | 'menu_items' | 'pending_review_count';
export type InventoryRealtimeChange = { kind: InventoryRealtimeEventKind; scope: string };
let inventoryRealtimeChannelSequence = 0;

export function subscribeToInventoryRealtime(
  onChange: (eventKinds: InventoryRealtimeEventKind[], changes: InventoryRealtimeChange[]) => void,
  debounceMs = 80,
  options?: { ignoreRequest: (id: string) => boolean; onReconnect: () => void },
) {
  const supabase = getSupabaseClient();
  const channel: RealtimeChannel = supabase.channel(`zafiro-inventory-live-${++inventoryRealtimeChannelSequence}`);
  const pendingChanges = new Map<string, InventoryRealtimeChange>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let active = true;
  let connectedOnce = false;

  const flush = () => {
    timer = null;
    if (!active || pendingChanges.size === 0) return;
    const changes = [...pendingChanges.values()];
    pendingChanges.clear();
    onChange([...new Set(changes.map(({ kind }) => kind))], changes);
  };

  channel
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'inventory_realtime_events' },
      (payload: RealtimePostgresChangesPayload<Record<string, unknown>>) => {
        if (!active) return;
        const event = payload.new as Record<string, unknown>;
        if (typeof event.request_id === 'string' && options?.ignoreRequest(event.request_id)) return;
        const kind = event.event_kind;
        if (kind === 'movement' || kind === 'submission' || kind === 'receipt' || kind === 'configuration') {
          const scope = typeof event.change_scope === 'string' ? event.change_scope : '';
          pendingChanges.set(`${kind}:${scope}`, { kind, scope });
          if (timer == null) timer = setTimeout(flush, debounceMs);
        }
      })
    .subscribe((status) => {
      if (!active || status !== 'SUBSCRIBED') return;
      if (connectedOnce) options?.onReconnect();
      connectedOnce = true;
    });

  return () => {
    if (!active) return;
    active = false;
    if (timer != null) clearTimeout(timer);
    pendingChanges.clear();
    void supabase.removeChannel(channel);
  };
}

export async function loadInventory(usageType: InventoryUsageType | null = null, area: InventoryArea | null = null): Promise<InventoryData> {
  const { data, error } = await getSupabaseClient().rpc('inventory_read' as never, { requested_usage_type: usageType, requested_area: area } as never);
  if (error) throw new Error(`No se pudo cargar inventario: ${error.message}. Verifica que la migración 015 esté aplicada en QA.`);
  return data as unknown as InventoryData;
}

export async function loadInventorySections(sections: InventoryDataSection[]) {
  const { data, error } = await getSupabaseClient().rpc('inventory_read' as never, {
    requested_usage_type: null,
    requested_area: null,
    requested_sections: sections,
  } as never);
  if (error) throw new Error(`No se pudo cargar inventario: ${error.message}`);
  return data as Partial<InventoryData>;
}

export async function loadInventoryRecentSubmissions(area: PosInventoryArea): Promise<InventorySubmission[]> {
  const { data, error } = await getSupabaseClient().rpc('inventory_recent_submissions' as never, { requested_area: area } as never);
  if (error) throw new Error(`No se pudieron cargar los reportes recientes: ${error.message}`);
  return data as unknown as InventorySubmission[];
}

export async function loadInventoryAreaPendingReplenishments(area: PosInventoryArea): Promise<InventorySubmission[]> {
  const rows: InventorySubmission[] = [];
  let cursor: InventoryCursor | null = null;
  do {
    const { data, error } = await getSupabaseClient().rpc('inventory_submissions_page' as never, {
      requested_kind: 'replenishment',
      requested_status: 'pending',
      requested_area: area,
      before_created_at: cursor?.timestamp ?? null,
      before_id: cursor?.id ?? null,
    } as never);
    if (error) throw new Error(`No se pudieron cargar las solicitudes activas: ${error.message}`);
    const page = data as unknown as InventoryCursorPage<InventorySubmission>;
    rows.push(...(page?.rows ?? []));
    const last = page?.rows?.[page.rows.length - 1];
    cursor = page?.has_more && last ? { timestamp: last.created_at, id: last.id } : null;
  } while (cursor);
  return rows;
}

export async function loadInventoryPendingReplenishments(): Promise<InventorySubmission[]> {
  const { data, error } = await getSupabaseClient().rpc('inventory_pending_replenishments' as never);
  if (error) throw new Error(`No se pudieron cargar las solicitudes aprobadas: ${error.message}`);
  return data as unknown as InventorySubmission[];
}

export async function loadInventoryReceiptsPage(cursor: InventoryCursor | null): Promise<InventoryCursorPage<InventoryReceipt>> {
  const { data, error } = await getSupabaseClient().rpc('inventory_receipts_page' as never, { before_received_at: cursor?.timestamp ?? null, before_id: cursor?.id ?? null } as never);
  if (error) throw new Error(`No se pudieron cargar las entradas: ${error.message}`);
  return data as unknown as InventoryCursorPage<InventoryReceipt>;
}

export async function loadInventorySubmissionsPage(kind: InventorySubmissionKind | null, status: string | null, area: InventoryArea | null, cursor: InventoryCursor | null): Promise<InventoryCursorPage<InventorySubmission>> {
  const { data, error } = await getSupabaseClient().rpc('inventory_submissions_page' as never, { requested_kind: kind, requested_status: status, before_created_at: cursor?.timestamp ?? null, before_id: cursor?.id ?? null, requested_area: area } as never);
  if (error) throw new Error(`No se pudieron cargar las solicitudes: ${error.message}`);
  return data as unknown as InventoryCursorPage<InventorySubmission>;
}

export async function loadInventorySubmissionReceiptHistory(submissionLineIds: string[]): Promise<Record<string, InventorySubmissionReceiptApplication[]>> {
  if (!submissionLineIds.length) return {};
  const { data, error } = await getSupabaseClient().rpc('inventory_submission_receipt_history' as never, { requested_submission_line_ids: submissionLineIds } as never);
  if (error) throw new Error(`No se pudo cargar el historial de recepciones: ${error.message}`);
  return (data ?? {}) as Record<string, InventorySubmissionReceiptApplication[]>;
}

export async function loadInventoryMovementsPage(month: string, cursor: InventoryCursor | null): Promise<InventoryCursorPage<InventoryMovement>> {
  const { data, error } = await getSupabaseClient().rpc('inventory_movements_page' as never, { requested_month: `${month}-01`, before_occurred_at: cursor?.timestamp ?? null, before_id: cursor?.id ?? null } as never);
  if (error) throw new Error(`No se pudo cargar el historial: ${error.message}`);
  return data as unknown as InventoryCursorPage<InventoryMovement>;
}

export async function loadInventoryMovementExport(month: string): Promise<InventoryMovement[]> {
  const { data, error } = await getSupabaseClient().rpc('inventory_movements_export' as never, { requested_month: `${month}-01` } as never);
  if (error) throw new Error(`No se pudo exportar el historial: ${error.message}`);
  return data as unknown as InventoryMovement[];
}

export async function loadInventoryMenuAlerts(): Promise<InventoryMenuAlert[]> {
  const { data, error } = await getSupabaseClient().rpc('inventory_menu_alerts' as never);
  if (error) throw new Error(error.message);
  return data as unknown as InventoryMenuAlert[];
}

export async function saveInventoryCommand(requestId: string, payload: Record<string, unknown>) {
  const { data, error } = await getSupabaseClient().rpc('inventory_command' as never, { request_id: requestId, payload } as never);
  if (error) throw Object.assign(new Error(error.message), { confirmedRejection: Boolean(error.code) });
  return data;
}

export async function saveInventoryPurchase(requestId: string, payload: Record<string, unknown>) {
  const { data, error } = await getSupabaseClient().rpc('inventory_purchase_command' as never, { request_id: requestId, payload } as never);
  if (error) throw Object.assign(new Error(error.message), { confirmedRejection: Boolean(error.code) });
  return data as unknown as { purchase_id: string; receipt_id: string; expense_movement_id: string | null; payment_status: 'paid' | 'pending' };
}

export async function writeInventoryWithRealtime<T = unknown>(
  requestId: string,
  operation: 'command' | 'purchase' | 'delete' | 'import',
  payload: Record<string, unknown> | InventoryImportPayload,
  importContext?: { fingerprint: string; expected_preview: InventoryImportServerPreview },
) {
  const { data, error } = await getSupabaseClient().rpc('inventory_write_with_realtime' as never, {
    request_id: requestId, operation, payload, ...importContext,
  } as never);
  if (error) throw Object.assign(new Error(error.message), { confirmedRejection: Boolean(error.code) });
  return data as { result: T; changes: InventoryRealtimeChange[] };
}

export type InventoryImportValue = string | number | boolean | string[] | null;

export interface InventoryImportServerPreview {
  records: {
    kind: 'article' | 'presentation' | 'component' | 'option_group' | 'menu_option' | 'option_component';
    key: string[];
    label: string;
    status: 'new' | 'updated' | 'unchanged';
    fields: { field: string; before: InventoryImportValue; after: InventoryImportValue }[];
  }[];
  initial_count_count: number;
  warnings: string[];
  errors: string[];
}

export async function loadInventoryConfiguration() {
  const { data, error } = await getSupabaseClient().rpc('inventory_export_configuration' as never);
  if (error) throw new Error(`No se pudo exportar el inventario: ${error.message}`);
  return data as unknown as InventoryConfiguration;
}

export async function previewInventoryImport(payload: InventoryImportPayload) {
  const { data, error } = await getSupabaseClient().rpc('inventory_import_preview' as never, { payload } as never);
  if (error) throw new Error(`No se pudo validar la importación: ${error.message}`);
  return data as unknown as InventoryImportServerPreview;
}

export function commitInventoryImport(requestId: string, fingerprint: string, payload: InventoryImportPayload, preview: InventoryImportServerPreview) {
  return writeInventoryWithRealtime<{
    created_articles: number; updated_articles: number;
    created_presentations: number; updated_presentations: number;
    created_menu_associations: number; updated_menu_associations: number;
    created_initial_counts: number;
  }>(requestId, 'import', payload, { fingerprint, expected_preview: preview });
}

export interface PosConsumptionResolutionLine {
  consumption_line_id: string;
  item_id: string;
  item_name: string;
  base_unit: 'unit' | 'gram' | 'milliliter';
  quantity: number;
  already_resolved: number;
}

export async function loadPosConsumptionResolution(itemId: string, voidQuantity = 1) {
  const { data, error } = await getSupabaseClient().rpc('inventory_get_pos_consumption' as never, { item_id: itemId, void_quantity: voidQuantity } as never);
  if (error) throw new Error(error.message);
  return data as unknown as { item_id: string; product_name?: string; void_quantity?: number; lines: PosConsumptionResolutionLine[] };
}

export async function voidProcessedItemWithInventory(requestId: string, payload: Record<string, unknown>) {
  const { data, error } = await getSupabaseClient().rpc('inventory_void_processed_item' as never, { request_id: requestId, payload } as never);
  if (error) throw Object.assign(new Error(error.message), { confirmedRejection: Boolean(error.code) });
  return data;
}

export function downloadInventoryCsv(filename: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}
