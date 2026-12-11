-- Numeración POR TIENDA · corrección de datos (Kava 11 org 94, Gorrero Licores
-- org 49 y demás series sin tienda). Corre DESPUÉS de
-- 20270307090000_invoices_unique_number_per_store (orden por timestamp): con el
-- índice por organización borrado, la NCVS5 de la tienda 122 ya no choca con la
-- NCVS5 de la tienda 138 (tiendas y NIT distintos).
--
-- DATA IMPACT:
-- Tables affected: invoice_resolutions (invoices: 0 filas; ningún documento
--   emitido se modifica; nada se borra)
-- Expected row changes (estado de prod verificado en solo lectura 2026-12-09):
--   Paso 1 · UPDATE 1 fila: id 44 (org 94, NCVS nota crédito, store_id NULL,
--            entidad 115) → store_id 138, is_active false. Conserva su cursor
--            (7 al 10-dic: NCVS5, NCVS6 y NCVS7 aceptadas por la DIAN, tienda
--            138).
--   Paso 2 · INSERT 2 filas: series internas NCKK (credit_note) y NDKK
--            (debit_note) de la tienda 138, entidad 115. P7: su cursor arranca
--            en el último número ya usado con ese prefijo en la organización
--            (0 al 10-dic: no hay documentos NCKK/NDKK → empiezan en 1).
--   Paso 3 · UPDATE 7 filas: series con store_id NULL cuya entidad (modo
--            STORE) es de una sola tienda y que ninguna otra tienda usó:
--            14→97, 15→97 (org 75), 19→96 (org 74), 22→105 (org 82),
--            28→74 y 34→114 (org 49, Gorrero), 32→115 (org 89).
--            Excluye la plataforma (org 1: 9, 10, 12, 16, 40, 41), que factura
--            en subscription_invoices. Las ambiguas no se tocan: RAISE NOTICE.
--            Sella también series ARCHIVADAS (no filtra archived_at): es
--            propiedad, no reactivación —no reabre nada— y el conteo «esperadas
--            7» las incluye.
--   Paso 4 · solo lectura: verifica que la #37 (NDVS) siga en la tienda 122.
--   Paso 6 · P7 «números quemados» (Rafael, 10-dic): en las orgs 94 (Kava 11 /
--            K&K) y 49 (Gorrero), el cursor de cada serie pasa al último número
--            ya usado con SU prefijo en TODA la organización (cualquier
--            resolución, tienda o serie compartida), dentro de su rango, si va
--            por detrás. Nunca baja un cursor. Excluye SETP (set de pruebas).
--            Esperado (prod 10-dic): UPDATE 2 filas —
--            #38 Kava 11 NCVS 6 → 7 (NCVS5-7 los aceptó la DIAN con la #44
--            de K&K: su próxima NC es NCVS8);
--            #29 Gorrero Licores NCVS 2 → 3 (NCVS3 lo tiene un documento de
--            Gorrero Club, #35: su próxima NC es NCVS4).
--            Las demás (#44 7, #35 3, #28/#34 NC 2, LKVS #39 100017 y #43 7,
--            GGVS/GLVS) ya están en su último usado: sin cambio.
--   Paso 5 · Series sin tienda con asignación en invoice_resolution_establishments:
--            · asignadas a UNA sola tienda (de la misma organización) y que
--              ninguna otra tienda usó → UPDATE store_id = esa tienda;
--            · asignadas a VARIAS tiendas → NO se tocan: quedan como rango
--              COMPARTIDO (cada tienda asignada la consume hasta agotarla, con
--              candado por resolución + CAS en el generador) y se listan con
--              RAISE NOTICE para revisarlas en el panel.
--            Conteo: la migración imprime cuántas selló y cuántas quedaron
--            multi-asignadas. No verificado contra prod en esta corrección (sin
--            acceso autorizado a prod); el flujo de alta F8 permitía asignar
--            una resolución a varias tiendas, así que pueden existir.
--            Excluye la plataforma (org 1).
-- Destructive operations: ninguna (sin DELETE, sin DROP, sin TRUNCATE).
-- FK/cascade risk: ninguno (solo UPDATE de store_id / is_active e INSERT).
--   No toca índices (los de contabilidad los borró 20270306090100).
-- Guards: cada paso actúa solo si la fila está EXACTAMENTE en el estado
--   esperado (organización, entidad, tipo, prefijo, store_id NULL, ninguna
--   factura de otra tienda); si no, no hace nada y deja RAISE NOTICE.
--   El cursor de la #44 no se usa como guarda: la tienda 138 sigue emitiendo
--   hasta el despliegue (pasó de 5 a 6 el 9-dic) y la corrección es la misma.
-- Idempotency: re-ejecutar no cambia nada (las guardas ya no coinciden, el
--   INSERT usa NOT EXISTS y el Paso 6 solo adelanta cursores que van por
--   detrás).
-- Gorrero (org 49): res 29 (NCVS, tienda 74, cursor 2) pediría NCVS3, que ya
--   tiene un documento de la tienda 114 (#35). P7: el Paso 6 lleva su cursor a 3
--   y el generador, además, salta en ejecución todo número del mismo prefijo ya
--   tomado en la organización.
-- Approval: encargo numeracion-fix (Luna/Rafael, 2026-12-09). Requiere snapshot
--   de prod antes del deploy.

-- Paso 1 · Kava 11: sellar la #44 a la tienda 138 e inactivarla.
DO $$
DECLARE
  n integer;
BEGIN
  UPDATE "invoice_resolutions" r
     SET "store_id" = 138, "is_active" = false, "updated_at" = now()
   WHERE r."id" = 44
     AND r."organization_id" = 94
     AND r."accounting_entity_id" = 115
     AND r."store_id" IS NULL
     AND r."document_type" = 'credit_note'::fiscal_document_type_enum
     AND r."prefix" = 'NCVS'
     AND r."archived_at" IS NULL
     AND EXISTS (SELECT 1 FROM "accounting_entities" ae
                  WHERE ae."id" = 115 AND ae."store_id" = 138
                    AND ae."organization_id" = 94)
     AND NOT EXISTS (SELECT 1 FROM "invoices" i
                      WHERE i."resolution_id" = 44 AND i."store_id" <> 138);
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 1 THEN
    RAISE NOTICE 'numeracion-por-tienda: #44 sellada a la tienda 138 e inactivada';
  ELSE
    RAISE NOTICE 'numeracion-por-tienda: #44 no está en el estado esperado (o ya se corrigió); sin cambios';
  END IF;
END $$;

-- Paso 2 · Kava 11: series internas propias de la tienda 138 (NCKK / NDKK).
DO $$
DECLARE
  n integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "stores" s WHERE s."id" = 138 AND s."organization_id" = 94)
     OR NOT EXISTS (SELECT 1 FROM "accounting_entities" ae
                     WHERE ae."id" = 115 AND ae."store_id" = 138
                       AND ae."organization_id" = 94 AND ae."fiscal_scope" = 'STORE') THEN
    RAISE NOTICE 'numeracion-por-tienda: tienda 138 / entidad 115 no están como se esperaba; no se crean NCKK/NDKK';
    RETURN;
  END IF;

  INSERT INTO "invoice_resolutions"
    ("organization_id", "store_id", "accounting_entity_id", "document_type",
     "resolution_number", "resolution_date", "prefix", "range_from", "range_to",
     "current_number", "valid_from", "valid_to", "is_active", "created_at", "updated_at")
  SELECT 94, 138, 115, v.dt::fiscal_document_type_enum, 'INTERNA-' || v.px, now(), v.px,
         1, 10000000,
         -- P7 · después del último número ya usado con ese prefijo en la org.
         COALESCE((SELECT MAX(CASE WHEN i."invoice_number" ~ ('^' || v.px || '[0-9]{1,9}$')
                                   THEN substring(i."invoice_number" FROM length(v.px) + 1)::int END)
                     FROM "invoices" i
                    WHERE i."organization_id" = 94), 0),
         now(), now() + interval '100 years', true, now(), now()
    FROM (VALUES ('credit_note', 'NCKK'), ('debit_note', 'NDKK')) AS v(dt, px)
   WHERE NOT EXISTS (SELECT 1 FROM "invoice_resolutions" r
                      WHERE r."accounting_entity_id" = 115
                        AND r."prefix" = v.px
                        AND r."document_type" = v.dt::fiscal_document_type_enum)
     -- La tienda no debe tener ya otra serie ACTIVA de ese tipo.
     AND NOT EXISTS (SELECT 1 FROM "invoice_resolutions" r
                      WHERE r."store_id" = 138
                        AND r."document_type" = v.dt::fiscal_document_type_enum
                        AND r."is_active" = true
                        AND r."archived_at" IS NULL);
  GET DIAGNOSTICS n = ROW_COUNT;
  RAISE NOTICE 'numeracion-por-tienda: % serie(s) interna(s) creadas para la tienda 138 (esperadas 2)', n;
