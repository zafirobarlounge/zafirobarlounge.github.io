# Eventos y Reservas · ZAFIRO

El módulo vive en `/admin/events` y usa la navegación, las cuentas Supabase Auth y las mesas del Admin existente. Tiene las vistas Resumen, Eventos, Entradas, Control de acceso, Reservas e Historial. Las opciones dependen de los permisos de cada cuenta.

## Uso operativo

### Admin

1. Abre **Eventos y Reservas → Eventos → Nuevo evento**. Indica modalidad, horario en Bogotá, capacidad y la tarifa inicial cuando corresponda. Revisa el límite, el plazo de 30 minutos para pagos incompletos y las ventanas que muestra el formulario. Puedes cambiarlos en **Configuración avanzada** o desde **Editar evento**.
2. Guarda el evento junto con su tarifa inicial. En **Tipos de entrada y tarifas** puedes editar la tarifa, agregar otras y marcar las de cortesía. Publica el evento y abre ventas.
3. En **Permisos del módulo**, asigna **Controlar ingresos** al perfil existente de Recepción. Puedes limitarlo al evento. Si el perfil todavía no existe, créalo con su cuenta de Auth y una fila activa en `staff_profiles`. Recepción no necesita un rol POS.
4. Consulta **Resumen** para distinguir cupos, recaudo, saldos, devoluciones y reservas. **Primeros ingresos autorizados** es el acumulado de confirmaciones. **Entradas utilizadas tras correcciones** es el saldo neto del historial. La ocupación física se comprueba en el local.
5. Para errores de ingreso, abre **Entradas → Ver detalle → Corregir ingreso**, identifica la autorización original y escribe el motivo. Historial conserva la autorización y su corrección. Los reembolsos parciales retiran únicamente entradas sin usar. Una anulación exige motivo y, si queda dinero por devolver, registra el reembolso en la misma transacción.

### Caja

1. El efectivo se registra en la jornada operativa actual si tiene Caja abierta con base inicial. En cualquier otro caso, el recaudo o devolución se registra en Eventos y Reservas. La fecha operativa cambia a las 06:00 en Bogotá. Para pagos electrónicos fuera de jornada, indica la referencia del comprobante.
2. En **Entradas → Registrar venta**, elige el evento e indica comprador y cantidad. Si hay una sola tarifa disponible, se selecciona automáticamente. Revisa el total calculado a partir del precio vigente que devuelve Supabase. Si recibes pago, elige el método e indica el importe para un pago parcial. Puedes registrar canal, descuento autorizado, referencia y observaciones en **Opciones adicionales**.
3. Usa **Ver entrada → Descargar PNG** o **Compartir** si el dispositivo admite compartir archivos. La reemisión usa el mismo QR. La regeneración requiere un permiso adicional y el QR anterior pierde vigencia.
4. Para una compra pendiente o parcial, usa **Confirmar pago** antes del vencimiento. Una compra expirada libera el cupo. Si tiene recaudo, Admin puede anularla y devolver el saldo según las reglas del método utilizado para la devolución.
5. Con **Administrar reservas** puedes registrar al cliente, la fecha y las personas. Puedes asignar mesas al crearla o antes de confirmarla. El fin predeterminado es dos horas después del inicio, limitado por el fin del evento asociado. En **Configuración avanzada** puedes cambiar el fin, vincular un evento y una compra, o indicar servicios y total acordado. Con permiso de cobro, introduce el anticipo y selecciona el método y si corresponde al pago de la reserva o a crédito para consumo en el POS.
6. Para liquidar un anticipo de consumo, abre la cuenta POS en una mesa de la reserva, carga los productos y usa **Aplicar anticipo al POS** en el detalle de la reserva. Solo aplica el saldo del anticipo que esté disponible y que la cuenta pueda absorber. La aplicación reduce la deuda de la cuenta y se muestra por separado en Caja. El dinero quedó registrado cuando se recibió.

### Recepción

