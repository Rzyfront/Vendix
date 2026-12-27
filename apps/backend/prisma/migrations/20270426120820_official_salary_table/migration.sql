-- QUI-1208 (parte 2): tabla vigente de retención sobre salarios (art. 383 ET)
-- como borrador. Sin una versión activa, la nómina sigue con la tabla que ya
-- trae el sistema, que es idéntica a esta.
--
-- DATA IMPACT:
-- Tables affected: official_fiscal_versions.
-- Expected row changes: 1 fila nueva en BORRADOR.
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ON CONFLICT DO NOTHING.

INSERT INTO "official_fiscal_versions"
  ("kind", "code", "name", "data", "effective_from", "status", "needs_review", "source_ref", "source_url", "notes")
VALUES
  ('salary_table', 'ART_383', 'Retención sobre salarios (art. 383 ET)',
   '{"brackets": [{"from_uvt": 0, "to_uvt": 95, "marginal_rate": 0, "add_uvt": 0}, {"from_uvt": 95, "to_uvt": 150, "marginal_rate": 0.19, "add_uvt": 0}, {"from_uvt": 150, "to_uvt": 360, "marginal_rate": 0.28, "add_uvt": 10}, {"from_uvt": 360, "to_uvt": 640, "marginal_rate": 0.33, "add_uvt": 69}, {"from_uvt": 640, "to_uvt": 945, "marginal_rate": 0.35, "add_uvt": 162}, {"from_uvt": 945, "to_uvt": 2300, "marginal_rate": 0.37, "add_uvt": 268}, {"from_uvt": 2300, "to_uvt": null, "marginal_rate": 0.39, "add_uvt": 770}]}'::jsonb,
   DATE '2019-12-27', 'draft', false, 'ET art. 383, modificado por el art. 42 de la Ley 2010 de 2019; DUR 1625/2016 art. 1.2.4.1.17',
   'https://normograma.dian.gov.co/dian/compilacion/docs/decreto_1625_2016.htm',
   'Es la misma tabla que la nómina ya usa: activarla no cambia ningún cálculo.')
ON CONFLICT ("kind", "code", "effective_from") DO NOTHING;