END $$;

-- Paso 3 · Sellar a su tienda las series sin tienda cuya entidad (modo STORE)
-- es de UNA sola tienda de la misma organización y que ninguna otra tienda usó.
-- Plataforma (org 1) excluida. Las que no cumplen se listan y no se tocan.
DO $$
DECLARE
  n integer;
  r record;
BEGIN
  UPDATE "invoice_resolutions" ir
     SET "store_id" = ae."store_id", "updated_at" = now()
    FROM "accounting_entities" ae
    JOIN "stores" s ON s."id" = ae."store_id"
   WHERE ir."accounting_entity_id" = ae."id"
     AND ir."store_id" IS NULL
     AND ir."organization_id" <> 1
     AND ae."fiscal_scope" = 'STORE'
     AND ae."store_id" IS NOT NULL
     AND ae."organization_id" = ir."organization_id"
     AND s."organization_id" = ir."organization_id"
     AND NOT EXISTS (SELECT 1 FROM "invoices" i
                      WHERE i."resolution_id" = ir."id"
                        AND i."store_id" <> ae."store_id");
  GET DIAGNOSTICS n = ROW_COUNT;
  RAISE NOTICE 'numeracion-por-tienda: % serie(s) sin tienda selladas a su tienda (esperadas 7 en prod)', n;

  -- Las que tienen asignación las resuelve (o lista) el Paso 5.
  FOR r IN
    SELECT ir."id", ir."organization_id", ir."accounting_entity_id", ir."document_type", ir."prefix"
      FROM "invoice_resolutions" ir
     WHERE ir."store_id" IS NULL AND ir."organization_id" <> 1
       AND NOT EXISTS (SELECT 1 FROM "invoice_resolution_establishments" e
                        WHERE e."invoice_resolution_id" = ir."id")
     ORDER BY ir."id"
  LOOP
    RAISE NOTICE 'numeracion-por-tienda: serie % (org %, entidad %, % %) sigue sin tienda: ambigua, revisar a mano',
      r."id", r."organization_id", r."accounting_entity_id", r."document_type", r."prefix";
  END LOOP;
