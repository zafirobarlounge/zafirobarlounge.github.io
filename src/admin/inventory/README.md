# Guía operativa de Inventario

Ruta: `/admin/inventory`. La navegación **Existencias y solicitudes** también aparece en el POS para administración, caja, barra y cocina.

## Administración

1. Crea el artículo con una unidad base estable: unidad, gramo o mililitro; asigna barra/cocina, mínimo y objetivo.
2. Añade todas las presentaciones reales de compra, por ejemplo paquete x4 y paquete x6. El contenido siempre se expresa en la unidad base. El costo sugerido es opcional y solo precarga recepciones futuras.
3. Registra el primer conteo físico. Hasta entonces se muestra “Sin conteo inicial”; no se inventa un cero. Si conoces el costo unitario inicial puedes registrarlo; si no, la valoración queda “Sin costo conocido”.
4. Configura el consumo de cada producto del menú con uno o más artículos. Marca “Control parcial” cuando solo se miden algunos componentes.
5. Revisa solicitudes, conteos y daños. Aprobar una reposición no aumenta stock; la recepción sí.

### Importación inicial XLSX

En **Configuración** solo administración puede descargar la plantilla e importar un archivo `.xlsx`. El formato exacto es:

- `Articulos` incluye `codigo`, `nombre`, `area`, `unidad_base`, `tipo_uso`, `existencia_inicial`, `costo_unitario_inicial`, `minimo`, `objetivo`, `observaciones` y `activo`.
- `Presentaciones` incluye `codigo_articulo`, `presentacion`, `contenido`, `unidad`, `costo_sugerido`, `observaciones` y `activo`.
- `ConsumoMenu` incluye `producto_menu`, `codigo_articulo`, `cantidad_base`, `unidad`, `tipo_control` y `descontar_inventario`.
- `Pendientes`: `articulo_relacion`, `dato_faltante`, `motivo`; es informativa y no se importa.

Las unidades admitidas son `unidad`, `gramo` y `mililitro`. Las áreas se identifican por su código o nombre en el inventario. `producto_menu` debe contener la clave estable exacta de `menu_items`. Los archivos anteriores sin `descontar_inventario` se interpretan como `Sí`. Con `Sí`, la cantidad debe ser positiva y se usa para calcular el costo y descontar existencias. Con `No`, una cantidad positiva solo calcula costo y una cantidad vacía describe el componente. El Excel de configuración se exporta con las dos columnas de conteo inicial vacías.

La vista previa clasifica registros nuevos, actualizados y sin cambios. En los registros actualizados muestra los valores anteriores y nuevos. Confirmar ejecuta una transacción auditada e idempotente que aplica las filas incluidas en el archivo. El archivo revisable de Zafiro está en `data/zafiro-inventory-initial.xlsx`.

**Exportar inventario actual** permite descargar la configuración, el análisis `RentabilidadMenu` o ambos. El informe incluye todos los productos y calcula la rentabilidad bruta con los costos de la última compra real. Los márgenes calculados con un costo parcial se identifican como estimaciones parciales. La importación ignora esta hoja y requiere las hojas de configuración.

## Caja

Caja consulta existencias, último costo real de compra y valor contable rastreado, registra conteos iniciales/correcciones compensatorias, recibe compras y revisa reportes. Al recibir, selecciona una presentación, cantidad de paquetes y costo real por paquete; también puede usar unidad base con total de línea o costo unitario. La vista previa muestra conversión, total y costo base. Puede enlazar un gasto existente por UUID. La recepción nunca genera el gasto automáticamente. El costo sugerido de la presentación solo precarga el formulario y no cambia el costo vigente hasta registrar una recepción con costo conocido.

Existencias permite buscar por nombre o código, filtrar por área, estado y falta de mínimos u objetivos, y ordenar por nombre, prioridad, existencia o costo. El orden por existencia compara cantidades dentro de cada unidad base. La fila de un artículo permite abrir su conteo inicial, corrección o recepción según corresponda.

Los filtros se conservan al cambiar de pestaña y se pueden restablecer en cada vista. Los indicadores superiores abren el listado correspondiente. Las entradas muestran el pago y el total en el resumen, con observaciones y equivalencias por presentación en el detalle.

