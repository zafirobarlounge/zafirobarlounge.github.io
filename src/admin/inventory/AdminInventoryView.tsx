import { formatRecipeSelections, recipeSelectionKey } from '../../shared/operations/recipeOptions';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import * as XLSX from 'xlsx';
import { AdminLayout } from '../AdminLayout';
import { useModalScrollLock } from '../useModalScrollLock';
import { useSupabaseAuth } from '../../auth/SupabaseAuthProvider';
import {
  buildInventoryMenuRecipeRows, filterInventoryItemsByArea, filterInventoryStockItems, formatConfiguredInventoryQuantity, formatInventoryMoneyInput, formatInventoryQuantity, getInventoryItemSearchSelection, getInventoryMessageDuration, inventoryAreaName, inventoryItemMatchesSearch, inventoryMenuRecipeStatusLabels, inventoryMoneyInput, inventoryMonthValue, inventoryMovementCsv, inventoryUnitLabels, movementLabels, parseInventorySubmissionLineNotes, receiptCostPreview, submissionKindLabels, summarizeInventoryRecipeCost, summarizeInventorySubmissionReceiptApplications,
  type InventoryArea, type InventoryAreaDefinition, type InventoryCursor, type InventoryData, type InventoryItem, type InventoryMenuOption, type InventoryMenuOptionGroup, type InventoryOptionComponent, type InventoryMenuRecipeRow, type InventoryMenuRecipeStatus, type InventoryReceipt, type InventoryStockAreaFilter, type InventoryStockOrder, type InventoryStockStatusFilter, type InventorySubmission, type InventorySubmissionKind, type InventorySubmissionReceiptApplication, type InventoryUnit, type InventoryUsageType, type PosInventoryArea,
} from './inventory.domain';
import { createInventoryExportWorkbook, createInventoryTemplateWorkbook, inventoryImportFingerprint, parseInventoryWorkbook, type InventoryImportPayload, type ParsedInventoryImport } from './inventory-import';
import { commitInventoryImport, downloadInventoryCsv, loadInventoryConfiguration, loadInventoryMovementExport, loadInventoryMovementsPage, loadInventoryPendingReplenishments, loadInventoryReceiptsPage, loadInventorySections, loadInventorySubmissionReceiptHistory, loadInventorySubmissionsPage, previewInventoryImport, writeInventoryWithRealtime, type InventoryImportServerPreview, type InventoryImportValue } from './inventory.repository';
import { useAdminInventoryData } from './useAdminInventoryData';
import { derivePreparationAreaFromProductType } from '../../integrations/supabase/posOperationsRepository';
import { InventoryStatusBadge, InventorySubmissionStage, inventoryStatusLabels } from './InventoryStatusBadge';
import { InventoryPurchaseLinesEditor, buildInventoryPurchaseLines, createInventoryPurchaseLine, createInventoryPurchaseLinesForSubmission, inventoryPurchaseLinesValid, inventoryPurchaseTotal, rememberInventoryPurchasePresentations, type InventoryPurchaseDraftLine } from './InventoryPurchaseLinesEditor';
import { loadCash } from '../cash/cash.repository';
import { bogotaToday, methods, origins, type CashData } from '../cash/cash.domain';

type Tab = 'stock' | 'receipts' | 'requests' | 'history' | 'recipes' | 'configuration';
type Modal = 'receive' | 'submit' | 'item' | 'presentation' | 'recipe' | 'adjust' | 'import' | 'export' | 'area' | null;

const money = (value: number) => new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 2 }).format(value);
const dateTime = (value: string) => new Date(value).toLocaleString('es-CO', { timeZone: 'America/Bogota' });
const tabLabels: Record<Tab, string> = { stock: 'Existencias', receipts: 'Entradas', requests: 'Solicitudes y conteos', history: 'Historial', recipes: 'Consumo del menú', configuration: 'Configuración' };

const purchasePaymentLabel = (purchase: NonNullable<InventoryReceipt['purchase']>) => purchase.payment_status === 'legacy_unlinked'
  ? 'Histórico · pago no registrado'
  : purchase.payment_status === 'pending'
    ? 'Pago pendiente'
    : purchase.payment_origin ? origins[purchase.payment_origin] : 'Pagada';

const purchaseLinkLabel = (purchase: NonNullable<InventoryReceipt['purchase']>) => purchase.payment_status === 'legacy_unlinked'
  ? 'Sin vínculo financiero histórico'
  : purchase.payment_status === 'paid' ? 'Gasto vinculado ✓' : 'Sin gasto pagado';

