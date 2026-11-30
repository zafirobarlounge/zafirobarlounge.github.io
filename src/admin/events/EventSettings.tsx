import { useId, useState, type FormEvent } from 'react';
import { CalendarDays, Plus, ShieldCheck } from 'lucide-react';
import { dateTime, money } from '../cash/cash.domain';
import type { EventRecord, TicketType } from './events.repository';
import { localTime, bogotaTimestamp, eventScheduleDefaults } from './events.domain';
import { Button, Field, FormOptions, Options, Note, inputClass, gridClass, cardClass, formText,
  statuses, eventTransitions, permissionLabels, useEventsData, type RunCommand } from './events.ui';
import { ActionMenu, Badge, Empty, EventDialog, eventTones, Loading, toolbarClass } from './events.layout';

const modalities = {
  free: 'Entrada libre', paid: 'Entrada pagada', private: 'Evento privado', reservation: 'Evento con reserva',
  mixed: 'Entradas y reservas opcionales',
};
const windows = {
  access_from: 'Ingreso desde', access_until: 'Ingreso hasta',
  sales_from: 'Ventas desde', sales_until: 'Ventas hasta',
} as const;

function EventForm({ event: existing, copy: original, revision, run, onSaved, onClose }: {
  event?: EventRecord; copy?: { event: EventRecord; tariffs: TicketType[] };
  revision: number; run: RunCommand; onSaved: (id: string) => void; onClose: () => void;
}) {
  const formId = useId();
  const [event] = useState(existing);
  const [copy] = useState(original);
  const source = event ?? copy?.event;
  const [openedAt] = useState(Date.now);
  const [modality, setModality] = useState(source?.modality ?? 'paid');
  const [start, setStart] = useState(localTime(source?.starts_at));
  const [editedEnd, setEnd] = useState(copy ? undefined : localTime(event?.ends_at));
  const [capacity, setCapacity] = useState(source?.capacity?.toString() ?? '');
  const [limit, setLimit] = useState(source?.ticket_limit?.toString());
  const [hold, setHold] = useState(String(source?.hold_minutes ?? 30));
  const [windowEdits, setWindowEdits] = useState<Partial<Record<keyof typeof windows, string>>>({});
  const [reservationTariff, setReservationTariff] = useState(false);
  const [courtesy, setCourtesy] = useState(false);
  const [presale, setPresale] = useState(false);
  const [price, setPrice] = useState('');
  const [tariffEditing, setTariffEditing] = useState<TicketType | null>(null);
  const tariffs = useEventsData<TicketType[]>('types',event?.id ?? '',{},revision,Boolean(event && modality !== 'free'));
  const activeTariffs = tariffs.data?.filter((item) => item.active && !item.courtesy) ?? [];
  const general = activeTariffs.find((item) => item.name.toLowerCase() === 'general') ?? (activeTariffs.length === 1 ? activeTariffs[0] : undefined);
  const wantsTariff = modality !== 'reservation' || reservationTariff;
  const ticketLimit = limit ?? capacity;
  const hasTariff = !source && wantsTariff && ticketLimit !== '0';
  const free = modality === 'free' || courtesy;
  const minimumPrice = modality === 'paid' || modality === 'private' ? 1 : 0;
  const shift = copy && start ? Date.parse(bogotaTimestamp(start)!) -
    Date.parse(bogotaTimestamp(localTime(copy.event.starts_at))!) : 0;
  function shiftedTime(value?: string | null) {
    if (!value || !Number.isFinite(shift) || !shift) return localTime(value);
    return localTime(new Date(Date.parse(value) + shift).toISOString());
  }
  const end = editedEnd ?? shiftedTime(source?.ends_at);
  const defaults = eventScheduleDefaults(start,end,openedAt);
  const windowValue = (key: keyof typeof windows) => windowEdits[key] ?? (source ? shiftedTime(source[key]) : defaults[key]);
  const displayWindow = (from: keyof typeof windows, until: keyof typeof windows) => {
    const fromTime = bogotaTimestamp(windowValue(from));
    const untilTime = bogotaTimestamp(windowValue(until));
    return fromTime && untilTime ? `${dateTime(fromTime)} a ${dateTime(untilTime)}` : 'Completa el inicio y el fin';
  };
  async function submit(submission: FormEvent<HTMLFormElement>) {
    submission.preventDefault();
    const data = new FormData(submission.currentTarget);
    const scheduling = Object.fromEntries(Object.keys(windows).map((key) => [key, bogotaTimestamp(formText(data,key))]));
    const result = await run({
      action: copy ? 'event_duplicate' : event ? 'event_save' : 'event_create', event_id: event?.id, version: event?.version,
      starts_at: bogotaTimestamp(start), ends_at: bogotaTimestamp(end), ...scheduling,
      ...Object.fromEntries(['title','description','image_url','capacity','ticket_limit','hold_minutes','modality','notes','instructions']
        .map((key) => [key, formText(data,key)])),
      initial_tariff: hasTariff ? { name: modality === 'free' ? 'General' : formText(data,'tariff_name'), price: free ? 0 : price,
        presale_price: presale && !free ? formText(data,'presale_price') : null,
        presale_until: presale && !free ? bogotaTimestamp(formText(data,'presale_until')) : null,
        ...(courtesy && modality !== 'free' && { courtesy: true }) } : undefined,
      ...(copy && { source_event_id:copy.event.id, tariffs:copy.tariffs.map((tariff) => formTariff(data,`${tariff.id}-`)) }),
    });
    if (result?.ok && result.event_id) onSaved(result.event_id);
  }
  return <EventDialog title={copy ? 'Duplicar evento' : event ? 'Editar evento' : 'Nuevo evento'} editable onClose={onClose}
    footer={!tariffEditing && <Button variant="primary" type="submit" form={formId}>Guardar evento</Button>}>
  <div hidden={Boolean(tariffEditing)}>
  <form id={formId} className="grid gap-4" onSubmit={(event) => void submit(event)}>
    <div className={gridClass}>
      <Field label="Nombre"><input className={inputClass} name="title" required maxLength={120}
        defaultValue={copy ? `Copia de ${copy.event.title}`.slice(0,120) : event?.title} /></Field>
      <Field label="Modalidad"><select className={inputClass} name="modality" value={modality}
        onChange={(change) => setModality(change.target.value)}><Options items={modalities} /></select></Field>
      <Field label="Inicio del evento (Bogotá)"><input className={inputClass} type="datetime-local" required
        value={start} onChange={(change) => setStart(change.target.value)} /></Field>
      <Field label="Fin del evento (Bogotá)"><input className={inputClass} type="datetime-local" required min={start || undefined}
        value={end} onChange={(change) => setEnd(change.target.value)} /></Field>
      <Field label="Capacidad máxima"><input className={inputClass} name="capacity" type="number" inputMode="numeric" min={1} max={100000}
        required value={capacity} onChange={(change) => setCapacity(change.target.value)} /></Field>
      {hasTariff && !free && <Field label="Precio normal (COP)"><input className={inputClass} type="number" inputMode="numeric"
        min={minimumPrice} max={99999999999} required value={price} onChange={(change) => setPrice(change.target.value)} /></Field>}
    </div>
    {event && modality !== 'free' && general && <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white/5 p-3">
      <div className="min-w-0 text-sm">
        <p className="font-semibold">Precio general · {money(general.price)}</p>
        {general.presale_until && general.presale_price != null && <p className="text-xs text-mist">
          Preventa {money(general.presale_price)} hasta {dateTime(general.presale_until)} (Bogotá)</p>}
      </div>
      <Button onClick={() => setTariffEditing(general)}>Editar tarifa general</Button>
    </div>}
    {!source && modality === 'reservation' && <label className="flex min-h-11 items-center gap-2 text-sm">
      <input type="checkbox" checked={reservationTariff} onChange={(change) => setReservationTariff(change.target.checked)} />Añadir tarifa de entrada
    </label>}
    {hasTariff && free && <p className="text-sm text-mist">
      {courtesy && modality !== 'free' ? 'Se creará una tarifa de cortesía.' : 'Se creará una tarifa de entrada sin costo.'}
    </p>}
    {hasTariff && !free && <div className="grid gap-2">
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input type="checkbox" checked={presale} onChange={(change) => setPresale(change.target.checked)} />Configurar preventa
      </label>
      {presale && <div className={gridClass}>
        <Field label="Precio preventa (COP)"><input className={inputClass} name="presale_price" type="number" inputMode="numeric"
          min={minimumPrice} max={price || 99999999999} required /></Field>
        <Field label="Fin de preventa (Bogotá)"><input className={inputClass} name="presale_until" type="datetime-local" required /></Field>
      </div>}
    </div>}
    {copy && <section className="grid gap-2">
      <h3 className="font-semibold">Tarifas de la copia</h3>
      {copy.tariffs.length === 0 && <p className="text-sm text-mist">El evento original no tiene tarifas configuradas.</p>}
      {copy.tariffs.map((tariff) => <FormOptions key={tariff.id} label={`${tariff.name} · ${tariff.courtesy ? 'Cortesía' : money(tariff.price)}`}>
        <TariffFields ticket={tariff} prefix={`${tariff.id}-`} presaleUntil={shiftedTime(tariff.presale_until)} />
      </FormOptions>)}
    </section>}
    <dl className="grid gap-x-4 gap-y-2 rounded-xl bg-white/5 p-3 text-sm sm:grid-cols-2">
      <div><dt className="text-mist">Límite de entradas</dt><dd>{ticketLimit || 'Según la capacidad'}</dd></div>
      <div><dt className="text-mist">Vencimiento de pagos incompletos</dt><dd>{hold ? `${hold} minutos` : 'Completa el plazo'}</dd></div>
      <div><dt className="text-mist">Ventas (Bogotá)</dt><dd>{displayWindow('sales_from','sales_until')}</dd></div>
      <div><dt className="text-mist">Ingreso (Bogotá)</dt><dd>{displayWindow('access_from','access_until')}</dd></div>
    </dl>
    <FormOptions>
      <div className={gridClass}>
        <Field label="Límite de entradas"><input className={inputClass} name="ticket_limit" type="number" min={0}
          max={capacity || 100000} required value={ticketLimit} onChange={(change) => setLimit(change.target.value)} /></Field>
        <Field label="Vencimiento de pagos incompletos (minutos)"><input className={inputClass} name="hold_minutes" type="number"
          min={1} max={43200} required value={hold} onChange={(change) => setHold(change.target.value)} /></Field>
        {(Object.keys(windows) as (keyof typeof windows)[]).map((key) => <Field key={key} label={`${windows[key]} (Bogotá)`}>
          <input className={inputClass} type="datetime-local" name={key} required value={windowValue(key)}
            onChange={(change) => setWindowEdits((values) => ({ ...values, [key]: change.target.value }))} />
        </Field>)}
        {hasTariff && modality !== 'free' && <Field label="Nombre de la tarifa"><input className={inputClass} name="tariff_name" maxLength={80} required defaultValue="General" /></Field>}
        {hasTariff && modality !== 'free' && <label className="flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" checked={courtesy} onChange={(change) => setCourtesy(change.target.checked)} />Tarifa inicial de cortesía
        </label>}
        <Field label="Imagen opcional (URL HTTPS)"><input className={inputClass} type="url" name="image_url" maxLength={1500} defaultValue={source?.image_url ?? ''} /></Field>
        <Field label="Descripción"><textarea className={inputClass} name="description" maxLength={4000} defaultValue={source?.description} /></Field>
        <Field label="Observaciones internas"><textarea className={inputClass} name="notes" maxLength={4000} defaultValue={source?.notes} /></Field>
        <Field label="Indicaciones en la entrada"><textarea className={inputClass} name="instructions" maxLength={2000} defaultValue={source?.instructions} /></Field>
      </div>
    </FormOptions>
  </form>
  </div>
  {event && tariffEditing && <TypeForm eventId={event.id} ticket={tariffEditing} run={run} finish={() => setTariffEditing(null)} />}
  </EventDialog>;
}

