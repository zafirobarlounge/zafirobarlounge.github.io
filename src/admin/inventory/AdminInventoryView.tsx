import { formatRecipeSelections, recipeSelectionKey } from '../../shared/operations/recipeOptions';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDown, ArrowUp, ArrowUpDown, Check, ChevronDown, CornerDownRight } from 'lucide-react';
import * as XLSX from 'xlsx';
import { AdminLayout } from '../AdminLayout';
import { useModalScrollLock } from '../useModalScrollLock';
import { useSupabaseAuth } from '../../auth/SupabaseAuthProvider';
import {
  buildInventoryMenuRecipeRows, compareInventoryNumbers, filterInventoryItemsByArea, filterInventoryStockItems, formatConfiguredInventoryQuantity, formatInventoryMoneyInput, formatInventoryQuantity, getInventoryItemSearchSelection, getInventoryMessageDuration, inventoryAreaName, inventoryItemMatchesSearch, inventoryMenuRecipeStatusLabels, inventoryMoneyInput, inventoryMonthValue, inventoryMovementCsv, inventoryUnitLabels, movementLabels, parseInventorySubmissionLineNotes, receiptCostPreview, submissionKindLabels, summarizeInventoryRecipeCost, summarizeInventorySubmissionReceiptApplications,
  type InventoryArea, type InventoryAreaDefinition, type InventoryCursor, type InventoryData, type InventoryItem, type InventoryMenuOption, type InventoryMenuOptionGroup, type InventoryOptionComponent, type InventoryMenuRecipeRow, type InventoryMenuRecipeStatus, type InventoryMovement, type InventoryReceipt, type InventoryStockAreaFilter, type InventoryStockOrder, type InventoryStockStatusFilter, type InventorySubmission, type InventorySubmissionKind, type InventorySubmissionReceiptApplication, type InventoryUnit, type InventoryUsageType, type PosInventoryArea,
} from './inventory.domain';
import { createInventoryExportWorkbook, createInventoryTemplateWorkbook, inventoryImportFingerprint, parseInventoryWorkbook, type InventoryImportPayload, type ParsedInventoryImport } from './inventory-import';
import { commitInventoryImport, downloadInventoryCsv, loadInventoryConfiguration, loadInventoryMovementExport, loadInventoryMovementsPage, loadInventoryPendingReplenishments, loadInventoryReceiptsPage, loadInventorySections, loadInventorySubmissionReceiptHistory, loadInventorySubmissionsPage, previewInventoryImport, writeInventoryWithRealtime, type InventoryImportServerPreview, type InventoryImportValue } from './inventory.repository';
import { loadFilteredInventoryPage, useInventoryPages } from './inventory-pagination';
import { useAdminInventoryData } from './useAdminInventoryData';
import { loadAdminMenuCollectionFromSupabase } from '../../integrations/supabase/menuCatalogRepository';
import { derivePreparationAreaFromProductType } from '../../integrations/supabase/posOperationsRepository';
import { InventoryStatusBadge, InventorySubmissionStage, inventoryStatusLabels } from './InventoryStatusBadge';
import { InventoryPurchaseLinesEditor, buildInventoryPurchaseLines, createInventoryPurchaseLine, createInventoryPurchaseLinesForSubmission, inventoryPurchaseLinesValid, inventoryPurchaseTotal, rememberInventoryPurchasePresentations, type InventoryPurchaseDraftLine } from './InventoryPurchaseLinesEditor';
import { loadCash } from '../cash/cash.repository';
import { bogotaToday, methods, origins, type CashData } from '../cash/cash.domain';

type Tab = 'stock' | 'receipts' | 'requests' | 'history' | 'recipes' | 'configuration';
type Modal = 'receive' | 'submit' | 'item' | 'presentation' | 'recipe' | 'adjust' | 'import' | 'export' | 'area' | null;

const copFormat = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 2 });
const money = (value: number) => copFormat.format(value);
const copUnitFormat = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 6 });
const unitMoney = (value: number) => copUnitFormat.format(value);
const dateTime = (value: string) => new Date(value).toLocaleString('es-CO', { timeZone: 'America/Bogota' });
const bogotaDateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' });
const bogotaDate = (value: string) => bogotaDateFormat.format(new Date(value));
const tabLabels: Record<Tab, string> = { stock: 'Existencias', receipts: 'Entradas', requests: 'Solicitudes y conteos', history: 'Historial', recipes: 'Consumo del menú', configuration: 'Configuración' };

const searchText = (value: string) => value.trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es-CO');
const receiptCursor = (row: InventoryReceipt) => ({ id: row.id, timestamp: row.received_at });
const submissionCursor = (row: InventorySubmission) => ({ id: row.id, timestamp: row.created_at });
const movementCursor = (row: InventoryMovement) => ({ id: row.id, timestamp: row.occurred_at });

const purchasePaymentLabel = (purchase: NonNullable<InventoryReceipt['purchase']>) => purchase.payment_status === 'legacy_unlinked'
  ? 'Histórico · pago no registrado'
  : purchase.payment_status === 'pending'
    ? 'Pago pendiente'
    : purchase.payment_origin ? `Pagada · ${origins[purchase.payment_origin]}` : 'Pagada';

const purchaseLinkLabel = (purchase: NonNullable<InventoryReceipt['purchase']>) => purchase.payment_status === 'legacy_unlinked'
  ? 'Sin vínculo financiero histórico'
  : purchase.payment_status === 'paid' ? 'Gasto vinculado ✓' : 'Sin gasto pagado';

