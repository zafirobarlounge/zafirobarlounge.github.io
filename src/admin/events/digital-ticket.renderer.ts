import logo from '../../assets/zafiro-logo-white.png';
import type { DigitalTicket } from './events.repository';

const width = 1080;
const minimumHeight = 1350;
const center = width / 2;
const colors = {
  black: '#0b0a09',
  gold: '#e3c9a0',
  white: '#f7f3ec',
  soft: '#c7c0b5',
  line: '#776448',
};
const serif = '"Cormorant Garamond", Georgia, serif';
const sans = '"Manrope", system-ui, sans-serif';
const guidance = 'Presenta este código QR al ingresar. Válido únicamente para la cantidad de personas indicada. No lo compartas con terceros.';
const timeZone = 'America/Bogota';
const dateFormatter = new Intl.DateTimeFormat('es-CO', {
  timeZone, weekday:'long', day:'2-digit', month:'long',
});
const timeFormatter = new Intl.DateTimeFormat('en-US', { timeZone, hour:'numeric', minute:'2-digit', hour12:true });

function ticketDate(value: string) {
  const date = new Date(value);
  const parts = dateFormatter.formatToParts(date);
  const part = (name: string) => parts.find(({type}) => type === name)?.value ?? '';
  const time = timeFormatter.formatToParts(date).map(({value: piece}) => piece).join('').replace(/\s+/g,' ');
  return { day: `${part('weekday')} ${part('day')} de ${part('month')}`, time };
}

