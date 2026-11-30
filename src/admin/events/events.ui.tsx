import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { readEvents, type Command, type Fields, type Operation } from './events.repository';

export const statuses = {
  draft: 'Borrador', published: 'Publicado', sales_open: 'Ventas abiertas', sales_closed: 'Ventas cerradas',
  in_progress: 'En curso', finished: 'Finalizado', cancelled: 'Cancelado',
};
export const paymentLabels: Record<string, string> = { paid: 'Pagado', partial: 'Pago parcial', pending: 'Pendiente de pago' };
export const reservationStatuses = {
  pending: 'Pendiente', confirmed: 'Confirmada', in_progress: 'En curso', finished: 'Finalizada', cancelled: 'Cancelada', no_show: 'No presentada',
};
export const eventTransitions: Record<string, (keyof typeof statuses)[]> = {
  draft: ['published', 'cancelled'], published: ['sales_open', 'in_progress', 'cancelled'],
  sales_open: ['sales_closed', 'in_progress', 'cancelled'],
  sales_closed: ['sales_open', 'in_progress', 'finished', 'cancelled'],
  in_progress: ['finished', 'cancelled'],
};
export const reservationTransitions: Record<string, (keyof typeof reservationStatuses)[]> = {
  pending: ['confirmed', 'cancelled', 'no_show'], confirmed: ['in_progress', 'cancelled', 'no_show'],
  in_progress: ['finished', 'cancelled'],
};
export const permissionLabels: Record<string, string> = {
  manage_events: 'Administrar eventos y tarifas', sales: 'Registrar ventas', payments: 'Confirmar pagos',
  tickets: 'Reemitir y descargar entradas', rotate_tokens: 'Regenerar y revocar QR', access: 'Controlar ingresos', reservations: 'Administrar reservas',
  view_reservations: 'Ver reservas de mesas asignadas', courtesy: 'Autorizar cortesías', discount: 'Aplicar descuentos',
  refund: 'Registrar reembolsos', void: 'Anular compras', correction: 'Corregir ingresos',
  reports: 'Consultar indicadores', audit: 'Consultar auditoría',
};
export const actionLabels: Record<string, string> = {
  event_save: 'Guardar evento', event_create: 'Crear evento', event_duplicate: 'Duplicar evento', event_status: 'Cambiar estado del evento', type_save: 'Guardar tarifa',
  sale: 'Registrar venta y emitir QR', payment: 'Confirmar pago', rotate: 'Regenerar QR', revoke: 'Revocar QR',
  redeem: 'Autorizar ingreso', void: 'Anular compra', refund: 'Reembolsar entradas', correct: 'Corregir ingreso',
  reservation_save: 'Guardar reserva', reservation_create: 'Crear reserva', reservation_status: 'Cambiar estado de reserva', reservation_payment: 'Cobrar reserva',
  reservation_refund: 'Reembolsar reserva', reservation_credit: 'Aplicar anticipo al POS',
  payment_link: 'Vincular aporte de Caja', reservation_payment_link: 'Vincular aporte de Caja',
  settlement_reconcile: 'Conciliar movimiento electrónico',
  permission: 'Actualizar permiso', lookup_denied: 'Consulta de acceso rechazada',
};
export const formText = (form: FormData, key: string) => String(form.get(key) ?? '').trim();
export const inputClass = 'min-h-11 w-full min-w-0 max-w-full rounded-lg border border-white/15 bg-[#111622] px-3 py-2 text-ivory [color-scheme:dark] focus:border-cyanGlow focus:outline-none focus:ring-1 focus:ring-cyanGlow/40';
export const gridClass = 'grid gap-4 sm:grid-cols-2';
export const cardClass = 'min-w-0 rounded-xl border border-white/10 bg-[#10141e] p-4 sm:p-5';
export type RunCommand = (payload: Command) => Promise<Operation | null>;

export function useEventsData<T>(section: string, event: string, filters: Fields, revision: number, enabled = true) {
  const filterKey = JSON.stringify(filters);
  const scope = JSON.stringify([section,event,filterKey,enabled]);
  const [state, setState] = useState<{ scope: string; data: T | null; error: string; loading: boolean }>({ scope, data: null, error: '', loading: enabled });
  useEffect(() => {
    let active = true;
    if (!enabled) {
      setState({ scope, data: null, error: '', loading: false });
      return;
    }
    setState((current) => ({ scope, data: current.scope === scope ? current.data : null, error: '', loading: true }));
    void readEvents<T>(section, event, JSON.parse(filterKey)).then(
      (data) => { if (active) setState({ scope, data, error: '', loading: false }); },
      (err: Error) => { if (active) setState((current) => ({ ...current, scope, error: err.message, loading: false })); },
    );
    return () => { active = false; };
  }, [section, event, filterKey, scope, revision, enabled]);
  return state.scope === scope ? state : { data: null, error: '', loading: enabled };
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="grid min-w-0 content-start gap-1.5 text-sm text-ivory">{label}{children}</label>;
}
export function FormOptions({ children, label = 'Configuración avanzada' }: { children: ReactNode; label?: string }) {
  return <details className="rounded-xl border border-white/15 bg-white/[0.03] px-3"
    onInvalidCapture={(event) => { event.currentTarget.open = true; }}>
    <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 py-2 text-sm font-semibold focus-visible:outline focus-visible:outline-cyanGlow
      after:content-['+'] open:after:content-['−'] [&::-webkit-details-marker]:hidden">{label}</summary>
    <div className="grid gap-4 border-t border-white/10 py-3">{children}</div>
  </details>;
}
export function Button({ children, className = '', type = 'button', variant = 'secondary', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'quiet';
}) {
  const variants = {
    primary: 'border-[#5280ff]/60 bg-[#2455d6] text-white hover:bg-[#3063e7]',
    secondary: 'border-white/15 bg-white/[0.04] text-ivory hover:bg-white/10',
    quiet: 'border-transparent text-mist hover:bg-white/[0.07] hover:text-ivory',
  };
  return <button type={type} {...props} className={`inline-flex min-h-11 min-w-0 items-center justify-center gap-2 rounded-lg border px-3.5 py-2 text-sm font-semibold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyanGlow disabled:cursor-not-allowed disabled:opacity-45 ${variants[variant]} ${className}`}>{children}</button>;
}
export function Note({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'success' | 'error' | 'pending' }) {
  const colors = { neutral: 'border-white/15 bg-white/5 text-ivory', success: 'border-green-300/50 bg-green-900/65 text-green-100',
    error: 'border-red-300/50 bg-red-900/55 text-red-100', pending: 'border-amber-300/50 bg-amber-900/55 text-amber-100' };
  return <p role={tone === 'error' ? 'alert' : 'status'} className={`rounded-xl border px-4 py-3 text-sm ${colors[tone]}`}>{children}</p>;
}
export function Options({ items }: { items: Record<string, string> }) {
  return <>{Object.entries(items).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</>;
}
export function Paging({ page, count, onPage }: { page: number; count: number; onPage: (page: number) => void }) {
  if (!page && count < 50) return null;
  return <div className="flex flex-wrap items-center gap-3">
    <Button disabled={!page} onClick={() => onPage(page - 1)}>Anterior</Button>
    <span className="text-sm text-mist">Página {page + 1}</span>
    <Button disabled={count < 50} onClick={() => onPage(page + 1)}>Siguiente</Button>
  </div>;
}
