import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { CheckCircle2, Plus, Search, Ticket } from 'lucide-react';
import { dateTime, methods, money } from '../cash/cash.domain';
import { DigitalTicketPanel } from './DigitalTicketPanel';
import { bogotaTimestamp, saleAmounts } from './events.domain';
import type { Admission, Command, EventRecord, Operation, Order, TicketType } from './events.repository';
import { actionLabels, Button, Field, FormOptions, Options, Note, Paging, inputClass, gridClass, formText,
  paymentLabels, useEventsData, type RunCommand } from './events.ui';
import { ActionMenu, Badge, DataCell, DataList, dataRowClass, Empty, EventDialog, Loading, paymentTones, Quantity, toolbarClass, type Tone } from './events.layout';

const channels: Record<string, string> = { onsite: 'Presencial', whatsapp: 'WhatsApp', other: 'Otro' };
const orderStatuses: Record<string, string> = { active: 'Vigente', expired: 'Expirada', voided: 'Anulada' };
const priceQuote = { quote: true };
const orderFilters = { pending:'Pendientes de pago', partial:'Pago parcial', paid:'Pagadas', available:'Acceso disponible',
  used:'Parcialmente utilizadas', exhausted:'Agotadas', voided:'Anuladas', refunded:'Reembolsadas', expired:'Expiradas' };

export interface SaleReceipt { orderId: string; buyer: string; phone?: string; number?: number; quantity: number; total: number; paid: number }
export function saleReceipt(result: Operation, payload: Command): SaleReceipt | null {
  if (!result.ok || !result.order_id) return null;
  return { orderId:result.order_id, buyer:String(payload.buyer), quantity:Number(payload.quantity), number:result.state?.number,
    phone:typeof payload.phone === 'string' ? payload.phone : undefined,
    total:result.state?.total ?? Number(payload.unit_price) * Number(payload.quantity) - Number(payload.discount ?? 0),
    paid:result.state?.paid ?? Number(payload.amount ?? 0) };
}

const eventMethods = { ...methods, other: 'Otro electrónico' };
export const paymentDate = (form: FormData) => bogotaTimestamp(formText(form,'occurred_at')) ?? undefined;

function PaymentMethodField({ method, onChange }: { method: string; onChange: (method: string) => void }) {
  return <Field label="Método de pago"><select name="method" className={inputClass} value={method} onChange={(event) => onChange(event.target.value)} required>
    <option value="" disabled>Selecciona un método</option><Options items={eventMethods} />
  </select>{method === 'cash' && <span className="text-xs text-mist">Con Caja abierta y base inicial, el efectivo se registra en la jornada actual. Sin Caja habilitada, queda en Eventos y Reservas.</span>}</Field>;
}

function ElectronicPaymentFields() {
  return <>
    <Field label="Referencia electrónica"><input name="reference" maxLength={160} className={inputClass} required /></Field>
    <Field label="Fecha y hora del comprobante (Bogotá)"><input name="occurred_at" type="datetime-local" className={inputClass} />
      <span className="text-xs text-mist">Déjala vacía si el movimiento acaba de ocurrir.</span></Field>
  </>;
}

export function PaymentFields({ method = 'cash' }: { method?: string }) {
  const [selected, setSelected] = useState(method);
  return <>
    <PaymentMethodField method={selected} onChange={setSelected} />
    {selected && (selected === 'cash'
      ? <Field label="Referencia opcional"><input name="reference" maxLength={160} className={inputClass} /></Field>
      : <ElectronicPaymentFields />)}
  </>;
}

export function CashSourceField() {
  return <>
    <Field label="ID del aporte en Caja"><input name="source_cash_movement_id" className={inputClass} required
      pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}" />
      <span className="text-xs text-mist">Encuentra el ID en la exportación del detalle de Caja. Usa el importe exacto del aporte.</span></Field>
    <Field label="Motivo obligatorio"><textarea name="reason" className={inputClass} maxLength={500} required /></Field>
  </>;
}

