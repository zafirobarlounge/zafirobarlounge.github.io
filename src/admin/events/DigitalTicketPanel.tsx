import { useEffect, useState } from 'react';
import { Download, MessageCircle, Share2 } from 'lucide-react';
import { renderDigitalTicket } from './digital-ticket.renderer';
import { getDigitalTicket } from './events.repository';
import { Button, Note } from './events.ui';
import { Loading } from './events.layout';

function whatsappNumber(phone?: string | null) {
  const formatted = phone?.trim();
  if (!formatted || !/^\+?[\d .()-]+$/.test(formatted)) return '';
  const digits = formatted.replace(/\D/g,'');
  if (formatted.startsWith('+') || digits.startsWith('00')) {
    const international = formatted.startsWith('+') ? digits : digits.slice(2);
    return /^[1-9]\d{7,14}$/.test(international) ? international : '';
  }
  if (/^(3\d{9}|60\d{8})$/.test(digits)) return `57${digits}`;
  return /^57(3\d{9}|60\d{8})$/.test(digits) ? digits : '';
}

export function DigitalTicketPanel({ eventId, orderId, eventImage, phone }: {
  eventId: string; orderId: string; eventImage?: string; phone?: string | null;
}) {
  const [output, setOutput] = useState<{ url: string; file: File; description: string } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let url: string | undefined;
    setOutput(null);
    setError('');
    void (async () => {
      try {
        const ticket = await getDigitalTicket(eventId, orderId);
        const reference = orderId.replace(/-/g,'').slice(0,12).toUpperCase().replace(/(.{4})(.{4})(.{4})/,'$1-$2-$3');
        const { png, description } = await renderDigitalTicket(ticket,reference,eventImage);
        if (!active) return;
        const file = new File([png], `ZAFIRO-entrada-${reference}.png`, { type: 'image/png' });
        url = URL.createObjectURL(file);
        setOutput({ url, file, description });
      } catch {
        if (active) setError('No se pudo generar la entrada. Verifica que su QR esté vigente y vuelve a abrirla.');
      }
    })();
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [eventId, orderId, eventImage]);
  const number = whatsappNumber(phone);
  const whatsapp = number ? `https://wa.me/${number}`
    : `https://wa.me/?text=${encodeURIComponent('Te comparto tu entrada de ZAFIRO.')}`;
  async function share(file: File) {
    setError('');
    try { await navigator.share({ files:[file], title:'Entrada ZAFIRO' }); }
    catch (problem) {
      if (!(problem instanceof DOMException && problem.name === 'AbortError')) {
        setError('No se pudo compartir. Descarga el PNG y adjúntalo en WhatsApp.');
      }
    }
  }
  return <section aria-label="Entrada digital" className="grid min-w-0 justify-items-center gap-4">
    {error && <Note tone="error">{error}</Note>}
    {!error && !output && <Loading label="Generando entrada…" />}
    {output && <>
      <div className="flex flex-wrap justify-center gap-2">
        <a href={output.url} download={output.file.name} className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-[#e3c9a0]
          px-4 py-2 text-sm font-semibold text-[#18120c] hover:bg-[#f0d9b5] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#e3c9a0]">
          <Download size={17} aria-hidden="true" />Descargar PNG</a>
        {typeof navigator.share === 'function' && navigator.canShare?.({ files:[output.file] }) &&
          <Button className="!border-[#6d5b41] !bg-[#191510] !text-[#e3c9a0] hover:!bg-[#292117]" onClick={() => void share(output.file)}>
            <Share2 size={17} aria-hidden="true" />Compartir archivo
          </Button>}
        <a href={whatsapp} target="_blank" rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-emerald-400/25 bg-emerald-400/10
          px-3.5 py-2 text-sm font-semibold text-emerald-100 transition-colors hover:bg-emerald-400/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyanGlow">
          <MessageCircle size={17} aria-hidden="true" />{number ? 'Abrir chat de WhatsApp' : 'Abrir WhatsApp'}
        </a>
      </div>
      <p className="text-center text-xs text-mist">Si abres WhatsApp directamente, descarga el PNG y adjúntalo en el chat.</p>
      <img className="block h-auto w-full max-w-sm rounded-sm bg-[#0b0a09] shadow-[0_14px_36px_rgba(0,0,0,0.35)]"
        src={output.url} alt={output.description} />
    </>}
  </section>;
}
