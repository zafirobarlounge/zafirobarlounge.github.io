// Creates a disposable PostgreSQL cluster and never accepts a remote database URL.
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');

const bin = process.env.PGBIN || (process.platform === 'win32' ? 'C:/Program Files/PostgreSQL/15/bin' : '/usr/lib/postgresql/15/bin');
const executable = (name) => path.join(bin, name + (process.platform === 'win32' ? '.exe' : ''));
const dir = mkdtempSync(path.join(tmpdir(), 'zafiro-table-delete-test-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('PG')));
const options = { encoding: 'utf8', windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] };
const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
const login = (email = 'waiter@test.invalid') => `set role authenticated; set request.jwt.claims=${quote(JSON.stringify({ email }))};`;

test('safe inactive POS table deletion preserves closed financial history', async (t) => {
  const portServer = net.createServer();
  await new Promise((resolve) => portServer.listen(0, '127.0.0.1', resolve));
  const port = portServer.address().port;
  await new Promise((resolve) => portServer.close(resolve));

  const args = ['-X', '-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-Atq'];
  const sql = (input) => execFileSync(executable('psql'), args, { ...options, input }).trim();
  const fails = (input, message) => assert.throws(
    () => sql(input),
    (error) => String(error.stderr).includes(message),
  );

  execFileSync(executable('initdb'), ['-D', path.join(dir, 'data'), '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--locale=C'], options);
  execFileSync(
    executable('pg_ctl'),
    ['-D', path.join(dir, 'data'), '-l', path.join(dir, 'server.log'), '-o', `-h 127.0.0.1 -p ${port}`, '-w', 'start'],
    { ...options, stdio: 'ignore' },
  );

  const ids = {
    table: randomUUID(),
    order: randomUUID(),
    item: randomUUID(),
    payment: randomUUID(),
    session: randomUUID(),
    movement: randomUUID(),
    audit: randomUUID(),
    log: randomUUID(),
    reservation: randomUUID(),
    available: randomUUID(),
    occupied: randomUUID(),
    active: randomUUID(),
    openOrderTable: randomUUID(),
    openOrder: randomUUID(),
    nested: randomUUID(),
  };

  try {
    for (const file of ['tests/cash-local-bootstrap.sql', 'supabase/schema.sql', 'supabase/pos-schema.sql']) {
      sql(readFileSync(file, 'utf8'));
    }
    sql(readFileSync('supabase/migrations/202609270001_cash_management.sql', 'utf8'));
    sql(`
      insert into public.staff_profiles(email,full_name) values ('waiter@test.invalid','Waiter');
      insert into public.staff_role_assignments(email,role) values ('waiter@test.invalid','waiter');
      insert into public.pos_sales_sessions(id,session_label,business_date,status,opened_by_email)
        values('${ids.session}','Closed history','2026-12-01','open','waiter@test.invalid');
      insert into public.pos_tables(id,code,name,type,zone,status,notes,updated_at)
        values('${ids.table}','M - 05','Mesa 5','fixed','salon','inactive','Historical table','2026-12-01T00:00:00Z');
      insert into public.pos_orders(id,table_id,table_code_snapshot,table_name_snapshot,sales_session_id,financial_status,opened_by_email,closed_at,notes,updated_at)
        values('${ids.order}','${ids.table}','M - 05','Mesa 5','${ids.session}','paid_total','waiter@test.invalid',now(),'Original order','2026-12-01T01:00:00Z');
      insert into public.pos_order_items(id,order_id,product_name,product_slug,prep_area,quantity,unit_price,total_price,created_by_email,operational_status,financial_status)
        values('${ids.item}','${ids.order}','Test product','test-product','bar',2,15000,30000,'waiter@test.invalid','delivered','paid_total');
      insert into public.pos_payments(id,order_id,sales_session_id,method,status,allocation_mode,amount_applied,amount_received,change_due,created_by_email,confirmed_at,confirmed_by_email)
        values('${ids.payment}','${ids.order}','${ids.session}','cash','confirmed','total',30000,30000,0,'waiter@test.invalid',now(),'waiter@test.invalid');
      insert into public.pos_order_status_logs(id,table_id,order_id,order_item_id,event_type,actor_email,notes)
        values('${ids.log}','${ids.table}','${ids.order}','${ids.item}','order_closed','waiter@test.invalid','Keep log');
      insert into public.pos_cash_registers(sales_session_id,opening_amount,opened_by,closed_at,closed_by,counted,expected,difference,components)
        values('${ids.session}',0,'waiter@test.invalid',now(),'waiter@test.invalid',30000,30000,0,'{"cash":30000}');
      update public.pos_sales_sessions set status='closed',closed_at=now(),closed_by_email='waiter@test.invalid' where id='${ids.session}';
      insert into public.pos_cash_movements(id,sales_session_id,kind,concept,category,amount,expense_date,method,origin,created_by)
        values('${ids.movement}','${ids.session}','expense','Historical expense','supplies',1000,'2026-12-01','cash','register','waiter@test.invalid');
      insert into public.pos_cash_audit(request_id,actor,payload,result)
        values('${ids.audit}','waiter@test.invalid','{"action":"close"}','{"ok":true}');

      create schema zafiro_events;
      create table zafiro_events.reservation_tables(
        id uuid primary key,
        table_id uuid references public.pos_tables(id) on delete set null,
        table_name text not null
      );
      insert into zafiro_events.reservation_tables(id,table_id,table_name)
        values('${ids.reservation}','${ids.table}','Mesa 5');
    `);

    sql(readFileSync('supabase/migrations/202612040007_safe_pos_table_deletion.sql', 'utf8'));
    sql(readFileSync('supabase/migrations/202612100001_delete_reconciled_sales_session.sql', 'utf8'));
    sql(readFileSync('supabase/migrations/202612110001_fix_pos_updated_at.sql', 'utf8'));

    await t.test('el mesero puede ocupar la mesa y agregar el primer producto al borrador', () => {
      const table = randomUUID();
      const order = randomUUID();
      const actor = 'waiter@test.invalid';
      assert.equal(sql(login(actor) + `
        insert into public.pos_tables(id,code,name,type,zone,updated_at)
          values('${table}','DRAFT','Mesa borrador','fixed','salon','2000-01-01');
        insert into public.pos_orders(id,table_id,opened_by_email) values('${order}','${table}','${actor}');
        update public.pos_tables set active_order_id='${order}', assigned_staff_email='${actor}', status='occupied' where id='${table}';
        insert into public.pos_order_items(order_id,product_name,product_slug,prep_area,quantity,unit_price,total_price,created_by_email)
          values('${order}','Agua','agua','bar',1,1000,1000,'${actor}');
        select t.status, t.updated_at>'2000-01-01', i.operational_status from public.pos_tables t
          join public.pos_order_items i on i.order_id=t.active_order_id where t.id='${table}';
      `), 'occupied|t|draft');
    });

    const financialSnapshot = sql(`select jsonb_build_object(
      'order',(select to_jsonb(o)-'table_id' from public.pos_orders o where id='${ids.order}'),
      'items',(select jsonb_agg(to_jsonb(i) order by i.id) from public.pos_order_items i where order_id='${ids.order}'),
      'payments',(select jsonb_agg(to_jsonb(p) order by p.id) from public.pos_payments p where order_id='${ids.order}'),
      'session',(select to_jsonb(s) from public.pos_sales_sessions s where id='${ids.session}'),
      'register',(select to_jsonb(c) from public.pos_cash_registers c where sales_session_id='${ids.session}'),
      'movements',(select jsonb_agg(to_jsonb(m) order by m.id) from public.pos_cash_movements m where sales_session_id='${ids.session}'),
      'audit',(select to_jsonb(a) from public.pos_cash_audit a where request_id='${ids.audit}'),
      'log',(select to_jsonb(l)-'table_id' from public.pos_order_status_logs l where id='${ids.log}'),
      'reservation',(select to_jsonb(r)-'table_id' from zafiro_events.reservation_tables r where id='${ids.reservation}')
    );`);
    const tableSnapshot = sql(`select to_jsonb(t) from public.pos_tables t where id='${ids.table}';`);

    await t.test('database rejects non-inactive, occupied and active-account tables', () => {
      sql(`
        insert into public.pos_tables(id,code,name,type,zone,status) values
          ('${ids.available}','AVAILABLE','Available','fixed','salon','available'),
          ('${ids.occupied}','OCCUPIED','Occupied','fixed','salon','occupied'),
          ('${ids.active}','ACTIVE','Active','fixed','salon','inactive'),
          ('${ids.openOrderTable}','OPEN-ORDER','Open order','fixed','salon','inactive');
        update public.pos_tables set active_order_id='${ids.order}' where id='${ids.active}';
        insert into public.pos_orders(id,table_id,financial_status,opened_by_email)
          values('${ids.openOrder}','${ids.openOrderTable}','pending_payment','waiter@test.invalid');
      `);
      fails(login() + `delete from public.pos_tables where id='${ids.available}';`, 'mesa inactiva');
      fails(login() + `delete from public.pos_tables where id='${ids.occupied}';`, 'mesa ocupada');
      fails(login() + `delete from public.pos_tables where id='${ids.active}';`, 'cuenta activa');
      fails(login() + `delete from public.pos_tables where id='${ids.openOrderTable}';`, 'cuenta activa');
    });

    await t.test('manual and nested updates cannot impersonate the FK unlink', () => {
      fails(
        `begin; select set_config('zafiro.deleting_pos_table_ids','{"${ids.table}":true}',true); update public.pos_orders set table_id=null where id='${ids.order}'; rollback;`,
        'Caja cerrada',
      );

      sql(`
        insert into public.pos_tables(id,code,name,type,zone,status) values('${ids.nested}','NESTED','Nested','fixed','salon','inactive');
        create function public.qa_nested_order_update() returns trigger language plpgsql as $$
        begin
          update public.pos_orders set notes='nested bypass' where id='${ids.order}';
          return old;
        end $$;
        create trigger qa_nested_order_update after delete on public.pos_tables
          for each row execute function public.qa_nested_order_update();
      `);
      fails(login() + `delete from public.pos_tables where id='${ids.nested}';`, 'Caja cerrada');
      assert.equal(sql(`select count(*) from public.pos_tables where id='${ids.nested}';`), '1');
      assert.equal(sql(`select notes from public.pos_orders where id='${ids.order}';`), 'Original order');
      sql('drop trigger qa_nested_order_update on public.pos_tables; drop function public.qa_nested_order_update();');
    });

    await t.test('inactive table deletion keeps all historical and financial data', () => {
      assert.equal(sql(login() + `delete from public.pos_tables where id='${ids.table}' returning id;`), ids.table);
      assert.equal(sql(`select count(*) from public.pos_tables where id='${ids.table}';`), '0');
      assert.equal(sql(`select table_id is null from public.pos_orders where id='${ids.order}';`), 't');
      assert.equal(sql(`select table_code_snapshot||'|'||table_name_snapshot from public.pos_orders where id='${ids.order}';`), 'M - 05|Mesa 5');
      assert.equal(sql(`select table_id is null from public.pos_order_status_logs where id='${ids.log}';`), 't');
      assert.equal(sql(`select table_id is null from zafiro_events.reservation_tables where id='${ids.reservation}';`), 't');

      const after = sql(`select jsonb_build_object(
        'order',(select to_jsonb(o)-'table_id' from public.pos_orders o where id='${ids.order}'),
        'items',(select jsonb_agg(to_jsonb(i) order by i.id) from public.pos_order_items i where order_id='${ids.order}'),
        'payments',(select jsonb_agg(to_jsonb(p) order by p.id) from public.pos_payments p where order_id='${ids.order}'),
        'session',(select to_jsonb(s) from public.pos_sales_sessions s where id='${ids.session}'),
        'register',(select to_jsonb(c) from public.pos_cash_registers c where sales_session_id='${ids.session}'),
        'movements',(select jsonb_agg(to_jsonb(m) order by m.id) from public.pos_cash_movements m where sales_session_id='${ids.session}'),
        'audit',(select to_jsonb(a) from public.pos_cash_audit a where request_id='${ids.audit}'),
        'log',(select to_jsonb(l)-'table_id' from public.pos_order_status_logs l where id='${ids.log}'),
        'reservation',(select to_jsonb(r)-'table_id' from zafiro_events.reservation_tables r where id='${ids.reservation}')
      );`);
      assert.equal(after, financialSnapshot);
      assert.equal(
        sql(`select row_data from public.pos_deleted_records_archive where source_table='pos_tables' and source_id='${ids.table}' order by archived_at desc limit 1;`),
        tableSnapshot,
      );
    });

    await t.test('closed-cash protections remain active after deletion', () => {
      for (const statement of [
        `update public.pos_orders set notes='forbidden' where id='${ids.order}'`,
        `update public.pos_order_items set quantity=99 where id='${ids.item}'`,
        `update public.pos_payments set amount_applied=1 where id='${ids.payment}'`,
        `update public.pos_sales_sessions set notes='forbidden' where id='${ids.session}'`,
      ]) fails(statement + ';', 'Caja cerrada');
    });
  } finally {
    execFileSync(executable('pg_ctl'), ['-D', path.join(dir, 'data'), '-m', 'fast', '-w', 'stop'], { ...options, stdio: 'ignore' });
    t.diagnostic(`Disposable PostgreSQL cluster stopped; files kept in ${dir}`);
  }
});