export function SettlementList({ eventId, orderId, reservationId, revision, run }: {
  eventId: string; orderId?: string; reservationId?: string; revision: number; run?: RunCommand;
}) {
  const [reconciling, setReconciling] = useState('');
  const payments = useEventsData<{ id: string; direction: string; amount: number; method: keyof typeof methods;
    reference: string | null; created_at: string; occurred_at?: string | null; registered_by?: string | null;
    sales_session_id?: string | null; source_cash_movement_id?: string | null;
    reconciled_at?: string | null; reconciliation_reference?: string | null }[]>(
    'payments', eventId, { order_id: orderId, reservation_id: reservationId }, revision,
  );
  const label: Record<string, string> = { receipt: 'Pago', refund: 'Reembolso', credit: 'Anticipo aplicado al POS' };
  async function reconcile(submission: FormEvent<HTMLFormElement>, id: string) {
    submission.preventDefault();
    const result = await run?.({ action:'settlement_reconcile', event_id:orderId ? eventId : undefined,
      order_id:orderId, reservation_id:reservationId, settlement_id:id,
      reference:formText(new FormData(submission.currentTarget),'reference') });
    if (result?.ok) setReconciling('');
  }
  return <div className="grid gap-2 text-sm">
    {payments.error && <Note tone="error">{payments.error}</Note>}
    {payments.loading && <p className="text-mist" role="status">Cargando movimientos…</p>}
    {payments.data?.length === 0 && <p className="text-mist">Aún no hay movimientos.</p>}
    {payments.data?.map((entry) => <div key={entry.id} className="grid gap-1.5">
      <p className="break-words text-mist">
        {dateTime(entry.occurred_at ?? entry.created_at)} · {label[entry.direction]} · {money(entry.amount)}
        {entry.direction !== 'credit' && ` · ${eventMethods[entry.method]}`}{entry.reference && ` · ${entry.reference}`}
        {entry.sales_session_id === null && ' · Sin jornada'}{entry.source_cash_movement_id && ' · Aporte de Caja vinculado'}
        {entry.registered_by && ` · Registró ${entry.registered_by}`}
        {entry.reconciled_at && ` · Conciliado · ${entry.reconciliation_reference}`}
      </p>
      {run && entry.direction !== 'credit' && entry.method !== 'cash' && entry.reconciled_at === null &&
        (reconciling === entry.id ? <form className="grid gap-2" onSubmit={(submission) => void reconcile(submission,entry.id)}>
          <Field label="Referencia del extracto o comprobante"><input name="reference" maxLength={160} className={inputClass} required /></Field>
          <div className="flex flex-wrap gap-2"><Button type="submit">Confirmar conciliación</Button>
            <Button onClick={() => setReconciling('')}>Cancelar</Button></div>
        </form> : <Button className="justify-self-start" onClick={() => setReconciling(entry.id)}>Conciliar</Button>)}
    </div>)}
  </div>;
}