function wrap(context: CanvasRenderingContext2D, text: string, maxWidth: number) {
  const lines: string[] = [];
  const fits = (line: string) => context.measureText(line).width <= maxWidth;
  for (const paragraph of text.trim().split(/\n+/)) {
    let line = '';
    for (const word of paragraph.trim().split(/\s+/)) {
      const combined = line ? `${line} ${word}` : word;
      if (fits(combined)) {
        line = combined;
        continue;
      }
      if (line) lines.push(line);
      line = '';
      if (fits(word)) {
        line = word;
      } else {
        for (const char of word) {
          if (line && !fits(line + char)) { lines.push(line); line = ''; }
          line += char;
        }
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

interface Slot {
  height: number;
  paint?: (top: number) => void;
  elastic?: boolean;
}

function textSlot(context: CanvasRenderingContext2D, lines: string[], font: string, height: number, color: string, tracking = 0): Slot {
  return { height: height * lines.length, paint(top) {
    context.font = font;
    context.fillStyle = color;
    context.textBaseline = 'middle';
    for (const [index,line] of lines.entries()) {
      const y = top + (index + .5) * height;
      if (!tracking) {
        context.textAlign = 'center';
        context.fillText(line,center,y);
        continue;
      }
      const letters = Array.from(line);
      const advances = letters.map((letter) => context.measureText(letter).width + tracking);
      let x = center - (advances.reduce((total,advance) => total + advance,0) - tracking) / 2;
      context.textAlign = 'left';
      for (const [letterIndex,letter] of letters.entries()) {
        context.fillText(letter,x,y);
        x += advances[letterIndex];
      }
    }
  } };
}

function fittedSlot(context: CanvasRenderingContext2D, value: string, family: string, weight: number, range: [number,number],
  lineLimit: number, color: string, maxWidth = 880): Slot {
  const [largest,smallest] = range;
  let size = largest;
  for (;;) {
    const font = `${weight} ${size}px ${family}`;
    context.font = font;
    const lines = wrap(context,value,maxWidth);
    if (lines.length <= lineLimit || size === smallest) {
      return textSlot(context,lines,font,Math.ceil(size * 1.07),color);
    }
    size = Math.max(smallest,size - 2);
  }
}

function loadImage(src: string, remote = false) {
  const image = new Image();
  if (remote) {
    image.crossOrigin = 'anonymous';
    image.referrerPolicy = 'no-referrer';
  }
  image.src = src;
  return image.decode().then(() => image);
}

function timeLimit<T>(pending: Promise<T>, milliseconds: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timeout = window.setTimeout(resolve,milliseconds);
    void pending.then((value) => { window.clearTimeout(timeout); resolve(value); },
      () => { window.clearTimeout(timeout); resolve(undefined); });
  });
}

function background(context: CanvasRenderingContext2D, height: number, heroEnd: number, cover?: HTMLImageElement) {
  context.fillStyle = colors.black;
  context.fillRect(0,0,width,height);
  if (cover?.naturalWidth && cover.naturalHeight) {
    const scale = Math.max(width / cover.naturalWidth,heroEnd / cover.naturalHeight);
    const cropWidth = width / scale;
    const cropHeight = heroEnd / scale;
    context.globalAlpha = .29;
    context.drawImage(cover,(cover.naturalWidth - cropWidth) / 2,(cover.naturalHeight - cropHeight) / 2,
      cropWidth,cropHeight,0,0,width,heroEnd);
    context.globalAlpha = 1;
    const fade = context.createLinearGradient(0,0,0,heroEnd);
    fade.addColorStop(0,'rgba(11,10,9,0.38)');
    fade.addColorStop(.56,'rgba(11,10,9,0.20)');
    fade.addColorStop(1,colors.black);
    context.fillStyle = fade;
    context.fillRect(0,0,width,heroEnd);
  }
  let seed = 4831;
  const noise = () => ((seed = (Math.imul(seed,1664525) + 1013904223) >>> 0) / 4294967296);
  context.fillStyle = 'rgba(227,201,160,0.055)';
  for (let dot = 0; dot < 3400; dot++) context.fillRect(Math.floor(noise() * width),Math.floor(noise() * height),1,1);
  context.strokeStyle = colors.line;
  context.globalAlpha = .56;
  context.strokeRect(35.5,30.5,width - 71,height - 61);
  context.globalAlpha = 1;
}

function perforation(context: CanvasRenderingContext2D, y: number) {
  context.save();
  context.strokeStyle = colors.line;
  context.setLineDash([2,7]);
  context.beginPath();
  context.moveTo(64,y + .5);
  context.lineTo(width - 64,y + .5);
  context.stroke();
  context.setLineDash([]);
  context.fillStyle = colors.black;
  for (const x of [35.5,width - 35.5]) {
    context.beginPath();
    context.arc(x,y,13,0,Math.PI * 2);
    context.fill();
    context.stroke();
  }
  context.restore();
}

export async function renderDigitalTicket(ticket: DigitalTicket, reference: string, eventImage?: string) {
  const fonts = timeLimit(Promise.all([
    document.fonts.load(`600 94px ${serif}`,ticket.event),
    document.fonts.load(`600 24px ${sans}`,ticket.buyer + guidance),
    document.fonts.load(`500 24px ${sans}`,ticket.instructions || guidance),
  ]),1500);
  const cover = eventImage?.startsWith('https://') ? timeLimit(loadImage(eventImage,true),1800) : undefined;
  const [{ default: QRCode }, brand, image] = await Promise.all([import('qrcode'), loadImage(logo), cover, fonts]);
  const qr = await QRCode.toCanvas(ticket.token, {
    scale:8, margin:4, errorCorrectionLevel:'M', color:{ dark:'#000000',light:'#ffffff' },
  });
  const canvas = document.createElement('canvas');
  canvas.width = width;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No se pudo crear la imagen de la entrada.');

  const date = ticketDate(ticket.starts_at);
  const people = `${ticket.quantity} ${ticket.quantity === 1 ? 'persona' : 'personas'}`;
  const custom = ticket.instructions?.trim();
  const gap = (height: number, elastic = false): Slot => ({ height, elastic });
  const text = (value: string, size: number, height: number, color: string, tracking: number, family = sans) =>
    textSlot(context,[value],`600 ${size}px ${family}`,height,color,tracking);
  const logoWidth = 244;
  const logoHeight = logoWidth * brand.naturalHeight / brand.naturalWidth;
  const divider: Slot = { height:25, paint: (top) => perforation(context,Math.round(top + 12)) };
  const slots: Slot[] = [
    gap(52,true),
    { height:logoHeight, paint: (y) => context.drawImage(brand,center - logoWidth / 2,y,logoWidth,logoHeight) },
    gap(22),
    text('ENTRADA OFICIAL',19,27,colors.gold,4.5),
    gap(13),
    fittedSlot(context,ticket.event,serif,600,[94,46],2,colors.white,876),
    gap(12),
    text(date.day.toLocaleUpperCase('es-CO'),25,33,colors.gold,2.4),
    text(date.time,27,35,colors.white,1.1),
    gap(21,true),
    divider,
    gap(15),
    text('TITULAR',17,24,colors.gold,3.4),
    fittedSlot(context,ticket.buyer,sans,600,[38,27],2,colors.white),
    gap(17,true),
    text('ACCESO PARA',16,24,colors.gold,3.6),
    text(people.toLocaleUpperCase('es-CO'),56,60,colors.gold,1.35,serif),
    gap(19),
    { height:qr.height, paint: (y) => {
      context.imageSmoothingEnabled = false;
      context.drawImage(qr,Math.round(center - qr.width / 2),Math.round(y));
      context.imageSmoothingEnabled = true;
    } },
    gap(18,true),
    text(`REFERENCIA ${reference}`,18,26,colors.gold,2.7),
    gap(16),
    fittedSlot(context,guidance,sans,500,[25,25],2,colors.soft,830),
    ...(custom ? [gap(8), fittedSlot(context,custom,sans,500,[24,24],3,colors.soft,830)] : []),
    gap(48,true),
  ];

  const naturalHeight = slots.reduce((sum,slot) => sum + slot.height,0);
  canvas.height = Math.max(minimumHeight,Math.ceil(naturalHeight));
  const extra = (canvas.height - naturalHeight) / slots.filter((slot) => slot.elastic).length;
  const heightOf = (slot: Slot) => slot.height + (slot.elastic ? extra : 0);
  const heroEnd = slots.slice(0,slots.indexOf(divider)).reduce((sum,slot) => sum + heightOf(slot),0);
  background(context,canvas.height,heroEnd,image);
  let y = 0;
  for (const slot of slots) { slot.paint?.(y); y += heightOf(slot); }
  const png = await new Promise<Blob>((resolve,reject) => canvas.toBlob(
    (blob) => blob ? resolve(blob) : reject(new Error('No se pudo exportar el PNG.')),'image/png',
  ));
  return { png, description: [`Entrada oficial de ZAFIRO. ${ticket.event}.`, `${date.day}, ${date.time}.`,
    `Titular: ${ticket.buyer}. Acceso para ${people}. Referencia ${reference}.`, guidance, custom]
    .filter(Boolean).join(' ') };
}
