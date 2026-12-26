-- QUI-1208 (parte 1): tabla oficial fiscal versionada por fecha de inicio,
-- administrada por el súper admin, y vínculo OPCIONAL de cada concepto de
-- retención de una organización con el oficial.
--
-- DATA IMPACT:
-- Tables affected: official_fiscal_versions (tabla nueva), withholding_concepts
--   (dos columnas nuevas que aceptan NULL; ninguna fila existente cambia).
-- Expected row changes: 23 filas nuevas en official_fiscal_versions, todas en
--   BORRADOR: no rigen para nadie hasta que el súper admin las active.
-- Destructive operations: none
-- FK/cascade risk: none (tabla sin relaciones)
-- Idempotency: IF NOT EXISTS y ON CONFLICT DO NOTHING; reejecutar no pisa una
--   versión corregida por el súper admin.
-- Fuentes: Decreto 1625 de 2016 (DUR) y Estatuto Tributario en el normograma de
--   la DIAN. Las bases del Decreto 572 de 2025 estuvieron suspendidas del 8 de
--   mayo al 30 de junio de 2026 (Concepto DIAN 17683/2026): rigen otra vez desde
--   el 1 de julio de 2026 y por eso esa es la fecha de inicio.
--   needs_review = true: la norma leída no confirma todo el valor.

