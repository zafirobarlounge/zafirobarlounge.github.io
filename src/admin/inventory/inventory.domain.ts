import { recipeOptionCombinations, type RecipeOption, type RecipeOptionGroup, type RecipeSelection } from '../../shared/operations/recipeOptions';
export type InventoryUnit = 'unit' | 'gram' | 'milliliter';
export type InventoryUsageType = 'consumable' | 'operational';
export type InventoryArea = string;
export type PosInventoryArea = 'bar' | 'kitchen';
export type InventorySubmissionKind = 'replenishment' | 'count' | 'damage';
export type InventorySubmissionStatus = 'draft' | 'sent' | 'partially_approved' | 'approved' | 'partially_received' | 'received' | 'rejected';
export type InventoryStockAreaFilter = 'all' | InventoryArea;
export type InventoryStockStatusFilter = 'all' | 'uncounted' | 'low' | 'depleted' | 'in_stock';
export type InventoryStockOrder = 'operational_priority' | 'name_asc' | 'name_desc' | 'balance_asc' | 'balance_desc' | 'cost_asc' | 'cost_desc';

export interface InventoryAreaDefinition {
  id: string;
  code: InventoryArea;
  name: string;
  active: boolean;
  operational: boolean;
  system_protected: boolean;
}

export interface InventoryItem {
  id: string;
  import_code?: string | null;
  name: string;
  active: boolean;
  usage_type: InventoryUsageType;
  base_unit: InventoryUnit;
  precision_scale: number;
  minimum_quantity: number | null;
  target_quantity: number | null;
  tracking_started_at: string | null;
  balance: number | null;
  pending_incoming: number;
  last_unit_cost: number | null;
  average_unit_cost: number | null;
  inventory_value: number | null;
  areas: InventoryArea[];
}

export const inventoryUsageTypeLabels: Record<InventoryUsageType, string> = {
  consumable: 'Consumible',
  operational: 'Operativo',
};

export interface InventoryPresentation {
  id: string;
  item_id: string;
  name: string;
  content_per_package: number;
  content_unit: InventoryUnit;
  active: boolean;
  suggested_package_cost: number | null;
}

export interface InventorySubmissionLine {
  id: string;
  item_id: string;
  item_name: string;
  requested_quantity: number | null;
  observed_quantity: number | null;
  approved_quantity: number | null;
  received_quantity: number;
  reference_balance: number | null;
  reference_at: string | null;
  notes: string;
}

export interface InventoryReplenishmentPresentationSnapshot {
  presentation_id: string;
  presentation_name: string;
  content_per_package: number;
  content_unit: InventoryUnit;
  package_quantity: number;
}

export interface InventorySubmission {
  id: string;
  kind: InventorySubmissionKind;
  area: InventoryArea;
  status: InventorySubmissionStatus;
  sales_session_id: string | null;
  notes: string;
  created_at: string;
  created_by: string;
  reviewed_at: string | null;
  reviewed_by: string | null;
  review_notes: string | null;
  lines: InventorySubmissionLine[];
}

export interface InventorySubmissionReceiptApplication {
  receipt_id: string;
  receipt_line_id: string;
  received_at: string;
  document_reference: string | null;
  purchase_id: string | null;
  presentation_name_snapshot: string | null;
  content_per_package_snapshot: number | null;
  content_unit_snapshot: InventoryUnit | null;
  package_quantity: number | null;
  applied_quantity: number;
}

export function summarizeInventorySubmissionReceiptApplications(
  line: Pick<InventorySubmissionLine, 'approved_quantity'>,
  applications: InventorySubmissionReceiptApplication[],
) {
  const received_quantity = applications.reduce((total, application) => total + Number(application.applied_quantity), 0);
  const approved_quantity = line.approved_quantity == null ? null : Number(line.approved_quantity);
  return {
    approved_quantity,
    received_quantity,
    pending_quantity: approved_quantity == null ? null : Math.max(approved_quantity - received_quantity, 0),
  };
}

export type InventoryReplenishmentAttentionState = 'review' | 'receiving';

export interface InventoryReplenishmentAttentionLine {
  submission_id: string;
  submission_status: Extract<InventorySubmissionStatus, 'sent' | 'partially_approved' | 'approved' | 'partially_received'>;
  line: InventorySubmissionLine;
  state: InventoryReplenishmentAttentionState;
  quantity: number;
}

/**
 * Keeps pending approvals separate from quantities that are already approved
 * and still waiting for a receipt. All quantities are already in the item's
 * base unit; the presentation snapshot remains attached to the source line.
 */
