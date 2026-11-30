import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Camera as CameraIcon, CheckCircle2, Flashlight, ScanLine, Search, Volume2, VolumeX, X } from 'lucide-react';
import { dateTime } from '../cash/cash.domain';
import { lookUpAccess, type AccessResult, type Operation } from './events.repository';
import { Button, Field, inputClass, Note, paymentLabels, cardClass, type RunCommand } from './events.ui';
import { Badge, Loading, paymentTones } from './events.layout';
import type { useAccessFeedback } from './useAccessFeedback';

function Camera({ scanning, onCode, onError }: { scanning: boolean; onCode: (code: string) => void; onError: (message: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torch, setTorch] = useState(false);
  const [torchBusy, setTorchBusy] = useState(false);
  const [torchError, setTorchError] = useState('');
  const handlers = useRef({ scanning, onCode, onError });
  handlers.current = { scanning, onCode, onError };
  useEffect(() => {
    let stopped = false;
    let stream: MediaStream | undefined;
    let timer = 0;
    let lastCode = '';
    let absentSince: number | undefined;
    const preview = video.current;
    const interrupted = () => {
      if (stopped) return;
      close();
      handlers.current.onError('La cámara se interrumpió. Vuelve a abrirla y escanea la entrada.');
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') interrupted();
    };
    const close = () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange',onVisibility);
      trackRef.current = null;
      stream?.getTracks().forEach((track) => {
        track.removeEventListener('ended',interrupted);
        track.stop();
      });
      if (preview) preview.srcObject = null;
    };
    async function start() {
      if (!preview || !navigator.mediaDevices?.getUserMedia) {
        handlers.current.onError('La cámara requiere un navegador compatible y una conexión HTTPS. Usa otro dispositivo autorizado para escanear.');
        return;
      }
      try {
        const { default: decode } = await import('jsqr');
        if (stopped) return;
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
        if (stopped) { stream.getTracks().forEach((track) => track.stop()); return; }
        const [track] = stream.getVideoTracks();
        if (!track) throw new Error('Sin pista de vídeo');
        trackRef.current = track;
        track.addEventListener('ended',interrupted);
        const capabilities = track.getCapabilities?.() as (MediaTrackCapabilities & { torch?: boolean }) | undefined;
        setTorchSupported(capabilities?.torch === true);
        preview.srcObject = stream;
        await preview.play();
        if (stopped) return;
        const frame = document.createElement('canvas');
        const context = frame.getContext('2d', { willReadFrequently: true });
        if (!context) throw new Error('Canvas');
        const scan = () => {
          if (stopped) return;
          if (!handlers.current.scanning) absentSince = undefined;
          else if (preview.readyState >= 2 && preview.videoWidth) {
            const width = Math.min(preview.videoWidth,720);
            const height = Math.round(width * preview.videoHeight / preview.videoWidth);
            if (frame.width !== width || frame.height !== height) {
              frame.width = width;
              frame.height = height;
            }
            try {
              context.drawImage(preview, 0, 0, frame.width, frame.height);
              const pixels = context.getImageData(0, 0, frame.width, frame.height);
              const result = decode(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'dontInvert' });
              const code = result?.data;
              if (code && /^ZAF1\.[0-9a-f]{64}$/.test(code)) {
                absentSince = undefined;
                if (code !== lastCode) {
                  lastCode = code;
                  handlers.current.onCode(code);
                }
              } else if (lastCode) {
                // Require several clear frames before the same ticket can be presented again.
                const now = performance.now();
                absentSince ??= now;
                if (now - absentSince >= 600) lastCode = '';
              }
            } catch {
              interrupted();
              return;
            }
          }
          timer = window.setTimeout(scan, 150);
        };
        scan();
      } catch (error) {
        if (stopped) return;
        close();
        const name = error instanceof Error ? error.name : '';
        handlers.current.onError(name === 'NotAllowedError' || name === 'SecurityError'
          ? 'El permiso de cámara fue rechazado. Habilítalo en el navegador o usa otro dispositivo autorizado.'
          : name === 'NotFoundError' ? 'El dispositivo no tiene una cámara disponible. Usa otro dispositivo autorizado.'
            : 'No se pudo abrir la cámara. Comprueba si otra aplicación la está usando y vuelve a intentar.');
      }
    }
    document.addEventListener('visibilitychange',onVisibility);
    void start();
    return close;
  }, []);
  async function toggleTorch() {
    const track = trackRef.current;
    if (!track || torchBusy) return;
    const enabled = !torch;
    const setting: MediaTrackConstraintSet & { torch: boolean } = { torch:enabled };
    setTorchBusy(true);
    setTorchError('');
    try {
      await track.applyConstraints({ advanced:[setting] });
      if (trackRef.current === track) setTorch(enabled);
    } catch {
      if (trackRef.current === track) setTorchError('No se pudo cambiar la linterna.');
    } finally {
      if (trackRef.current === track) setTorchBusy(false);
    }
  }
  return <div className="grid gap-2">
  <div className="relative overflow-hidden rounded-xl bg-black">
    <video ref={video} muted playsInline aria-label="Vista previa de la cámara" className="aspect-[4/3] max-h-80 w-full object-contain" />
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 grid place-items-center">
      <div className={`aspect-square w-[46%] max-w-48 rounded-xl border-2 shadow-[0_0_0_100vmax_rgba(0,0,0,.28)] ${scanning ? 'border-cyanGlow/90' : 'border-amber-300/80'}`} />
    </div>
    {torchSupported && <Button aria-pressed={torch} disabled={torchBusy} className="absolute bottom-2 right-2 !bg-black/75" onClick={() => void toggleTorch()}>
      <Flashlight size={17} aria-hidden="true" />{torch ? 'Apagar linterna' : 'Encender linterna'}
    </Button>}
  </div>
  {torchError && <Note tone="error">{torchError}</Note>}
  </div>;
}

