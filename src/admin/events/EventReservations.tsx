import { useId, useState, type FormEvent } from 'react';
import { Armchair, Check, Plus, Search } from 'lucide-react';
import { dateTime, money } from '../cash/cash.domain';
import type { EventRecord, Reservation, Table } from './events.repository';
import { CashSourceField, PaymentFields, paymentDate, SettlementList } from './EventOrders';
import { localTime, bogotaTimestamp, reservationEnd } from './events.domain';
import { actionLabels, Button, Field, FormOptions, Note, Options, Paging, reservationStatuses, reservationTransitions,
  gridClass, inputClass, formText, useEventsData, type RunCommand } from './events.ui';
import { ActionMenu, Badge, DataCell, DataList, dataRowClass, Empty, EventDialog, Loading, toolbarClass, type Tone } from './events.layout';

const advanceModes: Record<string, string> = { reservation: 'Pago de la reserva', pos_credit: 'Crédito para consumo en el POS' };
const reservationTones: Record<string,Tone> = { pending:'amber', confirmed:'green', in_progress:'blue', cancelled:'red', no_show:'red' };

function ReservationEditor({ booking, defaultEvent, events, tables, canReceive, run, revision, finish }: {
  booking?: Reservation; defaultEvent: string; events: EventRecord[]; tables: Table[]; canReceive: boolean;
  run: RunCommand; revision: number; finish: () => void;
}) {
  const formId = useId();
  const [eventId, setEventId] = useState(booking?.event_id ?? (booking ? '' : defaultEvent));
  const [orderId, setOrderId] = useState(booking?.order_id ?? '');
  const [search, setSearch] = useState('');
  const [start, setStart] = useState(localTime(booking?.starts_at));
  const [endEdit, setEndEdit] = useState(booking ? localTime(booking.ends_at) : undefined);
  const [advance, setAdvance] = useState('');
  const [mode, setMode] = useState(booking?.advance_mode ?? '');
  const [tableIds, setTableIds] = useState(booking?.tables.map((table) => table.id) ?? []);
  const linkedEvent = events.find((event) => event.id === eventId);
  const end = endEdit ?? reservationEnd(start,linkedEvent?.ends_at);
  const interval = Boolean(start && end && end > start);
  const availability = useEventsData<Table[]>('tables','',{
    starts_at:bogotaTimestamp(start), ends_at:bogotaTimestamp(end), reservation_id:booking?.id,
  },revision,interval);
  const receivesAdvance = canReceive && !booking && Number(advance) > 0;
  const orders = useEventsData<{ id: string; number: number; buyer: string }[]>('linkable_orders',eventId,{ search },revision,Boolean(eventId));
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const result = await run({ action: booking ? 'reservation_save' : 'reservation_create', event_id: eventId || null,
      reservation_id: booking?.id, order_id: orderId || null, version: booking?.version,
      starts_at: bogotaTimestamp(start), ends_at: bogotaTimestamp(end), advance_mode: receivesAdvance ? mode : mode || 'reservation',
      ...(receivesAdvance ? { amount: advance, method: formText(values,'method'), reference: formText(values,'reference'),
        occurred_at: paymentDate(values) } : {}),
      agreed: formText(values,'agreed') || null, table_ids: values.getAll('table_ids'),
      ...Object.fromEntries(['client','phone','people','notes','services'].map((key) => [key, formText(values,key)])),
    });
    if (result?.ok) finish();
  }
  const destination = (required: boolean) => <Field label="Destino del anticipo"><select name="advance_mode" className={inputClass}
    value={mode} onChange={(change) => setMode(change.target.value)} required={required} disabled={Boolean(booking?.paid)}>
    <option value="">{required ? 'Selecciona el destino' : 'Pago de la reserva si se cobra después'}</option>
    <Options items={advanceModes} />
  </select></Field>;
  return <EventDialog title={booking ? 'Editar reserva y mesas' : 'Nueva reserva'} onClose={finish} editable
    footer={<Button variant="primary" type="submit" form={formId}>Guardar reserva</Button>}>
  <form id={formId} onSubmit={(event) => void submit(event)} className="grid gap-4">
    <div className={gridClass}>
      <Field label="Cliente"><input name="client" className={inputClass} required maxLength={120} defaultValue={booking?.client} /></Field>
      <Field label="WhatsApp opcional"><input name="phone" type="tel" className={inputClass} maxLength={35} defaultValue={booking?.phone} /></Field>
      <Field label="Fecha y hora (Bogotá)"><input type="datetime-local" className={inputClass} required
        value={start} onChange={(change) => setStart(change.target.value)} /></Field>
      <Field label="Personas"><input name="people" type="number" inputMode="numeric" className={inputClass} min={1} max={100000} required defaultValue={booking?.people ?? 1} /></Field>
    </div>
    <FormOptions label={tableIds.length ? `Mesas asignadas · ${tableIds.length}` : 'Mesas asignadas (opcional)'}>
      {interval && availability.loading && <p role="status" className="text-xs text-mist">Consultando disponibilidad…</p>}
      {availability.error && <Note tone="error">{availability.error}</Note>}
      <fieldset aria-label="Mesas asignadas" className="grid gap-2 sm:grid-cols-2">
        {!tables.length && <p className="text-sm text-mist">No hay mesas habilitadas.</p>}
        {tables.map((table) => {
          const checked = tableIds.includes(table.id);
          const free = availability.data?.find((item) => item.id === table.id)?.available;
          return <label key={table.id} className={`flex min-h-12 items-center gap-2 rounded-lg border px-3 py-2 text-sm
            ${checked ? 'border-cyanGlow/30 bg-cyanGlow/10' : 'border-white/10 bg-[#131a28]'}`}>
            <input type="checkbox" name="table_ids" value={table.id} checked={checked} disabled={free === false && !checked}
              onChange={(change) => setTableIds(change.target.checked ? [...tableIds,table.id] : tableIds.filter((id) => id !== table.id))} />
            <span className="min-w-0 flex-1 break-words">{table.name}{table.capacity != null && <small className="ml-1 text-mist">· {table.capacity} personas</small>}
              {free != null && <small className={`block ${free ? 'text-emerald-200' : 'text-amber-200'}`}>{free ? 'Disponible' : 'Ocupada en esta franja'}</small>}
            </span>
            {checked && <Check size={16} aria-hidden="true" className="shrink-0 text-cyanGlow" />}
          </label>;
        })}
      </fieldset>
    </FormOptions>
    {!booking && canReceive && <div className={gridClass}>
      <Field label="Anticipo recibido (COP)"><input type="number" inputMode="numeric" className={inputClass} min={0} max={999999999999}
        placeholder="0" value={advance} onChange={(change) => setAdvance(change.target.value)} /></Field>
      {receivesAdvance && <>{destination(true)}<PaymentFields method="" /></>}
    </div>}
    <Field label="Observaciones"><textarea name="notes" className={inputClass} maxLength={2000} defaultValue={booking?.notes} /></Field>
    {(end || linkedEvent) && <p className="break-words text-sm text-mist">
      {end && `Fin (Bogotá) · ${dateTime(bogotaTimestamp(end)!)}`}{end && linkedEvent && ' · '}{linkedEvent?.title}
    </p>}
    <FormOptions>
      <div className={gridClass}>
        <Field label="Fin (Bogotá)"><input type="datetime-local" className={inputClass} required min={start || undefined}
          value={end} onChange={(change) => setEndEdit(change.target.value)} /></Field>
        <Field label="Evento opcional"><select className={inputClass} value={eventId} onChange={(change) => {
          setEventId(change.target.value); setOrderId(''); setSearch('');
        }}><option value="">Reserva independiente</option>{events.filter((event) => event.id === eventId || !['finished','cancelled'].includes(event.status))
          .map((event) => <option key={event.id} value={event.id}>{event.title}</option>)}</select></Field>
        {eventId && <>
          <Field label="Buscar compra por número o comprador"><input className={inputClass} type="search" value={search} maxLength={120}
            onChange={(change) => setSearch(change.target.value)} /></Field>
          <Field label="Compra vinculada opcional"><select className={inputClass} value={orderId} onChange={(change) => setOrderId(change.target.value)}>
            <option value="">Sin compra de entradas</option>
            {orderId && !orders.data?.some((order) => order.id === orderId) && <option value={orderId}>{booking?.order_id === orderId ? `Compra #${booking.number}` : 'Compra seleccionada'}</option>}
            {orders.data?.map((order) => <option key={order.id} value={order.id}>#{order.number} · {order.buyer}</option>)}
          </select></Field>
          {orders.error && <Note tone="error">{orders.error}</Note>}
        </>}
        <Field label="Total acordado opcional (COP)"><input name="agreed" type="number" className={inputClass}
          min={0} max={99999999999} defaultValue={booking?.agreed ?? ''} /></Field>
        {!receivesAdvance && destination(false)}
        <Field label="Servicios adicionales"><textarea name="services" className={inputClass} maxLength={2000} defaultValue={booking?.services} /></Field>
      </div>
    </FormOptions>
  </form>
  </EventDialog>;
}

function ReservationFinance({ booking, action, revision, run, finish }: {
  booking: Reservation; action: string; revision: number; run: RunCommand; finish: () => void;
}) {
  const credit = action === 'reservation_credit';
  const refund = action === 'reservation_refund';
  const linking = action === 'reservation_payment_link';
  const accounts = useEventsData<{ id: string; name: string; opened_at: string }[]>('accounts','',{ reservation_id: booking.id },revision,credit);
  const max = credit || refund ? (booking.paid ?? 0) - (booking.refunded ?? 0) - (booking.applied ?? 0) : booking.balance ?? 999999999999;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const result = await run({ action, reservation_id: booking.id,
      ...Object.fromEntries([...values.keys()].map((key) => [key, formText(values,key)])),
      occurred_at: paymentDate(values),
    });
    if (result?.ok) finish();
  }
  return <form onSubmit={(event) => void submit(event)} className="grid gap-3 rounded-xl border border-cyanGlow/20 p-3">
    <h4 className="font-semibold">{actionLabels[action]}</h4>
    {credit && <Note>El importe reduce el saldo de la cuenta POS. El recaudo se registró al recibir el anticipo.</Note>}
    {(action === 'reservation_payment' || linking) && booking.advance_mode &&
      <p className="text-sm text-mist">Destino del anticipo · {advanceModes[booking.advance_mode]}</p>}
    <div className={gridClass}>
      <Field label="Importe (COP)"><input type="number" name="amount" className={inputClass} min={1} max={max} required /></Field>
      {credit ? <Field label="Cuenta POS abierta"><select name="account_id" className={inputClass} required><option value="">Selecciona una cuenta</option>
        {accounts.data?.map((account) => <option key={account.id} value={account.id}>{account.name} · {dateTime(account.opened_at)}</option>)}
      </select></Field> : linking ? <CashSourceField /> : <PaymentFields method="" />}
      {refund && <Field label="Motivo obligatorio"><textarea name="reason" maxLength={500} required className={inputClass} /></Field>}
    </div>
    {accounts.error && <Note tone="error">{accounts.error}</Note>}
    {accounts.data?.length === 0 && <Note>No hay cuentas abiertas en las mesas de esta reserva.</Note>}
    <div className="flex flex-wrap gap-2"><Button type="submit">Confirmar {actionLabels[action]?.toLowerCase()}</Button><Button onClick={finish}>Cerrar</Button></div>
  </form>;
}

