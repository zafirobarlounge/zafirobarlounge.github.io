# Administración ZAFIRO

El panel actual incluye catálogo, POS por mesas, preparación de cocina/bar, pagos y jornadas de venta.

[Eventos y Reservas](events/README.md) integra ventas, entradas digitales, control de acceso y reservas de mesas con Supabase y Caja. La guía incluye los permisos, las pruebas y el orden de instalación.

El módulo de [Caja y gastos](cash/README.md) añade base inicial, gastos por origen, aportes, retiros y arqueo integrado con las jornadas existentes. Requiere revisión y aplicación manual de su migración antes de desplegar el frontend.

El módulo de [Inventario](inventory/README.md) incorpora existencias auditadas, presentaciones de compra, solicitudes por área y consumo atómico al entregar en el POS. Requiere revisar y aplicar manualmente la migración 005 en QA antes de usar el frontend actualizado.

La documentación antigua que describía esta carpeta como placeholder dejó de representar la aplicación actual.
