const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const ts = require('typescript');
const domain = { exports: {} };
const source = readFileSync('src/admin/events/events.domain.ts','utf8');
const code = ts.transpileModule(source,{ compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
new Function('exports',code)(domain.exports);
const { saleAmounts, localTime, bogotaTimestamp, eventScheduleDefaults, reservationEnd } = domain.exports;

test('Una venta en COP conserva subtotal, descuento, recaudo y saldo exactos', () => {
  assert.deepEqual(saleAmounts(27500,'2','3000','partial','15000'),{
    subtotal:55000, total:52000, amount:15000, balance:37000, exceedsMaximum:false, valid:true,
  });
  assert.equal(saleAmounts(27500,'2','0','paid','').amount,55000);
  assert.equal(saleAmounts(27500,'2','0','pending','').balance,55000);
  assert.equal(saleAmounts(0,'2','0','pending','').valid,true);
});

test('La vista previa rechaza decimales, importes fuera de rango y parciales inexistentes', () => {
  for (const quantity of ['-1','0','0.5','1e2','100001']) {
    assert.equal(saleAmounts(30000,quantity,'0','paid','').valid,false);
  }
  assert.equal(saleAmounts(30000,'2','0','partial','60000').valid,false);
  assert.equal(saleAmounts(30000,'2','60001','paid','').valid,false);
  assert.equal(saleAmounts(30000,'2','0','partial','12000.50').valid,false);
  assert.equal(saleAmounts(99999999999,'100000','990000000000','paid','').exceedsMaximum,true);
});

test('El horario de edición conserva Bogotá al cruzar la medianoche UTC', () => {
  assert.equal(localTime('2026-12-05T02:00:00Z'),'2026-12-04T21:00');
  assert.equal(localTime('2026-12-05T05:00:00Z'),'2026-12-05T00:00');
  assert.equal(bogotaTimestamp('2026-12-04T21:00'),'2026-12-04T21:00:00-05:00');
});

test('Las ventanas y la duración predeterminadas se calculan en Bogotá', () => {
  const start = '2026-12-04T23:15';
  const end = '2026-12-05T03:00';
  const now = Date.parse('2026-11-30T15:45:45Z');
  assert.deepEqual(eventScheduleDefaults(start,end,now),{
    sales_from:'2026-11-30T10:45', sales_until:end, access_from:'2026-12-04T22:45', access_until:end,
  });
  assert.equal(eventScheduleDefaults(start,end,Date.parse('2026-12-05T08:00:00Z')).sales_from,'2026-12-04T22:15');
  assert.equal(reservationEnd(start),'2026-12-05T01:15');
  assert.equal(reservationEnd(start,'2026-12-05T05:00:00Z'),'2026-12-05T00:00');
  assert.equal(reservationEnd(''),'');
});