export function AdminInventoryView() {
  const { hasRole, isCatalogAdmin, staffRoles, user } = useSupabaseAuth();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selection, setSelection] = useState<{ tab: Tab; scroll: boolean }>({ tab: 'stock', scroll: false });
  const { tab } = selection;
  const [visitedTabs, setVisitedTabs] = useState<Tab[]>(['stock']);
  const [stockMetric, setStockMetric] = useState<{ status: StockStatus } | null>(null);
  const [reviewMetric, setReviewMetric] = useState<object | null>(null);
  const navRef = useRef<HTMLElement>(null);
  const tabContentRef = useRef<HTMLDivElement>(null);
  const selectTab = (next: Tab, fromMetric = false) => {
    setSelection({ tab: next, scroll: true });
    setVisitedTabs((current) => current.includes(next) ? current : [...current, next]);
    if (fromMetric) {
      navRef.current?.querySelector<HTMLButtonElement>(`[data-inventory-tab="${next}"]`)?.focus({ preventScroll: true });
    }
  };
  const [modal, setModal] = useState<Modal>(null);
  useModalScrollLock(Boolean(modal));
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [selectedReceiptSubmission, setSelectedReceiptSubmission] = useState<InventorySubmission | null>(null);
  const [editingItem, setEditingItem] = useState<InventoryItem | null>(null);
  const [editingPresentation, setEditingPresentation] = useState<InventoryData['presentations'][number] | null>(null);
  const [presentationItemId, setPresentationItemId] = useState<string | undefined>();
  const [editingArea, setEditingArea] = useState<InventoryAreaDefinition | null>(null);
  const [selectedRecipeMenuKey, setSelectedRecipeMenuKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const purchasePendingKey=`zafiro-inventory-purchase-pending:${user?.id??''}`;
  const [purchasePending,setPurchasePending]=useState<{id:string;payload:Record<string,unknown>}|null>(()=>{try{return JSON.parse(localStorage.getItem(purchasePendingKey)??'null');}catch{return null;}});
  const operationalArea: PosInventoryArea | null = hasRole('kitchen') ? 'kitchen' : hasRole('bar') ? 'bar' : null;
  const mayOpen = isCatalogAdmin || staffRoles.some((role) => ['superadmin','cashier','bar','kitchen'].includes(role));
  const { data, loading, versions, refresh, trackRequest, recoverRequest } = useAdminInventoryData(mayOpen, setError);
  const refreshAll = () => { setError(null); refresh(); };

  useLayoutEffect(() => {
    const nav = navRef.current;
    const content = tabContentRef.current;
    if (!mayOpen || loading || !nav || !content) return;
    const updateHeight = () => content.style.setProperty('--inventory-nav-height', `${nav.getBoundingClientRect().height}px`);
    updateHeight();
    const observer = new ResizeObserver(updateHeight);
    observer.observe(nav, { box: 'border-box' });
    return () => observer.disconnect();
  }, [loading, mayOpen]);

  useLayoutEffect(() => {
    const content = tabContentRef.current;
    if (!selection.scroll || !content) return;
    const offset = Number.parseFloat(getComputedStyle(content).scrollMarginTop);
    // Use a document coordinate because mobile already sets a global scroll-padding-top.
    window.scrollTo({ top: window.scrollY + content.getBoundingClientRect().top - offset, behavior: 'instant' });
  }, [selection]);

  useEffect(() => {
    if (!notice && !error) return undefined;
    const timer = window.setTimeout(() => {
      setNotice(null);
      setError(null);
    }, getInventoryMessageDuration(Boolean(error)));
    return () => window.clearTimeout(timer);
  }, [error, notice]);

  const run = async (payload: Record<string, unknown>, message: string) => {
    setBusy(true); setError(null); setNotice(null);
    let requestId: string = crypto.randomUUID();
    let started = false;
    try {
      const isPurchase = payload.action === 'purchase';
      if(isPurchase){
        const saved=JSON.parse(localStorage.getItem(purchasePendingKey)??'null') as {id:string;payload:Record<string,unknown>}|null;
        if(saved&&JSON.stringify(saved.payload)!==JSON.stringify(payload))throw new Error('Hay una compra pendiente de confirmar. Reintenta la misma operación antes de registrar otra.');
        const pending=saved??{id:requestId,payload}; requestId=pending.id; localStorage.setItem(purchasePendingKey,JSON.stringify(pending));setPurchasePending(pending);
      }
      trackRequest(requestId);
      started = true;
      const { changes } = await writeInventoryWithRealtime(requestId, isPurchase ? 'purchase' : 'command', payload);
      refresh(changes);
      if (isPurchase) {
        rememberInventoryPurchasePresentations(payload.lines);
        localStorage.removeItem(purchasePendingKey);
        setPurchasePending(null);
      }
      setNotice(message);
      setModal(null);
      setSelectedItemId(null);
      setSelectedReceiptSubmission(null);
    } catch (reason) {
      if (started) recoverRequest(requestId, reason);
      if (payload.action === 'purchase' && (reason as {confirmedRejection?:boolean}).confirmedRejection) {
        localStorage.removeItem(purchasePendingKey);
        setPurchasePending(null);
      }
      setError(reason instanceof Error ? reason.message : 'No se pudo guardar.');
    }
    finally { setBusy(false); }
  };
  const remove = async (payload: Record<string, unknown>, label: string) => {
    if (!window.confirm(`¿Eliminar ${label}? Solo se permitirá si nunca se ha utilizado.`)) return;
    setBusy(true); setError(null); setNotice(null);
    const requestId = crypto.randomUUID();
    trackRequest(requestId);
    try {
      const { changes } = await writeInventoryWithRealtime(requestId, 'delete', payload);
      refresh(changes);
      setNotice(`${label} se eliminó.`);
      setModal(null);
    } catch (reason) {
      recoverRequest(requestId, reason);
      setError(reason instanceof Error ? reason.message : 'No se pudo eliminar.');
    }
    finally { setBusy(false); }
  };

  const importWorkbook = async (requestId: string, fingerprint: string, payload: InventoryImportPayload, preview: InventoryImportServerPreview) => {
    trackRequest(requestId);
    try {
      const { result, changes } = await commitInventoryImport(requestId, fingerprint, payload, preview);
      refresh(changes);
      const created = result.created_articles + result.created_presentations + result.created_menu_associations;
      const updated = (result.updated_articles ?? 0) + (result.updated_presentations ?? 0) + (result.updated_menu_associations ?? 0);
      setNotice(`Importación completada. ${created} registros nuevos, ${updated} actualizados y ${result.created_initial_counts} conteos iniciales.`);
      setModal(null);
    } catch (reason) {
      recoverRequest(requestId, reason);
      throw reason;
    }
  };

  if (!mayOpen) return <AdminLayout><StateCard title="Acceso denegado">Tu rol no tiene acceso al inventario.</StateCard></AdminLayout>;

  const tabs = (['stock','receipts','requests','history', ...(data.can_configure ? ['recipes','configuration'] : [])] as Tab[]);
  const openStockMetric = (status: StockStatus) => {
    setStockMetric({ status });
    selectTab('stock', true);
  };
  return (
    <AdminLayout>
      <section className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        <div><p className="text-[0.7rem] uppercase tracking-[0.25em] text-cyanGlow/80">Operación ZAFIRO</p><h1 className="mt-3 font-display text-[2.6rem] leading-none text-ivory sm:text-[3.5rem]">Inventario</h1>
          </div>
        <div className="flex flex-wrap gap-2"><Link to="/admin/pos" className={ghostButton}>Volver al POS</Link><button className={ghostButton} onClick={refreshAll}>Actualizar</button></div>
      </section>

      {error ? <div role="alert" className={modal?'fixed left-1/2 top-4 z-[70] w-[min(42rem,calc(100%-2rem))] -translate-x-1/2 rounded-[1rem] border border-rose-300/35 bg-[#35151d] p-4 text-sm text-rose-100 shadow-2xl':'mt-6 rounded-[1rem] border border-rose-300/30 bg-rose-300/10 p-4 text-sm text-rose-100'}>{error} <button onClick={() => modal?setError(null):refreshAll()} className="ml-2 underline">{modal?'Cerrar aviso':'Reintentar'}</button></div> : null}
      {notice ? <div className="mt-6 rounded-[1rem] border border-emerald-300/25 bg-emerald-300/10 p-4 text-sm text-emerald-100">{notice}</div> : null}
      {purchasePending ? <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-[1rem] border border-amberGlow/25 bg-amberGlow/[0.08] p-4 text-sm text-amber-100"><span>Hay una compra pendiente de confirmar. El reintento conserva la misma solicitud para evitar duplicados.</span><button type="button" className={ghostButton} disabled={busy} onClick={()=>void run(purchasePending.payload,'Compra y entrada confirmadas.')}>Reintentar compra</button></div>:null}
      {loading ? <StateCard title="Cargando inventario">Consultando existencias y configuración…</StateCard> : (
        <>
          <section className="mt-4 grid grid-cols-2 gap-2 lg:grid-cols-4">
            <Metric label="Artículos activos" value={String(data.items.filter((item) => item.active).length)} onClick={() => openStockMetric('active')} />
            <Metric label="Sin conteo inicial" value={String(data.items.filter((item) => item.balance == null).length)} tone="warn" onClick={() => openStockMetric('uncounted')} />
            <Metric label="Bajo mínimo" value={String(data.items.filter(isBelowMinimum).length)} tone="warn" onClick={() => openStockMetric('low')} />
            <Metric label="Pendientes de revisión" value={String(Number(data.pending_review_count ?? 0))} onClick={() => { setReviewMetric({}); selectTab('requests', true); }} />
          </section>
          <nav ref={navRef} aria-label="Secciones de inventario" className="sticky top-[var(--admin-header-height,0px)] z-30 mt-3 flex gap-2 overflow-x-auto border-b border-white/10 bg-obsidian p-2">
            {tabs.map((value) => (
              <button key={value} type="button" data-inventory-tab={value} aria-pressed={tab === value} onClick={() => selectTab(value)} className={`${tabButton} ${tab === value ? 'border-cyanGlow/45 bg-cyanGlow/14 text-cyanGlow' : 'border-white/10 bg-white/[0.03] text-mist'}`}>
                {tabLabels[value]}
              </button>
            ))}
          </nav>
          <div ref={tabContentRef} className="flow-root min-h-[calc(100dvh_-_var(--inventory-sticky-offset))] scroll-mt-[var(--inventory-sticky-offset)] [--inventory-sticky-offset:calc(var(--admin-header-height,0px)_+_var(--inventory-nav-height,0px))]">
            {visitedTabs.includes('stock') && <div hidden={tab !== 'stock'}><StockTab data={data} metric={stockMetric} onReceive={(itemId) => { setSelectedReceiptSubmission(null); setSelectedItemId(itemId); setModal('receive'); }} onAdjust={(itemId) => { setSelectedItemId(itemId); setModal('adjust'); }} /></div>}
            {visitedTabs.includes('receipts') && <div hidden={tab !== 'receipts'}><ReceiptsTab refreshVersion={versions.receipts} data={data} onReceive={() => { setSelectedReceiptSubmission(null); setSelectedItemId(null); setModal('receive'); }} /></div>}
            {visitedTabs.includes('requests') && <div hidden={tab !== 'requests'}><RequestsTab refreshVersion={versions.requests} metric={reviewMetric} data={data} area={operationalArea} busy={busy} onCreate={() => setModal('submit')} onRun={run} onReceive={(submission) => { setSelectedItemId(null); setSelectedReceiptSubmission(submission); setModal('receive'); }} /></div>}
            {visitedTabs.includes('history') && <div hidden={tab !== 'history'}><HistoryTab refreshVersion={versions.history} data={data} /></div>}
            {visitedTabs.includes('recipes') && data.can_configure && <div hidden={tab !== 'recipes'}><MenuRecipesTab data={data} onConfigure={(menuKey) => { setSelectedRecipeMenuKey(menuKey); setModal('recipe'); }} /></div>}
            {visitedTabs.includes('configuration') && data.can_configure && <div hidden={tab !== 'configuration'}><ConfigurationTab data={data} onAction={(next, itemId) => { setPresentationItemId(itemId); setEditingItem(null); setEditingPresentation(null); setEditingArea(null); setModal(next); }} onEditItem={(item) => { setEditingItem(item); setModal('item'); }} onEditPresentation={(presentation) => { setPresentationItemId(undefined); setEditingPresentation(presentation); setModal('presentation'); }} onEditArea={(area) => { setEditingArea(area); setModal('area'); }} /></div>}
          </div>
        </>
      )}

      {modal === 'receive' ? <ReceiveDialog key={`receive-${selectedReceiptSubmission?.id ?? selectedItemId ?? 'global'}`} data={data} initialItemId={selectedItemId} initialSubmission={selectedReceiptSubmission} pendingRefreshVersion={versions.requests} busy={busy} onClose={() => { setModal(null); setSelectedItemId(null); setSelectedReceiptSubmission(null); }} onSave={run} /> : null}
      {modal === 'submit' ? <SubmissionDialog data={data} area={operationalArea} busy={busy} onClose={() => setModal(null)} onSave={run} /> : null}
      {modal === 'item' ? <ItemDialog data={data} initial={editingItem} busy={busy} onClose={() => setModal(null)} onSave={run} onDelete={(id)=>void remove({action:'delete_item',id},'el artículo')} /> : null}
      {modal === 'area' ? <AreaDialog initial={editingArea} busy={busy} onClose={() => setModal(null)} onSave={run} onDelete={(code)=>void remove({action:'delete_area',code},'el área')} /> : null}
      {modal === 'presentation' ? <PresentationDialog data={data} initial={editingPresentation} destinationId={presentationItemId} busy={busy} onClose={() => setModal(null)} onSave={run} onDelete={(id)=>void remove({action:'delete_presentation',id},'la presentación')} /> : null}
      {modal === 'recipe' ? <RecipeDialog key={selectedRecipeMenuKey ?? 'first'} data={data} initialMenuKey={selectedRecipeMenuKey} busy={busy} onClose={() => { setModal(null); setSelectedRecipeMenuKey(null); }} onSave={run} /> : null}
      {modal === 'adjust' && selectedItemId ? <AdjustmentDialog key={`adjust-${selectedItemId}`} data={data} itemId={selectedItemId} busy={busy} onClose={() => { setModal(null); setSelectedItemId(null); }} onSave={run} /> : null}
      {modal === 'import' ? <InventoryImportDialog onClose={() => setModal(null)} onImport={importWorkbook} areas={data.areas} /> : null}
      {modal === 'export' && data.can_configure ? <InventoryExportDialog onClose={() => setModal(null)} /> : null}
    </AdminLayout>
  );
}

type StockStatus = InventoryStockStatusFilter | 'active' | 'negative' | 'empty';

const stockDefaults = {
  search: '',
  area: 'all' as InventoryStockAreaFilter,
  status: 'all' as StockStatus,
  usageType: 'all' as InventoryUsageType | 'all',
  order: 'operational_priority' as InventoryStockOrder,
  missingMinimum: false,
  missingTarget: false,
};

function isBelowMinimum(item: InventoryItem) {
  return item.balance != null && item.minimum_quantity != null && item.balance < item.minimum_quantity;
}

function stockBadge(item: InventoryItem) {
  if (item.balance == null) return { label: 'Sin conteo inicial', tone: 'neutral' } as const;
  if (item.balance < 0) return { label: 'Negativa', tone: 'danger' } as const;
  if (item.balance === 0) return { label: 'Agotada', tone: 'orange' } as const;
  if (isBelowMinimum(item)) return { label: 'Bajo mínimo', tone: 'warning' } as const;
  return { label: 'Disponible', tone: 'success' } as const;
}

function StockTab({ data, metric, onReceive, onAdjust }: {
  data: InventoryData;
  metric: { status: StockStatus } | null;
  onReceive: (itemId: string | null) => void;
  onAdjust: (itemId: string) => void;
}) {
  const [filters, setFilters] = useState(() => ({ ...stockDefaults, status: metric?.status ?? 'all' }));
  useEffect(() => {
    if (metric) setFilters({ ...stockDefaults, status: metric.status });
  }, [metric]);
  const update = (patch: Partial<typeof filters>) => setFilters((current) => ({ ...current, ...patch }));
  const { search, area, status, usageType, order, missingMinimum, missingTarget } = filters;
  const filtered = useMemo(() => {
    const items = data.items.filter((item) =>
      (usageType === 'all' || item.usage_type === usageType)
      && (!missingMinimum || item.minimum_quantity == null)
      && (!missingTarget || item.target_quantity == null)
      && (status !== 'active' || item.active)
      && (status !== 'negative' || (item.balance != null && item.balance < 0))
      && (status !== 'empty' || item.balance === 0));
    const sharedStatus = status === 'active' || status === 'negative' || status === 'empty' ? 'all' : status;
    return filterInventoryStockItems(items, search, area, sharedStatus, order);
  }, [data.items, search, area, status, usageType, order, missingMinimum, missingTarget]);
  const sortBy = (next: InventoryStockOrder) => update({ order: next });
  const columns = [
    sortableColumn('Artículo', order, 'name_asc', 'name_desc', sortBy),
    'Área',
    sortableColumn('Existencia', order, 'balance_asc', 'balance_desc', sortBy, true),
    { label: 'Mínimo', numeric: true },
    { label: 'Objetivo', numeric: true },
    { label: 'Reposición sugerida', numeric: true },
    ...(data.can_manage ? [
      sortableColumn('Último costo unitario', order, 'cost_asc', 'cost_desc', sortBy, true),
      { label: 'Valor contable rastreado', numeric: true },
      'Acciones',
    ] : []),
  ];
  return <section className="mt-4">
    <div className={sectionHeading}>
      <h2 className={sectionTitle}>Existencias actuales</h2>
      {data.can_manage && <button className={primaryButton} onClick={() => onReceive(null)}>Registrar entrada</button>}
    </div>
    <div className={filterGrid}>
      <Field label="Buscar artículo"><input aria-label="Buscar existencias" className={filterInput} value={search} onChange={(event) => update({ search: event.target.value })} placeholder="Nombre o código" /></Field>
      <Field label="Tipo"><select aria-label="Filtrar existencias por tipo" className={filterInput} value={usageType} onChange={(event) => update({ usageType: event.target.value as typeof usageType })}><option value="all">Todos</option><option value="consumable">Consumibles</option><option value="operational">Operativos</option></select></Field>
      <AreaFilter data={data} value={area} onChange={(next) => update({ area: next })} />
      <Field label="Estado"><select aria-label="Filtrar existencias por estado" className={filterInput} value={status} onChange={(event) => update({ status: event.target.value as StockStatus })}>
        <option value="all">Todos</option><option value="active">Artículos activos</option><option value="uncounted">Sin conteo inicial</option><option value="low">Bajo mínimo</option><option value="empty">Agotados</option><option value="negative">Negativas</option><option value="in_stock">Con stock</option>
      </select></Field>
      <div className="lg:hidden">
        <Field label="Orden"><select aria-label="Ordenar existencias" className={filterInput} value={order} onChange={(event) => sortBy(event.target.value as InventoryStockOrder)}>
          <option value="operational_priority">Prioridad operativa</option><option value="name_asc">Nombre A-Z</option><option value="name_desc">Nombre Z-A</option>
          <option value="balance_asc">Existencia de menor a mayor</option><option value="balance_desc">Existencia de mayor a menor</option>
          {data.can_manage && <><option value="cost_asc">Costo de menor a mayor</option><option value="cost_desc">Costo de mayor a menor</option></>}
        </select></Field>
      </div>
      <div className={checkboxFilters}>
        <InventoryCheckbox label="Sin mínimo" checked={missingMinimum} onChange={(checked) => update({ missingMinimum: checked })} />
        <InventoryCheckbox label="Sin objetivo" checked={missingTarget} onChange={(checked) => update({ missingTarget: checked })} />
      </div>
      <ResetFilters onClick={() => setFilters(stockDefaults)} />
    </div>
    <div className={`${sectionHeading} mt-3`}>
      <p className="text-xs text-mist">{filtered.length} de {data.items.length} artículos</p>
      <button type="button" aria-pressed={order === 'operational_priority'}
        className={`${tableButton} hidden aria-pressed:border-cyanGlow/45 aria-pressed:bg-cyanGlow/14 aria-pressed:text-cyanGlow lg:inline-flex`}
        onClick={() => sortBy('operational_priority')}>Prioridad operativa</button>
    </div>
    {filtered.length > 0 ? <InventoryTable label="Existencias" columns={columns}>
      {filtered.map((item) => {
        const { label, tone } = stockBadge(item);
        const quantity = (value: number | null) => formatConfiguredInventoryQuantity(value, item.base_unit, item.precision_scale);
        const pending = Number(item.pending_incoming ?? 0);
        const suggested = item.balance == null || item.target_quantity == null ? null : Math.max(item.target_quantity - item.balance - pending, 0);
        return <tr key={item.id} className={tableRow}>
          <InventoryCell label="Artículo" primary><strong className="text-ivory">{item.name}</strong><div className="mt-1"><InventoryTag tone={tone}>{label}</InventoryTag></div></InventoryCell>
          <InventoryCell label="Área">{item.areas.map((code) => inventoryAreaName(data.areas, code)).join(' · ') || 'Sin área'}</InventoryCell>
          <InventoryCell label="Existencia" numeric><strong className="text-ivory">{item.balance == null ? '—' : quantity(item.balance)}</strong></InventoryCell>
          <InventoryCell label="Mínimo" numeric>{quantity(item.minimum_quantity)}</InventoryCell>
          <InventoryCell label="Objetivo" numeric>{quantity(item.target_quantity)}</InventoryCell>
          <InventoryCell label="Reposición sugerida" numeric>{suggested == null ? '—' : quantity(suggested)}{pending > 0 && <span className="block text-xs">Pendiente: {quantity(pending)}</span>}</InventoryCell>
          {data.can_manage && <>
            <InventoryCell label="Último costo unitario" numeric>{item.last_unit_cost == null ? 'Sin compra con costo' : unitMoney(item.last_unit_cost)}</InventoryCell>
            <InventoryCell label="Valor contable rastreado" numeric>{item.inventory_value == null ? 'Sin valoración conocida' : money(item.inventory_value)}</InventoryCell>
            <InventoryCell label="Acciones"><div className="flex flex-wrap gap-1.5">
              <button type="button" className={tableButton} onClick={() => onAdjust(item.id)}>{item.tracking_started_at == null ? 'Conteo inicial' : 'Corregir'}</button>
              <button type="button" className={tableButton} disabled={item.tracking_started_at == null} onClick={() => onReceive(item.id)}>Entrada</button>
            </div></InventoryCell>
          </>}
        </tr>;
      })}
    </InventoryTable> : <StateCard title="Sin resultados">No hay artículos con estos filtros.</StateCard>}
  </section>;
}

const receiptDefaults = { search: '', supplier: '', item: '', document: '', payment: 'all', from: '', to: '' };

function ReceiptsTab({ data, onReceive, refreshVersion }: { data: InventoryData; onReceive: () => void; refreshVersion: number }) {
  const [filters, setFilters] = useState(receiptDefaults);
  const update = (patch: Partial<typeof filters>) => setFilters((current) => ({ ...current, ...patch }));
  const { search, supplier, item, document, payment, from, to } = filters;
  const itemNames = useMemo(() => new Map(data.items.map((entry) => [entry.id, entry])), [data.items]);
  const loadPage = useCallback((cursor: InventoryCursor | null, isCurrent: () => boolean) => {
    if (!search.trim() && !supplier.trim() && !item && !document.trim() && payment === 'all' && !from && !to) {
      return loadInventoryReceiptsPage(cursor);
    }
    const needle = searchText(search);
    const supplierNeedle = searchText(supplier);
    const documentNeedle = searchText(document);
    return loadFilteredInventoryPage(loadInventoryReceiptsPage, cursor, receiptCursor, (receipt) => {
      const day = bogotaDate(receipt.received_at);
      return (!to || day <= to)
        && (payment === 'all' || (receipt.purchase?.payment_status ?? 'legacy_unlinked') === payment)
        && (!supplierNeedle || searchText(receipt.supplier ?? '').includes(supplierNeedle))
        && (!documentNeedle || searchText(receipt.document_reference ?? '').includes(documentNeedle))
        && (!item || receipt.lines.some((line) => line.item_id === item))
        && (!needle || searchText([receipt.supplier, receipt.document_reference, receipt.notes, ...receipt.lines.map((line) => itemNames.get(line.item_id)?.name)].join(' ')).includes(needle));
    }, 20, isCurrent, from ? (receipt) => bogotaDate(receipt.received_at) < from : undefined);
  }, [search, supplier, item, document, payment, from, to, itemNames]);
  const invalidRange = Boolean(from && to && from > to);
  const pages = useInventoryPages(JSON.stringify(filters), refreshVersion, loadPage, receiptCursor, data.can_manage && !invalidRange);
  if (!data.can_manage) return <section className="mt-4"><h2 className={sectionTitle}>Entradas de mercancía</h2><StateCard title="Consulta restringida">Las entradas y sus costos están disponibles para administración y caja.</StateCard></section>;
  return <section className="mt-4">
    <div className={sectionHeading}><h2 className={sectionTitle}>Entradas de mercancía</h2><button className={primaryButton} onClick={onReceive}>Registrar entrada</button></div>
    <div className={filterGrid}>
      <Field label="Buscar entrada"><input className={filterInput} value={search} onChange={(event) => update({ search: event.target.value })} placeholder="Proveedor, documento, artículo o nota" /></Field>
      <Field label="Proveedor"><input className={filterInput} value={supplier} onChange={(event) => update({ supplier: event.target.value })} /></Field>
      <Field label="Documento"><input className={filterInput} value={document} onChange={(event) => update({ document: event.target.value })} /></Field>
      <FilterItem data={data} value={item} onChange={(value) => update({ item: value })} />
      <Field label="Estado de pago"><select className={filterInput} value={payment} onChange={(event) => update({ payment: event.target.value })}>
        <option value="all">Todos</option><option value="paid">Pagadas</option><option value="pending">Pendientes</option><option value="legacy_unlinked">Histórico sin pago registrado</option>
      </select></Field>
      <DateRange from={from} to={to} onChange={update} />
      <ResetFilters onClick={() => { setFilters(receiptDefaults); pages.reset(); }} />
    </div>
    {invalidRange ? <PageError message="La fecha inicial debe ser anterior o igual a la fecha final." /> : <PageResults pages={pages} loadingLabel="Cargando entradas…" empty="No hay entradas con estos filtros.">
      <div className="mt-3 space-y-2">
        {pages.rows.map((receipt) => {
          const total = receipt.total_cost ?? receipt.purchase?.total_amount;
          const articleCount = new Set(receipt.lines.map((line) => line.item_id)).size;
          const paymentLabel = receipt.purchase ? purchasePaymentLabel(receipt.purchase) : 'Pago sin registrar';
          const paymentStatus = receipt.purchase?.payment_status;
          const tone = paymentStatus === 'paid' ? 'success' : paymentStatus === 'pending' ? 'warning' : 'neutral';
          return <details key={receipt.id} className={`${panelSurface} group`}>
            <summary className={`${disclosureSummary} grid grid-cols-2 items-center gap-x-3 gap-y-2 px-3 py-2.5 text-sm text-mist lg:grid-cols-[1.2fr_1.2fr_1fr_auto_1fr_1.4fr_auto]`}>
              <time dateTime={receipt.received_at}>{dateTime(receipt.received_at)}</time>
              <strong className="break-words text-ivory">{receipt.supplier || 'Proveedor sin registrar'}</strong>
              <span className="break-words">{receipt.document_reference || 'Sin documento'}</span>
              <span>{articleCount} {articleCount === 1 ? 'artículo' : 'artículos'}</span>
              <strong className="tabular-nums text-cyanGlow lg:text-right">{total == null ? 'Costo sin registrar' : money(total)}</strong>
              <span><InventoryTag tone={tone}>{paymentLabel}</InventoryTag></span>
              <span className={`${disclosureAction} col-span-2 lg:col-span-1`}><DisclosureChevron /><span className="group-open:hidden">Ver detalle</span><span className="hidden group-open:inline">Ocultar detalle</span></span>
            </summary>
            <div className="space-y-2 border-t border-white/10 p-3 text-sm text-mist">
              <p className="break-words">{receipt.received_by}{receipt.purchase && ` · Compra #${receipt.purchase.id.slice(0, 8)} · ${purchaseLinkLabel(receipt.purchase)}`}{receipt.expense_movement_id && ` · Gasto #${receipt.expense_movement_id.slice(0, 8)}`}</p>
              {receipt.notes && <p className="whitespace-pre-wrap break-words">{receipt.notes}</p>}
              {receipt.lines.map((line) => {
                const receiptItem = itemNames.get(line.item_id);
                const unit = line.content_unit_snapshot ?? receiptItem?.base_unit ?? 'unit';
                const quantity = (value: number) => formatInventoryQuantity(value, unit, receiptItem?.precision_scale);
                const applied = line.submission_allocations?.length
                  ? line.submission_allocations.reduce((sum, allocation) => sum + Number(allocation.applied_quantity), 0)
                  : Number(line.applied_submission_quantity ?? 0);
                const excess = Math.max(Number(line.base_quantity) - applied, 0);
                return <div key={line.id} className={`${insetSurface} space-y-1 px-3 py-2`}>
                  <p className="font-semibold text-ivory">{receiptItem?.name ?? line.item_id} · {line.presentation_name_snapshot || 'Unidad base directa'}</p>
                  <p>{line.package_quantity != null && line.content_per_package_snapshot != null && <>{inventoryDecimal.format(line.package_quantity)} envases × {quantity(line.content_per_package_snapshot)} = </>}<strong>{quantity(line.base_quantity)} recibidos</strong></p>
                  {(line.submission_line_id || applied > 0) && <p>Aplicado a solicitudes: {quantity(applied)}{excess > 0 && ` · Excedente: ${quantity(excess)}`}</p>}
                  <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-3 sm:text-right">
                    <div><dt>Por presentación</dt><dd className="tabular-nums text-ivory">{line.actual_package_cost == null ? '—' : money(line.actual_package_cost)}</dd></div>
                    <div><dt>Total</dt><dd className="tabular-nums text-ivory">{line.line_total_cost == null ? '—' : money(line.line_total_cost)}</dd></div>
                    <div><dt>Por unidad base</dt><dd className="tabular-nums text-ivory">{line.base_unit_cost == null ? '—' : unitMoney(line.base_unit_cost)}</dd></div>
                  </dl>
                </div>;
              })}
            </div>
          </details>;
        })}
      </div>
    </PageResults>}
  </section>;
}

const inventoryDecimal = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 3 });
const pendingStatuses = ['sent', 'partially_approved', 'approved', 'partially_received'];
const reviewStatuses = pendingStatuses.slice(0, 2);
const requestDefaults = { scope: 'pending' as 'pending' | 'review' | 'all', kind: 'all' as 'all' | InventorySubmissionKind, status: 'all', search: '' };

