---
name: vendix-query-budget
description: >
  Las 50 acciones rápidas de Vendix (cobrar, mesas, cocina, órdenes, reportes): qué revisar antes de tocarlas, topes de consultas del CI y qué mirar al publicar. Trigger: falla «Topes de consultas», editar esas acciones, pantalla lenta, N+1.
license: MIT
metadata:
  author: rzyfront
  version: "1.0"
  scope: [root]
---

# Acciones rápidas y topes de consultas (QUI-1396)

Metas en producción: abrir o consultar < 200 ms promedio y < 400 ms en el 5 % más lento; cobrar o pagar < 350 y < 700; cocina y plano < 60 y < 150.
El número que se vigila es **cuántas veces va a la base cada acción**, contando lo que sigue haciendo después de responder (menos la revisión fiscal que se programa para 5 s después, que se anula en la prueba): cada ida cuesta red, y con carga hace fila por una de las 20 conexiones.

## Antes de tocar una de estas acciones

1. **Mira si está en la lista:** `BUDGET` en `apps/backend/src/testing/query-budget/query-budget.postgres.integration.spec.ts`. Iniciar sesión no está: no se toca por velocidad.
2. **Nada de consultas dentro de un `for`/`map` por línea.** Lee todo con `in` antes y guarda junto. Para existencias, usa lo que ya hay: `runStockBatch` / `stockBatchOf` (`inventory/shared/helpers/stock-batch.helper.ts`).
3. **Lecturas independientes a la vez:** `startRead` (`src/common/utils/start-read.util.ts`) o `Promise.all`, solo fuera de una transacción. Se esperan en el mismo orden de antes para que gane el mismo error.
4. **No saques de la transacción** nada que deba quedar junto: dinero, existencias, numeración de factura.
5. **Candados siempre en el mismo orden:** sesión de caja → orden → pagos → existencias; en cocina, ticket → plato. Uno nuevo en otro orden es un bloqueo mutuo. Un doble toque se corta con un candado o un `updateMany` con el estado esperado, no leyendo antes.
6. **Sin memoria temporal** en dinero, inventario, permisos ni estado de una orden.
7. **Lo que pase a segundo plano** debe sobrevivir a un reinicio (cola o fila pendiente, no una promesa suelta).
8. **La respuesta no cambia:** antes de quitar un campo busca quién lo usa (web, app, Vex, API pública, impresión). Define el orden con desempate por `id`.
9. **Tienda en cada consulta**, también en las agrupadas y en SQL directo.

## Si falla «Topes de consultas»

El mensaje trae las consultas más repetidas: casi siempre la nueva está ahí, una vez por producto. Junta o quita. Sube el tope solo si la consulta es necesaria y dilo en el PR. Si bajaste consultas, **baja el tope**.

## Si falla «ninguna búsqueda recorre entera una tabla grande»

La misma prueba pide a Postgres el plan de cada búsqueda de esas acciones (QUI-1439) y falla si en una tabla de `BIG_TABLES` ningún índice ayuda. Filtra por una columna con índice o crea uno. Ojo con lo que parece indexado y no lo está:

- Un índice parcial (`WHERE type = 'refund'`) no sirve si Prisma manda ese valor como parámetro de un enum.
- `OR` entre columnas o dentro de un JSON abre todas las filas de la tienda: pártelo en `UNION ALL` de ramas que no se crucen.
- La prueba ve si **hay** índice, no si es el mejor: uno que solo filtra por tienda pasa y aun así puede leer 70.000 filas. Con datos grandes, mira `EXPLAIN (ANALYZE, BUFFERS)`.

Índice nuevo: `@@index` en `schema.prisma` si Prisma lo sabe expresar, y su migración con **una sola** instrucción `CREATE INDEX CONCURRENTLY IF NOT EXISTS`. Los parciales o por expresión van solo en la migración; la prueba los toma de ahí. Una excepción se anota en `WITHOUT_INDEX` con su porqué.

Tareas programadas: nunca leas los ajustes de todas las tiendas en cada vuelta; busca primero qué tiendas tienen algo pendiente.

Correrlo necesita Redis y una base recién creada llamada `vendix_test`, con esquema y sin datos (mismos pasos que «Backend Workflows Postgres» en `ci.yml`):

```bash
cd apps/backend
VENDIX_DESTRUCTIVE_E2E=1 QUERY_BUDGET_PRINT=1 QUERY_BUDGET_REDIS_PORT=<puerto> \
DATABASE_URL=postgresql://…@localhost:<puerto>/vendix_test \
npx jest --runInBand --forceExit --config jest.isolated.config.js \
  --runTestsByPath src/testing/query-budget/query-budget.postgres.integration.spec.ts
```

`QUERY_BUDGET_PRINT=1` imprime la cifra de cada acción; en GitHub sale siempre en el registro. Acción nueva: agrégala a `BUDGET` y a `measure()`; si depende de cuántos productos haya, mídela con 20.

## Al publicar: qué mirar

**Antes.** Los índices se crean con `CONCURRENTLY`: no bloquean ventas, pero en tablas grandes tardan. Si uno se corta queda inválido y no sirve. Esta consulta (solo lectura) debe salir vacía:

```sql
select c.relname from pg_index i join pg_class c on c.oid = i.indexrelid where not i.indisvalid;
```

**La primera hora y al día siguiente**, en Súper admin → Monitoreo del Servidor, comparando el mismo día y hora de la semana anterior:

| Mirar | Bien | Si no |
|---|---|---|
| Rutas más lentas: cobrar, pagar, abrir orden, plano, cocina | dentro de la meta | abre la ruta en «Últimas respuestas lentas» |
| Alertas «Respuesta lenta» de vender, cobrar, cancelar, cocina, mesas o caja (más de 3 s) | ninguna | trae la «Consulta más lenta»: búscala en el código por su tabla y filtro |
| Últimas respuestas lentas: en qué se fue el tiempo | pocas, y no siempre la misma ruta | mucha espera por conexión = fila; muchas consultas = una por línea; mucha base = falta un índice |
| Respuestas abandonadas (la persona se fue antes) | no suben | busca la ruta que las concentra |
| Conexiones a la base | lejos de 80 (alarma) | no subas `DATABASE_POOL_MAX` sin sumar API + proceso de fondo |
| Errores 503 «intenta de nuevo» al cobrar o en mesas | casi ninguno | dos acciones se pelean la misma existencia |
| Facturas en «emitiendo» más de unos minutos | ninguna | revisa el reintento de facturas |

Un dato que no cuadra (existencias, caja, factura) pesa más que cualquier tiempo: se revierte primero y se investiga después.