export function getInventoryReplenishmentAttention(
  submissions: InventorySubmission[],
  itemId: string,
  area: InventoryArea,
) {
  const review: InventoryReplenishmentAttentionLine[] = [];
  const receiving: InventoryReplenishmentAttentionLine[] = [];

  for (const submission of submissions) {
    if (submission.kind !== 'replenishment' || submission.area !== area) continue;
    if (!['sent', 'partially_approved', 'approved', 'partially_received'].includes(submission.status)) continue;
    const status = submission.status as InventoryReplenishmentAttentionLine['submission_status'];
    for (const line of submission.lines) {
      if (line.item_id !== itemId) continue;
      if (status === 'sent' || status === 'partially_approved') {
        const quantity = Number(line.requested_quantity ?? 0);
        if (quantity > 0) review.push({ submission_id: submission.id, submission_status: status, line, state: 'review', quantity });
        continue;
      }
      const quantity = Math.max(Number(line.approved_quantity ?? 0) - Number(line.received_quantity ?? 0), 0);
      if (quantity > 0) receiving.push({ submission_id: submission.id, submission_status: status, line, state: 'receiving', quantity });
    }
  }

  return {
    review,
    receiving,
    review_quantity: review.reduce((total, entry) => total + entry.quantity, 0),
    receiving_quantity: receiving.reduce((total, entry) => total + entry.quantity, 0),
  };
}

export interface InventoryMovement {
  id: string;
  item_id: string;
  item_name: string;
  movement_type: string;
  quantity_delta: number;
  base_unit_snapshot: InventoryUnit;
  reason: string;
  actor: string;
  occurred_at: string;
  sales_session_id: string | null;
  order_id: string | null;
  order_item_id: string | null;
  receipt_id?: string | null;
  submission_id?: string | null;
  unit_cost_snapshot: number | null;
  tracked_value_delta: number | null;
  quantity_balance_after: number | null;
  average_unit_cost_after: number | null;
  inventory_value_after: number | null;
  metadata: Record<string, unknown>;
}

export interface InventoryRecipe {
  id: string;
  menu_item_source_key: string;
  menu_name: string;
  item_id: string;
  controls_inventory: boolean;
  quantity_base: number | null;
  active: boolean;
  control_mode: 'partial' | 'complete';
  tracked_component_cost: number | null;
}

export type InventoryMenuRecipeStatus = 'missing' | 'configured' | 'partial';

export const inventoryMenuRecipeStatusLabels: Record<InventoryMenuRecipeStatus, string> = {
  missing: 'Sin receta',
  configured: 'Configurada',
  partial: 'Costo parcial',
};

export interface InventoryMenuProduct {
  source_key: string;
  name: string;
  price: number | null;
  visible: boolean;
  disponible: boolean;
  tipo: string;
}

export interface InventoryOptionComponent {
  option_code: string;
  item_id: string;
  quantity_base: number;
  controls_inventory: boolean;
}

export interface InventoryMenuOption extends RecipeOption {
  group_code: string;
  active: boolean;
  sort_order: number;
  components: InventoryOptionComponent[];
}

export interface InventoryMenuOptionGroup extends RecipeOptionGroup<InventoryMenuOption> {
  menu_item_source_key: string;
  active: boolean;
  sort_order: number;
}

export interface InventoryMenuRecipeRow {
  selections?: RecipeSelection[];
  source_key: string;
  name: string;
  price: number | null;
  status: InventoryMenuRecipeStatus;
  components: Array<{
    item_id: string;
    name: string;
    quantity_base: number | null;
    unit: InventoryUnit;
  }>;
  cost_status: 'complete' | 'partial' | 'pending';
  calculated_cost: number | null;
  gross_profit: number | null;
  estimated_margin: number | null;
}

export function summarizeInventoryRecipeCost(components: Array<Pick<InventoryRecipe, 'active' | 'quantity_base' | 'tracked_component_cost'>>) {
  const active = components.filter((component) => component.active);
  const measured = active.filter((component) => component.quantity_base != null && component.quantity_base > 0);
  const known = measured.filter((component) => component.tracked_component_cost != null);
  return {
    hasMeasured: measured.length > 0,
    isPartial: active.some((component) => component.quantity_base == null || component.tracked_component_cost == null),
    cost: known.length ? known.reduce((total, component) => total + Number(component.tracked_component_cost), 0) : null,
  };
}