END $$;

-- Paso 4 · Kava 11: la #37 (NDVS) debe seguir sellada a la tienda 122.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "invoice_resolutions"
                  WHERE "id" = 37 AND "organization_id" = 94 AND "store_id" = 122) THEN
    RAISE NOTICE 'numeracion-por-tienda: la #37 no está sellada a la tienda 122; revisar a mano';
  END IF;
END $$;

-- Paso 5 · Series sin tienda con asignación: sellar las de asignación ÚNICA y
-- listar las multi-asignadas (quedan compartidas, ver header).
DO $$
DECLARE
  n integer;
  m integer;
  r record;
BEGIN
  UPDATE "invoice_resolutions" ir
     SET "store_id" = one."store_id", "updated_at" = now()
    FROM (SELECT e."invoice_resolution_id", MIN(e."store_id") AS "store_id"
            FROM "invoice_resolution_establishments" e
           GROUP BY e."invoice_resolution_id"
          HAVING COUNT(DISTINCT e."store_id") = 1) one
    JOIN "stores" s ON s."id" = one."store_id"
   WHERE ir."id" = one."invoice_resolution_id"
     AND ir."store_id" IS NULL
     AND ir."organization_id" <> 1
     AND s."organization_id" = ir."organization_id"
     AND NOT EXISTS (SELECT 1 FROM "invoices" i
                      WHERE i."resolution_id" = ir."id"
                        AND i."store_id" <> one."store_id");
  GET DIAGNOSTICS n = ROW_COUNT;
  RAISE NOTICE 'numeracion-por-tienda: % serie(s) sin tienda con asignación única selladas a su tienda', n;

  m := 0;
  FOR r IN
    SELECT ir."id", ir."organization_id", ir."accounting_entity_id", ir."document_type", ir."prefix",
           string_agg(DISTINCT e."store_id"::text, ',' ORDER BY e."store_id"::text) AS "stores"
      FROM "invoice_resolutions" ir
      JOIN "invoice_resolution_establishments" e ON e."invoice_resolution_id" = ir."id"
     WHERE ir."store_id" IS NULL AND ir."organization_id" <> 1
     GROUP BY ir."id", ir."organization_id", ir."accounting_entity_id", ir."document_type", ir."prefix"
    HAVING COUNT(DISTINCT e."store_id") > 1
     ORDER BY ir."id"
  LOOP
    m := m + 1;
    RAISE NOTICE 'numeracion-por-tienda: serie % (org %, entidad %, % %) asignada a varias tiendas (%): queda COMPARTIDA',
      r."id", r."organization_id", r."accounting_entity_id", r."document_type", r."prefix", r."stores";
  END LOOP;
  RAISE NOTICE 'numeracion-por-tienda: % serie(s) multi-asignadas (compartidas)', m;
