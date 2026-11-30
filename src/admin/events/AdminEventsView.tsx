import { useCallback, useEffect, useRef, useState } from 'react';
import { AdminLayout } from '../AdminLayout';
import { Armchair, CalendarDays, History, LayoutDashboard, RefreshCw, ScanLine, Ticket } from 'lucide-react';
import { useSupabaseAuth } from '../../auth/SupabaseAuthProvider';
import { EventAccess } from './EventAccess';
import { EventOrders, saleReceipt, type SaleReceipt } from './EventOrders';
import { EventReservations } from './EventReservations';
import { EventSettings } from './EventSettings';
import { EventOverview } from './EventOverview';
import { EventFinancialReport } from './EventFinancialReport';
import { EventHistory } from './EventHistory';
import { DialogFeedback, Empty, Loading, SectionHeading, SectionNav } from './events.layout';
import { eventCommand, getOperation, type Command, type EventRecord, type Operation } from './events.repository';
import { actionLabels, Button, Field, Note, inputClass, statuses, useEventsData } from './events.ui';
import { useAccessFeedback } from './useAccessFeedback';

const sections = [
  { id:'report', label:'Resumen', icon:LayoutDashboard },
  { id:'events', label:'Eventos', icon:CalendarDays },
  { id:'orders', label:'Entradas', icon:Ticket },
  { id:'access', label:'Control de acceso', icon:ScanLine },
  { id:'reservations', label:'Reservas', icon:Armchair },
  { id:'history', label:'Historial', icon:History },
] as const;
type Section = (typeof sections)[number]['id'];
interface Pending { id: string; payload: Command }

function readPending(key: string): Pending | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? 'null') as Pending | null;
    return value?.id && value.payload?.action ? value : null;
  } catch { return null; }
}

