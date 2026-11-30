const { randomUUID } = require('node:crypto');

function check(condition, label) {
  if (!condition) throw new Error(label);
}

const passed = (label) => process.stdout.write(`PASÓ · ${label}\n`);
const refFormat = /^[a-z0-9]{20}$/;
const uuidFormat = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function main() {
  const { loadEnv } = await import('vite');
  const env = loadEnv('events-qa',process.cwd(),['EVENTS_QA_','VITE_SUPABASE_']);
  const roles = ['ADMIN','CAJA','RECEPCION'];
  if (env.EVENTS_QA_SIN_PERMISO_EMAIL || env.EVENTS_QA_SIN_PERMISO_PASSWORD) roles.push('SIN_PERMISO');
  const required = ['REF','PRODUCTION_REF','EVENT_ID',
    ...roles.flatMap((role) => [`${role}_EMAIL`,`${role}_PASSWORD`])];
  const missing = required.filter((name) => !env[`EVENTS_QA_${name}`]);
  check(!missing.length,`Faltan variables en .env.events-qa.local: ${missing.map((name) => 'EVENTS_QA_'+name).join(', ')}.`);
  const ref = env.EVENTS_QA_REF;
  const production = env.EVENTS_QA_PRODUCTION_REF;
  const eventId = env.EVENTS_QA_EVENT_ID;
  check(refFormat.test(ref) && refFormat.test(production) && ref!==production,
    'Configura referencias válidas y diferentes para QA y producción.');
  check(uuidFormat.test(eventId),'El evento de QA requiere un UUID válido.');
  const base = `https://${ref}.supabase.co`;
  const appUrl = env.VITE_SUPABASE_URL?.replace(/\/$/,'');
  const key = env.EVENTS_QA_PUBLIC_KEY || (appUrl===base ? env.VITE_SUPABASE_ANON_KEY : '');
  check(key,'Configura EVENTS_QA_PUBLIC_KEY si la configuración de la aplicación apunta a otro proyecto.');
  if (!key.startsWith('sb_publishable_')) {
    let claims;
    try { claims = JSON.parse(Buffer.from(key.split('.')[1],'base64url')); } catch { /* Invalid keys are rejected below. */ }
    check(key.split('.').length===3 && claims?.role==='anon' && (!claims.ref || claims.ref===ref),
      'Se necesita la clave pública o anon del proyecto de QA.');
  }
  async function request(path, { token, body, schema } = {}) {
    const headers = { apikey:key };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (schema) headers['Accept-Profile'] = schema;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(base+path,{
      method: body === undefined ? 'GET' : 'POST', headers, redirect:'error',
      body: body === undefined ? undefined : JSON.stringify(body), signal:AbortSignal.timeout(15000),
    }).catch(() => { throw new Error('La conexión a Supabase QA falló o excedió el tiempo de espera. Revisa el historial antes de repetir el ensayo.'); });
    const value = await response.json().catch(() => null);
    const code = typeof value?.code === 'string' && /^[A-Z0-9_]{1,30}$/i.test(value.code) ? value.code : '';
    return { ok:response.ok,status:response.status,value,code };
  }
  const diagnostic = (label,result) => `${label} (HTTP ${result.status}${result.code ? ', '+result.code : ''}).`;
  const rpcRaw = (name, body = {}, token) => request('/rest/v1/rpc/'+name,{ body,token });
  const rpc = async (token, name, body = {}) => {
    const result = await rpcRaw(name,body,token);
    check(result.ok,diagnostic(name,result));
    return result.value;
  };
  async function login(role) {
    const response = await request('/auth/v1/token?grant_type=password',{
      body:{ email:env[`EVENTS_QA_${role}_EMAIL`],password:env[`EVENTS_QA_${role}_PASSWORD`] },
    });
    check(response.ok && response.value?.access_token && uuidFormat.test(response.value?.user?.id ?? ''),
      diagnostic('Auth de '+role,response));
    return { token:response.value.access_token, id:response.value.user.id, email:response.value.user.email };
  }
  function read(token,section,selected_event = eventId,filters = {}) {
    return rpc(token,'events_read',{ section,selected_event,filters });
  }
  function command(token,payload,request_id = randomUUID()) {
    return rpc(token,'events_command',{ request_id,payload:{ event_id:eventId,...payload } });
  }

  const visitor = await rpcRaw('events_permissions');
  check(!visitor.ok && ['42501','PGRST202'].includes(visitor.code),diagnostic('Denegación de RPC para visitante',visitor));
  const [admin,cash,door,denied] = await Promise.all(roles.map(login));
  check(new Set([admin,cash,door,denied].filter(Boolean).map((actor) => actor.id)).size===roles.length,
    'Usa una cuenta de QA distinta para cada rol configurado.');
  const [adminPerms,cashPerms,doorPerms] = await Promise.all(
    [admin,cash,door].map((actor) => rpc(actor.token,'events_permissions')),
  );
  check(adminPerms?.includes('manage_permissions') && adminPerms.includes('rotate_tokens'),'Permisos de Admin incompletos.');
  check(Array.isArray(cashPerms) && ['sales','payments','tickets'].every((p) => cashPerms.includes(p)) &&
    !cashPerms.includes('manage_events') && !cashPerms.includes('rotate_tokens'),'Usa una cuenta de Caja sin permisos administrativos.');
  check(doorPerms?.length===1 && doorPerms[0]==='access','Recepción debe tener únicamente access.');
  passed('Auth real, roles efectivos y denegación anónima');

  const [operationalDate, records, doorEvents, types] = await Promise.all([
    rpc(cash.token,'pos_sales_business_date'),
    read(admin.token,'events',null), read(door.token,'events',null), read(cash.token,'types'),
  ]);
  const event = records?.find((item) => item.id===eventId);
  check(event?.title?.startsWith('[QA] ') && event.status==='sales_open' &&
    event.modality!=='free' && Date.parse(event.sales_from)<=Date.now() && Date.parse(event.sales_until)>Date.now() &&
    Date.parse(event.access_from)<=Date.now() && Date.parse(event.access_until)>Date.now(),
  'Selecciona un evento [QA] con ventas y acceso abiertos en este momento.');
  check(Array.isArray(doorEvents) && doorEvents.some((item) => item.id===eventId),
    'Asigna a Recepción acceso al evento indicado.');
  const tariff = types?.filter((item) => item.active && Number.isSafeInteger(item.price) &&
    item.price>0 && !item.courtesy && !item.presale_until);
  check(tariff?.length===1,'El evento [QA] necesita una sola tarifa activa, pagada y sin preventa.');
  check(/^\d{4}-\d{2}-\d{2}$/.test(operationalDate ?? ''),'Caja no devolvió una fecha operativa válida.');
  const session = await request(
    `/rest/v1/pos_sales_sessions?select=id&status=eq.open&business_date=eq.${operationalDate}&limit=2`,{ token:cash.token },
  );
  const sessionId = session.value?.[0]?.id;
  check(session.ok && session.value.length===1 && uuidFormat.test(sessionId ?? ''),'Abre la jornada actual de Caja de QA.');
  const register = await request(
    `/rest/v1/pos_cash_registers?select=sales_session_id&closed_at=is.null&sales_session_id=eq.${sessionId}`,{ token:cash.token },
  );
  check(register.ok && register.value?.length===1,'Registra la base inicial de la jornada actual de Caja de QA.');
  for (const [schema,relation,column] of [
    ['zafiro_events','tokens','order_id'],['zafiro_events','orders','id'],['vault','decrypted_secrets','id'],
  ]) {
    const result = await request(`/rest/v1/${relation}?select=${column}&limit=0`,{ token:cash.token,schema });
    check(!result.ok && result.code==='PGRST106',diagnostic(`Esquema ${schema} excluido de la Data API`,result));
  }
  check(await read(door.token,'orders') === null,'Recepción pudo leer información restringida.');
  passed('PostgREST bloquea los esquemas privados y respeta el alcance de Recepción');

  async function verifyDenied(actor) {
    const permissions = await rpc(actor.token,'events_permissions');
    check(Array.isArray(permissions) && permissions.length===0 && await read(actor.token,'events',null)===null,
      'Un usuario autenticado sin permiso pudo acceder al módulo.');
  }
  let deniedCheck = 'Denegación a un usuario autenticado sin acceso al módulo';
  if (denied) {
    await verifyDenied(denied);
  } else {
    // Only change the explicit grant for the dedicated QA event. Preserve all other permissions.
    const email = door.email?.trim().toLowerCase();
    const { grants } = await read(admin.token,'permissions',null);
    const assignments = grants?.filter((grant) => grant.email.toLowerCase()===email);
    const qaEvents = new Set(records.filter((item) => item.title?.startsWith('[QA] ')).map((item) => item.id));
    check(email && assignments?.some((grant) => grant.event_id===eventId) &&
      assignments.every((grant) => grant.permission==='access' && qaEvents.has(grant.event_id)),
      'Para reutilizar Recepción, sus permisos deben estar limitados a eventos [QA] e incluir el evento del ensayo.');
    async function setTestAccess(granted) {
      const requestId = randomUUID();
      const payload = { action:'permission',email,permission:'access',granted };
      let result;
      try {
        result = await command(admin.token,payload,requestId);
      } catch {
        const previous = await rpc(admin.token,'events_operation',{ request_id:requestId });
        result = previous ?? await command(admin.token,payload,requestId);
      }
      check(result?.ok,`No se pudo ${granted ? 'restaurar' : 'retirar'} el permiso de Recepción para el evento [QA].`);
    }
    try {
      await setTestAccess(false);
      if (assignments.length===1) {
        await verifyDenied(door);
      } else {
        const [visible,lookup] = await Promise.all([read(door.token,'events',null),
          rpc(door.token,'events_access_lookup',{ selected_event:eventId,credential:'1',by_number:true })]);
        check(Array.isArray(visible) && !visible.some((item) => item.id===eventId) &&
          lookup?.ok===false && /no tiene acceso a este evento/i.test(lookup.message ?? ''),
        'Recepción pudo acceder al evento después de retirar su permiso acotado.');
        deniedCheck = 'Denegación a Recepción después de retirar su permiso para el evento del ensayo';
      }
    } finally {
      await setTestAccess(true);
      check((await rpc(door.token,'events_permissions'))?.includes('access'),
        'Revisa que Recepción conserve Controlar ingresos para el evento [QA].');
    }
  }
  passed(deniedCheck);

  const buyer = 'Ensayo QA '+randomUUID().slice(0,8);
  const saleId = randomUUID();
  process.stdout.write(`Ensayo sintético en QA · ${buyer} · solicitud ${saleId}\n`);
  const price = tariff[0].price;
  const sale = await command(cash.token,{ action:'sale',type_id:tariff[0].id,buyer,quantity:2,unit_price:price,amount:0,method:'cash' },saleId);
  check(sale?.ok && uuidFormat.test(sale.order_id ?? '') && sale.state?.paid===0 &&
    sale.state?.total===price*2,'La compra pendiente de dos entradas no quedó registrada. Revisa Historial por la solicitud indicada.');
  const purchase = { selected_event:eventId,purchase_id:sale.order_id };
  const lookup = (credential,by_number = false) =>
    rpc(door.token,'events_access_lookup',{ selected_event:eventId,credential,by_number });
  const first = await rpc(cash.token,'events_ticket',purchase);
  check(/^ZAF1\.[0-9a-f]{64}$/.test(first?.token ?? '') && first.quantity===2 &&
    (await rpc(cash.token,'events_ticket',purchase))?.token===first.token,'Emisión y reemisión de un único QR.');
  check(await rpc(door.token,'events_ticket',purchase) === null &&
    (await lookup(first.token))?.ok===false,'Recepción debe quedar sin permiso para emitir ni usar un QR impago.');
  const manual = await lookup(String(first.number),true);
  check(manual?.consultation?.number===first.number && !manual.proof && !manual.purchase,
    'La búsqueda por número debe quedar limitada a consulta.');
  const operation = { order_id:sale.order_id };
  const payment = { ...operation,action:'payment',amount:price*2,method:'cash',reference:buyer };
  check((await command(door.token,payment))?.ok===false,'Recepción pudo confirmar un pago.');
  const paymentId = randomUUID();
  const paid = await command(cash.token,payment,paymentId);
  check(paid?.ok && paid.state?.paid===price*2 &&
    (await command(cash.token,payment,paymentId))?.request_id===paymentId,'Pago confirmado y recuperado por el mismo identificador.');
  passed('Venta de dos entradas, reemisión del QR y confirmación idempotente del pago');

  const rotation = { ...operation,action:'rotate',reason:buyer };
  check((await command(cash.token,rotation))?.ok===false &&
    (await command(admin.token,rotation))?.ok===true,'Únicamente Admin puede regenerar este QR.');
  const ticket = await rpc(cash.token,'events_ticket',purchase);
  check(/^ZAF1\.[0-9a-f]{64}$/.test(ticket?.token ?? '') && ticket.token!==first.token &&
    (await lookup(first.token))?.ok===false,'La rotación debe invalidar el QR anterior.');
  check((await command(door.token,{ ...operation,action:'redeem',quantity:1 }))?.ok===false,
    'Recepción no puede autorizar solo con el número o el ID de la compra.');
  for (const left of [1,0]) {
    const scan = await lookup(ticket.token);
    check(scan?.ok && scan.proof && scan.purchase?.available===left+1,'El escaneo no devolvió el saldo esperado.');
    const data = { ...operation,action:'redeem',quantity:1,proof:scan.proof };
    const requestId = randomUUID();
    const admission = await command(door.token,data,requestId);
    const replay = await rpc(door.token,'events_operation',{ request_id:requestId });
    check(admission?.ok && admission.state?.available===left && replay?.state?.available===left &&
      (await command(door.token,data))?.ok===false,'El consumo, su recuperación o el límite de un escaneo no coinciden.');
  }
  const exhausted = await lookup(ticket.token);
  check(exhausted?.ok===false && exhausted.purchase?.available===0,'El tercer ingreso debe quedar rechazado.');
  const [settlements,movement] = await Promise.all([
    read(cash.token,'payments',eventId,{ order_id:sale.order_id }),
    request(`/rest/v1/pos_cash_movements?select=id,kind,amount&id=eq.${paymentId}`,{ token:cash.token }),
  ]);
  check(settlements?.length===1 && settlements[0].direction==='receipt' && settlements[0].id===paymentId &&
    movement.ok && movement.value?.length===1 && movement.value[0].kind==='event_receipt' &&
    Number(movement.value[0].amount)===price*2,'Debe existir un único recaudo para el pago de la prueba.');
  passed('Rotación, ingresos 1 + 1, rechazo del tercero y un solo movimiento de Caja');
}

main().catch((error) => {
  // Diagnostics above are selected messages and HTTP codes, never response data or credentials.
  process.stderr.write((error instanceof Error ? error.message : 'Falló el ensayo de QA.')+'\n');
  process.exitCode = 1;
});