function SaleForm({ event, revision, can, run, onSaved, onClose }: {
  event: EventRecord; revision: number; can: (permission: string) => boolean; run: RunCommand;
  onSaved: (receipt: SaleReceipt) => void; onClose: () => void;
}) {
  const id = useId();
  const [quoteRevision, setQuoteRevision] = useState(0);
  const types = useEventsData<TicketType[]>('types', event.id, priceQuote, revision + quoteRevision);
  const [selectedType, setSelectedType] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [discount, setDiscount] = useState('0');
  const [payment, setPayment] = useState('pending');
  const [method, setMethod] = useState('cash');
  const [partial, setPartial] = useState('');
  const available = types.data?.filter((type) => {
    if (!type.active || (type.courtesy && !can('courtesy'))) return false;
    if (event.modality === 'free') return type.effective_price === 0;
    return type.effective_price !== 0 || type.courtesy || ['reservation','mixed'].includes(event.modality);
  }) ?? [];
  const type = available.length === 1 ? available[0] : available.find((item) => item.id === selectedType);
  const price = type?.effective_price;
  const presale = Boolean(type?.presale_active);
  const authorizedDiscount = can('discount') ? discount : '0';
  const { subtotal, total } = saleAmounts(price,quantity,authorizedDiscount,'pending','');
  const showPayment = can('payments') && total > 0;
  const paymentState = showPayment ? payment : 'pending';
  const { amount, balance, exceedsMaximum, valid } = saleAmounts(price,quantity,authorizedDiscount,paymentState,partial);
  const collectsPayment = paymentState !== 'pending';
  const ready = valid && type && !types.loading && !types.error;

  useEffect(() => {
    const quoteLifetimes = types.data?.flatMap((item) => item.presale_active && item.presale_until && item.quote_time
      ? [Date.parse(item.presale_until) - Date.parse(item.quote_time)] : []) ?? [];
    const next = Math.min(...quoteLifetimes);
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => setQuoteRevision((value) => value + 1),Math.min(next + 50,2_147_483_647));
    return () => window.clearTimeout(timer);
  },[types.data]);

  async function submit(submission: FormEvent<HTMLFormElement>) {
    submission.preventDefault();
    if (!ready) return;
    const values = new FormData(submission.currentTarget);
    const payload = { action: 'sale', event_id: event.id, type_id: type.id, quantity, discount: authorizedDiscount,
      unit_price: price, amount, method: collectsPayment ? method : 'cash', occurred_at: paymentDate(values),
      ...Object.fromEntries(['buyer', 'phone', 'reference', 'channel', 'notes'].map((key) => [key, formText(values,key)])),
    };
    const result = await run(payload);
    const receipt = result && saleReceipt(result,payload);
    if (receipt) onSaved(receipt);
  }
  return <EventDialog title="Registrar venta" onClose={onClose} editable footer={<Button variant="primary" type="submit" form={id}
    disabled={!ready}>Registrar compra y generar QR</Button>}>
    <form id={id} onSubmit={(event) => void submit(event)} className="grid gap-4">
    <p className="break-words text-sm text-mist">{event.title}</p>
    {types.error && <Note tone="error">{types.error}</Note>}
    {types.loading && <Loading label="Cargando tarifas…" />}
    {types.data && !available.length && <Note>No hay tarifas disponibles para esta venta.</Note>}
    <div className={gridClass}>
      <Field label="Comprador"><input className={inputClass} name="buyer" maxLength={120} required /></Field>
      <Field label="WhatsApp opcional"><input className={inputClass} type="tel" name="phone" maxLength={35} /></Field>
      {available.length === 1 ? <div className="grid content-start gap-1.5 text-sm">
        <span>Tarifa</span><p className="min-h-11 rounded-xl border border-white/15 bg-white/5 px-3 py-2">{type?.name}</p>
      </div> : available.length > 1 && <Field label="Tarifa"><select className={inputClass} value={type?.id ?? ''} required
        onChange={(event) => setSelectedType(event.target.value)}>
        <option value="">Selecciona la tarifa</option>
        {available.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></Field>}
      <Quantity label="Cantidad" value={quantity} max={Math.max(event.ticket_limit,1)} onChange={setQuantity} />
      {showPayment && <Field label="Estado de pago"><select name="payment" className={inputClass} value={payment} onChange={(event) => setPayment(event.target.value)}>
        <Options items={paymentLabels} /></select></Field>}
      {collectsPayment && <PaymentMethodField method={method} onChange={setMethod} />}
      {paymentState === 'partial' && <Field label="Importe recibido (COP)"><input className={inputClass} type="number" inputMode="numeric" value={partial}
        onChange={(event) => setPartial(event.target.value)} min={1} max={Math.max(1,total-1)} required /></Field>}
      {collectsPayment && method !== 'cash' && <ElectronicPaymentFields />}
    </div>
    {price != null && !showPayment && <p className="text-sm text-mist">Estado de pago · {total === 0 ? 'Sin cobro' : paymentLabels.pending}</p>}
    {exceedsMaximum ? <Note tone="error">El subtotal supera el máximo permitido por compra.</Note>
      : <div role="status" className="grid gap-1 rounded-xl border border-cyanGlow/25 bg-cyanGlow/10 p-3">
        <p className="text-sm text-mist">Total de la venta</p>
        <p className="break-words font-display text-3xl font-semibold tabular-nums text-ivory">{price == null ? '—' : money(total)}</p>
        {price != null && <p className="text-sm text-mist">{presale ? 'Preventa' : 'Precio unitario'} {money(price)} · {quantity || '0'} entradas
          {authorizedDiscount !== '0' && ` · Subtotal ${money(subtotal)}`}
          {paymentState === 'partial' && ` · Recibido ${money(amount)} · Saldo ${money(balance)}`}</p>}
      </div>}
    <FormOptions label="Opciones adicionales">
      <div className={gridClass}>
        {can('discount') && <Field label="Descuento autorizado (COP)"><input className={inputClass} type="number" inputMode="numeric" min={0} max={subtotal}
          value={discount} onChange={(event) => setDiscount(event.target.value || '0')} /></Field>}
        <Field label="Canal"><select name="channel" className={inputClass}><Options items={channels} /></select></Field>
        {collectsPayment && method === 'cash' && <Field label="Referencia opcional"><input name="reference" maxLength={160} className={inputClass} /></Field>}
        <Field label="Observaciones"><textarea name="notes" maxLength={1000} className={inputClass} /></Field>
      </div>
    </FormOptions>
    </form>
  </EventDialog>;
}