function RequestsTab({ data, area, busy, onCreate, onRun, onReceive, refreshVersion, metric }: {
  data: InventoryData;
  area: InventoryArea | null;
  busy: boolean;
  onCreate: () => void;
  onRun: (payload: Record<string, unknown>, message: string) => Promise<void>;
  onReceive: (submission: InventorySubmission) => void;
  refreshVersion: number;
  metric: object | null;
}) {
  const [filters, setFilters] = useState(() => ({ ...requestDefaults, scope: metric ? 'review' as const : requestDefaults.scope, area: area ?? 'all' }));
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const { scope, kind, status, area: areaFilter, search } = filters;
  const activeStatuses = scope === 'review' ? reviewStatuses : pendingStatuses;
  const update = (patch: Partial<typeof filters>) => setFilters((current) => ({ ...current, ...patch }));
  useEffect(() => {
    if (metric) setFilters({ ...requestDefaults, scope: 'review', area: area ?? 'all' });
  }, [metric, area]);

  const itemNames = useMemo(() => new Map(data.items.map((item) => [item.id, item.name])), [data.items]);
  const loadPage = useCallback((cursor: InventoryCursor | null, isCurrent: () => boolean) => {
    const requestedStatus = status === 'all' ? (scope === 'all' ? null : 'pending') : (scope === 'all' ? status : `pending_${status}`);
    const load = (before: InventoryCursor | null) => loadInventorySubmissionsPage(kind === 'all' ? null : kind, requestedStatus, areaFilter === 'all' ? null : areaFilter, before);
    const needle = searchText(search);
    if (!needle && scope !== 'review') return load(cursor);
    return loadFilteredInventoryPage(load, cursor, submissionCursor, (entry) => {
      if (scope === 'review' && !reviewStatuses.includes(entry.status)) return false;
      const lines = entry.lines.map((line) => `${itemNames.get(line.item_id) ?? line.item_name} ${parseInventorySubmissionLineNotes(line.notes).notes}`);
      return searchText([entry.created_by, entry.notes, ...lines].join(' ')).includes(needle);
    }, 20, isCurrent);
  }, [scope, kind, status, areaFilter, search, itemNames]);

  const pages = useInventoryPages(JSON.stringify(filters), refreshVersion, loadPage, submissionCursor);
  const replenishmentLineKey = pages.rows.filter((entry) => entry.kind === 'replenishment').flatMap((entry) => entry.lines.map((line) => line.id)).join(',');
  const [receiptHistory, setReceiptHistory] = useState<{ key: string; entries: Record<string, InventorySubmissionReceiptApplication[]> } | null>(null);
  useEffect(() => {
    if (!replenishmentLineKey) return;
    let active = true;
    void loadInventorySubmissionReceiptHistory(replenishmentLineKey.split(',')).then((entries) => {
      if (active) setReceiptHistory({ key: replenishmentLineKey, entries });
    }).catch(() => {
      if (active) setReceiptHistory({ key: replenishmentLineKey, entries: {} });
    });
    return () => { active = false; };
  }, [replenishmentLineKey, refreshVersion]);

  const review = (entry: InventorySubmission, reviewStatus: 'approved' | 'partially_approved' | 'rejected') => {
    const lines = entry.lines.map((line) => ({
      line_id: line.id,
      approved_quantity: reviewStatus === 'rejected' ? 0 : Number(amounts[line.id] ?? line.requested_quantity ?? line.observed_quantity ?? 0),
    }));
    return onRun({ action: 'review_submission', submission_id: entry.id, status: reviewStatus, notes: reviewStatus === 'rejected' ? 'Rechazada desde Inventario' : 'Revisada desde Inventario', lines },
      reviewStatus === 'rejected' ? 'Solicitud rechazada.' : 'Solicitud revisada.');
  };
  return <section className="mt-4">
    <div className={sectionHeading}><h2 className={sectionTitle}>Solicitudes, conteos y daños</h2><button className={primaryButton} onClick={onCreate}>Nuevo reporte</button></div>
    <div className={filterGrid}>
      <Field label="Buscar reportes"><input className={filterInput} value={search} onChange={(event) => update({ search: event.target.value })} placeholder="Artículo, nota o usuario" /></Field>
      <Field label="Vista"><select className={filterInput} value={scope} onChange={(event) => update({ scope: event.target.value as typeof scope, status: 'all' })}>
        <option value="pending">Pendientes</option><option value="all">Todos</option><option value="review">Pendientes de revisión</option>
      </select></Field>
      <Field label="Tipo"><select className={filterInput} value={kind} onChange={(event) => update({ kind: event.target.value as typeof kind })}>
        <option value="all">Todos</option><option value="replenishment">Reposición</option><option value="count">Conteo</option><option value="damage">Daño</option>
      </select></Field>
      <Field label="Estado"><select className={filterInput} value={status} onChange={(event) => update({ status: event.target.value })}>
        <option value="all">Todos</option>{Object.entries(inventoryStatusLabels).filter(([value]) => scope === 'all' || activeStatuses.includes(value)).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></Field>
      <AreaFilter data={data} value={areaFilter} disabled={Boolean(area)} onChange={(value) => update({ area: value })} />
      <ResetFilters onClick={() => { setFilters({ ...requestDefaults, area: area ?? 'all' }); pages.reset(); }} />
    </div>
    <PageResults pages={pages} loadingLabel="Cargando solicitudes…" empty="No hay reportes con estos filtros.">
      <div className="mt-3 space-y-2">
        {pages.rows.map((entry) => {
          const canEdit = data.can_manage && reviewStatuses.includes(entry.status);
          const history = receiptHistory?.key === replenishmentLineKey ? receiptHistory.entries : null;
          return <article key={entry.id} className={`${panelSurface} relative overflow-hidden px-3 py-2 pl-4`}>
            <InventorySubmissionStage kind={entry.kind} status={entry.status} compact />
            <div className={sectionHeading}>
              <div><p className="font-semibold text-ivory">{submissionKindLabels[entry.kind]} · {inventoryAreaName(data.areas, entry.area)}</p><p className="break-all text-xs text-mist">{dateTime(entry.created_at)} · {entry.created_by}</p></div>
              <InventoryStatusBadge status={entry.status}/>
            </div>
            <div className="mt-2 space-y-1.5">
              {entry.lines.map((line) => <SubmissionLineDetails key={line.id} data={data} entry={entry} line={{ ...line, item_name: itemNames.get(line.item_id) ?? line.item_name }}
                applications={history?.[line.id] ?? []} receiptHistoryLoading={entry.kind === 'replenishment' && !history}
                amount={amounts[line.id]} canEdit={canEdit} onAmountChange={(value) => setAmounts((current) => ({ ...current, [line.id]: value }))} />)}
            </div>
            {entry.notes && <p className="mt-2 break-words text-sm text-mist">{entry.notes}</p>}
            {entry.status === 'draft' && <button disabled={busy} className={`${tableButton} mt-2`} onClick={() => void onRun({ action: 'send_submission', submission_id: entry.id }, 'Reporte enviado para revisión.')}>Enviar borrador</button>}
            {canEdit && <div className="mt-2 flex flex-wrap gap-2">
              <button disabled={busy} className={primaryButton} onClick={() => void review(entry, 'approved')}>{entry.kind === 'count' ? 'Revisar conteo' : entry.kind === 'damage' ? 'Revisar daño' : 'Aprobar'}</button>
              {entry.kind === 'replenishment' && <button disabled={busy} className={tableButton} onClick={() => void review(entry, 'partially_approved')}>Aprobar parcial</button>}
              <button disabled={busy} className={dangerButton} onClick={() => void review(entry, 'rejected')}>Rechazar</button>
            </div>}
            {data.can_manage && entry.kind === 'replenishment' && ['approved', 'partially_received'].includes(entry.status) && entry.lines.some((line) => Number(line.approved_quantity ?? 0) > Number(line.received_quantity ?? 0))
              && <button disabled={busy} className={`${primaryButton} mt-2`} onClick={() => onReceive(entry)}>Registrar recepción</button>}
          </article>;
        })}
      </div>
    </PageResults>
  </section>;
}

function SubmissionLineDetails({ data, entry, line, applications, receiptHistoryLoading, amount, canEdit, onAmountChange }: { data: InventoryData; entry: InventorySubmission; line: InventorySubmission['lines'][number]; applications: InventorySubmissionReceiptApplication[]; receiptHistoryLoading: boolean; amount: string | undefined; canEdit: boolean; onAmountChange: (value: string) => void }) {
  const parsedNotes = parseInventorySubmissionLineNotes(line.notes);
  const item = data.items.find((candidate) => candidate.id === line.item_id);
  const requested = Number(line.requested_quantity ?? 0);
  const receiptSummary=summarizeInventorySubmissionReceiptApplications(line,applications);
  const unit=item?.base_unit??parsedNotes.presentation?.content_unit??'unit'; const precision=item?.precision_scale??3;
  if(entry.kind==='replenishment') return <div className={`${insetSurface} p-3 text-sm`}><strong className="text-ivory">{line.item_name}</strong>{parsedNotes.presentation?<div className="mt-1 text-mist"><p>Presentación solicitada: {parsedNotes.presentation.package_quantity} × {parsedNotes.presentation.presentation_name}</p><p>Equivale a: {formatInventoryQuantity(requested,unit,precision)}</p></div>:null}<div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 rounded-[0.7rem] border border-white/8 bg-black/15 p-3 text-xs"><p className="text-mist">Solicitado<strong className="mt-1 block text-ivory">{formatInventoryQuantity(requested,unit,precision)}</strong></p><p className="text-mist">Aprobado<strong className="mt-1 block text-ivory">{receiptSummary.approved_quantity==null?'Pendiente':formatInventoryQuantity(receiptSummary.approved_quantity,unit,precision)}</strong></p><p className="text-mist">Recibido<strong className="mt-1 block text-emerald-200">{formatInventoryQuantity(receiptSummary.received_quantity,unit,precision)}</strong></p><p className="text-mist">Pendiente por recibir<strong className="mt-1 block text-cyanGlow">{receiptSummary.pending_quantity==null?'Pendiente de aprobación':formatInventoryQuantity(receiptSummary.pending_quantity,unit,precision)}</strong></p></div>{parsedNotes.notes?<p className="mt-2 text-xs text-mist">{parsedNotes.notes}</p>:null}<details className={`${insetSurface} group mt-2 px-3 py-2`}><summary className={`${disclosureSummary} ${disclosureAction}`}><DisclosureChevron /> Historial de recepciones{receiptHistoryLoading?'':` · ${applications.length}`}</summary>{receiptHistoryLoading?<p className="mt-2 text-xs text-mist">Cargando historial…</p>:applications.length?<div className="mt-2 space-y-2 border-t border-white/8 pt-2">{applications.map((application)=><div key={`${application.receipt_id}-${application.receipt_line_id}`} className="text-xs text-mist"><p className="font-semibold text-ivory">{dateTime(application.received_at)} · {formatInventoryQuantity(Number(application.applied_quantity),unit,precision)}</p><p className="mt-1">Presentación: {application.presentation_name_snapshot??'Unidad base directa'}{application.package_quantity==null?'':` · ${application.package_quantity} envase(s)`}</p><p className="mt-1">{application.purchase_id?`Compra ${application.purchase_id.slice(0,8)}`:application.document_reference?`Documento ${application.document_reference}`:`Recepción ${application.receipt_id.slice(0,8)}`}</p></div>)}</div>:<p className="mt-2 text-xs text-mist">Aún no hay recepciones vinculadas.</p>}</details></div>;
  const observed = line.observed_quantity;
  const registered = line.reference_balance;
  const difference = observed == null || registered == null ? null : Number(observed) - Number(registered);
  const quantity = (value: number | null) => value == null ? '—' : formatInventoryQuantity(value, unit, precision);
  return <div className={`${insetSurface} grid grid-cols-2 items-start gap-2 px-3 py-2 text-sm text-mist lg:grid-cols-[minmax(8rem,1fr)_repeat(4,minmax(0,auto))]`}>
    <div className="col-span-2 lg:col-span-1"><strong className="text-ivory">{line.item_name}</strong>{parsedNotes.notes && <p className="break-words text-xs">{parsedNotes.notes}</p>}</div>
    <p>Existencia registrada<strong className="block text-ivory">{quantity(registered)}</strong></p>
    {entry.kind === 'count' ? <>
      <p>Cantidad observada<strong className="block text-ivory">{quantity(observed)}</strong></p>
      <p>Diferencia<strong className={difference != null && difference < 0 ? 'block text-rose-200' : 'block text-ivory'}>{difference != null && difference > 0 ? '+' : ''}{quantity(difference)}</strong></p>
    </> : <p>Cantidad reportada<strong className="block text-ivory">{quantity(line.requested_quantity)}</strong></p>}
    {canEdit ? <Field label="Cantidad aprobada"><input aria-label={`Cantidad aprobada ${line.item_name}`} className={filterInput} value={amount ?? String(line.requested_quantity ?? line.observed_quantity ?? 0)} onChange={(event) => onAmountChange(event.target.value)} /></Field>
      : <p>Aprobado<strong className="block text-ivory">{line.approved_quantity == null ? 'Pendiente' : quantity(line.approved_quantity)}</strong></p>}
  </div>;
}

type HistorySortField = 'date' | 'item' | 'movement' | 'quantity' | 'cost' | 'actor';
const historySortFields: InventorySortField<HistorySortField>[] = [
  { field: 'date', label: 'Fecha' },
  { field: 'item', label: 'Artículo' },
  { field: 'movement', label: 'Movimiento' },
  { field: 'quantity', label: 'Cantidad', numeric: true },
  { field: 'cost', label: 'Costo rastreado', numeric: true },
  { field: 'actor', label: 'Responsable' },
];
const historyDefaults = { item: '', area: 'all', movement: '', actor: '', from: '', to: '', order: 'date:desc' as InventoryOrder<HistorySortField> };
const historyPageSize = 50;

function previousInventoryMonth(month: string) {
  const [year, number] = month.split('-').map(Number);
  return number === 1 ? `${String(year - 1).padStart(4, '0')}-12` : `${String(year).padStart(4, '0')}-${String(number - 1).padStart(2, '0')}`;
}

function MovementReference({ row }: { row: InventoryMovement }) {
  const sources: Array<[string, unknown]> = [
    ['Compra', row.metadata.purchase_id],
    ['Recepción', row.receipt_id ?? row.metadata.receipt_id],
    ['Pedido', row.order_id],
    ['Línea POS', row.order_item_id],
    ['Solicitud', row.submission_id ?? row.metadata.submission_id],
    ['Jornada', row.sales_session_id],
  ];
  const references = sources.flatMap(([label, value]) => typeof value === 'string' && value ? [{ label, value }] : []);
  const allocations = Array.isArray(row.metadata.submission_allocations) ? row.metadata.submission_allocations : [];
  const requestLines = allocations.flatMap((entry) => typeof entry?.submission_line_id === 'string' ? [entry.submission_line_id as string] : []);
  if (!references.length && !requestLines.length) return <>{row.movement_type === 'purchase_receipt' ? 'Compra registrada' : 'Operación interna'}</>;
  return <ul className="text-xs">
    {references.map(({ label, value }) => <li key={label} title={value}>{label} #{value.slice(0, 8)}</li>)}
    {requestLines.map((value) => <li key={value} title={value}>Línea de solicitud #{value.slice(0, 8)}</li>)}
  </ul>;
}

function HistoryTab({ data, refreshVersion }: { data: InventoryData; refreshVersion: number }) {
  const [month, setMonth] = useState(inventoryMonthValue);
  const [filters, setFilters] = useState(historyDefaults);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const update = (patch: Partial<typeof filters>) => { setExportError(null); setFilters((current) => ({ ...current, ...patch })); };
  const { item, area, movement, actor, from, to, order } = filters;
  const dateRange = Boolean(from || to);
  const newestMonth = dateRange ? (to || (from > bogotaToday() ? from : bogotaToday())).slice(0, 7) : month;
  const oldestMonth = from ? from.slice(0, 7) : newestMonth;
  const invalidRange = Boolean(from && to && from > to);
  const items = useMemo(() => new Map(data.items.map((row) => [row.id, row])), [data.items]);
  const matches = useCallback((row: InventoryMovement) => {
    const day = bogotaDate(row.occurred_at);
    return (!from || day >= from) && (!to || day <= to)
      && (!item || row.item_id === item)
      && (area === 'all' || Boolean(items.get(row.item_id)?.areas.includes(area)))
      && (!movement || row.movement_type === movement)
      && searchText(row.actor).includes(searchText(actor));
  }, [from, to, item, area, movement, actor, items]);
  const filtered = Boolean(dateRange || item || area !== 'all' || movement || actor.trim());

  const months = useMemo(() => new Map<string, Promise<InventoryMovement[]>>(), [newestMonth, oldestMonth, refreshVersion, data.can_manage]);
  const loadOrderedRows = useMemo(() => {
    let orderedRows: InventoryMovement[] | undefined;
    const [field, direction] = order.split(':');
    const descending = direction === 'desc';

    return async (isCurrent: () => boolean) => {
      if (orderedRows) return orderedRows;
      const rows: InventoryMovement[] = [];
      for (let currentMonth = newestMonth; currentMonth >= oldestMonth && isCurrent(); currentMonth = previousInventoryMonth(currentMonth)) {
        const key = currentMonth;
        let monthRows = months.get(key);
        if (!monthRows) {
          monthRows = loadInventoryMovementExport(key).catch((reason) => {
            months.delete(key);
            throw reason;
          });
          months.set(key, monthRows);
        }
        for (const row of await monthRows) {
          if (matches(row)) rows.push(row);
        }
      }
      if (!isCurrent()) return [];
      // The export already returns each month in descending date and ID order.
      orderedRows = field === 'date' ? rows.reverse() : rows.sort((a, b) => {
        switch (field) {
          case 'item':
            return compareInventoryText(items.get(a.item_id)?.name ?? a.item_name, items.get(b.item_id)?.name ?? b.item_name, descending);
          case 'movement':
            return compareInventoryText(movementLabels[a.movement_type] ?? a.movement_type, movementLabels[b.movement_type] ?? b.movement_type, descending);
          case 'actor':
            return compareInventoryText(a.actor, b.actor, descending);
          case 'quantity':
            return compareInventoryQuantities(a.quantity_delta, b.quantity_delta, a.base_unit_snapshot, b.base_unit_snapshot, descending);
          case 'cost':
            return compareInventoryNumbers(a.tracked_value_delta == null ? null : Math.abs(a.tracked_value_delta),
              b.tracked_value_delta == null ? null : Math.abs(b.tracked_value_delta), descending);
          default:
            return 0;
        }
      });
      return orderedRows;
    };
  }, [order, newestMonth, oldestMonth, matches, items, months]);

  const defaultOrder = order === historyDefaults.order;
  const loadPage = useCallback(async (cursor: InventoryCursor | null, isCurrent: () => boolean) => {
    if (!defaultOrder) {
      const rows = await loadOrderedRows(isCurrent);
      const start = cursor ? rows.findIndex((row) => row.id === cursor.id) + 1 : 0;
      return { rows: rows.slice(start, start + historyPageSize), has_more: rows.length > start + historyPageSize };
    }
    if (!filtered) return loadInventoryMovementsPage(month, cursor);
    const load = async (before: InventoryCursor | null) => {
      const cursorMonth = before ? bogotaDate(before.timestamp).slice(0, 7) : newestMonth;
      for (let currentMonth = cursorMonth; currentMonth >= oldestMonth && isCurrent(); currentMonth = previousInventoryMonth(currentMonth)) {
        const result = await loadInventoryMovementsPage(currentMonth, currentMonth === cursorMonth ? before : null);
        if (result.rows.length) return { ...result, has_more: result.has_more || currentMonth > oldestMonth };
      }
      return { rows: [], has_more: false };
    };
    return loadFilteredInventoryPage(load, cursor, movementCursor, matches, historyPageSize, isCurrent);
  }, [defaultOrder, loadOrderedRows, filtered, month, newestMonth, oldestMonth, matches]);

  const pages = useInventoryPages(JSON.stringify([month, filters, defaultOrder ? null : refreshVersion]), refreshVersion, loadPage, movementCursor, !invalidRange);
  const exportCsv = async () => {
    setExporting(true);
    setExportError(null);
    try {
      if (!filtered) {
        const rows = await loadInventoryMovementExport(month);
        downloadInventoryCsv(`inventario-${month}.csv`, inventoryMovementCsv(rows));
        return;
      }
      const rows: InventoryMovement[] = [];
      for (let currentMonth = newestMonth; currentMonth >= oldestMonth; currentMonth = previousInventoryMonth(currentMonth)) {
        const monthRows = await loadInventoryMovementExport(currentMonth);
        rows.push(...monthRows.filter(matches));
      }
      const period = newestMonth === oldestMonth ? newestMonth : `${oldestMonth}_${newestMonth}`;
      downloadInventoryCsv(`inventario-${period}.csv`, inventoryMovementCsv(rows));
    } catch (reason) {
      setExportError(reason instanceof Error ? reason.message : 'No se pudo exportar el historial.');
    } finally {
      setExporting(false);
    }
  };
  const sortFields = historySortFields.filter(({ field }) => field !== 'cost' || data.can_manage);
  const sortBy = (next: InventoryOrder<HistorySortField>) => update({ order: next });
  const columns = [...sortFields.map(({ field, label, numeric }) =>
    sortableColumn(label, order, `${field}:asc`, `${field}:desc`, sortBy, numeric)), 'Referencia'];
  return <section className="mt-4">
    <div className={sectionHeading}><h2 className={sectionTitle}>Historial inmutable</h2>
      <button className={ghostButton} disabled={exporting || invalidRange} onClick={() => void exportCsv()}>{exporting ? 'Exportando…' : 'Exportar CSV'}</button>
    </div>
    <div className={filterGrid}>
      <Field label="Mes"><input className={filterInput} type="month" value={dateRange ? '' : month} onChange={(event) => { setMonth(event.target.value || inventoryMonthValue()); update({ from: '', to: '' }); }} /></Field>
      <DateRange from={from} to={to} onChange={update} />
      <FilterItem data={data} value={item} onChange={(value) => update({ item: value })} />
      <AreaFilter data={data} value={area} onChange={(value) => update({ area: value })} />
      <Field label="Movimiento"><select className={filterInput} value={movement} onChange={(event) => update({ movement: event.target.value })}>
        <option value="">Todos</option>{Object.entries(movementLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></Field>
      <Field label="Responsable"><input className={filterInput} value={actor} onChange={(event) => update({ actor: event.target.value })} /></Field>
      <MobileInventoryOrder<HistorySortField> label="Ordenar historial" options={sortFields} value={order} onChange={sortBy} />
      <ResetFilters onClick={() => { setMonth(inventoryMonthValue()); setFilters(historyDefaults); setExportError(null); pages.reset(); }} />
    </div>
    {exportError && <PageError message={exportError} />}
    {invalidRange ? <PageError message="La fecha inicial debe ser anterior o igual a la fecha final." /> :
      <PageResults pages={pages} loadingLabel="Cargando movimientos…" empty="No hay movimientos con estos filtros." keepChildren>
        <InventoryTable label="Historial de movimientos" columns={columns}>
          {pages.rows.map((row) => {
            const article = items.get(row.item_id);
            const quantity = Number(row.quantity_delta);
            const costOrigin = row.movement_type === 'initial_count' ? 'Valoración inicial'
              : row.movement_type === 'purchase_receipt' ? 'Compra registrada' : null;
            return <tr key={row.id} className={tableRow}>
              <InventoryCell label="Fecha"><time dateTime={row.occurred_at}>{dateTime(row.occurred_at)}</time></InventoryCell>
              <InventoryCell label="Artículo"><strong className="text-ivory">{article?.name ?? row.item_name}</strong></InventoryCell>
              <InventoryCell label="Movimiento"><span className="text-ivory">{movementLabels[row.movement_type] ?? row.movement_type}</span><span className="block text-xs">{row.reason}</span></InventoryCell>
              <InventoryCell label="Cantidad" numeric><strong className={quantity < 0 ? 'text-rose-200' : 'text-emerald-200'}>{quantity > 0 ? '+' : ''}{formatInventoryQuantity(quantity, row.base_unit_snapshot, article?.precision_scale)}</strong></InventoryCell>
              {data.can_manage && <InventoryCell label="Costo rastreado" numeric>{row.tracked_value_delta == null ? 'Sin costo conocido' : money(Math.abs(Number(row.tracked_value_delta)))}
                {row.unit_cost_snapshot != null && costOrigin && <span className={`block text-xs ${row.movement_type === 'initial_count' ? 'text-amber-100' : 'text-emerald-200'}`}>{costOrigin}</span>}
              </InventoryCell>}
              <InventoryCell label="Responsable">{row.actor}</InventoryCell>
              <InventoryCell label="Referencia"><MovementReference row={row} /></InventoryCell>
            </tr>;
          })}
        </InventoryTable>
      </PageResults>}
  </section>;
}

const menuAvailabilityOptions = {
  'visible-available': { label: 'Visibles y disponibles', visible: true, disponible: true },
  'visible-unavailable': { label: 'Visibles y no disponibles', visible: true, disponible: false },
  'hidden-available': { label: 'No visibles y disponibles', visible: false, disponible: true },
  'hidden-unavailable': { label: 'No visibles y no disponibles', visible: false, disponible: false },
};

function menuProductsWithPreparationArea(products: InventoryData['menu_items']) {
  return products.map((product) => ({ ...product, area: derivePreparationAreaFromProductType(product.tipo) }));
}

const marginBands = [
  { key: 'green', label: '60 % o más', minimum: 60, color: 'bg-emerald-300/15 text-emerald-100' },
  { key: 'blue', label: '50 % a menos de 60 %', minimum: 50, color: 'bg-sky-300/15 text-sky-100' },
  { key: 'yellow', label: '40 % a menos de 50 %', minimum: 40, color: 'bg-amberGlow/15 text-amber-100' },
  { key: 'red', label: 'Menos de 40 %', minimum: -Infinity, color: 'bg-rose-300/15 text-rose-100' },
];
const unknownMargin = { key: 'unknown', label: 'Sin margen calculable', color: 'bg-white/10 text-mist' };
const percent = new Intl.NumberFormat('es-CO', { style: 'percent', maximumFractionDigits: 1 });
const marginBand = (value: number | null) => value == null ? unknownMargin : marginBands.find(({ minimum }) => value >= minimum) ?? unknownMargin;
type RecipeMetric = 'calculated_cost' | 'price' | 'gross_profit' | 'estimated_margin';
const recipeSortableFields: Array<{ field: RecipeMetric | 'name'; label: string }> = [
  { field: 'name', label: 'Nombre' }, { field: 'calculated_cost', label: 'Costo' }, { field: 'price', label: 'Precio' },
  { field: 'gross_profit', label: 'Utilidad bruta' }, { field: 'estimated_margin', label: 'Margen bruto' },
];
const recipeDefaults = {
  search: '', status: 'all' as InventoryMenuRecipeStatus | 'all', availability: 'visible-available' as keyof typeof menuAvailabilityOptions | 'all',
  preparationArea: 'all', category: 'all', subcategory: 'all', margin: 'all', order: 'name:asc',
};

function recipeRange(rows: InventoryMenuRecipeRow[], field: RecipeMetric) {
  let min: number | null = null;
  let max: number | null = null;
  let unknown = false;
  for (const row of rows) {
    const value = row[field];
    if (value == null) {
      unknown = true;
    } else {
      min = min == null ? value : Math.min(min, value);
      max = max == null ? value : Math.max(max, value);
    }
  }
  return { min, max, unknown };
}

function MarginValue({ value }: { value: number | null }) {
  const { color } = marginBand(value);
  return <span className={`inline-block rounded px-1.5 py-0.5 ${color}`}>{value == null ? 'Sin calcular' : percent.format(value / 100)}</span>;
}

function RecipeRange({ group, field }: { group: InventoryMenuRecipeRow[]; field: RecipeMetric }) {
  const { min, max, unknown } = recipeRange(group, field);
  const estimate = group.some((row) => row.cost_status === 'partial' && row[field] != null) && field !== 'price';
  const renderValue = (value: number | null) => field === 'estimated_margin' ? <MarginValue value={value} /> : value == null ? 'Sin calcular' : money(value);
  return <>
    <span>{renderValue(min)}{min !== max && <> – {renderValue(max)}</>}</span>
    {min != null && (unknown || estimate) && <span className="block text-xs text-mist">{[
      estimate ? 'Estimación parcial' : '', unknown ? 'Incluye valores sin calcular' : '',
    ].filter(Boolean).join(' · ')}</span>}
  </>;
}

function MenuRecipesTab({ data, onConfigure }: { data: InventoryData; onConfigure: (menuKey: string) => void }) {
  const [filters, setFilters] = useState(recipeDefaults);
  const [expandedProducts, setExpandedProducts] = useState<Record<string, boolean>>({});
  const [catalog, setCatalog] = useState(new Map<string, string>());
  const [catalogError, setCatalogError] = useState(false);
  const update = (patch: Partial<typeof filters>) => setFilters((current) => ({ ...current, ...patch }));
  const { search, status, availability, preparationArea, category, subcategory, margin, order } = filters;

  useEffect(() => {
    let active = true;
    void loadAdminMenuCollectionFromSupabase().then(({ items }) => {
      if (!active) return;
      setCatalog(new Map(items.flatMap((item) => item.sourceKey ? [[item.sourceKey, item.subgrupo?.trim() ?? '']] : [])));
      setCatalogError(false);
    }).catch(() => { if (active) setCatalogError(true); });
    return () => { active = false; };
  }, [data.menu_items]);

  const products = useMemo(() => menuProductsWithPreparationArea(data.menu_items).map((product) => ({
    ...product, category: product.tipo.trim() || 'Sin categoría', subcategory: catalog.get(product.source_key) ?? '',
  })), [data.menu_items, catalog]);
  const preparationAreas = [...new Set<string>(['bar', 'kitchen', ...products.map((item) => item.area)])];
  const categories = [...new Set(products.map((product) => product.category))].sort((a, b) => a.localeCompare(b, 'es'));
  const subcategories = [...new Set(products.filter((product) => category === 'all' || product.category === category).map((product) => product.subcategory))].sort((a, b) => a.localeCompare(b, 'es'));
  const rows = useMemo(() => {
    const selection = availability === 'all' ? null : menuAvailabilityOptions[availability];
    const needle = searchText(search);
    const matching = products.filter((item) =>
      (preparationArea === 'all' || item.area === preparationArea)
      && (category === 'all' || item.category === category)
      && (subcategory === 'all' || item.subcategory === subcategory)
      && (!selection || (item.visible === selection.visible && item.disponible === selection.disponible))
      && searchText(item.name).includes(needle));
    return buildInventoryMenuRecipeRows(matching, data.recipes, data.items, data.option_groups);
  }, [availability, data.items, data.option_groups, data.recipes, preparationArea, category, subcategory, search, products]);

  const byProduct = new Map<string, typeof rows>();
  for (const row of rows) {
    const group = byProduct.get(row.source_key);
    if (group) group.push(row);
    else byProduct.set(row.source_key, [row]);
  }
  const matchingMargin = (row: InventoryMenuRecipeRow) => margin === 'all' || marginBand(row.estimated_margin).key === margin;
  const matchingStatus = (group: typeof rows, target: typeof status) => group.some((row) => matchingMargin(row) && (target === 'all' || row.status === target));
  const groups = [...byProduct.values()];
  const [sortField, direction] = order.split(':') as [RecipeMetric | 'name', 'asc' | 'desc'];
  const descending = direction === 'desc';
  const filtered = groups.filter((group) => matchingStatus(group, status)).sort((a, b) => {
    const byName = a[0].name.localeCompare(b[0].name, 'es', { sensitivity: 'base' });
    if (sortField === 'name') return descending ? -byName : byName;
    const bound = descending ? 'max' : 'min';
    return compareInventoryNumbers(recipeRange(a, sortField)[bound], recipeRange(b, sortField)[bound], descending) || byName;
  });
  const sortBy = (next: string) => update({ order: next });
  const sortColumn = (label: string, field: RecipeMetric | 'name') =>
    sortableColumn(label, order, `${field}:asc`, `${field}:desc`, sortBy, field !== 'name');
  const columns = [
    sortColumn('Producto', 'name'), 'Categoría', 'Área', 'Estado de receta',
    sortColumn('Costo vigente', 'calculated_cost'),
    sortColumn('Precio de venta', 'price'),
    sortColumn('Utilidad bruta', 'gross_profit'),
    sortColumn('Margen bruto', 'estimated_margin'),
    'Acciones',
  ];
  return <section className="mt-4">
    <h2 className={sectionTitle}>Consumo del menú</h2>
    <div className="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-4">
      <Metric label="Productos filtrados" value={String(filtered.length)} pressed={status === 'all'} onClick={() => update({ status: 'all' })} />
      {(['configured', 'partial', 'missing'] as const).map((value) =>
        <Metric key={value} label={value === 'configured' ? 'Configurados' : inventoryMenuRecipeStatusLabels[value]}
          value={String(groups.filter((group) => matchingStatus(group, value)).length)} pressed={status === value}
          onClick={() => update({ status: status === value ? 'all' : value })} />)}
    </div>
    <div className={filterGrid}>
      <Field label="Buscar producto"><input aria-label="Buscar producto del menú" className={filterInput} value={search} onChange={(event) => update({ search: event.target.value })} placeholder="Nombre del producto" /></Field>
      <Field label="Estado de receta"><select aria-label="Filtrar recetas por estado" className={filterInput} value={status} onChange={(event) => update({ status: event.target.value as typeof status })}>
        <option value="all">Todos</option>{Object.entries(inventoryMenuRecipeStatusLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></Field>
      <Field label="Visibilidad y disponibilidad"><select aria-label="Visibilidad y disponibilidad" className={filterInput} value={availability} onChange={(event) => update({ availability: event.target.value as typeof availability })}>
        {Object.entries(menuAvailabilityOptions).map(([value, option]) => <option key={value} value={value}>{option.label}</option>)}<option value="all">Todos</option>
      </select></Field>
      <Field label="Área de preparación"><select aria-label="Área de preparación" className={filterInput} value={preparationArea} onChange={(event) => update({ preparationArea: event.target.value })}>
        <option value="all">Todas las áreas</option>{preparationAreas.map((area) => <option key={area} value={area}>{inventoryAreaName(data.areas, area)}</option>)}
      </select></Field>
      <Field label="Categoría"><select className={filterInput} value={category} onChange={(event) => update({ category: event.target.value, subcategory: 'all' })}>
        <option value="all">Todas</option>{categories.map((value) => <option key={value} value={value}>{value}</option>)}
      </select></Field>
      <Field label="Subcategoría"><select className={filterInput} value={subcategory} disabled={catalogError || !catalog.size} onChange={(event) => update({ subcategory: event.target.value })}>
        <option value="all">Todas</option>{subcategories.map((value) => <option key={value} value={value}>{value || 'Sin subcategoría'}</option>)}
      </select></Field>
      <Field label="Rango de margen"><select className={filterInput} value={margin} onChange={(event) => update({ margin: event.target.value })}>
        <option value="all">Todos</option>{[...marginBands, unknownMargin].map(({ key, label }) => <option key={key} value={key}>{label}</option>)}
      </select></Field>
      <div className="lg:hidden">
        <Field label="Orden"><select aria-label="Ordenar consumo del menú" className={filterInput} value={order} onChange={(event) => sortBy(event.target.value)}>
          {recipeSortableFields.flatMap(({ field, label }) => [<option key={`${field}:asc`} value={`${field}:asc`}>{label} · ascendente</option>, <option key={`${field}:desc`} value={`${field}:desc`}>{label} · descendente</option>])}
        </select></Field>
      </div>
      <ResetFilters onClick={() => setFilters(recipeDefaults)} />
    </div>
    {catalogError && <PageError message="No se pudieron consultar las subcategorías del catálogo." />}
    {filtered.length > 0 ? <InventoryTable label="Consumo del menú" columns={columns}>
      {filtered.map((group) => {
        const product = group[0];
        const expanded = Boolean(expandedProducts[product.source_key]);
        return <Fragment key={product.source_key}>
          <tr className={tableRow}>
            <InventoryCell label="Producto" primary>
              <strong className="text-ivory">{product.name}</strong>
              {product.selections ? <button type="button" aria-expanded={expanded} className={`${disclosureAction} mt-1 flex w-fit`}
                onClick={() => setExpandedProducts((current) => ({ ...current, [product.source_key]: !expanded }))}>
                <ChevronDown aria-hidden="true" className={`h-3.5 w-3.5 shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`} />
                <span>{expanded ? 'Ocultar' : 'Ver'} {group.length} {group.length === 1 ? 'combinación' : 'combinaciones'}</span>
              </button> : <span className="block text-xs">{inventoryRecipeIngredients(product.components)}</span>}
            </InventoryCell>
            <InventoryCell label="Categoría">{product.category}{product.subcategory && <span className="block text-xs">{product.subcategory}</span>}</InventoryCell>
            <InventoryCell label="Área">{inventoryAreaName(data.areas, product.area)}</InventoryCell>
            <InventoryCell label="Estado de receta"><div className="flex flex-wrap gap-1">
              {[...new Set(group.map((row) => row.status))].map((value) => <InventoryRecipeStatusBadge key={value} status={value} />)}
            </div></InventoryCell>
            <InventoryCell label="Costo vigente" numeric><RecipeRange group={group} field="calculated_cost" /></InventoryCell>
            <InventoryCell label="Precio de venta" numeric><RecipeRange group={group} field="price" /></InventoryCell>
            <InventoryCell label="Utilidad bruta" numeric><RecipeRange group={group} field="gross_profit" /></InventoryCell>
            <InventoryCell label="Margen bruto" numeric><RecipeRange group={group} field="estimated_margin" /></InventoryCell>
            <InventoryCell label="Acciones"><button className={tableButton} onClick={() => onConfigure(product.source_key)}>Configurar</button></InventoryCell>
          </tr>
          {expanded && group.map((row) => <RecipeCombination key={recipeSelectionKey(row.selections)} row={row} />)}
        </Fragment>;
      })}
    </InventoryTable> : <StateCard title="Sin resultados">No hay productos con estos filtros.</StateCard>}
  </section>;
}

function RecipeCombination({ row }: { row: InventoryMenuRecipeRow }) {
  const selection = formatRecipeSelections(row.selections) || 'Sin opciones seleccionadas';
  return <tr className="ml-3 grid grid-cols-2 gap-2 rounded-[1.1rem] border border-cyanGlow/20 bg-cyanGlow/[0.035] p-3 lg:table-row lg:rounded-none lg:border-x-0 lg:border-b-0 lg:border-t-white/[0.07] lg:p-0">
    <th scope="row" className="col-span-2 block min-w-0 text-left align-top font-normal lg:table-cell lg:border-l-2 lg:border-l-cyanGlow/30 lg:py-2 lg:pl-4 lg:pr-2.5">
      <div className="flex items-start gap-2">
        <CornerDownRight aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyanGlow/70" />
        <div className="min-w-0">
          <span className="font-semibold text-ivory">{selection}</span>
          <span className="block text-xs text-mist">{inventoryRecipeIngredients(row.components)}</span>
        </div>
      </div>
    </th>
    <td colSpan={2} className="hidden lg:table-cell" />
    <InventoryCell label="Estado de receta"><InventoryRecipeStatusBadge status={row.status} /></InventoryCell>
    <InventoryCell label="Costo vigente" numeric><RecipeRange group={[row]} field="calculated_cost" /></InventoryCell>
    <InventoryCell label="Precio de venta" numeric><RecipeRange group={[row]} field="price" /></InventoryCell>
    <InventoryCell label="Utilidad bruta" numeric><RecipeRange group={[row]} field="gross_profit" /></InventoryCell>
    <InventoryCell label="Margen bruto" numeric><RecipeRange group={[row]} field="estimated_margin" /></InventoryCell>
    <td className="hidden lg:table-cell" />
  </tr>;
}

function InventoryRecipeStatusBadge({ status }: { status: InventoryMenuRecipeStatus }) {
  const tones = { missing: 'neutral', configured: 'success', partial: 'warning' } as const;
  return <InventoryTag tone={tones[status]}>{inventoryMenuRecipeStatusLabels[status]}</InventoryTag>;
}

function inventoryRecipeIngredients(components: InventoryMenuRecipeRow['components']) {
  if (!components.length) return '—';
  const visible = components.slice(0, 4).map((component) => component.quantity_base == null ? component.name : `${component.name} ${formatInventoryQuantity(component.quantity_base, component.unit)}`);
  return `${visible.join(', ')}${components.length > 4 ? ` +${components.length - 4}` : ''}`;
}

type ConfigurationSortField = 'name' | 'area' | 'minimum_quantity' | 'target_quantity' | 'last_unit_cost' | 'presentations';
const configurationSortFields: InventorySortField<ConfigurationSortField>[] = [
  { field: 'name', label: 'Artículo' },
  { field: 'area', label: 'Área' },
  { field: 'minimum_quantity', label: 'Mínimo', numeric: true },
  { field: 'target_quantity', label: 'Objetivo', numeric: true },
  { field: 'last_unit_cost', label: 'Último costo unitario', numeric: true },
  { field: 'presentations', label: 'Presentaciones' },
];
const configurationDefaults = {
  search: '', area: 'all', usageType: 'all', active: 'all', noCost: false, noPresentation: false,
  order: 'name:asc' as InventoryOrder<ConfigurationSortField>,
};

function ConfigurationTab({ data, onAction, onEditItem, onEditPresentation, onEditArea }: {
  data: InventoryData;
  onAction: (modal: Modal, itemId?: string) => void;
  onEditItem: (item: InventoryItem) => void;
  onEditPresentation: (presentation: InventoryData['presentations'][number]) => void;
  onEditArea: (area: InventoryAreaDefinition) => void;
}) {
  const [filters, setFilters] = useState(configurationDefaults);
  const update = (patch: Partial<typeof filters>) => setFilters((current) => ({ ...current, ...patch }));
  const { search, area, usageType, active, noCost, noPresentation, order } = filters;
  const byItem = useMemo(() => {
    const map = new Map<string, InventoryData['presentations']>();
    for (const presentation of data.presentations) {
      const group = map.get(presentation.item_id);
      if (group) group.push(presentation);
      else map.set(presentation.item_id, [presentation]);
    }
    return map;
  }, [data.presentations]);
  const needle = searchText(search);
  const areaLabel = (item: InventoryItem) => item.areas.map((code) => inventoryAreaName(data.areas, code)).join(' · ') || 'Sin área';
  const [field, direction] = order.split(':') as [ConfigurationSortField, 'asc' | 'desc'];
  const descending = direction === 'desc';
  const filteredItems = data.items.filter((item) => (
    (inventoryItemMatchesSearch(item, search) || byItem.get(item.id)?.some((entry) => searchText(entry.name).includes(needle)))
    && (area === 'all' || item.areas.includes(area))
    && (usageType === 'all' || item.usage_type === usageType)
    && (active === 'all' || item.active === (active === 'active'))
    && (!noCost || item.last_unit_cost == null)
    && (!noPresentation || !byItem.has(item.id))
  )).sort((a, b) => {
    const byName = compareInventoryText(a.name, b.name);
    switch (field) {
      case 'name':
        return descending ? -byName : byName;
      case 'area':
        return compareInventoryText(areaLabel(a), areaLabel(b), descending) || byName;
      case 'minimum_quantity':
      case 'target_quantity':
        return compareInventoryQuantities(a[field], b[field], a.base_unit, b.base_unit, descending) || byName;
      case 'last_unit_cost':
        return compareInventoryNumbers(a.last_unit_cost, b.last_unit_cost, descending) || byName;
      case 'presentations':
        return compareInventoryNumbers(byItem.get(a.id)?.length ?? 0, byItem.get(b.id)?.length ?? 0, descending) || byName;
    }
  });
  const sortBy = (next: InventoryOrder<ConfigurationSortField>) => update({ order: next });
  const columns = [...configurationSortFields.map(({ field, label, numeric }) =>
    sortableColumn(label, order, `${field}:asc`, `${field}:desc`, sortBy, numeric)), 'Acciones'];
  return <section className="mt-4">
    <div className={sectionHeading}>
      <h2 className={sectionTitle}>Configuración administrativa</h2>
      <div className="flex flex-wrap gap-2">
        <button className={ghostButton} onClick={() => XLSX.writeFile(createInventoryTemplateWorkbook(), 'plantilla-inventario-zafiro.xlsx')}>Descargar plantilla</button>
        <button className={ghostButton} onClick={() => onAction('export')}>Exportar inventario actual</button>
        <button className={primaryButton} onClick={() => onAction('import')}>Importar inventario</button>
      </div>
    </div>
    <details className={`${panelSurface} group mt-3`}>
      <summary className={`${disclosureSummary} flex items-center justify-between gap-2 px-3 py-2.5 font-semibold text-ivory`}>Áreas de inventario <DisclosureChevron /></summary>
      <div className="space-y-2 border-t border-white/10 p-3">
        <button className={tableButton} onClick={() => onAction('area')}>Crear área</button>
        <ul className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
          {data.areas.map((entry) => <li key={entry.code} className={`${insetSurface} flex flex-wrap items-center justify-between gap-2 p-2 text-sm`}>
            <div><strong className="text-ivory">{entry.name}</strong><p className="text-xs text-mist">{entry.code} · {entry.active ? 'Activa' : 'Inactiva'}{entry.system_protected && ' · Área del POS'}</p></div>
            <button className={tableButton} onClick={() => onEditArea(entry)}>Editar</button>
          </li>)}
        </ul>
      </div>
    </details>
    <div className={filterGrid}>
      <Field label="Buscar artículos y presentaciones"><input aria-label="Buscar artículos configurados" className={filterInput} value={search} onChange={(event) => update({ search: event.target.value })} placeholder="Nombre o código" /></Field>
      <AreaFilter data={data} value={area} onChange={(value) => update({ area: value })} />
      <Field label="Tipo"><select aria-label="Filtrar configuración por tipo" className={filterInput} value={usageType} onChange={(event) => update({ usageType: event.target.value })}>
        <option value="all">Todos</option><option value="consumable">Consumibles</option><option value="operational">Operativos</option>
      </select></Field>
      <Field label="Estado"><select aria-label="Filtrar configuración por estado" className={filterInput} value={active} onChange={(event) => update({ active: event.target.value })}>
        <option value="all">Todos</option><option value="active">Activos</option><option value="inactive">Inactivos</option>
      </select></Field>
      <div className={checkboxFilters}>
        <InventoryCheckbox label="Sin costo registrado" checked={noCost} onChange={(checked) => update({ noCost: checked })} />
        <InventoryCheckbox label="Sin presentaciones" checked={noPresentation} onChange={(checked) => update({ noPresentation: checked })} />
      </div>
      <MobileInventoryOrder<ConfigurationSortField> label="Ordenar configuración" options={configurationSortFields} value={order} onChange={sortBy} />
      <ResetFilters onClick={() => setFilters(configurationDefaults)} />
    </div>
    <div className={`${sectionHeading} mt-3`}>
      <p className="text-xs text-mist">{filteredItems.length} de {data.items.length} artículos</p>
      <div className="flex flex-wrap gap-2">
        <button className={tableButton} onClick={() => onAction('item')}>Crear artículo</button>
        <button className={tableButton} onClick={() => onAction('presentation')}>Crear presentación</button>
      </div>
    </div>
    {filteredItems.length > 0 ? <InventoryTable label="Artículos configurados" columns={columns}>
      {filteredItems.map((item) => {
        const presentations = byItem.get(item.id) ?? [];
        return <tr key={item.id} className={tableRow}>
          <InventoryCell label="Artículo" primary><strong className="text-ivory">{item.name}</strong><span className="block text-xs">{inventoryUnitLabels[item.base_unit]}{!item.active && ' · Inactivo'}</span></InventoryCell>
          <InventoryCell label="Área">{areaLabel(item)}</InventoryCell>
          <InventoryCell label="Mínimo" numeric>{formatConfiguredInventoryQuantity(item.minimum_quantity, item.base_unit, item.precision_scale)}</InventoryCell>
          <InventoryCell label="Objetivo" numeric>{formatConfiguredInventoryQuantity(item.target_quantity, item.base_unit, item.precision_scale)}</InventoryCell>
          <InventoryCell label="Último costo unitario" numeric>{item.last_unit_cost == null ? 'Sin costo registrado' : unitMoney(item.last_unit_cost)}</InventoryCell>
          <InventoryCell label="Presentaciones">{presentations.length > 0 ? <details className="group">
            <summary className={`${disclosureSummary} ${disclosureAction}`}><DisclosureChevron /> {presentations.length} {presentations.length === 1 ? 'presentación' : 'presentaciones'}</summary>
            <ul className="mt-2 space-y-1">
              {presentations.map((row) => <li key={row.id}><button className={`${insetSurface} w-full px-2.5 py-1.5 text-left text-sm transition hover:border-cyanGlow/35 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyanGlow`} onClick={() => onEditPresentation(row)}>
                <span className="block font-semibold">{row.name}{!row.active && ' · Inactiva'}</span>
                <span className="block text-xs text-mist">{formatInventoryQuantity(row.content_per_package, row.content_unit)} · Costo sugerido: {row.suggested_package_cost == null ? 'Sin registrar' : money(row.suggested_package_cost)}</span>
              </button></li>)}
            </ul>
          </details> : 'Sin presentaciones'}</InventoryCell>
          <InventoryCell label="Acciones"><div className="flex flex-wrap gap-1.5">
            <button className={tableButton} onClick={() => onEditItem(item)}>Editar</button>
            <button className={tableButton} onClick={() => onAction('presentation', item.id)}>+ Crear presentación</button>
          </div></InventoryCell>
        </tr>;
      })}
    </InventoryTable> : <StateCard title="Sin resultados">No hay artículos configurados con estos filtros.</StateCard>}
  </section>;
}

function InventoryExportDialog({ onClose }: { onClose: () => void }) {
  const [includeConfiguration, setIncludeConfiguration] = useState(true);
  const [includeProfitability, setIncludeProfitability] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const canDownload = includeConfiguration || includeProfitability;

  const download = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canDownload || exporting) return;
    setExporting(true);
    setError('');
    try {
      const [configuration, data] = await Promise.all([
        includeConfiguration ? loadInventoryConfiguration() : null,
        includeProfitability ? loadInventorySections(['items', 'recipes', 'menu_items', 'areas']) : null,
      ]);
      let profitability = null;
      if (data) {
        const { areas, items, recipes, menu_items } = data;
        if (!data.can_configure || !areas || !items || !recipes || !menu_items) {
          throw new Error('No se pudo consultar la rentabilidad del menú.');
        }
        const products = menuProductsWithPreparationArea(menu_items).map((product) => ({
          ...product,
          preparation_area: inventoryAreaName(areas, product.area),
        }));
        profitability = buildInventoryMenuRecipeRows(products, recipes, items, data.option_groups);
      }
      const workbook = createInventoryExportWorkbook(configuration, profitability);
      XLSX.writeFile(workbook, includeConfiguration ? 'inventario-configurado-zafiro.xlsx' : 'rentabilidad-menu-zafiro.xlsx');
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo exportar el inventario.');
    } finally {
      setExporting(false);
    }
  };

  return <Dialog title="Exportar inventario actual" compact>
    <form className="space-y-4" onSubmit={(event) => void download(event)} onKeyDown={(event) => { if (event.key === 'Escape' && !exporting) onClose(); }}>
      <fieldset aria-label="Contenido del Excel" className="space-y-2" disabled={exporting}>
        <label className="flex items-center gap-3 rounded-[0.9rem] border border-white/10 px-3 py-3 text-sm text-ivory">
          <input type="checkbox" className={dialogCheckbox} autoFocus checked={includeConfiguration} onChange={(event) => setIncludeConfiguration(event.target.checked)} />
          Configuración del inventario
        </label>
        <label className="flex items-center gap-3 rounded-[0.9rem] border border-white/10 px-3 py-3 text-sm text-ivory">
          <input type="checkbox" className={dialogCheckbox} checked={includeProfitability} onChange={(event) => setIncludeProfitability(event.target.checked)} />
          Incluir análisis de costos y rentabilidad del menú
        </label>
      </fieldset>
      {error ? <PageError message={error} /> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={ghostButton} disabled={exporting} onClick={onClose}>Cancelar</button>
        <button type="submit" className={primaryButton} disabled={exporting || !canDownload}>{exporting ? 'Descargando…' : 'Descargar Excel'}</button>
      </div>
    </form>
  </Dialog>;
}

function ReceiveDialog({ data, initialItemId, initialSubmission, pendingRefreshVersion, busy, onClose, onSave }: DialogProps & { data: InventoryData; initialItemId: string | null; initialSubmission: InventorySubmission | null; pendingRefreshVersion: number }) {
  const lockedItem=initialItemId?data.items.find((item)=>item.id===initialItemId):undefined;
  const [lines,setLines]=useState<InventoryPurchaseDraftLine[]>(()=>initialSubmission?createInventoryPurchaseLinesForSubmission(data,initialSubmission):[createInventoryPurchaseLine(data,initialItemId??undefined)]);
  const [pendingSubmissions,setPendingSubmissions]=useState<InventorySubmission[]|null>(null);
  const [pendingLoading,setPendingLoading]=useState(true); const [pendingError,setPendingError]=useState<string|null>(null); const [submissionNotice,setSubmissionNotice]=useState<string|null>(null);
  const [cashData,setCashData]=useState<CashData|null>(null); const [cashError,setCashError]=useState<string|null>(null);
  const [supplier,setSupplier]=useState(''); const [documentRef,setDocumentRef]=useState(''); const [notes,setNotes]=useState('');
  const [paymentOrigin,setPaymentOrigin]=useState<'register'|'business'|'owner'|'unpaid'>('unpaid'); const [method,setMethod]=useState<keyof typeof methods>('bank_transfer');
  useEffect(()=>{let active=true;void loadCash().then((cash)=>{if(active)setCashData(cash);}).catch((reason)=>{if(active)setCashError(reason instanceof Error?reason.message:'No se pudo consultar la caja.');});return()=>{active=false;};},[]);
  useEffect(()=>{let active=true;setPendingLoading(true);setPendingError(null);void loadInventoryPendingReplenishments().then((pending)=>{if(active)setPendingSubmissions(pending);}).catch((reason)=>{if(active)setPendingError(reason instanceof Error?reason.message:'No se pudieron cargar las solicitudes aprobadas.');}).finally(()=>{if(active)setPendingLoading(false);});return()=>{active=false;};},[pendingRefreshVersion]);
  const total=inventoryPurchaseTotal(data,lines); const activeSession=cashData?.sessions.find((session)=>session.status==='open'); const activeRegister=activeSession?cashData?.registers.find((register)=>register.sales_session_id===activeSession.id&&!register.closed_at):undefined;
  const paid=paymentOrigin!=='unpaid'; const valid=inventoryPurchaseLinesValid(data,lines)&&(!paid||total!=null&&total>0)&&(paymentOrigin!=='register'||Boolean(activeSession&&activeRegister));
  if(lockedItem&&!lockedItem.tracking_started_at)return <Dialog title="Registrar entrada" onClose={onClose}><div className="space-y-4"><p className="font-semibold text-ivory">{lockedItem.name}</p><div role="alert" className="rounded-[0.9rem] border border-amberGlow/30 bg-amberGlow/[0.08] p-4 text-sm text-amber-100">Primero registra el conteo inicial de este artículo. La restricción de recepción se mantiene hasta iniciar su seguimiento.</div><div className="flex justify-end"><button type="button" className={ghostButton} onClick={onClose}>Cerrar</button></div></div></Dialog>;
  const submit=(event:FormEvent)=>{event.preventDefault();if(!valid)return;void onSave({action:'purchase',source:'inventory',payment_origin:paymentOrigin,session:paymentOrigin==='register'?activeSession?.id:null,method:paymentOrigin==='register'?'cash':method,concept:'Compra de insumos',date:bogotaToday(),received_at:new Date().toISOString(),supplier,document_reference:documentRef,notes,total_cost:total,lines:buildInventoryPurchaseLines(data,lines)},paymentOrigin==='unpaid'?'Entrada guardada como compra pendiente de pago.':'Compra, gasto y entrada guardados una sola vez.');};
  return <Dialog title="Registrar entrada" onClose={onClose}><form onSubmit={submit} className="space-y-5">
    {initialSubmission?<p className="rounded-[0.8rem] border border-cyanGlow/25 bg-cyanGlow/[0.07] p-3 text-sm text-mist">Recepción vinculada a la solicitud seleccionada. Se muestran solo las cantidades pendientes; puedes registrar una parte o elegir la presentación realmente comprada.</p>:null}
    {pendingLoading?<p className="text-sm text-cyanGlow">Actualizando solicitudes pendientes…</p>:null}{submissionNotice?<p role="status" className="rounded-[0.8rem] border border-amberGlow/25 bg-amberGlow/[0.07] p-3 text-sm text-amber-100">{submissionNotice}</p>:null}
    <InventoryPurchaseLinesEditor data={data} lines={lines} setLines={setLines} lockedFirstItemId={initialItemId} pendingSubmissions={pendingSubmissions} pendingError={pendingError} onSubmissionNotice={setSubmissionNotice} autoSelectPendingSubmissions={!initialSubmission}/>
    <div className="rounded-[1rem] border border-cyanGlow/20 bg-cyanGlow/[0.06] p-4"><p className="text-sm text-mist">Total productos</p><p className="mt-1 text-xl text-ivory">{total==null?'Completa los costos':money(total)}</p></div>
    <Field label="¿Cómo se pagó esta compra?"><select aria-label="Origen de pago de la compra" className={inputClass} value={paymentOrigin} onChange={(event)=>setPaymentOrigin(event.target.value as typeof paymentOrigin)}><option value="register">Caja del local</option><option value="business">Fondos del negocio fuera de caja</option><option value="owner">Dinero de un propietario</option><option value="unpaid">Solo registrar inventario / pago pendiente</option></select></Field>
    {paid&&paymentOrigin!=='register'?<Field label="Método de pago"><select className={inputClass} value={method} onChange={(event)=>setMethod(event.target.value as keyof typeof methods)}>{Object.entries(methods).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></Field>:null}
    {paymentOrigin==='register'?<p className={`rounded-[0.8rem] border p-3 text-sm ${activeSession&&activeRegister?'border-emerald-300/20 bg-emerald-300/[0.06] text-emerald-100':'border-rose-300/25 bg-rose-300/[0.08] text-rose-100'}`}>{activeSession&&activeRegister?`Se descontará del efectivo de ${activeSession.session_label}.`:'No hay una jornada abierta con caja registrada. Elige otro origen o completa la caja.'}</p>:paymentOrigin==='unpaid'?<p className="text-sm text-mist">Se actualizará inventario sin crear un gasto pagado.</p>:<p className="text-sm text-mist">Se registrará el gasto con origen “{origins[paymentOrigin]}” sin disminuir el efectivo físico de caja.</p>}
    {cashError&&paymentOrigin==='register'?<PageError message={cashError}/>:null}
    <div className="grid gap-3 sm:grid-cols-2"><Field label="Proveedor (opcional)"><input className={inputClass} value={supplier} onChange={(event)=>setSupplier(event.target.value)}/></Field><Field label="Documento (opcional)"><input className={inputClass} value={documentRef} onChange={(event)=>setDocumentRef(event.target.value)}/></Field></div>
    <Field label="Observación"><textarea className={inputClass} rows={2} value={notes} onChange={(event)=>setNotes(event.target.value)}/></Field>
    <DialogButtons busy={busy} onClose={onClose} label={paid?'Guardar compra y entrada':'Guardar entrada'} disabled={!valid}/>
  </form></Dialog>;
}

function SubmissionDialog({ data, area, busy, onClose, onSave }: DialogProps & { data: InventoryData; area: PosInventoryArea | null }) {
  const activeAreas = data.areas.filter((entry) => entry.active);
  const [kind, setKind] = useState<InventorySubmissionKind>('replenishment');
  const [submissionStatus, setSubmissionStatus] = useState<'draft' | 'sent'>('sent');
  const [selectedArea, setArea] = useState<InventoryArea>(area ?? activeAreas[0]?.code ?? '');
  const available = filterInventoryItemsByArea(data.items, selectedArea);
  const [lines, setLines] = useState(() => [{ key: 0, itemId: available[0]?.id ?? '', quantity: '' }]);
  const nextKey = useRef(1);
  const [notes, setNotes] = useState('');
  const counting = kind === 'count';
  const visibleLines = counting ? lines : lines.slice(0, 1);
  const valid = Boolean(selectedArea) && visibleLines.every((line) => line.quantity !== '' && available.some((item) => item.id === line.itemId))
    && new Set(visibleLines.map((line) => line.itemId)).size === visibleLines.length;
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!valid) return;
    void onSave({
      action: 'submit', kind, area: selectedArea, status: submissionStatus, notes,
      lines: visibleLines.map((line) => ({ item_id: line.itemId, [counting ? 'observed_quantity' : 'requested_quantity']: Number(line.quantity), notes })),
    }, submissionStatus === 'draft' ? 'Borrador guardado.' : 'Reporte enviado para revisión.');
  };
  const updateLine = (key: number, patch: Partial<(typeof lines)[number]>) => setLines((current) => current.map((line) => line.key === key ? { ...line, ...patch } : line));
  const nextItem = available.find((item) => !lines.some((line) => line.itemId === item.id));
  return <Dialog title="Nuevo reporte de inventario" onClose={onClose}>
    <form className="space-y-4" onSubmit={save}>
      <Field label="Tipo"><select className={inputClass} value={kind} onChange={(event) => {
        const next = event.target.value as InventorySubmissionKind;
        setKind(next);
        if (next !== 'count') setLines((current) => current.slice(0, 1));
      }}><option value="replenishment">Solicitud de reposición</option><option value="count">Conteo físico</option><option value="damage">Daño o pérdida</option></select></Field>
      {!area && <Field label="Área"><select className={inputClass} value={selectedArea} onChange={(event) => {
        setArea(event.target.value);
        const itemId = filterInventoryItemsByArea(data.items, event.target.value)[0]?.id ?? '';
        setLines([{ key: nextKey.current++, itemId, quantity: '' }]);
      }}>{activeAreas.map((entry) => <option key={entry.code} value={entry.code}>{entry.name}</option>)}</select></Field>}
      {visibleLines.map((line, index) => {
        const options = available.filter((item) => !visibleLines.some((entry) => entry.key !== line.key && entry.itemId === item.id));
        const item = available.find((entry) => entry.id === line.itemId);
        return <div key={line.key} className="grid gap-2 rounded-xl border border-white/10 p-3 sm:grid-cols-[1fr_1fr]">
          <Field label="Artículo"><SearchableInventoryItemSelect items={options} value={line.itemId} ariaLabel={index === 0 ? 'Buscar artículo para reporte' : `Buscar artículo ${index + 1} para reporte`} onChange={(itemId) => updateLine(line.key, itemId === line.itemId ? { itemId } : { itemId, quantity: '' })} /></Field>
          <div>
            <Field label={counting ? 'Cantidad física observada' : 'Cantidad'}><input className={inputClass} type="number" min="0" step="0.001" required value={line.quantity} onChange={(event) => updateLine(line.key, { quantity: event.target.value })} /></Field>
            {item && <p className="mt-1 text-xs text-mist">Existencia registrada: {formatInventoryQuantity(item.balance, item.base_unit, item.precision_scale)}</p>}
            {counting && lines.length > 1 && <button type="button" className={`${tableButton} mt-2`} onClick={() => setLines((current) => current.filter((entry) => entry.key !== line.key))}>Quitar artículo</button>}
          </div>
        </div>;
      })}
      {counting && <button type="button" className={tableButton} disabled={!nextItem} onClick={() => {
        if (nextItem) {
          const line = { key: nextKey.current++, itemId: nextItem.id, quantity: '' };
          setLines((current) => [...current, line]);
        }
      }}>Añadir artículo al conteo</button>}
      <Field label="Notas"><textarea className={inputClass} rows={2} value={notes} onChange={(event) => setNotes(event.target.value)} /></Field>
      <Field label="Guardar como"><select className={inputClass} value={submissionStatus} onChange={(event) => setSubmissionStatus(event.target.value as typeof submissionStatus)}><option value="sent">Enviar a revisión</option><option value="draft">Guardar borrador</option></select></Field>
      <p className="text-sm text-mist">Enviar este reporte no cambia las existencias.</p>
      <DialogButtons busy={busy} onClose={onClose} label={submissionStatus === 'draft' ? 'Guardar borrador' : 'Enviar reporte'} disabled={!valid} />
    </form>
  </Dialog>;
}

function ItemDialog({ data,initial,busy,onClose,onSave,onDelete }: DialogProps & { data: InventoryData; initial: InventoryItem | null; onDelete:(id:string)=>void }) { const [name,setName]=useState(initial?.name??''); const [usageType,setUsageType]=useState<InventoryUsageType>(initial?.usage_type??'consumable'); const [unit,setUnit]=useState<InventoryUnit>(initial?.base_unit??'unit'); const [minimum,setMinimum]=useState(initial?.minimum_quantity==null?'':String(initial.minimum_quantity)); const [target,setTarget]=useState(initial?.target_quantity==null?'':String(initial.target_quantity)); const defaultArea=data.areas.find((entry)=>entry.active)?.code; const [areas,setAreas]=useState<InventoryArea[]>(initial?.areas??(defaultArea?[defaultArea]:[])); const selectableAreas=data.areas.filter((entry)=>entry.active||initial?.areas.includes(entry.code)); return <Dialog title={initial?'Editar artículo':'Crear artículo'} onClose={onClose}><form className="space-y-4" onSubmit={(e)=>{e.preventDefault();void onSave({action:'save_item',id:initial?.id,name,base_unit:unit,active:initial?.active??true,precision_scale:unit==='unit'?0:3,minimum_quantity:minimum||null,target_quantity:target||null,usage_type:usageType,areas},initial?'Artículo actualizado.':'Artículo creado. Registra su conteo inicial para activar seguimiento.');}}><Field label="Nombre"><input className={inputClass} required value={name} onChange={(e)=>setName(e.target.value)}/></Field><Field label="Unidad base"><select disabled={Boolean(initial)} className={inputClass} value={unit} onChange={(e)=>setUnit(e.target.value as InventoryUnit)}><option value="unit">Unidad</option><option value="gram">Gramo</option><option value="milliliter">Mililitro</option></select></Field><Field label="Tipo de uso"><select className={inputClass} value={usageType} onChange={(event)=>setUsageType(event.target.value as InventoryUsageType)}><option value="consumable">Consumible</option><option value="operational">Operativo</option></select><p className="mt-2 text-xs leading-5 text-mist">{usageType==='consumable'?'Puede participar en recetas y consumos automáticos.':'Se controla por existencias, conteos, daños y reposición, pero no se consume por ventas.'}</p></Field><div className="grid grid-cols-2 gap-3"><Field label="Mínimo"><input className={inputClass} type="number" min="0" step="0.001" value={minimum} onChange={(e)=>setMinimum(e.target.value)}/></Field><Field label="Objetivo"><input className={inputClass} type="number" min="0" step="0.001" value={target} onChange={(e)=>setTarget(e.target.value)}/></Field></div><Field label="Áreas responsables"><div className="grid gap-3 sm:grid-cols-2">{selectableAreas.map((area)=><label key={area.code} className={`flex gap-2 text-sm ${area.active?'text-mist':'text-mist/60'}`}><input type="checkbox" className={dialogCheckbox} checked={areas.includes(area.code)} disabled={!area.active} onChange={(e)=>setAreas((current)=>e.target.checked?[...new Set([...current,area.code])]:current.filter((value)=>value!==area.code))}/>{area.name}{area.active?'':' (inactiva, se conserva)'}</label>)}</div></Field>{initial?<button type="button" className={dangerButton} disabled={busy} onClick={()=>onDelete(initial.id)}>Eliminar artículo</button>:null}<DialogButtons busy={busy} onClose={onClose} label={initial?'Guardar cambios':'Crear artículo'} disabled={!name.trim()||!areas.length}/></form></Dialog>; }

function AreaDialog({ initial,busy,onClose,onSave,onDelete }: DialogProps & { initial: InventoryAreaDefinition | null; onDelete:(code:string)=>void }) { const [name,setName]=useState(initial?.name??''); const [code,setCode]=useState(initial?.code??''); const [active,setActive]=useState(initial?.active??true); const normalizeCode=(value:string)=>value.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,''); return <Dialog title={initial?'Editar área':'Crear área de inventario'} onClose={onClose}><form className="space-y-4" onSubmit={(event)=>{event.preventDefault();void onSave({action:'save_area',id:initial?.id,code:initial?.code??normalizeCode(code||name),name,active},initial?'Área actualizada.':'Área creada.');}}><Field label="Nombre"><input className={inputClass} required value={name} onChange={(event)=>{setName(event.target.value);if(!initial&&!code)setCode(normalizeCode(event.target.value));}} /></Field><Field label="Código estable"><input className={inputClass} required disabled={Boolean(initial)} value={code} onChange={(event)=>setCode(normalizeCode(event.target.value))} placeholder="ej. bodega" /></Field>{initial?<label className="flex items-center gap-3 text-sm text-mist"><input type="checkbox" className={dialogCheckbox} checked={active} disabled={initial.system_protected} onChange={(event)=>setActive(event.target.checked)}/> Área activa{initial.system_protected?' (protegida por el POS)':''}</label>:null}<p className="text-sm text-mist">El código no podrá cambiarse después. El área organiza inventario; no crea roles ni pantallas del POS.</p>{initial&&!initial.system_protected?<button type="button" className={dangerButton} disabled={busy} onClick={()=>onDelete(initial.code)}>Eliminar área</button>:null}<DialogButtons busy={busy} onClose={onClose} label={initial?'Guardar cambios':'Crear área'} disabled={!name.trim()||!normalizeCode(code||name)}/></form></Dialog>; }

function PresentationDialog({ data,initial,destinationId,busy,onClose,onSave,onDelete }: DialogProps & {data:InventoryData;destinationId?:string;initial:InventoryData['presentations'][number]|null;onDelete:(id:string)=>void}) {
  const [itemId,setItemId]=useState(initial?.item_id??destinationId??data.items[0]?.id??'');
  const [itemSearch,setItemSearch]=useState('');
  const selection=getInventoryItemSearchSelection(data.items,itemId,itemSearch);
  const item=data.items.find((row)=>row.id===itemId);
  const [name,setName]=useState(initial?.name??'');
  const [content,setContent]=useState(initial?String(initial.content_per_package):'');
  const initialCost=inventoryMoneyInput(formatInventoryMoneyInput(initial?.suggested_package_cost));
  const [costDisplay,setCostDisplay]=useState(initialCost.display);
  const [costValue,setCostValue]=useState<number|null>(initialCost.value);
  const [validationError,setValidationError]=useState<string|null>(null);
  const [createMode,setCreateMode]=useState(false);
  const [sourceId,setSourceId]=useState('');
  const [query,setQuery]=useState('');
  const [searching,setSearching]=useState(false);
  const pickerRef=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if (!searching) return;
    const closeOutside=(event:Event)=>{
      if (event.target instanceof Node && !pickerRef.current?.contains(event.target)) {
        setSearching(false);
        setQuery('');
      }
    };
    document.addEventListener('pointerdown',closeOutside,true);
    document.addEventListener('focusin',closeOutside);
    return ()=>{
      document.removeEventListener('pointerdown',closeOutside,true);
      document.removeEventListener('focusin',closeOutside);
    };
  },[searching]);
  const itemsById=useMemo(()=>new Map(data.items.map(row=>[row.id,row])),[data.items]);
  const unit=item?.base_unit;
  const options=useMemo(()=>{
    const groups=new Map<string,{name:string;content:number;articles:Map<string,string>}>();
    if (!unit) return [];
    for (const row of data.presentations) {
      const article=itemsById.get(row.item_id);
      if (!article || article.base_unit!==unit || row.content_unit!==unit) continue;
      const name=row.name.trim().replace(/\s+/g,' ');
      const content=Number(row.content_per_package);
      const key=JSON.stringify([name.toLocaleLowerCase('es'),content,unit]);
      let group=groups.get(key);
      if (!group) {
        group={name,content,articles:new Map()};
        groups.set(key,group);
      }
      group.articles.set(article.id,article.name);
    }
    return Array.from(groups,([key,{name,content,articles}])=>({
      key,name,content,articleNames:Array.from(articles.values()).join(', '),
      label:`${name} · ${content} ${inventoryUnitLabels[unit]} · ${articles.size} ${articles.size===1?'artículo':'artículos'}`,
    }));
  },[data.presentations,itemsById,unit]);
  const source=options.find(option=>option.key===sourceId);
  const search=query.trim().replace(/\s+/g,' ').toLocaleLowerCase('es');
  const matches=options.filter(option=>`${option.label} ${option.articleNames}`.toLocaleLowerCase('es').includes(search));
  const copyPresentation=(option:(typeof options)[number])=>{
    setSourceId(option.key); setName(option.name); setContent(String(option.content));
    setCostDisplay(''); setCostValue(null); setValidationError(null); setSearching(false); setQuery('');
  };
  const changeDestination=(id:string)=>{
    if (sourceId && itemsById.get(id)?.base_unit!==item?.base_unit) {
      setSourceId(''); setName(''); setContent(''); setCostDisplay(''); setCostValue(null);
    }
    setSearching(false); setQuery(''); setItemId(id);
  };
  const changeItemSearch=(value:string)=>{
    const nextSelection=getInventoryItemSearchSelection(data.items,itemId,value);
    setItemSearch(value);
    changeDestination(nextSelection.selectedItemId);
  };
  const save=(event:FormEvent)=>{event.preventDefault();const quantity=Number(content);if(!itemId||!item){setValidationError('Selecciona un artículo válido.');return;}if(!initial && !createMode && !source){setValidationError('Selecciona una presentación existente o activa Crear.');return;}if(!name.trim()){setValidationError('Escribe el nombre de la presentación.');return;}if(!Number.isFinite(quantity)||quantity<=0){setValidationError('Ingresa un contenido por paquete o envase mayor que cero.');return;}setValidationError(null);void onSave({action:'save_presentation',...(initial?{id:initial.id}:{}),item_id:itemId,name:name.trim(),content_per_package:quantity,content_unit:item.base_unit,suggested_package_cost:costValue,active:initial?.active??true},initial?'Presentación actualizada; las recepciones anteriores conservan conversión y costos.':'Presentación creada.');};
  return <Dialog title={initial?'Editar presentación':'Crear presentación de compra'} onClose={onClose}><form className="space-y-4" noValidate onSubmit={save}>{initial || destinationId?<Field label="Artículo"><div className={lockedValueClass}>{item?.name}</div></Field>:<><Field label="Buscar artículo"><input aria-label="Buscar artículo para presentación" className={inputClass} value={itemSearch} onChange={(event)=>changeItemSearch(event.target.value)} placeholder="Nombre o código" /></Field><Field label="Artículo"><select className={inputClass} value={itemId} disabled={!selection.options.length} onChange={(e)=>changeDestination(e.target.value)}>{selection.options.length?selection.options.map((row)=><option value={row.id} key={row.id}>{row.name}</option>):<option value="">Sin artículos coincidentes</option>}</select></Field></>}
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor="presentation-name" className="text-xs font-semibold uppercase tracking-[0.16em] text-mist">Nombre de la presentación</label>
        {!initial && <label className="flex cursor-pointer items-center gap-2 text-sm text-mist">
          <input type="checkbox" role="switch" className="peer sr-only" checked={createMode}
            onChange={e=>{setCreateMode(e.target.checked);setSearching(false);setQuery('');setValidationError(null);}}/>
          <span aria-hidden="true" className="h-4 w-8 rounded-full bg-white/20 p-0.5 peer-checked:bg-cyanGlow/60 peer-focus-visible:ring-2 peer-focus-visible:ring-cyanGlow"><span className={`block h-3 w-3 rounded-full bg-ivory transition-transform ${createMode?'translate-x-4':''}`}/></span>Crear
        </label>}
      </div>
      {initial || createMode ? <input id="presentation-name" className={inputClass} value={name} onChange={e=>setName(e.target.value)} placeholder="Ej. Paquete x6 o Bolsa 200 g"/> :
        <div ref={pickerRef}>
          <input id="presentation-name" className={inputClass} placeholder="Buscar presentación existente..."
            value={searching?query:(source?name:'')} onFocus={()=>setSearching(true)} onClick={()=>setSearching(true)}
            onChange={e=>{setQuery(e.target.value);setSearching(true);}}
            onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();if(searching && matches.length===1)copyPresentation(matches[0]);}}}/>
          {searching && <div className="mt-1 max-h-48 overflow-y-auto rounded-xl border border-white/10 bg-black/30">
            {matches.map(option=><button key={option.key} type="button" className="block min-h-11 w-full px-3 py-2 text-left text-sm text-ivory hover:bg-white/10 focus:bg-white/10"
              onMouseDown={e=>e.preventDefault()}
              onClick={()=>{
                copyPresentation(option);
                pickerRef.current?.querySelector('input')?.blur();
              }}>{option.label}<span className="block truncate text-xs text-mist" title={option.articleNames}>{option.articleNames}</span></button>)}
            {!matches.length && <p className="p-3 text-sm text-mist">Sin coincidencias. Activa Crear para escribir un nombre.</p>}
          </div>}
          {source && <p className="mt-1 text-xs text-mist">En uso por: {source.articleNames}</p>}
        </div>}
    </div>
    <Field label={`Contenido por paquete/envase en ${item?inventoryUnitLabels[item.base_unit]:'unidad base'}`}><input className={inputClass} type="number" min="0.001" step="0.001" value={content} onChange={(e)=>setContent(e.target.value)}/></Field><Field label="Costo sugerido por paquete o envase (COP, opcional)"><input className={inputClass} inputMode="decimal" value={costDisplay} onChange={(e)=>{const formatted=inventoryMoneyInput(e.target.value);setCostDisplay(formatted.display);setCostValue(formatted.value);}} placeholder="7.000"/></Field><p className="text-sm text-mist">El costo sugerido solo precarga futuras recepciones. La unidad coincide con la base del artículo; no se convierten gramos y mililitros. Editar nombre, conversión o sugerencia no cambia recepciones históricas.</p>{validationError?<div role="alert" className="rounded-[0.9rem] border border-amberGlow/30 bg-amberGlow/[0.08] p-3 text-sm text-amber-100">{validationError}</div>:null}{initial?<button type="button" className={dangerButton} disabled={busy} onClick={()=>onDelete(initial.id)}>Eliminar presentación</button>:null}<DialogButtons busy={busy} onClose={onClose} label="Guardar presentación"/></form></Dialog>;
}

function recipeDraftCost(item: InventoryItem | undefined, quantity: number | string | null) {
  const measured = Number(quantity);
  const hasQuantity = Number.isFinite(measured) && measured > 0;
  const unitCost = item?.last_unit_cost ?? null;
  return {
    active: true,
    quantity_base: hasQuantity ? measured : null,
    tracked_component_cost: unitCost != null && hasQuantity ? Math.round(unitCost * measured * 1e6) / 1e6 : null,
  };
}

function RecipeComponentCost({ item, quantity }: { item?: InventoryItem; quantity: number | string }) {
  const { tracked_component_cost: cost } = recipeDraftCost(item, quantity);
  return <dl className="mt-2 grid grid-cols-2 gap-2 rounded-lg bg-black/20 px-3 py-2 text-xs text-mist">
    <div><dt>Costo unitario vigente</dt><dd className="font-semibold text-ivory">{item?.last_unit_cost == null ? 'Sin compra con costo' : `${unitMoney(item.last_unit_cost)} / ${inventoryUnitLabels[item.base_unit]}`}</dd></div>
    <div><dt>Costo consumido por producto</dt><dd className="font-semibold text-ivory">{cost == null ? 'Sin calcular' : money(cost)}</dd></div>
  </dl>;
}

function RecipeCostTotal({ label, summary }: { label: string; summary: ReturnType<typeof summarizeInventoryRecipeCost> }) {
  return <p className="text-sm text-mist">{label}{summary.cost != null && summary.isPartial ? ' (parcial)' : ''}: <strong className="text-ivory">{summary.cost == null ? 'Sin costo conocido' : money(summary.cost)}</strong></p>;
}

function RecipeCombinedCost({ menuKey, fixed, groups, items }: {
  menuKey: string;
  fixed: InventoryData['recipes'];
  groups: InventoryMenuOptionGroup[];
  items: InventoryItem[];
}) {
  if (!groups.some((group) => group.active)) return null;
  const incomplete = groups.some((group) => group.active && (group.max_selections < group.min_selections
    || group.options.filter((option) => option.active).length < group.min_selections
    || group.options.some((option) => option.active && option.components.some((component) => !(component.quantity_base > 0)))));
  const rows = incomplete ? [] : buildInventoryMenuRecipeRows([{ source_key: menuKey, name: '', price: null }], fixed, items, groups);
  return <div className="rounded-lg border border-white/10 bg-black/20 p-3 text-sm text-mist">
    <strong className="text-ivory">Costo total por combinación</strong>
    <div className="mt-1">{rows.length > 0 ? <RecipeRange group={rows} field="calculated_cost" /> : 'Completa las cantidades y selecciones para calcularlo.'}</div>
  </div>;
}

function RecipeDialog({ data,initialMenuKey,busy,onClose,onSave }: DialogProps & {data:InventoryData;initialMenuKey:string|null}) {
  const recipeItems=data.items.filter((item)=>(item.usage_type??'consumable')==='consumable'&&(item.areas.includes('bar')||item.areas.includes('kitchen')));
  const [menuKey,setMenuKey]=useState(initialMenuKey??data.menu_items[0]?.source_key??'');
  const [showOptions, setShowOptions] = useState(false);
  const componentsForProduct = (key: string) => {
    const saved = data.recipes.filter((row) => row.menu_item_source_key === key && row.active);
    return saved.length ? saved.map((row) => ({ item_id: row.item_id, controls_inventory: row.controls_inventory ?? true, quantity_base: row.quantity_base == null ? '' : String(row.quantity_base) }))
      : [{ item_id: recipeItems[0]?.id ?? '', controls_inventory: true, quantity_base: '' }];
  };
  const [components,setComponents]=useState(() => componentsForProduct(menuKey));
  const itemsById = new Map(recipeItems.map((item) => [item.id, item]));
  const fixed = components.map((component, index) => ({
    ...component,
    ...recipeDraftCost(itemsById.get(component.item_id), component.quantity_base),
    id: String(index), menu_item_source_key: menuKey, menu_name: '', control_mode: 'complete' as const,
  }));
  const savedFixed = data.recipes.filter((row) => row.menu_item_source_key === menuKey && row.active);
  const combinedFixed = !savedFixed.length && fixed.length === 1 && fixed[0].quantity_base == null ? [] : fixed;
  const savedGroups = (data.option_groups ?? []).filter((group) => group.menu_item_source_key === menuKey);
  const save=(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();
    void onSave({
      action:'save_recipe',
      menu_item_source_key:menuKey,
      components:components.map((row)=>({item_id:row.item_id,controls_inventory:row.controls_inventory,quantity_base:row.quantity_base===''?null:Number(row.quantity_base)})),
    },'Consumo futuro del producto actualizado.');
  };
  const invalid=!menuKey||!components.length||components.some((row)=>!recipeItems.some((item)=>item.id===row.item_id)||(row.controls_inventory&&Number(row.quantity_base)<=0)||(row.quantity_base!==''&&Number(row.quantity_base)<=0));
  return <Dialog title="Consumo por producto del menú" onClose={onClose}>
    <div className="space-y-4">
      <Field label="Producto del menú"><select className={inputClass} value={menuKey} onChange={(event)=>{setMenuKey(event.target.value);setComponents(componentsForProduct(event.target.value));}}>{data.menu_items.map((row)=><option key={row.source_key} value={row.source_key}>{row.name}</option>)}</select></Field>
      <div className="flex flex-wrap gap-2">
        <button type="button" aria-pressed={!showOptions} className={showOptions ? ghostButton : primaryButton} onClick={() => setShowOptions(false)}>Ingredientes fijos</button>
        <button type="button" aria-pressed={showOptions} className={showOptions ? primaryButton : ghostButton} onClick={() => setShowOptions(true)}>Opciones de receta</button>
      </div>
      {showOptions ? <RecipeOptionsEditor key={menuKey} menuKey={menuKey}
        saved={savedGroups} fixed={combinedFixed}
        items={recipeItems} busy={busy} onClose={onClose} onSave={onSave} /> :
      <form className="space-y-4" onSubmit={save}>
      <div className="space-y-3">
        {components.map((component,index)=>{
          const selectedItem=recipeItems.find((item)=>item.id===component.item_id);
          return <div key={index} className={`rounded-[1rem] border p-3.5 ${component.controls_inventory?'border-cyanGlow/25 bg-cyanGlow/[0.06]':'border-amberGlow/25 bg-amberGlow/[0.06]'}`}>
            <div className="mb-3 flex items-center justify-between gap-3">
              <p className="text-[0.68rem] font-semibold uppercase tracking-[0.18em] text-mist">Componente {index+1}</p>
              <button type="button" className={`${dangerButton} px-3 py-2`} onClick={()=>setComponents((current)=>current.filter((_,i)=>i!==index))}>Quitar</button>
            </div>
            <div>
              <Field label="Artículo"><SearchableInventoryItemSelect items={recipeItems} value={component.item_id} ariaLabel={`Buscar componente ${index+1}`} onChange={(itemId)=>setComponents((current)=>current.map((row,i)=>i===index?{...row,item_id:itemId}:row))}/></Field>
              <div className="mt-3 grid gap-3 md:grid-cols-[minmax(0,1fr)_17rem] md:items-end">
                <Field label={`Cantidad por producto${component.controls_inventory?'':' (opcional)'}`}><div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2"><input aria-label={`Cantidad del componente ${index+1}`} className={inputClass} type="number" min="0.001" step="0.001" required={component.controls_inventory} value={component.quantity_base} placeholder={component.controls_inventory?'Obligatoria':'Sin definir'} onChange={(event)=>setComponents((current)=>current.map((row,i)=>i===index?{...row,quantity_base:event.target.value}:row))}/><span className="whitespace-nowrap text-xs text-mist">{selectedItem?inventoryUnitLabels[selectedItem.base_unit]:'Unidad base'}</span></div></Field>
                <div className="flex min-h-[3rem] items-center justify-between gap-3 rounded-[0.85rem] border border-white/10 bg-black/15 px-3">
                  <span className="text-[0.68rem] font-semibold uppercase leading-4 tracking-[0.12em] text-mist">Descontar del inventario automáticamente</span>
                  <button type="button" role="switch" aria-label={`Descontar automáticamente el componente ${index+1}`} aria-checked={component.controls_inventory} className={`relative h-7 w-12 shrink-0 rounded-full border transition ${component.controls_inventory?'border-cyanGlow/55 bg-cyanGlow/30':'border-white/15 bg-white/[0.06]'}`} onClick={()=>setComponents((current)=>current.map((row,i)=>i===index?{...row,controls_inventory:!row.controls_inventory}:row))}><span className={`absolute top-1 h-[1.15rem] w-[1.15rem] rounded-full transition ${component.controls_inventory?'left-[1.55rem] bg-cyanGlow':'left-1 bg-mist'}`}/></button>
                </div>
              </div>
              <RecipeComponentCost item={selectedItem} quantity={component.quantity_base} />
              {!component.controls_inventory?<p className="mt-3 rounded-[0.8rem] border border-amberGlow/15 bg-black/15 px-3 py-2 text-xs leading-5 text-amber-100">{component.quantity_base===''?'Componente descriptivo sin cantidad definida. No se descontará ni podrá costearse automáticamente.':'Se usará para calcular el costo, pero no generará movimientos automáticos de inventario.'}</p>:null}
            </div>
          </div>;
        })}
      </div>
      <button type="button" className={ghostButton} onClick={()=>setComponents((current)=>[...current,{item_id:recipeItems[0]?.id??'',controls_inventory:true,quantity_base:''}])}>Añadir componente</button>
      <div className="rounded-[0.9rem] border border-white/10 bg-black/15 p-4 text-sm text-mist">
        <RecipeCostTotal label="Costo de ingredientes fijos" summary={summarizeInventoryRecipeCost(fixed)} />
        <p className="mt-2 text-xs">Todo componente con cantidad definida participa en el costo según la última compra real. Solo los marcados para descuento automático generan movimientos de inventario. El cambio afecta entregas futuras; cada consumo anterior conserva su receta y costo.</p>
      </div>
      <RecipeCombinedCost menuKey={menuKey} fixed={combinedFixed} groups={savedGroups} items={recipeItems} />
      <DialogButtons busy={busy} onClose={onClose} label="Guardar receta" disabled={invalid}/>
      </form>}
    </div>
  </Dialog>;
}

function RecipeOptionsEditor({ menuKey, saved, fixed, items, busy, onClose, onSave }: DialogProps & {
  menuKey: string;
  saved: InventoryMenuOptionGroup[];
  fixed: InventoryData['recipes'];
  items: InventoryItem[];
}) {
  const [groups, setGroups] = useState(saved);
  const availableItems = items.filter((item) => item.import_code);
  const itemById = new Map(availableItems.map((item) => [item.id, item]));
  const newCode = () => crypto.randomUUID().toUpperCase();
  const updateGroup = (code: string, patch: Partial<InventoryMenuOptionGroup>) =>
    setGroups((current) => current.map((group) => group.code === code ? { ...group, ...patch } : group));
  const updateOption = (group: InventoryMenuOptionGroup, code: string, patch: Partial<InventoryMenuOption>) =>
    updateGroup(group.code, { options: group.options.map((option) => option.code === code ? { ...option, ...patch } : option) });
  const updateComponent = (group: InventoryMenuOptionGroup, option: InventoryMenuOption, index: number, patch: Partial<InventoryOptionComponent>) =>
    updateOption(group, option.code, { components: option.components.map((component, i) => i === index ? { ...component, ...patch } : component) });
  const invalid = groups.some((group) => !group.name.trim() || group.max_selections < group.min_selections
    || (group.active && group.options.filter((option) => option.active).length < group.min_selections)
    || group.options.some((option) => !option.name.trim()
      || new Set(option.components.map((component) => component.item_id)).size !== option.components.length
      || option.components.some((component) => !itemById.has(component.item_id) || !(component.quantity_base > 0))));

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (invalid) return;
    const payload: InventoryImportPayload = {
      articles: [], presentations: [], menu_consumption: [],
      option_groups: groups.map(({ options, ...group }) => group),
      menu_options: groups.flatMap((group) => group.options.map(({ components, ...option }) => option)),
      option_consumption: groups.flatMap((group) => group.options.flatMap((option) => option.components.map((component) => {
        const item = itemById.get(component.item_id)!;
        return { option_code: option.code, item_code: item.import_code!, unit: item.base_unit,
          quantity_base: component.quantity_base, controls_inventory: component.controls_inventory };
      }))),
    };
    void onSave({ ...payload, action: 'save_recipe_options', menu_item_source_key: menuKey, expected_groups: saved }, 'Opciones de receta guardadas.');
  };

  return <form className="space-y-4" onSubmit={save}>
    {groups.map((group) => <details key={group.code} open className={card}>
      <summary className="cursor-pointer font-semibold text-ivory">{group.name || 'Nuevo grupo'}{group.active ? '' : ' · Inactivo'}</summary>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Field label="Nombre del grupo"><input className={inputClass} required value={group.name} onChange={(event) => updateGroup(group.code, { name: event.target.value })} /></Field>
        <Field label="Orden del grupo"><input className={inputClass} type="number" min="0" step="1" required value={group.sort_order} onChange={(event) => updateGroup(group.code, { sort_order: Number(event.target.value) })} /></Field>
        <Field label="Mínimo de selecciones"><input className={inputClass} type="number" min="0" step="1" required value={group.min_selections} onChange={(event) => updateGroup(group.code, { min_selections: Number(event.target.value) })} /></Field>
        <Field label="Máximo de selecciones"><input className={inputClass} type="number" min="1" step="1" required value={group.max_selections} onChange={(event) => updateGroup(group.code, { max_selections: Number(event.target.value) })} /></Field>
        <label className="flex items-center gap-2 text-sm text-ivory"><input type="checkbox" className={dialogCheckbox} checked={group.active} onChange={(event) => updateGroup(group.code, { active: event.target.checked })} /> Grupo activo</label>
      </div>
      {group.active && group.options.filter((option) => option.active).length < group.min_selections
        ? <p className="mt-2 text-xs text-amber-100">Agrega o activa suficientes opciones para cubrir el mínimo.</p> : null}
      <div className="mt-4 space-y-3">
        {group.options.map((option) => <details key={option.code} open className="rounded-xl border border-white/10 bg-black/15 p-3">
          <summary className="cursor-pointer text-sm font-semibold text-ivory">{option.name || 'Nueva opción'}{option.active ? '' : ' · Inactiva'}</summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <Field label="Nombre de la opción"><input className={inputClass} required value={option.name} onChange={(event) => updateOption(group, option.code, { name: event.target.value })} /></Field>
            <Field label="Precio adicional (COP)"><input className={inputClass} type="number" min="0" step="1" required value={option.additional_price} onChange={(event) => updateOption(group, option.code, { additional_price: Number(event.target.value) })} /></Field>
            <Field label="Orden de la opción"><input className={inputClass} type="number" min="0" step="1" required value={option.sort_order} onChange={(event) => updateOption(group, option.code, { sort_order: Number(event.target.value) })} /></Field>
            <label className="flex items-center gap-2 text-sm text-ivory"><input type="checkbox" className={dialogCheckbox} checked={option.active} onChange={(event) => updateOption(group, option.code, { active: event.target.checked })} /> Opción activa</label>
          </div>
          {option.components.map((component, index) => <div key={index} className="mt-3 space-y-2 rounded-lg border border-white/10 p-3">
            <Field label="Artículo"><SearchableInventoryItemSelect items={availableItems} value={component.item_id} ariaLabel={'Buscar artículo de ' + (option.name || 'la opción')}
              onChange={(itemId) => updateComponent(group, option, index, { item_id: itemId })} /></Field>
            <Field label={'Cantidad base · ' + (itemById.has(component.item_id) ? inventoryUnitLabels[itemById.get(component.item_id)!.base_unit] : 'Unidad base')}>
              <input className={inputClass} type="number" min="0.001" step="0.001" required value={component.quantity_base || ''}
                onChange={(event) => updateComponent(group, option, index, { quantity_base: Number(event.target.value) })} />
            </Field>
            <RecipeComponentCost item={itemById.get(component.item_id)} quantity={component.quantity_base} />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-sm text-ivory"><input type="checkbox" className={dialogCheckbox} checked={component.controls_inventory}
                onChange={(event) => updateComponent(group, option, index, { controls_inventory: event.target.checked })} /> Descontar del inventario</label>
              <button type="button" className={dangerButton} onClick={() => updateOption(group, option.code, { components: option.components.filter((_, i) => i !== index) })}>Quitar componente</button>
            </div>
          </div>)}
          {option.components.length > 0 && <div className="mt-2"><RecipeCostTotal label="Costo de esta opción"
            summary={summarizeInventoryRecipeCost(option.components.map((component) => recipeDraftCost(itemById.get(component.item_id), component.quantity_base)))} /></div>}
          <button type="button" className={ghostButton + ' mt-3'} disabled={!availableItems.length}
            onClick={() => updateOption(group, option.code, { components: [...option.components, {
              option_code: option.code, item_id: availableItems.find((item) => !option.components.some((component) => component.item_id === item.id))?.id ?? '',
              quantity_base: 0, controls_inventory: true,
            }] })}>Añadir componente</button>
        </details>)}
      </div>
      <button type="button" className={ghostButton + ' mt-3'} onClick={() => updateGroup(group.code, { options: [...group.options, {
        code: newCode(), group_code: group.code, name: '', additional_price: 0,
        sort_order: Math.max(-1, ...group.options.map((option) => option.sort_order)) + 1, active: true, components: [],
      }] })}>Añadir opción</button>
    </details>)}
    <button type="button" className={ghostButton} onClick={() => setGroups((current) => [...current, {
      code: newCode(), menu_item_source_key: menuKey, name: '', min_selections: 1, max_selections: 1,
      sort_order: Math.max(-1, ...current.map((group) => group.sort_order)) + 1, active: true, options: [],
    }])}>Añadir grupo de opciones</button>
    <RecipeCombinedCost menuKey={menuKey} fixed={fixed} groups={groups} items={items} />
    <DialogButtons busy={busy} onClose={onClose} label="Guardar opciones" disabled={invalid || !groups.length || !menuKey} />
  </form>;
}

