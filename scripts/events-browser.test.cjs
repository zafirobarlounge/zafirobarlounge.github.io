const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { chromium, devices } = require('playwright-core');
const { PNG } = require('pngjs');
const decode = require('jsqr');
const QRCode = require('qrcode');

const fakeSupabase = 'http://127.0.0.1:55421';
const email = 'events-qa@example.invalid';
const userId = randomUUID();
const eventId = randomUUID();
const orderId = randomUUID();
const typeId = randomUUID();
const tableId = randomUUID();
const token = 'ZAF1.' + '3bc6259346df4535a7c9c7217df4d9920a1dfed13deb3c62997c925f842551cd';
const rotated = 'ZAF1.' + '2'.repeat(64);
const clock = (offset) => new Date(Date.now() + offset * 60000).toISOString();
const event = { id: eventId, title: 'Concierto QA', status: 'sales_open', starts_at: clock(-20), ends_at: clock(120),
  sales_from: clock(-60), sales_until: clock(100), access_from: clock(-20), access_until: clock(120),
  capacity: 120, ticket_limit: 100, hold_minutes: 15, modality: 'paid', sold:42,
  offer:{effective_price:30000,price:30000,presale_active:false}, version:randomUUID() };
const order = { id: orderId, number: 38, buyer: 'Cliente QA', quantity: 2, used: 0, returned: 0, available: 2,
  type_name: 'General', payment_status: 'paid', status: 'active', total: 60000, subtotal: 60000, discount: 0,
  paid: 60000, refunded: 0, balance: 0, unit_price: 30000, payment_method: 'cash', qr_active: true, channel: 'whatsapp',
  phone:'+57 (301) 456-7890' };
const digital = { event: event.title, number: order.number, buyer: order.buyer, quantity: order.quantity, token,
  starts_at: event.starts_at, access_from: event.access_from, access_until: event.access_until, instructions: 'Presenta este QR en recepción.' };
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const browserOptions = process.env.EVENTS_TEST_BROWSER ? { executablePath: process.env.EVENTS_TEST_BROWSER }
  : existsSync(edge) ? { executablePath: edge } : {};

async function mockCamera(page, code = token, denied = false, flashlight = false) {
  const image = await QRCode.toDataURL(code,{ width: 350,margin: 4 });
  await page.addInitScript(({ image, denied, flashlight }) => {
    window.qaCameraDenied = denied;
    window.qaCameraStarts = 0;
    window.qaSounds = [];
    window.qaVibrations = [];
    Object.defineProperty(navigator,'vibrate',{ value: (pattern) => { window.qaVibrations.push(pattern); return true; } });
    Object.defineProperty(window,'AudioContext',{ value:class {
      state = 'suspended';
      currentTime = 0;
      resume() { this.state = 'running'; return Promise.resolve(); }
      close() { this.state = 'closed'; return Promise.resolve(); }
      createOscillator() {
        return { frequency:{value:0}, connect:(gain) => gain, start() { window.qaSounds.push(this.frequency.value); }, stop() {} };
      }
      createGain() {
        return { gain:{setValueAtTime(){}, exponentialRampToValueAtTime(){}}, connect() {} };
      }
    } });
    Object.defineProperty(navigator.mediaDevices,'getUserMedia',{ value: async () => {
      if (window.qaCameraDenied) throw new DOMException('Permiso denegado en QA','NotAllowedError');
      window.qaCameraStarts++;
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 480;
      const context = canvas.getContext('2d');
      const qr = new Image();
      qr.src = image;
      const stream = canvas.captureStream(15);
      const track = stream.getVideoTracks()[0];
      window.qaCameraTrack = track;
      if (flashlight) {
        Object.defineProperty(track,'getCapabilities',{ value: () => ({torch:true}) });
        Object.defineProperty(track,'applyConstraints',{ value: async (settings) => { window.qaTorch = settings.advanced[0].torch; } });
      }
      const drawing = setInterval(() => {
        if (track.readyState === 'ended') { clearInterval(drawing); return; }
        const next = window.qaCameraImage ?? image;
        if (next && qr.src !== next) qr.src = next;
        context.fillStyle = 'white';
        context.fillRect(0,0,canvas.width,canvas.height);
        if (next && qr.complete && qr.naturalWidth) context.drawImage(qr,145,65);
      },70);
      return stream;
    } });
  },{ image, denied, flashlight });
}

