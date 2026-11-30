import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Ellipsis, LoaderCircle, Minus, Plus, X, type LucideIcon } from 'lucide-react';
import { useModalScrollLock } from '../useModalScrollLock';
import { Button, cardClass, inputClass } from './events.ui';

export type Tone = 'neutral' | 'blue' | 'green' | 'amber' | 'red';

export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: Tone }) {
  const colors = { neutral:'bg-white/[0.07] text-mist', blue:'bg-blue-400/15 text-blue-200', green:'bg-emerald-400/15 text-emerald-200',
    amber:'bg-amber-400/15 text-amber-200', red:'bg-rose-400/15 text-rose-200' };
  return <span className={`inline-flex max-w-full items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${colors[tone]}`}>
    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />{children}
  </span>;
}
export const eventTones: Record<string, Tone> = { published:'blue', sales_open:'green', sales_closed:'amber', in_progress:'blue', cancelled:'red' };
export const paymentTones: Record<string, Tone> = { paid:'green', partial:'amber', pending:'amber' };
export const toolbarClass = 'flex min-w-0 flex-wrap items-end gap-3 rounded-xl border border-white/10 bg-[#10141e] p-3 sm:p-4';

export function SectionHeading({ title, context, action }: { title: string; context?: ReactNode; action?: ReactNode }) {
  return <header className={`grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2
    ${context ? 'md:grid-cols-[minmax(0,1fr)_minmax(14rem,24rem)_auto] md:items-end' : ''}`}>
    <h2 className="col-start-1 row-start-1 min-w-0 font-display text-[2rem] font-semibold leading-tight sm:text-4xl">{title}</h2>
    {context && <div className="col-span-2 row-start-2 min-w-0 md:col-span-1 md:col-start-2 md:row-start-1">{context}</div>}
    {action && <div className={`col-start-2 row-start-1 ${context ? 'md:col-start-3' : ''}`}>{action}</div>}
  </header>;
}

export function SectionNav<T extends string>({ items, active, locked, select }: {
  items: { id: T; label: string; icon: LucideIcon }[]; active: T; locked: boolean; select: (id: T) => void;
}) {
  return <nav aria-label="Eventos y Reservas" className="grid grid-cols-3 gap-1 rounded-xl border border-white/10 bg-[#10141e] p-1.5 md:flex md:flex-wrap">
    {items.map(({id,label,icon:Icon}) => <Button key={id} variant="quiet" disabled={locked} aria-current={active === id ? 'page' : undefined}
      className={`min-h-12 gap-1 !px-1.5 !py-1.5 text-[11px] !transition-none sm:gap-2 sm:!px-3 sm:text-sm max-sm:flex-col
      ${active === id ? '!border-cyanGlow/30 !bg-[#1b2c4b] !text-cyanGlow' : ''}`} onClick={() => select(id)}>
      <Icon size={16} className="shrink-0" aria-hidden="true" /><span className="text-center leading-tight">{label}</span>
    </Button>)}
  </nav>;
}
export function Loading({ label }: { label: string }) {
  return <div role="status" className={`${cardClass} flex items-center gap-2 text-sm text-mist`}>
    <LoaderCircle size={16} aria-hidden="true" className="text-cyanGlow motion-safe:animate-spin" />{label}
  </div>;
}
export function Empty({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children?: ReactNode }) {
  return <div className={`${cardClass} grid justify-items-center gap-2 px-4 py-9 text-center`}>
    <span className="rounded-xl bg-cyanGlow/10 p-3 text-cyanGlow"><Icon size={22} aria-hidden="true" /></span>
    <p className="font-semibold">{title}</p>
    {children && <div className="text-sm text-mist">{children}</div>}
  </div>;
}

export function ActionMenu({ label, actions }: { label: string; actions: { label: string; run: () => void }[] }) {
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (event: PointerEvent) => {
      if (details.current?.open && event.target instanceof Node && !details.current.contains(event.target)) details.current.open = false;
    };
    document.addEventListener('pointerdown',close);
    return () => document.removeEventListener('pointerdown',close);
  },[]);
  function closeMenu() {
    if (details.current) {
      details.current.open = false;
      details.current.querySelector('summary')?.focus();
    }
  }
  return <details ref={details} className="group relative w-fit justify-self-end" onKeyDown={(event) => {
    if (event.key === 'Escape' && details.current?.open) { event.stopPropagation(); closeMenu(); }
  }}>
    <summary aria-label={label} title={label} className="grid h-11 w-11 cursor-pointer list-none place-items-center rounded-lg border border-white/10
      text-mist hover:bg-white/10 focus-visible:outline-cyanGlow [&::-webkit-details-marker]:hidden"><Ellipsis size={20} aria-hidden="true" /></summary>
    <div className="absolute right-0 z-20 mt-1 grid w-48 max-w-[75vw] rounded-lg border border-white/15 bg-[#1a2333] p-1 shadow-xl">
      {actions.map((action) => <Button key={action.label} variant="quiet" className="justify-start text-left !text-ivory" onClick={() => {
        closeMenu();
        action.run();
      }}>{action.label}</Button>)}
    </div>
  </details>;
}

