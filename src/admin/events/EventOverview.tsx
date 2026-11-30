import { Armchair, ChartNoAxesColumn, CircleDollarSign, DoorOpen, Ticket, TicketCheck, Users } from 'lucide-react';
import { money } from '../cash/cash.domain';
import { cardClass, FormOptions, Note, useEventsData } from './events.ui';
import { Empty, Loading } from './events.layout';

const metrics = [
  { key:'sold', label:'Entradas vendidas', icon:Ticket },
  { key:'first_admissions', label:'Ingresos autorizados', icon:DoorOpen, hint:'Ingresos acumulados. La ocupación actual se controla en la entrada.' },
  { key:'unused', label:'Pagadas por utilizar', icon:TicketCheck },
  { key:'available_for_sale', label:'Cupos para venta', icon:Users },
  { key:'net', label:'Recaudo neto de entradas', icon:CircleDollarSign },
  { key:'confirmed', label:'Reservas confirmadas', icon:Armchair, hint:'Incluye reservas en curso y finalizadas.' },
] as const;
const financial = {
  gross:'Valor vendido en entradas', collected:'Recaudo de entradas', balance:'Saldo por entradas',
  refunded:'Reembolsos de entradas', net:'Recaudo neto de entradas', reservation_collected:'Anticipos de reservas',
  reservation_refunded:'Reembolsos de reservas', reservation_balance:'Saldo por reservas', reservation_applied:'Anticipos aplicados al POS',
};
const details = {
  ticket_limit:'Límite de entradas', pending:'Entradas pendientes de pago', paid_tickets:'Entradas pagadas', courtesies:'Cortesías',
  used:'Entradas usadas (con ajustes)', cancelled:'Entradas anuladas o devueltas', expired:'Entradas expiradas',
  reserved_people:'Personas en reservas', reservation_only_seats:'Personas con reserva sin entrada', reserved_tables:'Mesas reservadas',
};
const format = (value = 0) => value.toLocaleString('es-CO');

export function EventOverview({ eventId, revision }: { eventId: string; revision: number }) {
  const { data, error, loading } = useEventsData<Record<string,number>>('report',eventId,{},revision);
  if (error && !data) return <Note tone="error">{error}</Note>;
  if (loading && !data) return <Loading label="Cargando indicadores…" />;
  if (!data) return <Empty icon={ChartNoAxesColumn} title="Sin datos para este evento" />;
  const percent = data.capacity > 0 ? Math.min(100,100 * data.sold / data.capacity) : 0;
  return <div className="grid min-w-0 gap-4">
    {error && <Note tone="error">{error}</Note>}
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
      {metrics.map((metric) => <div key={metric.key} className="min-w-0 rounded-xl border border-white/10 bg-[#10141e] p-3 md:p-4">
        <div className="mb-3 grid h-8 w-8 place-items-center rounded-lg bg-cyanGlow/10 text-cyanGlow">
          <metric.icon size={17} aria-hidden="true" />
        </div>
        <dd className="break-words text-lg font-bold leading-tight tabular-nums sm:text-2xl">
          {metric.key === 'net' ? money(data.net) : format(data[metric.key])}
        </dd>
        <dt className="mt-1 min-h-8 text-xs leading-tight text-mist" title={'hint' in metric ? metric.hint : undefined}>{metric.label}</dt>
      </div>)}
    </dl>
    <div className="grid gap-4 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
      <section className={`${cardClass} grid content-start gap-5`}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h3 className="font-display text-2xl font-semibold">Capacidad del evento</h3>
          <span className="rounded-full bg-cyanGlow/10 px-2.5 py-1 text-xs font-semibold text-cyanGlow">{Math.round(percent)}% vendido</span>
        </div>
        <div role="progressbar" aria-label="Capacidad vendida" aria-valuenow={Math.round(percent)} className="h-2.5 rounded-full bg-white/10">
          <div className="h-full rounded-full bg-[#71a1ff]" style={{width:`${percent}%`}} />
        </div>
        <dl className="grid grid-cols-3 gap-2 text-sm">
          {([['Capacidad',data.capacity],['Vendidas',data.sold],['Cupos para venta',data.available_for_sale]] as const)
            .map(([label,value]) => <div key={label}><dt className="text-xs text-mist">{label}</dt>
              <dd className="mt-1 font-semibold tabular-nums">{format(value)}</dd></div>)}
        </dl>
        <p className="text-xs leading-relaxed text-mist">Los cupos para venta consideran el límite de entradas y el espacio asignado a reservas.</p>
      </section>
      <section className={`${cardClass} grid gap-3`}>
        <h3 className="font-display text-2xl font-semibold">Ventas y recaudo</h3>
        <dl className="grid gap-1.5">
          {Object.entries(financial).slice(0,6).map(([key,label]) => <div key={key}
            className={`flex flex-wrap justify-between gap-x-4 gap-y-1 px-2 py-1 text-sm ${key === 'net' ? 'rounded-lg bg-cyanGlow/10 font-semibold text-cyanGlow' : ''}`}>
            <dt className={key === 'net' ? '' : 'text-mist'}>{label}</dt><dd className="break-words tabular-nums">{money(data[key] ?? 0)}</dd>
          </div>)}
        </dl>
      </section>
    </div>
    <FormOptions label="Más indicadores">
      <p className="text-xs text-mist">Los ingresos autorizados son acumulados. Las entradas usadas con ajustes reflejan las correcciones registradas.</p>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm md:grid-cols-4">
        {Object.entries(details).map(([key,label]) => <div key={key}><dt className="text-mist">{label}</dt><dd>{format(data[key])}</dd></div>)}
        {Object.entries(financial).slice(6).map(([key,label]) => <div key={key}><dt className="text-mist">{label}</dt><dd>{money(data[key] ?? 0)}</dd></div>)}
      </dl>
    </FormOptions>
  </div>;
}