Un reporte de conteo físico admite varios artículos de la misma área. Al revisarlo se muestra el saldo registrado en el momento del reporte, la cantidad observada y la diferencia cuando se conocen ambos valores. La aprobación sigue el flujo habitual.

El historial permite filtrar por artículo, área asignada actualmente, movimiento, responsable y fechas de Bogotá. El CSV conserva sus columnas y respeta la selección. La consulta histórica proporciona referencias de pedidos y de líneas de solicitud cuando están disponibles. Los identificadores de compra o recepción que el servicio no devuelve quedan pendientes de una ampliación del contrato de lectura.

La procedencia distingue la valoración inicial de una compra y el costo sugerido de una presentación del último costo comprado. El historial guarda si se registró un costo inicial. Distinguir un estimado de un costo inicial conocido requeriría registrar explícitamente esa procedencia.

La búsqueda de entradas y reportes recorre páginas del servicio hasta completar la página de coincidencias. En historiales extensos, una búsqueda muy selectiva puede consultar varias páginas. Para mover esos filtros al servidor haría falta ampliar las lecturas existentes.

## Barra y cocina

Cada área ve solo sus artículos y no ve costos. El recorrido es: consultar existencia → crear solicitud/conteo/daño → guardar borrador o enviar → ver estado. Enviar no cambia la existencia. Administración o caja decide la aprobación.

En el POS, las pestañas operativas **Bar** y **Cocina** incluyen **Inventario del área** debajo de la cola de preparación. El bloque inicia cerrado y consulta inventario solo al pulsar **Ver inventario** por primera vez; ocultarlo y volverlo a abrir conserva los datos mientras el workspace siga montado. **Actualizar** y el envío de un reporte vuelven a consultar. El contenido permite buscar y filtrar por estado, muestra primero los reportes recientes de esa misma área y después los artículos. Los artículos compartidos aparecen en ambas pestañas. Desde este panel los tres tipos de reporte se envían directamente a revisión; no ofrece recepciones, ajustes, configuración ni datos de costos.

Las solicitudes de reposición usan las presentaciones activas del artículo. Una presentación se selecciona automáticamente; si hay varias se elige una, y si no hay ninguna se solicita directamente en unidad base. La cantidad equivalente en unidad base sigue siendo la autoridad para aprobación y recepción. La línea conserva además un snapshot versionado con presentación, contenido y paquetes solicitados para que cambios posteriores de configuración no alteren lo pedido.

## POS

Al entregar, el POS descuenta una sola vez la receta vigente y guarda una copia de sus componentes y del último costo real vigente. El producto sin receta se entrega normalmente y se identifica como sin seguimiento. Una alerta de posible agotado o control parcial informa, pero no oculta productos ni bloquea ventas. En recetas parciales se muestra el costo vigente de los componentes controlados y solo se incluyen los componentes configurados.

Si se anula una unidad ya entregada, se debe distribuir cada componente entre devolución disponible, merma, consumo interno/cortesía y consumo del cliente. Solo la parte recuperable vuelve a existencias usando el costo snapshot original; las demás clasificaciones no descuentan ni valoran por segunda vez. Antes de entregar, una cancelación normal no devuelve stock. Un daño físico en preparación se reporta como daño separado.

Cada recepción con costo conocido reemplaza el costo operativo vigente por su costo real por unidad base. Recepciones sin costo, conteos, correcciones y devoluciones no lo cambian. Las ventas futuras usan ese valor y lo congelan en el consumo y movimiento, por lo que una compra posterior no recalcula ventas anteriores.

El promedio ponderado móvil continúa como dato contable e histórico para mantener compatibilidad con la valoración existente. Las salidas conservan ese promedio aunque el saldo quede en cero o negativo. Una recepción con saldo previo `<= 0` reinicia el promedio contable con su costo real; una cantidad positiva cuyo costo anterior se desconoce permanece sin valoración en vez de asumir cero. Ese promedio ya no se usa como costo operativo actual.

## Correcciones

El historial no se edita. Un error se corrige con un movimiento compensatorio y motivo. Las ventas anteriores a la activación no se recalculan. Los archivos `data/inventory-initial-suggestions.*` son material de revisión, no una carga automática.