function ReservationDetails({ booking, can, revision, run, onEdit, onClose }: {
  booking: Reservation; can: (permission: string) => boolean; revision: number; run: RunCommand; onEdit: () => void; onClose: () => void;
}) {
  const [action, setAction] = useState('');
  const [status, setStatus] = useState('');
  const canManage = can('reservations');
  const available = (booking.paid ?? 0)-(booking.refunded ?? 0)-(booking.applied ?? 0);
  const choices = Object.fromEntries((reservationTransitions[booking.status] ?? []).map((key) => [key,reservationStatuses[key]]));
  const allowPayment = !['cancelled','no_show'].includes(booking.status) && booking.balance !== 0;
  const allowCredit = available > 0 && booking.advance_mode === 'pos_credit' && ['confirmed','in_progress','finished'].includes(booking.status);
  return <EventDialog title={booking.client} onClose={onClose} editable>
    <div className="grid gap-3">
    <div className="flex flex-wrap items-center gap-2">
      <Badge tone={reservationTones[booking.status]}>{reservationStatuses[booking.status as keyof typeof reservationStatuses]}</Badge>
      <p className="text-sm text-mist">{booking.people} personas</p>
    </div>
    <p className="text-sm">{dateTime(booking.starts_at)} a {dateTime(booking.ends_at)} (Bogotá)</p>
    <p className="text-sm text-mist">{booking.tables.map((table) => table.name).join(' · ') || 'Sin mesas'}{booking.event && ` · ${booking.event}`}{booking.number && ` · Compra #${booking.number}`}</p>
      {booking.services && <p className="whitespace-pre-wrap break-words text-sm">Servicios: {booking.services}</p>}
      {canManage && <>
        {booking.phone && <p className="text-sm text-mist">{booking.phone}</p>}
        {booking.notes && <p className="whitespace-pre-wrap break-words text-sm">{booking.notes}</p>}
        <p className="text-sm text-mist">Acordado {booking.agreed == null ? 'sin definir' : money(booking.agreed)} · Recibido {money(booking.paid ?? 0)} · Saldo {booking.balance == null ? 'sin definir' : money(booking.balance)}
          {' · '}Reembolsado {money(booking.refunded ?? 0)} · Aplicado al POS {money(booking.applied ?? 0)}</p>
        {(can('payments') || can('refund') || can('reports')) && <SettlementList eventId={booking.event_id ?? ''} reservationId={booking.id} revision={revision} run={can('payments') ? run : undefined} />}
        <div className="flex flex-wrap gap-2">
          {['pending','confirmed','in_progress'].includes(booking.status) && <Button onClick={onEdit}>Editar reserva y mesas</Button>}
          {can('payments') && allowPayment && <Button onClick={() => setAction('reservation_payment')}>Registrar anticipo o pago</Button>}
          {can('payments') && can('manage_permissions') && allowPayment && <Button onClick={() => setAction('reservation_payment_link')}>Vincular aporte de Caja</Button>}
          {can('refund') && available > 0 && <Button onClick={() => setAction('reservation_refund')}>Reembolsar anticipo</Button>}
          {can('payments') && allowCredit && <Button onClick={() => setAction('reservation_credit')}>Aplicar anticipo al POS</Button>}
        </div>
        {Object.keys(choices).length > 0 && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          if (status === 'cancelled' && !window.confirm('¿Cancelar la reserva y liberar sus mesas? Los reembolsos se registran por separado.')) return;
          void run({ action:'reservation_status', reservation_id:booking.id, version:booking.version, status })
            .then((result) => { if (result?.ok) setStatus(''); });
        }}>
          <Field label="Cambiar estado de la reserva"><select className={inputClass} value={status} required onChange={(event) => setStatus(event.target.value)}>
            <option value="">Selecciona un estado</option><Options items={choices} /></select></Field>
          <Button type="submit">Aplicar estado</Button>
        </form>}
        {action && <ReservationFinance key={action} booking={booking} action={action} revision={revision} run={run} finish={() => setAction('')} />}
      </>}
    </div>
  </EventDialog>;
}