function OrderAction({ eventId, order, action, revision, run, finish }: {
  eventId: string; order: Order; action: string; revision: number; run: RunCommand; finish: () => void;
}) {
  const [admissionPage, setAdmissionPage] = useState(0);
  const [redemption, setRedemption] = useState('');
  const admissions = useEventsData<(Admission & { correctable: number })[]>('admissions',eventId,
    { order_id: order.id, page: admissionPage },revision,action === 'correct');
  const correctable = admissions.data?.find((entry) => entry.id===redemption)?.correctable ?? 0;
  const methodNeeded = ['payment','refund','void'].includes(action);
  const linking = action === 'payment_link';
  const needsReason = action !== 'payment' && !linking;
  async function submit(submission: FormEvent<HTMLFormElement>) {
    submission.preventDefault();
    const values = new FormData(submission.currentTarget);
    const result = await run({ action, event_id: eventId, order_id: order.id,
      ...Object.fromEntries([...values.keys()].map((key) => [key, formText(values,key)])),
      occurred_at: paymentDate(values),
    });
    if (result?.ok) finish();
  }
  return <EventDialog title={actionLabels[action]} onClose={finish} editable>
  <form onSubmit={(event) => void submit(event)} className="grid gap-3">
    <p className="break-words text-sm text-mist">Compra #{order.number} · {order.buyer}</p>
    {action === 'void' && <Note tone="pending">Anula todas las entradas y registra un reembolso de {money(order.paid-order.refunded)} si quedan pagos por devolver.</Note>}
    {action === 'rotate' && <Note tone="pending">El QR anterior dejará de funcionar. Descarga y comparte la entrada actualizada.</Note>}
    <div className={gridClass}>
      {(action === 'payment' || linking) && <Field label="Importe recibido (COP)"><input type="number" name="amount" min={1} max={order.balance} defaultValue={order.balance} className={inputClass} required /></Field>}
      {methodNeeded && (action !== 'void' || order.paid > order.refunded) && <PaymentFields method={action === 'payment' ? order.payment_method : ''} />}
      {linking && <CashSourceField />}
      {action === 'correct' && <Field label="Ingreso original"><select name="redemption_id" className={inputClass} value={redemption}
        onChange={(event) => setRedemption(event.target.value)} required><option value="">Selecciona un ingreso</option>
        {admissions.data?.map((entry) => <option key={entry.id} value={entry.id} disabled={entry.correctable === 0}>
          {dateTime(entry.created_at)} · {entry.delta} personas · {entry.correctable} por corregir</option>)}</select></Field>}
      {['correct','refund'].includes(action) && <Field label="Cantidad"><input type="number" name="quantity" min={1}
        max={action === 'correct' ? Math.max(correctable,1) : order.available} defaultValue={1} className={inputClass} required /></Field>}
      {needsReason && <Field label="Motivo obligatorio"><textarea name="reason" className={inputClass} maxLength={500} required /></Field>}
    </div>
    {admissions.error && <Note tone="error">{admissions.error}</Note>}
    {action === 'correct' && <Paging page={admissionPage} count={admissions.data?.length ?? 0} onPage={(value) => {
      setAdmissionPage(value); setRedemption('');
    }} />}
    <Button variant="primary" type="submit" className="sm:justify-self-start">{action === 'payment' ? 'Confirmar pago recibido' : actionLabels[action]}</Button>
  </form>
  </EventDialog>;
}

