import { getSupabaseClient } from '../../integrations/supabase/client';

export type Fields = Record<string, unknown>;
export type Command = Fields & { action: string };
export interface Operation {
  ok: boolean;
  message?: string;
  event_id?: string;
  order_id?: string;
  reservation_id?: string;
  state?: { used?: number; available?: number; authorized?: number; number?: number; total?: number; paid?: number };
}
export interface EventRecord {
  id: string;
  title: string;
  status: string;
  version: string;
  description: string;
  image_url: string | null;
  starts_at: string;
  ends_at: string;
  access_from: string;
  access_until: string;
  sales_from: string;
  sales_until: string;
  capacity: number;
  ticket_limit: number;
  hold_minutes: number;
  modality: string;
  notes: string;
  instructions: string;
  sold?: number;
  offer?: { effective_price: number; price: number; presale_active: boolean } | null;
}
export interface TicketType {
  id: string;
  name: string;
  price: number;
  presale_price: number | null;
  presale_until: string | null;
  effective_price?: number;
  presale_active?: boolean;
  quote_time?: string;
  courtesy: boolean;
  active: boolean;
}
export interface Order {
  id: string;
  number: number;
  buyer: string;
  phone: string | null;
  channel: string;
  notes: string;
  type_name: string;
  courtesy: boolean;
  quantity: number;
  used: number;
  returned: number;
  available: number;
  unit_price: number;
  subtotal: number;
  discount: number;
  total: number;
  paid: number;
  refunded: number;
  balance: number;
  expires_at: string;
  payment_method: string;
  payment_status: string;
  status: string;
  qr_active: boolean;
}
export interface Admission {
  id: string;
  delta: number;
  created_at: string;
}
export interface AccessResult extends Operation {
  proof?: string;
  consultation?: { number: number; event: string; payment_status: string };
  purchase?: Pick<Order, 'id' | 'number' | 'buyer' | 'quantity' | 'used' | 'available' | 'payment_status'> & {
    event: string;
    recent: Admission[];
  };
}
export interface DigitalTicket {
  token: string;
  number: number;
  buyer: string;
  quantity: number;
  event: string;
  starts_at: string;
  access_from: string;
  access_until: string;
  instructions: string;
}
export interface Table {
  id: string;
  name: string;
  code?: string;
  capacity?: number;
  available?: boolean;
}
export interface Reservation {
  id: string;
  event_id: string | null;
  order_id: string | null;
  number: number | null;
  event: string | null;
  version: string;
  client: string;
  phone?: string;
  starts_at: string;
  ends_at: string;
  people: number;
  tables: Table[];
  agreed?: number | null;
  paid?: number;
  refunded?: number;
  applied?: number;
  balance?: number | null;
  advance_mode?: string;
  notes?: string;
  services: string;
  status: string;
}

async function withRequestDeadline<T>(request: (signal: AbortSignal) => PromiseLike<T>) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(),12000);
  try { return await request(controller.signal); }
  finally { window.clearTimeout(timeout); }
}

export async function readEvents<T>(section: string, event?: string, filters?: Fields): Promise<T | null> {
  const { data, error } = await getSupabaseClient().rpc('events_read', { section, selected_event: event || undefined, filters });
  if (error) throw new Error('No fue posible consultar los datos. Actualiza e inténtalo de nuevo.');
  return data as T | null;
}

export async function eventCommand(requestId: string, payload: Command) {
  const rpcPayload = payload.occurred_at
    ? { ...payload, action: 'record_dated_payment', payment_action: payload.action }
    : payload;
  const { data, error } = await withRequestDeadline((signal) => getSupabaseClient().rpc('events_command', { request_id: requestId, payload: rpcPayload }).abortSignal(signal));
  if (error || !data) throw new Error('Resultado sin confirmar.');
  return data as Operation;
}

export async function getOperation(requestId: string) {
  const { data, error } = await withRequestDeadline((signal) => getSupabaseClient().rpc('events_operation', { request_id: requestId }).abortSignal(signal));
  if (error) throw new Error('Todavía no se pudo verificar la operación.');
  return data as Operation | null;
}

export async function lookUpAccess(event: string, credential: string, byNumber: boolean) {
  const { data, error } = await withRequestDeadline((signal) => getSupabaseClient().rpc('events_access_lookup', { selected_event: event, credential, by_number: byNumber }).abortSignal(signal));
  if (error || !data) throw new Error('No se pudo verificar la entrada. Revisa la conexión y vuelve a consultar.');
  return data as AccessResult;
}

export async function getDigitalTicket(event: string, order: string) {
  const { data, error } = await getSupabaseClient().rpc('events_ticket', { selected_event: event, purchase_id: order });
  if (error || !data) throw new Error('La entrada no está disponible. Verifica que la compra y su QR sigan vigentes.');
  return data as DigitalTicket;
}
