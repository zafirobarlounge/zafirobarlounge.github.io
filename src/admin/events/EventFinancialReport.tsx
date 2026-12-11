import { useState } from 'react';
import { bogotaToday, methods, money } from '../cash/cash.domain';
import { cardClass, Field, inputClass, Note, useEventsData } from './events.ui';

type Activity = { method: keyof typeof methods; received: number; refunded: number; linked: number };

export function EventFinancialReport({ cashMonth, revision }: { cashMonth?: string; revision: number }) {
  const [month, setMonth] = useState(() => bogotaToday().slice(0,7));
  const outsideCash = cashMonth !== undefined;
  const activity = useEventsData<Activity[]>(outsideCash ? 'outside_cash_activity' : 'financial_activity',
    '', { month:cashMonth ?? month }, revision);
  const showLinked = activity.data?.some((row) => row.linked > 0);
  return <section className={`${cardClass} grid gap-3`}>
    <div className="flex flex-wrap items-end justify-between gap-3">
      <h2 className="font-semibold">{outsideCash ? 'Eventos y Reservas · pagos fuera de jornada' : 'Recaudos y reembolsos de Eventos y Reservas'}</h2>
      {!outsideCash && <Field label="Mes del movimiento"><input type="month" className={inputClass} value={month}
        onChange={(change) => { if (change.target.value) setMonth(change.target.value); }} /></Field>}
    </div>
    {outsideCash && <p className="text-sm text-mist">Estos recaudos y devoluciones quedan en Eventos y Reservas por su fecha real. Cada arqueo incluye solo los movimientos de su jornada.</p>}
    {activity.loading && <p role="status" className="text-sm text-mist">Cargando movimientos…</p>}
    {activity.error && <Note tone="error">{activity.error}</Note>}
    {activity.data?.length === 0 && <p className="text-sm text-mist">No hay movimientos en este mes.</p>}
    {Boolean(activity.data?.length) && <dl className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
      {activity.data?.map((row) => <div key={row.method} className="grid gap-1 rounded-lg border border-white/10 p-3 text-sm">
        <dt className="font-semibold">{row.method === 'other' ? 'Otro electrónico' : methods[row.method]}</dt>
        <dd className="text-mist">Recibido {money(row.received)} · Reembolsado {money(row.refunded)}</dd>
        <dd className="font-semibold">Neto {money(row.received-row.refunded)}</dd>
        {showLinked && row.linked > 0 && <dd className="text-mist">Aportes vinculados ya contabilizados en Caja {money(row.linked)}</dd>}
      </div>)}
    </dl>}
  </section>;
}