test('Eventos y Reservas en Chromium con respuestas de Supabase controladas', { timeout: 90000 }, async (t) => {
  process.env.VITE_SUPABASE_URL = fakeSupabase;
  process.env.VITE_SUPABASE_ANON_KEY = 'clave-publica-ficticia-para-qa';
  const { createServer } = await import('vite');
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  await server.listen();
  const baseURL = server.resolvedUrls.local[0];
  let browser;
  try {
    browser = await chromium.launch(browserOptions);
    async function open(options = {}, permissions = ['sales', 'payments', 'tickets', 'access'], auth = {}) {
      const context = await browser.newContext({ baseURL, acceptDownloads: true, ...options });
      const user = { id: userId, email, role: 'authenticated', aud: 'authenticated', app_metadata: {}, user_metadata: {} };
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const encode = (part) => Buffer.from(JSON.stringify(part)).toString('base64url');
      const accessToken = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode({ sub: userId, exp, role: 'authenticated' }) + '.ficticio';
      if (!auth.anonymous) {
        await context.addInitScript(({ session }) => {
          localStorage.setItem('sb-127-auth-token', JSON.stringify(session));
        }, { session: { access_token: accessToken, refresh_token: 'refresh-ficticio', expires_at: exp, expires_in: 3600, token_type: 'bearer', user } });
      }
      const state = { commands: [], used: 0, lookups: 0, loss: '', outcome: new Map(), registered: false, paid: true, token };
      await context.route(fakeSupabase + '/**', async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname.split('/').at(-1);
        const input = request.postDataJSON() ?? {};
        let response;
        switch (path) {
          case 'is_catalog_admin': response = Boolean(auth.admin); break;
          case 'staff_profiles': response = { email, full_name: 'Persona QA', is_active: true }; break;
          case 'staff_role_assignments': response = (auth.roles ?? (permissions.includes('sales') ? ['cashier'] : [])).map((role) => ({ role })); break;
          case 'events_permissions': response = permissions; break;
          case 'events_read':
            response = {
              events: [event], orders: state.registered ? [{ ...order, payment_status: state.paid ? 'paid' : 'pending',
                balance: state.paid ? 0 : order.total, paid: state.paid ? order.total : 0 }] : [],
              types: state.tariffs ?? [{ id: typeId, name: 'General', price: 30000, active: true, courtesy: false,
                ...(input.filters?.quote && { effective_price:state.presale ? 24000 : 30000, presale_active:Boolean(state.presale),
                  presale_until:state.presale ? clock(5) : null, quote_time:clock(0) }) }],
              tables: [{ id: tableId, name:'Mesa de ensayo', capacity:4 }],
              reservations: state.bookings ?? [],
              history: state.history ?? [],
              report: {capacity:120,ticket_limit:100,sold:42,first_admissions:12,unused:30,available_for_sale:58,net:1260000,
                confirmed:4,gross:1260000,collected:1260000,balance:0,refunded:0,reservation_collected:100000},
              permissions:{staff:[],grants:[]},
            }[input.section] ?? [];
            break;
          case 'events_ticket': response = { ...digital, token: state.token }; break;
          case 'events_access_lookup':
            state.lookups++;
            if (input.by_number) {
              response = { ok: true, consultation: { number: order.number, event: event.title, payment_status: state.paid ? 'paid' : 'pending' } };
              break;
            }
            if (input.credential !== state.token) { response = { ok:false, message:'QR inválido para este evento.' }; break; }
            const eligible = state.paid && state.used < 2;
            response = { ok: eligible, message: eligible ? null : state.paid ? 'QR agotado. No autorizar nuevos ingresos.' : 'El pago todavía no está completo.',
              proof: eligible ? `1893456000.${randomUUID()}.${'f'.repeat(64)}` : null, purchase: { ...order, used: state.used,
              available: 2-state.used, event: event.title, recent: [] } };
            break;
          case 'events_command': {
            state.commands.push(input);
            const action = input.payload.action === 'record_dated_payment' ? input.payload.payment_action : input.payload.action;
            const loss = state.loss;
            state.loss = '';
            if (loss === 'before') return route.abort('failed');
            if (state.reject === action) {
              state.reject = '';
              response = {ok:false,message:'La operación fue rechazada. Revisa los datos.'};
            } else if (action === 'redeem') {
              state.used += input.payload.quantity;
              response = { ok: true, state: { used: state.used, available: 2-state.used, authorized: input.payload.quantity } };
            } else if (action === 'sale') {
              state.registered = true;
              state.paid = input.payload.amount === order.total;
              response = { ok: true, order_id: orderId, event_id:eventId, state:{number:order.number,total:order.total,paid:input.payload.amount} };
            } else if (['event_create','event_duplicate','reservation_create'].includes(action)) {
              response = { ok: true, event_id: eventId };
            } else {
              if (action === 'payment') state.paid = true;
              if (action === 'rotate') state.token = rotated;
              response = { ok: true, order_id: orderId };
            }
            state.outcome.set(input.request_id, response);
            if (loss === 'after') return route.abort('failed');
            break;
          }
          case 'events_operation': response = state.outcome.get(input.request_id) ?? null; break;
          default: response = null;
        }
        return route.fulfill({ json: response, headers: { 'access-control-allow-origin': '*' } });
      });
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      return { context, page, state };
    }

    await t.test('Móvil: cámara denegada, selección de personas, resultado incierto y recuperación tras recargar', async () => {
      const { context, page, state } = await open(devices['iPhone 13'], ['access']);
      try {
        await mockCamera(page,token,true);
        await page.goto('/admin/events');
        await page.getByRole('button', { name: 'Abrir cámara' }).click();
        await page.getByText(/permiso de cámara fue rechazado/).waitFor();
        await page.getByLabel('Número de compra').fill('38');
        await page.getByRole('button', { name: 'Consultar', exact: true }).click();
        await page.getByText('Compra #38 · Concierto QA · Pagado. Escanea el QR para autorizar.').waitFor();
        assert.equal(await page.getByRole('button',{ name:/Autorizar ingreso de/ }).count(),0);
        assert.equal(state.used,0);
        assert.equal(state.lookups,1);
        await page.evaluate(() => { window.qaCameraDenied = false; });
        await page.getByRole('button',{ name:'Abrir cámara' }).click();
        await page.getByRole('button',{ name:'Autorizar ingreso de 1 persona',exact:true }).waitFor();
        await page.getByRole('button', { name: 'Aumentar cantidad' }).click();
        const authorize = page.getByRole('button',{ name: 'Autorizar ingreso de 2 personas' });
        state.loss = 'after';
        await authorize.evaluate((element) => { element.click(); element.click(); });
        await page.getByText('Resultado pendiente de verificación').waitFor();
        assert.equal(state.commands.length,1);
        assert.equal(await page.getByText(/Ingreso autorizado para/).count(),0);
        assert.deepEqual(await page.evaluate(() => window.qaSounds),[]);
        assert.deepEqual(await page.evaluate(() => window.qaVibrations),[]);
        await page.reload();
        await page.getByRole('button',{ name:'Recuperar operación' }).click();
        await page.getByText('Ingreso autorizado para 2 personas. Colocar 2 manillas.').waitFor();
        await page.getByText('QR agotado. No autorizar nuevos ingresos.').waitFor();
        assert.equal(state.used,2);
        assert.equal(state.commands.length,1);
        assert.deepEqual(await page.evaluate(() => window.qaSounds),[587,784]);
        assert.deepEqual(await page.evaluate(() => window.qaVibrations),[65]);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
      } finally { await context.close(); }
    });

    await t.test('Red interrumpida antes de confirmar: mismo identificador al reintentar', async () => {
      const { context, page, state } = await open({}, ['access']);
      try {
        await mockCamera(page);
        await page.goto('/admin/events');
        await page.getByRole('button',{ name:'Abrir cámara' }).click();
        state.loss = 'before';
        await page.getByRole('button', { name: 'Autorizar ingreso de 1 persona', exact: true }).click();
        await page.getByText('Resultado pendiente de verificación').waitFor();
        assert.equal(state.used,0);
        await context.setOffline(true);
        await page.getByText(/Sin conexión/).waitFor();
        assert.equal(await page.getByRole('button',{ name:'Recuperar operación' }).isDisabled(),true);
        await context.setOffline(false);
        await page.getByRole('button',{ name:'Recuperar operación' }).click();
        await page.getByText('Ingreso autorizado para 1 persona. Colocar 1 manilla.').waitFor();
        assert.deepEqual(state.commands[0],state.commands[1]);
        assert.equal(state.used,1);
      } finally { await context.close(); }
    });

    await t.test('Lector de cámara real con pista de vídeo sintética y liberación de recursos', async () => {
      const { context, page, state } = await open(devices['Pixel 7']);
      try {
        await mockCamera(page,'https://example.invalid/qr-distinto',false,true);
        await page.goto('/admin/events');
        await page.getByRole('button',{ name: 'Control de acceso', exact:true }).click();
        await page.getByRole('button',{ name: 'Abrir cámara' }).click();
        await page.waitForFunction(() => window.qaCameraTrack?.readyState === 'live');
        await page.evaluate(() => window.qaCameraTrack.dispatchEvent(new Event('ended')));
        await page.getByText(/La cámara se interrumpió/).waitFor();
        assert.equal(state.lookups,0);
        await page.evaluate((image) => { window.qaCameraImage = image; },await QRCode.toDataURL(token,{ width:350,margin:4 }));
        await page.getByRole('button',{ name: 'Abrir cámara' }).click();
        await page.getByRole('button',{ name: 'Autorizar ingreso de 1 persona',exact:true }).waitFor();
        assert.equal(await page.evaluate(() => window.qaCameraTrack.readyState),'live');
        await page.getByRole('button',{ name:'Encender linterna',exact:true }).click();
        assert.equal(await page.evaluate(() => window.qaTorch),true);
        await page.getByRole('button',{ name:'Apagar linterna',exact:true }).click();
        assert.equal(await page.evaluate(() => window.qaTorch),false);
        await page.getByRole('button',{ name:'Entradas',exact:true }).click();
        await page.waitForFunction(() => window.qaCameraTrack?.readyState === 'ended');
        assert.equal(state.lookups,1);
        assert.equal(state.commands.length,0);
        assert.equal(await page.getByLabel('Vista previa de la cámara').count(),0);
      } finally { await context.close(); }
    });

    await t.test('Dos entradas: venta, pago, descarga, rotación, escaneos 1 + 1 y tercer ingreso rechazado', async () => {
      const { context, page, state } = await open({},['sales','payments','tickets','rotate_tokens','access']);
      try {
        await mockCamera(page);
        await page.addInitScript(() => {
          Object.defineProperty(navigator,'canShare',{value:({files}) => files?.[0]?.type === 'image/png'});
          Object.defineProperty(navigator,'share',{value:async ({files}) => { window.qaShared = files.map((file) => file.name); }});
        });
        await page.goto('/admin/events');
        await page.getByRole('button',{ name:'Entradas',exact:true }).click();
        await page.getByRole('button',{ name:'Registrar venta',exact:true }).click();
        await page.getByLabel('Comprador',{ exact:true }).fill('Cliente QA');
        await page.getByLabel('WhatsApp opcional').fill('3001234567');
        await page.getByText('General',{ exact:true }).waitFor();
        await page.getByLabel('Cantidad',{ exact:true }).fill('2');
        await page.getByRole('button',{ name:'Registrar compra y generar QR' }).click();
        const decodeDownload = async (expected) => {
          const link = page.getByRole('link',{ name:'Descargar PNG' });
          const [download] = await Promise.all([page.waitForEvent('download'),link.click()]);
          const [, reference] = /^ZAFIRO-entrada-([A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4})\.png$/.exec(download.suggestedFilename()) ?? [];
          assert.equal(reference?.replace(/-/g,''),orderId.replace(/-/g,'').slice(0,12).toUpperCase());
          const alt = await page.getByRole('dialog').getByRole('img',{name:/Entrada oficial de ZAFIRO/}).getAttribute('alt');
          assert.ok(alt.includes(`Referencia ${reference}.`));
          assert.doesNotMatch(alt,/Compra número/);
          const image = PNG.sync.read(readFileSync(await download.path()));
          assert.equal(image.width,1080);
          assert.equal(decode(new Uint8ClampedArray(image.data),image.width,image.height,{ inversionAttempts:'dontInvert' })?.data,expected);
        };
        await decodeDownload(token);
        assert.equal(await page.getByRole('link',{name:'Abrir chat de WhatsApp'}).getAttribute('href'),'https://wa.me/573001234567');
        await page.getByRole('button',{name:'Compartir archivo'}).click();
        assert.equal((await page.evaluate(() => window.qaShared))[0],await page.getByRole('link',{name:'Descargar PNG'}).getAttribute('download'));
        assert.equal(state.commands.length,1);
        await page.getByRole('button',{ name:'Cerrar',exact:true }).click();
        await page.getByLabel('Acciones de la compra 38').click();
        await page.getByRole('button',{ name:'Confirmar pago',exact:true }).click();
        await page.getByRole('button',{ name:'Confirmar pago recibido' }).click();
        await page.getByLabel('Acciones de la compra 38').click();
        await page.getByRole('button',{ name:'Regenerar QR',exact:true }).click();
        await page.getByLabel('Motivo obligatorio').fill('Rotación QA');
        await page.getByRole('dialog').getByRole('button',{ name:'Regenerar QR',exact:true }).click();
        await page.getByRole('button',{ name:'Cliente QA',exact:true }).click();
        await page.getByRole('button',{ name:'Ver y compartir entrada',exact:true }).click();
        assert.equal(await page.getByRole('link',{name:'Abrir chat de WhatsApp'}).getAttribute('href'),'https://wa.me/573014567890');
        await decodeDownload(rotated);
        await page.getByRole('button',{name:'Cerrar',exact:true}).click();
        await page.getByRole('button',{ name:'Control de acceso',exact:true }).click();
        await page.getByRole('button',{ name:'Abrir cámara' }).click();
        await page.getByText('QR inválido para este evento.').waitFor();
        assert.deepEqual(await page.evaluate(() => window.qaSounds),[294,220]);
        assert.deepEqual(await page.evaluate(() => window.qaVibrations),[[110,65,110]]);
        const sound = page.getByRole('button',{name:'Sonido del escáner'});
        await sound.click();
        assert.equal(await sound.getAttribute('aria-pressed'),'false');
        const rotatedImage = await QRCode.toDataURL(rotated,{ width:350,margin:4 });
        await page.evaluate((image) => { window.qaCameraImage = image; },rotatedImage);
        const presentAgain = async () => {
          await page.evaluate(() => { window.qaCameraImage = ''; });
          await page.waitForTimeout(950);
          await page.evaluate((image) => { window.qaCameraImage = image; },rotatedImage);
        };
        for (let i=0;i<2;i++) {
          if (i) await presentAgain();
          await page.getByRole('button',{ name:'Autorizar ingreso de 1 persona',exact:true }).click();
          await page.getByText('Ingreso autorizado para 1 persona. Colocar 1 manilla.').waitFor();
          const lookups = state.lookups;
          await page.waitForTimeout(400);
          assert.equal(state.lookups,lookups);
        }
        const [third] = await Promise.all([page.waitForResponse((response) => response.url().endsWith('/events_access_lookup')),presentAgain()]);
        assert.equal((await third.json()).ok,false);
        assert.equal(await page.getByRole('button',{ name:/Autorizar ingreso de/ }).count(),0);
        assert.equal(await page.evaluate(() => window.qaCameraStarts),1);
        assert.deepEqual(await page.evaluate(() => window.qaSounds),[294,220]);
        assert.deepEqual((await page.evaluate(() => window.qaVibrations)).slice(0,3),[[110,65,110],65,65]);
        assert.equal(state.used,2);
        assert.equal(state.commands[0].payload.quantity,'2');
        assert.equal(state.commands[0].payload.type_id,typeId);
        assert.equal(state.commands[0].payload.amount,0);
        assert.equal(state.commands[1].payload.amount,'60000');
      } finally { await context.close(); }
    });

    await t.test('Móvil: evento con preventa y reserva con anticipo explícito en formularios compactos', async () => {
      const { context,page,state } = await open(devices['iPhone 13'],['manage_events','reservations','payments'],{admin:true});
      try {
        await page.goto('/admin/events');
        await page.getByRole('navigation',{name:'Eventos y Reservas'}).getByRole('button',{name:'Eventos',exact:true}).click();
        await page.getByRole('button',{name:'Nuevo evento',exact:true}).click();
        const eventForm = page.getByRole('dialog',{name:'Nuevo evento'});
        await eventForm.getByLabel('Nombre',{exact:true}).fill('Ensayo móvil');
        await eventForm.getByLabel('Inicio del evento (Bogotá)').fill('2026-12-04T20:00');
        await eventForm.getByLabel('Fin del evento (Bogotá)').fill('2026-12-05T01:00');
        await eventForm.getByLabel('Capacidad máxima').fill('120');
        assert.equal(await eventForm.getByLabel('Límite de entradas').isVisible(),false);
        await eventForm.getByText('30 minutos',{exact:true}).waitFor();
        await eventForm.getByLabel('Precio normal (COP)').fill('50000');
        assert.equal(await eventForm.getByLabel('Precio preventa (COP)').count(),0);
        await eventForm.getByText('Configurar preventa',{exact:true}).click();
        await eventForm.getByLabel('Precio preventa (COP)').fill('35000');
        await eventForm.getByLabel('Fin de preventa (Bogotá)').fill('2026-12-03T18:00');
        await eventForm.getByRole('button',{name:'Guardar evento'}).click();
        await eventForm.waitFor({state:'detached'});
        const creation = state.commands[0].payload;
        assert.equal(creation.action,'event_create');
        assert.equal(creation.ticket_limit,'120');
        assert.equal(creation.hold_minutes,'30');
        assert.equal(creation.access_from,'2026-12-04T19:30:00-05:00');
        assert.equal(creation.sales_until,creation.ends_at);
        assert.deepEqual(creation.initial_tariff,{name:'General',price:'50000',presale_price:'35000',presale_until:'2026-12-03T18:00:00-05:00'});

        await page.getByRole('button',{name:'Reservas',exact:true}).click();
        await page.getByRole('button',{name:'Nueva reserva',exact:true}).click();
        const reservation = page.getByRole('dialog',{name:'Nueva reserva'});
        await reservation.getByLabel('Cliente',{exact:true}).fill('Cliente móvil');
        await reservation.getByLabel('Fecha y hora (Bogotá)').fill('2026-12-04T23:30');
        await reservation.getByText('Mesas asignadas (opcional)',{exact:true}).click();
        await reservation.getByLabel(/Mesa de ensayo/).check();
        assert.equal(await reservation.getByLabel('Fin (Bogotá)',{exact:true}).isVisible(),false);
        assert.equal(await reservation.locator('select[name="method"]').count(),0);
        await reservation.getByLabel('Anticipo recibido (COP)').fill('15000');
        const method = reservation.locator('select[name="method"]');
        const destination = reservation.locator('select[name="advance_mode"]:visible');
        assert.equal(await method.inputValue(),'');
        assert.equal(await destination.inputValue(),'');
        await reservation.getByRole('button',{name:'Guardar reserva'}).click();
        assert.equal(state.commands.length,1);
        await destination.selectOption('pos_credit');
        await method.selectOption('nequi');
        await reservation.getByLabel('Referencia electrónica').fill('NEQUI-QA-TEST');
        state.loss = 'after';
        await reservation.getByRole('button',{name:'Guardar reserva'}).click();
        await page.getByRole('button',{name:'Recuperar operación'}).click();
        await reservation.waitFor({state:'detached'});
        assert.equal(state.commands.length,2);
        const booking = state.commands[1].payload;
        assert.equal(booking.action,'reservation_create');
        assert.equal(booking.event_id,null);
        assert.equal(booking.ends_at,'2026-12-05T01:30:00-05:00');
        assert.deepEqual(booking.table_ids,[tableId]);
        assert.equal(booking.amount,'15000');
        assert.equal(booking.advance_mode,'pos_credit');
        assert.equal(booking.method,'nequi');
        assert.equal(booking.reference,'NEQUI-QA-TEST');

        state.tariffs = [
          {id:typeId,name:'General',price:30000,presale_price:20000,presale_until:clock(20),active:true,courtesy:false},
          {id:randomUUID(),name:'Invitados',price:0,active:false,courtesy:true},
        ];
        await page.getByRole('navigation',{name:'Eventos y Reservas'}).getByRole('button',{name:'Eventos',exact:true}).click();
        await page.getByLabel('Acciones de Concierto QA').click();
        await page.getByRole('button',{name:'Duplicar evento',exact:true}).click();
        const duplicate = page.getByRole('dialog',{name:'Duplicar evento'});
        const title = duplicate.getByLabel('Nombre',{exact:true});
        assert.equal(await title.inputValue(),'Copia de Concierto QA');
        const shiftedDate = (value) => new Date(Date.parse(value) + 19 * 3600000).toISOString().slice(0,16);
        await title.fill('Segunda edición');
        await duplicate.getByLabel('Inicio del evento (Bogotá)').fill(shiftedDate(event.starts_at));
        assert.equal(await duplicate.getByLabel('Fin del evento (Bogotá)').inputValue(),shiftedDate(event.ends_at));
        await duplicate.getByText(/General ·/).click();
        await duplicate.getByLabel('Precio normal (COP)').filter({visible:true}).fill('31000');
        await duplicate.getByRole('button',{name:'Guardar evento'}).click();
        await duplicate.waitFor({state:'detached'});
        const copied = state.commands[2].payload;
        assert.equal(copied.action,'event_duplicate');
        assert.equal(copied.source_event_id,eventId);
        assert.equal(copied.event_id,undefined);
        assert.equal(copied.title,'Segunda edición');
        assert.equal(copied.tariffs[0].price,'31000');
        assert.equal(copied.tariffs[0].presale_until,shiftedDate(state.tariffs[0].presale_until)+':00-05:00');
        assert.deepEqual(copied.tariffs[1],{name:'Invitados',price:0,courtesy:true,presale_price:null,presale_until:null,active:false});
      } finally { await context.close(); }
    });

    await t.test('Venta rápida usa la cotización del servidor y solicita importe solo para pago parcial', async () => {
      const { context,page,state } = await open(devices['iPhone 13'],['sales','payments','discount']);
      try {
        state.presale = true;
        await page.goto('/admin/events');
        await page.getByRole('button',{name:'Entradas',exact:true}).click();
        await page.getByRole('button',{name:'Registrar venta',exact:true}).click();
        const form = page.getByRole('dialog',{name:'Registrar venta'});
        await form.getByLabel('Comprador',{exact:true}).fill('Compra móvil');
        await form.getByText(/^Preventa/).waitFor();
        assert.equal(await form.getByLabel('Tarifa',{exact:true}).count(),0);
        assert.equal(await form.getByLabel('Canal',{exact:false}).isVisible(),false);
        assert.equal(await form.locator('select[name="method"]').count(),0);
        await form.getByLabel('Cantidad',{exact:true}).fill('2');
        assert.match(await form.getByRole('status').textContent(),/48[.,]000/);
        await form.locator('select[name="payment"]').selectOption('paid');
        assert.equal(await form.getByLabel('Importe recibido (COP)').count(),0);
        await form.locator('select[name="payment"]').selectOption('partial');
        await form.getByLabel('Importe recibido (COP)').fill('10000');
        await form.locator('select[name="method"]').selectOption('card');
        await form.getByLabel('Referencia electrónica').fill('TARJETA-QA-TEST');
        await form.locator('input[name="occurred_at"]').fill('2026-01-04T16:30');
        await form.getByRole('button',{name:'Registrar compra y generar QR'}).click();
        await form.waitFor({state:'detached'});
        assert.equal(state.commands[0].payload.unit_price,24000);
        assert.equal(state.commands[0].payload.amount,10000);
        assert.equal(state.commands[0].payload.method,'card');
        assert.equal(state.commands[0].payload.action,'record_dated_payment');
        assert.equal(state.commands[0].payload.payment_action,'sale');
        assert.equal(state.commands[0].payload.occurred_at,'2026-01-04T16:30:00-05:00');
        assert.equal(state.commands[0].payload.reference,'TARJETA-QA-TEST');
        assert.equal(state.commands[0].payload.channel,'onsite');
      } finally { await context.close(); }
    });

    await t.test('Seis vistas y modales en anchos móviles y de escritorio', async () => {
      const {context,page,state} = await open({},['manage_events','reports','audit','sales','payments','tickets','reservations','access'],{admin:true});
      try {
        state.registered = true;
        state.bookings = [{id:randomUUID(),client:'Reserva para concierto',starts_at:clock(60),ends_at:clock(120),people:4,
          tables:[{id:tableId,name:'Mesa de ensayo'}],event:event.title,status:'confirmed',paid:100000}];
        state.history = [{id:randomUUID(),created_at:clock(-5),actor:email,event:event.title,number:38,buyer:order.buyer,
          action:'payment',result:{ok:true}}];
        await page.goto('/admin/events');
        const nav = page.getByRole('navigation',{name:'Eventos y Reservas'});
        const checkBounds = async () => {
          const layout = await page.evaluate(() => {
            const scope = document.querySelector('dialog[open]') ?? document.querySelector('main');
            const outside = Array.from(scope?.querySelectorAll('button, select, input, textarea, [role="table"]') ?? [])
              .filter((element) => {
                const {width,left,right} = element.getBoundingClientRect();
                return width > 0 && (left < -1 || right > innerWidth+1);
              }).map((element) => element.textContent?.trim().slice(0,45) || element.tagName);
            return {width:innerWidth,scroll:document.documentElement.scrollWidth,outside};
          });
          assert.ok(layout.scroll<=layout.width+1 && layout.outside.length===0,JSON.stringify(layout));
        };
        const views = [
          ['Resumen','Capacidad del evento'],['Eventos','Concierto QA'],['Entradas','Cliente QA'],
          ['Control de acceso','Escáner de entradas'],['Reservas','Reserva para concierto'],['Historial','Confirmada'],
        ];
        for (const width of [360,390,768,1024,1440,1920]) {
          await page.setViewportSize({width,height:width<768?844:960});
          for (const [section,marker] of views) {
            await nav.getByRole('button',{name:section,exact:true}).click();
            await page.getByText(marker,{exact:true}).first().waitFor();
            await checkBounds();
          }
          await nav.getByRole('button',{name:'Eventos',exact:true}).click();
          await page.getByRole('button',{name:'Nuevo evento',exact:true}).click();
          const dialog = page.getByRole('dialog',{name:'Nuevo evento'});
          const save = dialog.getByRole('button',{name:'Guardar evento'});
          await save.waitFor();
          await checkBounds();
          assert.equal(await save.evaluate((element) => element.getBoundingClientRect().bottom <= innerHeight+1),true);
          if (width < 640) assert.equal(await dialog.evaluate((element) =>
            element.getBoundingClientRect().height >= (window.visualViewport?.height ?? innerHeight) - 1),true);
          await page.keyboard.press('Escape');
          await dialog.waitFor({state:'detached'});
          assert.equal(await page.getByRole('button',{name:'Nuevo evento',exact:true}).evaluate((element) => document.activeElement===element),true);
        }
        await page.getByRole('button',{name:'Nuevo evento',exact:true}).click();
        const dialog = page.getByRole('dialog',{name:'Nuevo evento'});
        await dialog.getByLabel('Nombre',{exact:true}).fill('Conservar este borrador');
        await dialog.getByLabel('Inicio del evento (Bogotá)').fill('2026-12-04T20:00');
        await dialog.getByLabel('Fin del evento (Bogotá)').fill('2026-12-05T01:00');
        await dialog.getByLabel('Capacidad máxima').fill('45');
        await dialog.getByLabel('Precio normal (COP)').fill('45000');
        state.reject = 'event_create';
        await dialog.getByRole('button',{name:'Guardar evento'}).click();
        await dialog.getByRole('alert').filter({hasText:'La operación fue rechazada'}).waitFor();
        assert.equal(await dialog.getByLabel('Nombre',{exact:true}).inputValue(),'Conservar este borrador');
        page.once('dialog',(confirm) => confirm.dismiss());
        await page.keyboard.press('Escape');
        assert.equal(await dialog.isVisible(),true);
        page.once('dialog',(confirm) => confirm.accept());
        await page.keyboard.press('Escape');
        await dialog.waitFor({state:'detached'});
        await page.getByLabel('Acciones de Concierto QA').click();
        await page.getByRole('button',{name:'Editar',exact:true}).click();
        const edit = page.getByRole('dialog',{name:'Editar evento'});
        await edit.getByLabel('Nombre',{exact:true}).fill('Borrador de edición');
        await edit.getByRole('button',{name:'Editar tarifa general'}).click();
        await edit.getByRole('button',{name:'Cerrar editor'}).click();
        assert.equal(await edit.getByLabel('Nombre',{exact:true}).inputValue(),'Borrador de edición');
      } finally { await context.close(); }
    });

    await t.test('Navegación por perfil y redirección sin sesión', async () => {
      const cases = [
        { permissions: ['reports','manage_events','sales','access','reservations','audit'], auth: { admin:true },
          tabs: ['Resumen','Eventos','Entradas','Control de acceso','Reservas','Historial'] },
        { permissions: ['sales','payments','tickets'], auth: { roles:['cashier'] }, tabs: ['Eventos','Entradas'] },
        { permissions: ['access'], auth: {}, tabs: ['Control de acceso'], path:'/admin/pos' },
        { permissions: ['view_reservations'], auth: { roles:['waiter'] }, tabs: ['Reservas'] },
        { permissions: [], auth: { roles:['kitchen'] }, tabs: [] },
        { permissions: [], auth: { roles:['bar'] }, tabs: [] },
        { permissions: [], auth: { anonymous:true }, tabs: [] },
      ];
      for (const { permissions,auth,tabs,path } of cases) {
        const { context,page } = await open({},permissions,auth);
        try {
          await page.goto(path ?? '/admin/events');
          if (auth.anonymous) {
            await page.waitForURL('**/admin/login');
          } else if (tabs.length) {
            await page.waitForURL('**/admin/events');
            const navigation = page.getByRole('navigation',{ name:'Eventos y Reservas' });
            await navigation.waitFor();
            assert.deepEqual(await navigation.getByRole('button').allTextContents(),tabs);
          } else {
            await page.getByText('Tu cuenta no tiene acceso a Eventos y Reservas.').waitFor();
            assert.equal(await page.getByRole('navigation',{ name:'Eventos y Reservas' }).count(),0);
          }
        } finally { await context.close(); }
      }
    });
  } finally {
    await browser?.close();
    await server.close();
  }
});