export function EventAccess({ eventId, run, locked, outcome, clearOutcome, feedback }: {
  eventId: string; run: RunCommand; locked: boolean; outcome: Operation | null; clearOutcome: () => void;
  feedback: ReturnType<typeof useAccessFeedback>;
}) {
  const [camera, setCamera] = useState(false);
  const [number, setNumber] = useState('');
  const [check, setCheck] = useState<AccessResult | null>(null);
  const [count, setCount] = useState(1);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(0);
  const checkingRef = useRef(false);
  const resultPanel = useRef<HTMLElement>(null);
  useEffect(() => () => { request.current++; }, []);

  async function lookup(value: string, manual: boolean) {
    if (locked || checkingRef.current) return;
    checkingRef.current = true;
    const current = ++request.current;
    if (manual) setCamera(false);
    setChecking(true);
    setError('');
    setCheck(null);
    clearOutcome();
    try {
      const response = await lookUpAccess(eventId, value, manual);
      if (request.current === current) {
        setCheck(response);
        setCount(1);
        if (!manual && !response.ok) feedback.notify(false);
      }
    } catch (problem) {
      if (request.current === current) setError((problem as Error).message);
    } finally {
      checkingRef.current = false;
      if (request.current === current) setChecking(false);
    }
  }
  function next() {
    feedback.unlock();
    clearOutcome();
    setCheck(null);
    setError('');
    setNumber('');
    setCamera(true);
  }
  function manualSubmit(event: FormEvent) {
    event.preventDefault();
    if (number.trim()) void lookup(number.trim(), true);
  }
  const purchase = check?.purchase;
  const used = outcome?.ok ? outcome.state?.used : purchase?.used;
  const available = outcome?.ok ? outcome.state?.available ?? 0 : purchase?.available ?? 0;
  const authorized = outcome?.state?.authorized ?? 0;
  const waitingForConfirmation = Boolean(check?.ok && check.proof && !check.consultation && !outcome);
  const canConfirm = waitingForConfirmation && !locked && available > 0;
  const scanning = !locked && !checking && !waitingForConfirmation;
  useEffect(() => {
    if (check || outcome) resultPanel.current?.focus();
  },[check,outcome]);
  return <div className="grid min-w-0 items-start gap-3 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
    <div className="grid min-w-0 gap-3">
      <section className={`${cardClass} grid gap-3`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 font-semibold"><ScanLine size={19} className="shrink-0 text-cyanGlow" aria-hidden="true" />
            Escáner de entradas</h3>
          <Button variant="quiet" aria-label="Sonido del escáner" aria-pressed={feedback.sound} onClick={feedback.toggle}>
            {feedback.sound ? <Volume2 size={17} aria-hidden="true" /> : <VolumeX size={17} aria-hidden="true" />}
            {feedback.sound ? 'Sonido activado' : 'Sonido desactivado'}
          </Button>
        </div>
        <Button variant={camera ? 'secondary' : 'primary'} className="min-h-14 w-full text-base"
          disabled={locked || checking} onClick={() => camera ? setCamera(false) : next()}>
          {camera ? <X size={19} aria-hidden="true" /> : <CameraIcon size={19} aria-hidden="true" />}
          {camera ? 'Cerrar cámara' : outcome ? 'Escanear siguiente QR' : 'Abrir cámara'}
        </Button>
        {camera && <>
          <Camera scanning={scanning} onCode={(code) => void lookup(code,false)} onError={(message) => { setCamera(false); setError(message); }} />
          <p className="text-center text-xs text-mist">{scanning
            ? outcome || check ? 'Presenta el siguiente QR. Para volver a leer el mismo, retíralo del recuadro y acércalo de nuevo.' : 'Centra el QR dentro del recuadro.'
            : 'Escáner en pausa mientras se valida el ingreso.'}</p>
        </>}
        {checking && <Loading label="Validando entrada…" />}
        {error && <Note tone="error">{error}</Note>}
      </section>
      {!camera && <section className={`${cardClass} grid gap-3 ${check || outcome ? 'max-lg:hidden' : ''}`}>
        <form onSubmit={manualSubmit} className="flex items-end gap-2">
          <div className="min-w-0 flex-1"><Field label="Número de compra"><input className={inputClass} inputMode="numeric" autoComplete="off"
            pattern="[1-9][0-9]{0,17}" required value={number} onChange={(event) => setNumber(event.target.value)} disabled={locked || checking} /></Field></div>
          <Button type="submit" disabled={locked || checking}><Search size={15} aria-hidden="true" />Consultar</Button>
        </form>
        <p className="text-xs leading-relaxed text-mist">Consulta el estado por número. Para autorizar un ingreso, escanea el QR.</p>
      </section>}
    </div>
    {(check || outcome) && <section ref={resultPanel} tabIndex={-1} className={`${cardClass} grid content-start gap-4 focus:outline-none
      ${outcome?.ok ? 'border-emerald-300/30' : outcome && !outcome.ok || check && !check.ok ? 'border-rose-300/30' : ''}`}>
      {outcome?.ok && <div className="flex items-start gap-3 rounded-xl border border-emerald-300/25 bg-emerald-400/10 p-3 text-emerald-100" role="status">
        <CheckCircle2 size={24} className="shrink-0" aria-hidden="true" />
        <div><p className="font-semibold">Ingreso autorizado para {authorized} {authorized === 1 ? 'persona' : 'personas'}. Colocar {authorized} {authorized === 1 ? 'manilla' : 'manillas'}.</p>
          <p className="mt-1 text-sm">{available} {available === 1 ? 'entrada disponible' : 'entradas disponibles'}</p></div>
      </div>}
      {outcome && !outcome.ok && <Note tone="error">Ingreso rechazado. {outcome.message}</Note>}
      {!outcome && check && !check.ok && <Note tone="error">{check.message}</Note>}
      {check?.consultation && <Note>Compra #{check.consultation.number} · {check.consultation.event} · {check.consultation.payment_status === 'voided' ? 'Anulada' : paymentLabels[check.consultation.payment_status]}. Escanea el QR para autorizar.</Note>}
      {outcome?.ok && available === 0 && <Note tone="error">QR agotado. No autorizar nuevos ingresos.</Note>}
      {purchase && <>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0"><h3 className="break-words text-lg font-semibold">{purchase.buyer} · #{purchase.number}</h3>
            <p className="text-sm text-mist">{purchase.event}</p></div>
          <Badge tone={paymentTones[purchase.payment_status]}>{paymentLabels[purchase.payment_status]}</Badge>
        </div>
        <dl className="grid grid-cols-3 gap-2 text-sm">
          {[['Compradas', purchase.quantity], ['Utilizadas', used], ['Disponibles', available]].map(([label, value]) =>
            <div key={label} className={`rounded-lg p-2.5 ${label === 'Disponibles' ? 'bg-cyanGlow/15 text-cyanGlow' : 'bg-white/5 text-mist'}`}>
              <dt className="text-xs">{label}</dt><dd className="text-2xl font-bold tabular-nums">{value}</dd></div>)}
        </dl>
        {canConfirm && <>
          <div className="flex items-center gap-3" aria-label="Cantidad de personas">
            <Button aria-label="Disminuir cantidad" disabled={count <= 1} onClick={() => setCount(count - 1)}>−</Button>
            <output aria-label="Personas por autorizar" className="min-w-10 text-center text-2xl">{count}</output>
            <Button aria-label="Aumentar cantidad" disabled={count >= available} onClick={() => setCount(count + 1)}>+</Button>
            {available > 1 && <Button disabled={count === available} onClick={() => setCount(available)}>Todas</Button>}
          </div>
          <Button variant="primary" className="min-h-14 w-full !border-emerald-300/40 !bg-emerald-800 text-base hover:!bg-emerald-700" onClick={() => {
            feedback.unlock();
            void run({ action:'redeem', event_id:eventId, order_id:purchase.id, proof:check?.proof, quantity:count });
          }}>Autorizar ingreso de {count} {count === 1 ? 'persona' : 'personas'}</Button>
          {camera && <Button variant="quiet" className="justify-self-start" onClick={() => setCheck(null)}>Omitir entrada</Button>}
        </>}
        {!outcome && purchase.recent.length > 0 && <details className="text-sm">
          <summary className="mb-2 cursor-pointer text-mist">Ingresos recientes</summary>
          <ul className="grid gap-1 text-sm text-mist">{purchase.recent.map((item) =>
            <li key={item.id}>{dateTime(item.created_at)} · {item.delta < 0 ? `Corrección de ${-item.delta}` : `Ingreso de ${item.delta}`}</li>)}</ul>
        </details>}
      </>}
      <Button variant="quiet" className="justify-self-start" disabled={locked} onClick={() => {
        setCamera(false); clearOutcome(); setCheck(null); setNumber('');
      }}>Nueva consulta manual</Button>
    </section>}
    <p className="text-xs leading-relaxed text-mist lg:col-span-2">Para reingresos, verifica la manilla física.</p>
  </div>;
}
