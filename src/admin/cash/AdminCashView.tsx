import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { Link, Navigate } from "react-router-dom";
import { useSupabaseAuth } from "../../auth/SupabaseAuthProvider";
import { AdminLayout } from "../AdminLayout";
import { useModalScrollLock } from "../useModalScrollLock";
import {
  bogotaToday,
  categories,
  cashInput,
  dateTime,
  expectedCash,
  kinds,
  manualKinds,
  eventCashLabels,
  methods,
  money,
  movementCsv,
  movementTotals,
  origins,
  type CashData,
  type Movement,
} from "./cash.domain";
import { loadCash, saveCash } from "./cash.repository";
import { loadInventory, loadInventoryPendingReplenishments, saveInventoryPurchase, subscribeToInventoryRealtime } from "../inventory/inventory.repository";
import type { InventoryData, InventorySubmission } from "../inventory/inventory.domain";
import { InventoryPurchaseLinesEditor, buildInventoryPurchaseLines, createInventoryPurchaseLine, inventoryPurchaseLinesValid, inventoryPurchaseTotal, rememberInventoryPurchasePresentations, type InventoryPurchaseDraftLine } from "../inventory/InventoryPurchaseLinesEditor";
import { salesDayOptions } from "../../shared/operations/salesBusinessDate";
import { sessionDetailUrl } from './sessionFinance';
import { EventFinancialReport } from '../events/EventFinancialReport';

const input =
  "w-full rounded-xl border border-white/20 bg-obsidian p-3 text-ivory";
const button =
  "rounded-full border border-cyanGlow/40 px-4 py-2 text-cyanGlow transition duration-200 hover:-translate-y-0.5 hover:border-cyanGlow hover:bg-cyanGlow/10 hover:shadow-[0_8px_24px_rgba(47,201,255,0.12)] active:translate-y-0 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyanGlow/60 disabled:pointer-events-none disabled:opacity-40";
const panel =
  "space-y-4 rounded-2xl border border-white/10 bg-white/[0.03] p-4 sm:p-6";
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-2">
      <span className="text-sm text-mist">{label}</span>
      {children}
    </label>
  );
}
function Options({ items }: { items: Record<string, string> }) {
  return (
    <>
      {Object.entries(items).map(([key, label]) => (
        <option key={key} value={key}>
          {label}
        </option>
      ))}
    </>
  );
}
function Amount({
  name,
  onChange,
}: {
  name?: string;
  onChange?: (s: string) => void;
}) {
  return (
    <div className="relative">
    <span aria-hidden="true" className="pointer-events-none absolute left-4 top-3 text-mist">$</span>
    <input
      className={`${input} pl-9 pr-16 text-lg tabular-nums`}
      name={name ?? "amount"}
      type="text"
      inputMode="decimal"
      placeholder="0"
      autoComplete="off"
      required
      onChange={(e) => {
        const field = e.target;
        const result = cashInput(field.value);
        field.setCustomValidity?.(result ? '' : 'Ingresa un importe válido, con máximo dos decimales separados por coma.');
        if (!result) { onChange?.(''); return; }
        const position = field.selectionStart;
        const logical = position == null ? null : field.value.slice(0, position).replace(/\./g, '').length;
        field.value = result.display;
        if (logical !== null) {
          let cursor = 0, seen = 0;
          while (cursor < result.display.length && seen < logical) { if (result.display[cursor] !== '.') seen++; cursor++; }
          field.setSelectionRange?.(cursor, cursor);
        }
        onChange?.(result.value);
      }}
    />
    <span aria-hidden="true" className="pointer-events-none absolute right-4 top-3 text-sm leading-7 text-mist">COP</span>
    </div>
  );
}