export function EventReservations({ events, revision, run, can }: {
  events: EventRecord[]; revision: number; run: RunCommand; can: (permission: string) => boolean;
}) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState('');
  const [date, setDate] = useState('');
  const [status, setStatus] = useState('');
  const [editing, setEditing] = useState<Reservation | 'new' | null>(null);
  const [detail, setDetail] = useState<Reservation | null>(null);
  const reservations = useEventsData<Reservation[]>('reservations',filter,{ search,page,date,status },revision);
  const tables = useEventsData<Table[]>('tables','',{},revision,can('reservations'));
  const now = Date.now();
  const today = localTime(new Date(now).toISOString()).slice(0,10);
  const editable = (booking: Reservation) => can('reservations') && ['pending','confirmed','in_progress'].includes(booking.status);
  const current = detail && (reservations.data?.find((item) => item.id === detail.id) ?? detail);
  return <div className="grid min-w-0 gap-3">
    <div className={toolbarClass}>
      <div className="min-w-0 basis-full md:basis-52 md:flex-1"><Field label="Buscar por cliente">
        <span className="relative"><Search size={16} className="pointer-events-none absolute left-3 top-3.5 text-mist" aria-hidden="true" />
          <input className={`${inputClass} pl-9`} type="search" value={search} maxLength={120}
            onChange={(event) => { setSearch(event.target.value); setPage(0); }} /></span></Field></div>
      <div className="min-w-0 max-sm:flex-1"><Field label="Fecha (Bogotá)"><input className={inputClass} type="date" value={date}
        onChange={(event) => { setDate(event.target.value); setPage(0); }} /></Field></div>
      <div className="min-w-0 max-sm:flex-1"><Field label="Estado"><select className={inputClass} value={status}
        onChange={(event) => { setStatus(event.target.value); setPage(0); }}><option value="">Todos</option><Options items={reservationStatuses} /></select></Field></div>
      {events.length > 0 && <div className="min-w-0 basis-full sm:max-w-56 sm:flex-1"><Field label="Filtrar reservas por evento">
        <select className={inputClass} value={filter} onChange={(event) => { setFilter(event.target.value); setPage(0); }}>
          <option value="">Todos los eventos</option>{events.map((event) => <option value={event.id} key={event.id}>{event.title}</option>)}
        </select></Field></div>}
      {can('reservations') && <Button variant="primary" disabled={!tables.data} className="max-sm:w-full" onClick={() => setEditing('new')}>
        <Plus size={17} aria-hidden="true" />Nueva reserva</Button>}
    </div>
    {tables.error && <Note tone="error">{tables.error}</Note>}
    {editing && tables.data && <ReservationEditor key={editing === 'new' ? 'new' : editing.id}
      booking={editing === 'new' ? undefined : editing} defaultEvent={filter} events={events} tables={tables.data}
      canReceive={can('payments')} run={run} revision={revision} finish={() => { setEditing(null); setPage(0); }} />}
    {reservations.loading && !reservations.data && <Loading label="Cargando reservas…" />}
    {reservations.error && <Note tone="error">{reservations.error}</Note>}
    {!reservations.loading && reservations.data?.length === 0 && <Empty icon={Armchair} title="No hay reservas para mostrar">
      {search || filter || date || status ? 'Cambia los filtros para consultar otras reservas.' : can('reservations') ? 'Usa Nueva reserva para registrar la primera.' : null}
    </Empty>}
    {!!reservations.data?.length && <DataList label="Reservas registradas" columns={['Cliente','Fecha y hora','Personas','Mesas','Anticipo','Estado','Acciones']}
      widths="minmax(0,1.2fr) minmax(0,1.05fr) 4.5rem minmax(0,1fr) minmax(0,.75fr) minmax(0,.85fr) 4.5rem">
      {reservations.data.map((booking) => {
        const startTime = Date.parse(booking.starts_at);
        const upcoming = ['pending','confirmed'].includes(booking.status) && startTime >= now && startTime - now <= 86_400_000;
        const day = localTime(booking.starts_at).slice(0,10);
        const sameDay = day === (date || today) && ['pending','confirmed','in_progress'].includes(booking.status);
        return <article key={booking.id} role="row" className={`${dataRowClass} ${sameDay || upcoming ? '!border-cyanGlow/20 !bg-cyanGlow/[0.04]' : ''}`}>
          <DataCell><button type="button" className="break-words text-left font-semibold hover:text-cyanGlow" onClick={() => setDetail(booking)}>
            {booking.client}</button>{booking.event && <p className="text-xs text-mist">{booking.event}</p>}</DataCell>
          <DataCell className="text-xs tabular-nums text-mist">{dateTime(booking.starts_at)}
            {upcoming && <p className="text-cyanGlow">Próxima</p>}</DataCell>
          <DataCell label="Personas">{booking.people}</DataCell>
          <DataCell label="Mesas">{booking.tables.map((table) => table.name).join(' · ') || 'Sin asignar'}</DataCell>
          <DataCell label="Anticipo">{booking.paid == null ? '—' : money(booking.paid)}</DataCell>
          <DataCell label="Estado"><Badge tone={reservationTones[booking.status]}>{reservationStatuses[booking.status as keyof typeof reservationStatuses]}</Badge></DataCell>
          <DataCell className="col-span-2 justify-self-end lg:col-auto"><ActionMenu label={`Acciones de ${booking.client}`} actions={[
            { label:'Ver detalle', run:() => setDetail(booking) },
            ...(editable(booking) && tables.data ? [{label:'Editar reserva y mesas',run:() => setEditing(booking)}] : []),
          ]} /></DataCell>
        </article>;
      })}
    </DataList>}
    <Paging page={page} count={reservations.data?.length ?? 0} onPage={setPage} />
    {current && !editing && <ReservationDetails booking={current} can={can} revision={revision} run={run}
      onClose={() => setDetail(null)} onEdit={() => { setDetail(null); setEditing(current); }} />}
  </div>;
}