export function DataList({ label, columns, widths, children }: { label: string; columns: string[]; widths: string; children: ReactNode }) {
  return <div role="table" aria-label={label} style={{ '--events-columns': widths } as CSSProperties}
    className="grid min-w-0 gap-2 lg:gap-0 lg:rounded-xl lg:border lg:border-white/10 lg:bg-[#10141e]">
    <div role="row" className="hidden grid-cols-[var(--events-columns)] gap-3 rounded-t-xl bg-white/[0.035] px-4 py-3 text-xs font-semibold text-mist lg:grid">
      {columns.map((column) => <span key={column} role="columnheader">{column}</span>)}
    </div>
    {children}
  </div>;
}
export const dataRowClass = 'grid min-w-0 grid-cols-2 items-center gap-x-3 gap-y-2 rounded-xl border border-white/10 bg-[#10141e] p-3 text-sm lg:grid-cols-[var(--events-columns)] lg:rounded-none lg:border-0 lg:border-t lg:bg-transparent lg:px-4';
export function DataCell({ label, children, className = '' }: { label?: string; children: ReactNode; className?: string }) {
  return <div role="cell" className={`min-w-0 break-words ${className}`}>
    {label && <span className="mb-1 block text-xs text-mist lg:hidden">{label}</span>}{children}
  </div>;
}

export function Quantity({ label, value, max, onChange }: { label: string; value: string; max: number; onChange: (value: string) => void }) {
  const current = Number(value);
  return <div className="grid min-w-0 gap-1.5 text-sm">
    <span>{label}</span>
    <div className="flex items-center gap-1">
      <Button aria-label="Disminuir cantidad" disabled={current <= 1} className="w-11 shrink-0 !px-0"
        onClick={() => onChange(String(Math.max(1,current - 1)))}><Minus size={17} aria-hidden="true" /></Button>
      <input aria-label={label} type="number" inputMode="numeric" min={1} max={max} required className={`${inputClass} max-w-24 text-center tabular-nums`}
        value={value} onChange={(event) => onChange(event.target.value)} />
      <Button aria-label="Aumentar cantidad" disabled={current >= max} className="w-11 shrink-0 !px-0"
        onClick={() => onChange(String(Math.min(max,current + 1)))}><Plus size={17} aria-hidden="true" /></Button>
    </div>
  </div>;
}

export const DialogFeedback = createContext<{ locked: boolean; offline: boolean; confirmed: boolean; feedback: ReactNode }>({
  locked:false, offline:false, confirmed:false, feedback:null,
});
export function EventDialog({ title, children, onClose, footer, editable = false }: {
  title: string; children: ReactNode; onClose: () => void; footer?: ReactNode; editable?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const dirty = useRef(new Set<HTMLFormElement>());
  const submitted = useRef<HTMLFormElement | null>(null);
  const id = useId();
  const { locked, offline, confirmed, feedback } = useContext(DialogFeedback);
  useModalScrollLock(true);
  useLayoutEffect(() => {
    const element = dialog.current;
    const trigger = document.activeElement;
    element?.showModal();
    element?.querySelector<HTMLElement>('h2')?.focus({preventScroll:true});
    return () => {
      element?.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({preventScroll:true});
    };
  },[]);
  useEffect(() => {
    if (confirmed && submitted.current) dirty.current.delete(submitted.current);
  },[confirmed]);
  function dismiss() {
    const changed = [...dirty.current].some((form) => form.isConnected);
    if (!locked && (!editable || !changed || window.confirm('¿Descartar los cambios sin guardar?'))) onClose();
  }
  return createPortal(<dialog ref={dialog} aria-labelledby={id} onCancel={(event) => { event.preventDefault(); dismiss(); }}
    className="fixed inset-x-0 bottom-auto top-[var(--zafiro-modal-viewport-offset,0px)] m-0 max-h-none w-full max-w-none overflow-hidden bg-[#10141e]
      p-0 text-ivory [height:var(--zafiro-modal-viewport-height,100dvh)] backdrop:bg-black/75 sm:inset-0 sm:my-auto sm:mx-auto sm:h-auto
      sm:max-h-[calc(var(--zafiro-modal-viewport-height,100dvh)-2rem)] sm:w-[calc(100%_-_2rem)] sm:max-w-2xl sm:rounded-2xl sm:border sm:border-white/15">
    <div className="flex h-full min-h-0 flex-col sm:max-h-[calc(var(--zafiro-modal-viewport-height,100dvh)-2rem)]">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-white/10 px-4 py-3 sm:px-6">
        <h2 id={id} tabIndex={-1} autoFocus className="min-w-0 break-words font-display text-3xl font-semibold leading-tight">{title}</h2>
        <Button variant="quiet" aria-label="Cerrar" title="Cerrar" className="w-11 shrink-0 !px-0" disabled={locked} onClick={dismiss}><X size={21} aria-hidden="true" /></Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-6">
        {feedback && <div className="mb-4">{feedback}</div>}
        <fieldset disabled={locked || offline} className="min-w-0" onChangeCapture={(event) => {
          const form = event.target instanceof HTMLElement ? event.target.closest('form') : null;
          if (form) dirty.current.add(form);
        }} onSubmitCapture={(event) => {
          if (event.target instanceof HTMLFormElement) submitted.current = event.target;
        }}>{children}</fieldset>
      </div>
      {footer && <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-white/10 px-4 py-3
        pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6">
        <Button variant="quiet" disabled={locked} onClick={dismiss}>{editable ? 'Cancelar' : 'Volver'}</Button>
        <fieldset disabled={locked || offline} className="flex min-w-0 flex-wrap gap-2">{footer}</fieldset>
      </footer>}
    </div>
  </dialog>,document.body);
}