function EventsWorkspace({ storageKey, permissions }: { storageKey: string; permissions: string[] }) {
  const accessFeedback = useAccessFeedback();
  const can = (permission: string) => permissions.includes(permission);
  const available = {
    report: can('reports'), events: ['manage_events','manage_permissions','sales','payments','tickets'].some(can),
    orders: ['sales','payments','tickets','rotate_tokens','refund','void','correction'].some(can),
    access: can('access'), reservations: can('reservations') || can('view_reservations'), history: can('audit'),
  };
  const [pending, setPending] = useState(() => readPending(storageKey));
  const [tab, setTab] = useState<Section>(() => pending?.payload.action === 'redeem' && available.access ? 'access'
    : (Object.keys(available) as Section[]).find((section) => available[section]) ?? 'events');
  const [selected, setSelected] = useState(() => typeof pending?.payload.event_id === 'string' ? pending.payload.event_id : '');
  const [revision, setRevision] = useState(0);
  const [creationRecovery, setCreationRecovery] = useState(0);
  const [recoveredSale, setRecoveredSale] = useState<{ eventId: string; receipt: SaleReceipt } | null>(null);
  const [reportRevision, setReportRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(Boolean(pending));
  const [outcome, setOutcome] = useState<{ action: string; result: Operation } | null>(null);
  const [online, setOnline] = useState(navigator.onLine);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const refresh = useCallback(() => { setRevision((value) => value + 1); }, []);
  const clearRecoveredSale = useCallback(() => setRecoveredSale(null),[]);
  const eventList = useEventsData<EventRecord[]>('events','',{ cards:true },revision);
  const events = eventList.data ?? [];
  const accessEvents = tab === 'access' ? events.filter((event) => !['draft','cancelled','finished'].includes(event.status)) : events;
  const event = accessEvents.find((item) => item.id === selected) ?? accessEvents[0];
  const eventId = event?.id ?? '';
  const locked = busy || Boolean(pending);

  useEffect(() => {
    mounted.current = true;
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online',update);
    window.addEventListener('offline',update);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && navigator.onLine) setReportRevision((value) => value + 1);
    },30000);
    return () => {
      mounted.current = false;
      window.removeEventListener('online',update);
      window.removeEventListener('offline',update);
      window.clearInterval(timer);
    };
  }, []);

  function store(operation: Pending | null) {
    setPending(operation);
    try {
      if (operation) sessionStorage.setItem(storageKey,JSON.stringify(operation));
      else sessionStorage.removeItem(storageKey);
    } catch { /* In-memory retry remains available if browser storage is disabled. */ }
  }
  async function send(operation: Pending, recover: boolean) {
    if (inFlight.current || !navigator.onLine) return null;
    inFlight.current = true;
    setBusy(true);
    setUncertain(false);
    try {
      const existing = recover ? await getOperation(operation.id) : null;
      const result = existing ?? await eventCommand(operation.id,operation.payload);
      if (!mounted.current) return null;
      store(null);
      setOutcome({ action: operation.payload.action, result });
      if (operation.payload.action === 'redeem' && (!result.ok || (result.state?.authorized ?? 0) > 0)) {
        accessFeedback.notify(result.ok);
      }
      if (recover && result.ok && operation.payload.action !== 'redeem') {
        setCreationRecovery((value) => value + 1);
        const action = operation.payload.action;
        if (action === 'sale' && result.event_id && available.orders) {
          const receipt = saleReceipt(result,operation.payload);
          if (receipt) setRecoveredSale({ eventId:result.event_id, receipt });
          setSelected(result.event_id);
          setTab('orders');
        }
        if (['event_create','event_duplicate'].includes(action) && result.event_id && available.events) {
          setSelected(result.event_id);
          setTab('events');
        }
        if (action === 'reservation_create' && available.reservations) setTab('reservations');
      }
      if (operation.payload.action !== 'redeem' || !result.ok) refresh();
      return result;
    } catch {
      setUncertain(true);
      return null;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  async function run(payload: Command) {
    if (inFlight.current || pending || !navigator.onLine) return null;
    setOutcome(null);
    const operation = { id: crypto.randomUUID(), payload };
    store(operation);
    return send(operation,false);
  }
  const onAccess = tab === 'access' && available.access;
  const selector = accessEvents.length > 0 && <div className="min-w-0 basis-full sm:max-w-md sm:flex-1">
    <Field label={onAccess ? 'Evento para control de acceso' : 'Evento'}>
      <select className={inputClass} value={eventId} onChange={(change) => {
        setSelected(change.target.value);
        setOutcome(null);
      }}>
        {accessEvents.map((item) => <option key={item.id} value={item.id}>{item.title} · {statuses[item.status as keyof typeof statuses]}</option>)}
      </select>
    </Field>
  </div>;
  const feedback = <>
    {!online && <Note tone="pending">Sin conexión. La operación requiere confirmación del servidor.</Note>}
    {pending && <div className="grid gap-2 rounded-xl border border-amber-300/35 bg-amber-400/10 p-3" role="status">
      <p className="font-semibold">{busy ? 'Confirmando con el servidor…' : 'Resultado pendiente de verificación'}</p>
      {uncertain && <p className="text-sm">Recupera la operación original cuando vuelva la conexión.
        {pending.payload.action === 'redeem' && ' Espera la confirmación antes de colocar manillas.'}</p>}
      {!busy && <Button className="justify-self-start" disabled={!online} onClick={() => {
        if (pending.payload.action === 'redeem') accessFeedback.unlock();
        void send(pending,true);
      }}>Recuperar operación</Button>}
      {uncertain && <details className="text-xs text-mist"><summary className="cursor-pointer">Ver referencia</summary>
        <p className="mt-1 break-all">{actionLabels[pending.payload.action]} · {pending.id}</p></details>}
    </div>}
    {outcome && !(onAccess && outcome.action === 'redeem' && eventId) && <Note tone={outcome.result.ok ? 'success' : 'error'}>
      {outcome.result.ok ? `Operación confirmada · ${actionLabels[outcome.action]}.${outcome.result.state?.number ? ` Compra #${outcome.result.state.number}.` : ''}`
        : outcome.result.message}
    </Note>}
  </>;
  const currentSection = sections.find((item) => item.id === tab) ?? sections[0];
  return <AdminLayout>
    <section className="grid min-w-0 gap-4 sm:gap-5">
      <header className="flex min-w-0 items-center gap-3 border-b border-white/10 pb-4 sm:gap-4">
        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-cyanGlow/20 bg-[#172744] text-cyanGlow sm:h-12 sm:w-12">
          <CalendarDays size={23} aria-hidden="true" />
        </span>
        <h1 className="min-w-0 font-display text-3xl font-semibold leading-none sm:text-5xl">Eventos y Reservas</h1>
      </header>
      <SectionNav items={sections.filter((item) => available[item.id])} active={tab} locked={locked} select={(section) => {
        if (!selected && eventId) setSelected(eventId);
        setTab(section);
        setOutcome(null);
      }} />
      {(!online || pending || outcome) && <div className="grid gap-2 [body:has(dialog[open])_&]:hidden">{feedback}</div>}
      {eventList.error && <Note tone="error">{eventList.error}</Note>}
      {eventList.loading && !events.length && <Loading label="Cargando eventos…" />}
      <DialogFeedback.Provider value={{ locked, offline:!online, confirmed:outcome?.result.ok === true,
        feedback:(!online || pending || (outcome && (outcome.action !== 'sale' || !outcome.result.ok))) ? feedback : null }}>
      <fieldset disabled={locked || !online} className="grid min-w-0 gap-4">
        <SectionHeading title={currentSection.label} context={(tab === 'report' || tab === 'access') ? selector : null}
          action={<Button variant="quiet" aria-label="Actualizar" title="Actualizar" className="max-sm:w-11 max-sm:!px-0" onClick={refresh}>
          <RefreshCw size={16} aria-hidden="true" /><span className="hidden sm:inline">Actualizar</span>
        </Button>} />
        {available[tab] && <>
          {tab === 'report' && <>
            {event ? <EventOverview eventId={event.id} revision={revision+reportRevision} />
              : !eventList.loading && <Empty icon={LayoutDashboard} title="Selecciona un evento para ver sus indicadores" />}
            <EventFinancialReport revision={revision+reportRevision} />
          </>}
          {tab === 'events' && <EventSettings key={creationRecovery} event={event} events={events} revision={revision} run={run} onSelected={setSelected}
            canManage={can('manage_events')} canManagePermissions={can('manage_permissions')} loading={eventList.loading} />}
          {tab === 'orders' && (event ? <EventOrders key={`${event.id}:${creationRecovery}`} event={event} selector={selector}
            revision={revision} run={run} can={can} recovered={recoveredSale?.eventId === event.id ? recoveredSale.receipt : undefined}
            onRecoveredShown={clearRecoveredSale} />
            : !eventList.loading && <Empty icon={Ticket} title="Selecciona un evento para gestionar las entradas" />)}
          {tab === 'access' && (eventId ? <EventAccess key={eventId} eventId={eventId} run={run} locked={locked || !online}
            outcome={outcome?.action === 'redeem' ? outcome.result : null} clearOutcome={() => setOutcome(null)} feedback={accessFeedback} />
            : !eventList.loading && <Empty icon={ScanLine} title="No hay eventos disponibles para control de acceso" />)}
          {tab === 'reservations' && <EventReservations key={creationRecovery} events={events} revision={revision} run={run} can={can} />}
          {tab === 'history' && <EventHistory eventId={selected} revision={revision} events={events} />}
        </>}
      </fieldset>
      </DialogFeedback.Provider>
    </section>
  </AdminLayout>;
}

export default function AdminEventsView() {
  const { eventPermissions, user } = useSupabaseAuth();
  if (!eventPermissions.length || !user) return <AdminLayout><Note tone="error">Tu cuenta no tiene acceso a Eventos y Reservas.</Note></AdminLayout>;
  const storageKey = `zafiro-events-pending:${user.id}`;
  return <EventsWorkspace key={storageKey} storageKey={storageKey} permissions={eventPermissions} />;
}