const importFieldLabels: Record<string, string> = {
  active: 'Activo', areas: 'Áreas', base_unit: 'Unidad base', name: 'Nombre',
  minimum_quantity: 'Mínimo', target_quantity: 'Objetivo', usage_type: 'Tipo de uso', notes: 'Observaciones',
  initial_quantity: 'Existencia inicial', initial_unit_cost: 'Costo unitario inicial',
  content_per_package: 'Contenido', suggested_package_cost: 'Costo sugerido',
  quantity_base: 'Cantidad base', controls_inventory: 'Descontar inventario',
  min_selections: 'Mínimo', max_selections: 'Máximo', sort_order: 'Orden', additional_price: 'Precio adicional',
};

function formatInventoryImportValue(field: string, value: InventoryImportValue, areas: InventoryAreaDefinition[]) {
  if (value === null || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Sí' : 'No';
  if (Array.isArray(value)) return value.map((area) => inventoryAreaName(areas, area)).join(', ');
  if (typeof value === 'number') return (field.includes('cost') || field === 'additional_price') ? money(value) : value.toLocaleString('es-CO');
  if (field === 'base_unit') return inventoryUnitLabels[value as InventoryUnit] ?? value;
  if (field === 'usage_type') return value === 'operational' ? 'Operativo' : 'Consumible';
  return value;
}

function InventoryImportPreview({ preview, areas }: { preview: InventoryImportServerPreview; areas: InventoryAreaDefinition[] }) {
  return <div className="rounded-[1rem] border border-white/10 bg-black/20 p-4 text-sm text-mist">
    <p className="font-semibold text-ivory">Vista previa del servidor</p>
    <p className="mt-1">Conteos iniciales por registrar · {preview.initial_count_count}</p>
    <div className="mt-3 space-y-2">
      {([['new', 'Nuevos'], ['updated', 'Actualizados'], ['unchanged', 'Sin cambios']] as const).map(([status, label]) => {
        const records = preview.records.filter((record) => record.status === status);
        return <details key={status} className="rounded-[0.7rem] border border-white/8 px-3 py-2">
          <summary className="cursor-pointer font-semibold text-ivory">{label} · {records.length}</summary>
          {records.length ? <ul className="mt-2 max-h-56 space-y-2 overflow-auto">
            {records.map((record) => <li key={JSON.stringify([record.kind, ...record.key])}>
              <span className="font-medium text-ivory">{record.label}</span>
              {record.fields.length ? <dl className="mt-1 space-y-1 text-xs">
                {record.fields.map(({ field, before, after }) => <div key={field} className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2">
                  <dt>{importFieldLabels[field] ?? field}</dt>
                  <dd className="break-words">{formatInventoryImportValue(field, before, areas)} → <span className="text-ivory">{formatInventoryImportValue(field, after, areas)}</span></dd>
                </div>)}
              </dl> : null}
            </li>)}
          </ul> : null}
        </details>;
      })}
    </div>
  </div>;
}

function InventoryImportDialog({ onClose, onImport, areas }: {
  onClose: () => void;
  onImport: (requestId: string, fingerprint: string, payload: InventoryImportPayload, preview: InventoryImportServerPreview) => Promise<void>;
  areas: InventoryAreaDefinition[];
}) {
  const [parsed,setParsed]=useState<ParsedInventoryImport|null>(null); const [preview,setPreview]=useState<InventoryImportServerPreview|null>(null);
  const [fingerprint,setFingerprint]=useState(''); const [requestId,setRequestId]=useState(''); const [fileName,setFileName]=useState('');
  const [busy,setBusy]=useState(false); const [loadError,setLoadError]=useState<string|null>(null);
  useEffect(()=>{if(!loadError)return undefined;const timer=window.setTimeout(()=>setLoadError(null),getInventoryMessageDuration(true));return()=>window.clearTimeout(timer);},[loadError]);
  const inspect=async(file:File|undefined)=>{ if(!file)return; setBusy(true);setLoadError(null);setPreview(null);setParsed(null);setFileName(file.name);setRequestId(crypto.randomUUID()); try{ const buffer=await file.arrayBuffer(); const nextParsed=parseInventoryWorkbook(buffer); setParsed(nextParsed);setFingerprint(await inventoryImportFingerprint(buffer)); if(!nextParsed.errors.length)setPreview(await previewInventoryImport(nextParsed.payload)); }catch(reason){setLoadError(reason instanceof Error?reason.message:'No se pudo leer el archivo XLSX.');}finally{setBusy(false);} };
  const errors=[...(parsed?.errors??[]),...(preview?.errors??[])]; const warnings=[...(parsed?.warnings??[]),...(preview?.warnings??[])];
  const confirm = async () => {
    if (!parsed || !preview || errors.length || !fingerprint || !requestId) return;
    setBusy(true);
    setLoadError(null);
    try {
      await onImport(requestId, fingerprint, parsed.payload, preview);
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : 'No se pudo importar el archivo.');
      if ((reason as { confirmedRejection?: boolean })?.confirmedRejection) {
        try {
          setPreview(await previewInventoryImport(parsed.payload));
        } catch {
          setPreview(null);
        }
      }
    } finally {
      setBusy(false);
    }
  };
  return <Dialog title="Importar inventario" onClose={() => { if (!busy) onClose(); }}><div className="space-y-5"><p className="text-sm leading-6 text-mist">Selecciona un XLSX con las hojas Articulos, Presentaciones y ConsumoMenu. Las opciones usan GruposOpciones, OpcionesMenu y ConsumoOpciones. Primero se valida todo; no se guarda nada hasta confirmar. Las claves de producto deben ser las claves estables reales del menú.</p><Field label="Archivo XLSX"><input className={inputClass} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={busy} onChange={(event)=>void inspect(event.target.files?.[0])}/></Field>{busy&&!parsed?<p className="text-sm text-cyanGlow">Analizando {fileName}…</p>:null}{loadError?<div role="alert" className="rounded-[0.9rem] border border-rose-300/30 bg-rose-300/10 p-3 text-sm text-rose-100">{loadError}</div>:null}
    {parsed?<div className="grid gap-3 sm:grid-cols-2"><Metric label="Artículos en el archivo" value={String(parsed.payload.articles.length)}/><Metric label="Presentaciones" value={String(parsed.payload.presentations.length)}/><Metric label="Asociaciones de menú" value={String(parsed.payload.menu_consumption.length)}/><Metric label="Conteos iniciales" value={String(parsed.payload.articles.filter((row)=>row.initial_quantity!=null).length)} tone={parsed.payload.articles.some((row)=>row.initial_quantity!=null)?'warn':undefined}/></div>:null}
    {preview ? <InventoryImportPreview preview={preview} areas={areas} /> : null}
    {warnings.length?<div className="rounded-[0.9rem] border border-amberGlow/30 bg-amberGlow/[0.08] p-3 text-sm text-amber-100"><strong>Advertencias</strong><ul className="mt-2 list-disc space-y-1 pl-5">{[...new Set(warnings)].map((message)=><li key={message}>{message}</li>)}</ul></div>:null}{errors.length?<div role="alert" className="rounded-[0.9rem] border border-rose-300/30 bg-rose-300/10 p-3 text-sm text-rose-100"><strong>Errores y conflictos</strong><ul className="mt-2 list-disc space-y-1 pl-5">{[...new Set(errors)].map((message)=><li key={message}>{message}</li>)}</ul></div>:null}
    <p className="text-xs leading-5 text-mist">Una existencia vacía permanece desconocida y deja el artículo “Sin conteo inicial”. Un costo inicial sin existencia no crea saldo, recepción, compra ni gasto.</p><div className="flex flex-wrap justify-end gap-2"><button type="button" className={ghostButton} disabled={busy} onClick={onClose}>Cancelar</button><button type="button" className={primaryButton} disabled={busy||!preview||errors.length>0} onClick={()=>void confirm()}>{busy?'Procesando…':'Confirmar importación'}</button></div></div></Dialog>;
}