END $$;

-- Paso 6 · P7: cursores de las orgs 94 y 49 después del último número usado con
-- su prefijo en TODA la organización (dentro de su rango; nunca baja). El
-- consecutivo se extrae con CASE (el cast solo corre si el número es
-- prefijo + dígitos; Postgres no garantiza el orden de un AND).
DO $$
DECLARE
  n integer;
  r record;
BEGIN
  n := 0;
  FOR r IN
    WITH c AS (
      SELECT ir."id", ir."prefix", ir."current_number" AS "before",
             (SELECT MAX(x."num")
                FROM (SELECT CASE WHEN i."invoice_number" ~ ('^' || ir."prefix" || '[0-9]{1,9}$')
                                  THEN substring(i."invoice_number" FROM length(ir."prefix") + 1)::int
                             END AS "num"
                        FROM "invoices" i
                       WHERE i."organization_id" = ir."organization_id"
                         AND i."invoice_number" LIKE ir."prefix" || '%') x
               WHERE x."num" BETWEEN ir."range_from" AND ir."range_to") AS "max_used"
        FROM "invoice_resolutions" ir
       WHERE ir."organization_id" IN (94, 49)
         AND ir."prefix" ~ '^[A-Za-z0-9]+$'
         AND ir."prefix" <> 'SETP'
    )
    SELECT * FROM c
     WHERE c."max_used" IS NOT NULL AND c."max_used" > c."before"
     ORDER BY c."id"
  LOOP
    UPDATE "invoice_resolutions"
       SET "current_number" = r."max_used", "updated_at" = now()
     WHERE "id" = r."id"
       AND "organization_id" IN (94, 49)
       AND "current_number" < r."max_used";
    IF FOUND THEN
      n := n + 1;
      RAISE NOTICE 'numeracion-por-tienda P7: serie % (%) cursor % → % (último usado del prefijo en la org)',
        r."id", r."prefix", r."before", r."max_used";
    END IF;
  END LOOP;
  RAISE NOTICE 'numeracion-por-tienda P7: % cursor(es) adelantados (esperados 2 en prod: #38 → 7, #29 → 3)', n;
END $$;