function formTariff(data: FormData, prefix = '') {
  const courtesy = data.has(prefix+'courtesy');
  return {
    name:formText(data,prefix+'name'), price:courtesy ? 0 : formText(data,prefix+'price'), courtesy,
    presale_price:courtesy ? null : formText(data,prefix+'presale_price') || null,
    presale_until:courtesy ? null : bogotaTimestamp(formText(data,prefix+'presale_until')),
    active:data.has(prefix+'active'),
  };
}

function TariffFields({ ticket, prefix = '', presaleUntil = localTime(ticket?.presale_until) }: {
  ticket?: TicketType; prefix?: string; presaleUntil?: string;
}) {
  const [courtesy, setCourtesy] = useState(ticket?.courtesy ?? false);
  const [editedUntil, setEditedUntil] = useState<string>();
  return <div className={gridClass}>
    <Field label="Nombre de la tarifa"><input className={inputClass} name={prefix+'name'} maxLength={80} required defaultValue={ticket?.name} /></Field>
    <Field label="Precio normal (COP)"><input className={inputClass} type="number" name={prefix+'price'} min={0} max={99999999999}
      required disabled={courtesy} defaultValue={ticket?.price} /></Field>
    <Field label="Precio preventa (COP)"><input className={inputClass} type="number" name={prefix+'presale_price'} min={0} max={99999999999}
      disabled={courtesy} defaultValue={ticket?.presale_price ?? ''} /></Field>
    <Field label="Fin de preventa (Bogotá)"><input className={inputClass} type="datetime-local" name={prefix+'presale_until'} disabled={courtesy}
      value={editedUntil ?? presaleUntil} onChange={(event) => setEditedUntil(event.target.value)} /></Field>
    <label className="flex items-center gap-2"><input type="checkbox" name={prefix+'courtesy'} checked={courtesy}
      onChange={(event) => setCourtesy(event.target.checked)} />Cortesía</label>
    <label className="flex items-center gap-2"><input type="checkbox" name={prefix+'active'} defaultChecked={ticket?.active ?? true} />Tarifa activa</label>
  </div>;
}