export function buildInventoryMenuRecipeRows<Product extends Pick<InventoryMenuProduct, 'source_key' | 'name' | 'price'>>(
  menuItems: Product[],
  recipes: InventoryRecipe[],
  items: InventoryItem[],
  optionGroups: InventoryMenuOptionGroup[] = [],
): (Product & InventoryMenuRecipeRow)[] {
  const itemsById = new Map(items.map((item) => [item.id, item]));
  return menuItems.flatMap((menuItem) => {
    const fixed = recipes.filter((component) => component.active && component.menu_item_source_key === menuItem.source_key);
    const groups = optionGroups.filter((group) => group.active && group.menu_item_source_key === menuItem.source_key)
      .map((group) => ({ ...group, options: group.options.filter((option) => option.active) }));
    return recipeOptionCombinations(groups).map((combination) => {
      const selections = combination.map(({ group, option }) => ({
        group_code: group.code, group_name: group.name, option_code: option.code, option_name: option.name,
        additional_price: Number(option.additional_price),
      }));
      const components = [...fixed, ...combination.flatMap(({ option }) => option.components.map((component) => {
        const lastCost = itemsById.get(component.item_id)?.last_unit_cost;
        return {
          ...component, active: true,
          tracked_component_cost: lastCost == null ? null : Math.round(component.quantity_base * lastCost * 1e6) / 1e6,
        };
      }))];
      const costSummary = summarizeInventoryRecipeCost(components);
      const status: InventoryMenuRecipeStatus = !components.length ? 'missing' : costSummary.isPartial ? 'partial' : 'configured';
      const price = menuItem.price == null ? null : menuItem.price + selections.reduce((total, option) => total + option.additional_price, 0);
      const cost = costSummary.cost;
      const grossProfit = price != null && cost != null ? price - cost : null;
      return {
        ...menuItem,
        price,
        ...(groups.length ? { selections } : {}),
        status,
        components: components.map((component) => {
          const item = itemsById.get(component.item_id);
          return {
            item_id: component.item_id,
            name: item?.name ?? component.item_id,
            quantity_base: component.quantity_base,
            unit: item?.base_unit ?? 'unit',
          };
        }),
        cost_status: cost == null ? 'pending' : costSummary.isPartial ? 'partial' : 'complete',
        calculated_cost: cost,
        gross_profit: grossProfit,
        estimated_margin: grossProfit != null && price != null && price > 0 ? (grossProfit / price) * 100 : null,
      };
    });
  });
}

export interface InventoryReceipt {
  id: string;
  supplier: string | null;
  document_reference: string | null;
  expense_movement_id: string | null;
  total_cost: number | null;
  received_at: string;
  received_by: string;
  notes: string;
  purchase?: {
    id: string;
    payment_status: 'paid' | 'pending' | 'legacy_unlinked';
    payment_origin: 'register' | 'business' | 'owner' | null;
    total_amount: number | null;
    purchase_date: string;
  } | null;
  lines: InventoryReceiptLine[];
}

export interface InventoryReceiptLine {
  id: string;
  item_id: string;
  presentation_name_snapshot: string | null;
  content_per_package_snapshot: number | null;
  content_unit_snapshot: InventoryUnit | null;
  package_quantity: number | null;
  base_quantity: number;
  submission_line_id: string | null;
  applied_submission_quantity: number | null;
  submission_allocations?: Array<{ submission_line_id: string; applied_quantity: number }>;
  actual_package_cost: number | null;
  line_total_cost: number | null;
  base_unit_cost: number | null;
}

export interface InventoryData {
  can_manage: boolean;
  can_configure: boolean;
  pending_review_count: number;
  areas: InventoryAreaDefinition[];
  items: InventoryItem[];
  presentations: InventoryPresentation[];
  recipes: InventoryRecipe[];
  option_groups?: InventoryMenuOptionGroup[];
  menu_items: InventoryMenuProduct[];
  submissions: InventorySubmission[];
  receipts: InventoryReceipt[];
  movements: InventoryMovement[];
}

export function inventoryAreaName(areas: InventoryAreaDefinition[], code: InventoryArea) {
  return areas.find((area) => area.code === code)?.name ?? code;
}

export interface InventoryCursorPage<T> {
  rows: T[];
  has_more: boolean;
}

export interface InventoryCursor {
  timestamp: string;
  id: string;
}

export interface InventoryMenuAlert {
  menu_item_source_key: string;
  control_mode: 'partial' | 'complete';
  has_uncounted: boolean;
  cannot_make_one: boolean;
  controlled_units_available: number | null;
}

export const inventoryUnitLabels: Record<InventoryUnit, string> = {
  unit: 'unidad(es)',
  gram: 'g',
  milliliter: 'ml',
};

