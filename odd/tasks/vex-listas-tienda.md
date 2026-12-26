# Vex consulta, crea y edita las listas de la tienda (vexh-7)

## Specs

**Historia.** Como dueño en el panel de la tienda, quiero pedirle a Vex que consulte, cree o cambie mis listas (categorías de gasto, tarifas, cajas…) por su nombre, para no ir pantalla por pantalla.

- **S1 · Consultar.** Cada lista que hoy se pide por número interno tiene su consulta, con el permiso de lectura de su pantalla, búsqueda por nombre y aviso de cuántas faltan por mostrar.
- **S2 · Crear y editar.** Hasta 100 elementos en una tarjeta. La tarjeta muestra todos los elementos con antes y después, y nombres en vez de números. Nada se guarda sin aprobar.
- **S3 · Dudosos aparte.** Repetido, de otra tienda, sin permiso o con un dato inválido: se aparta con su razón y no frena a los demás.
- **S4 · Mismo camino que la pantalla.** Mismos permisos (crear y editar por separado), mismos servicios, mismos bloqueos por tipo de negocio.
- **S5 · Lo que se aprobó.** Si algo cambió entre la tarjeta y la aprobación, ese elemento no se toca. Al final se vuelve a leer y se responde con lo que quedó.
- **S6 · Deshacer.** Un cambio vuelve a su valor anterior; lo creado se desactiva o archiva. No pisa cambios posteriores. Nunca borra de forma definitiva.
- **Fuera:** dinero ya registrado, permisos de usuarios, facturación electrónica, borrados definitivos, cuentas contables de cada lista.

**Se reutiliza:** `bulk-write.helpers.ts` (vexh-4), `tool-page.ts`, `read-back`, `propose_write_batch` (tarjeta y Deshacer), los servicios y DTO de cada pantalla. Sin migraciones ni permisos nuevos.

## Tasks

- [x] T1 · Fábrica común `store-list.factory.ts` y su prueba (S1 a S6).
- [x] T2 · Bloqueo por tipo de negocio compartido con las pantallas (S4).
- [x] T3 · Listas de operación.
- [x] T4 · Listas de hospedaje, cocina, estaciones, planta y flujos.
- [x] T5 · Listas contables (presupuestos, categorías de activos).
- [x] T6 · Consultas que faltaban (tarifas, prestadores, solicitudes, envíos, retenciones, liquidaciones, devoluciones, vehículos, medios de pago).
- [x] T7 · Catálogo: fichas, búsqueda, lecturas en paralelo, scripts, CI y skill.

## Log

- 2026-12-24 · Hecho T1 a T7: 25 consultas nuevas y 19 herramientas que crean y editan, conectadas en 24 módulos. Sin migraciones ni permisos nuevos.
- 2026-12-24 · La prueba de deshacer encontró que los montos volvían como texto y el servicio los rechazaba; corregido en la fábrica.
- 2026-12-24 · Sin Deshacer para lo creado en categorías de gasto, categorías de activos y presupuestos: quitarlo sería un borrado definitivo.
- 2026-12-24 · Comparte `bulk-write.helpers.ts` y el tope de 100 registros con vexh-4 (#2114), copiados sin cambios para que las ramas unan.
- 2026-12-24 · Corrección 1: lo aprobado ya no se rechaza solo (el lote reordena las claves al guardarse). Avisos de «sin impuesto» en habitaciones y estaciones, presupuestos solo en cuentas que reciben movimientos, límites de membresía que se pueden quitar, aviso de a cuál predeterminado reemplaza y relectura antes de reemplazar un registro entero.
- 2026-12-24 · Las tarifas de precio (mayorista, caja x12) solo ganan consulta: crear y editar ya existe en `manage_price_tiers`. Pasarlas a la fábrica cambia sus permisos y su manejo de precios, y va en una unidad aparte.
- 2026-12-24 · Corrección 2: pantallas de cocina y cajas se desactivan con el permiso y la ruta de su pantalla, y nunca con turno abierto. La tarjeta y Vex dicen qué no se guardó y por qué. Se aparta el presupuesto repetido, la tarjeta nombra la variante de una adición y Deshacer ya no pisa un dato que otra persona cambió después.