function TypeForm({ eventId, ticket, run, finish }: { eventId: string; ticket?: TicketType; run: RunCommand; finish: () => void }) {
  const [edited, setEdited] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = await run({ action: 'type_save', event_id: eventId, type_id: ticket?.id,
      ...formTariff(new FormData(event.currentTarget)),
    });
    if (result?.ok) finish();
  }
  return <form className="grid gap-3" onChange={() => setEdited(true)} onSubmit={(event) => void submit(event)}>
    <h3 className="font-semibold">{ticket ? 'Editar tarifa' : 'Nueva tarifa'}</h3>
    <TariffFields ticket={ticket} />
    <div className="flex flex-wrap gap-2">
      <Button variant="primary" type="submit">Guardar tarifa</Button>
      <Button onClick={() => { if (!edited || window.confirm('¿Descartar los cambios de la tarifa?')) finish(); }}>Cerrar editor</Button>
    </div>
  </form>;
}

export function EventSettings({ event, events, run, revision, canManage, canManagePermissions, onSelected, loading }: {
  event?: EventRecord; events: EventRecord[]; run: RunCommand; revision: number; canManage: boolean;
  canManagePermissions: boolean; onSelected: (id: string) => void; loading: boolean;
}) {
  const [status, setStatus] = useState('');
  const [dialog, setDialog] = useState<{ mode: 'new' | 'edit' | 'duplicate' | 'detail' | 'tariffs' | 'permissions' | 'status'; id?: string } | null>(null);
  const current = events.find((item) => item.id === dialog?.id);
  const copyTariffs = useEventsData<TicketType[]>('types',current?.id ?? '',{},revision,Boolean(current && dialog?.mode === 'duplicate' && canManage));
  const visible = events.filter((item) => !status || item.status === status);
  const close = () => setDialog(null);
  function open(mode: NonNullable<typeof dialog>['mode'], id?: string) {
    if (id) onSelected(id);
    setDialog({mode,id});
  }
  return <div className="grid min-w-0 gap-4">
    <div className={toolbarClass}>
      <div className="min-w-0 basis-full sm:mr-auto sm:max-w-60 sm:flex-1"><Field label="Estado">
        <select className={inputClass} value={status} onChange={(change) => setStatus(change.target.value)}>
          <option value="">Todos los estados</option><Options items={statuses} />
        </select>
      </Field></div>
      {canManagePermissions && <Button onClick={() => open('permissions')}><ShieldCheck size={16} aria-hidden="true" />Permisos</Button>}
      {canManage && <Button variant="primary" className="max-sm:flex-1" onClick={() => open('new')}><Plus size={17} aria-hidden="true" />Nuevo evento</Button>}
    </div>
    {!loading && visible.length === 0 && <Empty icon={CalendarDays} title={status ? 'Sin eventos en este estado' : 'Todavía no hay eventos'}>
      {status ? 'Selecciona otro estado para ver más eventos.' : canManage ? 'Crea un evento para comenzar.' : null}
    </Empty>}
    <div className="grid min-w-0 gap-3 md:grid-cols-2 xl:grid-cols-3">
      {visible.map((item) => {
        const archived = ['finished','cancelled'].includes(item.status);
        const actions = [{label:'Ver detalle',run:() => open('detail',item.id)}];
        if (canManage && !archived) actions.push({label:'Editar',run:() => open('edit',item.id)});
        if (canManage) actions.push({label:'Duplicar evento',run:() => open('duplicate',item.id)},
          {label:'Administrar tarifas',run:() => open('tariffs',item.id)});
        if (canManagePermissions) actions.push({label:'Administrar permisos',run:() => open('permissions',item.id)});
        if (canManage && eventTransitions[item.status]?.length) actions.push({label:'Cambiar estado',run:() => open('status',item.id)});
        return <article key={item.id} className={`${cardClass} grid gap-3 ${archived ? '!bg-[#111218]' : item.id === event?.id ? '!border-cyanGlow/25' : ''}`}>
          <div className="flex min-w-0 items-start gap-3">
            {item.image_url ? <img className="h-12 w-12 shrink-0 rounded-lg object-cover sm:h-14 sm:w-14" alt=""
              src={item.image_url} loading="lazy" referrerPolicy="no-referrer" /> :
              <span className="grid h-12 w-12 shrink-0 place-items-center rounded-lg bg-[#192642] text-cyanGlow"><CalendarDays size={20} aria-hidden="true" /></span>}
            <div className="min-w-0 flex-1">
              <h3 className="break-words text-base font-bold"><button type="button" className="text-left hover:text-cyanGlow focus-visible:outline-cyanGlow"
                onClick={() => open('detail',item.id)}>{item.title}</button></h3>
              <p className="mt-1 break-words text-xs text-mist">{dateTime(item.starts_at)} · Bogotá</p>
            </div>
            <ActionMenu label={`Acciones de ${item.title}`} actions={actions} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={eventTones[item.status]}>{statuses[item.status as keyof typeof statuses]}</Badge>
            <span className="text-xs text-mist">{modalities[item.modality as keyof typeof modalities]}</span>
          </div>
          <dl className="grid grid-cols-3 gap-2 border-t border-white/10 pt-3 text-sm">
            {item.sold != null && <div><dt className="text-xs text-mist">Vendidas</dt><dd className="mt-1 font-semibold tabular-nums">{item.sold}</dd></div>}
            {item.capacity != null && <div><dt className="text-xs text-mist">Capacidad</dt><dd className="mt-1 font-semibold tabular-nums">{item.capacity}</dd></div>}
            {item.offer && <div><dt className="text-xs text-mist">{item.offer.presale_active ? 'Preventa desde' : 'Precio desde'}</dt>
              <dd className="mt-1 break-words font-semibold text-cyanGlow">{item.offer.effective_price ? money(item.offer.effective_price) : 'Sin costo'}</dd></div>}
          </dl>
        </article>;
      })}
    </div>
    {dialog?.mode === 'new' && <EventForm revision={revision} run={run} onClose={close} onSaved={(id) => { close(); onSelected(id); }} />}
    {dialog?.mode === 'edit' && current && <EventForm event={current} revision={revision} run={run} onClose={close} onSaved={close} />}
    {dialog?.mode === 'duplicate' && current && canManage && (copyTariffs.data
      ? <EventForm copy={{ event:current, tariffs:copyTariffs.data }} revision={revision} run={run} onClose={close}
          onSaved={(id) => { close(); setStatus(''); onSelected(id); }} />
      : <EventDialog title="Duplicar evento" onClose={close}>
          {copyTariffs.error ? <Note tone="error">{copyTariffs.error}</Note> : <Loading label="Cargando configuración y tarifas…" />}
        </EventDialog>)}
    {dialog?.mode === 'detail' && current && <EventDialog title={current.title} onClose={close}>
      <div className="grid gap-4">
        <div className="flex flex-wrap items-center gap-2"><Badge tone={eventTones[current.status]}>{statuses[current.status as keyof typeof statuses]}</Badge>
          <p className="text-sm text-mist">{modalities[current.modality as keyof typeof modalities]}</p></div>
        {current.image_url && <img className="max-h-56 w-full rounded-xl object-cover" alt="" src={current.image_url} referrerPolicy="no-referrer" />}
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          {([['Inicio',current.starts_at],['Fin',current.ends_at],['Ventas desde',current.sales_from],['Ventas hasta',current.sales_until],
            ['Ingreso desde',current.access_from],['Ingreso hasta',current.access_until]] as const).filter(([,time]) => time)
            .map(([label,time]) => <div key={label}><dt className="text-mist">{label} (Bogotá)</dt><dd>{dateTime(time)}</dd></div>)}
        </dl>
        {current.description && <p className="whitespace-pre-wrap break-words">{current.description}</p>}
        {current.notes && <p className="whitespace-pre-wrap break-words text-mist">Observaciones · {current.notes}</p>}
        {current.instructions && <p className="whitespace-pre-wrap break-words text-mist">Indicaciones · {current.instructions}</p>}
      </div>
    </EventDialog>}
    {dialog?.mode === 'tariffs' && current && <TariffsDialog event={current} revision={revision} run={run} onClose={close} />}
    {dialog?.mode === 'status' && current && <StatusDialog event={current} run={run} onClose={close} />}
    {dialog?.mode === 'permissions' && <EventDialog title="Permisos del módulo" onClose={close} editable>
      <PermissionPanel events={events} defaultEvent={current?.id} revision={revision} run={run} />
    </EventDialog>}
  </div>;
}