function accessState(order: Order): { label: string; tone: Tone } {
  if (order.status !== 'active') return {label:orderStatuses[order.status],tone:order.status === 'voided' ? 'red' : 'neutral'};
  if (order.available === 0) return {label:'Agotada',tone:'neutral'};
  if (order.payment_status !== 'paid') return {label:'Pendiente de pago',tone:'amber'};
  if (!order.qr_active) return {label:'QR revocado',tone:'red'};
  if (order.used > 0) return {label:'Parcialmente utilizada',tone:'blue'};
  return {label:'Disponible',tone:'green'};
}

function financialState(order: Order): { label: string; tone: Tone } {
  if (order.refunded > 0 && order.refunded >= order.paid) return {label:'Reembolsada',tone:'blue'};
  return {label:order.payment_status === 'paid' ? 'Pagada' : paymentLabels[order.payment_status],tone:paymentTones[order.payment_status]};
}

const canOpenTicket = (event: EventRecord, order: Order, can: (permission: string) => boolean) =>
  can('tickets') && order.status === 'active' && order.qr_active && event.status !== 'cancelled';

function OrderDetails({ event, orderId, can, revision, onClose, onTicket, run }: {
  event: EventRecord; orderId: string; can: (permission: string) => boolean; revision: number; onClose: () => void;
  onTicket: (order: Order) => void; run: RunCommand;
}) {
  const { data, loading, error } = useEventsData<Order[]>('orders',event.id,{ order_id:orderId },revision);
  const order = data?.find((item) => item.id === orderId);
  return <EventDialog title={order ? `Compra #${order.number}` : 'Detalle de compra'} onClose={onClose} editable={can('payments')}
    footer={order && canOpenTicket(event,order,can) && <Button variant="primary" onClick={() => onTicket(order)}>
      <Ticket size={16} aria-hidden="true" />Ver y compartir entrada
    </Button>}>
    {error && <Note tone="error">{error}</Note>}
    {loading && !order && <Loading label="Cargando compra…" />}
    {!loading && !error && !order && <Note>No se encontró la compra.</Note>}
    {order && <div className="grid gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0"><h3 className="break-words font-semibold">{order.buyer}</h3><p className="text-sm text-mist">{order.type_name}</p></div>
        <div className="flex flex-wrap gap-2"><Badge tone={financialState(order).tone}>{financialState(order).label}</Badge>
          <Badge tone={accessState(order).tone}>{accessState(order).label}</Badge></div>
      </div>
      <dl className="grid grid-cols-2 gap-3 rounded-xl border border-white/10 bg-white/[0.03] p-3 text-sm sm:grid-cols-3">
        {([['Compradas',order.quantity],['Utilizadas',order.used],['Disponibles',order.available],['Devueltas',order.returned],
          ['Precio unitario',money(order.unit_price)],['Subtotal',money(order.subtotal)],['Descuento',money(order.discount)],
          ['Total',money(order.total)],['Pagado',money(order.paid)],['Saldo',money(order.balance)],['Reembolsado',money(order.refunded)]] as const)
          .map(([label,value]) => <div key={label}><dt className="text-mist">{label}</dt><dd className="break-words font-semibold">{value}</dd></div>)}
      </dl>
      <p className="break-words text-sm text-mist">{channels[order.channel]}{order.phone && ` · ${order.phone}`}
        {order.payment_status !== 'paid' && ` · Vence ${dateTime(order.expires_at)}`}</p>
      {order.notes && <p className="whitespace-pre-wrap break-words text-sm text-mist">{order.notes}</p>}
      {(can('payments') || can('refund') || can('reports')) && <SettlementList eventId={event.id} orderId={order.id} revision={revision} run={can('payments') ? run : undefined} />}
    </div>}
  </EventDialog>;
}