export const movementLabels: Record<string, string> = {
  initial_count: 'Conteo inicial', purchase_receipt: 'Recepción de compra', pos_consumption: 'Consumo POS',
  recoverable_return: 'Devolución recuperable', waste: 'Merma', courtesy_consumption: 'Cortesía', internal_consumption: 'Consumo interno',
  count_adjustment: 'Ajuste por conteo', correction: 'Corrección compensatoria',
};

export const submissionKindLabels: Record<InventorySubmissionKind, string> = {
  replenishment: 'Solicitud de reposición', count: 'Conteo físico', damage: 'Daño o pérdida',
};

export function getInventoryMessageDuration(hasError: boolean) {
  return hasError ? 8000 : 5000;
}

const submissionPresentationSnapshotPrefix = 'zafiro-presentation-v1:';

export function encodeInventorySubmissionLineNotes(notes: string, presentation?: InventoryReplenishmentPresentationSnapshot | null) {
  if (!presentation) return notes.trim();
  return `${submissionPresentationSnapshotPrefix}${JSON.stringify({ presentation, notes: notes.trim() })}`;
}

export function parseInventorySubmissionLineNotes(value: string | null | undefined): { notes: string; presentation: InventoryReplenishmentPresentationSnapshot | null } {
  const raw = value ?? '';
  if (!raw.startsWith(submissionPresentationSnapshotPrefix)) return { notes: raw, presentation: null };
  try {
    const parsed = JSON.parse(raw.slice(submissionPresentationSnapshotPrefix.length)) as { notes?: unknown; presentation?: Partial<InventoryReplenishmentPresentationSnapshot> };
    const presentation = parsed.presentation;
    if (!presentation || typeof presentation.presentation_id !== 'string' || typeof presentation.presentation_name !== 'string'
      || !['unit', 'gram', 'milliliter'].includes(String(presentation.content_unit))
      || !Number.isFinite(Number(presentation.content_per_package)) || Number(presentation.content_per_package) <= 0
      || !Number.isFinite(Number(presentation.package_quantity)) || Number(presentation.package_quantity) <= 0) {
      return { notes: raw, presentation: null };
    }
    return {
      notes: typeof parsed.notes === 'string' ? parsed.notes : '',
      presentation: {
        presentation_id: presentation.presentation_id,
        presentation_name: presentation.presentation_name,
        content_per_package: Number(presentation.content_per_package),
        content_unit: presentation.content_unit as InventoryUnit,
        package_quantity: Number(presentation.package_quantity),
      },
    };
  } catch {
    return { notes: raw, presentation: null };
  }
}

export function formatInventoryQuantity(value: number | null, unit: InventoryUnit, precision = 3) {
  if (value == null) return 'Sin conteo inicial';
  return `${new Intl.NumberFormat('es-CO', { maximumFractionDigits: Math.max(3, precision) }).format(Number(value))} ${inventoryUnitLabels[unit]}`;
}

export function formatConfiguredInventoryQuantity(value: number | null, unit: InventoryUnit, precision = 3) {
  return value == null ? 'No configurado' : formatInventoryQuantity(value, unit, precision);
}