function StatusDialog({ event, run, onClose }: { event: EventRecord; run: RunCommand; onClose: () => void }) {
  const [status, setStatus] = useState('');
  const [version] = useState(event.version);
  const id = useId();
  const transitions = Object.fromEntries((eventTransitions[event.status] ?? []).map((key) => [key,statuses[key]]));
  return <EventDialog title="Cambiar estado" onClose={onClose} editable
    footer={<Button variant="primary" type="submit" form={id}>Aplicar estado</Button>}>
    <form id={id} className="grid gap-3" onSubmit={(submit) => {
      submit.preventDefault();
      if (status === 'cancelled' && !window.confirm('¿Cancelar este evento? Se bloquearán los ingresos. Los reembolsos se gestionan por compra.')) return;
      void run({action:'event_status',event_id:event.id,version,status}).then((result) => { if (result?.ok) onClose(); });
    }}>
      <p className="break-words text-sm text-mist">{event.title}</p>
      <Field label="Nuevo estado"><select className={inputClass} value={status} onChange={(change) => setStatus(change.target.value)} required>
        <option value="">Selecciona un estado</option><Options items={transitions} /></select></Field>
    </form>
  </EventDialog>;
}

function TariffsDialog({ event, revision, run, onClose }: { event: EventRecord; revision: number; run: RunCommand; onClose: () => void }) {
  const [typeEditing, setTypeEditing] = useState('');
  const readonly = ['finished','cancelled'].includes(event.status);
  const types = useEventsData<TicketType[]>('types',event.id,{},revision);
  return <EventDialog title="Tipos de entrada y tarifas" onClose={onClose} editable>
    <div className="grid gap-3">
      <p className="break-words text-sm text-mist">{event.title}</p>
      {types.error && <Note tone="error">{types.error}</Note>}
      {types.loading && !types.data && <Loading label="Cargando tarifas…" />}
      {!types.loading && types.data?.length === 0 && <Note>Este evento todavía no tiene tarifas.</Note>}
      {types.data?.map((type) => <div key={type.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 py-2">
        <p>{type.name} · {type.courtesy ? 'Cortesía' : `${type.price.toLocaleString('es-CO')} COP`}
          {type.presale_until && ` · Preventa ${type.presale_price?.toLocaleString('es-CO')} COP hasta ${dateTime(type.presale_until)}`}
          {!type.active && ' · Inactiva'}</p>
        {!readonly && <Button onClick={() => setTypeEditing(type.id)}>Editar tarifa</Button>}
      </div>)}
      {!readonly && !typeEditing && <Button className="justify-self-start" onClick={() => setTypeEditing('new')}>Nueva tarifa</Button>}
      {!readonly && typeEditing && <TypeForm key={typeEditing} eventId={event.id} ticket={types.data?.find((type) => type.id === typeEditing)}
        run={run} finish={() => setTypeEditing('')} />}
    </div>
  </EventDialog>;
}

function PermissionPanel({ events, defaultEvent, revision, run }: { events: EventRecord[]; defaultEvent?: string; revision: number; run: RunCommand }) {
  const [permission, setPermission] = useState('access');
  const { data, error, loading } = useEventsData<{
    staff: { email: string; name: string; active: boolean }[];
    grants: { email: string; permission: string; event_id: string | null }[];
  }>('permissions', '', {}, revision);
  return <section className="grid gap-3">
    {error && <Note tone="error">{error}</Note>}
    {loading && <Note>Cargando permisos…</Note>}
    <form className="grid gap-3" onSubmit={(event) => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      void run({ action: 'permission', email: formText(values,'email'), permission,
        event_id: formText(values,'event') || null, granted: true });
    }}>
      <div className={gridClass}>
        <Field label="Cuenta de personal"><select className={inputClass} name="email" required><option value="">Selecciona una cuenta</option>
          {data?.staff.filter((staff) => staff.active).map((staff) => <option key={staff.email} value={staff.email}>{staff.name} · {staff.email}</option>)}</select></Field>
        <Field label="Permiso"><select className={inputClass} value={permission} onChange={(event) => setPermission(event.target.value)}><Options items={permissionLabels} /></select></Field>
        {permission === 'access' && <Field label="Alcance de recepción"><select className={inputClass} name="event" defaultValue={defaultEvent ?? ''}><option value="">Todos los eventos</option>
          {events.map((event) => <option value={event.id} key={event.id}>{event.title}</option>)}</select></Field>}
      </div>
      <Button type="submit" className="justify-self-start">Asignar permiso</Button>
    </form>
    {data?.grants.map((grant) => <div key={JSON.stringify(grant)} className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-2">
      <p className="break-all text-sm">{grant.email} · {permissionLabels[grant.permission]}
        {grant.event_id && ` · ${events.find((event) => event.id === grant.event_id)?.title ?? 'Evento asignado'}`}</p>
      <Button onClick={() => { if (window.confirm('¿Retirar este permiso?')) void run({ action: 'permission', ...grant, granted: false }); }}>Retirar</Button>
    </div>)}
  </section>;
}