export function EventOrders({ event, selector, revision, run, can, recovered, onRecoveredShown }: {
  event: EventRecord; selector: ReactNode; revision: number; run: RunCommand; can: (permission: string) => boolean; recovered?: SaleReceipt;
  onRecoveredShown: () => void;
}) {
  type Dialog = { mode:'sale' } | { mode:'confirmation'; receipt:SaleReceipt }
    | { mode:'detail'; orderId:string } | { mode:'ticket'; orderId:string; phone:string | null }
    | { mode:'action'; order:Order; action:string };
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  const [page, setPage] = useState(0);
  const [dialog, setDialog] = useState<Dialog | null>(() => recovered ? { mode:'confirmation',receipt:recovered } : null);
  const orders = useEventsData<Order[]>('orders',event.id,{ search, page, status:filter },revision);
  const recording = event.status === 'sales_open' && Date.parse(event.sales_from) <= Date.now() && Date.parse(event.sales_until) > Date.now();
  const close = () => setDialog(null);
  const openTicket = (order: Order) => setDialog({mode:'ticket',orderId:order.id,phone:order.phone});
  useEffect(() => { if (recovered) onRecoveredShown(); },[recovered,onRecoveredShown]);

  return <div className="grid min-w-0 gap-3">
    <div className={toolbarClass}>
      {selector}
      <div className="min-w-0 basis-full md:basis-52 md:flex-1"><Field label="Buscar por comprador o número de compra">
        <span className="relative"><Search size={16} className="pointer-events-none absolute left-3 top-3.5 text-mist" aria-hidden="true" />
          <input className={`${inputClass} pl-9`} type="search" value={search} onChange={(change) => { setSearch(change.target.value); setPage(0); }} maxLength={120} />
        </span></Field></div>
      <div className="min-w-0 max-sm:flex-1"><Field label="Estado"><select className={inputClass} value={filter} onChange={(change) => {
        setFilter(change.target.value); setPage(0);
      }}><option value="">Todos los estados</option><Options items={orderFilters} /></select></Field></div>
      {can('sales') && <Button variant="primary" disabled={!recording} className="max-sm:w-full" onClick={() => setDialog({mode:'sale'})}
        title={recording ? undefined : 'Las ventas están fuera del horario habilitado.'}><Plus size={17} aria-hidden="true" />Registrar venta</Button>}
    </div>
    {can('sales') && !recording && <p className="text-sm text-mist">Las ventas se registran durante el horario habilitado del evento.</p>}
    {orders.loading && !orders.data && <Loading label="Cargando compras…" />}
    {orders.error && <Note tone="error">{orders.error}</Note>}
    {!orders.loading && orders.data?.length === 0 && <Empty icon={Ticket} title={search || filter ? 'Sin compras para estos filtros' : 'Todavía no hay compras'}>
      {search || filter ? 'Ajusta la búsqueda o el estado.' : recording && can('sales') ? 'Registra la primera venta del evento.' : null}
    </Empty>}
    {!!orders.data?.length && <DataList label="Compras del evento" columns={['Compra','Comprador','Cantidad','Total','Pago','Usadas / disponibles','Acceso','Acciones']}
      widths="4.5rem minmax(0,1.4fr) 4.3rem minmax(0,.9fr) minmax(0,1fr) minmax(0,.8fr) minmax(0,1.18fr) 4.5rem">
      {orders.data.map((order) => {
        const active = order.status === 'active';
        const access = accessState(order);
        const finance = financialState(order);
        const actions = [
          can('payments') && active && order.balance > 0 && 'payment',
          can('payments') && can('manage_permissions') && active && order.balance > 0 && 'payment_link',
          can('rotate_tokens') && active && order.available > 0 && 'rotate',
          can('rotate_tokens') && active && order.qr_active && 'revoke',
          can('void') && order.status !== 'voided' && order.used === 0 && (order.paid === order.refunded || can('refund')) && 'void',
          can('refund') && active && order.payment_status === 'paid' && order.available > 0 && order.total > 0 && 'refund',
          can('correction') && order.used > 0 && 'correct',
        ].filter((item): item is string => typeof item === 'string');
        return <article role="row" key={order.id} className={dataRowClass}>
          <DataCell className="font-semibold text-cyanGlow">#{order.number}</DataCell>
          <DataCell className="text-right lg:text-left"><button type="button" className="break-words font-semibold hover:text-cyanGlow"
            onClick={() => setDialog({mode:'detail',orderId:order.id})}>{order.buyer}</button><p className="text-xs text-mist">{order.type_name}</p></DataCell>
          <DataCell label="Cantidad" className="tabular-nums">{order.quantity}</DataCell>
          <DataCell label="Total" className="font-semibold tabular-nums">{money(order.total)}</DataCell>
          <DataCell label="Pago"><Badge tone={finance.tone}>{finance.label}</Badge>
            {order.refunded > 0 && finance.label !== 'Reembolsada' && <p className="mt-1 text-xs text-mist">Reembolso parcial</p>}</DataCell>
          <DataCell label="Usadas / disponibles" className="tabular-nums">{order.used} / {order.available}</DataCell>
          <DataCell label="Acceso"><Badge tone={access.tone}>{access.label}</Badge></DataCell>
          <DataCell className="justify-self-end"><ActionMenu label={`Acciones de la compra ${order.number}`} actions={[
            {label:'Ver detalle',run:() => setDialog({mode:'detail',orderId:order.id})},
            ...(canOpenTicket(event,order,can) ? [{label:'Ver entrada digital',run:() => openTicket(order)}] : []),
            ...actions.map((action) => ({label:actionLabels[action],run:() => setDialog({mode:'action',action,order})})),
          ]} /></DataCell>
        </article>;
      })}
    </DataList>}
    <Paging page={page} count={orders.data?.length ?? 0} onPage={setPage} />
    {dialog?.mode === 'sale' && <SaleForm event={event} revision={revision} can={can} run={run} onClose={close} onSaved={(receipt) => {
      setSearch(''); setFilter(''); setPage(0); setDialog({mode:'confirmation',receipt});
    }} />}
    {dialog?.mode === 'detail' && <OrderDetails event={event} orderId={dialog.orderId} can={can} revision={revision} onClose={close} onTicket={openTicket} run={run} />}
    {dialog?.mode === 'ticket' && can('tickets') && <EventDialog title="Entrada digital" onClose={close}>
      <DigitalTicketPanel key={dialog.orderId} eventId={event.id} orderId={dialog.orderId} eventImage={event.image_url ?? undefined} phone={dialog.phone} />
    </EventDialog>}
    {dialog?.mode === 'action' && <OrderAction eventId={event.id} order={dialog.order} action={dialog.action} revision={revision} run={run} finish={close} />}
    {dialog?.mode === 'confirmation' && <EventDialog title="Compra registrada" onClose={close} footer={<>
      <Button onClick={() => setDialog({mode:'detail',orderId:dialog.receipt.orderId})}>Ver detalle</Button>
      {recording && <Button variant="primary" onClick={() => setDialog({mode:'sale'})}>Registrar otra venta</Button>}
    </>}>
      <div className="grid gap-4">
        <div className="flex items-start gap-3 rounded-xl border border-emerald-300/20 bg-emerald-400/10 p-3">
          <CheckCircle2 size={22} className="shrink-0 text-emerald-200" aria-hidden="true" />
          <div className="min-w-0"><p className="break-words font-semibold">{dialog.receipt.buyer}
            {dialog.receipt.number && ` · #${dialog.receipt.number}`}</p>
            <p className="mt-1 text-sm text-mist">{dialog.receipt.quantity} {dialog.receipt.quantity === 1 ? 'entrada' : 'entradas'} · {money(dialog.receipt.total)}</p>
            {dialog.receipt.total > dialog.receipt.paid && <p className="mt-1 text-sm text-amber-200">
              Saldo pendiente {money(dialog.receipt.total-dialog.receipt.paid)}</p>}
          </div>
        </div>
        {can('tickets') && <DigitalTicketPanel key={dialog.receipt.orderId} eventId={event.id} orderId={dialog.receipt.orderId}
          eventImage={event.image_url ?? undefined} phone={dialog.receipt.phone} />}
      </div>
    </EventDialog>}
  </div>;
}