CREATE TABLE IF NOT EXISTS "official_fiscal_versions" (
  "id" SERIAL PRIMARY KEY,
  "kind" VARCHAR(30) NOT NULL,
  "code" VARCHAR(40) NOT NULL,
  "name" VARCHAR(150) NOT NULL,
  "data" JSONB NOT NULL,
  "effective_from" DATE NOT NULL,
  "status" VARCHAR(10) NOT NULL DEFAULT 'draft',
  "needs_review" BOOLEAN NOT NULL DEFAULT false,
  "source_ref" VARCHAR(255),
  "source_url" VARCHAR(500),
  "notes" TEXT,
  "updated_by" INTEGER,
  "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS "official_fiscal_versions_kind_code_effective_from_key"
  ON "official_fiscal_versions" ("kind", "code", "effective_from");

ALTER TABLE "withholding_concepts"
  ADD COLUMN IF NOT EXISTS "official_code" VARCHAR(40),
  ADD COLUMN IF NOT EXISTS "official_since" DATE;

INSERT INTO "official_fiscal_versions"
  ("kind", "code", "name", "data", "effective_from", "status", "needs_review", "source_ref", "source_url", "notes")
VALUES
  ('withholding', 'COMPRAS', 'Compras generales (declarantes)',
   '{"rate": 0.025, "min_uvt_threshold": 10, "withholding_type": "retefuente", "applies_to": "purchase", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', false, 'DUR 1625/2016 arts. 1.2.4.9.1 lit. i) (Decreto 572/2025) y 1.2.4.9.2',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   NULL),
  ('withholding', 'COMPRAS_NO_DECL', 'Compras generales (no declarantes)',
   '{"rate": 0.035, "min_uvt_threshold": 10, "withholding_type": "retefuente", "applies_to": "purchase", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', true, 'ET art. 401; DUR 1625/2016 art. 1.2.4.9.2 par. 3',
   'https://normograma.dian.gov.co/dian/compilacion/docs/estatuto_tributario.htm',
   'Aplica solo a quien no está obligado a declarar renta. El sistema no distingue declarantes: confirmar con el contador a qué proveedores aplica.'),
  ('withholding', 'COMPRAS_AGRO', 'Compras de productos agrícolas o pecuarios sin procesamiento industrial',
   '{"rate": 0.015, "min_uvt_threshold": 70, "withholding_type": "retefuente", "applies_to": "purchase", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', false, 'DUR 1625/2016 art. 1.2.4.6.7 (Decreto 572/2025)',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   'La norma retiene cuando el pago excede 70 UVT.'),
  ('withholding', 'COMPRAS_CAFE', 'Compras de café pergamino o cereza',
   '{"rate": 0.005, "min_uvt_threshold": 70, "withholding_type": "retefuente", "applies_to": "purchase", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', false, 'DUR 1625/2016 art. 1.2.4.6.8 (Decreto 572/2025)',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   'La norma retiene cuando el pago excede 70 UVT, sumando las operaciones del mismo día con el mismo vendedor.'),
  ('withholding', 'COMBUSTIBLES', 'Compras de combustibles derivados del petróleo',
   '{"rate": 0.001, "min_uvt_threshold": 0, "withholding_type": "retefuente", "applies_to": "purchase", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', true, 'DUR 1625/2016 art. 1.2.4.10.5',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   'La tarifa está confirmada, pero el artículo no fija base mínima: el 0 es un marcador, no un valor de ley. Confirmar la base con el contador antes de activar.'),
  ('withholding', 'VEHICULOS', 'Compra de vehículos',
   '{"rate": 0.01, "min_uvt_threshold": 10, "withholding_type": "retefuente", "applies_to": "purchase", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', false, 'DUR 1625/2016 art. 1.2.4.9.1 (Decreto 572/2025)',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   NULL),
  ('withholding', 'SERVICIOS', 'Servicios generales (declarantes)',
   '{"rate": 0.04, "min_uvt_threshold": 2, "withholding_type": "retefuente", "applies_to": "service", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', false, 'DUR 1625/2016 arts. 1.2.4.4.1 (Decreto 572/2025) y 1.2.4.4.14',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   NULL),
  ('withholding', 'SERVICIOS_NO_DECL', 'Servicios generales (no declarantes)',
   '{"rate": 0.06, "min_uvt_threshold": 2, "withholding_type": "retefuente", "applies_to": "service", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', true, 'ET art. 392; DUR 1625/2016 arts. 1.2.4.4.1 y 1.2.4.4.14',
   'https://normograma.dian.gov.co/dian/compilacion/docs/estatuto_tributario.htm',
   'Aplica solo a quien no está obligado a declarar renta. El sistema no distingue declarantes: confirmar con el contador a qué proveedores aplica. A una persona natural con contrato o pagos de más de 3.300 UVT se le aplica 4 %.'),
  ('withholding', 'HOTELES_RESTAURANTES', 'Hoteles, restaurantes y hospedaje',
   '{"rate": 0.035, "min_uvt_threshold": 2, "withholding_type": "retefuente", "applies_to": "service", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', false, 'DUR 1625/2016 art. 1.2.4.10.6; Concepto DIAN 12329/2025',
   'https://normograma.dian.gov.co/dian/compilacion/docs/oficio_dian_12329_2025.htm',
   NULL),
  ('withholding', 'TRANSPORTE_PASAJEROS', 'Transporte terrestre de pasajeros',
   '{"rate": 0.035, "min_uvt_threshold": 10, "withholding_type": "retefuente", "applies_to": "service", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', false, 'DUR 1625/2016 art. 1.2.4.10.6; Concepto DIAN 12329/2025',
   'https://normograma.dian.gov.co/dian/compilacion/docs/oficio_dian_12329_2025.htm',
   NULL),
  ('withholding', 'TRANSPORTE_CARGA', 'Transporte terrestre de carga',
   '{"rate": 0.01, "min_uvt_threshold": 0, "withholding_type": "retefuente", "applies_to": "service", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', true, 'DUR 1625/2016 art. 1.2.4.4.8',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   'La tarifa está confirmada, pero el artículo no fija base mínima: el 0 es un marcador, no un valor de ley. Confirmar la base con el contador antes de activar.'),
  ('withholding', 'CONSTRUCCION', 'Contratos de construcción y urbanización',
   '{"rate": 0.02, "min_uvt_threshold": 10, "withholding_type": "retefuente", "applies_to": "service", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', false, 'DUR 1625/2016 art. 1.2.4.9.1 (Decreto 572/2025)',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   NULL),
  ('withholding', 'ASEO_VIGILANCIA', 'Aseo y vigilancia',
   '{"rate": 0.02, "min_uvt_threshold": 2, "withholding_type": "retefuente", "applies_to": "service", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', true, 'ET art. 462-1; DUR 1625/2016 art. 1.2.4.4.10; Concepto DIAN 16207/2026',
   'https://normograma.dian.gov.co/dian/compilacion/docs/oficio_dian_16207_2026.htm',
   'La DIAN indica aplicar la tarifa sobre el AIU (mínimo 10 % del contrato). El sistema calcula sobre el valor completo: confirmar con el contador antes de activar.'),
  ('withholding', 'SERVICIOS_TEMPORALES', 'Servicios temporales de empleo',
   '{"rate": 0.01, "min_uvt_threshold": 2, "withholding_type": "retefuente", "applies_to": "service", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', true, 'ET art. 462-1; DUR 1625/2016 art. 1.2.4.4.10; Concepto DIAN 16207/2026',
   'https://normograma.dian.gov.co/dian/compilacion/docs/oficio_dian_16207_2026.htm',
   'La DIAN indica aplicar la tarifa sobre el AIU (mínimo 10 % del contrato). El sistema calcula sobre el valor completo: confirmar con el contador antes de activar.'),
  ('withholding', 'SOFTWARE', 'Software, licencias y páginas web (declarantes)',
   '{"rate": 0.035, "min_uvt_threshold": 0, "withholding_type": "retefuente", "applies_to": "service", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', true, 'DUR 1625/2016 art. 1.2.4.3.1 par.',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   'La tarifa está confirmada, pero el artículo no fija base mínima: el 0 es un marcador, no un valor de ley. Confirmar la base con el contador antes de activar.'),
  ('withholding', 'HONORARIOS_PJ', 'Honorarios y comisiones (persona jurídica)',
   '{"rate": 0.11, "min_uvt_threshold": 0, "withholding_type": "retefuente", "applies_to": "fees", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', true, 'DUR 1625/2016 art. 1.2.4.3.1',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   'La tarifa está confirmada, pero el artículo no fija base mínima: el 0 es un marcador, no un valor de ley. Confirmar la base con el contador antes de activar.'),
  ('withholding', 'HONORARIOS_PN', 'Honorarios y comisiones (persona natural)',
   '{"rate": 0.1, "min_uvt_threshold": 0, "withholding_type": "retefuente", "applies_to": "fees", "supplier_type_filter": "persona_natural"}'::jsonb,
   DATE '2026-07-01', 'draft', true, 'DUR 1625/2016 art. 1.2.4.3.1',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   'La tarifa está confirmada, pero el artículo no fija base mínima: el 0 es un marcador, no un valor de ley. Confirmar la base con el contador antes de activar. Sube a 11 % si el contrato o los pagos del año superan 3.300 UVT.'),
  ('withholding', 'ARRIENDO_INMUEBLES', 'Arrendamiento de bienes inmuebles',
   '{"rate": 0.035, "min_uvt_threshold": 10, "withholding_type": "retefuente", "applies_to": "rent", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', false, 'DUR 1625/2016 art. 1.2.4.10.6; Concepto DIAN 10721/2025',
   'https://normograma.dian.gov.co/dian/compilacion/docs/oficio_dian_10721_2025.htm',
   NULL),
  ('withholding', 'ARRIENDO_MUEBLES', 'Arrendamiento de bienes muebles',
   '{"rate": 0.04, "min_uvt_threshold": 0, "withholding_type": "retefuente", "applies_to": "rent", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', true, 'DUR 1625/2016 art. 1.2.4.4.10',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   'La tarifa está confirmada, pero el artículo no fija base mínima: el 0 es un marcador, no un valor de ley. Confirmar la base con el contador antes de activar.'),
  ('withholding', 'OTROS_INGRESOS', 'Otros ingresos tributarios (declarantes)',
   '{"rate": 0.025, "min_uvt_threshold": 10, "withholding_type": "retefuente", "applies_to": "other", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', false, 'DUR 1625/2016 arts. 1.2.4.9.1 lit. i) (Decreto 572/2025) y 1.2.4.9.2',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   NULL),
  ('withholding', 'OTROS_NO_DECL', 'Otros ingresos tributarios (no declarantes)',
   '{"rate": 0.035, "min_uvt_threshold": 10, "withholding_type": "retefuente", "applies_to": "other", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', true, 'ET art. 401; DUR 1625/2016 art. 1.2.4.9.2 par. 3',
   'https://normograma.dian.gov.co/dian/compilacion/docs/estatuto_tributario.htm',
   'Aplica solo a quien no está obligado a declarar renta. El sistema no distingue declarantes: confirmar con el contador a qué proveedores aplica.'),
  ('withholding', 'RETEIVA_COMPRAS', 'ReteIVA en compras (15 % del IVA)',
   '{"rate": 0.15, "min_uvt_threshold": 10, "withholding_type": "reteiva", "applies_to": "purchase", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', false, 'ET art. 437-1; DUR 1625/2016 arts. 1.3.2.1.6 y 1.3.2.1.12',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   'La tarifa se aplica sobre el IVA, no sobre el precio.'),
  ('withholding', 'RETEIVA_SERVICIOS', 'ReteIVA en servicios (15 % del IVA)',
   '{"rate": 0.15, "min_uvt_threshold": 2, "withholding_type": "reteiva", "applies_to": "service", "supplier_type_filter": "any"}'::jsonb,
   DATE '2026-07-01', 'draft', false, 'ET art. 437-1; DUR 1625/2016 arts. 1.3.2.1.6 y 1.3.2.1.12',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   'La tarifa se aplica sobre el IVA, no sobre el precio.')
ON CONFLICT ("kind", "code", "effective_from") DO NOTHING;