function AdjustmentDialog({ data,itemId,busy,onClose,onSave }: DialogProps & {data:InventoryData;itemId:string}) { const item=data.items.find((row)=>row.id===itemId); const [initial]=useState(()=>item?.tracking_started_at==null); const [quantity,setQuantity]=useState(''); const [reason,setReason]=useState(''); const [costDisplay,setCostDisplay]=useState(''); const [costValue,setCostValue]=useState<number|null>(null); return <Dialog title={initial?'Registrar conteo inicial':'Registrar corrección compensatoria'} onClose={onClose}><form className="space-y-4" onSubmit={(e)=>{e.preventDefault();void onSave(initial?{action:'initial_count',item_id:itemId,quantity:Number(quantity),initial_unit_cost:costValue,reason}:{action:'correction',item_id:itemId,quantity_delta:Number(quantity),reason},initial?'Conteo inicial registrado.':'Corrección registrada sin alterar el historial.');}}><Field label="Artículo"><div className={lockedValueClass}>{item?.name ?? 'Artículo no disponible'} · {item?formatInventoryQuantity(item.balance,item.base_unit):''}</div></Field><Field label={initial?'Cantidad física inicial':'Cantidad a sumar o restar (usa signo negativo)'}><input className={inputClass} type="number" min={initial?'0':undefined} step="0.001" required value={quantity} onChange={(e)=>setQuantity(e.target.value)}/></Field>{initial?<Field label="Costo unitario inicial estimado o conocido (COP, opcional)"><input className={inputClass} inputMode="decimal" value={costDisplay} onChange={(e)=>{const formatted=inventoryMoneyInput(e.target.value);setCostDisplay(formatted.display);setCostValue(formatted.value);}}/><span className="mt-2 block text-xs text-mist">Si no lo conoces, deja el campo vacío: la cantidad se guardará con valoración explícitamente desconocida.</span></Field>:null}<Field label="Motivo"><textarea className={inputClass} required rows={3} value={reason} onChange={(e)=>setReason(e.target.value)}/></Field><DialogButtons busy={busy} onClose={onClose} label={initial?'Activar seguimiento':'Registrar corrección'} disabled={!item||quantity===''||!reason.trim()}/></form></Dialog>; }