export function AdminInventoryView() {
  const { hasRole, isCatalogAdmin, staffRoles, user } = useSupabaseAuth();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('stock');
  const [stockUsageType, setStockUsageType] = useState<InventoryUsageType | 'all'>('all');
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
  const metricItems = tab === 'stock' && stockUsageType !== 'all' ? data.items.filter((item) => item.usage_type === stockUsageType) : data.items;
  return (
    <AdminLayout>
      <section className="flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between">
        <div><p className="text-[0.7rem] uppercase tracking-[0.25em] text-cyanGlow/80">Operación ZAFIRO</p><h1 className="mt-3 font-display text-[2.6rem] leading-none text-ivory sm:text-[3.5rem]">Inventario</h1>
          <p className="mt-4 max-w-3xl text-sm leading-7 text-mist">Existencias compartidas del local. Las áreas controlan quién consulta y reporta; los saldos cambian solo mediante movimientos auditados.</p></div>
        <div className="flex flex-wrap gap-2"><Link to="/admin/pos" className={ghostButton}>Volver al POS</Link><button className={ghostButton} onClick={refreshAll}>Actualizar</button></div>
      </section>

      {error ? <div role="alert" className={modal?'fixed left-1/2 top-4 z-[70] w-[min(42rem,calc(100%-2rem))] -translate-x-1/2 rounded-[1rem] border border-rose-300/35 bg-[#35151d] p-4 text-sm text-rose-100 shadow-2xl':'mt-6 rounded-[1rem] border border-rose-300/30 bg-rose-300/10 p-4 text-sm text-rose-100'}>{error} <button onClick={() => modal?setError(null):refreshAll()} className="ml-2 underline">{modal?'Cerrar aviso':'Reintentar'}</button></div> : null}
      {notice ? <div className="mt-6 rounded-[1rem] border border-emerald-300/25 bg-emerald-300/10 p-4 text-sm text-emerald-100">{notice}</div> : null}
      {purchasePending ? <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-[1rem] border border-amberGlow/25 bg-amberGlow/[0.08] p-4 text-sm text-amber-100"><span>Hay una compra pendiente de confirmar. El reintento conserva la misma solicitud para evitar duplicados.</span><button type="button" className={ghostButton} disabled={busy} onClick={()=>void run(purchasePending.payload,'Compra y entrada confirmadas.')}>Reintentar compra</button></div>:null}
      {loading ? <StateCard title="Cargando inventario">Consultando existencias y configuración…</StateCard> : (
        <>
          <section className="mt-7 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Metric label="Artículos activos" value={String(metricItems.filter((item) => item.active).length)} />
            <Metric label="Sin conteo inicial" value={String(metricItems.filter((item) => item.balance == null).length)} tone="warn" />
            <Metric label="Bajo mínimo" value={String(metricItems.filter((item) => item.balance != null && item.minimum_quantity != null && item.balance < item.minimum_quantity).length)} tone="warn" />
            <Metric label="Pendientes de revisión" value={String(Number(data.pending_review_count ?? 0))} />
          </section>
          <nav aria-label="Secciones de inventario" className="sticky top-[var(--admin-header-height,0px)] z-30 mt-7 flex gap-2 overflow-x-auto border-b border-white/10 bg-obsidian p-2">
            {tabs.map((value) => (
              <button key={value} type="button" onClick={() => setTab(value)} className={`${tabButton} ${tab === value ? 'border-cyanGlow/45 bg-cyanGlow/14 text-cyanGlow' : 'border-white/10 bg-white/[0.03] text-mist'}`}>
                {tabLabels[value]}
              </button>
            ))}
          </nav>
          {tab === 'stock' ? <StockTab data={data} usageItems={metricItems} usageType={stockUsageType} onUsageTypeChange={setStockUsageType} onReceive={(itemId) => { setSelectedReceiptSubmission(null); setSelectedItemId(itemId); setModal('receive'); }} onAdjust={(itemId) => { setSelectedItemId(itemId); setModal('adjust'); }} /> : null}
          {tab === 'receipts' ? <ReceiptsTab refreshVersion={versions.receipts} data={data} onReceive={() => { setSelectedReceiptSubmission(null); setSelectedItemId(null); setModal('receive'); }} /> : null}
          {tab === 'requests' ? <RequestsTab refreshVersion={versions.requests} data={data} area={operationalArea} busy={busy} onCreate={() => setModal('submit')} onRun={run} onReceive={(submission)=>{setSelectedItemId(null);setSelectedReceiptSubmission(submission);setModal('receive');}} /> : null}
          {tab === 'history' ? <HistoryTab refreshVersion={versions.history} data={data} /> : null}
          {tab === 'recipes' && data.can_configure ? <MenuRecipesTab data={data} onConfigure={(menuKey) => { setSelectedRecipeMenuKey(menuKey); setModal('recipe'); }} /> : null}
          {tab === 'configuration' && data.can_configure ? <ConfigurationTab data={data} onAction={(next, itemId) => { setPresentationItemId(itemId); setEditingItem(null); setEditingPresentation(null); setEditingArea(null); setModal(next); }} onEditItem={(item) => { setEditingItem(item); setModal('item'); }} onEditPresentation={(presentation) => { setPresentationItemId(undefined); setEditingPresentation(presentation); setModal('presentation'); }} onEditArea={(area) => { setEditingArea(area); setModal('area'); }} /> : null}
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

function StockTab({ data, usageItems, usageType, onUsageTypeChange, onReceive, onAdjust }: { data: InventoryData; usageItems: InventoryItem[]; usageType: InventoryUsageType | 'all'; onUsageTypeChange: (value: InventoryUsageType | 'all') => void; onReceive: (itemId: string | null) => void; onAdjust: (itemId: string) => void }) {
  const [search,setSearch]=useState(''); const [area,setArea]=useState<InventoryStockAreaFilter>('all'); const [status,setStatus]=useState<InventoryStockStatusFilter>('all'); const [order,setOrder]=useState<InventoryStockOrder>('operational_priority');
  const filtered=useMemo(()=>filterInventoryStockItems(usageItems,search,area,status,order),[usageItems,search,area,status,order]);
  return <section className="mt-5">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className={sectionTitle}>Existencias actuales</h2><p className={sectionCopy}>“Sin conteo inicial” es distinto de cero. El stock puede quedar negativo y se muestra como alerta.</p></div>
      {data.can_manage ? <button className={primaryButton} onClick={() => onReceive(null)}>Registrar entrada</button> : null}</div>
    <div className="mt-5 grid gap-3 rounded-[1.1rem] border border-white/10 bg-white/[0.025] p-4 md:grid-cols-2 xl:grid-cols-5"><Field label="Buscar artículo"><input aria-label="Buscar existencias" className={inputClass} value={search} onChange={(event)=>setSearch(event.target.value)} placeholder="Nombre o código" /></Field><Field label="Tipo"><select aria-label="Filtrar existencias por tipo" className={inputClass} value={usageType} onChange={(event)=>onUsageTypeChange(event.target.value as InventoryUsageType|'all')}><option value="all">Todos</option><option value="consumable">Consumibles</option><option value="operational">Operativos</option></select></Field><Field label="Área"><select aria-label="Filtrar existencias por área" className={inputClass} value={area} onChange={(event)=>setArea(event.target.value as InventoryStockAreaFilter)}><option value="all">Todos</option>{data.areas.filter((entry)=>entry.active).map((entry)=><option key={entry.code} value={entry.code}>{entry.name}</option>)}</select></Field><Field label="Estado"><select aria-label="Filtrar existencias por estado" className={inputClass} value={status} onChange={(event)=>setStatus(event.target.value as InventoryStockStatusFilter)}><option value="all">Todos</option><option value="uncounted">Sin conteo inicial</option><option value="low">Bajo mínimo</option><option value="depleted">Agotados</option><option value="in_stock">Con stock</option></select></Field><Field label="Orden"><select aria-label="Ordenar existencias" className={inputClass} value={order} onChange={(event)=>setOrder(event.target.value as InventoryStockOrder)}><option value="operational_priority">Prioridad operativa</option><option value="name_asc">Nombre A-Z</option><option value="name_desc">Nombre Z-A</option></select></Field><p className="text-xs text-mist md:col-span-2 xl:col-span-5">Mostrando {filtered.length} de {usageItems.length}. Prioridad operativa: sin conteo, agotados, bajo mínimo, reposición pendiente y disponibles.</p></div>
    {!usageItems.length ? <StateCard title="Sin artículos">No hay artículos que coincidan con el tipo seleccionado.</StateCard> : !filtered.length ? <StateCard title="Sin resultados">No hay artículos que coincidan con la búsqueda y los filtros seleccionados.</StateCard> : <div className="mt-5 grid gap-4 md:grid-cols-2 xl:grid-cols-3">{filtered.map((item) => <StockCard key={item.id} areaDefinitions={data.areas} item={item} showCost={data.can_manage} canManage={data.can_manage} onAdjust={()=>onAdjust(item.id)} onReceive={()=>onReceive(item.id)} />)}</div>}
  </section>;
}

function StockCard({ areaDefinitions, item, showCost, canManage, onAdjust, onReceive }: { areaDefinitions: InventoryAreaDefinition[]; item: InventoryItem; showCost: boolean; canManage: boolean; onAdjust: () => void; onReceive: () => void }) {
  const uncounted = item.balance == null;
  const negative = item.balance != null && item.balance < 0;
  const low = item.balance != null && item.minimum_quantity != null && item.balance < item.minimum_quantity;
  const pendingIncoming = Number(item.pending_incoming ?? 0);
  const suggested = item.balance == null || item.target_quantity == null ? null : Math.max(item.target_quantity - item.balance - pendingIncoming, 0);
  return <article className={`rounded-[1.2rem] border p-5 ${negative ? 'border-rose-300/35 bg-rose-300/[0.07]' : low || uncounted ? 'border-amberGlow/30 bg-amberGlow/[0.06]' : 'border-white/10 bg-white/[0.035]'}`}>
    <div className="flex items-start justify-between gap-3"><div><h3 className="font-display text-2xl text-ivory">{item.name}</h3><p className="mt-1 text-xs uppercase tracking-[0.16em] text-mist">{item.areas.map((area) => inventoryAreaName(areaDefinitions, area)).join(' · ') || 'Sin área'}</p></div><span className="rounded-full border border-white/10 px-2.5 py-1 text-[0.62rem] uppercase tracking-[0.15em] text-mist">{inventoryUnitLabels[item.base_unit]}</span></div>
    <p className={`mt-5 text-2xl font-semibold ${negative ? 'text-rose-200' : 'text-cyanGlow'}`}>{formatInventoryQuantity(item.balance, item.base_unit, item.precision_scale)}</p>
    <div className="mt-4 grid grid-cols-2 gap-3 text-sm text-mist"><p>Mínimo<br/><strong className="text-ivory">{formatConfiguredInventoryQuantity(item.minimum_quantity, item.base_unit, item.precision_scale)}</strong></p><p>Objetivo<br/><strong className="text-ivory">{formatConfiguredInventoryQuantity(item.target_quantity, item.base_unit, item.precision_scale)}</strong></p></div>
    {suggested != null ? <p className="mt-4 rounded-[0.8rem] bg-black/20 px-3 py-2 text-xs text-mist">Sugerencia: objetivo {formatInventoryQuantity(item.target_quantity, item.base_unit)} − existencia {formatInventoryQuantity(item.balance, item.base_unit)} − aprobado pendiente {formatInventoryQuantity(pendingIncoming, item.base_unit)} = <strong className="text-cyanGlow">{formatInventoryQuantity(suggested, item.base_unit)}</strong></p> : null}
    {showCost ? <div className="mt-3 grid grid-cols-2 gap-3 text-xs text-mist"><p>Último costo real<br/><strong className="text-ivory">{item.last_unit_cost == null ? 'Sin compra con costo' : money(item.last_unit_cost)}</strong></p><p>Valor contable rastreado<br/><strong className="text-ivory">{item.inventory_value == null ? 'Sin valoración conocida' : money(item.inventory_value)}</strong></p></div> : null}
    {canManage ? <div className="mt-5 flex flex-wrap gap-2"><button type="button" className={ghostButton} onClick={onAdjust}>Conteo / corregir</button><button type="button" className={primaryButton} onClick={onReceive}>Registrar entrada</button></div> : null}
  </article>;
}

function ReceiptsTab({ data, onReceive, refreshVersion }: { data: InventoryData; onReceive: () => void; refreshVersion: number }) {
  const [rows,setRows]=useState<InventoryReceipt[]>([]); const [hasMore,setHasMore]=useState(false); const [loading,setLoading]=useState(data.can_manage); const [pageError,setPageError]=useState<string|null>(null); const [hasLoaded,setHasLoaded]=useState(false); const [cursors,setCursors]=useState<Array<InventoryCursor|null>>([null]); const [page,setPage]=useState(0);
  const itemName = (id: string) => data.items.find((item) => item.id === id)?.name ?? id;
  useEffect(()=>{if(!data.can_manage)return undefined;let active=true;setLoading(true);setPageError(null);void loadInventoryReceiptsPage(cursors[page]).then((result)=>{if(active){setRows(result.rows);setHasMore(result.has_more);setHasLoaded(true);}}).catch((reason)=>{if(active)setPageError(reason instanceof Error?reason.message:'No se pudieron cargar las entradas.');}).finally(()=>{if(active)setLoading(false);});return()=>{active=false;};},[data.can_manage,page,cursors,refreshVersion]);
  const next=()=>{const last=rows[rows.length-1];if(!last)return;setCursors((current)=>[...current.slice(0,page+1),{timestamp:last.received_at,id:last.id}]);setPage((current)=>current+1);};
  if(!data.can_manage)return <section className="mt-5"><h2 className={sectionTitle}>Entradas de mercancía</h2><StateCard title="Consulta restringida">Las entradas y sus costos están disponibles únicamente para administración y caja.</StateCard></section>;
  return <section className="mt-5"><div className="flex flex-wrap items-end justify-between gap-3"><div><h2 className={sectionTitle}>Entradas de mercancía</h2><p className={sectionCopy}>20 entradas por página, ordenadas de la más reciente a la más antigua.</p></div><button className={primaryButton} onClick={onReceive}>Registrar entrada</button></div>
    {pageError?<PageError message={pageError}/>:null}{loading&&!hasLoaded?<p className="mt-5 text-sm text-cyanGlow">Cargando entradas…</p>:null}
    {hasLoaded?<div className="mt-5 space-y-3">{rows.length ? rows.map((receipt) => <article key={receipt.id} className={card}><div className="flex flex-wrap justify-between gap-3"><div><p className="font-semibold text-ivory">{receipt.supplier || 'Proveedor sin registrar'}</p><p className="mt-1 text-sm text-mist">{dateTime(receipt.received_at)} · {receipt.received_by}</p></div><p className="text-cyanGlow">{receipt.total_cost == null ? 'Costo sin registrar' : money(receipt.total_cost)}</p></div>{receipt.purchase?<p className="mt-3 rounded-[0.7rem] border border-white/10 bg-black/15 px-3 py-2 text-sm text-mist">Compra #{receipt.purchase.id.slice(0,8)} · {purchasePaymentLabel(receipt.purchase)} · {purchaseLinkLabel(receipt.purchase)}</p>:null}<p className="mt-3 text-sm text-mist">Documento: {receipt.document_reference || 'Sin registrar'} · {receipt.lines.length} línea(s) · Gasto vinculado: {receipt.expense_movement_id || 'No'}</p><div className="mt-4 space-y-2">{receipt.lines.map((line) => { const receiptItem=data.items.find((item)=>item.id===line.item_id); const unit=receiptItem?.base_unit??line.content_unit_snapshot??'unit'; const precision=receiptItem?.precision_scale??3; const applied=Number(line.applied_submission_quantity??0); const excess=Math.max(Number(line.base_quantity)-applied,0); return <div key={line.id} className="rounded-[0.8rem] border border-white/8 bg-black/15 p-3 text-sm text-mist"><p className="font-semibold text-ivory">{itemName(line.item_id)} · {line.presentation_name_snapshot || 'Unidad base directa'}</p><p className="mt-1">{line.package_quantity == null ? `${line.base_quantity} unidades base` : `${line.package_quantity} envase(s) · ${line.content_per_package_snapshot} ${line.content_unit_snapshot ? inventoryUnitLabels[line.content_unit_snapshot] : ''}`}</p>{line.submission_line_id?<p className="mt-1 text-cyanGlow">Recibido realmente: {formatInventoryQuantity(Number(line.base_quantity),unit,precision)} · Aplicado a solicitud: {formatInventoryQuantity(applied,unit,precision)}{excess>0?` · Excedente: ${formatInventoryQuantity(excess,unit,precision)}`:''}</p>:null}<p className="mt-1">Costo por presentación: {line.actual_package_cost == null ? 'Sin registrar' : money(line.actual_package_cost)} · Total: {line.line_total_cost == null ? 'Sin registrar' : money(line.line_total_cost)} · Por unidad base: {line.base_unit_cost == null ? 'Sin registrar' : money(line.base_unit_cost)}</p></div>;})}</div></article>) : <StateCard title="Sin recepciones">No hay entradas en esta página.</StateCard>}<PageNavigation page={page} hasMore={hasMore} loading={loading} onPrevious={()=>setPage((current)=>Math.max(current-1,0))} onNext={next}/></div>:null}
  </section>;
}

function RequestsTab({ data, area, busy, onCreate, onRun, onReceive, refreshVersion }: { data: InventoryData; area: InventoryArea | null; busy: boolean; onCreate: () => void; onRun: (payload: Record<string, unknown>, message: string) => Promise<void>; onReceive: (submission: InventorySubmission) => void; refreshVersion: number }) {
  const pendingStatuses=['sent','partially_approved','approved','partially_received'];
  const [amounts,setAmounts]=useState<Record<string,string>>({}); const [rows,setRows]=useState<InventorySubmission[]>([]); const [hasMore,setHasMore]=useState(false); const [loading,setLoading]=useState(true); const [pageError,setPageError]=useState<string|null>(null); const [hasLoaded,setHasLoaded]=useState(false); const [scope,setScope]=useState<'pending'|'all'>('pending'); const [kind,setKind]=useState<'all'|InventorySubmissionKind>('all'); const [status,setStatus]=useState('all'); const [areaFilter,setAreaFilter]=useState<'all'|InventoryArea>(area ?? 'all'); const [search,setSearch]=useState(''); const [cursors,setCursors]=useState<Array<InventoryCursor|null>>([null]); const [page,setPage]=useState(0); const [receiptHistory,setReceiptHistory]=useState<Record<string,InventorySubmissionReceiptApplication[]>|null>(null);
  const [loadedRequestsVersion,setLoadedRequestsVersion]=useState(refreshVersion);
  useEffect(()=>{let active=true;setLoading(true);setPageError(null);const requestedStatus=status==='all'?(scope==='pending'?'pending':null):(scope==='pending'?`pending_${status}`:status);void loadInventorySubmissionsPage(kind==='all'?null:kind,requestedStatus,areaFilter==='all'?null:areaFilter,cursors[page]).then((result)=>{if(active){setRows(result.rows);setHasMore(result.has_more);setHasLoaded(true);setLoadedRequestsVersion(refreshVersion);}}).catch((reason)=>{if(active)setPageError(reason instanceof Error?reason.message:'No se pudieron cargar las solicitudes.');}).finally(()=>{if(active)setLoading(false);});return()=>{active=false;};},[scope,kind,status,areaFilter,page,cursors,refreshVersion]);
  const replenishmentLineKey=useMemo(()=>rows.filter((entry)=>entry.kind==='replenishment').flatMap((entry)=>entry.lines.map((line)=>line.id)).join(','),[rows]);
  useEffect(()=>{let active=true;if(!replenishmentLineKey){setReceiptHistory({});return()=>{active=false;};}void loadInventorySubmissionReceiptHistory(replenishmentLineKey.split(',')).then((result)=>{if(active)setReceiptHistory(result);}).catch(()=>{if(active)setReceiptHistory({});});return()=>{active=false;};},[replenishmentLineKey,loadedRequestsVersion]);
  const resetFilter=(nextKind:'all'|InventorySubmissionKind,nextStatus:string,nextArea:'all'|InventoryArea=areaFilter)=>{setKind(nextKind);setStatus(nextStatus);setAreaFilter(nextArea);setCursors([null]);setPage(0);};
  const changeScope=(nextScope:'pending'|'all')=>{setScope(nextScope);if(nextScope==='pending'&&status!=='all'&&!pendingStatuses.includes(status))setStatus('all');setCursors([null]);setPage(0);};
  const review = (entry: InventorySubmission, reviewStatus: 'approved'|'partially_approved'|'rejected') => { const lines=entry.lines.map((line)=>({line_id:line.id,approved_quantity:reviewStatus==='rejected'?0:Number(amounts[line.id]??line.requested_quantity??line.observed_quantity??0)})); return onRun({action:'review_submission',submission_id:entry.id,status:reviewStatus,notes:reviewStatus==='rejected'?'Rechazada desde Inventario':'Revisada desde Inventario',lines},reviewStatus==='rejected'?'Solicitud rechazada.':'Solicitud revisada.'); };
  const next=()=>{const last=rows[rows.length-1];if(!last)return;setCursors((current)=>[...current.slice(0,page+1),{timestamp:last.created_at,id:last.id}]);setPage((current)=>current+1);};
  const itemNames = useMemo(() => new Map(data.items.map((item) => [item.id, item.name])), [data.items]);
  const visibleRows = rows.map((entry) => ({
    ...entry,
    lines: entry.lines.map((line) => ({ ...line, item_name: itemNames.get(line.item_id) ?? line.item_name })),
  })).filter((entry) => `${entry.created_by} ${entry.notes} ${entry.lines.map((line) => line.item_name).join(' ')}`
    .toLocaleLowerCase('es-CO').includes(search.trim().toLocaleLowerCase('es-CO')));
  return <section className="mt-5"><div className="flex flex-wrap items-end justify-between gap-3"><div><h2 className={sectionTitle}>Solicitudes, conteos y daños</h2><p className={sectionCopy}>20 registros por página. Los filtros se resuelven en PostgreSQL.</p></div><button className={primaryButton} onClick={onCreate}>Nuevo reporte</button></div>
    <div className="mt-4 max-w-md"><Field label="Buscar en esta página"><input className={inputClass} value={search} onChange={(event)=>setSearch(event.target.value)} placeholder="Artículo, nota o usuario" /></Field></div>
    {area?<p className="mt-4 rounded-[0.9rem] border border-cyanGlow/20 bg-cyanGlow/[0.06] px-4 py-3 text-sm text-mist">Vista operativa de {inventoryAreaName(data.areas,area)}: solo se consultan reportes autorizados para tu área.</p>:null}
    <div className="mt-4 grid gap-3 rounded-[1rem] border border-white/10 bg-black/15 p-4 sm:grid-cols-2 xl:grid-cols-4"><Field label="Vista"><select className={inputClass} value={scope} onChange={(event)=>changeScope(event.target.value as 'pending'|'all')}><option value="pending">Pendientes</option><option value="all">Todos</option></select></Field><Field label="Tipo"><select className={inputClass} value={kind} onChange={(event)=>resetFilter(event.target.value as 'all'|InventorySubmissionKind,status)}><option value="all">Todos</option><option value="replenishment">Reposición</option><option value="count">Conteo</option><option value="damage">Daño</option></select></Field><Field label="Estado"><select className={inputClass} value={status} onChange={(event)=>resetFilter(kind,event.target.value)}><option value="all">{scope==='pending'?'Todos los pendientes':'Todos'}</option>{Object.entries(inventoryStatusLabels).filter(([value])=>scope==='all'||pendingStatuses.includes(value)).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></Field><Field label="Área"><select className={inputClass} value={areaFilter} disabled={Boolean(area)} onChange={(event)=>resetFilter(kind,status,event.target.value as 'all'|InventoryArea)}><option value="all">Todas</option>{data.areas.filter((entry)=>entry.active).map((entry)=><option key={entry.code} value={entry.code}>{entry.name}</option>)}</select></Field></div>
    {pageError?<PageError message={pageError}/>:null}{loading&&!hasLoaded?<p className="mt-5 text-sm text-cyanGlow">Cargando solicitudes…</p>:null}
    {hasLoaded?<div className="mt-5 space-y-4">{visibleRows.map((entry)=><article key={entry.id} className={`${card} relative overflow-hidden`}><InventorySubmissionStage kind={entry.kind} status={entry.status}/><div className="flex flex-wrap justify-between gap-3"><div><p className="font-semibold text-ivory">{submissionKindLabels[entry.kind]} · {inventoryAreaName(data.areas,entry.area)}</p><p className="mt-1 text-sm text-mist">{dateTime(entry.created_at)} · {entry.created_by}</p></div><InventoryStatusBadge status={entry.status}/></div><div className="mt-4 space-y-2">{entry.lines.map((line)=><SubmissionLineDetails key={line.id} data={data} entry={entry} line={line} applications={receiptHistory?.[line.id]??[]} receiptHistoryLoading={entry.kind==='replenishment'&&receiptHistory===null} amount={amounts[line.id]} canEdit={data.can_manage&&['sent','partially_approved'].includes(entry.status)} onAmountChange={(value)=>setAmounts((current)=>({...current,[line.id]:value}))}/>)}</div>{entry.notes?<p className="mt-3 text-sm text-mist">{entry.notes}</p>:null}{entry.status==='draft'?<div className="mt-4"><button disabled={busy} className={primaryButton} onClick={()=>void onRun({action:'send_submission',submission_id:entry.id},'Reporte enviado para revisión.')}>Enviar borrador</button></div>:null}{data.can_manage&&['sent','partially_approved'].includes(entry.status)?<div className="mt-4 flex flex-wrap gap-2"><button disabled={busy} className={primaryButton} onClick={()=>void review(entry,'approved')}>{entry.kind==='count'?'Revisar conteo':entry.kind==='damage'?'Revisar daño':'Aprobar'}</button>{entry.kind==='replenishment'?<button disabled={busy} className={ghostButton} onClick={()=>void review(entry,'partially_approved')}>Aprobar parcial</button>:null}<button disabled={busy} className={dangerButton} onClick={()=>void review(entry,'rejected')}>Rechazar</button></div>:null}{data.can_manage&&entry.kind==='replenishment'&&['approved','partially_received'].includes(entry.status)&&entry.lines.some((line)=>Number(line.approved_quantity??0)>Number(line.received_quantity??0))?<div className="mt-4"><button disabled={busy} className={primaryButton} onClick={()=>onReceive(entry)}>Registrar recepción</button></div>:null}</article>)}{!visibleRows.length?<StateCard title="Sin reportes">No hay registros con estos filtros y búsqueda.</StateCard>:null}<PageNavigation page={page} hasMore={hasMore} loading={loading} onPrevious={()=>setPage((current)=>Math.max(current-1,0))} onNext={next}/></div>:null}
  </section>;
}
function SubmissionLineDetails({ data, entry, line, applications, receiptHistoryLoading, amount, canEdit, onAmountChange }: { data: InventoryData; entry: InventorySubmission; line: InventorySubmission['lines'][number]; applications: InventorySubmissionReceiptApplication[]; receiptHistoryLoading: boolean; amount: string | undefined; canEdit: boolean; onAmountChange: (value: string) => void }) {
  const parsedNotes = parseInventorySubmissionLineNotes(line.notes);
  const item = data.items.find((candidate) => candidate.id === line.item_id);
  const requested = Number(line.requested_quantity ?? 0);
  const receiptSummary=summarizeInventorySubmissionReceiptApplications(line,applications);
  const unit=item?.base_unit??parsedNotes.presentation?.content_unit??'unit'; const precision=item?.precision_scale??3;
  if(entry.kind==='replenishment') return <div className="rounded-[0.9rem] bg-black/20 p-3 text-sm"><strong className="text-ivory">{line.item_name}</strong>{parsedNotes.presentation?<div className="mt-1 text-mist"><p>Presentación solicitada: {parsedNotes.presentation.package_quantity} × {parsedNotes.presentation.presentation_name}</p><p>Equivale a: {formatInventoryQuantity(requested,unit,precision)}</p></div>:null}<div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 rounded-[0.7rem] border border-white/8 bg-black/15 p-3 text-xs"><p className="text-mist">Solicitado<strong className="mt-1 block text-ivory">{formatInventoryQuantity(requested,unit,precision)}</strong></p><p className="text-mist">Aprobado<strong className="mt-1 block text-ivory">{receiptSummary.approved_quantity==null?'Pendiente':formatInventoryQuantity(receiptSummary.approved_quantity,unit,precision)}</strong></p><p className="text-mist">Recibido<strong className="mt-1 block text-emerald-200">{formatInventoryQuantity(receiptSummary.received_quantity,unit,precision)}</strong></p><p className="text-mist">Pendiente por recibir<strong className="mt-1 block text-cyanGlow">{receiptSummary.pending_quantity==null?'Pendiente de aprobación':formatInventoryQuantity(receiptSummary.pending_quantity,unit,precision)}</strong></p></div>{parsedNotes.notes?<p className="mt-2 text-xs text-mist">{parsedNotes.notes}</p>:null}<details className="mt-3 rounded-[0.7rem] border border-white/8 bg-white/[0.025] px-3 py-2"><summary className="cursor-pointer text-xs font-semibold text-cyanGlow">Historial de recepciones{receiptHistoryLoading?'':` · ${applications.length}`}</summary>{receiptHistoryLoading?<p className="mt-2 text-xs text-mist">Cargando historial…</p>:applications.length?<div className="mt-2 space-y-2 border-t border-white/8 pt-2">{applications.map((application)=><div key={`${application.receipt_id}-${application.receipt_line_id}`} className="text-xs text-mist"><p className="font-semibold text-ivory">{dateTime(application.received_at)} · {formatInventoryQuantity(Number(application.applied_quantity),unit,precision)}</p><p className="mt-1">Presentación: {application.presentation_name_snapshot??'Unidad base directa'}{application.package_quantity==null?'':` · ${application.package_quantity} envase(s)`}</p><p className="mt-1">{application.purchase_id?`Compra ${application.purchase_id.slice(0,8)}`:application.document_reference?`Documento ${application.document_reference}`:`Recepción ${application.receipt_id.slice(0,8)}`}</p></div>)}</div>:<p className="mt-2 text-xs text-mist">Aún no hay recepciones vinculadas.</p>}</details></div>;
  return <div className="grid gap-3 rounded-[0.9rem] bg-black/20 p-3 text-sm sm:grid-cols-[minmax(0,1fr)_auto_auto]"><div><strong className="text-ivory">{line.item_name}</strong><p className="mt-1 text-mist">{parsedNotes.notes || 'Sin nota'}</p></div>{entry.kind === 'count' ? <p className="text-mist">Observado: {line.observed_quantity}</p> : <p className="text-mist">Cantidad: {item ? formatInventoryQuantity(requested, item.base_unit, item.precision_scale) : line.requested_quantity}</p>}{canEdit ? <input aria-label={`Cantidad aprobada ${line.item_name}`} className={`${inputClass} w-32`} value={amount ?? String(line.requested_quantity ?? line.observed_quantity ?? 0)} onChange={(event) => onAmountChange(event.target.value)} /> : <p className="text-mist">Aprobado: {line.approved_quantity ?? 'Pendiente'}</p>}</div>;
}

function HistoryTab({ data, refreshVersion }: { data: InventoryData; refreshVersion: number }) {
  const itemNames = useMemo(() => new Map(data.items.map((item) => [item.id, item.name])), [data.items]);
  const [month,setMonth]=useState(inventoryMonthValue()); const [rows,setRows]=useState<InventoryData['movements']>([]); const [hasMore,setHasMore]=useState(false); const [loading,setLoading]=useState(true); const [exporting,setExporting]=useState(false); const [pageError,setPageError]=useState<string|null>(null); const [hasLoaded,setHasLoaded]=useState(false); const [cursors,setCursors]=useState<Array<InventoryCursor|null>>([null]); const [page,setPage]=useState(0);
  useEffect(()=>{let active=true;setLoading(true);setPageError(null);void loadInventoryMovementsPage(month,cursors[page]).then((result)=>{if(active){setRows(result.rows);setHasMore(result.has_more);setHasLoaded(true);}}).catch((reason)=>{if(active)setPageError(reason instanceof Error?reason.message:'No se pudo cargar el historial.');}).finally(()=>{if(active)setLoading(false);});return()=>{active=false;};},[month,page,cursors,refreshVersion]);
  const changeMonth=(value:string)=>{setMonth(value);setCursors([null]);setPage(0);}; const next=()=>{const last=rows[rows.length-1];if(!last)return;setCursors((current)=>[...current.slice(0,page+1),{timestamp:last.occurred_at,id:last.id}]);setPage((current)=>current+1);};
  const exportCsv=async()=>{setExporting(true);setPageError(null);try{const allRows=await loadInventoryMovementExport(month);downloadInventoryCsv(`inventario-${month}.csv`,inventoryMovementCsv(allRows));}catch(reason){setPageError(reason instanceof Error?reason.message:'No se pudo exportar el historial.');}finally{setExporting(false);}};
  return <section className="mt-5"><div className="flex flex-wrap items-end justify-between gap-3"><div><h2 className={sectionTitle}>Historial inmutable</h2><p className={sectionCopy}>50 movimientos por página. El mes y la exportación completa se resuelven en PostgreSQL.</p></div><button className={ghostButton} disabled={exporting} onClick={()=>void exportCsv()}>{exporting?'Exportando…':'Exportar CSV del mes'}</button></div>
    <div className="mt-4 max-w-xs"><Field label="Mes"><input className={inputClass} type="month" value={month} onChange={(event)=>changeMonth(event.target.value)}/></Field></div>{pageError?<PageError message={pageError}/>:null}{loading&&!hasLoaded?<p className="mt-5 text-sm text-cyanGlow">Cargando movimientos…</p>:null}
    {hasLoaded?<><div className="mt-5 overflow-x-auto rounded-[1.1rem] border border-white/10"><table className="min-w-full text-left text-sm"><thead className="bg-white/[0.05] text-xs uppercase tracking-[0.13em] text-mist"><tr><th className="p-3">Fecha</th><th className="p-3">Artículo</th><th className="p-3">Movimiento</th><th className="p-3">Cantidad</th><th className="p-3">Costo rastreado</th><th className="p-3">Responsable</th><th className="p-3">Referencia</th></tr></thead><tbody>{rows.map((row)=><tr key={row.id} className="border-t border-white/8"><td className="p-3 text-mist">{dateTime(row.occurred_at)}</td><td className="p-3 text-ivory">{itemNames.get(row.item_id) ?? row.item_name}</td><td className="p-3"><span className="text-ivory">{movementLabels[row.movement_type]??row.movement_type}</span><br/><span className="text-xs text-mist">{row.reason}</span></td><td className={`p-3 font-semibold ${Number(row.quantity_delta)<0?'text-rose-200':'text-emerald-200'}`}>{Number(row.quantity_delta)>0?'+':''}{formatInventoryQuantity(Number(row.quantity_delta),row.base_unit_snapshot)}</td><td className="p-3 text-mist">{row.tracked_value_delta==null?'Sin costo conocido':money(Math.abs(Number(row.tracked_value_delta)))}</td><td className="p-3 text-mist">{row.actor}</td><td className="p-3 text-xs text-mist">{row.sales_session_id||row.order_item_id||'Operación interna'}</td></tr>)}</tbody></table></div>{!rows.length?<StateCard title="Sin movimientos">No hay movimientos en el mes seleccionado.</StateCard>:null}<PageNavigation page={page} hasMore={hasMore} loading={loading} onPrevious={()=>setPage((current)=>Math.max(current-1,0))} onNext={next}/></>:null}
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

function MenuRecipesTab({ data, onConfigure }: { data: InventoryData; onConfigure: (menuKey: string) => void }) {
  const [search,setSearch]=useState('');
  const [status,setStatus]=useState<InventoryMenuRecipeStatus|'all'>('all');
  const [availability, setAvailability] = useState<keyof typeof menuAvailabilityOptions | 'all'>('visible-available');
  const [preparationArea, setPreparationArea] = useState('all');
  const [expandedProducts, setExpandedProducts] = useState<Record<string, boolean>>({});
  const products = useMemo(() => menuProductsWithPreparationArea(data.menu_items), [data.menu_items]);
  const preparationAreas = [...new Set<string>(['bar', 'kitchen', ...products.map((item) => item.area)])];
  const rows = useMemo(() => {
    const selection = availability === 'all' ? null : menuAvailabilityOptions[availability];
    const matchingProducts = products.filter((item) => (
      (preparationArea === 'all' || item.area === preparationArea)
      && (!selection || (item.visible === selection.visible && item.disponible === selection.disponible))
    ));
    return buildInventoryMenuRecipeRows(matchingProducts, data.recipes, data.items, data.option_groups);
  }, [availability, data.items, data.option_groups, data.recipes, preparationArea, products]);
  const normalizedSearch=search.trim().normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLocaleLowerCase('es-CO');
  const matchingRows = rows.filter((row) => !normalizedSearch || row.name.normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es-CO').includes(normalizedSearch));
  const byProduct = new Map<string, typeof rows>();
  for (const row of matchingRows) {
    const group = byProduct.get(row.source_key);
    if (group) group.push(row);
    else byProduct.set(row.source_key, [row]);
  }
  const filtered = [...byProduct.values()].filter((group) => status === 'all' || group.some((row) => row.status === status));
  return <section className="mt-5">
    <div><h2 className={sectionTitle}>Consumo del menú</h2><p className={sectionCopy}>Recetas, costo vigente por última compra real y margen bruto estimado de cada producto.</p></div>
    <p className="mt-4 text-sm text-mist"><strong className="text-ivory">{filtered.length}</strong> productos</p>
    <div className="mt-5 grid gap-3 rounded-[1.1rem] border border-white/10 bg-white/[0.025] p-4 md:grid-cols-2"><Field label="Buscar producto"><input aria-label="Buscar producto del menú" className={inputClass} value={search} onChange={(event)=>setSearch(event.target.value)} placeholder="Nombre del producto" /></Field><Field label="Estado de receta"><select aria-label="Filtrar recetas por estado" className={inputClass} value={status} onChange={(event)=>setStatus(event.target.value as InventoryMenuRecipeStatus|'all')}><option value="all">Todos</option><option value="missing">Sin receta</option><option value="configured">Configurada</option><option value="partial">Costo parcial</option></select></Field>
      <Field label="Visibilidad y disponibilidad"><select aria-label="Visibilidad y disponibilidad" className={inputClass} value={availability} onChange={(event) => setAvailability(event.target.value as typeof availability)}>
        {Object.entries(menuAvailabilityOptions).map(([value, option]) => <option key={value} value={value}>{option.label}</option>)}
        <option value="all">Todos</option>
      </select></Field>
      <Field label="Área de preparación"><select aria-label="Área de preparación" className={inputClass} value={preparationArea} onChange={(event) => setPreparationArea(event.target.value)}>
        <option value="all">Todas las áreas</option>
        {preparationAreas.map((area) => <option key={area} value={area}>{inventoryAreaName(data.areas, area)}</option>)}
      </select></Field>
    </div>
    <div className="mt-5 grid gap-3">
      {filtered.map((group) => {
        const product = group[0];
        return <article key={product.source_key} className={card}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="font-semibold text-ivory">{product.name}</h3>
              <p className="text-sm text-mist">{product.tipo} · {inventoryAreaName(data.areas, product.area)}</p>
            </div>
            <button className={ghostButton} onClick={() => onConfigure(product.source_key)}>Configurar</button>
          </div>
          {product.selections ? <details className="mt-3 border-t border-white/10 pt-3"
            onToggle={(event) => {
              const open = event.currentTarget.open;
              setExpandedProducts((current) => current[product.source_key] === open ? current : { ...current, [product.source_key]: open });
            }}>
            <summary className="cursor-pointer text-sm font-semibold text-cyanGlow">{group.length} {group.length === 1 ? 'combinación' : 'combinaciones'}</summary>
            {expandedProducts[product.source_key] ? <ul className="mt-3 grid gap-3 xl:grid-cols-2">
              {group.map((row) => <li key={recipeSelectionKey(row.selections)} className="rounded-xl border border-white/10 p-3">
                <h4 className="text-sm font-semibold text-ivory">{formatRecipeSelections(row.selections) || 'Sin opciones seleccionadas'}</h4>
                <RecipeProfitability row={row} />
              </li>)}
            </ul> : null}
          </details> : <RecipeProfitability row={product} />}
        </article>;
      })}
      {!filtered.length ? <StateCard title="Sin resultados">No hay productos que coincidan con los filtros seleccionados.</StateCard> : null}
    </div>
  </section>;
}

function RecipeProfitability({ row }: { row: InventoryMenuRecipeRow }) {
  return <>
    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-mist">
      <InventoryRecipeStatusBadge status={row.status} />
      <span>{row.cost_status === 'pending' ? 'Costo pendiente' : 'Última compra real'}</span>
      <span>{inventoryRecipeIngredients(row.components)}</span>
    </div>
    <dl className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
      <div><dt className="text-mist">Costo vigente</dt><dd>{inventoryRecipeCost(row.status, row.calculated_cost)}</dd></div>
      <div><dt className="text-mist">Precio de venta</dt><dd>{row.price == null ? '—' : money(row.price)}</dd></div>
      <div><dt className="text-mist">Utilidad bruta</dt><dd>{row.gross_profit == null ? '—' : money(row.gross_profit)}</dd></div>
      <div><dt className="text-mist">Margen bruto</dt><dd>{inventoryRecipeMargin(row)}</dd></div>
    </dl>
  </>;
}

function InventoryRecipeStatusBadge({status}:{status:InventoryMenuRecipeStatus}) { const styles={missing:'border-white/12 bg-white/[0.05] text-mist',configured:'border-emerald-300/25 bg-emerald-300/10 text-emerald-100',partial:'border-amberGlow/25 bg-amberGlow/10 text-amber-100'}; return <span className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-1 text-[0.68rem] font-semibold ${styles[status]}`}>{inventoryMenuRecipeStatusLabels[status]}</span>; }
function inventoryRecipeIngredients(components:Array<{name:string;quantity_base:number|null;unit:InventoryUnit}>) { if(!components.length)return '—'; const visible=components.slice(0,4).map((component)=>component.quantity_base==null?component.name:`${component.name} ${formatInventoryQuantity(component.quantity_base,component.unit)}`); return `${visible.join(', ')}${components.length>4?` +${components.length-4}`:''}`; }
function inventoryRecipeCost(status:InventoryMenuRecipeStatus,cost:number|null) { if(status==='missing')return '—'; if(status==='partial')return cost==null?'Parcial · sin costo conocido':`Parcial ${money(cost)}`; return cost==null?'—':money(cost); }

function inventoryRecipeMargin(row: InventoryMenuRecipeRow) {
  if (row.estimated_margin == null) return '—';
  const formatted = new Intl.NumberFormat('es-CO', { style: 'percent', maximumFractionDigits: 1 }).format(row.estimated_margin / 100);
  return row.cost_status === 'partial' ? `${formatted} · estimación parcial` : formatted;
}

function ConfigurationTab({ data, onAction, onEditItem, onEditPresentation, onEditArea }: { data: InventoryData; onAction: (modal: Modal, itemId?: string) => void; onEditItem: (item: InventoryItem) => void; onEditPresentation: (presentation: InventoryData['presentations'][number]) => void; onEditArea: (area: InventoryAreaDefinition) => void }) {
  const [search,setSearch]=useState(''); const [area,setArea]=useState<InventoryArea|'all'>('all'); const [usageType,setUsageType]=useState<InventoryUsageType|'all'>('all'); const [active,setActive]=useState<'all'|'active'|'inactive'>('all');
  const filteredItems=data.items.filter((item)=>inventoryItemMatchesSearch(item,search)&&(area==='all'||item.areas.includes(area))&&(usageType==='all'||item.usage_type===usageType)&&(active==='all'||item.active===(active==='active')));
  return <section className="mt-5"><div className="flex flex-wrap items-end justify-between gap-3"><div><h2 className={sectionTitle}>Configuración administrativa</h2><p className={sectionCopy}>Administra artículos, áreas responsables, unidades base y presentaciones de compra.</p></div><div className="flex flex-wrap gap-2"><button className={ghostButton} onClick={() => XLSX.writeFile(createInventoryTemplateWorkbook(), 'plantilla-inventario-zafiro.xlsx')}>Descargar plantilla</button><button className={ghostButton} onClick={() => onAction('export')}>Exportar inventario actual</button><button className={primaryButton} onClick={() => onAction('import')}>Importar inventario</button></div></div>
    <details className="group mt-6 rounded-[1.1rem] border border-white/10 bg-white/[0.025]">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-4 p-5 [&::-webkit-details-marker]:hidden"><div><h3 className="font-display text-2xl text-ivory">Áreas de inventario</h3><p className="mt-2 text-sm text-mist">Organizan artículos y reportes. Crear un área no crea roles ni espacios del POS.</p></div><span className="inline-flex shrink-0 items-center gap-2 text-xs font-semibold uppercase tracking-[0.15em] text-cyanGlow"><span className="group-open:hidden">Mostrar</span><span className="hidden group-open:inline">Ocultar</span><span aria-hidden="true" className="flex h-4 w-4 items-center justify-center text-sm leading-none transition group-open:rotate-180">▾</span></span></summary>
      <div className="border-t border-white/10 p-5"><div className="flex justify-end"><button className={primaryButton} onClick={()=>onAction('area')}>Crear área</button></div><div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">{data.areas.map((area)=><article key={area.code} className={card}><div className="flex items-start justify-between gap-3"><div><p className="font-semibold text-ivory">{area.name}</p><p className="mt-1 font-mono text-xs text-mist">{area.code}</p></div><span className={`rounded-full border px-2.5 py-1 text-[0.62rem] uppercase tracking-[0.12em] ${area.active?'border-emerald-300/25 bg-emerald-300/10 text-emerald-100':'border-white/10 bg-white/[0.04] text-mist'}`}>{area.active?'Activa':'Inactiva'}</span></div><p className="mt-3 text-sm text-mist">{area.system_protected?'Área operativa del POS':'Área de inventario'}</p><button className={`${ghostButton} mt-4`} onClick={()=>onEditArea(area)}>Editar</button></article>)}</div></div>
    </details>
    <div className="mt-5 grid gap-4 md:grid-cols-2"><ActionCard title="Artículos" copy="Unidad base, áreas, mínimos y objetivos." action="Crear artículo" onClick={() => onAction('item')} /><ActionCard title="Presentaciones" copy="Varios paquetes o envases por artículo." action="Crear presentación" onClick={() => onAction('presentation')} /></div>
    <p className="mt-4 text-sm text-mist">Las recetas y sus costos se administran desde la pestaña <strong className="text-ivory">Consumo del menú</strong>.</p>
    <div className="mt-6 grid gap-3 rounded-[1.1rem] border border-white/10 bg-white/[0.025] p-4 sm:grid-cols-2 xl:grid-cols-4"><Field label="Buscar artículos y presentaciones"><input aria-label="Buscar artículos configurados" className={inputClass} value={search} onChange={(event)=>setSearch(event.target.value)} placeholder="Nombre o código" /></Field><Field label="Área"><select aria-label="Filtrar configuración por área" className={inputClass} value={area} onChange={(event)=>setArea(event.target.value as InventoryArea|'all')}><option value="all">Todas</option>{data.areas.filter((entry)=>entry.active).map((entry)=><option key={entry.code} value={entry.code}>{entry.name}</option>)}</select></Field><Field label="Tipo"><select aria-label="Filtrar configuración por tipo" className={inputClass} value={usageType} onChange={(event)=>setUsageType(event.target.value as InventoryUsageType|'all')}><option value="all">Todos</option><option value="consumable">Consumibles</option><option value="operational">Operativos</option></select></Field><Field label="Estado"><select aria-label="Filtrar configuración por estado" className={inputClass} value={active} onChange={(event)=>setActive(event.target.value as 'all'|'active'|'inactive')}><option value="all">Todos</option><option value="active">Activos</option><option value="inactive">Inactivos</option></select></Field></div>
    <div className="mt-4 grid gap-3 md:grid-cols-2">{filteredItems.map((item) => <div key={item.id} className={card}><div className="flex items-start justify-between gap-3"><div><p className="font-semibold text-ivory">{item.name}</p><p className="mt-1 text-sm text-mist">Base: {inventoryUnitLabels[item.base_unit]} · {item.areas.map((code)=>inventoryAreaName(data.areas,code)).join(' · ')}</p></div><button className={ghostButton} onClick={() => onEditItem(item)}>Editar</button></div><div className="mt-4 space-y-2">{data.presentations.filter((row) => row.item_id === item.id).map((row) => <button key={row.id} onClick={() => onEditPresentation(row)} className="block w-full rounded-[0.8rem] border border-white/8 bg-black/15 px-3 py-2 text-left text-sm text-mist hover:border-cyanGlow/25">{row.name} · {row.content_per_package} {inventoryUnitLabels[row.content_unit]} · Costo sugerido: {row.suggested_package_cost == null ? 'Sin registrar' : money(row.suggested_package_cost)} {row.active ? '' : '· Inactiva'}</button>)}{!data.presentations.some((row) => row.item_id === item.id) ? <div className="space-y-2">
      <p className="text-sm text-mist">Sin presentaciones</p>
      <button type="button" className={ghostButton} onClick={() => onAction('presentation', item.id)}>+ Crear presentación</button>
    </div> : null}</div></div>)}</div>{!filteredItems.length?<StateCard title="Sin resultados">No hay artículos configurados que coincidan con la búsqueda.</StateCard>:null}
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
          <input type="checkbox" autoFocus checked={includeConfiguration} onChange={(event) => setIncludeConfiguration(event.target.checked)} />
          Configuración del inventario
        </label>
        <label className="flex items-center gap-3 rounded-[0.9rem] border border-white/10 px-3 py-3 text-sm text-ivory">
          <input type="checkbox" checked={includeProfitability} onChange={(event) => setIncludeProfitability(event.target.checked)} />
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
  const activeAreas=data.areas.filter((entry)=>entry.active); const initialArea=area ?? activeAreas[0]?.code ?? '';
  const [kind,setKind]=useState<InventorySubmissionKind>('replenishment'); const [submissionStatus,setSubmissionStatus]=useState<'draft'|'sent'>('sent'); const [selectedArea,setArea]=useState<InventoryArea>(initialArea); const available=filterInventoryItemsByArea(data.items,selectedArea); const [itemId,setItemId]=useState(available[0]?.id??''); const [itemSearch,setItemSearch]=useState(''); const [quantity,setQuantity]=useState(''); const [notes,setNotes]=useState('');
  const selection=getInventoryItemSearchSelection(available,itemId,itemSearch);
  const selectedItemAvailable = selection.options.some((item) => item.id === itemId);
  const changeItemSearch=(value:string)=>{const next=getInventoryItemSearchSelection(available,itemId,value);setItemSearch(value);setItemId(next.selectedItemId);};
  return <Dialog title="Nuevo reporte de inventario" onClose={onClose}><form className="space-y-4" onSubmit={(event)=>{event.preventDefault(); if (!selectedItemAvailable) return; void onSave({action:'submit',kind,area:selectedArea,status:submissionStatus,notes,lines:[{item_id:itemId,[kind==='count'?'observed_quantity':'requested_quantity']:Number(quantity),notes}]},submissionStatus==='draft'?'Borrador guardado.':'Reporte enviado para revisión.');}}><Field label="Tipo"><select className={inputClass} value={kind} onChange={(e)=>setKind(e.target.value as InventorySubmissionKind)}><option value="replenishment">Solicitud de reposición</option><option value="count">Conteo físico</option><option value="damage">Daño o pérdida</option></select></Field>{!area?<Field label="Área"><select className={inputClass} value={selectedArea} onChange={(e)=>{setItemSearch('');setArea(e.target.value);setItemId(filterInventoryItemsByArea(data.items,e.target.value)[0]?.id??'');}}>{activeAreas.map((entry)=><option key={entry.code} value={entry.code}>{entry.name}</option>)}</select></Field>:null}<Field label="Buscar artículo"><input aria-label="Buscar artículo para reporte" className={inputClass} value={itemSearch} onChange={(event)=>changeItemSearch(event.target.value)} placeholder="Nombre o código" /></Field><Field label="Artículo"><select className={inputClass} required value={selectedItemAvailable ? itemId : ''} disabled={!selection.options.length} onChange={(e)=>setItemId(e.target.value)}>{!selectedItemAvailable ? <option value="">{selection.options.length ? 'Selecciona un artículo' : 'Sin artículos coincidentes'}</option> : null}{selection.options.map((item)=><option key={item.id} value={item.id}>{item.name} · {formatInventoryQuantity(item.balance,item.base_unit)}</option>)}</select></Field><Field label={kind==='count'?'Cantidad física observada':'Cantidad'}><input className={inputClass} type="number" min="0" step="0.001" required value={quantity} onChange={(e)=>setQuantity(e.target.value)} /></Field><Field label="Notas"><textarea className={inputClass} rows={3} value={notes} onChange={(e)=>setNotes(e.target.value)} /></Field><Field label="Guardar como"><select className={inputClass} value={submissionStatus} onChange={(e)=>setSubmissionStatus(e.target.value as 'draft'|'sent')}><option value="sent">Enviar a revisión</option><option value="draft">Guardar borrador</option></select></Field><p className="text-sm text-mist">Enviar este reporte no cambia las existencias.</p><DialogButtons busy={busy} onClose={onClose} label={submissionStatus==='draft'?'Guardar borrador':'Enviar reporte'} disabled={!selectedArea||!selectedItemAvailable||quantity===''}/></form></Dialog>;
}

function ItemDialog({ data,initial,busy,onClose,onSave,onDelete }: DialogProps & { data: InventoryData; initial: InventoryItem | null; onDelete:(id:string)=>void }) { const [name,setName]=useState(initial?.name??''); const [usageType,setUsageType]=useState<InventoryUsageType>(initial?.usage_type??'consumable'); const [unit,setUnit]=useState<InventoryUnit>(initial?.base_unit??'unit'); const [minimum,setMinimum]=useState(initial?.minimum_quantity==null?'':String(initial.minimum_quantity)); const [target,setTarget]=useState(initial?.target_quantity==null?'':String(initial.target_quantity)); const defaultArea=data.areas.find((entry)=>entry.active)?.code; const [areas,setAreas]=useState<InventoryArea[]>(initial?.areas??(defaultArea?[defaultArea]:[])); const selectableAreas=data.areas.filter((entry)=>entry.active||initial?.areas.includes(entry.code)); return <Dialog title={initial?'Editar artículo':'Crear artículo'} onClose={onClose}><form className="space-y-4" onSubmit={(e)=>{e.preventDefault();void onSave({action:'save_item',id:initial?.id,name,base_unit:unit,active:initial?.active??true,precision_scale:unit==='unit'?0:3,minimum_quantity:minimum||null,target_quantity:target||null,usage_type:usageType,areas},initial?'Artículo actualizado.':'Artículo creado. Registra su conteo inicial para activar seguimiento.');}}><Field label="Nombre"><input className={inputClass} required value={name} onChange={(e)=>setName(e.target.value)}/></Field><Field label="Unidad base"><select disabled={Boolean(initial)} className={inputClass} value={unit} onChange={(e)=>setUnit(e.target.value as InventoryUnit)}><option value="unit">Unidad</option><option value="gram">Gramo</option><option value="milliliter">Mililitro</option></select></Field><Field label="Tipo de uso"><select className={inputClass} value={usageType} onChange={(event)=>setUsageType(event.target.value as InventoryUsageType)}><option value="consumable">Consumible</option><option value="operational">Operativo</option></select><p className="mt-2 text-xs leading-5 text-mist">{usageType==='consumable'?'Puede participar en recetas y consumos automáticos.':'Se controla por existencias, conteos, daños y reposición, pero no se consume por ventas.'}</p></Field><div className="grid grid-cols-2 gap-3"><Field label="Mínimo"><input className={inputClass} type="number" min="0" step="0.001" value={minimum} onChange={(e)=>setMinimum(e.target.value)}/></Field><Field label="Objetivo"><input className={inputClass} type="number" min="0" step="0.001" value={target} onChange={(e)=>setTarget(e.target.value)}/></Field></div><Field label="Áreas responsables"><div className="grid gap-3 sm:grid-cols-2">{selectableAreas.map((area)=><label key={area.code} className={`flex gap-2 text-sm ${area.active?'text-mist':'text-mist/60'}`}><input type="checkbox" checked={areas.includes(area.code)} disabled={!area.active} onChange={(e)=>setAreas((current)=>e.target.checked?[...new Set([...current,area.code])]:current.filter((value)=>value!==area.code))}/>{area.name}{area.active?'':' (inactiva, se conserva)'}</label>)}</div></Field>{initial?<button type="button" className={dangerButton} disabled={busy} onClick={()=>onDelete(initial.id)}>Eliminar artículo</button>:null}<DialogButtons busy={busy} onClose={onClose} label={initial?'Guardar cambios':'Crear artículo'} disabled={!name.trim()||!areas.length}/></form></Dialog>; }

function AreaDialog({ initial,busy,onClose,onSave,onDelete }: DialogProps & { initial: InventoryAreaDefinition | null; onDelete:(code:string)=>void }) { const [name,setName]=useState(initial?.name??''); const [code,setCode]=useState(initial?.code??''); const [active,setActive]=useState(initial?.active??true); const normalizeCode=(value:string)=>value.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,''); return <Dialog title={initial?'Editar área':'Crear área de inventario'} onClose={onClose}><form className="space-y-4" onSubmit={(event)=>{event.preventDefault();void onSave({action:'save_area',id:initial?.id,code:initial?.code??normalizeCode(code||name),name,active},initial?'Área actualizada.':'Área creada.');}}><Field label="Nombre"><input className={inputClass} required value={name} onChange={(event)=>{setName(event.target.value);if(!initial&&!code)setCode(normalizeCode(event.target.value));}} /></Field><Field label="Código estable"><input className={inputClass} required disabled={Boolean(initial)} value={code} onChange={(event)=>setCode(normalizeCode(event.target.value))} placeholder="ej. bodega" /></Field>{initial?<label className="flex items-center gap-3 text-sm text-mist"><input type="checkbox" checked={active} disabled={initial.system_protected} onChange={(event)=>setActive(event.target.checked)}/> Área activa{initial.system_protected?' (protegida por el POS)':''}</label>:null}<p className="text-sm text-mist">El código no podrá cambiarse después. El área organiza inventario; no crea roles ni pantallas del POS.</p>{initial&&!initial.system_protected?<button type="button" className={dangerButton} disabled={busy} onClick={()=>onDelete(initial.code)}>Eliminar área</button>:null}<DialogButtons busy={busy} onClose={onClose} label={initial?'Guardar cambios':'Crear área'} disabled={!name.trim()||!normalizeCode(code||name)}/></form></Dialog>; }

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
  const costSummary=summarizeInventoryRecipeCost(data.recipes.filter((row) => row.menu_item_source_key === menuKey));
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
        saved={(data.option_groups ?? []).filter((group) => group.menu_item_source_key === menuKey)}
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
              {!component.controls_inventory?<p className="mt-3 rounded-[0.8rem] border border-amberGlow/15 bg-black/15 px-3 py-2 text-xs leading-5 text-amber-100">{component.quantity_base===''?'Componente descriptivo sin cantidad definida. No se descontará ni podrá costearse automáticamente.':'Se usará para calcular el costo, pero no generará movimientos automáticos de inventario.'}</p>:null}
            </div>
          </div>;
        })}
      </div>
      <button type="button" className={ghostButton} onClick={()=>setComponents((current)=>[...current,{item_id:recipeItems[0]?.id??'',controls_inventory:true,quantity_base:''}])}>Añadir componente</button>
      <div className="rounded-[0.9rem] border border-white/10 bg-black/15 p-4 text-sm text-mist">
        <p>{costSummary.isPartial?'Costo calculado parcial':'Costo calculado'}: <strong className="text-ivory">{costSummary.cost==null?'Sin costo conocido':money(costSummary.cost)}</strong>.</p>
        <p className="mt-2 text-xs">Todo componente con cantidad definida participa en el costo según la última compra real. Solo los marcados para descuento automático generan movimientos de inventario. El cambio afecta entregas futuras; cada consumo anterior conserva su receta y costo.</p>
      </div>
      <DialogButtons busy={busy} onClose={onClose} label="Guardar receta" disabled={invalid}/>
      </form>}
    </div>
  </Dialog>;
}

function RecipeOptionsEditor({ menuKey, saved, items, busy, onClose, onSave }: DialogProps & {
  menuKey: string;
  saved: InventoryMenuOptionGroup[];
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
        <label className="flex items-center gap-2 text-sm text-ivory"><input type="checkbox" checked={group.active} onChange={(event) => updateGroup(group.code, { active: event.target.checked })} /> Grupo activo</label>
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
            <label className="flex items-center gap-2 text-sm text-ivory"><input type="checkbox" checked={option.active} onChange={(event) => updateOption(group, option.code, { active: event.target.checked })} /> Opción activa</label>
          </div>
          {option.components.map((component, index) => <div key={index} className="mt-3 space-y-2 rounded-lg border border-white/10 p-3">
            <Field label="Artículo"><SearchableInventoryItemSelect items={availableItems} value={component.item_id} ariaLabel={'Buscar artículo de ' + (option.name || 'la opción')}
              onChange={(itemId) => updateComponent(group, option, index, { item_id: itemId })} /></Field>
            <Field label={'Cantidad base · ' + (itemById.has(component.item_id) ? inventoryUnitLabels[itemById.get(component.item_id)!.base_unit] : 'Unidad base')}>
              <input className={inputClass} type="number" min="0.001" step="0.001" required value={component.quantity_base || ''}
                onChange={(event) => updateComponent(group, option, index, { quantity_base: Number(event.target.value) })} />
            </Field>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-sm text-ivory"><input type="checkbox" checked={component.controls_inventory}
                onChange={(event) => updateComponent(group, option, index, { controls_inventory: event.target.checked })} /> Descontar del inventario</label>
              <button type="button" className={dangerButton} onClick={() => updateOption(group, option.code, { components: option.components.filter((_, i) => i !== index) })}>Quitar componente</button>
            </div>
          </div>)}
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

function PageNavigation({page,hasMore,loading,onPrevious,onNext}:{page:number;hasMore:boolean;loading:boolean;onPrevious:()=>void;onNext:()=>void}) { return <nav className="mt-5 flex items-center justify-between gap-3" aria-label="Navegación de resultados"><button type="button" className={ghostButton} disabled={loading||page===0} onClick={onPrevious}>Anterior</button><span className="text-center text-xs text-mist">Página {page+1}{!loading&&!hasMore?' · Última página':''}</span><button type="button" className={ghostButton} disabled={loading||!hasMore} onClick={onNext}>Siguiente</button></nav>; }
function PageError({message}:{message:string}) { return <div role="alert" className="mt-5 rounded-[0.9rem] border border-rose-300/30 bg-rose-300/10 p-3 text-sm text-rose-100">{message}</div>; }
function Metric({label,value,tone}:{label:string;value:string;tone?:'warn'}) { return <article className={`rounded-[1.1rem] border p-4 ${tone==='warn'?'border-amberGlow/22 bg-amberGlow/[0.06]':'border-white/10 bg-white/[0.035]'}`}><p className="text-xs uppercase tracking-[0.16em] text-mist">{label}</p><p className="mt-2 font-display text-3xl text-ivory">{value}</p></article>; }
function StateCard({title,children}:{title:string;children:ReactNode}) { return <div className="mt-6 rounded-[1.1rem] border border-white/10 bg-white/[0.035] p-6"><h2 className="font-display text-2xl text-ivory">{title}</h2><p className="mt-2 text-sm text-mist">{children}</p></div>; }
function ActionCard({title,copy,action,onClick}:{title:string;copy:string;action:string;onClick:()=>void}) { return <article className={card}><h3 className="font-display text-2xl text-ivory">{title}</h3><p className="mt-2 text-sm leading-6 text-mist">{copy}</p><button className={`${primaryButton} mt-5`} onClick={onClick}>{action}</button></article>; }

const inputClass='w-full rounded-[0.9rem] border border-white/10 bg-obsidian/60 px-4 py-3 text-base text-ivory outline-none transition focus:border-cyanGlow/40';
const lockedValueClass='w-full rounded-[0.9rem] border border-white/10 bg-white/[0.04] px-4 py-3 text-base text-ivory';
const primaryButton='rounded-full border border-cyanGlow/30 bg-cyanGlow/12 px-4 py-2.5 text-xs font-semibold uppercase tracking-[0.18em] text-cyanGlow transition hover:bg-cyanGlow/18 disabled:cursor-not-allowed disabled:opacity-50';
const ghostButton='rounded-full border border-white/12 bg-white/[0.05] px-4 py-2.5 text-xs font-semibold uppercase tracking-[0.18em] text-ivory transition hover:border-cyanGlow/25 hover:bg-white/[0.09] disabled:cursor-not-allowed disabled:border-white/5 disabled:bg-white/[0.02] disabled:text-mist/40 disabled:opacity-50';
const dangerButton='rounded-full border border-rose-300/25 bg-rose-300/10 px-4 py-2.5 text-xs font-semibold uppercase tracking-[0.16em] text-rose-100 disabled:opacity-50';
const tabButton='shrink-0 rounded-full border px-4 py-2.5 text-xs font-semibold uppercase tracking-[0.16em] transition';
const card='rounded-[1.1rem] border border-white/10 bg-white/[0.035] p-5';
const sectionTitle='font-display text-3xl text-ivory';
const sectionCopy='mt-2 max-w-3xl text-sm leading-6 text-mist';