export function inventoryItemMatchesSearch(item: InventoryItem, search: string) {
  const needle = search.trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es-CO');
  if (!needle) return true;
  return [item.name, item.import_code ?? ''].some((value) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es-CO').includes(needle));
}

export function getInventoryItemSearchSelection(items: InventoryItem[], currentItemId: string, search: string) {
  const options = items.filter((item) => inventoryItemMatchesSearch(item, search));
  return {
    options,
    selectedItemId: options.some((item) => item.id === currentItemId) ? currentItemId : options[0]?.id ?? '',
  };
}

export function filterInventoryItemsByArea(items: InventoryItem[], area: InventoryArea) {
  return items.filter((item) => item.areas.includes(area));
}

export function getInventoryOperationalPriority(item: Pick<InventoryItem, 'balance' | 'minimum_quantity' | 'pending_incoming'>) {
  if (item.balance == null) return 0;
  if (item.balance <= 0) return 1;
  if (item.minimum_quantity != null && item.balance < item.minimum_quantity) return 2;
  if (Number(item.pending_incoming ?? 0) > 0) return 3;
  return 4;
}

export function filterInventoryStockItems(items: InventoryItem[], search: string, area: InventoryStockAreaFilter, status: InventoryStockStatusFilter, order: InventoryStockOrder) {
  const filtered = items.filter((item) => {
    if (!inventoryItemMatchesSearch(item, search) || (area !== 'all' && !item.areas.includes(area))) return false;
    if (status === 'uncounted') return item.balance == null;
    if (status === 'low') return item.balance != null && item.minimum_quantity != null && item.balance < item.minimum_quantity;
    if (status === 'depleted') return item.balance != null && item.balance <= 0;
    if (status === 'in_stock') return item.balance != null && item.balance > 0;
    return true;
  });
  return filtered.sort((a, b) => {
    const nameDifference = a.name.localeCompare(b.name, 'es', { sensitivity: 'base' });
    if (order === 'name_desc') return -nameDifference;
    if (order === 'name_asc') return nameDifference;
    if (order === 'balance_asc' || order === 'balance_desc') {
      if (a.balance == null || b.balance == null) return compareInventoryNumbers(a.balance, b.balance) || nameDifference;
      return a.base_unit.localeCompare(b.base_unit) || compareInventoryNumbers(a.balance, b.balance, order === 'balance_desc') || nameDifference;
    }
    if (order === 'cost_asc' || order === 'cost_desc') {
      return compareInventoryNumbers(a.last_unit_cost, b.last_unit_cost, order === 'cost_desc') || nameDifference;
    }
    return getInventoryOperationalPriority(a) - getInventoryOperationalPriority(b) || nameDifference;
  });
}

export function compareInventoryNumbers(a: number | null, b: number | null, descending = false) {
  if (a == null) return b == null ? 0 : 1;
  if (b == null) return -1;
  return descending ? b - a : a - b;
}

export function inventoryMoneyInput(raw: string): { display: string; value: number | null } {
  const cleaned = raw.replace(/[^\d,]/g, '');
  const [wholeRaw, decimalRaw = ''] = cleaned.split(',', 2);
  const whole = wholeRaw.replace(/^0+(?=\d)/, '') || (cleaned ? '0' : '');
  if (!whole) return { display: '', value: null };
  const decimals = decimalRaw.slice(0, 2);
  const value = Number(`${whole}.${decimals || '0'}`);
  const formattedWhole = new Intl.NumberFormat('es-CO').format(Number(whole));
  return { display: cleaned.includes(',') ? `${formattedWhole},${decimals}` : formattedWhole, value };
}

export function formatInventoryMoneyInput(value: number | null | undefined) {
  return value == null ? '' : new Intl.NumberFormat('es-CO', { maximumFractionDigits: 2 }).format(Number(value));
}

export function receiptCostPreview(quantity: number, contentPerPackage: number, cost: number, mode: 'package' | 'line_total' | 'base_unit') {
  const baseQuantity = quantity * contentPerPackage;
  const lineTotal = mode === 'package' ? quantity * cost : mode === 'line_total' ? cost : baseQuantity * cost;
  return { baseQuantity, lineTotal, baseUnitCost: baseQuantity > 0 ? lineTotal / baseQuantity : 0 };
}

export function receiptRequestApplicationPreview(approvedQuantity: number, receivedQuantity: number, receiptBaseQuantity: number) {
  const pending = Math.max(approvedQuantity - receivedQuantity, 0);
  const received = Math.max(receiptBaseQuantity, 0);
  const applied = Math.min(pending, received);
  return {
    pending,
    received,
    applied,
    excess: Math.max(received - applied, 0),
    pendingAfter: Math.max(pending - applied, 0),
  };
}

export function inventoryMonthValue(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit' }).formatToParts(date);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  return `${year}-${month}`;
}

export function csvCell(value: unknown) {
  let text = value == null ? '' : String(value);
  if (/^[\s]*[=+@-]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function inventoryMovementCsv(rows: InventoryMovement[]) {
  const values: unknown[][] = [['Fecha Bogotá','Artículo','Tipo','Cantidad base','Unidad','Costo unitario snapshot','Valor rastreado del movimiento','Saldo posterior','Costo promedio contable posterior','Valor contable posterior','Motivo','Responsable','Jornada','Pedido','Línea POS']];
  rows.forEach((row) => values.push([
    new Date(row.occurred_at).toLocaleString('es-CO', { timeZone: 'America/Bogota' }), row.item_name,
    movementLabels[row.movement_type] ?? row.movement_type, row.quantity_delta, inventoryUnitLabels[row.base_unit_snapshot],
    row.unit_cost_snapshot, row.tracked_value_delta, row.quantity_balance_after, row.average_unit_cost_after, row.inventory_value_after,
    row.reason, row.actor, row.sales_session_id, row.order_id, row.order_item_id,
  ]));
  return '\uFEFF' + values.map((row) => row.map(csvCell).join(';')).join('\r\n');
}