1. Selecciona el evento y abre la cámara. El número de compra solo permite consultar el estado. Para autorizar, escanea un QR vigente. Si la cámara falla, habilita el permiso o usa otro dispositivo autorizado.
2. Verifica comprador, pago y disponibilidad. Empieza en una persona y ajusta la cantidad. Pulsa **Autorizar ingreso** una sola vez, y coloca las manillas únicamente después del resultado verde.
3. Si aparece **Resultado pendiente de verificación**, espera la conexión y pulsa **Recuperar operación**. La solicitud pendiente se conserva si recargas la misma pestaña con la misma cuenta. Si el servidor ya confirmó, devuelve ese resultado. Si el servidor nunca recibió la solicitud y la prueba del escaneo ya venció, te pedirá escanear de nuevo. Si la pestaña se pierde, Admin puede verificar la autorización en **Historial** antes de proceder.
4. Al agotarse el QR, no autorices más primeros ingresos. Para reingresos, aplica el procedimiento físico de manillas del local.

### Rock en vivo

Configura **Rock en vivo** en ZAFIRO Bar Lounge para el **viernes 4 de diciembre de 2026 a las 9:00 p. m. (Bogotá)**. Completa fin, horarios de acceso y ventas, capacidad, vigencia y tarifas con los datos reales aprobados. Registra **una compra de cantidad 2** para el comprador real. Si el dinero ya figura en Caja, verifica el tipo y el soporte del movimiento con Admin. Envía un solo PNG. [Guía de conciliación](QA.md)

## Instalación y pruebas

Usa Node 20 o posterior, PostgreSQL 15 o posterior y un proyecto Supabase de QA independiente. La suite de base de datos arranca un clúster desechable en loopback, no lee una URL de base de datos y acepta `PGBIN` si los binarios de PostgreSQL están en otra ruta. La suite de navegador usa Edge si está disponible, o Chromium instalado por Playwright. Para usar otro Chromium, define `EVENTS_TEST_BROWSER` con su ruta. Los datos de navegador son locales y las respuestas de Auth y de la API se controlan en la prueba.

```sh
npm ci
npm run test:events
npm run test:events:db
npm run test:events:browser
npm run build
```

Para QA con Supabase, verifica que el proyecto tenga el esquema POS y las migraciones de Caja, inventario e impresión aplicadas. Comprueba que Vault esté habilitado, que `vault` y `zafiro_events` no estén entre los esquemas expuestos por la API y que solo personal de base de datos pueda leer los secretos. Aplica estos archivos en orden, usando SQL Editor o `psql` con `ON_ERROR_STOP=1` en el proyecto de testing.

Antes de abrir las migraciones, sigue la [guía de QA](QA.md) y ejecuta su diagnóstico de solo lectura.

| Migración | Contenido |
| --- | --- |
| `202611300001_events_reservations_schema.sql` | Tablas, claves, secretos, restricciones, índices y RLS |
| `202611300002_events_cash.sql` | Movimientos, crédito de reservas, protección de mesas y arqueo POS |
| `202611300003_events_commands.sql` | Permisos, transiciones, ventas, consumo, reservas, idempotencia y auditoría |
| `202611300004_events_queries.sql` | Lecturas por sección, entrada digital y consulta de acceso |
| `202611300005_events_form_workflows.sql` | Creación con tarifa o anticipo en una transacción y precio de venta vigente |
| `202611300006_events_workspace_reads.sql` | Datos de tarjetas, filtros de compras y reservas y consulta de disponibilidad de mesas |
| `202611300007_events_duplicate.sql` | Duplicación en borrador del evento y sus tarifas en una sola transacción |
| `202611300008_events_independent_payments.sql` | Pagos electrónicos fuera de jornada, reportes y conciliación |

