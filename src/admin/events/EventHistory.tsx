import { useState } from 'react';
import { Eye, History, Search } from 'lucide-react';
import { dateTime } from '../cash/cash.domain';
import type { EventRecord, Operation } from './events.repository';
import { Badge, DataCell, DataList, dataRowClass, Empty, EventDialog, Loading, toolbarClass } from './events.layout';
import { actionLabels, Button, Field, FormOptions, gridClass, inputClass, Note, Options, Paging, useEventsData } from './events.ui';

interface HistoryItem {
  id: string; created_at: string; actor: string; event: string | null; buyer: string | null;
  number: number | null; reservation_id: string | null; action: string; requested: number | null;
  result: Operation; before?: unknown; after?: unknown;
}

export function EventHistory({ eventId, revision, events }: { eventId: string; revision: number; events: EventRecord[] }) {
  const [filters, setFilters] = useState({ search:'', actor:'', date:'', action:'' });
  const [selected, setSelected] = useState(eventId);
  const [page, setPage] = useState(0);
  const [detail, setDetail] = useState<HistoryItem | null>(null);
  const history = useEventsData<HistoryItem[]>('history',selected,{ ...filters,page },revision);
  function update(key: keyof typeof filters, value: string) {
    setFilters((old) => ({ ...old,[key]:value }));
    setPage(0);
  }
  return <div className="grid min-w-0 gap-3">
    <div className="grid gap-2">
      <div className={toolbarClass}>
        <div className="min-w-0 basis-full sm:flex-1"><Field label="Evento">
          <select value={selected} className={inputClass} onChange={(event) => { setSelected(event.target.value); setPage(0); }}>
            <option value="">Todos los eventos</option>{events.map((event) => <option key={event.id} value={event.id}>{event.title}</option>)}
          </select></Field></div>
        <div className="min-w-0 basis-full sm:flex-1"><Field label="Comprador, número o ID de compra">
          <span className="relative"><Search size={16} className="pointer-events-none absolute left-3 top-3.5 text-mist" aria-hidden="true" />
            <input className={`${inputClass} pl-9`} type="search" maxLength={120} value={filters.search} onChange={(event) => update('search',event.target.value)} />
          </span></Field></div>
        <Field label="Fecha (Bogotá)"><input className={inputClass} type="date" value={filters.date} onChange={(event) => update('date',event.target.value)} /></Field>
      </div>
      <FormOptions label={filters.actor || filters.action ? 'Más filtros · activos' : 'Más filtros'}>
        <div className={gridClass}>
          <Field label="Usuario"><input className={inputClass} type="search" maxLength={120} value={filters.actor} onChange={(event) => update('actor',event.target.value)} /></Field>
          <Field label="Operación"><select className={inputClass} value={filters.action} onChange={(event) => update('action',event.target.value)}>
            <option value="">Todas</option><Options items={actionLabels} /></select></Field>
        </div>
      </FormOptions>
    </div>
    {history.loading && !history.data && <Loading label="Cargando historial…" />}
    {history.error && <Note tone="error">{history.error}</Note>}
    {!history.loading && history.data?.length === 0 && <Empty icon={History} title="No hay operaciones para estos filtros">
      Cambia el evento, la fecha o la búsqueda para consultar otros registros.
    </Empty>}
    {!!history.data?.length && <DataList label="Operaciones registradas"
      columns={['Fecha y hora','Operación','Usuario','Evento o compra','Resultado','Detalle']}
      widths="minmax(0,1fr) minmax(0,1.3fr) minmax(0,1.35fr) minmax(0,1.2fr) minmax(0,.8fr) 5rem">
      {history.data.map((item) => <div key={item.id} role="row" className={dataRowClass}>
        <DataCell className="text-xs tabular-nums text-mist">{dateTime(item.created_at)}</DataCell>
        <DataCell className="font-semibold">{actionLabels[item.action] ?? item.action}</DataCell>
        <DataCell label="Usuario" className="break-all text-xs text-mist">{item.actor}</DataCell>
        <DataCell label="Evento o compra">{item.event ?? (item.reservation_id ? 'Reserva independiente' : '—')}
          {item.number && <p className="text-xs text-mist">#{item.number} {item.buyer}</p>}</DataCell>
        <DataCell><Badge tone={!item.result.ok ? 'red' : item.action === 'correct' ? 'amber' : 'green'}>
          {!item.result.ok ? 'Rechazada' : item.action === 'correct' ? 'Corregida' : 'Confirmada'}</Badge></DataCell>
        <DataCell className="justify-self-end"><Button variant="quiet" aria-label="Ver detalle" title="Ver detalle"
          className="w-11 !px-0" onClick={() => setDetail(item)}><Eye size={17} aria-hidden="true" /></Button></DataCell>
      </div>)}
    </DataList>}
    <Paging page={page} count={history.data?.length ?? 0} onPage={setPage} />
    {detail && <EventDialog title={actionLabels[detail.action] ?? detail.action} onClose={() => setDetail(null)}>
      <div className="grid gap-3 text-sm">
        <p className="break-words text-mist">{dateTime(detail.created_at)} · {detail.actor}{detail.event && ` · ${detail.event}`}</p>
        {detail.result.message && <Note tone={detail.result.ok ? 'neutral' : 'error'}>{detail.result.message}</Note>}
        {detail.requested != null && <p>Solicitadas {detail.requested} · Autorizadas {detail.result.state?.authorized ?? 0}</p>}
        <p className="break-all">Operación {detail.id}{detail.reservation_id && ` · Reserva ${detail.reservation_id}`}</p>
        {([['Antes',detail.before],['Después',detail.after]] as const).map(([label,value]) => value != null && <section key={label}>
          <h3 className="font-semibold">{label}</h3><pre className="mt-1 whitespace-pre-wrap break-all rounded-lg bg-black/25 p-3 text-xs text-mist">{JSON.stringify(value,null,2)}</pre>
        </section>)}
      </div>
    </EventDialog>}
  </div>;
}