interface DialogProps { busy:boolean; onClose:()=>void; onSave:(payload:Record<string,unknown>,message:string)=>Promise<void>; }
function Dialog({ title, onClose, children, compact = false }: { title: string; onClose?: () => void; children: ReactNode; compact?: boolean }) {
  return (
    <div className="zafiro-viewport-overlay zafiro-modal-backdrop z-50 bg-black/75" role="dialog" aria-modal="true" aria-label={title}>
      <div data-zafiro-modal-scroller className={`zafiro-modal-panel w-full ${compact ? 'max-w-md' : 'max-w-2xl'} rounded-[1.4rem] border border-white/12 bg-[#0d0d13] p-5 shadow-2xl sm:p-7`}>
        <div className="mb-5 flex items-center justify-between gap-3">
          <h2 className="font-display text-3xl text-ivory">{title}</h2>
          {onClose ? <button className={ghostButton} onClick={onClose} type="button">Cerrar</button> : null}
        </div>
        {children}
      </div>
    </div>
  );
}
function DialogButtons({busy,onClose,label,disabled}:{busy:boolean;onClose:()=>void;label:string;disabled?:boolean}) { return <div className="flex flex-wrap justify-end gap-2 pt-2"><button type="button" className={ghostButton} onClick={onClose}>Cancelar</button><button type="submit" className={primaryButton} disabled={busy||disabled}>{busy?'Guardando…':label}</button></div>; }
function Field({label,children}:{label:string;children:ReactNode}) { return <label className="block"><span className="mb-2 block text-xs font-semibold uppercase tracking-[0.16em] text-mist">{label}</span>{children}</label>; }
function SearchableInventoryItemSelect({items,value,onChange,ariaLabel}:{items:InventoryItem[];value:string;onChange:(itemId:string)=>void;ariaLabel:string}) { const [search,setSearch]=useState(''); const selection=getInventoryItemSearchSelection(items,value,search); const changeSearch=(nextSearch:string)=>{const next=getInventoryItemSearchSelection(items,value,nextSearch);setSearch(nextSearch);onChange(next.selectedItemId);}; return <div className="space-y-2"><input aria-label={ariaLabel} className={inputClass} value={search} onChange={(event)=>changeSearch(event.target.value)} placeholder="Buscar por nombre o código"/><select aria-label={`${ariaLabel}: resultado`} className={inputClass} value={value} disabled={!selection.options.length} onChange={(event)=>onChange(event.target.value)}>{selection.options.length?selection.options.map((item)=><option key={item.id} value={item.id}>{item.name} ({inventoryUnitLabels[item.base_unit]})</option>):<option value="">Sin artículos coincidentes</option>}</select></div>; }