Configura `VITE_SUPABASE_URL` y `VITE_SUPABASE_ANON_KEY` con el proyecto QA y abre la vista con HTTPS o mediante localhost para probar cámara. Crea una cuenta Admin, una Caja, una Recepción con permiso de un solo evento y una cuenta Mesero vinculada a una mesa. Comprueba los resultados con esas cuentas y con un navegador sin sesión. Recorre una venta de dos entradas, descarga, ingreso 1 + 1, intento con QR agotado y reconsulta durante un corte de conexión. Prueba por separado una reserva con anticipo aplicado al POS y arquea la jornada.

### Promoción y rollback

1. Revisa el ensayo en QA, la prueba de cámara en dispositivos reales, la versión de las migraciones y el respaldo recuperable de la base y de Vault. Aplica los cuatro SQL en orden con una conexión administrativa autorizada y publica el frontend únicamente después de verificar el acceso con sus roles.
2. Verifica en producción las vistas, los permisos y la jornada sin crear compras de prueba. Para incidentes, identifica y concilia primero solicitudes pendientes, ventas, accesos confirmados y los movimientos asociados.
3. Si necesitas detener el módulo, retira los permisos de Recepción y, para congelar todas las mutaciones, revoca temporalmente `EXECUTE` sobre `public.events_command(uuid,jsonb)` de `authenticated`. Mantén disponibles las lecturas y la recuperación de operaciones ya confirmadas. Evita restaurar un frontend viejo para operar Caja si ya existen movimientos o créditos del módulo; conserva los cambios de compatibilidad de Caja y POS.
4. Conserva las tablas, Vault, índices, auditoría y movimientos aunque se suspenda la funcionalidad. Rehabilita el RPC con `GRANT EXECUTE` tras corregir el incidente. Si la instalación queda a medias, valida cada transacción aplicada y prepara una migración correctiva. Restaurar una copia anterior puede perder también operaciones de otros módulos y exige una reconciliación coordinada.

## Contratos y seguridad

| RPC | Uso |
| --- | --- |
| `events_permissions()` | Permisos efectivos de Auth y del perfil activo |
| `events_read(section, selected_event, filters)` | Lecturas por sección, búsqueda, reportes y auditoría |
| `events_command(request_id, payload)` | Mutaciones idempotentes, incluida la autorización |
| `events_operation(request_id)` | Resultado definitivo de una operación propia |
| `events_ticket(selected_event, purchase_id)` | Token vigente y metadatos para reemitir el PNG |
| `events_access_lookup(selected_event, credential, by_number)` | Consulta sin consumir, limitada a la información de Recepción |

El esquema privado activa RLS en todas las tablas y no concede políticas directas a `anon` ni a `authenticated`. Los seis RPC públicos tienen permiso de ejecución para `authenticated` y verifican autorización real. Los administradores de catálogo y superadmins activos tienen control administrativo. Caja activa obtiene `sales`, `payments` y `tickets`. Los permisos independientes asignables son `manage_events`, `sales`, `payments`, `tickets`, `rotate_tokens`, `access`, `reservations`, `view_reservations`, `courtesy`, `discount`, `refund`, `void`, `correction`, `reports` y `audit`. Solo `access` admite alcance por evento. Mesero con `view_reservations` tiene acceso a las mesas que tiene asignadas, con información reducida. Cocina y Bar no reciben permisos por defecto.

