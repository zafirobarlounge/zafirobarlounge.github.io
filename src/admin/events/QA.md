# Prueba de Eventos y Reservas para el viernes 4 de diciembre

## 1. Qué correr en Supabase

1. En el Dashboard selecciona el **proyecto de pruebas**, separado de la aplicación que cobra en ZAFIRO. Confirma que su referencia sea distinta a la de producción. Si solo tienes producción, detente y confirma primero cómo se creará el proyecto de pruebas.
2. En **SQL Editor → New query**, pega y ejecuta completo [`scripts/events-qa-preflight.sql`](../../../scripts/events-qa-preflight.sql). Solo lee metadatos y termina con `rollback`. Devuelve el estado de Caja y POS, Vault y el módulo. Comparte la referencia de QA y las columnas de resultado. Deja las claves, contraseñas y tokens en tu equipo.
3. Si el proyecto de QA es nuevo, carga primero `supabase/schema.sql` y `supabase/pos-schema.sql`. Aplica después las migraciones previas del repositorio por fecha, hasta `202611220006_pos_print_review_metadata.sql`. `202609270001_cash_preflight.sql` es diagnóstico. Para una base de QA existente, conserva su historial de migraciones y verifica el esquema faltante por separado.
4. En el Dashboard de QA verifica **Vault**. El diagnóstico debe mostrar `vault_disponible` y `vault_crear_secreto` verdaderos. En **Data API → Exposed schemas** verifica que `vault` y `zafiro_events` no estén expuestos. En la fila `vault.decrypted_secrets`, tanto `anon_lee` como `usuario_lee` deben ser falsos. La primera migración crea su propio secreto. [Vault](https://supabase.com/docs/guides/database/vault), [seguridad de la Data API](https://supabase.com/docs/guides/api/securing-your-api).
5. Si el diagnóstico muestra que Eventos y Reservas **todavía no está instalado** y los prerrequisitos están presentes, pega y ejecuta el contenido completo de cada archivo, en una consulta nueva y en este orden. Si cualquiera falla, conserva el error y detente antes del siguiente. En un ambiente existente, aplica solo las migraciones pendientes. Los nuevos formularios necesitan la quinta. Los filtros y la disponibilidad de mesas necesitan la sexta.

| Orden | SQL |
| --- | --- |
| 1 | [202611300001_events_reservations_schema.sql](../../../supabase/migrations/202611300001_events_reservations_schema.sql) |
| 2 | [202611300002_events_cash.sql](../../../supabase/migrations/202611300002_events_cash.sql) |
| 3 | [202611300003_events_commands.sql](../../../supabase/migrations/202611300003_events_commands.sql) |
| 4 | [202611300004_events_queries.sql](../../../supabase/migrations/202611300004_events_queries.sql) |
| 5 | [202611300005_events_form_workflows.sql](../../../supabase/migrations/202611300005_events_form_workflows.sql) |
| 6 | [202611300006_events_workspace_reads.sql](../../../supabase/migrations/202611300006_events_workspace_reads.sql) |
| 7 | [202611300007_events_duplicate.sql](../../../supabase/migrations/202611300007_events_duplicate.sql) |
| 8 | [202611300008_events_independent_payments.sql](../../../supabase/migrations/202611300008_events_independent_payments.sql) |

La primera migración habilita RLS explícitamente en sus 12 tablas privadas. Pega el archivo completo, desde `begin;` hasta `commit;`, y ejecuta con **Run**. Si el editor sigue mostrando la advertencia de RLS para ese archivo completo, **Run without RLS** ejecuta el SQL tal cual, incluidos sus `ENABLE ROW LEVEL SECURITY`.

6. Ejecuta de nuevo el diagnóstico. Espera `escaneo_de_un_solo_uso = true`, RLS en las tablas privadas, lectura y escritura de usuarios rechazadas en ese esquema, y seis RPC con `usuario_ejecuta = true` y `anon_ejecuta = false`. La prueba con cuentas reales sigue siendo necesaria.

Si ya aplicaste las cuatro migraciones, ejecuta [`scripts/events-qa-verify.sql`](../../../scripts/events-qa-verify.sql) en el SQL Editor de QA. La fila debe mostrar 12 tablas privadas, 12 con RLS, seis RPC con los permisos esperados y los tres indicadores booleanos en `true`. El resultado es apto para compartir. La consulta comprueba que los registros de claves apuntan a Vault sin leer ni mostrar sus secretos.

## 2. Cuentas y prueba funcional en QA

En **Authentication → Users** prepara cuentas de prueba. Usa las tablas existentes `admin_users`, `staff_profiles` y `staff_role_assignments` para aprovisionarlas con el modelo habitual. Configura en el equipo de pruebas `VITE_SUPABASE_URL` y `VITE_SUPABASE_ANON_KEY` con la URL y la clave pública de QA. La segunda variable admite la clave publicable del proyecto o la clave `anon` existente. Inicia localmente con `npm run dev -- --host 127.0.0.1 --mode qa`. Comprueba la referencia del proyecto utilizado antes de abrir sesión. Para celulares se requiere una URL HTTPS de QA accesible desde los dispositivos. Si aún no hay una, la prueba física queda pendiente.

| Cuenta | Resultado esperado en el panel |
| --- | --- |
| Admin | Las seis pestañas. Puede asignar permisos y regenerar un QR |
| Caja activa con `cashier` | Eventos y Entradas. Puede vender, confirmar pagos y descargar. Rotación y Recepción requieren permisos explícitos |
| Recepción con solo `access` de un evento | Ve Control de acceso para el evento asignado. Buscar una compra por número muestra solo el estado |
| Mesero con `view_reservations` | Solo Reservas del módulo. Ve las mesas que tiene asignadas, con datos reducidos |
| Cocina, Bar y visitante | Sin acceso al módulo. El visitante va al inicio de sesión |

Para probar manualmente con la configuración local que ya apunta a QA, inicia `npm run dev -- --host 127.0.0.1 --port 5173 --strictPort` y abre `http://127.0.0.1:5173/admin/events`. Inicia sesión en el navegador con las cuentas de testing existentes y sigue el recorrido en la aplicación. La prueba manual usa la configuración habitual del frontend.

### Ensayo automático opcional con cuentas reales

Prepara un evento exclusivo de pruebas con nombre que empiece por `[QA] `, estado de ventas abiertas, ventanas de venta e ingreso vigentes, dos cupos libres y una sola tarifa activa pagada sin preventa. Abre la jornada actual de Caja de QA y registra su base. Usa cuentas distintas para Admin, Caja y Recepción. Asigna a Recepción únicamente `access` para ese evento.

Guarda estas variables en `.env.events-qa.local` en la raíz del repositorio. El archivo está excluido de Git. Usa solo la clave pública de QA y las contraseñas de sus cuentas de prueba.

```dotenv
EVENTS_QA_REF=referencia_del_proyecto_de_pruebas
EVENTS_QA_PRODUCTION_REF=referencia_del_proyecto_en_vivo
EVENTS_QA_PUBLIC_KEY=clave_publica_de_QA
EVENTS_QA_EVENT_ID=uuid_del_evento_de_prueba
EVENTS_QA_ADMIN_EMAIL=
EVENTS_QA_ADMIN_PASSWORD=
EVENTS_QA_CAJA_EMAIL=
EVENTS_QA_CAJA_PASSWORD=
EVENTS_QA_RECEPCION_EMAIL=
EVENTS_QA_RECEPCION_PASSWORD=
EVENTS_QA_SIN_PERMISO_EMAIL=
EVENTS_QA_SIN_PERMISO_PASSWORD=
```

Puedes omitir `EVENTS_QA_PUBLIC_KEY` si la configuración de la aplicación ya apunta exactamente a la referencia de QA. Para copiar el identificador del evento, ejecuta `select id, title from zafiro_events.events where title like '[QA] %' order by created_at desc;` en el SQL Editor de QA.

La cuarta cuenta es opcional. Si dejas ambos campos `EVENTS_QA_SIN_PERMISO_*` vacíos, el ensayo retira temporalmente el permiso de Recepción para el evento exclusivo, comprueba la denegación con la sesión autenticada y restaura el mismo permiso. Si Recepción tiene acceso a otro evento de pruebas, verifica la denegación para el evento del ensayo y conserva los demás permisos. Si la conexión falla durante ese paso, verifica el permiso de Recepción en QA antes de repetir.

Ejecuta `npm run test:events:qa`. Comprueba Auth, la Data API, el alcance de las cuentas, la emisión y rotación de un QR, el pago idempotente y dos consumos parciales. Crea una compra sintética en QA y conserva su rastro. Si la conexión falla tras mostrar el identificador del ensayo, revisa Historial en QA antes de repetirlo. Comparte solo las líneas de resultados, sin el archivo de entorno. El PNG, la cámara y el uso compartido se prueban desde la aplicación.

### Recorrido en la aplicación

Con Admin abre un evento de prueba y Caja en la jornada actual de QA. Registra una compra pendiente de **dos entradas**, confirma su pago, descarga el PNG, reabre la entrada y comprueba que el QR sea el mismo. Regenera el QR y descarga otro PNG. En Recepción verifica que el QR anterior se rechace. Escanea el nuevo, autoriza una persona, vuelve a escanear, autoriza la segunda y verifica que el tercer intento indique **QR agotado**. Comprueba en Caja que existe un solo recaudo por la compra y que el escaneo no agregó movimientos. En Historial deben aparecer emisión, rotación y dos ingresos.

Para la prueba de PostgREST, utiliza sesiones de esas cuentas con la **clave pública de QA** y deja fuera la clave `service_role`. Con los UUID de la compra y del evento sintéticos, verifica las denegaciones siguientes y confirma que ningún contador ni saldo se movió. Revisa los resultados en el navegador o el cliente local, sin sacar tokens ni JWT del equipo de pruebas.

- Con visitante, la Data API debe rechazar los RPC del módulo. Con Recepción, rechaza la descarga de tokens, el pago, la rotación y la lectura de las entradas por finanzas. Un QR de otro evento autorizado a otro equipo tampoco debe funcionar.
- Las peticiones directas al esquema `zafiro_events` deben ser rechazadas. Comprueba lectura de tokens y escrituras en `orders`, `ticket_types` y `redemptions` desde una sesión de Caja. Verifica también que un recaudo no se pueda adjuntar por API como si fuera un crédito POS en `public.pos_payments`.
- Una consulta por número nunca debe devolver `proof`. Una autorización sin prueba válida, con otra cuenta, con prueba vencida o con una prueba ya usada bajo un ID nuevo se rechaza. Una repetición exacta del ID original devuelve el resultado existente. Prueba también cantidad decimal o superior a lo disponible y precio alterado desde Caja.

## 3. Prueba física breve

Haz la secuencia en **Chrome de Android** y **Safari de iOS**, con una compra nueva de dos entradas por navegador y el QR en otra pantalla o impreso.

1. Abre **Control de acceso**. Deniega la cámara la primera vez. Comprueba el mensaje y que el número de compra permite consultar el estado sin ofrecer autorización. Concede el permiso desde los ajustes del sitio y vuelve a abrir la cámara.
2. Comprueba la cámara trasera y el enfoque con luz similar a la del local. Prueba un QR impreso y en pantalla con brillo normal. Aleja y acerca el código hasta que enfoque. Mantén el primer QR en cuadro y confirma que solo aparezca una consulta.
3. Autoriza **1**, verifica el aviso de la manilla y **1 disponible**. Vuelve a escanear y autoriza **1**. Escanea de nuevo y comprueba el rechazo. Cambia de pestaña o vuelve desde otra app mientras la cámara esté abierta y verifica que se pueda abrir de nuevo. [Permisos y cámara en HTTPS](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia).
4. En una compra separada, corta la red durante una autorización. El teléfono debe mostrar un resultado pendiente hasta recuperar la misma operación. Confirma también que el PNG se guarda y que se puede compartir cuando el navegador ofrece esa opción. [Compatibilidad al compartir archivos](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/canShare).

Anota modelo, versión del sistema, navegador, hora, paso y resultado. Para un fallo, adjunta una captura sin QR legible ni datos del comprador.

## 4. Pago ya registrado en Caja

Comprueba primero si ya existe **una compra del módulo que figura pagada**. En ese caso abre la entrada y descarga el QR existente.

Si el recaudo ya figura como **aporte de efectivo de Caja** y corresponde íntegramente al mismo pago, Admin verifica el soporte y busca su ID en la exportación del detalle de Caja. En la compra pendiente o el detalle de la reserva, usa **Vincular aporte de Caja** con ese ID, el importe exacto y el motivo. La operación funciona para jornadas abiertas o arqueadas. El aporte queda vinculado una sola vez y conserva el arqueo original. Usa este flujo únicamente si el aporte representa ese mismo pago.

Para un movimiento electrónico ya registrado en Eventos o Reservas, abre el detalle, elige **Conciliar** e indica la referencia del extracto o comprobante. Comprueba que el estado cambia a **Conciliado** y el recaudo total conserva su valor.

### Recaudos independientes y eliminación de una jornada en QA

1. En una copia aislada, comprueba la estructura de la migración 008 con la consulta siguiente. Ambos valores deben ser no nulos. Aplica después `202612100002_events_independent_cash_without_session.sql` sobre la versión que ya incluye `202612100001_delete_reconciled_sales_session.sql`.

   ```sql
   select to_regprocedure('zafiro_events.post_cash(uuid,uuid,uuid,text,bigint,text,text,text)'),
          to_regclass('zafiro_events.event_settlements_financial_date');
   ```

2. Sin Caja abierta, confirma una entrada en efectivo y un anticipo con Nequi y referencia. Comprueba su fecha, usuario e importe en Eventos. Abre Caja y verifica que el saldo inicial excluye ambos pagos. Cobra otra entrada en efectivo y comprueba que ahora incrementa el efectivo esperado.
3. En la copia de QA, guarda la fila completa de la compra #13, su evento, su settlement y el movimiento de $80.000. Guarda también la segunda jornada del 04/12 y sus 9 pedidos y 12 pagos. Anota los UUID para consultar por ID después del borrado.
4. Como superadmin, elimina desde el historial la jornada cerrada que solo tiene el recaudo. Comprueba que desaparecieron la jornada y su fila de `pos_cash_registers`. Compara las filas guardadas: en el movimiento solo cambian `sales_session_id` a NULL y `origin` a `business`. En el settlement, `sales_session_id` pasa a NULL y `detached_session_id` conserva el UUID de origen. El resto debe coincidir, incluidos evento, compra y registros de la segunda jornada.
5. Repite en QA con un movimiento ordinario o un ajuste. Comprueba que se rechaza la eliminación y que se conservan el arqueo y todos los vínculos.