function PageNavigation({page,hasMore,loading,onPrevious,onNext}:{page:number;hasMore:boolean;loading:boolean;onPrevious:()=>void;onNext:()=>void}) { return <nav className="mt-3 flex items-center justify-between gap-3" aria-label="Navegación de resultados"><button type="button" className={tableButton} disabled={loading||page===0} onClick={onPrevious}>Anterior</button><span className="text-center text-xs text-mist">Página {page+1}{!loading&&!hasMore?' · Última página':''}</span><button type="button" className={tableButton} disabled={loading||!hasMore} onClick={onNext}>Siguiente</button></nav>; }
function PageError({message}:{message:string}) { return <div role="alert" className="mt-3 rounded-[0.9rem] border border-rose-300/30 bg-rose-300/10 p-3 text-sm text-rose-100">{message}</div>; }
function Metric({ label, value, tone, onClick, pressed }: { label: string; value: string; tone?: 'warn'; onClick?: () => void; pressed?: boolean }) {
  const style = `rounded-[1.1rem] border px-3 py-2.5 text-left ${tone === 'warn' ? 'border-amberGlow/25 bg-amberGlow/[0.06]' : 'border-white/10 bg-white/[0.035]'}`;
  const content = <>
    <span className="block text-[0.65rem] font-semibold uppercase tracking-[0.13em] text-mist">{label}</span>
    <strong className="mt-0.5 block font-display text-2xl leading-tight text-ivory">{value}</strong>
  </>;
  return onClick ? <button type="button" onClick={onClick} aria-pressed={pressed} className={`${style} transition hover:border-cyanGlow/45 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyanGlow/70 aria-pressed:border-cyanGlow/45 aria-pressed:bg-cyanGlow/[0.08]`}>{content}</button>
    : <article className={style}>{content}</article>;
}

