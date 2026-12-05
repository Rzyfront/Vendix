-- FF1 · M7 — Configuración de formatos de exógena por año gravable.
-- R1, R2 (Q16 · DT-49), R4 (Q18 · DT-51), A1, A2.
--
-- DATA IMPACT:
-- Tables affected: exogenous_format_templates (new), exogenous_concept_templates (new),
--                  exogenous_configs (new), exogenous_config_rules (new),
--                  exogenous_config_audit (new)
-- Expected row changes: inserts the Vendix system templates for fiscal year 2026:
--                  10 rows in exogenous_format_templates (1001, 1003, 1005, 1006, 1007,
--                  1008, 1009, 1010, 1012, 2276) and 40 rows in exogenous_concept_templates.
--                  No existing row is read, updated or deleted.
-- Destructive operations: none
-- FK/cascade risk: none (every new FK is ON DELETE RESTRICT; no inbound FK to existing tables)
-- Idempotency: guarded by IF NOT EXISTS / pg_type / pg_constraint checks and
--              ON CONFLICT DO NOTHING on the template inserts
-- Approval: additive schema + new catalog rows only (FF1 plan, migration M7)
--
-- Publishing a later year (or a corrected template) is a new insert with a new
-- `version`; a published template is never edited.

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'exogenous_movement_type_enum') THEN
    CREATE TYPE "exogenous_movement_type_enum" AS ENUM ('DEBIT', 'CREDIT', 'BALANCE_AT_CUTOFF', 'NET_DEBIT_CREDIT', 'NET_CREDIT_DEBIT');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'exogenous_account_match_enum') THEN
    CREATE TYPE "exogenous_account_match_enum" AS ENUM ('EXACT', 'PREFIX');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'exogenous_data_source_enum') THEN
    CREATE TYPE "exogenous_data_source_enum" AS ENUM ('ACCOUNTING', 'PAYROLL');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'exogenous_config_action_enum') THEN
    CREATE TYPE "exogenous_config_action_enum" AS ENUM ('CREATE_FROM_TEMPLATE', 'COPY_FROM_YEAR', 'UPDATE_CONCEPT', 'RESTORE_CONCEPT', 'RESTORE_FORMAT');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "exogenous_format_templates" (
  "id" SERIAL NOT NULL,
  "fiscal_year" INTEGER NOT NULL,
  "format_code" VARCHAR(10) NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "format_version" VARCHAR(10) NOT NULL,
  "name" VARCHAR(255) NOT NULL,
  "description" TEXT,
  "dian_resolution" VARCHAR(255) NOT NULL,
  "columns" JSONB NOT NULL,
  "minor_amount_threshold" DECIMAL(15,2),
  "generic_nit" VARCHAR(20),
  "is_system" BOOLEAN NOT NULL DEFAULT true,
  "published_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "exogenous_format_templates_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "exogenous_concept_templates" (
  "id" SERIAL NOT NULL,
  "format_template_id" INTEGER NOT NULL,
  "concept_code" VARCHAR(10) NOT NULL,
  "name" VARCHAR(255) NOT NULL,
  "default_source" "exogenous_data_source_enum" NOT NULL DEFAULT 'ACCOUNTING',
  "alternative_source" "exogenous_data_source_enum",
  "default_rules" JSONB NOT NULL DEFAULT '[]',
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "exogenous_concept_templates_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "exogenous_configs" (
  "id" SERIAL NOT NULL,
  "organization_id" INTEGER NOT NULL,
  "accounting_entity_id" INTEGER NOT NULL,
  "fiscal_year" INTEGER NOT NULL,
  "format_code" VARCHAR(10) NOT NULL,
  "template_id" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "created_by_user_id" INTEGER,
  "updated_by_user_id" INTEGER,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "exogenous_configs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "exogenous_config_rules" (
  "id" SERIAL NOT NULL,
  "config_id" INTEGER NOT NULL,
  "concept_code" VARCHAR(10) NOT NULL,
  "column_code" VARCHAR(40) NOT NULL,
  "source" "exogenous_data_source_enum" NOT NULL DEFAULT 'ACCOUNTING',
  "account_pattern" VARCHAR(20),
  "match_type" "exogenous_account_match_enum" NOT NULL DEFAULT 'PREFIX',
  "exclude" BOOLEAN NOT NULL DEFAULT false,
  "movement" "exogenous_movement_type_enum",
  "source_field" VARCHAR(60),
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "exogenous_config_rules_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "exogenous_config_audit" (
  "id" SERIAL NOT NULL,
  "config_id" INTEGER NOT NULL,
  "organization_id" INTEGER NOT NULL,
  "accounting_entity_id" INTEGER NOT NULL,
  "config_version" INTEGER NOT NULL,
  "action" "exogenous_config_action_enum" NOT NULL,
  "concept_code" VARCHAR(10),
  "before" JSONB,
  "after" JSONB,
  "user_id" INTEGER,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "exogenous_config_audit_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "exogenous_format_templates_fiscal_year_idx"
  ON "exogenous_format_templates"("fiscal_year");
CREATE UNIQUE INDEX IF NOT EXISTS "exogenous_format_templates_year_format_version_key"
  ON "exogenous_format_templates"("fiscal_year", "format_code", "version");
CREATE UNIQUE INDEX IF NOT EXISTS "exogenous_concept_templates_template_concept_key"
  ON "exogenous_concept_templates"("format_template_id", "concept_code");
CREATE INDEX IF NOT EXISTS "exogenous_configs_organization_id_fiscal_year_idx"
  ON "exogenous_configs"("organization_id", "fiscal_year");
CREATE UNIQUE INDEX IF NOT EXISTS "exogenous_configs_entity_year_format_key"
  ON "exogenous_configs"("accounting_entity_id", "fiscal_year", "format_code");
CREATE INDEX IF NOT EXISTS "exogenous_config_rules_config_id_concept_code_idx"
  ON "exogenous_config_rules"("config_id", "concept_code");
CREATE INDEX IF NOT EXISTS "exogenous_config_audit_config_id_created_at_idx"
  ON "exogenous_config_audit"("config_id", "created_at");
CREATE INDEX IF NOT EXISTS "exogenous_config_audit_organization_id_accounting_entity_id_idx"
  ON "exogenous_config_audit"("organization_id", "accounting_entity_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'exogenous_concept_templates_format_template_id_fkey') THEN
    ALTER TABLE "exogenous_concept_templates" ADD CONSTRAINT "exogenous_concept_templates_format_template_id_fkey"
      FOREIGN KEY ("format_template_id") REFERENCES "exogenous_format_templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'exogenous_configs_organization_id_fkey') THEN
    ALTER TABLE "exogenous_configs" ADD CONSTRAINT "exogenous_configs_organization_id_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'exogenous_configs_accounting_entity_id_fkey') THEN
    ALTER TABLE "exogenous_configs" ADD CONSTRAINT "exogenous_configs_accounting_entity_id_fkey"
      FOREIGN KEY ("accounting_entity_id") REFERENCES "accounting_entities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'exogenous_configs_template_id_fkey') THEN
    ALTER TABLE "exogenous_configs" ADD CONSTRAINT "exogenous_configs_template_id_fkey"
      FOREIGN KEY ("template_id") REFERENCES "exogenous_format_templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'exogenous_config_rules_config_id_fkey') THEN
    ALTER TABLE "exogenous_config_rules" ADD CONSTRAINT "exogenous_config_rules_config_id_fkey"
      FOREIGN KEY ("config_id") REFERENCES "exogenous_configs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'exogenous_config_audit_config_id_fkey') THEN
    ALTER TABLE "exogenous_config_audit" ADD CONSTRAINT "exogenous_config_audit_config_id_fkey"
      FOREIGN KEY ("config_id") REFERENCES "exogenous_configs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

-- ── Plantillas oficiales de Vendix · año gravable 2026 ─────────────────────
-- Formatos de la primera entrega (A2 · DT-27). Cada plantilla cita la
-- resolución DIAN y la versión del formato; los conceptos declaran su fuente
-- por defecto (contabilidad) y la alternativa admitida (nómina) (R4 · DT-51).
-- 1001: cada cuenta de gasto cae en un solo concepto (las copias de cada
-- empresa heredan estas reglas, así que un doble conteo aquí se multiplica).
--   5001 toma el personal (5105 y 5205) sin los aportes 68/69/70 y 72/75/78,
--        que van a 5011 y 5010. 68/69/70 son salud, pensión y riesgos
--        laborales tanto en el catálogo de Vendix como en el Decreto 2650
--        (allí en otro orden), por eso 5011 toma las tres.
--   5002/5004/5005 toman honorarios, servicios y arrendamientos de 51 y 52.
--   5015 «Impuestos solicitados como deducción» toma 5115 y 5215
--        «Impuestos» completos (industria y comercio, predial, timbres, ICA,
--        otros); se reportan con el NIT de la entidad que los recauda.
--   5016 toma el resto de 51 y 52, sin impuestos (5115/5215, van a 5015),
--        sin depreciaciones (5160/5260),
--        amortizaciones (5165/5265) ni provisiones (5199/5299), que no son
--        pagos o abonos a un tercero, y sin 529505, que en el catálogo de
--        Vendix es «Faltantes de Inventario» (costing.service.ts) y no un
--        pago a un tercero.
-- Los códigos se validaron por NOMBRE contra el PUC que siembra Vendix
-- (colombia-puc.data.ts), no contra el Decreto 2650: ante duda, el concepto
-- queda sin regla y lo completa el contador en su copia.
--   5003 Comisiones queda sin reglas: Vendix no tiene cuenta de comisiones a
--        terceros (510518/520518 son comisiones laborales, van a 5001; 530515
--        son comisiones financieras) ni subcuenta 2365 de comisiones.
--   Retenciones (ret_renta) por nombre de la subcuenta 2365 de Vendix:
--        236515 Honorarios → 5002, 236520 Servicios → 5004,
--        236530 Arrendamientos → 5005. 236525 Compras (donde el motor asienta
--        la retefuente genérica) queda sin concepto: mezcla compras de
--        inventario, de activos y cualquier retención sin cuenta propia.
--   5006 toma solo 530520 «Intereses». 530505 Gastos Bancarios, 530515
--        Comisiones y 530595 Otros Gastos Financieros quedan pendientes del
--        contador; 530510 (reajuste), 530525 (diferencia en cambio) y 530530
--        (4x1000, un impuesto) no son pagos a un tercero.
--   5265, 5299, 520575 y 520578 no existen en el PUC de Vendix: solo se usan
--        como exclusiones defensivas, por si la empresa crea esas subcuentas
--        (una exclusión solo puede quitar). Ninguna inclusión apunta a una
--        cuenta inexistente, así que 5010 toma solo 510572/510575/510578 y
--        520572.
--   5007 excluye 1499 (provisiones) y 1450 (anticipos a empleados, que la
--        nómina descuenta) y 5008 excluye 1592 (depreciación acumulada): su
--        débito es un ajuste, un anticipo o una baja, no una compra.
--   5007 toma los débitos de 1435, pero el motor también debita 143505 en
--        ajustes de inventario, producción terminada, traslados entre bodegas
--        y entre empresas y devoluciones de despacho (1410 y 1430 solo se
--        mueven por producción). El generador debe tomar para 5007 solo la
--        recepción de compras y excluir por fuente (source_type) esos otros
--        asientos, igual que con la liquidación del IVA en 1005/1006.
--   ret_iva queda sin regla en todos los conceptos: 236705 «IVA Retenido
--        por Pagar» (donde se asienta la ReteIVA practicada) no distingue
--        el concepto del pago; lo asigna el contador en su copia.
-- Demás formatos, por nombre de la cuenta en el PUC de Vendix:
--   1003 1309 «Retención en la fuente por IVA» → 135515 «IVA Retenido».
--        1302..1308 quedan sin regla: el motor asienta toda la retefuente
--        sufrida en 135510 «Retención en la Fuente a Favor», sin distinguir
--        ventas, servicios u otros conceptos. 135517 «ICA Retenido» es un
--        impuesto municipal y no va en el 1003.
--   1005 → 240804 «IVA Descontable en Compras» (débito) y 1006 → 240802
--        «IVA Generado por Ventas» (crédito), nunca todo 2408: la liquidación
--        (DR 240802 / CR 240804 / CR 240810) y el pago a la DIAN (DR 240810)
--        quedan fuera por cuenta o por sentido. La reversa y la corrección de
--        una liquidación (source_type vat_declaration_reversal y
--        vat_declaration_correction) sí mueven esos sentidos: el generador los
--        debe excluir por fuente. 1006 «inc» → 2436 «Impuesto al Consumo».
--   1007 4003 toma 421005 Intereses y 421010 Rendimientos Financieros; el
--        resto de 4210 (diferencia en cambio, descuentos condicionados) va a
--        4002 «Otros ingresos brutos».
--   1008 1317 «Otras cuentas por cobrar» toma 1310, 1330, 1345, 1360, 1365 y
--        1380; 1355 (anticipos de impuestos) no se reporta.
--   1009 2202 «Pasivos con compañías vinculadas, accionistas y socios» toma
--        2310 A Casa Matriz, 2315 A Compañías Vinculadas, 2355 Deudas con
--        Accionistas o Socios y 2360 Dividendos o Participaciones por Pagar;
--        2206 «Demás pasivos» toma el resto de 23 sin ellas.
--        2805 «Anticipos y Avances Recibidos» queda sin concepto, pendiente
--        del contador: no se confirmó contra el anexo de la Resolución 000162
--        en qué concepto del 1009 se reportan los anticipos de clientes.
--   1010 toma 3105 y 3115 «Aportes Sociales» (sociedades limitadas).
--   1012 1115 toma 1205 Acciones y 1210 Cuotas o Partes de Interés Social;
--        1120 «Bonos» queda sin regla: Vendix no tiene cuenta de bonos.
--   2276 salarios: sueldos, jornales y horas extras de 5105 y 5205;
--        prestaciones: cesantías, intereses, prima y vacaciones de 5105 y
--        5205. Otros pagos laborales queda sin regla (comisiones, viáticos,
--        auxilios y bonificaciones pueden ser o no salario).
INSERT INTO "exogenous_format_templates"
  ("fiscal_year", "format_code", "version", "format_version", "name", "dian_resolution", "columns", "minor_amount_threshold", "generic_nit", "is_system")
VALUES (2026, '1001', 1, '10', 'Pagos o abonos en cuenta y retenciones practicadas', 'Resolución DIAN 000162 del 31 de octubre de 2023', '[{"code": "pago_deducible", "name": "Pago o abono en cuenta deducible"}, {"code": "pago_no_deducible", "name": "Pago o abono en cuenta no deducible"}, {"code": "iva_deducible", "name": "IVA mayor valor del costo o gasto deducible"}, {"code": "iva_no_deducible", "name": "IVA mayor valor del costo o gasto no deducible"}, {"code": "ret_renta", "name": "Retención en la fuente practicada en renta"}, {"code": "ret_renta_asumida", "name": "Retención en la fuente asumida en renta"}, {"code": "ret_iva", "name": "Retención en la fuente practicada IVA a responsables del IVA"}, {"code": "ret_iva_no_domiciliados", "name": "Retención en la fuente practicada IVA a no domiciliados"}]'::jsonb, 100000.00, '222222222', true)
ON CONFLICT ("fiscal_year", "format_code", "version") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '5001', 'Salarios, prestaciones sociales y demás pagos laborales', 'ACCOUNTING', 'PAYROLL'::"exogenous_data_source_enum", '[{"column_code": "pago_deducible", "account_pattern": "5105", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5205", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "510568", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "510569", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "510570", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "510572", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "510575", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "510578", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "520568", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "520569", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "520570", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "520572", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "520575", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "520578", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}]'::jsonb, 0
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1001' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '5002', 'Honorarios', 'ACCOUNTING', NULL, '[{"column_code": "pago_deducible", "account_pattern": "5110", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5210", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "ret_renta", "account_pattern": "236515", "match_type": "PREFIX", "exclude": false, "movement": "CREDIT"}]'::jsonb, 1
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1001' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '5003', 'Comisiones', 'ACCOUNTING', NULL, '[]'::jsonb, 2
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1001' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '5004', 'Servicios', 'ACCOUNTING', NULL, '[{"column_code": "pago_deducible", "account_pattern": "5135", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5235", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "ret_renta", "account_pattern": "236520", "match_type": "PREFIX", "exclude": false, "movement": "CREDIT"}]'::jsonb, 3
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1001' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '5005', 'Arrendamientos', 'ACCOUNTING', NULL, '[{"column_code": "pago_deducible", "account_pattern": "5120", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5220", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "ret_renta", "account_pattern": "236530", "match_type": "PREFIX", "exclude": false, "movement": "CREDIT"}]'::jsonb, 4
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1001' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '5006', 'Intereses y rendimientos financieros pagados', 'ACCOUNTING', NULL, '[{"column_code": "pago_deducible", "account_pattern": "530520", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}]'::jsonb, 5
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1001' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '5007', 'Compra de activos movibles (enajenación de activos fijos)', 'ACCOUNTING', NULL, '[{"column_code": "pago_deducible", "account_pattern": "14", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "1499", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "1450", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}]'::jsonb, 6
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1001' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '5008', 'Compra de activos fijos', 'ACCOUNTING', NULL, '[{"column_code": "pago_deducible", "account_pattern": "15", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "1592", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}]'::jsonb, 7
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1001' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '5010', 'Aportes parafiscales al SENA, cajas de compensación e ICBF', 'ACCOUNTING', 'PAYROLL'::"exogenous_data_source_enum", '[{"column_code": "pago_deducible", "account_pattern": "510572", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "510575", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "510578", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "520572", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}]'::jsonb, 8
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1001' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '5011', 'Aportes a seguridad social (salud, pensiones y riesgos laborales)', 'ACCOUNTING', 'PAYROLL'::"exogenous_data_source_enum", '[{"column_code": "pago_deducible", "account_pattern": "510568", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "510569", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "510570", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "520568", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "520569", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "520570", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}]'::jsonb, 9
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1001' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '5015', 'Impuestos solicitados como deducción', 'ACCOUNTING', NULL, '[{"column_code": "pago_deducible", "account_pattern": "5115", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5215", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}]'::jsonb, 10
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1001' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '5016', 'Demás costos y deducciones', 'ACCOUNTING', NULL, '[{"column_code": "pago_deducible", "account_pattern": "51", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "52", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5105", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5110", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5115", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5120", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5135", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5160", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5165", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5199", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5205", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5210", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5215", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5220", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5235", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5260", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5265", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "5299", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}, {"column_code": "pago_deducible", "account_pattern": "529505", "match_type": "PREFIX", "exclude": true, "movement": "DEBIT"}]'::jsonb, 11
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1001' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_format_templates"
  ("fiscal_year", "format_code", "version", "format_version", "name", "dian_resolution", "columns", "minor_amount_threshold", "generic_nit", "is_system")
VALUES (2026, '1003', 1, '7', 'Retenciones en la fuente que le practicaron', 'Resolución DIAN 000162 del 31 de octubre de 2023', '[{"code": "valor_base", "name": "Valor acumulado del pago o abono sujeto a retención"}, {"code": "retencion", "name": "Retención que le practicaron"}]'::jsonb, NULL, NULL, true)
ON CONFLICT ("fiscal_year", "format_code", "version") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1302', 'Retención por ventas', 'ACCOUNTING', NULL, '[]'::jsonb, 0
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1003' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1303', 'Retención por servicios', 'ACCOUNTING', NULL, '[]'::jsonb, 1
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1003' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1304', 'Retención por honorarios', 'ACCOUNTING', NULL, '[]'::jsonb, 2
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1003' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1305', 'Retención por comisiones', 'ACCOUNTING', NULL, '[]'::jsonb, 3
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1003' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1306', 'Retención por intereses y rendimientos financieros', 'ACCOUNTING', NULL, '[]'::jsonb, 4
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1003' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1307', 'Retención por arrendamientos', 'ACCOUNTING', NULL, '[]'::jsonb, 5
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1003' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1308', 'Retención por otros conceptos', 'ACCOUNTING', NULL, '[]'::jsonb, 6
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1003' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1309', 'Retención en la fuente por IVA', 'ACCOUNTING', NULL, '[{"column_code": "retencion", "account_pattern": "135515", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}]'::jsonb, 7
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1003' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_format_templates"
  ("fiscal_year", "format_code", "version", "format_version", "name", "dian_resolution", "columns", "minor_amount_threshold", "generic_nit", "is_system")
VALUES (2026, '1005', 1, '8', 'Impuesto sobre las ventas descontable', 'Resolución DIAN 000162 del 31 de octubre de 2023', '[{"code": "iva_descontable", "name": "Impuesto descontable"}, {"code": "iva_devoluciones", "name": "IVA resultante por devoluciones en ventas anuladas, rescindidas o resueltas"}]'::jsonb, NULL, NULL, true)
ON CONFLICT ("fiscal_year", "format_code", "version") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1005', 'Formato sin concepto DIAN', 'ACCOUNTING', NULL, '[{"column_code": "iva_descontable", "account_pattern": "240804", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}]'::jsonb, 0
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1005' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_format_templates"
  ("fiscal_year", "format_code", "version", "format_version", "name", "dian_resolution", "columns", "minor_amount_threshold", "generic_nit", "is_system")
VALUES (2026, '1006', 1, '8', 'Impuesto sobre las ventas generado e impuesto nacional al consumo', 'Resolución DIAN 000162 del 31 de octubre de 2023', '[{"code": "iva_generado", "name": "Impuesto generado"}, {"code": "iva_recuperado", "name": "IVA recuperado en devoluciones en compras anuladas, rescindidas o resueltas"}, {"code": "inc", "name": "Impuesto nacional al consumo"}]'::jsonb, NULL, NULL, true)
ON CONFLICT ("fiscal_year", "format_code", "version") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1006', 'Formato sin concepto DIAN', 'ACCOUNTING', NULL, '[{"column_code": "iva_generado", "account_pattern": "240802", "match_type": "PREFIX", "exclude": false, "movement": "CREDIT"}, {"column_code": "inc", "account_pattern": "2436", "match_type": "PREFIX", "exclude": false, "movement": "CREDIT"}]'::jsonb, 0
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1006' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_format_templates"
  ("fiscal_year", "format_code", "version", "format_version", "name", "dian_resolution", "columns", "minor_amount_threshold", "generic_nit", "is_system")
VALUES (2026, '1007', 1, '9', 'Ingresos recibidos', 'Resolución DIAN 000162 del 31 de octubre de 2023', '[{"code": "ingresos", "name": "Ingresos brutos recibidos"}, {"code": "devoluciones", "name": "Devoluciones, rebajas y descuentos"}]'::jsonb, 500000.00, '222222222', true)
ON CONFLICT ("fiscal_year", "format_code", "version") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '4001', 'Ingresos brutos de actividades ordinarias', 'ACCOUNTING', NULL, '[{"column_code": "ingresos", "account_pattern": "41", "match_type": "PREFIX", "exclude": false, "movement": "CREDIT"}, {"column_code": "ingresos", "account_pattern": "4175", "match_type": "PREFIX", "exclude": true, "movement": "CREDIT"}, {"column_code": "devoluciones", "account_pattern": "4175", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}]'::jsonb, 0
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1007' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '4002', 'Otros ingresos brutos', 'ACCOUNTING', NULL, '[{"column_code": "ingresos", "account_pattern": "42", "match_type": "PREFIX", "exclude": false, "movement": "CREDIT"}, {"column_code": "ingresos", "account_pattern": "421005", "match_type": "PREFIX", "exclude": true, "movement": "CREDIT"}, {"column_code": "ingresos", "account_pattern": "421010", "match_type": "PREFIX", "exclude": true, "movement": "CREDIT"}]'::jsonb, 1
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1007' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '4003', 'Ingresos por intereses y rendimientos financieros', 'ACCOUNTING', NULL, '[{"column_code": "ingresos", "account_pattern": "421005", "match_type": "PREFIX", "exclude": false, "movement": "CREDIT"}, {"column_code": "ingresos", "account_pattern": "421010", "match_type": "PREFIX", "exclude": false, "movement": "CREDIT"}]'::jsonb, 2
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1007' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_format_templates"
  ("fiscal_year", "format_code", "version", "format_version", "name", "dian_resolution", "columns", "minor_amount_threshold", "generic_nit", "is_system")
VALUES (2026, '1008', 1, '7', 'Saldos de cuentas por cobrar al 31 de diciembre', 'Resolución DIAN 000162 del 31 de octubre de 2023', '[{"code": "saldo", "name": "Saldo cuentas por cobrar al 31 de diciembre"}]'::jsonb, 1000000.00, '222222222', true)
ON CONFLICT ("fiscal_year", "format_code", "version") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1315', 'Cuentas por cobrar a clientes', 'ACCOUNTING', NULL, '[{"column_code": "saldo", "account_pattern": "1305", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}]'::jsonb, 0
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1008' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1316', 'Cuentas por cobrar a accionistas, socios, comuneros y cooperados', 'ACCOUNTING', NULL, '[{"column_code": "saldo", "account_pattern": "1325", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}]'::jsonb, 1
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1008' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1317', 'Otras cuentas por cobrar', 'ACCOUNTING', NULL, '[{"column_code": "saldo", "account_pattern": "1310", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "saldo", "account_pattern": "1330", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "saldo", "account_pattern": "1345", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "saldo", "account_pattern": "1360", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "saldo", "account_pattern": "1365", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "saldo", "account_pattern": "1380", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}]'::jsonb, 2
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1008' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_format_templates"
  ("fiscal_year", "format_code", "version", "format_version", "name", "dian_resolution", "columns", "minor_amount_threshold", "generic_nit", "is_system")
VALUES (2026, '1009', 1, '7', 'Saldos de cuentas por pagar al 31 de diciembre', 'Resolución DIAN 000162 del 31 de octubre de 2023', '[{"code": "saldo", "name": "Saldo cuentas por pagar al 31 de diciembre"}]'::jsonb, 1000000.00, '222222222', true)
ON CONFLICT ("fiscal_year", "format_code", "version") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '2201', 'Pasivos con proveedores', 'ACCOUNTING', NULL, '[{"column_code": "saldo", "account_pattern": "22", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}]'::jsonb, 0
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1009' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '2202', 'Pasivos con compañías vinculadas, accionistas y socios', 'ACCOUNTING', NULL, '[{"column_code": "saldo", "account_pattern": "2310", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "saldo", "account_pattern": "2315", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "saldo", "account_pattern": "2355", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "saldo", "account_pattern": "2360", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}]'::jsonb, 1
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1009' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '2203', 'Obligaciones financieras', 'ACCOUNTING', NULL, '[{"column_code": "saldo", "account_pattern": "21", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}]'::jsonb, 2
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1009' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '2204', 'Pasivos por impuestos, gravámenes y tasas', 'ACCOUNTING', NULL, '[{"column_code": "saldo", "account_pattern": "24", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}]'::jsonb, 3
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1009' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '2205', 'Pasivos laborales', 'ACCOUNTING', 'PAYROLL'::"exogenous_data_source_enum", '[{"column_code": "saldo", "account_pattern": "25", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}]'::jsonb, 4
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1009' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '2206', 'Demás pasivos', 'ACCOUNTING', NULL, '[{"column_code": "saldo", "account_pattern": "23", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "saldo", "account_pattern": "2310", "match_type": "PREFIX", "exclude": true, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "saldo", "account_pattern": "2315", "match_type": "PREFIX", "exclude": true, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "saldo", "account_pattern": "2355", "match_type": "PREFIX", "exclude": true, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "saldo", "account_pattern": "2360", "match_type": "PREFIX", "exclude": true, "movement": "BALANCE_AT_CUTOFF"}]'::jsonb, 5
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1009' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_format_templates"
  ("fiscal_year", "format_code", "version", "format_version", "name", "dian_resolution", "columns", "minor_amount_threshold", "generic_nit", "is_system")
VALUES (2026, '1010', 1, '8', 'Socios, accionistas, comuneros y cooperados', 'Resolución DIAN 000162 del 31 de octubre de 2023', '[{"code": "valor_patrimonial", "name": "Valor patrimonial de las acciones o aportes al 31 de diciembre"}, {"code": "porcentaje", "name": "Porcentaje de participación"}]'::jsonb, NULL, NULL, true)
ON CONFLICT ("fiscal_year", "format_code", "version") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1010', 'Formato sin concepto DIAN', 'ACCOUNTING', NULL, '[{"column_code": "valor_patrimonial", "account_pattern": "3105", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "valor_patrimonial", "account_pattern": "3115", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}]'::jsonb, 0
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1010' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_format_templates"
  ("fiscal_year", "format_code", "version", "format_version", "name", "dian_resolution", "columns", "minor_amount_threshold", "generic_nit", "is_system")
VALUES (2026, '1012', 1, '7', 'Declaraciones tributarias, acciones, inversiones, cuentas corrientes y de ahorro', 'Resolución DIAN 000162 del 31 de octubre de 2023', '[{"code": "valor", "name": "Valor al 31 de diciembre"}]'::jsonb, NULL, NULL, true)
ON CONFLICT ("fiscal_year", "format_code", "version") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1110', 'Saldo de cuentas corrientes y de ahorro', 'ACCOUNTING', NULL, '[{"column_code": "valor", "account_pattern": "1110", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "valor", "account_pattern": "1120", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}]'::jsonb, 0
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1012' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1115', 'Acciones y aportes', 'ACCOUNTING', NULL, '[{"column_code": "valor", "account_pattern": "1205", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}, {"column_code": "valor", "account_pattern": "1210", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}]'::jsonb, 1
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1012' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1120', 'Bonos', 'ACCOUNTING', NULL, '[]'::jsonb, 2
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1012' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '1125', 'Certificados de depósito a término', 'ACCOUNTING', NULL, '[{"column_code": "valor", "account_pattern": "1225", "match_type": "PREFIX", "exclude": false, "movement": "BALANCE_AT_CUTOFF"}]'::jsonb, 3
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '1012' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

INSERT INTO "exogenous_format_templates"
  ("fiscal_year", "format_code", "version", "format_version", "name", "dian_resolution", "columns", "minor_amount_threshold", "generic_nit", "is_system")
VALUES (2026, '2276', 1, '4', 'Rentas de trabajo y de pensiones', 'Resolución DIAN 000162 del 31 de octubre de 2023', '[{"code": "salarios", "name": "Pagos por salarios"}, {"code": "prestaciones", "name": "Pagos por prestaciones sociales"}, {"code": "otros_pagos", "name": "Otros pagos laborales"}, {"code": "cesantias_pagadas", "name": "Cesantías e intereses de cesantías efectivamente pagadas"}, {"code": "pensiones", "name": "Pensiones de jubilación, vejez o invalidez"}, {"code": "total_ingresos", "name": "Total ingresos brutos por rentas de trabajo y pensión"}, {"code": "aporte_salud", "name": "Aportes obligatorios por salud a cargo del trabajador"}, {"code": "aporte_pension", "name": "Aportes obligatorios a fondos de pensiones y solidaridad pensional a cargo del trabajador"}, {"code": "retencion", "name": "Valor de la retención en la fuente por rentas de trabajo y pensiones"}]'::jsonb, NULL, NULL, true)
ON CONFLICT ("fiscal_year", "format_code", "version") DO NOTHING;

INSERT INTO "exogenous_concept_templates"
  ("format_template_id", "concept_code", "name", "default_source", "alternative_source", "default_rules", "sort_order")
SELECT t."id", '2276', 'Formato sin concepto DIAN', 'ACCOUNTING', 'PAYROLL'::"exogenous_data_source_enum", '[{"column_code": "salarios", "account_pattern": "510506", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "salarios", "account_pattern": "510512", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "salarios", "account_pattern": "510515", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "salarios", "account_pattern": "520506", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "salarios", "account_pattern": "520515", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "prestaciones", "account_pattern": "510530", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "prestaciones", "account_pattern": "510533", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "prestaciones", "account_pattern": "510536", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "prestaciones", "account_pattern": "510539", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "prestaciones", "account_pattern": "520530", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "prestaciones", "account_pattern": "520533", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "prestaciones", "account_pattern": "520536", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "prestaciones", "account_pattern": "520539", "match_type": "PREFIX", "exclude": false, "movement": "DEBIT"}, {"column_code": "retencion", "account_pattern": "236505", "match_type": "PREFIX", "exclude": false, "movement": "CREDIT"}]'::jsonb, 0
FROM "exogenous_format_templates" t
WHERE t."fiscal_year" = 2026 AND t."format_code" = '2276' AND t."version" = 1
ON CONFLICT ("format_template_id", "concept_code") DO NOTHING;