export function AdminCashView({ embedded = false, initialAction = null, onClose }: { embedded?: boolean; initialAction?: 'session' | 'movement' | null; onClose?: () => void } = {}) {
  const { isCatalogAdmin, staffRoles, user } = useSupabaseAuth();
  const admin = isCatalogAdmin || staffRoles.includes("superadmin");
  const allowed = admin || staffRoles.includes("cashier");
  const [data, setData] = useState<CashData | null>(null);
  const [sessionId, setSessionId] = useState("");
  const [month, setMonth] = useState(() => bogotaToday().slice(0, 7));
  const [modal, setModal] = useState<'session' | 'movement' | null>(initialAction);
  useModalScrollLock(Boolean(modal));
  const [baseSavedForClose, setBaseSavedForClose] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [kind, setKind] = useState<keyof typeof manualKinds>("expense");
  const [origin, setOrigin] = useState<Movement["origin"]>("register");
  const [category, setCategory] = useState<keyof typeof categories>("personal");
  const [includeInventory, setIncludeInventory] = useState(false);
  const [inventoryData, setInventoryData] = useState<InventoryData | null>(null);
  const [purchaseLines, setPurchaseLines] = useState<InventoryPurchaseDraftLine[]>([]);
  const [pendingSubmissions,setPendingSubmissions]=useState<InventorySubmission[]|null>(null);
  const [pendingSubmissionsLoading,setPendingSubmissionsLoading]=useState(false);
  const [pendingSubmissionsError,setPendingSubmissionsError]=useState<string|null>(null);
  const [submissionNotice,setSubmissionNotice]=useState<string|null>(null);
  const [purchaseSourcesVersion,setPurchaseSourcesVersion]=useState(0);
  const [movementAmount, setMovementAmount] = useState("");
  const [counted, setCounted] = useState("");
  const purchaseTotal = includeInventory && inventoryData ? inventoryPurchaseTotal(inventoryData,purchaseLines) : null;
  const purchaseTotalDisplay = purchaseTotal == null ? '' : cashInput(String(purchaseTotal).replace('.', ','))?.display ?? String(purchaseTotal);
  const dayOptions = salesDayOptions();
  const [voiding, setVoiding] = useState<Movement | null>(null);
  const [filters, setFilters] = useState({
    start: "",
    end: "",
    category: "",
    method: "",
    origin: "",
    session: "selected",
  });
  const inFlight = useRef(false);
  const pendingKey = `zafiro-cash-pending:${user?.id ?? ""}`;
  type Pending = { id: string; payload: Record<string, unknown> };
  const [pending, setPending] = useState<Pending | null>(() => {
    try {
      return JSON.parse(localStorage.getItem(pendingKey) ?? "null");
    } catch {
      return null;
    }
  });
  const loadVersion = useRef(0);
  const initialSelection = useRef(true);
  async function refresh() {
    const version = ++loadVersion.current;
    const next = await loadCash();
    if (version !== loadVersion.current) return;
    setData(next);
    const currentSession = next.sessions.find(s => s.status === 'open');
    if (initialSelection.current && currentSession) {
      initialSelection.current = false;
      setSessionId(currentSession.id);
      setMonth(currentSession.business_date.slice(0, 7));
      return;
    }
    initialSelection.current = false;
    setSessionId(
      (current) =>
        current ||
        next.sessions.find((s) => (embedded || s.business_date.startsWith(month)) && s.status === "open")?.id ||
        (embedded ? '' : next.sessions.find(s => s.business_date.startsWith(month))?.id) ||
        "",
    );
  }
  useEffect(() => {
    if (allowed) void refresh().catch((e) => setError(e.message));
  }, [allowed]);
  useEffect(() => allowed ? subscribeToInventoryRealtime((kinds) => {
    if(kinds.includes('receipt')) void refresh().catch((e)=>setError(e.message));
    if(includeInventory&&kinds.some((kind)=>['receipt','submission','configuration'].includes(kind))) setPurchaseSourcesVersion((current)=>current+1);
  }) : undefined, [allowed,includeInventory]);
  useEffect(() => {
    if(!includeInventory)return;
    let active=true;setPendingSubmissionsLoading(true);setPendingSubmissionsError(null);
    void Promise.allSettled([loadInventory(),loadInventoryPendingReplenishments()]).then(([inventory,pending])=>{
      if(!active)return;
      if(inventory.status==='fulfilled'){setInventoryData(inventory.value);setPurchaseLines((current)=>current.length?current:[createInventoryPurchaseLine(inventory.value)]);}else setError(inventory.reason instanceof Error?inventory.reason.message:'No se pudo cargar inventario.');
      if(pending.status==='fulfilled')setPendingSubmissions(pending.value);else setPendingSubmissionsError(pending.reason instanceof Error?pending.reason.message:'No se pudieron cargar las solicitudes aprobadas.');
    }).finally(()=>{if(active)setPendingSubmissionsLoading(false);});
    return()=>{active=false;};
  },[includeInventory,purchaseSourcesVersion]);
  useEffect(() => {
    if (!modal || typeof document === 'undefined') return;
    const previous = document.activeElement as HTMLElement | null;
    return () => previous?.focus();
  }, [modal]);
  if (!allowed) return <Navigate to="/admin/pos" replace />;
  const selected = data?.sessions.find((s) => s.id === sessionId);
  const active = data?.sessions.find((s) => s.status === "open");
  const monthSessions = (data?.sessions ?? []).filter(s => s.business_date.startsWith(month));
  function closeModal() { if (busy) return; setBaseSavedForClose(false); setModal(null); onClose?.(); }
  function openModal(action: 'session' | 'movement') {
    setBaseSavedForClose(false);
    if (active) setMonth(active.business_date.slice(0, 7));
    setSessionId(active?.id ?? ''); setCounted(''); setError(''); setModal(action);
  }
  const register = data?.registers.find(
    (c) => c.sales_session_id === sessionId,
  );
  const isActive = selected?.status === "open";
  const components = register?.components ?? selected?.components;
  const expected = components ? expectedCash(components) : null;
  const difference =
    counted !== "" && expected !== null
      ? Math.round((Number(counted) - expected) * 100) / 100
      : null;
  const movements = (data?.movements ?? []).filter(
    (m) =>
      (filters.session === 'selected' || m.expense_date.startsWith(month)) &&
      (filters.session === "all" ||
        (filters.session === "none"
          ? !m.sales_session_id
          : m.sales_session_id === sessionId)) &&
      (!filters.start || m.expense_date >= filters.start) &&
      (!filters.end || m.expense_date <= filters.end) &&
      (!filters.category || m.category === filters.category) &&
      (!filters.method || m.method === filters.method) &&
      (!filters.origin || m.origin === filters.origin),
  );
  const totals = movementTotals(movements);
  async function run(payload: Record<string, unknown>, form?: HTMLFormElement) {
    if (inFlight.current) return;
    const continueToClose = modal === 'session' && payload.action === 'open' && Boolean(active) && payload.session === active?.id;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    let request: Pending | null = null;
    try {
      request = JSON.parse(
        localStorage.getItem(pendingKey) ?? "null",
      ) as Pending | null;
      if (
        request &&
        JSON.stringify(request.payload) !== JSON.stringify(payload)
      ) {
        setPending(request);
        throw new Error(
          "Hay una operación pendiente de confirmar. Reinténtala antes de registrar otra.",
        );
      }
      request ??= { id: crypto.randomUUID(), payload };
      localStorage.setItem(pendingKey, JSON.stringify(request));
      setPending(request);
      const result = request.payload.action === 'purchase'
        ? await saveInventoryPurchase(request.id, request.payload)
        : await saveCash(request.id, request.payload);
      if(request.payload.action==='purchase')rememberInventoryPurchasePresentations(request.payload.lines);
      localStorage.removeItem(pendingKey);
      setPending(null);
      form?.reset();
      setCounted("");
      setVoiding(null);
      if (payload.action === "open")
        setSessionId(String((result as Record<string, unknown>).sales_session_id));
      setNotice("Operación guardada.");
      if (continueToClose) setBaseSavedForClose(true);
      else setModal(null);
      if (payload.action === 'open') setMonth((active?.business_date ?? salesDayOptions().suggested).slice(0, 7));
      try {
        await refresh();
      } catch (e) {
        setError(
          `Se guardó, pero no se pudo actualizar la vista: ${(e as Error).message}`,
        );
      }
      if (!continueToClose) onClose?.();
    } catch (e) {
      if ((e as { confirmedRejection?: boolean }).confirmedRejection) {
        localStorage.removeItem(pendingKey);
        setPending(null);
      }
      setError((e as Error).message);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  function submit(e: FormEvent<HTMLFormElement>, action: string) {
    e.preventDefault();
    const form = e.currentTarget;
    const values = Object.fromEntries(new FormData(form));
    if (action !== 'void') {
      const amount = cashInput(String(values.amount ?? ''));
      if (!amount?.value) { setError('Ingresa un importe válido. Usa coma para los decimales.'); return; }
      values.amount = amount.value;
    }
    if (
      action === "close" &&
      !window.confirm(
        "¿Guardar el arqueo y cerrar la jornada? Sus cifras quedarán protegidas.",
      )
    )
      return;
    const payload: Record<string, unknown> = {
      ...values,
      action,
      session: sessionId || null,
    };
    if (action === "open" && !active) { payload.session = null; payload.business_date = salesDayOptions().suggested; }
    if (action === "close") payload.expected = expected;
    if (action === "movement") {
      payload.kind = kind;
      payload.origin = kind === "expense" ? origin : "register";
      if (payload.origin === "register") payload.method = "cash";
      if (kind !== "expense") {
        payload.category = null;
        payload.date = selected?.business_date ?? bogotaToday();
      }
      if (values.relation === "none") payload.session = null;
      delete payload.relation;
      if(kind==='expense'&&category==='supplies'&&includeInventory){
        if(!inventoryData||!inventoryPurchaseLinesValid(inventoryData,purchaseLines)){setError('Completa los productos recibidos y sus cantidades.');return;}
        const productsTotal=inventoryPurchaseTotal(inventoryData,purchaseLines);
        if(productsTotal==null){setError('Registra el costo real de cada producto.');return;}
        if(Number(payload.amount)!==productsTotal){setError(`El total de productos (${money(productsTotal)}) debe coincidir exactamente con el gasto (${money(Number(payload.amount))}).`);return;}
        payload.action='purchase'; payload.source='cash'; payload.payment_origin=payload.origin;
        payload.total_cost=productsTotal; payload.lines=buildInventoryPurchaseLines(inventoryData,purchaseLines);
        payload.supplier=values.supplier||null; payload.document_reference=values.document_reference||null;
      }
    }
    if (action === "void") {
      payload.movement = voiding?.id;
      delete payload.session;
    }
    void run(payload, form);
  }
  function exportCsv() {
    const url = URL.createObjectURL(
      new Blob([movementCsv(movements)], { type: "text/csv;charset=utf-8" }),
    );
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "zafiro-caja-gastos.csv";
    anchor.click();
    URL.revokeObjectURL(url);
  }
  const operationDialog = modal && (
    <div className="zafiro-viewport-overlay zafiro-modal-backdrop z-[100] bg-black/75 [--zafiro-modal-padding:1rem]">
      <div role="dialog" aria-modal="true" onKeyDown={e => {
        if (e.key === 'Escape') { e.stopPropagation(); closeModal(); }
        if (e.key === 'Tab') {
          const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)'));
          const first = items[0], last = items[items.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
        }
      }} data-zafiro-modal-scroller aria-label={modal === 'movement' ? 'Registrar movimiento' : !active ? 'Abrir jornada y caja' : 'Arqueo y cierre de jornada'} className="zafiro-modal-panel w-full max-w-xl rounded-2xl border border-white/20 bg-obsidian p-4">
        <div className="mb-5 flex justify-end border-b border-white/10 pb-4">
          <button autoFocus type="button" className="rounded-full border border-white/14 bg-white/[0.06] px-4 py-2 text-sm font-semibold uppercase tracking-[0.22em] text-ivory transition hover:border-cyanGlow/24 hover:bg-white/[0.1] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyanGlow/20 disabled:cursor-not-allowed disabled:opacity-60" disabled={busy} onClick={closeModal}>
            Cerrar
          </button>
        </div>
        {error && <p role="alert" className="my-3 text-rose-200">{error}</p>}
        {pending && <button type="button" disabled={busy} className={button} onClick={() => void run(pending.payload)}>Reintentar operación pendiente</button>}
        {!data ? <p>Cargando caja...</p> : <>
            <div className="space-y-4">
              {baseSavedForClose && !register && <div className={panel}>
                <p>Base guardada. Actualiza los datos para continuar con el arqueo.</p>
                <button type="button" className={button} disabled={busy} onClick={() => { setError(''); void refresh().catch(e => setError(e.message)); }}>Continuar al arqueo</button>
              </div>}
              {(!baseSavedForClose && modal === "session" && (!active || (isActive && !register))) && (
                <form className={panel} onSubmit={(e) => submit(e, "open")}>
                  <h2 className="text-xl">
                    {active
                      ? "Completar base de la jornada activa"
                      : "Abrir jornada y caja"}
                  </h2>
                  <p className="text-sm text-mist">
                    La base puede ser cero. El responsable y la hora se
                    registran con tu sesión.
                  </p>
                  {active ? (
                    <p className="text-sm text-mist">
                      Fecha de la jornada: {active.business_date}. Ingresa el
                      efectivo que había al inicio de la jornada, sin incluir
                      las ventas cobradas después
                    </p>
                  ) : (
                    <p className="text-sm text-mist">Fecha de la jornada: {dayOptions.suggested} (automatica, corte a las 06:00 en Bogota).</p>
                  )}
                  <Field label="Base inicial (COP)">
                    <Amount />
                  </Field>
                  <Field label="Observación opcional">
                    <input className={input} name="notes" maxLength={2000} />
                  </Field>
                  <button disabled={busy} className={button}>
                    Registrar apertura
                  </button>
                </form>
              )}
              {modal === "movement" && <form className={panel} onSubmit={(e) => submit(e, "movement")}>
                <h2 className="text-xl">Registrar movimiento</h2>
                <Field label="Tipo">
                  <select
                    className={input}
                    value={kind}
                    onChange={(e) =>
                      setKind(e.target.value as keyof typeof manualKinds)
                    }
                  >
                    <Options items={manualKinds} />
                  </select>
                </Field>
                <p className="text-sm text-mist">
                  Un gasto desde caja ya descuenta efectivo: no registres otro
                  retiro por ese pago. Aportes y retiros no son ventas ni
                  gastos.
                </p>
                <Field label="Concepto / motivo">
                  <input
                    className={input}
                    required
                    name="concept"
                    maxLength={500}
                  />
                </Field>
                <Field label="Valor (COP)">
                  {kind==='expense'&&category==='supplies'&&includeInventory?<>
                    <input type="hidden" name="amount" value={purchaseTotalDisplay}/>
                    <div className="relative">
                      <span aria-hidden="true" className="pointer-events-none absolute left-4 top-3 text-mist">$</span>
                      <input aria-label="Valor total calculado desde los productos" className={`${input} cursor-not-allowed border-cyanGlow/25 bg-white/[0.04] pl-9 pr-16 text-lg tabular-nums text-mist opacity-80`} value={purchaseTotalDisplay} placeholder="Completa los costos de los productos" disabled readOnly/>
                      <span aria-hidden="true" className="pointer-events-none absolute right-4 top-3 text-sm leading-7 text-mist">COP</span>
                    </div>
                    <p className="mt-2 text-xs text-cyanGlow">Se calcula automáticamente con los productos recibidos.</p>
                  </>:<Amount onChange={setMovementAmount} />}
                </Field>
                {kind === "expense" && (
                  <>
                    <Field label="Categoría">
                      <select className={input} name="category" value={category} onChange={(event)=>{const next=event.target.value as keyof typeof categories;setCategory(next);if(next!=='supplies')setIncludeInventory(false);}}>
                        <Options items={categories} />
                      </select>
                    </Field>
                    <Field label="Fecha del gasto">
                      <input
                        className={input}
                        type="date"
                        required
                        name="date"
                        defaultValue={bogotaToday()}
                      />
                    </Field>
                    <Field label="Origen del dinero">
                      <select
                        className={input}
                        value={origin}
                        onChange={(e) =>
                          setOrigin(e.target.value as Movement["origin"])
                        }
                      >
                        <Options items={origins} />
                      </select>
                    </Field>
                    {origin !== "register" && (
                      <>
                        <Field label="Método de pago">
                          <select className={input} name="method">
                            <Options items={methods} />
                          </select>
                        </Field>
                        <Field label="Jornada relacionada">
                          <select className={input} name="relation">
                            <option value="none">
                              Sin jornada (gasto fuera de caja)
                            </option>
                            {isActive && register && (
                              <option value="selected">
                                Jornada seleccionada
                              </option>
                            )}
                          </select>
                        </Field>
                      </>
                    )}
                    {category === 'supplies' && <section className="space-y-4 rounded-xl border border-cyanGlow/20 bg-cyanGlow/[0.05] p-4">
                      <label className="flex cursor-pointer items-center justify-between gap-4"><span><strong className="block text-ivory">Registrar productos recibidos en inventario</strong><span className="mt-1 block text-sm text-mist">Crea una sola compra vinculada al gasto y actualiza las existencias.</span></span><input aria-label="Registrar productos recibidos en inventario" type="checkbox" checked={includeInventory} onChange={(event)=>{setIncludeInventory(event.target.checked);setMovementAmount('');}} /></label>
                      {includeInventory ? inventoryData ? <>
                        {pendingSubmissionsLoading?<p className="text-sm text-cyanGlow">Actualizando solicitudes pendientes…</p>:null}
                        {submissionNotice?<p role="status" className="rounded-xl border border-amberGlow/25 bg-amberGlow/[0.07] p-3 text-sm text-amber-100">{submissionNotice}</p>:null}
                        <InventoryPurchaseLinesEditor data={inventoryData} lines={purchaseLines} setLines={setPurchaseLines} pendingSubmissions={pendingSubmissions} pendingError={pendingSubmissionsError} onSubmissionNotice={setSubmissionNotice} autoSelectPendingSubmissions/>
                        <div className="rounded-xl border border-white/10 bg-black/15 p-3 text-sm"><p>Total de la compra y del gasto: <strong>{purchaseTotal==null?'Completa los costos':money(purchaseTotal)}</strong></p></div>
                        <div className="grid gap-3 sm:grid-cols-2"><Field label="Proveedor (opcional)"><input className={input} name="supplier" maxLength={300}/></Field><Field label="Documento (opcional)"><input className={input} name="document_reference" maxLength={300}/></Field></div>
                      </> : <p className="text-sm text-cyanGlow">Cargando artículos y presentaciones…</p> : null}
                    </section>}
                  </>
                )}
                {(kind !== "expense" || origin === "register") && (
                  <p className="text-sm text-mist">
                    Efectivo · Caja del local · Jornada seleccionada abierta.{" "}
                    {(!isActive || !register) &&
                      "Selecciona la jornada activa y registra su base primero."}
                  </p>
                )}
                <Field label="Observación opcional">
                  <input className={input} name="notes" maxLength={2000} />
                </Field>
                <button
                  className={button}
                  disabled={
                    busy ||
                    ((kind !== "expense" || origin === "register") &&
                      (!isActive || !register)) ||
                    (kind==='expense'&&category==='supplies'&&includeInventory&&(!inventoryData||!inventoryPurchaseLinesValid(inventoryData,purchaseLines)||purchaseTotal==null))
                  }
                >
                  {kind==='expense'&&category==='supplies'&&includeInventory?'Guardar compra y entrada':'Guardar movimiento'}
                </button>
              </form>}
              {modal === "session" && isActive && register && (
                <form className={panel} onSubmit={(e) => submit(e, "close")}>
                  <h2 className="text-xl">Arqueo y cierre de jornada</h2>
                  <p>
                    Esperado:{" "}
                    {expected === null ? "Sin registrar" : money(expected)}
                  </p>
                  <Field label="Efectivo contado (COP)">
                    <Amount onChange={setCounted} />
                  </Field>
                  {difference !== null && (
                    <p aria-live="polite">
                      {difference < 0
                        ? "Faltante"
                        : difference > 0
                          ? "Sobrante"
                          : "Sin diferencia"}
                      : {money(Math.abs(difference))}
                    </p>
                  )}
                  <Field label="Explicación de diferencia (obligatoria si existe)">
                    <input
                      className={input}
                      name="reason"
                      required={difference !== null && difference !== 0}
                      maxLength={2000}
                    />
                  </Field>
                  <Field label="Observación del cierre">
                    <textarea className={input} name="notes" maxLength={2000} />
                  </Field>
                  <p className="text-sm text-mist">
                    No se puede cerrar con cuentas abiertas, saldos pendientes o
                    pagos por confirmar.
                  </p>
                  <button className={button} disabled={busy}>
                    Guardar arqueo y cerrar
                  </button>
                </form>
              )}
            </div>

        </>}
      </div>
    </div>
  );
  if (embedded) return operationDialog;
  return (
    <AdminLayout>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="font-display text-3xl">Caja y gastos</h1>
            <p className="mt-2 text-mist">
              Pesos colombianos · Fechas de Bogotá · Base, recaudo y movimientos
              separados de ventas.
            </p>
          </div>
          <Link className={button} to="/admin/pos">
            Volver al POS
          </Link>
        </div>
        {error && (
          <p
            role="alert"
            className="rounded-xl bg-rose-500/10 p-4 text-rose-200"
          >
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="text-cyanGlow">
            {notice}
          </p>
        )}
        {pending && (
          <div className={panel}>
            <p>
              Operación pendiente de confirmar:{" "}
              {String(pending.payload.concept ?? pending.payload.action)}. El
              reintento utiliza la misma solicitud para evitar duplicados.
            </p>
            <button
              className={button}
              disabled={busy}
              onClick={() => void run(pending.payload)}
            >
              Reintentar operación pendiente
            </button>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          {data ? <>
            <button className={button} disabled={busy} onClick={() => openModal('session')}>{active ? 'Arqueo y cierre de jornada' : 'Abrir jornada y caja'}</button>
            <button className={button} disabled={busy} onClick={() => openModal('movement')}>Registrar movimiento</button>
            {allowed && selected && <Link to={sessionDetailUrl(selected.id)} className={button}>Ver detalle de la jornada</Link>}
          </> : null}
          <button
            type="button"
            className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-cyanGlow/40 text-cyanGlow transition duration-200 hover:-translate-y-0.5 hover:border-cyanGlow hover:bg-cyanGlow/10 hover:shadow-[0_8px_24px_rgba(47,201,255,0.12)] active:translate-y-0 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyanGlow/60 disabled:pointer-events-none disabled:opacity-40 sm:ml-auto"
            disabled={busy}
            aria-label="Recargar caja y gastos"
            title="Recargar caja y gastos"
            onClick={() => {
              setError("");
              void refresh().catch((e) => setError(e.message));
            }}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={`block h-4 w-4 shrink-0 ${busy ? 'animate-spin' : ''}`} aria-hidden="true"><path d="M21 12a9 9 0 0 0-15.2-6.5L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 15.2 6.5L21 16"/><path d="M16 16h5v5"/></svg>
          </button>
        </div>
        {!data ? (
          <p>Cargando módulo de caja…</p>
        ) : (
          <>
            <div className="grid gap-4 md:grid-cols-2">
              <Field label="Mes de consulta">
                <input type="month" className={input} value={month} disabled={busy} onChange={e => {
                  if (!e.target.value) return;
                  setMonth(e.target.value); setSessionId(''); setCounted('');
                  setFilters(f => ({ ...f, session: 'all', start: '', end: '' }));
                }} />
              </Field>
              <Field label="Jornada">
                <select
                  className={input}
                  value={sessionId}
                  onChange={(e) => {
                    setSessionId(e.target.value);
                    setFilters(f => ({ ...f, session: e.target.value ? 'selected' : 'all' }));
                    setCounted("");
                  }}
                  disabled={busy}
                >
                  <option value="">Selecciona una jornada</option>
                  {(modal ? data.sessions.filter(s => s.id === sessionId) : monthSessions).map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.session_label} ·{" "}
                      {s.status === "open" ? "Abierta" : "Cerrada"}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            {!monthSessions.length && <p className="text-mist">No hay jornadas en este mes. Puedes consultar los gastos sin jornada.</p>}
            <EventFinancialReport cashMonth={month} revision={loadVersion.current} />
            {selected && (
              <section className={panel}>
                <h2 className="text-xl">Arqueo · {selected.business_date}</h2>
                <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-6">
                  {[
                    [
                      "Base inicial",
                      components?.opening == null
                        ? "Sin registrar"
                        : money(components.opening),
                    ],
                    ["Cobros netos en efectivo", money(components?.cash ?? 0)],
                    ["Aportes", money(components?.contributions ?? 0)],
                    ["Gastos desde caja", money(components?.expenses ?? 0)],
                    ["Retiros", money(components?.withdrawals ?? 0)],
                    [
                      "Efectivo esperado",
                      expected === null ? "Sin registrar" : money(expected),
                    ],
                  ].map(([label, value]) => (
                    <div key={label}>
                      <p className="text-sm text-mist">{label}</p>
                      <p className="mt-2 text-lg">{value}</p>
                    </div>
                  ))}
                </div>
                {components?.event_ticket_receipts !== undefined && (
                  <dl className="grid gap-3 border-t border-white/10 pt-3 sm:grid-cols-3 lg:grid-cols-5">
                    {(Object.keys(eventCashLabels) as (keyof typeof eventCashLabels)[]).map((key) => (
                      <div key={key}><dt className="text-sm text-mist">{eventCashLabels[key]}</dt><dd>{money(components[key] ?? 0)}</dd></div>
                    ))}
                  </dl>
                )}
                {register ? (
                  <p className="text-sm text-mist">
                    Base registrada por {register.opened_by} ·{" "}
                    {dateTime(register.opened_at)} · {register.opening_notes}
                  </p>
                ) : (
                  <p className="text-mist">
                    Apertura y arqueo sin registrar. No se asignan bases ni
                    conteos históricos automáticamente.
                  </p>
                )}
                {register?.closed_at && (
                  <div className="space-y-2 border-t border-white/10 pt-4">
                    <p>
                      Contado: {money(register.counted!)} · Diferencia:{" "}
                      {money(register.difference!)} (
                      {register.difference! < 0
                        ? "Faltante"
                        : register.difference! > 0
                          ? "Sobrante"
                          : "Sin diferencia"}
                      )
                    </p>
                    <p>
                      {register.difference_reason} {register.closing_notes}
                    </p>
                    <p className="text-sm text-mist">
                      Cerrado por {register.closed_by} ·{" "}
                      {dateTime(register.closed_at)}
                    </p>
                    <p className="text-sm text-mist">
                      El arqueo protege la jornada, sus cuentas, pagos y
                      productos frente a cambios posteriores.
                    </p>
                  </div>
                )}
              </section>
            )}
            {operationDialog}
            <section className={panel}>
              <h2 className="text-xl">Consulta de movimientos y gastos</h2>
              <p className="text-sm text-mist">{filters.session === 'selected'
                ? 'Movimientos de la jornada seleccionada por su ID, aunque su fecha de gasto pertenezca a otro mes. El mes solo sirve para localizar jornadas; los filtros adicionales y el CSV respetan este criterio.'
                : 'Movimientos del mes elegido según la fecha del gasto. Los filtros adicionales y el CSV respetan este criterio.'}</p>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <Field label="Ámbito">
                  <select
                    className={input}
                    value={filters.session}
                    onChange={(e) =>
                      setFilters({ ...filters, session: e.target.value })
                    }
                  >
                    <option value="selected">Jornada seleccionada</option>
                    <option value="all">
                      Todas las jornadas del mes y gastos sin jornada
                    </option>
                    <option value="none">Sin jornada</option>
                  </select>
                </Field>
                <Field label="Desde (fecha del gasto)">
                  <input
                    type="date"
                    className={input}
                    value={filters.start}
                    onChange={(e) =>
                      setFilters({ ...filters, start: e.target.value })
                    }
                  />
                </Field>
                <Field label="Hasta">
                  <input
                    type="date"
                    className={input}
                    value={filters.end}
                    onChange={(e) =>
                      setFilters({ ...filters, end: e.target.value })
                    }
                  />
                </Field>
                {(["category", "method", "origin"] as const).map((key) => (
                  <Field
                    key={key}
                    label={
                      {
                        category: "Categoría",
                        method: "Método",
                        origin: "Origen",
                      }[key]
                    }
                  >
                    <select
                      className={input}
                      value={filters[key]}
                      onChange={(e) =>
                        setFilters({ ...filters, [key]: e.target.value })
                      }
                    >
                      <option value="">Todos</option>
                      <Options
                        items={
                          {
                            category: categories,
                            method: methods,
                            origin: origins,
                          }[key]
                        }
                      />
                    </select>
                  </Field>
                ))}
              </div>
              <p>
                Gastos pagados: {money(totals.expenses)} · Compras de insumos
                (incluidas en gastos): {money(totals.supplies)} · Aportes:{" "}
                {money(totals.contributions)} · Retiros:{" "}
                {money(totals.withdrawals)}
              </p>
              <p className="text-sm text-mist">
                Totales de los filtros, excluyendo anulados. Estos desembolsos
                no representan utilidad neta.
              </p>
              <button className={button} onClick={exportCsv}>
                Exportar detalle CSV
              </button>
              {!movements.length && (
                <p className="text-mist">
                  No hay movimientos para estos filtros.
                </p>
              )}
              <div className="grid gap-3 md:grid-cols-2">
                {movements.map((m) => (
                  <article
                    className="space-y-2 rounded-xl border border-white/10 p-4"
                    key={m.id}
                  >
                    <div className="flex justify-between gap-3">
                      <strong>
                        {kinds[m.kind]} · {m.concept}
                      </strong>
                      <span>{money(m.amount)}</span>
                    </div>
                    <p>
                      {m.category && `${categories[m.category]} · `}
                      {methods[m.method]} · {origins[m.origin]}
                    </p>
                    <p className="text-sm text-mist">
                      Fecha: {m.expense_date} · Registro:{" "}
                      {dateTime(m.created_at)} · {m.created_by}
                    </p>
                    <p className="text-sm">{m.notes}</p>
                    {m.purchase_id && <p className="rounded-lg border border-cyanGlow/15 bg-cyanGlow/[0.05] px-3 py-2 text-sm text-cyanGlow">Compra #{m.purchase_id.slice(0,8)} · Inventario recibido ✓</p>}
                    {m.voided_at ? (
                      <p className="text-rose-200">
                        Anulado: {m.void_reason} · {m.voided_by} ·{" "}
                        {dateTime(m.voided_at)}
                      </p>
                    ) : (
                      admin && m.kind in manualKinds &&
                      (!m.sales_session_id ||
                        data.sessions.some(
                          (s) =>
                            s.id === m.sales_session_id && s.status === "open",
                        )) && (
                        <button
                          className={button}
                          disabled={busy}
                          onClick={() => setVoiding(m)}
                        >
                          Anular con motivo
                        </button>
                      )
                    )}
                  </article>
                ))}
              </div>
            </section>
            {voiding && (
              <form className={panel} onSubmit={(e) => submit(e, "void")}>
                <h2 className="text-xl">
                  Anular: {voiding.concept} · {money(voiding.amount)}
                </h2>
                <p>Se conserva el original y se excluye de los cálculos.</p>
                <Field label="Motivo obligatorio">
                  <input
                    autoFocus
                    className={input}
                    name="reason"
                    required
                    maxLength={2000}
                  />
                </Field>
                <button className={button} disabled={busy}>
                  Confirmar anulación
                </button>{" "}
                <button
                  type="button"
                  className={button}
                  onClick={() => setVoiding(null)}
                  disabled={busy}
                >
                  Volver
                </button>
              </form>
            )}
          </>
        )}
      </div>
    </AdminLayout>
  );
}