function AreaFilter({ data, value, onChange, disabled = false }: { data: InventoryData; value: string; onChange: (area: string) => void; disabled?: boolean }) {
  return <Field label="Área"><select className={filterInput} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
    <option value="all">Todas</option>
    {data.areas.filter((entry) => entry.active || entry.code === value).map((entry) => <option key={entry.code} value={entry.code}>{entry.name}</option>)}
  </select></Field>;
}

function DateRange({ from, to, onChange }: { from: string; to: string; onChange: (patch: Partial<{ from: string; to: string }>) => void }) {
  return <>
    <Field label="Desde"><input className={filterInput} type="date" value={from} onChange={(event) => onChange({ from: event.target.value })} /></Field>
    <Field label="Hasta"><input className={filterInput} type="date" value={to} onChange={(event) => onChange({ to: event.target.value })} /></Field>
  </>;
}

function FilterItem({ data, value, onChange }: { data: InventoryData; value: string; onChange: (value: string) => void }) {
  return <Field label="Artículo"><select className={filterInput} value={value} onChange={(event) => onChange(event.target.value)}>
    <option value="">Todos</option>
    {data.items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
  </select></Field>;
}

function PageResults({ pages, empty, loadingLabel, children, keepChildren = false }: {
  pages: { rows: unknown[]; page: number; loading: boolean; hasMore: boolean; error?: string; previous: () => void; next: () => void };
  empty: string;
  loadingLabel: string;
  children: ReactNode;
  keepChildren?: boolean;
}) {
  return <>
    {pages.error && <PageError message={pages.error} />}
    {pages.loading && <p role="status" className="mt-3 text-sm text-cyanGlow">{loadingLabel}</p>}
    {(keepChildren || pages.rows.length > 0) && children}
    {!pages.loading && !pages.error && !pages.rows.length && <StateCard title="Sin resultados">{empty}</StateCard>}
    {(pages.rows.length > 0 || pages.page > 0) && <PageNavigation page={pages.page} hasMore={pages.hasMore} loading={pages.loading} onPrevious={pages.previous} onNext={pages.next} />}
  </>;
}

function ResetFilters({ onClick }: { onClick: () => void }) {
  return <button type="button" className={`${tableButton} min-h-9 justify-self-start`} onClick={onClick}>Restablecer filtros</button>;
}

function InventoryCheckbox({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return <label className="inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-full border border-white/10 bg-white/[0.025] px-2.5 text-sm text-mist transition hover:border-cyanGlow/35 has-[:checked]:border-cyanGlow/35 has-[:checked]:text-ivory">
    <span className="relative flex shrink-0">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)}
        className="peer h-4 w-4 cursor-pointer appearance-none rounded border border-white/25 bg-obsidian/60 transition checked:border-cyanGlow/70 checked:bg-cyanGlow/15 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyanGlow" />
      <Check aria-hidden="true" className="pointer-events-none absolute inset-0.5 h-3 w-3 text-cyanGlow opacity-0 transition-opacity peer-checked:opacity-100" />
    </span>
    {label}
  </label>;
}

function DisclosureChevron() {
  return <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-cyanGlow transition-transform group-open:rotate-180" />;
}

const inventoryTagTones = {
  neutral: 'border-white/12 bg-white/[0.05] text-mist',
  success: 'border-emerald-300/25 bg-emerald-300/10 text-emerald-100',
  warning: 'border-amberGlow/25 bg-amberGlow/10 text-amber-100',
  danger: 'border-rose-300/30 bg-rose-300/10 text-rose-100',
  orange: 'border-orange-300/30 bg-orange-300/10 text-orange-100',
};

function InventoryTag({ tone, children }: { tone: keyof typeof inventoryTagTones; children: ReactNode }) {
  return <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[0.68rem] font-semibold leading-tight ${inventoryTagTones[tone]}`}>
    <span aria-hidden="true" className="h-1 w-1 shrink-0 rounded-full bg-current" />
    {children}
  </span>;
}

type InventoryColumn = string | {
  label: string;
  numeric?: boolean;
  sort?: { direction?: 'ascending' | 'descending'; onToggle: () => void };
};

type InventoryOrder<Field extends string> = `${Field}:${'asc' | 'desc'}`;
type InventorySortField<Field extends string> = { field: Field; label: string; numeric?: boolean };
const inventoryCollator = new Intl.Collator('es-CO', { sensitivity: 'base' });

function compareInventoryText(a: string, b: string, descending = false) {
  return descending ? inventoryCollator.compare(b, a) : inventoryCollator.compare(a, b);
}

function compareInventoryQuantities(a: number | null, b: number | null, unitA: InventoryUnit, unitB: InventoryUnit, descending: boolean) {
  if (a == null || b == null) return compareInventoryNumbers(a, b);
  return unitA.localeCompare(unitB) || compareInventoryNumbers(a, b, descending);
}

function MobileInventoryOrder<Field extends string>({ label, options, value, onChange }: {
  label: string;
  options: InventorySortField<Field>[];
  value: InventoryOrder<Field>;
  onChange: (order: InventoryOrder<Field>) => void;
}) {
  return <div className="lg:hidden">
    <Field label="Orden"><select aria-label={label} className={filterInput} value={value} onChange={(event) => onChange(event.target.value as InventoryOrder<Field>)}>
      {options.flatMap(({ field, label }) => [
        <option key={`${field}:asc`} value={`${field}:asc`}>{label} · ascendente</option>,
        <option key={`${field}:desc`} value={`${field}:desc`}>{label} · descendente</option>,
      ])}
    </select></Field>
  </div>;
}

function sortableColumn<Order extends string>(label: string, current: Order, ascending: Order, descending: Order, onChange: (order: Order) => void, numeric = false): InventoryColumn {
  const direction = current === ascending ? 'ascending' : current === descending ? 'descending' : undefined;
  return { label, numeric, sort: { direction, onToggle: () => onChange(direction === 'ascending' ? descending : ascending) } };
}

function InventoryTable({ label, columns, children }: { label: string; columns: InventoryColumn[]; children: ReactNode }) {
  return <div className="mt-3 lg:overflow-clip lg:rounded-[1.1rem] lg:border lg:border-white/10">
    <table aria-label={label} className="block w-full text-left text-sm lg:table lg:[overflow-wrap:anywhere]">
      <thead className="hidden bg-obsidian bg-gradient-to-b from-white/[0.05] to-white/[0.05] text-[0.65rem] uppercase tracking-[0.12em] text-mist lg:sticky lg:top-[var(--inventory-sticky-offset)] lg:z-20 lg:table-header-group"><tr>
        {columns.map((entry) => {
          const { label, numeric, sort } = typeof entry === 'string' ? { label: entry, numeric: false, sort: undefined } : entry;
          const SortIcon = sort?.direction === 'ascending' ? ArrowUp : sort?.direction === 'descending' ? ArrowDown : ArrowUpDown;
          return <th key={label} scope="col" aria-sort={sort?.direction} className={`px-2.5 py-2 font-semibold ${numeric ? 'text-right' : ''}`}>
            {sort ? <button type="button" onClick={sort.onToggle}
              aria-label={`Ordenar por ${label.toLocaleLowerCase('es-CO')} en orden ${sort.direction === 'ascending' ? 'descendente' : 'ascendente'}`}
              className={`inline-flex items-center gap-1.5 rounded py-1 transition hover:text-cyanGlow focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyanGlow ${numeric ? 'justify-end text-right' : 'text-left'} ${sort.direction ? 'text-cyanGlow' : 'text-mist'}`}>
              <span>{label}</span><SortIcon aria-hidden="true" className={`h-3.5 w-3.5 shrink-0 ${sort.direction ? '' : 'opacity-60'}`} />
            </button> : label}
          </th>;
        })}
      </tr></thead>
      <tbody className="grid gap-2 lg:table-row-group">{children}</tbody>
    </table>
  </div>;
}

function InventoryCell({ label, primary, numeric, children }: { label: string; primary?: boolean; numeric?: boolean; children: ReactNode }) {
  return <td className={`${primary ? 'col-span-2' : ''} ${numeric ? 'tabular-nums lg:text-right' : ''} block min-w-0 break-words text-mist lg:table-cell lg:px-2.5 lg:py-2 lg:align-top`}>
    {!primary && <span className="mb-0.5 block text-xs text-mist lg:hidden">{label}</span>}
    {children}
  </td>;
}

function StateCard({title,children}:{title:string;children:ReactNode}) { return <div className={`${panelSurface} mt-3 p-4`}><h2 className="font-display text-2xl text-ivory">{title}</h2><p className="mt-1 text-sm text-mist">{children}</p></div>; }

const sectionHeading = 'flex flex-wrap items-center justify-between gap-2';
const panelSurface = 'rounded-[1.1rem] border border-white/10 bg-white/[0.035]';
const insetSurface = 'rounded-[0.8rem] border border-white/10 bg-black/15';
const filterGrid = 'mt-3 grid items-end gap-x-3 gap-y-2 rounded-[1.1rem] border border-white/10 bg-white/[0.025] p-3 sm:grid-cols-2 lg:grid-cols-4';
const checkboxFilters = 'flex flex-wrap items-center gap-2 sm:col-span-2';
const controlSurface = 'w-full min-w-0 rounded-[0.9rem] border border-white/10 bg-obsidian/60 text-base text-ivory outline-none transition focus:border-cyanGlow/50 disabled:cursor-not-allowed disabled:opacity-50';
const filterInput = `${controlSurface} px-3 py-2 sm:text-sm`;
const tableRow = `${panelSurface} grid grid-cols-2 gap-2 p-3 lg:table-row lg:rounded-none lg:border-x-0 lg:border-b-0 lg:bg-white/[0.025] lg:p-0`;
const disclosureSummary = 'cursor-pointer list-none rounded-[0.8rem] transition hover:bg-white/[0.04] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-cyanGlow [&::-webkit-details-marker]:hidden';
const disclosureAction = 'inline-flex cursor-pointer items-center gap-1.5 rounded text-left text-xs font-semibold text-cyanGlow transition hover:text-ivory focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyanGlow';
const dialogCheckbox = 'h-4 w-4 shrink-0 cursor-pointer accent-cyanGlow disabled:cursor-not-allowed';
const inputClass = `${controlSurface} px-4 py-3`;
const lockedValueClass='w-full rounded-[0.9rem] border border-white/10 bg-white/[0.04] px-4 py-3 text-base text-ivory';
const primaryButton='rounded-full border border-cyanGlow/30 bg-cyanGlow/12 px-4 py-2.5 text-xs font-semibold uppercase tracking-[0.18em] text-cyanGlow transition hover:bg-cyanGlow/18 disabled:cursor-not-allowed disabled:opacity-50';
const ghostButtonStyle = 'rounded-full border border-white/12 bg-white/[0.05] font-semibold uppercase text-ivory transition hover:border-cyanGlow/25 hover:bg-white/[0.09] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyanGlow disabled:cursor-not-allowed disabled:border-white/5 disabled:bg-white/[0.02] disabled:text-mist/40 disabled:opacity-50';
const ghostButton = `${ghostButtonStyle} px-4 py-2.5 text-xs tracking-[0.18em]`;
const tableButton = `${ghostButtonStyle} px-3 py-1.5 text-[0.65rem] tracking-[0.12em]`;
const dangerButton='rounded-full border border-rose-300/25 bg-rose-300/10 px-4 py-2.5 text-xs font-semibold uppercase tracking-[0.16em] text-rose-100 disabled:opacity-50';
const tabButton='shrink-0 rounded-full border px-4 py-2.5 text-xs font-semibold uppercase tracking-[0.16em] transition';
const card = `${panelSurface} p-5`;
const sectionTitle='font-display text-3xl text-ivory';
