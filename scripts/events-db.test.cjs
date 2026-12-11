const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, execFile } = require('node:child_process');
const { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const net = require('node:net');

const pgBin = process.env.PGBIN || (process.platform === 'win32'
  ? 'C:/Program Files/PostgreSQL/15/bin' : '/usr/lib/postgresql/15/bin');
const executable = (name) => path.join(pgBin, process.platform === 'win32' ? name + '.exe' : name);
const quote = (value) => "'" + String(value).replaceAll("'", "''") + "'";
const json = (value) => quote(JSON.stringify(value)) + '::jsonb';
const identities = Object.fromEntries(['admin', 'cashier', 'door', 'door2', 'waiter', 'bar', 'kitchen'].map((name) => [name, randomUUID()]));
const login = (name = 'admin') => "set role authenticated; set request.jwt.claims=" +
  quote(JSON.stringify({ email: name + '@test.invalid', sub: identities[name] })) + ';';

test('Eventos y Reservas en PostgreSQL aislado', async (t) => {
  const tempRoot = realpathSync(tmpdir());
  const dir = realpathSync(mkdtempSync(path.join(tempRoot, 'zafiro-events-test-')));
  assert.equal(path.dirname(dir),tempRoot);
  assert.match(path.basename(dir),/^zafiro-events-test-/);
  const dataDir = path.join(dir, 'data');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('PG')));
  const opts = { env, encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] };
  const socket = net.createServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  const args = ['-X', '-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-Atq'];
  const sql = (input) => execFileSync(executable('psql'), args, { ...opts, input }).trim();
  const parallel = (input) => new Promise((resolve, reject) => {
    const child = execFile(executable('psql'), args, opts, (error, stdout, stderr) =>
      error ? reject(new Error(stderr || error.message)) : resolve(JSON.parse(stdout.trim())));
    child.stdin.end(input);
  });
  async function whileLocked(lock, perform) {
    const gate = execFile(executable('psql'),args,opts);
    const ready = new Promise((resolve,reject) => {
      gate.once('error',reject);
      gate.once('exit',(code) => reject(new Error('El bloqueador salió con código ' + code)));
      gate.stdout.on('data',(output) => { if (output.includes('gate_ready')) resolve(); });
    });
    gate.stdin.write(`begin; ${lock} select 'gate_ready';\n`);
    try {
      await ready;
      return await perform();
    } finally {
      gate.stdin.end('rollback;\n');
    }
  }
  async function concurrent(...inputs) {
    let jobs;
    await whileLocked('select pg_advisory_xact_lock(11302026,1);',async () => {
      jobs = Promise.allSettled(inputs.map(parallel));
      const deadline = Date.now() + 5000;
      let waiting;
      do {
        waiting = Number(sql("select count(*) from pg_locks where locktype='advisory' and classid=11302026 and objid=1 and not granted;"));
        if (waiting===inputs.length) break;
        await new Promise((resolve) => setTimeout(resolve,25));
      } while (Date.now()<deadline);
      assert.equal(waiting,inputs.length,'Todas las transacciones deben esperar simultáneamente el mismo bloqueo.');
    });
    return (await jobs).map((job) => {
      if (job.status==='rejected') throw job.reason;
      return job.value;
    });
  }
  const rpc = (payload, id = randomUUID()) => `select public.events_command('${id}',${json(payload)});`;
  const command = (payload, id, user) => JSON.parse(sql(login(user) + rpc(payload, id)));
  const succeeds = (payload, id, user) => {
    const result = command(payload, id, user);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result;
  };
  const read = (section, event, filters = {}, user) => JSON.parse(sql(login(user) +
    `select public.events_read(${quote(section)},${event ? quote(event) : 'null'},${json(filters)});`) || 'null');
  const ticket = (event, order, user) => JSON.parse(sql(login(user) +
    `select public.events_ticket('${event}','${order}');`) || 'null');
  const lookup = (event, value, manual = false, user = 'door') => JSON.parse(sql(login(user) +
    `select public.events_access_lookup('${event}',${quote(value)},${manual});`));
  const date = (minutes) => new Date(Date.now() + minutes * 60000).toISOString();
  let running = false;
  try {
    execFileSync(executable('initdb'), ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--locale=C'], opts);
    execFileSync(executable('pg_ctl'), ['-D', dataDir, '-l', path.join(dir, 'server.log'),
      '-o', `-h 127.0.0.1 -p ${port}`, '-w', 'start'], { ...opts, stdio: 'ignore' });
    running = true;
    sql(readFileSync('tests/cash-local-bootstrap.sql','utf8'));
    // Reproduce broad Supabase default grants on public objects, while testing real PostgreSQL RLS.
    sql(`create role service_role bypassrls;
      alter default privileges in schema public grant select,insert,update,delete on tables to anon,authenticated,service_role;
      alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;`);
    for (const file of ['supabase/schema.sql', 'supabase/pos-schema.sql']) {
      sql(readFileSync(file, 'utf8'));
    }
    sql("create function auth.uid() returns uuid language sql stable as $$select (auth.jwt()->>'sub')::uuid$$;");
    sql("create schema extensions; alter extension pgcrypto set schema extensions;");
    for (const file of readdirSync('supabase/migrations').filter((file) => file.endsWith('.sql') && !file.includes('preflight')).sort()) {
      try { sql(readFileSync('supabase/migrations/' + file, 'utf8')); }
      catch (error) { throw new Error(file + '\n' + String(error.stderr)); }
      if (file === '202611300001_events_reservations_schema.sql') {
        assert.equal(sql(`select count(*),
          bool_and(c.relrowsecurity),
          bool_or(has_table_privilege('anon',c.oid,'SELECT,INSERT,UPDATE,DELETE')
            or has_table_privilege('authenticated',c.oid,'SELECT,INSERT,UPDATE,DELETE'))
          from pg_class c where c.relnamespace='zafiro_events'::regnamespace and c.relkind='r';`),'12|t|f');
        assert.equal(sql(`select has_schema_privilege('anon','zafiro_events','USAGE'),
          has_schema_privilege('authenticated','zafiro_events','USAGE'),
          (select count(*) from pg_policies where schemaname='zafiro_events');`),'f|f|0');
      }
    }
    assert.match(sql(readFileSync('scripts/events-qa-preflight.sql','utf8')),/events_access_lookup/);
    // Check the report's SQL and local ACLs without claiming to test the hosted Vault extension.
    assert.equal(sql('begin; create schema vault; create table vault.secrets(id uuid); ' +
      'create view vault.decrypted_secrets as select id from vault.secrets; ' +
      readFileSync('scripts/events-qa-verify.sql','utf8') + ' rollback;'),'12|12|t|6|f|t');
    sql("insert into public.admin_users(email) values ('admin@test.invalid');" +
      "insert into public.staff_profiles(email,full_name) values ('cashier@test.invalid','Caja'),('door@test.invalid','Recepción')," +
      "('door2@test.invalid','Recepción dos'),('waiter@test.invalid','Mesero'),('bar@test.invalid','Bar'),('kitchen@test.invalid','Cocina');" +
      "insert into public.staff_role_assignments(email,role) values ('cashier@test.invalid','cashier'),('waiter@test.invalid','waiter')," +
      "('bar@test.invalid','bar'),('kitchen@test.invalid','kitchen');");

    const createEvent = (capacity, start = -40, end = 1400, tag = 'QA') => {
      const { event_id } = succeeds({ action: 'event_save', title: tag, starts_at: date(start), ends_at: date(end),
        access_from: date(start), access_until: date(end - 1), sales_from: date(-60), sales_until: date(end - 1),
        capacity, ticket_limit: capacity, hold_minutes: 15, modality: 'paid' });
      const transition = (status) => succeeds({ action: 'event_status', event_id, status,
        version: read('events').find((event) => event.id === event_id).version });
      transition('published');
      transition('sales_open');
      succeeds({ action: 'type_save', event_id, name: 'General', price: 25000 });
      const type_id = read('types', event_id)[0].id;
      return { event_id, transition, sale(quantity, amount = 0, buyer = 'Cliente QA') {
        return { action: 'sale', event_id, type_id, buyer, quantity, unit_price: 25000, amount, method: 'cash' };
      } };
    };
    const e = createEvent(30);
    const e2 = createEvent(2, -5, 1450, 'Otro evento');
    const grant = (name, permission, event_id) => succeeds({ action: 'permission', email: name + '@test.invalid',
      permission, event_id, granted: true });
    grant('door','access',e.event_id);
    grant('door2','access');
    const redeem = (check, quantity, event = e.event_id) => ({ action: 'redeem', event_id: event, order_id: check.purchase.id,
      proof: check.proof, quantity });
    let sale;
    let issued;
    let sid;

    await t.test('Creación atómica de evento y tarifa, cotización vigente y permisos', () => {
      const payload = { action:'event_create', title:'Evento con tarifa inicial', modality:'paid', capacity:20, ticket_limit:20,
        hold_minutes:30, starts_at:date(-5), ends_at:date(90), access_from:date(-35), access_until:date(90),
        sales_from:date(-60), sales_until:date(90) };
      const tariff = { name:'General', price:25000, presale_price:20000, presale_until:date(20) };
      assert.equal(command(payload).ok,false);
      assert.equal(command({ ...payload,initial_tariff:{ ...tariff,presale_price:26000 } }).ok,false);
      assert.equal(command({ ...payload,initial_tariff:tariff },undefined,'cashier').ok,false);
      assert.equal(read('events').some((event) => event.title===payload.title),false);
      const request = randomUUID();
      const valid = { ...payload,initial_tariff:tariff };
      const created = succeeds(valid,request);
      assert.deepEqual(succeeds(valid,request),created);
      const eventId = created.event_id;
      const [quoted] = read('types',eventId,{quote:true},'cashier');
      assert.equal(quoted.effective_price,20000);
      assert.equal(quoted.presale_active,true);
      assert.equal(read('events',null,{cards:true},'cashier').find((event) => event.id===eventId).offer.effective_price,20000);
      const limitedCard = read('events',null,{cards:true},'door').find((event) => event.id===e.event_id);
      assert.equal(limitedCard.sold,undefined);
      assert.equal(limitedCard.offer,undefined);
      assert.ok(Date.parse(quoted.quote_time)<Date.parse(quoted.presale_until));
      assert.equal(read('types',eventId).length,1);
      assert.equal(read('types',eventId)[0].effective_price,undefined);
      assert.equal(read('history',eventId,{ action:'event_create' })[0].after.initial_tariff.id,quoted.id);
      for (const status of ['published','sales_open']) {
        succeeds({ action:'event_status',event_id:eventId,status,version:read('events').find((event) => event.id===eventId).version });
      }
      const priceCheck = { action:'sale',event_id:eventId,type_id:quoted.id,buyer:'Compra en preventa',quantity:1,amount:0,method:'cash' };
      assert.equal(succeeds({ ...priceCheck,unit_price:quoted.effective_price },undefined,'cashier').state.total,20000);
      succeeds({ action:'type_save',event_id:eventId,type_id:quoted.id,...tariff,presale_until:date(-1) });
      assert.match(command({ ...priceCheck,unit_price:quoted.effective_price },undefined,'cashier').message,/tarifa cambió/);
      assert.equal(read('types',eventId,{quote:true},'cashier')[0].effective_price,25000);
      assert.equal(read('types',eventId,{quote:true},'cashier')[0].presale_active,false);
      const free = succeeds({ ...payload,title:'Evento libre',modality:'free',initial_tariff:{name:'General',price:0} });
      assert.equal(read('types',free.event_id)[0].price,0);
      const bookingOnly = succeeds({ ...payload,title:'Solo reservas',modality:'reservation',ticket_limit:0 });
      assert.deepEqual(read('types',bookingOnly.event_id),[]);
      const courtesy = succeeds({ ...payload,title:'Privado de cortesía',modality:'private',initial_tariff:{name:'Invitación',price:0,courtesy:true} });
      assert.equal(read('types',courtesy.event_id)[0].courtesy,true);
      const withoutTickets = succeeds({ ...payload,title:'Privado sin entradas',modality:'private',ticket_limit:0 });
      assert.deepEqual(read('types',withoutTickets.event_id),[]);
    });

    const bookingWithAdvance = { action:'reservation_create',client:'Reserva con anticipo al crear',starts_at:date(80),
      ends_at:date(140),people:2,agreed:30000,advance_mode:'pos_credit',amount:10000,method:'nequi',reference:'Ensayo' };
    const outside = createEvent(8, -40, 1400, 'Eventos sin jornada');
    const outsideId = randomUUID();
    const reportMonth = sql("select to_char(clock_timestamp() at time zone 'America/Bogota','YYYY-MM');");
    const financial = (section = 'outside_cash_activity', user = 'admin', event = outside.event_id, month = reportMonth) =>
      read(section,event,{ month },user);
    const cashCounts = () => sql('select (select count(*) from public.pos_sales_sessions),(select count(*) from public.pos_cash_movements);');
    await t.test('Recaudos y devoluciones electrónicas sin Caja mantienen fecha, saldo, permisos y QR', () => {
      const before = cashCounts();
      const purchase = succeeds(outside.sale(2),undefined,'cashier');
      const pass = ticket(outside.event_id,purchase.order_id,'cashier');
      const payment = { action:'payment',event_id:outside.event_id,order_id:purchase.order_id,amount:20000,method:'nequi' };
      assert.match(command(payment,undefined,'cashier').message,/referencia/);
      const dated = { ...payment,action:'record_dated_payment',payment_action:'payment',reference:'NEQUI-QA-1',occurred_at:date(-5) };
      assert.equal(command(dated,undefined,'door2').ok,false);
      assert.match(command({ ...dated,occurred_at:date(5) }).message,/futuro/);
      succeeds(dated,outsideId,'cashier');
      succeeds(dated,outsideId,'cashier');
      assert.match(lookup(outside.event_id,pass.token,false,'door2').message,/pago/);
      succeeds({ ...payment,method:'bank_transfer',amount:30000,reference:'BANCO-QA-1' },undefined,'cashier');
      const scan = lookup(outside.event_id,pass.token,false,'door2');
      assert.equal(succeeds(redeem(scan,1,outside.event_id),undefined,'door2').state.available,1);
      const refund = { action:'refund',event_id:outside.event_id,order_id:purchase.order_id,quantity:1,reason:'Ensayo sin jornada' };
      assert.match(command({ ...refund,method:'bank_transfer',reference:'DEV',occurred_at:date(-20) }).message,/saldo negativo/);
      succeeds({ ...refund,method:'bank_transfer',reference:'DEVO-QA-1' });
      assert.match(lookup(outside.event_id,pass.token,false,'door2').message,/agotado/);

      const booking = succeeds({ ...bookingWithAdvance,client:'Anticipo sin jornada',event_id:outside.event_id });
      const reservation = { reservation_id:booking.reservation_id };
      succeeds({ action:'reservation_refund',...reservation,amount:2000,method:'nequi',reason:'Ensayo',reference:'DEV-ANTICIPO' });
      assert.equal(read('reservations',outside.event_id).find((item) => item.id===booking.reservation_id).refunded,2000);
      assert.equal(before,cashCounts());

      const entry = read('payments',outside.event_id,{ order_id:purchase.order_id },'cashier').find((row) => row.id===outsideId);
      assert.equal(Date.parse(entry.occurred_at),Date.parse(dated.occurred_at));
      assert.equal(entry.registered_by,'cashier@test.invalid');
      assert.equal(entry.sales_session_id,null);
      assert.equal(entry.reference,dated.reference);
      const reconcile = { action:'settlement_reconcile',event_id:outside.event_id,order_id:purchase.order_id,
        settlement_id:outsideId,reference:'EXTRACTO-QA-1' };
      assert.equal(command(reconcile,undefined,'door2').ok,false);
      succeeds(reconcile,undefined,'cashier');
      assert.match(command(reconcile,undefined,'cashier').message,/conciliado/);
      assert.equal(read('payments',outside.event_id,{order_id:purchase.order_id})
        .find((row) => row.id===outsideId).reconciliation_reference,reconcile.reference);
      assert.equal(cashCounts(),before);
      assert.deepEqual(financial('outside_cash_activity','cashier').find((row) => row.method==='bank_transfer'),
        { method:'bank_transfer',received:30000,refunded:25000,linked:0 });
      const datedMonth = sql(`select to_char(${quote(dated.occurred_at)}::timestamptz at time zone 'America/Bogota','YYYY-MM');`);
      const nequi = financial('financial_activity','admin',outside.event_id,datedMonth).find((row) => row.method==='nequi');
      assert.deepEqual(nequi,{method:'nequi',received:datedMonth===reportMonth ? 30000 : 20000,
        refunded:datedMonth===reportMonth ? 2000 : 0,linked:0});
      assert.equal(financial('outside_cash_activity','door2'),null);
      assert.equal(financial('financial_activity','cashier'),null);
    });

    await t.test('Eliminar jornada conserva los $80.000, la compra, el evento y cada campo histórico', () => {
      const event = createEvent(6);
      const target = randomUUID();
      const other = randomUUID();
      const receipt = randomUUID();
      sql("alter table zafiro_events.orders alter column number restart with 13;");
      const purchase = succeeds(event.sale(4,80000),receipt,'cashier');
      const refund = randomUUID();
      // Include an electronic event movement without a receipt reference as permitted inside Caja.
      sql(login()+`reset role;
        insert into public.pos_sales_sessions(id,business_date,session_label,status,closed_at,opened_by_email)
          values('${target}','2026-12-04','QA #13','closed',now(),'admin@test.invalid'),
                ('${other}','2026-12-04','Otra jornada','closed',now(),'admin@test.invalid');
        insert into public.pos_orders(sales_session_id,opened_by_email,closed_at)
          select '${other}','QA',now() from generate_series(1,9);
        insert into public.pos_payments(order_id,sales_session_id,method,status,allocation_mode,amount_applied,created_by_email)
          select o.id,'${other}','cash','confirmed','amount',100,'QA' from
          (select id,row_number() over(order by id) as n from public.pos_orders where sales_session_id='${other}') o
          join generate_series(0,11) i on i%9+1=o.n;
        insert into public.pos_cash_registers(sales_session_id,opening_amount,opened_by,closed_at,closed_by,counted,expected,difference,components)
          values('${target}',1000,'QA',now(),'QA',81000,81000,0,'{}');
        update zafiro_events.settlements set sales_session_id='${target}' where id='${receipt}';
        insert into zafiro_events.settlements(id,order_id,direction,amount,method,sales_session_id)
          values('${refund}','${purchase.order_id}','refund',100,'card','${target}');
        insert into public.pos_cash_movements(id,event_settlement_id,sales_session_id,kind,concept,amount,expense_date,method,origin,created_by)
          values ('${receipt}','${receipt}','${target}','event_receipt','Pago de entradas #13',80000,current_date,'cash','register','QA'),
                 ('${refund}','${refund}','${target}','event_refund','Reembolso QA',100,current_date,'card','business','QA');`);
      const stable = () => sql(`select jsonb_build_array(
        (select to_jsonb(o) from zafiro_events.orders o where id='${purchase.order_id}'),
        (select to_jsonb(e) from zafiro_events.events e where id='${event.event_id}'),
        (select jsonb_agg(to_jsonb(m)-'origin'-'sales_session_id' order by id) from public.pos_cash_movements m where id in ('${receipt}','${refund}')),
        (select jsonb_agg(to_jsonb(s)-'detached_session_id'-'sales_session_id' order by id) from zafiro_events.settlements s where id in ('${receipt}','${refund}')),
        (select jsonb_agg(s order by id) from public.pos_sales_sessions s where id<>'${target}'),
        (select jsonb_agg(o order by id) from public.pos_orders o),
        (select jsonb_agg(p order by id) from public.pos_payments p));`);
      const before = stable();
      sql(login()+`select public.delete_pos_sales_session('${target}');`);
      assert.equal(stable(),before);
      assert.equal(sql(`select count(*) from public.pos_cash_movements m join zafiro_events.settlements s on m.event_settlement_id=s.id
        where s.detached_session_id='${target}' and s.sales_session_id is null and m.sales_session_id is null and m.origin='business';`),'2');
      assert.equal(sql(`select (select count(*) from public.pos_cash_registers where sales_session_id='${target}')
        +(select count(*) from public.pos_sales_sessions where id='${target}');`),'0');
    });

    await t.test('Compra individual, compra múltiple, reemisión, caja y rechazo de pagos incompletos', () => {
      const independentId = randomUUID();
      const counts = cashCounts();
      const independentEvent = createEvent(2);
      const independentSale = independentEvent.sale(1,25000);
      const independent = succeeds(independentSale,independentId,'cashier');
      assert.deepEqual(succeeds(independentSale,independentId,'cashier'),independent);
      succeeds({action:'refund', event_id:independentEvent.event_id, order_id:independent.order_id, quantity:1, method:'cash',reason:'QA'});
      assert.equal(sql(`select count(*) from zafiro_events.settlements where order_id='${independent.order_id}' and method='cash' and sales_session_id is null;`),'2');
      assert.equal(cashCounts(),counts);
      const opening = JSON.parse(sql(login('cashier') +
        `select public.pos_cash_open('${randomUUID()}', '{"action":"open","amount":0}');`));
      sid = opening.sales_session_id;
      assert.ok(sid);
      assert.equal(sql(`select sales_session_id is null and not exists(select 1 from public.pos_cash_movements where id='${outsideId}')
        from zafiro_events.settlements where id='${outsideId}';`),'t');
      const backdated = randomUUID();
      succeeds({ ...outside.sale(1,25000),action:'record_dated_payment',payment_action:'sale',method:'card',
        reference:'TARJETA-QA',occurred_at:date(-1440) },backdated,'cashier');
      assert.equal(sql(`select sales_session_id is null from zafiro_events.settlements where id='${backdated}';`),'t');
      const request = randomUUID();
      sale = succeeds(e.sale(4,100000),request,'cashier');
      assert.deepEqual(succeeds(e.sale(4,100000),request,'cashier'),sale);
      assert.equal(command(e.sale(3,75000),request,'cashier').ok,false);
      issued = ticket(e.event_id,sale.order_id,'cashier');
      assert.match(issued.token,/^ZAF1\.[0-9a-f]{64}$/);
      assert.equal(read('orders',e.event_id,{},'cashier').find((order) => order.id===sale.order_id).qr_active,true);
      assert.equal(ticket(e.event_id,sale.order_id).token,issued.token);
      assert.equal(sql(`select count(*) from zafiro_events.tokens where order_id='${sale.order_id}';`),'1');
      const single = succeeds(e.sale(1));
      const code = ticket(e.event_id,single.order_id).token;
      assert.match(lookup(e.event_id,code).message,/pago/);
      const payment = { action:'payment',event_id:e.event_id,order_id:single.order_id,amount:10000,method:'nequi' };
      succeeds(payment,undefined,'cashier');
      assert.match(lookup(e.event_id,code).message,/pago/);
      succeeds({ ...payment,amount:15000 },undefined,'cashier');
      assert.equal(lookup(e.event_id,code).ok,true);
      assert.equal(sql(`select public.pos_cash_components('${sid}')->>'cash';`),'100000.00');
      assert.equal(sql(`select count(*) from public.pos_cash_movements where id='${request}';`),'1');
      const tariff = read('types',e.event_id)[0];
      succeeds({ action:'type_save',event_id:e.event_id,type_id:tariff.id,name:tariff.name,price:27000 });
      assert.equal(read('orders',e.event_id).find((order) => order.id===sale.order_id).unit_price,25000);
      assert.match(command(e.sale(1)).message,/tarifa cambió/);
      succeeds({ action:'type_save',event_id:e.event_id,type_id:tariff.id,name:tariff.name,price:25000 });
    });

    await t.test('Alta de reserva y recaudo atómicos con destino y método explícitos', () => {
      const booking = bookingWithAdvance;
      grant('door2','reservations');
      assert.equal(command(booking,undefined,'door2').ok,false);
      succeeds({ action:'permission',email:'door2@test.invalid',permission:'reservations',granted:false });
      for (const missing of ['advance_mode','method']) {
        assert.match(command({ ...booking,[missing]:undefined }).message,/de pago y el destino del anticipo/);
      }
      assert.match(command({ ...booking,amount:30001 }).message,/supera el total/);
      assert.deepEqual(read('reservations',null,{search:booking.client}),[]);
      const request = randomUUID();
      const result = succeeds(booking,request);
      assert.deepEqual(succeeds(booking,request),result);
      assert.equal(result.state.paid,10000);
      assert.equal(result.state.advance_mode,'pos_credit');
      const settlements = read('payments',null,{reservation_id:result.reservation_id});
      assert.equal(settlements.length,1);
      assert.equal(settlements[0].id,request);
      assert.equal(settlements[0].method,'nequi');
      assert.equal(sql(`select count(*) from public.pos_cash_movements where id='${request}' and kind='event_receipt';`),'1');
      assert.equal(read('history',null,{action:'reservation_create'}).find((entry) => entry.id===request).after.paid,10000);
      const without = succeeds({ ...booking,client:'Reserva simple',amount:0,method:undefined,advance_mode:'reservation' });
      assert.equal(without.state.paid,0);
      assert.deepEqual(read('payments',null,{reservation_id:without.reservation_id}),[]);
    });

    await t.test('Validación, consumo parcial y recuperación idempotente tras perder la respuesta', () => {
      const check = lookup(e.event_id,issued.token);
      assert.equal(check.purchase.used,0);
      const manual = lookup(e.event_id,issued.number,true);
      assert.equal(manual.ok,true);
      assert.equal(manual.proof,undefined);
      assert.equal(manual.purchase,undefined);
      assert.equal(manual.consultation.number,issued.number);
      assert.equal(command({ action:'redeem',event_id:e.event_id,order_id:sale.order_id,quantity:1,proof:manual.proof },undefined,'door').ok,false);
      assert.equal(command(redeem(check,1),undefined,'door2').ok,false);
      assert.equal(command({ ...redeem(check,1),proof:'1000000000'+check.proof.slice(10) },undefined,'door').ok,false);
      assert.equal(lookup(e.event_id,'ZAF1.invalid').ok,false);
      assert.equal(lookup(e2.event_id,issued.token,false,'door2').ok,false);
      for (const quantity of [-1,0,0.5,5]) assert.equal(command(redeem(check,quantity),undefined,'door').ok,false);
      const id = randomUUID();
      assert.equal(sql(login('door') + `select public.events_operation('${id}');`),'');
      const first = succeeds(redeem(check,1),id,'door');
      assert.equal(first.state.available,3);
      assert.equal(read('orders',e.event_id,{status:'used',order_id:sale.order_id},'cashier').length,1);
      assert.equal(read('orders',e.event_id,{status:'pending',order_id:sale.order_id},'cashier').length,0);
      assert.deepEqual(JSON.parse(sql(login('door') + `select public.events_operation('${id}');`)),first);
      assert.deepEqual(succeeds(redeem(check,1),id,'door'),first);
      assert.equal(command(redeem(check,2),id,'door').ok,false);
      assert.match(command(redeem(check,1),undefined,'door').message,/escaneo ya se usó/);
      assert.equal(succeeds(redeem(lookup(e.event_id,issued.token),2),undefined,'door').state.available,1);
      assert.equal(succeeds(redeem(lookup(e.event_id,issued.token),1),undefined,'door').state.available,0);
      assert.match(lookup(e.event_id,issued.token).message,/agotado/);
      assert.equal(read('orders',e.event_id,{status:'exhausted',order_id:sale.order_id},'cashier').length,1);
      assert.equal(read('orders',e.event_id,{status:'paid',order_id:sale.order_id},'cashier').length,1);
      assert.equal(read('events',null,{cards:true},'cashier').find((event) => event.id===e.event_id).sold,read('report',e.event_id).sold);
      assert.match(command(redeem(check,1),undefined,'door').message,/agotado/);
    });

    await t.test('Rotación, revocación, alcance, correcciones, anulaciones y reembolsos', () => {
      const r = succeeds(e.sale(3,75000));
      const token = ticket(e.event_id,r.order_id).token;
      const check = lookup(e.event_id,token);
      const accessId = randomUUID();
      succeeds(redeem(check,1),accessId,'door');
      const order = { event_id:e.event_id,order_id:r.order_id,reason:'Corrección QA' };
      assert.equal(command({ ...order,action:'rotate' },undefined,'door').ok,false);
      assert.equal(command({ ...order,action:'void',method:'cash' }).ok,false);
      const oldProof = lookup(e.event_id,token);
      succeeds({ ...order,action:'rotate' });
      assert.equal(lookup(e.event_id,token).ok,false);
      assert.match(command(redeem(oldProof,1),undefined,'door').message,/QR cambió/);
      const replacement = ticket(e.event_id,r.order_id);
      assert.equal(lookup(e.event_id,replacement.token).purchase.used,1);
      assert.equal(command({ ...order,action:'refund',quantity:3,method:'cash' }).ok,false);
      const refundId = randomUUID();
      const refund = { ...order,action:'refund',quantity:1,method:'cash' };
      assert.equal(succeeds(refund,refundId).state.refunded,25000);
      assert.equal(succeeds(refund,refundId).state.refunded,25000);
      assert.equal(sql(`select count(*) from public.pos_cash_movements where id='${refundId}';`),'1');
      succeeds({ ...order,action:'correct',quantity:1,redemption_id:accessId });
      assert.equal(read('admissions',e.event_id,{ order_id:r.order_id })[0].correctable,0);
      assert.equal(command({ ...order,action:'correct',quantity:1,redemption_id:accessId }).ok,false);
      succeeds({ ...order,action:'revoke' });
      assert.match(lookup(e.event_id,replacement.token).message,/revocado/);
      succeeds({ ...order,action:'void',method:'cash' });
      assert.equal(lookup(e.event_id,replacement.number,true).consultation.payment_status,'voided');
      assert.equal(ticket(e.event_id,r.order_id),null);
      assert.equal(lookup(e2.event_id,'1',true,'door').ok,false);
    });

    await t.test('Ventas y últimos accesos concurrentes en conexiones independientes', async () => {
      const results = await concurrent(login('cashier')+rpc(e2.sale(2,50000,'Compra A')),
        login('cashier')+rpc(e2.sale(2,50000,'Compra B')));
      assert.equal(results.filter((r) => r.ok).length,1);
      const order = results.find((r) => r.ok);
      const pass = ticket(e2.event_id,order.order_id);
      const proofA = lookup(e2.event_id,pass.token,false,'door2');
      const proofB = lookup(e2.event_id,pass.token,false,'admin');
      const access = await concurrent(login('door2')+rpc(redeem(proofA,2,e2.event_id)),
        login('admin')+rpc(redeem(proofB,2,e2.event_id)));
      assert.equal(access.filter((r) => r.ok).length,1);
      assert.equal(lookup(e2.event_id,pass.token,false,'door2').purchase.used,2);
      const last = succeeds(e.sale(1,25000));
      const lastPass = ticket(e.event_id,last.order_id);
      const race = await concurrent(...['door','door2'].map((name) => {
        const check = lookup(e.event_id,lastPass.token,false,name);
        return login(name)+rpc(redeem(check,1));
      }));
      assert.equal(race.filter((r) => r.ok).length,1);
    });

    await t.test('Reservas concurrentes, anticipo, crédito en cuenta y aislamiento de Mesero', async () => {
      const table = randomUUID();
      const account = randomUUID();
      sql(`insert into public.pos_tables(id,code,name,type,zone,assigned_staff_email) values('${table}','QA','Mesa QA','fixed','salon','waiter@test.invalid');`);
      const reservation = { action:'reservation_save',client:'Cliente de reserva',phone:'000000',starts_at:date(-1),ends_at:date(60),
        people:3,table_ids:[table],agreed:80000,advance_mode:'pos_credit' };
      const overlaps = await concurrent(login()+rpc(reservation),login()+rpc({ ...reservation, client:'Otra reserva' }));
      assert.equal(overlaps.filter((r) => r.ok).length,1);
      const { reservation_id } = overlaps.find((r) => r.ok);
      assert.throws(() => sql(login('cashier')+`update public.pos_tables set status='inactive' where id='${table}';`), /reserva activa/);
      grant('waiter','view_reservations');
      assert.equal(read('reservations',null,{},'waiter').length,1);
      assert.equal(read('reservations',null,{},'waiter')[0].phone,undefined);
      const snapshot = read('reservations').find((r) => r.id===reservation_id);
      const availability = { starts_at:reservation.starts_at,ends_at:reservation.ends_at };
      assert.equal(read('tables',null,availability).find((item) => item.id===table).available,false);
      assert.equal(read('tables',null,{ ...availability,reservation_id }).find((item) => item.id===table).available,true);
      assert.equal(read('tables',null,availability,'waiter'),null);
      succeeds({ action:'reservation_status',reservation_id,version:snapshot.version,status:'confirmed' });
      const day = new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Bogota',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(snapshot.starts_at));
      assert.equal(read('reservations',null,{date:day,status:'confirmed'},'waiter')[0].id,reservation_id);
      assert.equal(read('reservations',null,{date:day,status:'pending'},'waiter').length,0);
      const advance = randomUUID();
      const deposit = { action:'reservation_payment',reservation_id,amount:40000,method:'bank_transfer' };
      succeeds(deposit,advance);
      succeeds(deposit,advance);
      sql(`insert into public.pos_orders(id,table_id,sales_session_id,opened_by_email) values('${account}','${table}','${sid}','admin@test.invalid');
        insert into public.pos_order_items(order_id,product_name,product_slug,prep_area,quantity,unit_price,total_price,created_by_email)
        values('${account}','QA','qa','bar',1,40000,40000,'admin@test.invalid');
        update public.pos_order_items set operational_status='delivered' where order_id='${account}';`);
      assert.throws(() => sql(login('cashier')+`insert into public.pos_payments
        (id,order_id,sales_session_id,method,status,allocation_mode,amount_applied,created_by_email,reservation_credit_id)
        values('${advance}','${account}','${sid}','other','confirmed','amount',40000,'cashier@test.invalid','${advance}');`),
        /no corresponde a un anticipo/);
      const credit = randomUUID();
      const apply = { action:'reservation_credit',reservation_id,account_id:account,amount:40000 };
      succeeds(apply,credit);
      succeeds(apply,credit);
      assert.equal(command(apply).ok,false);
      assert.equal(sql(`select count(*) from public.pos_cash_movements where id in ('${advance}','${credit}');`),'1');
      assert.equal(sql(`select amount_applied from public.pos_payments where id='${credit}';`),'40000');
      assert.equal(sql(`select closed_at is not null from public.pos_orders where id='${account}';`),'t');
      assert.equal(sql(`select public.pos_cash_sales_summary('${sid}')->>'totalCollected';`),'0');
      assert.equal(sql(`select public.pos_cash_sales_summary('${sid}')->>'pendingBalance';`),'0');
      assert.throws(() => sql(login() + `update public.pos_order_items set financial_status='cancelled' where order_id='${account}';`), /anticipo de reserva/);
    });

    await t.test('Caja ocupada por otra transacción: rechazo recuperable sin venta ni recaudo parcial', async () => {
      const count = () => sql(`select count(*) from zafiro_events.orders where event_id='${e.event_id}';`);
      const before = count();
      const id = randomUUID();
      const pending = e.sale(1,25000,'Colisión QA');
      await whileLocked(`select id from public.pos_sales_sessions where id='${sid}' for no key update;`,async () => {
        const result = await parallel("set statement_timeout='3s';"+login('cashier')+rpc(pending,id));
        assert.match(result.message,/está usando Caja/);
      });
      assert.equal(count(),before);
      assert.equal(sql(`select count(*) from public.pos_cash_movements where id='${id}';`),'0');
      assert.equal(command(pending,id,'cashier').ok,false);
    });

    await t.test('RLS, auditoría inmutable, vencimiento, franja pasada la medianoche y corte de Caja', () => {
      assert.throws(() => sql("set role anon; select public.events_permissions();"), /permission denied/);
      assert.throws(() => sql("set role service_role; select public.events_permissions();"), /permission denied/);
      assert.throws(() => sql(login('door')+"select * from zafiro_events.tokens;"), /permission denied/);
      assert.throws(() => sql(login('cashier')+"update zafiro_events.orders set used=0;"), /permission denied/);
      assert.throws(() => sql(login('cashier')+"update zafiro_events.orders set paid=total,quantity=9;"), /permission denied/);
      assert.throws(() => sql(login('cashier')+"update zafiro_events.ticket_types set price=0;"), /permission denied/);
      assert.throws(() => sql(login('cashier')+"update zafiro_events.tokens set revoked_at=null;"), /permission denied/);
      assert.throws(() => sql(login('door')+"delete from zafiro_events.redemptions;"), /permission denied/);
      assert.throws(() => sql(login()+"delete from zafiro_events.operations;"), /permission denied/);
      assert.throws(() => sql(login()+"update zafiro_events.operations set requested=0;"), /permission denied/);
      assert.equal(read('orders',e.event_id,{},'door'),null);
      assert.equal(read('report',e.event_id,{},'door'),null);
      assert.equal(ticket(e.event_id,sale.order_id,'door'),null);
      const scopedAccess = { action:'permission',event_id:e.event_id,email:'door@test.invalid',permission:'access' };
      succeeds({ ...scopedAccess,granted:false });
      try {
        assert.deepEqual(JSON.parse(sql(login('door')+'select to_json(public.events_permissions());')),[]);
        assert.equal(read('events',null,{},'door'),null);
        assert.equal(lookup(e.event_id,issued.token).ok,false);
      } finally {
        succeeds({ ...scopedAccess,granted:true });
      }
      assert.deepEqual(read('events',null,{},'door').map((event) => event.id),[e.event_id]);
      const otherScope = { ...scopedAccess,event_id:e2.event_id };
      succeeds({ ...otherScope,granted:true });
      succeeds({ ...scopedAccess,granted:false });
      try {
        assert.deepEqual(read('events',null,{},'door').map((event) => event.id),[e2.event_id]);
        assert.match(lookup(e.event_id,issued.token).message,/no tiene acceso a este evento/);
      } finally {
        succeeds({ ...scopedAccess,granted:true });
        succeeds({ ...otherScope,granted:false });
      }
      assert.equal(command({ action:'payment',event_id:e.event_id,order_id:sale.order_id,amount:1,method:'cash' },undefined,'door').ok,false);
      assert.equal(command({ ...e.sale(1),unit_price:1 },undefined,'cashier').ok,false);
      assert.equal(command({ ...e.sale(1),discount:25000 },undefined,'cashier').ok,false);
      assert.equal(command(e.sale(1),undefined,'bar').ok,false);
      assert.equal(command(e.sale(1),undefined,'kitchen').ok,false);
      const expired = succeeds(e.sale(1));
      sql(`update zafiro_events.orders set expires_at=now()-interval '1 second' where id='${expired.order_id}';`);
      assert.equal(command({ action:'payment',event_id:e.event_id,order_id:expired.order_id,amount:25000,method:'cash' }).ok,false);
      assert.equal(read('orders',e.event_id).find((order) => order.id===expired.order_id).status,'expired');
      const future = createEvent(1,90,1800,'Fuera de ventana');
      const outside = succeeds(future.sale(1,25000));
      assert.match(lookup(future.event_id,ticket(future.event_id,outside.order_id).token,false,'door2').message,/ventana/);
      assert.equal(sql("select public.pos_sales_business_date('2026-12-05T05:59:00-05'),public.pos_sales_business_date('2026-12-05T06:00:00-05');"),
        '2026-12-04|2026-12-05');
      const bogotaClock = new Date(Date.now() - 5*3600000);
      const minutesSinceMidnight = bogotaClock.getUTCHours()*60 + bogotaClock.getUTCMinutes();
      const crossing = createEvent(1,-minutesSinceMidnight-6,90,'Cruza medianoche Bogotá');
      const closing = succeeds(crossing.sale(1,25000));
      assert.equal(lookup(crossing.event_id,ticket(crossing.event_id,closing.order_id).token,false,'door2').ok,true);
      const report = read('report',crossing.event_id);
      assert.equal(report.collected,25000);
      assert.equal(report.available_for_sale,0);
      assert.ok(read('history',e.event_id,{action:'lookup_denied'}).length);
      assert.equal(sql(`select count(*) from zafiro_events.operations where response::text like '%${issued.token}%';`),'0');
      assert.equal(sql('select count(*) from zafiro_events.orders o where o.used<>(select coalesce(sum(delta),0) from zafiro_events.redemptions where order_id=o.id);'),'0');
    });

    await t.test('Dos entradas, pago confirmado y conciliación controlada de un aporte reversible', () => {
      const original = randomUUID();
      const date = sql('select public.pos_sales_business_date();');
      const cash = (payload, id = randomUUID(), actor = 'admin') => JSON.parse(sql(login(actor)+
        `select public.pos_cash_command('${id}',${json(payload)});`));
      const expected = () => Number(sql(`select (c->>'cash')::numeric+(c->>'contributions')::numeric
        from public.pos_cash_components('${sid}') c;`));
      const start = expected();
      cash({ action:'movement',session:sid,kind:'contribution',origin:'register',method:'cash',amount:50000,
        date,concept:'Recaudo previo del escenario QA' },original,'cashier');
      const order = succeeds(e.sale(2,0,'Conciliación QA'),undefined,'cashier');
      const pass = ticket(e.event_id,order.order_id,'cashier');
      assert.match(lookup(e.event_id,pass.token).message,/pago/);
      assert.equal(expected(),start+50000);
      cash({ action:'void',movement:original,reason:'Reclasificación auditada del mismo recaudo comprobado QA' });
      const paymentId = randomUUID();
      const payment = { action:'payment',event_id:e.event_id,order_id:order.order_id,amount:50000,method:'cash',reference:original };
      succeeds(payment,paymentId,'cashier');
      succeeds(payment,paymentId,'cashier');
      assert.throws(() => cash({ action:'void',movement:paymentId,reason:'Intento directo QA' }), /corrige desde Eventos y Reservas/);
      assert.equal(command(payment,undefined,'cashier').ok,false);
      assert.equal(expected(),start+50000);
      assert.equal(sql(`select count(*) from public.pos_cash_movements
        where id in ('${original}','${paymentId}') and voided_at is null;`),'1');
      assert.equal(succeeds(redeem(lookup(e.event_id,pass.token),1),undefined,'door').state.available,1);
      assert.equal(succeeds(redeem(lookup(e.event_id,pass.token),1),undefined,'door').state.available,0);
      assert.match(lookup(e.event_id,pass.token).message,/agotado/);
      assert.equal(expected(),start+50000);
    });

    await t.test('El arqueo incluye el módulo y su cierre conserva las entradas pagadas', () => {
      const contribution = randomUUID();
      sql(login('cashier')+`select public.pos_cash_command('${contribution}',${json({action:'movement',session:sid,
        kind:'contribution',origin:'register',method:'cash',amount:25000,date:sql('select public.pos_sales_business_date();'),
        concept:'Aporte QA para vincular después de arquear'})});`);
      const access = succeeds(e.sale(1,25000));
      const pass = ticket(e.event_id,access.order_id);
      const before = lookup(e.event_id,pass.token);
      assert.equal(before.ok,true);
      const expected = Number(sql(`select (c->>'cash')::numeric+(c->>'contributions')::numeric from public.pos_cash_components('${sid}') c;`));
      const close = `select public.pos_cash_command('${randomUUID()}',${json({ action:'close',session:sid,amount:expected,expected })});`;
      const snapshot = JSON.parse(sql(login('cashier')+close));
      assert.equal(snapshot.expected,expected);
      assert.equal(snapshot.components.reservation_receipts,40000 + bookingWithAdvance.amount);
      assert.equal(snapshot.components.reservation_credits,40000);
      assert.equal(succeeds(redeem(before,1),undefined,'door').state.authorized,1);
      assert.equal(Number(sql(`select count(*) from public.pos_cash_movements where sales_session_id='${sid}' and kind='event_receipt' and amount=25000;`))>=2,true);
      const frozen = () => sql(`select to_jsonb(c) from public.pos_cash_registers c where c.sales_session_id='${sid}';`);
      const closed = frozen();
      const counts = cashCounts();
      const pending = succeeds(outside.sale(1));
      const link = { action:'payment_link',event_id:outside.event_id,order_id:pending.order_id,source_cash_movement_id:contribution,amount:25000,reason:'Ingreso anterior verificado QA' };
      assert.equal(command(link,undefined,'cashier').ok,false);
      assert.match(command({...link,amount:23000}).message,/mismo importe/);
      const linkId = randomUUID();
      succeeds(link,linkId);
      succeeds(link,linkId);
      const another = succeeds(outside.sale(1));
      assert.match(command({...link,order_id:another.order_id}).message,/ya está vinculado/);
      const afterClose = succeeds({...link,action:'payment',method:'bank_transfer',reference:'BANCO-QA-CIERRE',order_id:another.order_id});
      assert.equal(afterClose.state.paid,25000);
      assert.equal(cashCounts(),counts);
      assert.equal(frozen(),closed);
      assert.deepEqual(financial('financial_activity').find((row) => row.method==='cash'),
        {method:'cash',received:0,refunded:0,linked:25000});
    });

    await t.test('Duplicación atómica en borrador con tarifas y permisos intactos', () => {
      const source = read('events').find((item) => item.id===e.event_id);
      const sourceOrders = read('orders',e.event_id);
      const tariffs = [
        { name:'General',price:27000,presale_price:21000,presale_until:date(20),active:true,courtesy:false },
        { name:'Invitados',price:0,active:false,courtesy:true },
      ];
      const copy = {
        action:'event_duplicate',source_event_id:source.id,title:'Copia con tarifas',
        modality:source.modality,capacity:source.capacity,ticket_limit:source.ticket_limit,hold_minutes:source.hold_minutes,
        starts_at:source.starts_at,ends_at:source.ends_at,access_from:source.access_from,access_until:source.access_until,
        sales_from:source.sales_from,sales_until:source.sales_until,description:'Descripción de la copia',tariffs,
        status:'sales_open',
      };
      assert.equal(command(copy,undefined,'cashier').ok,false);
      assert.equal(command({...copy,event_id:e.event_id}).ok,false);
      const invalid = { ...copy,title:'Copia inválida',tariffs:[tariffs[0],{ ...tariffs[1],price:2000 }] };
      const totalTypes = sql('select count(*) from zafiro_events.ticket_types;');
      assert.equal(command(invalid).ok,false);
      assert.equal(sql('select count(*) from zafiro_events.ticket_types;'),totalTypes);
      assert.equal(read('events').some((item) => item.title===invalid.title),false);
      const request = randomUUID();
      const duplicate = succeeds(copy,request);
      assert.deepEqual(succeeds(copy,request),duplicate);
      assert.notEqual(duplicate.event_id,source.id);
      const copied = read('events').find((item) => item.id===duplicate.event_id);
      assert.equal(copied.status,'draft');
      assert.equal(copied.description,copy.description);
      assert.equal(copied.ticket_limit,source.ticket_limit);
      const copiedTypes = read('types',duplicate.event_id);
      assert.equal(copiedTypes.find((item) => item.name==='General').presale_price,21000);
      assert.equal(copiedTypes.find((item) => item.name==='Invitados').active,false);
      assert.equal(copiedTypes.find((item) => item.name==='Invitados').courtesy,true);
      for (const table of ['orders','reservations','permissions']) {
        assert.equal(sql(`select count(*) from zafiro_events.${table} where event_id='${duplicate.event_id}';`),'0');
      }
      const history = read('history',duplicate.event_id);
      assert.equal(history.length,1);
      assert.equal(history[0].action,'event_duplicate');
      assert.equal(history[0].after.source_event_id,source.id);
      assert.deepEqual(read('orders',source.id),sourceOrders);
    });
  } finally {
    if (running) execFileSync(executable('pg_ctl'), ['-D', dataDir, '-m', 'fast', '-w', 'stop'], opts);
    rmSync(dir, { recursive:true, force:true });
  }
});
