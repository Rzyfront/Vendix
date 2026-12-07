# RUNBOOK — Relleno de `accounting_entry_lines.store_id` (post-deploy)

**Ticket:** QUI-1146 (origen: FT1 · M6, release del 5-dic, PR #1662)
**Código:** `src/scripts/accounting/backfill-accounting-entry-line-store.ts` (+ `.logic.ts`)
**Bloqueante:** no. Los reportes ya leen `COALESCE(línea.store_id, asiento.store_id)`; el relleno solo deja el dato exacto en la línea.

## Qué hace

Copia `accounting_entries.store_id` a sus líneas que tienen `store_id IS NULL`. Recorre la clave primaria en lotes (5.000 ids por defecto, máximo 20.000), cada lote en su propia transacción y con pausa entre lotes (200 ms por defecto): nunca bloquea la tabla entera.

- **Idempotente:** solo toca líneas con `store_id IS NULL`. Una segunda corrida encuentra 0 pendientes y no escribe.
- **Reanudable:** si se corta, se vuelve a correr (o se pasa `--from-id=<último id>`).
- **Dry-run por defecto:** sin `--run` solo cuenta.

## Producción (dentro del contenedor)

El script va compilado en la imagen (`dist/src/scripts/accounting/…`); no necesita `ts-node` ni archivos fuera de `dist/`. Usa el `DATABASE_URL` del contenedor y abre una sola conexión.

```bash
# Contenedor activo (blue/green; cae al legado vendix-backend)
API=$(sudo docker ps --filter "name=^/vendix-backend-(blue|green)\$" --filter status=running --format "{{.Names}}" | head -1); API=${API:-vendix-backend}

# 1. Dry-run: cuántas líneas faltan
sudo docker exec -i $API node dist/src/scripts/accounting/backfill-accounting-entry-line-store.js

# 2. Aplicar en ventana tranquila
sudo docker exec -i $API node dist/src/scripts/accounting/backfill-accounting-entry-line-store.js --run

# Más suave si hay carga
sudo docker exec -i $API node dist/src/scripts/accounting/backfill-accounting-entry-line-store.js --run --batch-size=2000 --pause-ms=500

# 3. Verificar: debe decir "0 líneas por rellenar"
sudo docker exec -i $API node dist/src/scripts/accounting/backfill-accounting-entry-line-store.js
```

Equivalente con npm dentro del contenedor: `npm run migrate:accounting-line-store:prod -- --run`.

Salida esperada al aplicar: un log por lote y al final `APLICADO: <n> líneas en <m> lotes; pendientes 0.` Código de salida 1 ante cualquier error (el lote en curso se revierte solo; los anteriores quedan aplicados y se reanuda corriendo de nuevo).

## Desarrollo

```bash
npm run migrate:accounting-line-store -w apps/backend               # dry-run
npm run migrate:accounting-line-store -w apps/backend -- --run      # aplicar
```

> El comentario de la migración `20270207090200_backfill_accounting_entry_line_store` cita la ruta vieja `scripts/…`; no se edita (cambiaría su checksum). La ruta vigente es la de este runbook.