El token lleva el identificador de formato `ZAF1` y 256 bits aleatorios. La validación usa SHA-256. La reemisión descifra una copia protegida por AES-256 con clave en Supabase Vault. PostgreSQL aislado de pruebas usa una clave privada sin Vault. Guarda también el respaldo de la clave raíz de Vault para que una restauración pueda reemitir entradas. Evita fuentes de telemetría que registren cuerpos de las respuestas de `events_ticket` o de las peticiones a `events_access_lookup`. [Documentación de Supabase Vault](https://supabase.com/docs/guides/database/vault).

Solo el escaneo de un QR vigente devuelve una prueba firmada por usuario, compra, evento y versión de QR. La prueba vence después de tres minutos y permite una sola autorización. Las repeticiones del mismo identificador de operación recuperan el resultado original. Al confirmar, PostgreSQL revalida la prueba y el estado actual bajo bloqueo. El historial de `redemptions` es la fuente de verdad. El contador `used` se actualiza con el mismo movimiento en la misma transacción. La auditoría conserva estados y motivos con el UUID de operación, sin credenciales. Las consultas de acceso y sus confirmaciones tienen un límite de 120 intentos por cuenta y minuto. Ante una denegación relevante, la escritura de auditoría se hace después de revertir los cambios de negocio. Resumen se actualiza por consulta autoritativa cada 30 segundos mientras está visible y tras las operaciones del módulo.

El registro financiero de Eventos guarda la fecha real, método, importe, responsable y referencia. Los pagos y reembolsos asociados a una jornada abierta también figuran en `pos_cash_movements`. Los pagos electrónicos fuera de jornada aparecen por mes de la fecha real en **Resumen** de Eventos y en el apartado correspondiente de **Caja y gastos**. Solo los movimientos de efectivo en Caja afectan el efectivo esperado.

Aplicar un anticipo a una cuenta del POS requiere una jornada vigente. La aplicación reduce el saldo de la cuenta y el recaudo permanece en el registro original. Los reembolsos ordinarios de reservas se limitan al anticipo disponible sin aplicar. Si hay que anular un consumo con un anticipo ya aplicado, usa el flujo de ajuste administrativo de Jornadas POS.

## Archivos y dependencias

- Código nuevo en `src/admin/events/` · `AdminEventsView.tsx`, `EventAccess.tsx`, `EventSettings.tsx`, `EventOrders.tsx`, `EventReservations.tsx`, `DigitalTicketPanel.tsx`, `events.repository.ts`, `events.domain.ts`, `events.ui.tsx` y esta guía. Pruebas nuevas en `scripts/events-domain.test.cjs`, `scripts/events-db.test.cjs` y `scripts/events-browser.test.cjs`.
- Cambios de integración en `src/routes/AppRouter.tsx`, `src/auth/RequireAdminAuth.tsx`, `src/auth/SupabaseAuthProvider.tsx`, `src/admin/AdminLayout.tsx`, `src/admin/AdminView.tsx`, `src/admin/AdminPosView.tsx`, `src/admin/README.md` y el directorio `src/admin/cash/` (`AdminCashView.tsx`, `SessionFinanceDetail.tsx`, `cash.domain.ts`, `sessionFinance.ts`). Las marcas de crédito y contratos viven en `operations.types.ts`, `database.types.ts` y `posOperationsRepository.ts`.
- `qrcode` genera la matriz localmente y `jsqr` la lee con imágenes de la cámara. `@types/qrcode` añade tipos. `playwright-core` y `pngjs` se usan solo en pruebas para controlar Chromium e inspeccionar el PNG descargado. Las dependencias y comandos están en `package.json` y `package-lock.json`. [node-qrcode](https://github.com/soldair/node-qrcode), [jsQR](https://github.com/cozmo/jsQR), [Playwright](https://playwright.dev/docs/network).

La suite de PostgreSQL cubre compras individuales y múltiples, emisión y reemisión, precios históricos, pagos pendientes y parciales, consumo parcial, agotamiento, rotación, revocación, rechazos, concurrencia, idempotencia, RLS, reservas, anticipos y corte operativo. La suite de Chromium cubre pantalla móvil, permisos y cierre de cámara, duplicación de clics, pérdida de respuesta antes y después del commit, y decodificación del PNG. Falta verificar la cámara y compartir archivos en dispositivos Android e iOS reales, así como el recorrido con Auth/PostgREST y Vault de un proyecto Supabase de QA.

`npm audit` informa alertas en dependencias del proyecto que ya estaban instaladas, entre ellas `xlsx`, `vite` y `postcss`. El módulo conserva sus versiones. En operación, asegúrate de que Recepción tenga conexión y de que el respaldo de Vault esté incluido en la recuperación.
