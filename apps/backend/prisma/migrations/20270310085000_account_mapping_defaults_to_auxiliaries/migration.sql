-- =====================================================
-- Cuentas contables: defaults de mapeo a cuentas auxiliares
-- =====================================================
-- DATA IMPACT:
-- Tables affected:
--   chart_of_accounts            INSERT only (no UPDATE, no DELETE).
--   accounting_account_mappings  ADD COLUMN origin (default 'user'), a
--                                one-time UPDATE origin = 'system' (step 2a)
--                                and UPDATE account_id + origin of the
--                                rows steps 2b/3 move (no INSERT, no DELETE;
--                                updated_at is kept).
--   accounting_entries / accounting_entry_lines: NOT touched (posted history
--   stays exactly as it is).
-- Expected row changes:
--   0. (step 2a) origin = 'system' only for rows whose code is one the
--      system wrote for that key in a PUBLISHED version
--      (PUBLISHED_SYSTEM_DEFAULTS + FORMER_SYSTEM_DEFAULTS); runs only when
--      the column is added. Steps 2b and 3 mark 'system' the rows they move.
--      Every other row stays 'user' (C1: the merchant's choice is respected).
--      Expected: at most one row per organization/store and mapping key.
--   1. chart_of_accounts: per accounting entity, create the auxiliary accounts
--      (6 digits, accepts_entries = TRUE) that the new defaults point to when
--      the entity has the parent account but not the auxiliary
--      (80 candidate codes, plus the parents 1320, 37 and 3705; includes
--      the payroll auxiliaries of 5105 the former defaults 5110/5205 move to). Entities
--      with the full current PUC get only the 16 new codes
--      (1320, 132005, 136595, 138095, 233520, 237095, 238030, 412095, 510560, 510595, 520575,
--      520578, 612095, 720572, 720575, 720578) when their parent exists.
--      412095 / 612095 (Otras Industrias Manufactureras) are not defaults:
--      the setup wizard proposes them to manufacturing stores; no mapping is
--      moved to them here.
--   2. accounting_account_mappings (org rows and store overrides): a row whose
--      account is the OLD grouping default of its own mapping key (e.g.
--      expense.approved.expense -> 5195) moves to the new auxiliary default
--      of that key in the same accounting entity (5195 -> 519595). Review r1
--      H2: the same for the grouping codes the system used as default in
--      earlier versions (FORMER_SYSTEM_DEFAULTS, e.g. payroll contributions on
--      5110 Honorarios -> 510568), which the seed wrote, not the merchant.
--      Up to 196 keys per organization/store; rows already on an auxiliary
--      account, or customised to another postable account, are untouched.
--   3. accounting_account_mappings customised by the merchant to ANOTHER
--      grouping account (still unusable for movements) move ONLY to the
--      current default of their own key when it hangs from that same grouping
--      (e.g. ReteICA on 1355 -> 135517). That code is the system default of
--      the key, so the move marks the row 'system' and the engine
--      validates its meaning (equivalent or suspense
--      account with notice, never a foreign account). Any other row is left
--      as is: picking a subaccount by number («XX95», the
--      canonical auxiliary or any «XX05») would assign a concept nobody chose
--      without validating its meaning. Those rows keep origin 'user' on a
--      grouping account: Mapeos shows them in red with the reason and the
--      engine posts them to «Partidas por Clasificar» with a notice until the
--      merchant picks the subaccount.
--   Rows without accounting entity (organization rows, accounting_entity_id
--   IS NULL) are covered too, as in 20260719170000_seed_puc_133005: steps 1a/1b
--   create the auxiliary under the null-entity parent when missing, and steps
--   2/3 already match the leaf with IS NOT DISTINCT FROM. Expected: at most one
--   row per code and null-entity parent (0 when the organization only has
--   per-entity charts). New accounts inherit is_active from their parent, so
--   no active auxiliary hangs from an inactive parent; a mapping whose new
--   auxiliary is inactive is not moved (steps 2/3 require is_active).
--   Name guard (steps 2 and 3): EVERY destination code of both
--   steps carries its Vendix PUC name (pinned by
--   system-account-meanings.migration.spec.ts). When an entity has the code
--   under another name (imported chart: e.g. 237025 Embargos judiciales or
--   138005 Depositarios in the Decreto 2650), no mapping is moved to it: the
--   row stays on its grouping account so Mapeos flags it and the merchant
--   decides. Names are compared case- and accent-insensitively. Step 3 also
--   leaves the row when its own key default exists under that grouping with
--   a foreign name.
--   Decreto 2650 clashes (step 1b): the 27 codes
--   whose Vendix name means another concept in the 2650
--   (DECRETO_2650_CLASH_CODES: 132005, 135510, 138005, 231505, 237025, 417005, 531520,
--   5105 68/69/70…) are created only in a chart that already follows
--   the Vendix numbering (one of them carries its Vendix name); elsewhere the
--   engine resolves the concept by meaning (equivalent or suspense account,
--   with notice).
--   Guard of steps 2b and 3: the destination must carry the Vendix name, account
--   type and nature of its code (name_guard); any difference leaves the row
--   on its grouping account.
--   Parents must be grouping accounts of the same type; new accounts
--   take the parent's level + 1. The unused settlement.paid.{severance,
--   severance_interest,bonus,vacation} keys are not moved (no handler uses
--   them), nor are settlement.approved.{severance,severance_interest,bonus,
--   vacation}: the settlement drains the payroll.approved.*_payable keys.
--   The meaning of every moved row is validated again by the engine
--   (moved rows are marked origin 'system').
--   Production dry-run, 2026-12-13: read-only SELECT copy (04:58 -05) of
--   organizations, stores, accounting_entities, chart_of_accounts,
--   accounting_account_mappings, withholding_concepts, expense_categories,
--   categories and fixed_asset_categories, taken through the runbook route
--   (SSH + docker exec of the active API container, its DATABASE_URL never
--   printed, BEGIN TRANSACTION READ ONLY ... ROLLBACK); restored into a
--   disposable local Postgres whose schema is origin/main (the same 816
--   migrations production has applied); the branch migrations applied there
--   with `prisma migrate deploy`; copy and container deleted afterwards.
--   Input: 44 charts (39 organizations), 26630 accounts, 11881 mappings,
--   origin column absent.
--     1a parents created 44 (1320); 1b auxiliaries created 660 (15 codes x
--     44 charts; 132005 the only Decreto 2650 clash code created); 2a origin
--     backfill: system 11489, user 392; 2b moved 8431 rows (6881 org, 1550
--     store); 3 moved 192 rows (org; all of them origin=user before the step,
--     on a grouping account); final origin: system 11681, user 200; 846 rows
--     stay on a grouping account, all of them on dead keys no flow reads; 0
--     active 'system' rows of live keys fail their concept afterwards (no
--     merchant to warn).
--     Measured on the restored copy (before/after row diff): chart_of_accounts
--     +704 rows in 39 organizations (16 codes x 44 charts); 8623 mapping rows
--     changed account_id in 39 organizations (largest 655 in one
--     organization); 0 rows deleted; nothing else changed. Second run of this
--     SQL on the migrated copy: 0 rows changed.
--   The script below replayed the same SQL in memory against the same copy
--   and printed exactly these counts:
--     cd apps/backend && DATABASE_URL=<copy of prod, read-only> \
--       npx ts-node --transpile-only \
--       scripts/accounting-system-meaning-dry-run.ts --details
--   It replays steps 1a, 1b, 2a, 2b and 3 of THIS file in memory
--   (value tables parsed from this SQL) and only SELECTs inside
--   BEGIN TRANSACTION READ ONLY ... ROLLBACK.
--   LOCAL dev DB counts (not production), 2026-12-13, 24 plans, 14594
--   accounts, 3873 mappings, origin column absent:
--     1a parents created 24 (1320); 1b auxiliaries created 360 (15 codes x 24
--     plans, 132005 among them; no other clash code); 2a origin = system
--     3792 rows; 2b moved 2672 rows (2495 org, 177 store); 3 moved 48 rows
--     (org); 288 rows stay on a grouping account, all of them on dead keys
--     no flow reads (settlement.*, payroll.paid.*,
--     payroll.approved.social_security*); 0 rows of live keys stay on a
--     grouping; 0 active 'system' rows of live keys fail their concept
--     afterwards (no merchant to warn in this dataset). The older figures of the first dry-run (384 accounts,
--     3008 -> 96 rows) are historical and no longer apply to this SQL.
-- Approval: Rafael 2026-12-11 and 2026-12-12/13 via Aurora.
-- Snapshot: data copy for the dry-run taken 2026-12-13 04:58 -05 (read-only,
--   deleted after the run). An RDS snapshot of production is still mandatory
--   right before the deploy (taken by the release).
-- Lock: step 2a takes an ACCESS EXCLUSIVE lock on
--   accounting_account_mappings (ADD COLUMN + backfill) that lasts until
--   COMMIT, and the POS reads that table on every sale, so sales wait while
--   this migration runs. SET LOCAL lock_timeout = '5s' only bounds the wait to
--   take the lock: if a long reader holds it, the migration fails with P3009
--   and rolls back cleanly (no partial change). Before the deploy run
--   SELECT count(*) FROM accounting_account_mappings; on prod (read-only;
--   11881 rows in the 2026-12-13 copy, see above); above ~100k rows deploy
--   off-peak. Deploy off-peak in any case.
--   P3009 procedure: check `npx prisma migrate status` and the backend logs;
--   find the blocker; confirm nothing was applied (_prisma_migrations
--   applied_steps_count = 0: the transaction rolled back), then
--   `npx prisma migrate resolve --rolled-back
--   20270310085000_account_mapping_defaults_to_auxiliaries` and re-run
--   `npx prisma migrate deploy` off-peak (skill vendix-prisma-migrations,
--   Rule 3).
-- Destructive operations: none.
-- FK/cascade risk: none. New accounts reference parents of the same entity;
--   mappings only switch account_id to an account of the same entity.
-- Idempotency: INSERTs guarded by NOT EXISTS on (organization, entity IS NOT
--   DISTINCT FROM, code) + ON CONFLICT DO NOTHING, which respects both partial
--   uniques (chart_of_accounts_entity_code_uidx and
--   chart_of_accounts_org_code_no_entity_uidx); the
--   UPDATEs only match rows that still point to a non-postable account, so a
--   re-run changes nothing.
-- Source of truth: src/common/services/data/default-account-mappings.data.ts
--   and src/common/services/data/colombia-puc.data.ts
-- =====================================================

-- 1a. Parent accounts the auxiliaries below need: 1320 under 13, and (inherited
--     charts of 198 accounts without them) 37 under 3 and 3705
--     under 37, so 370505 (opening balance of the initial inventory load)
--     can be created. One statement per level: a parent inserted by a
--     statement is visible to the next one. The parent must be a
--     grouping account (accepts_entries = FALSE) of the same account type,
--     and the new account takes the parent's level + 1.
INSERT INTO chart_of_accounts
  (organization_id, accounting_entity_id, code, name, account_type, nature,
   parent_id, level, is_active, accepts_entries, created_at, updated_at)
SELECT p.organization_id, p.accounting_entity_id, a.code, a.name,
       a.account_type::account_type_enum, a.nature::account_nature_enum,
       p.id, p.level + 1, p.is_active, FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (VALUES
  ('37', 'Resultados de Ejercicios Anteriores', 'equity', 'credit', '3')
) AS a(code, name, account_type, nature, parent_code)
JOIN chart_of_accounts p
  ON p.code = a.parent_code
 AND p.accepts_entries = FALSE
 AND p.account_type = a.account_type::account_type_enum
 -- The parent must mean what the Vendix PUC names it (a distinctive
 -- word of its name, accent- and case-insensitive); otherwise the auxiliary
 -- is not created and the engine resolves the concept (equivalent or
 -- «Partidas por Clasificar»).
 AND EXISTS (
   SELECT 1 FROM (VALUES
     ('3', 'patri')
   ) AS ps(code, stem)
   WHERE ps.code = a.parent_code
     AND lower(translate(p.name, 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun')) LIKE '%' || ps.stem || '%'
 )
WHERE NOT EXISTS (
    SELECT 1 FROM chart_of_accounts c
    WHERE c.organization_id = p.organization_id
      AND c.accounting_entity_id IS NOT DISTINCT FROM p.accounting_entity_id
      AND c.code = a.code
  )
ON CONFLICT DO NOTHING;

INSERT INTO chart_of_accounts
  (organization_id, accounting_entity_id, code, name, account_type, nature,
   parent_id, level, is_active, accepts_entries, created_at, updated_at)
SELECT p.organization_id, p.accounting_entity_id, a.code, a.name,
       a.account_type::account_type_enum, a.nature::account_nature_enum,
       p.id, p.level + 1, p.is_active, FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (VALUES
  ('1320', 'Cuentas por Cobrar a Vinculados Económicos', 'asset', 'debit', '13'),
  ('3705', 'Utilidades Acumuladas', 'equity', 'credit', '37')
) AS a(code, name, account_type, nature, parent_code)
JOIN chart_of_accounts p
  ON p.code = a.parent_code
 AND p.accepts_entries = FALSE
 AND p.account_type = a.account_type::account_type_enum
 -- The parent must mean what the Vendix PUC names it (a distinctive
 -- word of its name, accent- and case-insensitive); otherwise the auxiliary
 -- is not created and the engine resolves the concept (equivalent or
 -- «Partidas por Clasificar»).
 AND EXISTS (
   SELECT 1 FROM (VALUES
     ('13', 'deudo'),
     ('37', 'resul')
   ) AS ps(code, stem)
   WHERE ps.code = a.parent_code
     AND lower(translate(p.name, 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun')) LIKE '%' || ps.stem || '%'
 )
WHERE NOT EXISTS (
    SELECT 1 FROM chart_of_accounts c
    WHERE c.organization_id = p.organization_id
      AND c.accounting_entity_id IS NOT DISTINCT FROM p.accounting_entity_id
      AND c.code = a.code
  )
ON CONFLICT DO NOTHING;

-- 1b. Auxiliary accounts used by the defaults (and by step 3).
-- vendix_clash_names = Vendix names of the codes that mean another
-- concept in the Decreto 2650 (same list as DECRETO_2650_CLASH_CODES).
WITH vendix_clash_names(code, name) AS (
  VALUES
     ('132005', 'Vinculados Económicos Nacionales'),
     ('135510', 'Retención en la Fuente a Favor'),
     ('135515', 'IVA Retenido'),
     ('135517', 'ICA Retenido'),
     ('138005', 'Deudores Varios'),
     ('231505', 'A Compañías Vinculadas'),
     ('236520', 'Servicios'),
     ('236525', 'Compras'),
     ('237025', 'Aportes Caja de Compensación'),
     ('237030', 'Aportes ICBF'),
     ('237035', 'Aportes SENA'),
     ('251005', 'Cesantías Ley 50 de 1990'),
     ('414010', 'Restaurantes'),
     ('417005', 'Otras Actividades de Servicios'),
     ('425005', 'Utilidad en Venta de Propiedad, Planta y Equipo'),
     ('510568', 'Aportes a EPS'),
     ('510569', 'Aportes a Pensión'),
     ('510570', 'Aportes a ARL'),
     ('520568', 'Aportes a EPS'),
     ('520569', 'Aportes a Pensión'),
     ('520570', 'Aportes a ARL'),
     ('529505', 'Faltantes de Inventario'),
     ('531010', 'Venta de Propiedad, Planta y Equipo'),
     ('531520', 'Indemnizaciones'),
     ('720568', 'Aportes a EPS'),
     ('720569', 'Aportes a Pensión'),
     ('720570', 'Aportes a ARL')
)
INSERT INTO chart_of_accounts
  (organization_id, accounting_entity_id, code, name, account_type, nature,
   parent_id, level, is_active, accepts_entries, created_at, updated_at)
SELECT p.organization_id, p.accounting_entity_id, a.code, a.name,
       a.account_type::account_type_enum, a.nature::account_nature_enum,
       p.id, p.level + 1, p.is_active, TRUE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (VALUES
  ('110505', 'Caja General', 'asset', 'debit', '1105'),
  ('111005', 'Moneda Nacional', 'asset', 'debit', '1110'),
  ('130505', 'Clientes Nacionales', 'asset', 'debit', '1305'),
  ('132005', 'Vinculados Económicos Nacionales', 'asset', 'debit', '1320'),
  ('133015', 'A Trabajadores', 'asset', 'debit', '1330'),
  ('135510', 'Retención en la Fuente a Favor', 'asset', 'debit', '1355'),
  ('136595', 'Otras Cuentas por Cobrar a Trabajadores', 'asset', 'debit', '1365'),
  ('138005', 'Deudores Varios', 'asset', 'debit', '1380'),
  ('138095', 'Otros Deudores Varios', 'asset', 'debit', '1380'),
  ('143505', 'Mercancías en Existencia', 'asset', 'debit', '1435'),
  ('152005', 'Maquinaria y Equipo Industrial', 'asset', 'debit', '1520'),
  ('159210', 'Maquinaria y Equipo', 'asset', 'credit', '1592'),
  ('220505', 'Proveedores Nacionales', 'liability', 'credit', '2205'),
  ('231505', 'A Compañías Vinculadas', 'liability', 'credit', '2315'),
  ('233520', 'Comisiones por Pagar', 'liability', 'credit', '2335'),
  ('235505', 'Accionistas', 'liability', 'credit', '2355'),
  ('236570', 'Otras Retenciones', 'liability', 'credit', '2365'),
  ('237005', 'Aportes EPS', 'liability', 'credit', '2370'),
  ('237006', 'Aportes ARL', 'liability', 'credit', '2370'),
  ('237025', 'Aportes Caja de Compensación', 'liability', 'credit', '2370'),
  ('237030', 'Aportes ICBF', 'liability', 'credit', '2370'),
  ('237035', 'Aportes SENA', 'liability', 'credit', '2370'),
  ('237095', 'Otras Deducciones de Nómina', 'liability', 'credit', '2370'),
  ('238005', 'Acreedores Varios', 'liability', 'credit', '2380'),
  ('238030', 'Fondos de Cesantías y/o Pensiones', 'liability', 'credit', '2380'),
  ('240802', 'IVA Generado por Ventas', 'liability', 'credit', '2408'),
  ('241205', 'ICA por Pagar - Vigencia Corriente', 'liability', 'credit', '2412'),
  ('243605', 'Impuesto al Consumo', 'liability', 'credit', '2436'),
  ('250505', 'Salarios por Pagar', 'liability', 'credit', '2505'),
  ('251005', 'Cesantías Ley 50 de 1990', 'liability', 'credit', '2510'),
  ('251505', 'Intereses sobre Cesantías', 'liability', 'credit', '2515'),
  ('252005', 'Prima de Servicios', 'liability', 'credit', '2520'),
  ('252505', 'Vacaciones Consolidadas', 'liability', 'credit', '2525'),
  ('280505', 'Anticipos de Clientes', 'liability', 'credit', '2805'),
  ('310505', 'Capital Autorizado', 'equity', 'credit', '3105'),
  ('370505', 'Utilidades Acumuladas', 'equity', 'credit', '3705'),
  ('412095', 'Otras Industrias Manufactureras', 'revenue', 'credit', '4120'),
  ('413505', 'Venta de Mercancías', 'revenue', 'credit', '4135'),
  ('417005', 'Otras Actividades de Servicios', 'revenue', 'credit', '4170'),
  ('417505', 'Devoluciones en Ventas', 'revenue', 'debit', '4175'),
  ('417510', 'Rebajas y Descuentos en Ventas', 'revenue', 'debit', '4175'),
  ('424505', 'Utilidad en Venta de Inversiones', 'revenue', 'credit', '4245'),
  ('425005', 'Utilidad en Venta de Propiedad, Planta y Equipo', 'revenue', 'credit', '4250'),
  ('429505', 'Aprovechamientos', 'revenue', 'credit', '4295'),
  ('510506', 'Sueldos', 'expense', 'debit', '5105'),
  ('510527', 'Auxilio de Transporte', 'expense', 'debit', '5105'),
  ('510560', 'Indemnizaciones Laborales', 'expense', 'debit', '5105'),
  ('510530', 'Cesantías', 'expense', 'debit', '5105'),
  ('510533', 'Intereses sobre Cesantías', 'expense', 'debit', '5105'),
  ('510536', 'Prima de Servicios', 'expense', 'debit', '5105'),
  ('510539', 'Vacaciones', 'expense', 'debit', '5105'),
  ('510568', 'Aportes a EPS', 'expense', 'debit', '5105'),
  ('510569', 'Aportes a Pensión', 'expense', 'debit', '5105'),
  ('510570', 'Aportes a ARL', 'expense', 'debit', '5105'),
  ('510572', 'Aportes a Caja de Compensación', 'expense', 'debit', '5105'),
  ('510575', 'Aportes ICBF', 'expense', 'debit', '5105'),
  ('510578', 'Aportes SENA', 'expense', 'debit', '5105'),
  ('510595', 'Otros Gastos de Personal', 'expense', 'debit', '5105'),
  ('513520', 'Procesamiento Electrónico de Datos', 'expense', 'debit', '5135'),
  ('513595', 'Otros Servicios', 'expense', 'debit', '5135'),
  ('516010', 'Maquinaria y Equipo', 'expense', 'debit', '5160'),
  ('519595', 'Otros Gastos Diversos', 'expense', 'debit', '5195'),
  ('519910', 'Deudores', 'expense', 'debit', '5199'),
  ('520506', 'Sueldos', 'expense', 'debit', '5205'),
  ('520568', 'Aportes a EPS', 'expense', 'debit', '5205'),
  ('520575', 'Aportes ICBF', 'expense', 'debit', '5205'),
  ('520578', 'Aportes SENA', 'expense', 'debit', '5205'),
  ('529505', 'Faltantes de Inventario', 'expense', 'debit', '5295'),
  ('529595', 'Otros Gastos de Ventas', 'expense', 'debit', '5295'),
  ('530515', 'Comisiones', 'expense', 'debit', '5305'),
  ('531010', 'Venta de Propiedad, Planta y Equipo', 'expense', 'debit', '5310'),
  ('531520', 'Indemnizaciones', 'expense', 'debit', '5315'),
  ('539595', 'Otros Gastos No Operacionales', 'expense', 'debit', '5395'),
  ('612095', 'Otras Industrias Manufactureras', 'expense', 'debit', '6120'),
  ('613505', 'Costo de Mercancías Vendidas', 'expense', 'debit', '6135'),
  ('720505', 'Sueldos y Jornales', 'expense', 'debit', '7205'),
  ('720568', 'Aportes a EPS', 'expense', 'debit', '7205'),
  ('720572', 'Aportes a Caja de Compensación', 'expense', 'debit', '7205'),
  ('720575', 'Aportes ICBF', 'expense', 'debit', '7205'),
  ('720578', 'Aportes SENA', 'expense', 'debit', '7205')
) AS a(code, name, account_type, nature, parent_code)
-- Never under a postable account nor under a parent of another type.
JOIN chart_of_accounts p
  ON p.code = a.parent_code
 AND p.accepts_entries = FALSE
 AND p.account_type = a.account_type::account_type_enum
 -- The parent must mean what the Vendix PUC names it (a distinctive
 -- word of its name, accent- and case-insensitive); otherwise the auxiliary
 -- is not created and the engine resolves the concept (equivalent or
 -- «Partidas por Clasificar»).
 AND EXISTS (
   SELECT 1 FROM (VALUES
     ('1105', 'caja'),
     ('1110', 'banco'),
     ('1305', 'clien'),
     ('1320', 'vincu'),
     ('1330', 'antic'),
     ('1355', 'contr'),
     ('1365', 'traba'),
     ('1380', 'deudo'),
     ('1435', 'merca'),
     ('1520', 'maqui'),
     ('1592', 'depre'),
     ('2205', 'prove'),
     ('2315', 'vincu'),
     ('2335', 'costo'),
     ('2355', 'accio'),
     ('2365', 'reten'),
     ('2370', 'reten'),
     ('2380', 'acree'),
     ('2408', 'impue'),
     ('2412', 'indus'),
     ('2436', 'consu'),
     ('2505', 'salar'),
     ('2510', 'conso'),
     ('2515', 'inter'),
     ('2520', 'servi'),
     ('2525', 'conso'),
     ('2805', 'antic'),
     ('3105', 'suscr'),
     ('3705', 'utili'),
     ('4120', 'manuf'),
     ('4135', 'comer'),
     ('4170', 'servi'),
     ('4175', 'devol'),
     ('4245', 'inver'),
     ('4250', 'utili'),
     ('4295', 'diver'),
     ('5105', 'perso'),
     ('5135', 'servi'),
     ('5160', 'depre'),
     ('5195', 'diver'),
     ('5199', 'provi'),
     ('5205', 'perso'),
     ('5295', 'diver'),
     ('5305', 'finan'),
     ('5310', 'perdi'),
     ('5315', 'extra'),
     ('5395', 'diver'),
     ('6120', 'manuf'),
     ('6135', 'comer'),
     ('7205', 'direc')
   ) AS ps(code, stem)
   WHERE ps.code = a.parent_code
     AND lower(translate(p.name, 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun')) LIKE '%' || ps.stem || '%'
 )
WHERE NOT EXISTS (
    SELECT 1 FROM chart_of_accounts c
    WHERE c.organization_id = p.organization_id
      AND c.accounting_entity_id IS NOT DISTINCT FROM p.accounting_entity_id
      AND c.code = a.code
  )
  -- A code whose Vendix name means ANOTHER concept in the Decreto 2650
  -- (DECRETO_2650_CLASH_CODES, puc-2650-clashes.data.ts) is created only in a
  -- plan that follows the Vendix numbering: one where at least one of those
  -- codes already carries its Vendix name and none carries another
  -- name (a 2650 plan completed by a forced seed has both). In any other
  -- plan the engine resolves the concept by meaning (equivalent or suspense,
  -- with notice).
  AND (
    a.code NOT IN (SELECT vc.code FROM vendix_clash_names vc)
    OR NOT EXISTS (
      SELECT 1
      FROM chart_of_accounts f
      JOIN vendix_clash_names vc ON vc.code = f.code
      WHERE f.organization_id = p.organization_id
        AND f.accounting_entity_id IS NOT DISTINCT FROM p.accounting_entity_id
        AND lower(translate(btrim(f.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'))
          <> lower(translate(vc.name, 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'))
    ) AND EXISTS (
      SELECT 1
      FROM chart_of_accounts v
      JOIN vendix_clash_names vc ON vc.code = v.code
      WHERE v.organization_id = p.organization_id
        AND v.accounting_entity_id IS NOT DISTINCT FROM p.accounting_entity_id
        AND lower(translate(btrim(v.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'))
          = lower(translate(vc.name, 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'))
    )
  )
ON CONFLICT DO NOTHING;

-- 2a. origin of every mapping row, set HERE (before steps 2 and 3
--     move rows) so it reflects who wrote the row in production:
--     'system' only for a row whose code is one the SYSTEM wrote for its key
--     in a published version (PUBLISHED_SYSTEM_DEFAULTS: the defaults of the
--     last published release, which the seed and the old wizard wrote; plus
--     FORMER_SYSTEM_DEFAULTS: defaults of earlier published releases). Steps
--     2 and 3 also mark 'system' the rows they move. Everything else stays
--     'user' and is respected (C1): a new 6-digit default, an industry preset
--     or a code of an unpublished version in a row was chosen by a person.
--     The engine validates 'system' rows by the meaning of their key
--     (equivalent or suspense account with notice, never a foreign account).
--     Runs only when the column did not exist yet (one-time backfill); the
--     CHECK constraint is added by 20270312090000_account_mapping_origin.
--     accounting_account_mappings is read on every sale, so the
--     ALTER gives up instead of queueing the POS behind a long reader.
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'accounting_account_mappings' AND column_name = 'origin'
  ) THEN
    ALTER TABLE accounting_account_mappings
      ADD COLUMN origin VARCHAR(10) NOT NULL DEFAULT 'user';

    WITH published_codes(mapping_key, code) AS (
      VALUES
      ('ap.payment.accounts_payable', '2205'),
      ('ap.payment.cash_bank', '1110'),
      ('ap.write_off.accounts_payable', '2205'),
      ('ap.write_off.other_income', '4295'),
      ('ar.write_off.accounts_receivable', '1305'),
      ('ar.write_off.bad_debt', '5199'),
      ('cash_register.closed.bank', '1110'),
      ('cash_register.closed.cash', '1105'),
      ('cash_register.closed.shortage', '5295'),
      ('cash_register.closed.surplus', '4295'),
      ('cash_register.movement.cash', '1105'),
      ('cash_register.movement.other', '2805'),
      ('cash_register.opened.cash', '1105'),
      ('cash_register.opened.cash_base', '1110'),
      ('commission.calculated.expense', '5295'),
      ('commission.calculated.payable', '2335'),
      ('credit_note.accepted.accounts_receivable', '1305'),
      ('credit_note.accepted.customer_refund_payable', '2805'),
      ('credit_note.accepted.ica_payable', '2412'),
      ('credit_note.accepted.inc_payable', '2436'),
      ('credit_note.accepted.iva_payable', '240802'),
      ('credit_note.accepted.sales_returns', '4175'),
      ('credit_sale.created.accounts_receivable', '1305'),
      ('credit_sale.created.ica_payable', '2412'),
      ('credit_sale.created.inc_payable', '2436'),
      ('credit_sale.created.iva_payable', '240802'),
      ('credit_sale.created.revenue', '4135'),
      ('credit_sale.created.sales_discount', '4175'),
      ('credit_sale.created.shipping_income', '414505'),
      ('credit_sale.created.vat_payable', '2408'),
      ('depreciation.monthly.accumulated_depreciation', '1592'),
      ('depreciation.monthly.depreciation_expense', '5199'),
      ('dispatch_note.delivered.cogs', '6135'),
      ('dispatch_note.delivered.inventory', '1435'),
      ('dispatch_note.received.accounts_payable', '2205'),
      ('dispatch_note.received.inventory', '1435'),
      ('dispatch_note.return.cogs', '6135'),
      ('dispatch_note.return.inventory', '1435'),
      ('dispatch_route.closed.cash', '1105'),
      ('dispatch_route.closed.shortage_receivable', '1365'),
      ('dispatch_route.closed.surplus', '4295'),
      ('dispatch_route.settlement.accounts_payable', '2205'),
      ('dispatch_route.settlement.transport_cost', '523550'),
      ('disposal.fixed_asset.accumulated_depreciation', '1592'),
      ('disposal.fixed_asset.asset_cost', '1520'),
      ('disposal.fixed_asset.cash', '1105'),
      ('disposal.fixed_asset.gain', '4245'),
      ('disposal.fixed_asset.loss', '5310'),
      ('expense.approved.accounts_payable', '2205'),
      ('expense.approved.expense', '5195'),
      ('expense.cancelled.accounts_payable', '2205'),
      ('expense.cancelled.expense', '5195'),
      ('expense.paid.accounts_payable', '2205'),
      ('expense.paid.cash', '1105'),
      ('expense.refunded.accounts_payable', '2205'),
      ('expense.refunded.cash', '1105'),
      ('expense.refunded.expense', '5195'),
      ('intercompany_transfer.received.inventory', '1435'),
      ('intercompany_transfer.received.payable', '2355'),
      ('intercompany_transfer.shipped.inventory', '1435'),
      ('intercompany_transfer.shipped.receivable', '1365'),
      ('inventory.adjusted.inventory', '1435'),
      ('inventory.adjusted.shrinkage', '5295'),
      ('inventory.initial_load.equity', '3105'),
      ('invoice.validated.accounts_receivable', '1305'),
      ('invoice.validated.ica_payable', '2412'),
      ('invoice.validated.inc_payable', '2436'),
      ('invoice.validated.iva_payable', '240802'),
      ('invoice.validated.revenue', '4135'),
      ('invoice.validated.shipping_income', '414505'),
      ('invoice.validated.vat_payable', '2408'),
      ('kitchen.fired.cogs', '6135'),
      ('kitchen.fired.inventory', '1435'),
      ('layaway.cancelled.advance', '2805'),
      ('layaway.cancelled.forfeit_income', '4295'),
      ('layaway.cancelled.refund', '1105'),
      ('layaway.cancelled.refund_bank', '1110'),
      ('layaway.cancelled.refund_wallet', '2805'),
      ('layaway.completed.customer_advance', '2805'),
      ('layaway.completed.revenue', '4135'),
      ('layaway.payment.bank', '1110'),
      ('layaway.payment.cash', '1105'),
      ('layaway.payment.customer_advance', '2805'),
      ('lodging.deposit.bank', '1110'),
      ('lodging.deposit.cash', '1105'),
      ('lodging.deposit.customer_advance', '2805'),
      ('lodging.deposit_retained.customer_advance', '2805'),
      ('lodging.deposit_retained.penalty_income', '4295'),
      ('lodging.folio_payment.bank', '1110'),
      ('lodging.folio_payment.cash', '1105'),
      ('lodging.folio_payment.customer_advance', '2805'),
      ('lodging.folio_settlement.customer_advance', '2805'),
      ('lodging.folio_settlement.receivable', '1305'),
      ('order.completed.cogs', '6135'),
      ('order.completed.inventory', '1435'),
      ('order_item.prepared_disposition.cogs', '6135'),
      ('order_item.prepared_reuse.inventory', '1435'),
      ('order_item.prepared_waste.shrinkage', '5295'),
      ('payment.received.accounts_receivable', '1305'),
      ('payment.received.bank', '1110'),
      ('payment.received.cash', '1105'),
      ('payment.received.ica_payable', '2412'),
      ('payment.received.inc_payable', '2436'),
      ('payment.received.iva_payable', '240802'),
      ('payment.received.revenue', '4135'),
      ('payment.received.sales_discount', '4175'),
      ('payment.received.shipping_income', '414505'),
      ('payment.received.tip_payable', '238005'),
      ('payment.received.vat_payable', '2408'),
      ('payment.received.wompi', '1110'),
      ('payroll.approved.advance_deduction', '1450'),
      ('payroll.approved.arl_expense', '510570'),
      ('payroll.approved.arl_expense', '5110'),
      ('payroll.approved.arl_expense.administrative', '510570'),
      ('payroll.approved.arl_expense.operational', '720570'),
      ('payroll.approved.arl_expense.sales', '520570'),
      ('payroll.approved.arl_payable', '2370'),
      ('payroll.approved.bonus_payable', '2520'),
      ('payroll.approved.compensation_fund_expense', '510572'),
      ('payroll.approved.compensation_fund_expense', '5110'),
      ('payroll.approved.compensation_fund_expense.administrative', '510572'),
      ('payroll.approved.compensation_fund_expense.operational', '7205'),
      ('payroll.approved.compensation_fund_expense.sales', '520572'),
      ('payroll.approved.compensation_fund_payable', '2370'),
      ('payroll.approved.health_employer', '510568'),
      ('payroll.approved.health_employer', '5110'),
      ('payroll.approved.health_employer.administrative', '510568'),
      ('payroll.approved.health_employer.operational', '720568'),
      ('payroll.approved.health_employer.sales', '520568'),
      ('payroll.approved.health_employer_payable', '2370'),
      ('payroll.approved.health_payable', '2370'),
      ('payroll.approved.icbf_expense', '510575'),
      ('payroll.approved.icbf_expense', '5110'),
      ('payroll.approved.icbf_expense.administrative', '510575'),
      ('payroll.approved.icbf_expense.operational', '7205'),
      ('payroll.approved.icbf_expense.sales', '5205'),
      ('payroll.approved.icbf_payable', '2370'),
      ('payroll.approved.labor_withholding', '236505'),
      ('payroll.approved.payroll_expense', '5105'),
      ('payroll.approved.payroll_expense.administrative', '5105'),
      ('payroll.approved.payroll_expense.operational', '7205'),
      ('payroll.approved.payroll_expense.sales', '5205'),
      ('payroll.approved.pension_employer', '510569'),
      ('payroll.approved.pension_employer', '5110'),
      ('payroll.approved.pension_employer.administrative', '510569'),
      ('payroll.approved.pension_employer.operational', '720569'),
      ('payroll.approved.pension_employer.sales', '520569'),
      ('payroll.approved.pension_employer_payable', '2380'),
      ('payroll.approved.pension_payable', '2380'),
      ('payroll.approved.provision_bonus', '510536'),
      ('payroll.approved.provision_bonus', '5205'),
      ('payroll.approved.provision_bonus.administrative', '510536'),
      ('payroll.approved.provision_bonus.operational', '720536'),
      ('payroll.approved.provision_bonus.sales', '520536'),
      ('payroll.approved.provision_severance', '510530'),
      ('payroll.approved.provision_severance', '5205'),
      ('payroll.approved.provision_severance.administrative', '510530'),
      ('payroll.approved.provision_severance.operational', '720530'),
      ('payroll.approved.provision_severance.sales', '520530'),
      ('payroll.approved.provision_severance_interest', '510533'),
      ('payroll.approved.provision_severance_interest', '5205'),
      ('payroll.approved.provision_severance_interest.administrative', '510533'),
      ('payroll.approved.provision_severance_interest.operational', '720533'),
      ('payroll.approved.provision_severance_interest.sales', '520533'),
      ('payroll.approved.provision_vacation', '510539'),
      ('payroll.approved.provision_vacation', '5205'),
      ('payroll.approved.provision_vacation.administrative', '510539'),
      ('payroll.approved.provision_vacation.operational', '720539'),
      ('payroll.approved.provision_vacation.sales', '520539'),
      ('payroll.approved.reimbursable_receivable', '1355'),
      ('payroll.approved.salaries_payable', '2505'),
      ('payroll.approved.sena_expense', '510578'),
      ('payroll.approved.sena_expense', '5110'),
      ('payroll.approved.sena_expense.administrative', '510578'),
      ('payroll.approved.sena_expense.operational', '7205'),
      ('payroll.approved.sena_expense.sales', '5205'),
      ('payroll.approved.sena_payable', '2370'),
      ('payroll.approved.severance_interest_payable', '2515'),
      ('payroll.approved.severance_payable', '2510'),
      ('payroll.approved.social_security', '5105'),
      ('payroll.approved.social_security.administrative', '5105'),
      ('payroll.approved.social_security.operational', '7205'),
      ('payroll.approved.social_security.sales', '5205'),
      ('payroll.approved.transport_subsidy', '5105'),
      ('payroll.approved.vacation_payable', '2525'),
      ('payroll.approved.withholdings', '2365'),
      ('payroll.paid.bank', '1110'),
      ('payroll.paid.health_social_payable', '2370'),
      ('payroll.paid.pension_social_payable', '2380'),
      ('payroll.paid.salaries_payable', '2505'),
      ('production.completed.finished_goods', '1435'),
      ('production.completed.ingredient_consumed', '1435'),
      ('purchase.vat_recognized.accounts_payable', '2205'),
      ('purchase.vat_recognized.iva_deductible', '240804'),
      ('purchase_order.payment.accounts_payable', '2205'),
      ('purchase_order.payment.cash_bank', '1110'),
      ('purchase_order.payment.supplier_advance', '133005'),
      ('purchase_order.received.accounts_payable', '2205'),
      ('purchase_order.received.inventory', '1435'),
      ('purchase_order.received.shipping_expense', '513550'),
      ('refund.completed.bank_transfer', '1110'),
      ('refund.completed.cash', '1105'),
      ('refund.completed.ica_payable', '2412'),
      ('refund.completed.inc_payable', '2436'),
      ('refund.completed.iva_payable', '240802'),
      ('refund.completed.original_payment', '1110'),
      ('refund.completed.revenue', '4135'),
      ('refund.completed.shipping_income_reversal', '414505'),
      ('refund.completed.store_credit', '2335'),
      ('refund.completed.store_credit', '2805'),
      ('refund.completed.vat_payable', '2408'),
      ('saas_bad_debt.expense', '5295'),
      ('saas_bad_debt.receivable', '1305'),
      ('saas_partner_payout.cash_bank', '1110'),
      ('saas_partner_payout.commissions_payable', '2335'),
      ('saas_refund.cash_bank', '1110'),
      ('saas_refund.revenue', '4175'),
      ('saas_revenue.cash_bank', '1110'),
      ('saas_revenue.partner_payable', '2335'),
      ('saas_revenue.revenue', '4135'),
      ('saas_subscription_expense.cash_bank', '1110'),
      ('saas_subscription_expense.expense', '5135'),
      ('service_deposit.bank', '1110'),
      ('service_deposit.cash', '1105'),
      ('service_deposit.customer_advance', '2805'),
      ('service_deposit.refund_bank', '1110'),
      ('service_deposit.refund_cash', '1105'),
      ('settlement.approved.bonus', '2520'),
      ('settlement.approved.indemnification', '5105'),
      ('settlement.approved.pending_salary', '5105'),
      ('settlement.approved.provision_shortfall', '5105'),
      ('settlement.approved.salaries_payable', '2505'),
      ('settlement.approved.severance', '2510'),
      ('settlement.approved.severance_interest', '2515'),
      ('settlement.approved.vacation', '2525'),
      ('settlement.paid.bank', '1110'),
      ('settlement.paid.bonus', '2620'),
      ('settlement.paid.indemnification', '5105'),
      ('settlement.paid.pending_salary', '5105'),
      ('settlement.paid.salaries_payable', '2505'),
      ('settlement.paid.severance', '2610'),
      ('settlement.paid.severance_interest', '2615'),
      ('settlement.paid.social_deductions', '2370'),
      ('settlement.paid.vacation', '2625'),
      ('stock_transfer.completed.inventory_destination', '1435'),
      ('stock_transfer.completed.inventory_origin', '1435'),
      ('support_document.accepted.accounts_payable', '2205'),
      ('support_document.accepted.expense', '5195'),
      ('support_document.accepted.iva_deductible', '240804'),
      ('support_document.accepted.vat_deductible', '240804'),
      ('support_document.accepted.withholding_payable', '2365'),
      ('vat.declaration.settled.iva_deductible', '240804'),
      ('vat.declaration.settled.iva_generated', '240802'),
      ('vat.declaration.settled.vat_favor', '135520'),
      ('vat.declaration.settled.vat_payable', '240810'),
      ('wallet.debit.customer_advance', '2805'),
      ('wallet.debit.revenue', '4135'),
      ('wallet.topup.cash_bank', '1105'),
      ('wallet.topup.customer_advance', '2805'),
      ('withholding.applied.accounts_payable', '2205'),
      ('withholding.applied.expense', '5195'),
      ('withholding.applied.withholding_payable', '2365'),
      ('withholding.late_absorbed.expense', '5315'),
      ('withholding.practiced.retefuente_payable', '236525'),
      ('withholding.practiced.reteica_payable', '236805'),
      ('withholding.practiced.reteiva_payable', '236705'),
      ('withholding.suffered.retefuente_receivable', '135510'),
      ('withholding.suffered.reteica_receivable', '135517'),
      ('withholding.suffered.reteiva_receivable', '135515')
    )
    UPDATE accounting_account_mappings m
    SET origin = 'system'
    FROM chart_of_accounts c, published_codes p
    WHERE c.id = m.account_id
      AND p.mapping_key = m.mapping_key
      AND p.code = c.code;
  END IF;
END $$;

-- 2b. Mappings still on the OLD grouping default of their key (marked
--     'system': the seed wrote them).
WITH moves(mapping_key, old_code, new_code) AS (
  VALUES
    ('cash_register.closed.cash', '1105', '110505'),
    ('cash_register.movement.cash', '1105', '110505'),
    ('cash_register.opened.cash', '1105', '110505'),
    ('dispatch_route.closed.cash', '1105', '110505'),
    ('disposal.fixed_asset.cash', '1105', '110505'),
    ('expense.paid.cash', '1105', '110505'),
    ('expense.refunded.cash', '1105', '110505'),
    ('layaway.cancelled.refund', '1105', '110505'),
    ('layaway.payment.cash', '1105', '110505'),
    ('lodging.deposit.cash', '1105', '110505'),
    ('lodging.folio_payment.cash', '1105', '110505'),
    ('payment.received.cash', '1105', '110505'),
    ('refund.completed.cash', '1105', '110505'),
    ('service_deposit.cash', '1105', '110505'),
    ('service_deposit.refund_cash', '1105', '110505'),
    ('wallet.topup.cash_bank', '1105', '110505'),
    ('ap.payment.cash_bank', '1110', '111005'),
    ('cash_register.closed.bank', '1110', '111005'),
    ('cash_register.opened.cash_base', '1110', '111005'),
    ('layaway.cancelled.refund_bank', '1110', '111005'),
    ('layaway.payment.bank', '1110', '111005'),
    ('lodging.deposit.bank', '1110', '111005'),
    ('lodging.folio_payment.bank', '1110', '111005'),
    ('payment.received.bank', '1110', '111005'),
    ('payment.received.wompi', '1110', '111005'),
    ('payroll.paid.bank', '1110', '111005'),
    ('purchase_order.payment.cash_bank', '1110', '111005'),
    ('refund.completed.bank_transfer', '1110', '111005'),
    ('refund.completed.original_payment', '1110', '111005'),
    ('saas_partner_payout.cash_bank', '1110', '111005'),
    ('saas_refund.cash_bank', '1110', '111005'),
    ('saas_revenue.cash_bank', '1110', '111005'),
    ('saas_subscription_expense.cash_bank', '1110', '111005'),
    ('service_deposit.bank', '1110', '111005'),
    ('service_deposit.refund_bank', '1110', '111005'),
    ('settlement.paid.bank', '1110', '111005'),
    ('ar.write_off.accounts_receivable', '1305', '130505'),
    ('credit_note.accepted.accounts_receivable', '1305', '130505'),
    ('credit_sale.created.accounts_receivable', '1305', '130505'),
    ('invoice.validated.accounts_receivable', '1305', '130505'),
    ('lodging.folio_settlement.receivable', '1305', '130505'),
    ('payment.received.accounts_receivable', '1305', '130505'),
    ('saas_bad_debt.receivable', '1305', '130505'),
    ('payroll.approved.reimbursable_receivable', '1355', '138005'),
    ('dispatch_route.closed.shortage_receivable', '1365', '136595'),
    ('intercompany_transfer.shipped.receivable', '1365', '132005'),
    ('dispatch_note.delivered.inventory', '1435', '143505'),
    ('dispatch_note.received.inventory', '1435', '143505'),
    ('dispatch_note.return.inventory', '1435', '143505'),
    ('intercompany_transfer.received.inventory', '1435', '143505'),
    ('intercompany_transfer.shipped.inventory', '1435', '143505'),
    ('inventory.adjusted.inventory', '1435', '143505'),
    ('kitchen.fired.inventory', '1435', '143505'),
    ('order.completed.inventory', '1435', '143505'),
    ('order_item.prepared_reuse.inventory', '1435', '143505'),
    ('production.completed.finished_goods', '1435', '143505'),
    ('production.completed.ingredient_consumed', '1435', '143505'),
    ('purchase_order.received.inventory', '1435', '143505'),
    ('stock_transfer.completed.inventory_destination', '1435', '143505'),
    ('stock_transfer.completed.inventory_origin', '1435', '143505'),
    ('payroll.approved.advance_deduction', '1450', '133015'),
    ('disposal.fixed_asset.asset_cost', '1520', '152005'),
    ('depreciation.monthly.accumulated_depreciation', '1592', '159210'),
    ('disposal.fixed_asset.accumulated_depreciation', '1592', '159210'),
    ('ap.payment.accounts_payable', '2205', '220505'),
    ('ap.write_off.accounts_payable', '2205', '220505'),
    ('dispatch_note.received.accounts_payable', '2205', '220505'),
    ('dispatch_route.settlement.accounts_payable', '2205', '220505'),
    ('expense.approved.accounts_payable', '2205', '220505'),
    ('expense.cancelled.accounts_payable', '2205', '220505'),
    ('expense.paid.accounts_payable', '2205', '220505'),
    ('expense.refunded.accounts_payable', '2205', '220505'),
    ('purchase.vat_recognized.accounts_payable', '2205', '220505'),
    ('purchase_order.payment.accounts_payable', '2205', '220505'),
    ('purchase_order.received.accounts_payable', '2205', '220505'),
    ('support_document.accepted.accounts_payable', '2205', '220505'),
    ('withholding.applied.accounts_payable', '2205', '220505'),
    ('commission.calculated.payable', '2335', '233520'),
    ('saas_partner_payout.commissions_payable', '2335', '233520'),
    ('saas_revenue.partner_payable', '2335', '233520'),
    ('intercompany_transfer.received.payable', '2355', '231505'),
    ('payroll.approved.withholdings', '2365', '237095'),
    ('support_document.accepted.withholding_payable', '2365', '236570'),
    ('withholding.applied.withholding_payable', '2365', '236570'),
    ('payroll.approved.arl_payable', '2370', '237006'),
    ('payroll.approved.compensation_fund_payable', '2370', '237025'),
    ('payroll.approved.health_employer_payable', '2370', '237005'),
    ('payroll.approved.health_payable', '2370', '237005'),
    ('payroll.approved.icbf_payable', '2370', '237030'),
    ('payroll.approved.sena_payable', '2370', '237035'),
    ('payroll.approved.pension_employer_payable', '2380', '238030'),
    ('payroll.approved.pension_payable', '2380', '238030'),
    ('credit_sale.created.vat_payable', '2408', '240802'),
    ('invoice.validated.vat_payable', '2408', '240802'),
    ('payment.received.vat_payable', '2408', '240802'),
    ('refund.completed.vat_payable', '2408', '240802'),
    ('credit_note.accepted.ica_payable', '2412', '241205'),
    ('credit_sale.created.ica_payable', '2412', '241205'),
    ('invoice.validated.ica_payable', '2412', '241205'),
    ('payment.received.ica_payable', '2412', '241205'),
    ('refund.completed.ica_payable', '2412', '241205'),
    ('credit_note.accepted.inc_payable', '2436', '243605'),
    ('credit_sale.created.inc_payable', '2436', '243605'),
    ('invoice.validated.inc_payable', '2436', '243605'),
    ('payment.received.inc_payable', '2436', '243605'),
    ('refund.completed.inc_payable', '2436', '243605'),
    ('payroll.approved.salaries_payable', '2505', '250505'),
    ('settlement.approved.salaries_payable', '2505', '250505'),
    ('settlement.paid.salaries_payable', '2505', '250505'),
    ('payroll.approved.severance_payable', '2510', '251005'),
    ('payroll.approved.severance_interest_payable', '2515', '251505'),
    ('payroll.approved.bonus_payable', '2520', '252005'),
    ('payroll.approved.vacation_payable', '2525', '252505'),
    ('cash_register.movement.other', '2805', '138095'),
    ('credit_note.accepted.customer_refund_payable', '2805', '280505'),
    ('layaway.cancelled.advance', '2805', '280505'),
    ('layaway.cancelled.refund_wallet', '2805', '280505'),
    ('layaway.completed.customer_advance', '2805', '280505'),
    ('layaway.payment.customer_advance', '2805', '280505'),
    ('lodging.deposit.customer_advance', '2805', '280505'),
    ('lodging.deposit_retained.customer_advance', '2805', '280505'),
    ('lodging.folio_payment.customer_advance', '2805', '280505'),
    ('lodging.folio_settlement.customer_advance', '2805', '280505'),
    ('refund.completed.store_credit', '2805', '280505'),
    ('service_deposit.customer_advance', '2805', '280505'),
    ('wallet.debit.customer_advance', '2805', '280505'),
    ('wallet.topup.customer_advance', '2805', '280505'),
    ('inventory.initial_load.equity', '3105', '370505'),
    ('credit_sale.created.revenue', '4135', '413505'),
    ('invoice.validated.revenue', '4135', '413505'),
    ('layaway.completed.revenue', '4135', '413505'),
    ('payment.received.revenue', '4135', '413505'),
    ('refund.completed.revenue', '4135', '417505'),
    ('saas_revenue.revenue', '4135', '417005'),
    ('wallet.debit.revenue', '4135', '413505'),
    ('credit_note.accepted.sales_returns', '4175', '417505'),
    ('credit_sale.created.sales_discount', '4175', '417510'),
    ('payment.received.sales_discount', '4175', '417510'),
    ('saas_refund.revenue', '4175', '417505'),
    ('disposal.fixed_asset.gain', '4245', '425005'),
    ('ap.write_off.other_income', '4295', '429505'),
    ('cash_register.closed.surplus', '4295', '429505'),
    ('dispatch_route.closed.surplus', '4295', '429505'),
    ('layaway.cancelled.forfeit_income', '4295', '429505'),
    ('lodging.deposit_retained.penalty_income', '4295', '429505'),
    ('payroll.approved.payroll_expense', '5105', '510506'),
    ('payroll.approved.payroll_expense.administrative', '5105', '510506'),
    ('payroll.approved.transport_subsidy', '5105', '510527'),
    ('settlement.approved.indemnification', '5105', '510560'),
    ('settlement.approved.pending_salary', '5105', '510506'),
    ('settlement.approved.provision_shortfall', '5105', '510595'),
    ('settlement.paid.indemnification', '5105', '510560'),
    ('settlement.paid.pending_salary', '5105', '510506'),
    ('saas_subscription_expense.expense', '5135', '513520'),
    ('expense.approved.expense', '5195', '519595'),
    ('expense.cancelled.expense', '5195', '519595'),
    ('expense.refunded.expense', '5195', '519595'),
    ('support_document.accepted.expense', '5195', '519595'),
    ('withholding.applied.expense', '5195', '519595'),
    ('ar.write_off.bad_debt', '5199', '519910'),
    ('depreciation.monthly.depreciation_expense', '5199', '516010'),
    ('payroll.approved.icbf_expense.sales', '5205', '520575'),
    ('payroll.approved.payroll_expense.sales', '5205', '520506'),
    ('payroll.approved.sena_expense.sales', '5205', '520578'),
    ('cash_register.closed.shortage', '5295', '529595'),
    ('commission.calculated.expense', '5295', '530515'),
    ('inventory.adjusted.shrinkage', '5295', '529505'),
    ('order_item.prepared_waste.shrinkage', '5295', '529505'),
    ('saas_bad_debt.expense', '5295', '519910'),
    ('disposal.fixed_asset.loss', '5310', '531010'),
    ('withholding.late_absorbed.expense', '5315', '539595'),
    ('dispatch_note.delivered.cogs', '6135', '613505'),
    ('dispatch_note.return.cogs', '6135', '613505'),
    ('kitchen.fired.cogs', '6135', '613505'),
    ('order.completed.cogs', '6135', '613505'),
    ('order_item.prepared_disposition.cogs', '6135', '613505'),
    ('payroll.approved.compensation_fund_expense.operational', '7205', '720572'),
    ('payroll.approved.icbf_expense.operational', '7205', '720575'),
    ('payroll.approved.payroll_expense.operational', '7205', '720505'),
    ('payroll.approved.sena_expense.operational', '7205', '720578'),
    -- Former system defaults on another grouping (FORMER_SYSTEM_DEFAULTS)
    ('payroll.approved.arl_expense', '5110', '510570'),
    ('payroll.approved.compensation_fund_expense', '5110', '510572'),
    ('payroll.approved.health_employer', '5110', '510568'),
    ('payroll.approved.icbf_expense', '5110', '510575'),
    ('payroll.approved.pension_employer', '5110', '510569'),
    ('payroll.approved.provision_bonus', '5205', '510536'),
    ('payroll.approved.provision_severance', '5205', '510530'),
    ('payroll.approved.provision_severance_interest', '5205', '510533'),
    ('payroll.approved.provision_vacation', '5205', '510539'),
    ('payroll.approved.sena_expense', '5110', '510578'),
    ('refund.completed.store_credit', '2335', '280505')
), name_guard(code, name, account_type, nature) AS (
  VALUES
    ('110505', 'Caja General', 'asset', 'debit'),
    ('111005', 'Moneda Nacional', 'asset', 'debit'),
    ('130505', 'Clientes Nacionales', 'asset', 'debit'),
    ('132005', 'Vinculados Económicos Nacionales', 'asset', 'debit'),
    ('133015', 'A Trabajadores', 'asset', 'debit'),
    ('136595', 'Otras Cuentas por Cobrar a Trabajadores', 'asset', 'debit'),
    ('138005', 'Deudores Varios', 'asset', 'debit'),
    ('138095', 'Otros Deudores Varios', 'asset', 'debit'),
    ('143505', 'Mercancías en Existencia', 'asset', 'debit'),
    ('152005', 'Maquinaria y Equipo Industrial', 'asset', 'debit'),
    ('159210', 'Maquinaria y Equipo', 'asset', 'credit'),
    ('220505', 'Proveedores Nacionales', 'liability', 'credit'),
    ('231505', 'A Compañías Vinculadas', 'liability', 'credit'),
    ('233520', 'Comisiones por Pagar', 'liability', 'credit'),
    ('236570', 'Otras Retenciones', 'liability', 'credit'),
    ('237005', 'Aportes EPS', 'liability', 'credit'),
    ('237006', 'Aportes ARL', 'liability', 'credit'),
    ('237025', 'Aportes Caja de Compensación', 'liability', 'credit'),
    ('237030', 'Aportes ICBF', 'liability', 'credit'),
    ('237035', 'Aportes SENA', 'liability', 'credit'),
    ('237095', 'Otras Deducciones de Nómina', 'liability', 'credit'),
    ('238030', 'Fondos de Cesantías y/o Pensiones', 'liability', 'credit'),
    ('240802', 'IVA Generado por Ventas', 'liability', 'credit'),
    ('241205', 'ICA por Pagar - Vigencia Corriente', 'liability', 'credit'),
    ('243605', 'Impuesto al Consumo', 'liability', 'credit'),
    ('250505', 'Salarios por Pagar', 'liability', 'credit'),
    ('251005', 'Cesantías Ley 50 de 1990', 'liability', 'credit'),
    ('251505', 'Intereses sobre Cesantías', 'liability', 'credit'),
    ('252005', 'Prima de Servicios', 'liability', 'credit'),
    ('252505', 'Vacaciones Consolidadas', 'liability', 'credit'),
    ('280505', 'Anticipos de Clientes', 'liability', 'credit'),
    ('370505', 'Utilidades Acumuladas', 'equity', 'credit'),
    ('413505', 'Venta de Mercancías', 'revenue', 'credit'),
    ('417005', 'Otras Actividades de Servicios', 'revenue', 'credit'),
    ('417505', 'Devoluciones en Ventas', 'revenue', 'debit'),
    ('417510', 'Rebajas y Descuentos en Ventas', 'revenue', 'debit'),
    ('425005', 'Utilidad en Venta de Propiedad, Planta y Equipo', 'revenue', 'credit'),
    ('429505', 'Aprovechamientos', 'revenue', 'credit'),
    ('510506', 'Sueldos', 'expense', 'debit'),
    ('510527', 'Auxilio de Transporte', 'expense', 'debit'),
    ('510530', 'Cesantías', 'expense', 'debit'),
    ('510533', 'Intereses sobre Cesantías', 'expense', 'debit'),
    ('510536', 'Prima de Servicios', 'expense', 'debit'),
    ('510539', 'Vacaciones', 'expense', 'debit'),
    ('510560', 'Indemnizaciones Laborales', 'expense', 'debit'),
    ('510568', 'Aportes a EPS', 'expense', 'debit'),
    ('510569', 'Aportes a Pensión', 'expense', 'debit'),
    ('510570', 'Aportes a ARL', 'expense', 'debit'),
    ('510572', 'Aportes a Caja de Compensación', 'expense', 'debit'),
    ('510575', 'Aportes ICBF', 'expense', 'debit'),
    ('510578', 'Aportes SENA', 'expense', 'debit'),
    ('510595', 'Otros Gastos de Personal', 'expense', 'debit'),
    ('513520', 'Procesamiento Electrónico de Datos', 'expense', 'debit'),
    ('516010', 'Maquinaria y Equipo', 'expense', 'debit'),
    ('519595', 'Otros Gastos Diversos', 'expense', 'debit'),
    ('519910', 'Deudores', 'expense', 'debit'),
    ('520506', 'Sueldos', 'expense', 'debit'),
    ('520568', 'Aportes a EPS', 'expense', 'debit'),
    ('520575', 'Aportes ICBF', 'expense', 'debit'),
    ('520578', 'Aportes SENA', 'expense', 'debit'),
    ('529505', 'Faltantes de Inventario', 'expense', 'debit'),
    ('529595', 'Otros Gastos de Ventas', 'expense', 'debit'),
    ('530515', 'Comisiones', 'expense', 'debit'),
    ('531010', 'Venta de Propiedad, Planta y Equipo', 'expense', 'debit'),
    ('539595', 'Otros Gastos No Operacionales', 'expense', 'debit'),
    ('613505', 'Costo de Mercancías Vendidas', 'expense', 'debit'),
    ('720505', 'Sueldos y Jornales', 'expense', 'debit'),
    ('720568', 'Aportes a EPS', 'expense', 'debit'),
    ('720572', 'Aportes a Caja de Compensación', 'expense', 'debit'),
    ('720575', 'Aportes ICBF', 'expense', 'debit'),
    ('720578', 'Aportes SENA', 'expense', 'debit')
), targets AS (
  SELECT m.id AS mapping_id, MIN(leaf.id) AS leaf_id
  FROM accounting_account_mappings m
  JOIN chart_of_accounts cur ON cur.id = m.account_id
  JOIN moves d ON d.mapping_key = m.mapping_key AND d.old_code = cur.code
  JOIN chart_of_accounts leaf
    ON leaf.organization_id = cur.organization_id
   AND leaf.accounting_entity_id IS NOT DISTINCT FROM cur.accounting_entity_id
   AND leaf.code = d.new_code
   AND leaf.is_active = TRUE
   AND leaf.accepts_entries = TRUE
  WHERE cur.accepts_entries = FALSE
    AND NOT EXISTS (
      SELECT 1 FROM name_guard g
      WHERE g.code = leaf.code
        AND (
          lower(translate(btrim(leaf.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'))
            <> lower(translate(btrim(g.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'))
          OR leaf.account_type::text <> g.account_type
          OR leaf.nature::text <> g.nature
        )
    )
  GROUP BY m.id
)
UPDATE accounting_account_mappings m
SET account_id = t.leaf_id, origin = 'system'
FROM targets t
WHERE m.id = t.mapping_id;

-- 3. Mappings customised to another grouping account: ONLY to the CURRENT
--    default of the mapping's own key when it hangs from that same grouping
--    (e.g. a ReteICA key customised to 1355 -> its own default 135517). No
--    subaccount is picked by number: other rows stay put.
WITH key_default(mapping_key, code) AS (
  VALUES
    ('ap.payment.accounts_payable', '220505'),
    ('ap.payment.cash_bank', '111005'),
    ('ap.write_off.accounts_payable', '220505'),
    ('ap.write_off.other_income', '429505'),
    ('ar.write_off.accounts_receivable', '130505'),
    ('ar.write_off.bad_debt', '519910'),
    ('cash_register.closed.bank', '111005'),
    ('cash_register.closed.cash', '110505'),
    ('cash_register.closed.shortage', '529595'),
    ('cash_register.closed.surplus', '429505'),
    ('cash_register.movement.cash', '110505'),
    ('cash_register.movement.other', '138095'),
    ('cash_register.opened.cash', '110505'),
    ('cash_register.opened.cash_base', '111005'),
    ('commission.calculated.expense', '530515'),
    ('commission.calculated.payable', '233520'),
    ('credit_note.accepted.accounts_receivable', '130505'),
    ('credit_note.accepted.customer_refund_payable', '280505'),
    ('credit_note.accepted.ica_payable', '241205'),
    ('credit_note.accepted.inc_payable', '243605'),
    ('credit_note.accepted.iva_payable', '240802'),
    ('credit_note.accepted.sales_returns', '417505'),
    ('credit_sale.created.accounts_receivable', '130505'),
    ('credit_sale.created.ica_payable', '241205'),
    ('credit_sale.created.inc_payable', '243605'),
    ('credit_sale.created.iva_payable', '240802'),
    ('credit_sale.created.revenue', '413505'),
    ('credit_sale.created.sales_discount', '417510'),
    ('credit_sale.created.shipping_income', '414505'),
    ('credit_sale.created.vat_payable', '240802'),
    ('depreciation.monthly.accumulated_depreciation', '159210'),
    ('depreciation.monthly.depreciation_expense', '516010'),
    ('dispatch_note.delivered.cogs', '613505'),
    ('dispatch_note.delivered.inventory', '143505'),
    ('dispatch_note.received.accounts_payable', '220505'),
    ('dispatch_note.received.inventory', '143505'),
    ('dispatch_note.return.cogs', '613505'),
    ('dispatch_note.return.inventory', '143505'),
    ('dispatch_route.closed.cash', '110505'),
    ('dispatch_route.closed.shortage_receivable', '136595'),
    ('dispatch_route.closed.surplus', '429505'),
    ('dispatch_route.settlement.accounts_payable', '220505'),
    ('dispatch_route.settlement.transport_cost', '523550'),
    ('disposal.fixed_asset.accumulated_depreciation', '159210'),
    ('disposal.fixed_asset.asset_cost', '152005'),
    ('disposal.fixed_asset.cash', '110505'),
    ('disposal.fixed_asset.gain', '425005'),
    ('disposal.fixed_asset.loss', '531010'),
    ('expense.approved.accounts_payable', '220505'),
    ('expense.approved.expense', '519595'),
    ('expense.cancelled.accounts_payable', '220505'),
    ('expense.cancelled.expense', '519595'),
    ('expense.paid.accounts_payable', '220505'),
    ('expense.paid.cash', '110505'),
    ('expense.refunded.accounts_payable', '220505'),
    ('expense.refunded.cash', '110505'),
    ('expense.refunded.expense', '519595'),
    ('installment_payment.received.accounts_receivable', '130505'),
    ('intercompany_transfer.received.inventory', '143505'),
    ('intercompany_transfer.received.payable', '231505'),
    ('intercompany_transfer.shipped.inventory', '143505'),
    ('intercompany_transfer.shipped.receivable', '132005'),
    ('inventory.adjusted.inventory', '143505'),
    ('inventory.adjusted.shrinkage', '529505'),
    ('inventory.adjusted.surplus', '429505'),
    ('inventory.initial_load.equity', '370505'),
    ('invoice.validated.accounts_receivable', '130505'),
    ('invoice.validated.ica_payable', '241205'),
    ('invoice.validated.inc_payable', '243605'),
    ('invoice.validated.iva_payable', '240802'),
    ('invoice.validated.revenue', '413505'),
    ('invoice.validated.shipping_income', '414505'),
    ('invoice.validated.vat_payable', '240802'),
    ('kitchen.fired.cogs', '613505'),
    ('kitchen.fired.inventory', '143505'),
    ('layaway.cancelled.advance', '280505'),
    ('layaway.cancelled.forfeit_income', '429505'),
    ('layaway.cancelled.refund', '110505'),
    ('layaway.cancelled.refund_bank', '111005'),
    ('layaway.cancelled.refund_wallet', '280505'),
    ('layaway.completed.customer_advance', '280505'),
    ('layaway.completed.revenue', '413505'),
    ('layaway.payment.bank', '111005'),
    ('layaway.payment.cash', '110505'),
    ('layaway.payment.customer_advance', '280505'),
    ('lodging.deposit.bank', '111005'),
    ('lodging.deposit.cash', '110505'),
    ('lodging.deposit.customer_advance', '280505'),
    ('lodging.deposit_retained.customer_advance', '280505'),
    ('lodging.deposit_retained.penalty_income', '429505'),
    ('lodging.folio_payment.bank', '111005'),
    ('lodging.folio_payment.cash', '110505'),
    ('lodging.folio_payment.customer_advance', '280505'),
    ('lodging.folio_settlement.customer_advance', '280505'),
    ('lodging.folio_settlement.receivable', '130505'),
    ('order.completed.cogs', '613505'),
    ('order.completed.inventory', '143505'),
    ('order_item.prepared_disposition.cogs', '613505'),
    ('order_item.prepared_reuse.inventory', '143505'),
    ('order_item.prepared_waste.shrinkage', '529505'),
    ('payment.received.accounts_receivable', '130505'),
    ('payment.received.bank', '111005'),
    ('payment.received.cash', '110505'),
    ('payment.received.ica_payable', '241205'),
    ('payment.received.inc_payable', '243605'),
    ('payment.received.iva_payable', '240802'),
    ('payment.received.revenue', '413505'),
    ('payment.received.sales_discount', '417510'),
    ('payment.received.shipping_income', '414505'),
    ('payment.received.tip_payable', '238005'),
    ('payment.received.vat_payable', '240802'),
    ('payment.received.wompi', '111005'),
    ('payroll.approved.advance_deduction', '133015'),
    ('payroll.approved.arl_expense', '510570'),
    ('payroll.approved.arl_expense.administrative', '510570'),
    ('payroll.approved.arl_expense.operational', '720570'),
    ('payroll.approved.arl_expense.sales', '520570'),
    ('payroll.approved.arl_payable', '237006'),
    ('payroll.approved.bonus_payable', '252005'),
    ('payroll.approved.compensation_fund_expense', '510572'),
    ('payroll.approved.compensation_fund_expense.administrative', '510572'),
    ('payroll.approved.compensation_fund_expense.operational', '720572'),
    ('payroll.approved.compensation_fund_expense.sales', '520572'),
    ('payroll.approved.compensation_fund_payable', '237025'),
    ('payroll.approved.health_employer', '510568'),
    ('payroll.approved.health_employer.administrative', '510568'),
    ('payroll.approved.health_employer.operational', '720568'),
    ('payroll.approved.health_employer.sales', '520568'),
    ('payroll.approved.health_employer_payable', '237005'),
    ('payroll.approved.health_payable', '237005'),
    ('payroll.approved.icbf_expense', '510575'),
    ('payroll.approved.icbf_expense.administrative', '510575'),
    ('payroll.approved.icbf_expense.operational', '720575'),
    ('payroll.approved.icbf_expense.sales', '520575'),
    ('payroll.approved.icbf_payable', '237030'),
    ('payroll.approved.labor_withholding', '236505'),
    ('payroll.approved.payroll_expense', '510506'),
    ('payroll.approved.payroll_expense.administrative', '510506'),
    ('payroll.approved.payroll_expense.operational', '720505'),
    ('payroll.approved.payroll_expense.sales', '520506'),
    ('payroll.approved.pension_employer', '510569'),
    ('payroll.approved.pension_employer.administrative', '510569'),
    ('payroll.approved.pension_employer.operational', '720569'),
    ('payroll.approved.pension_employer.sales', '520569'),
    ('payroll.approved.pension_employer_payable', '238030'),
    ('payroll.approved.pension_payable', '238030'),
    ('payroll.approved.provision_bonus', '510536'),
    ('payroll.approved.provision_bonus.administrative', '510536'),
    ('payroll.approved.provision_bonus.operational', '720536'),
    ('payroll.approved.provision_bonus.sales', '520536'),
    ('payroll.approved.provision_severance', '510530'),
    ('payroll.approved.provision_severance.administrative', '510530'),
    ('payroll.approved.provision_severance.operational', '720530'),
    ('payroll.approved.provision_severance.sales', '520530'),
    ('payroll.approved.provision_severance_interest', '510533'),
    ('payroll.approved.provision_severance_interest.administrative', '510533'),
    ('payroll.approved.provision_severance_interest.operational', '720533'),
    ('payroll.approved.provision_severance_interest.sales', '520533'),
    ('payroll.approved.provision_vacation', '510539'),
    ('payroll.approved.provision_vacation.administrative', '510539'),
    ('payroll.approved.provision_vacation.operational', '720539'),
    ('payroll.approved.provision_vacation.sales', '520539'),
    ('payroll.approved.reimbursable_receivable', '138005'),
    ('payroll.approved.salaries_payable', '250505'),
    ('payroll.approved.sena_expense', '510578'),
    ('payroll.approved.sena_expense.administrative', '510578'),
    ('payroll.approved.sena_expense.operational', '720578'),
    ('payroll.approved.sena_expense.sales', '520578'),
    ('payroll.approved.sena_payable', '237035'),
    ('payroll.approved.severance_interest_payable', '251505'),
    ('payroll.approved.severance_payable', '251005'),
    ('payroll.approved.transport_subsidy', '510527'),
    ('payroll.approved.vacation_payable', '252505'),
    ('payroll.approved.withholdings', '237095'),
    ('payroll.paid.bank', '111005'),
    ('production.completed.finished_goods', '143505'),
    ('production.completed.ingredient_consumed', '143505'),
    ('purchase.vat_recognized.accounts_payable', '220505'),
    ('purchase.vat_recognized.iva_deductible', '240804'),
    ('purchase_order.payment.accounts_payable', '220505'),
    ('purchase_order.payment.cash_bank', '111005'),
    ('purchase_order.payment.supplier_advance', '133005'),
    ('purchase_order.received.accounts_payable', '220505'),
    ('purchase_order.received.inventory', '143505'),
    ('purchase_order.received.shipping_expense', '513550'),
    ('refund.completed.bank_transfer', '111005'),
    ('refund.completed.cash', '110505'),
    ('refund.completed.ica_payable', '241205'),
    ('refund.completed.inc_payable', '243605'),
    ('refund.completed.iva_payable', '240802'),
    ('refund.completed.original_payment', '111005'),
    ('refund.completed.revenue', '417505'),
    ('refund.completed.shipping_income_reversal', '414505'),
    ('refund.completed.store_credit', '280505'),
    ('refund.completed.vat_payable', '240802'),
    ('saas_bad_debt.expense', '519910'),
    ('saas_bad_debt.receivable', '130505'),
    ('saas_partner_payout.cash_bank', '111005'),
    ('saas_partner_payout.commissions_payable', '233520'),
    ('saas_refund.cash_bank', '111005'),
    ('saas_refund.revenue', '417505'),
    ('saas_revenue.cash_bank', '111005'),
    ('saas_revenue.partner_payable', '233520'),
    ('saas_revenue.revenue', '417005'),
    ('saas_subscription_expense.cash_bank', '111005'),
    ('saas_subscription_expense.expense', '513520'),
    ('service_deposit.bank', '111005'),
    ('service_deposit.cash', '110505'),
    ('service_deposit.customer_advance', '280505'),
    ('service_deposit.refund_bank', '111005'),
    ('service_deposit.refund_cash', '110505'),
    ('settlement.approved.indemnification', '510560'),
    ('settlement.approved.pending_salary', '510506'),
    ('settlement.approved.provision_shortfall', '510595'),
    ('settlement.approved.salaries_payable', '250505'),
    ('settlement.paid.bank', '111005'),
    ('settlement.paid.indemnification', '510560'),
    ('settlement.paid.pending_salary', '510506'),
    ('settlement.paid.salaries_payable', '250505'),
    ('settlement.paid.health_deduction', '237005'),
    ('settlement.paid.pension_deduction', '238030'),
    ('stock_transfer.completed.inventory_destination', '143505'),
    ('stock_transfer.completed.inventory_origin', '143505'),
    ('support_document.accepted.accounts_payable', '220505'),
    ('support_document.accepted.expense', '519595'),
    ('support_document.accepted.iva_deductible', '240804'),
    ('support_document.accepted.vat_deductible', '240804'),
    ('support_document.accepted.withholding_payable', '236570'),
    ('vat.declaration.settled.iva_deductible', '240804'),
    ('vat.declaration.settled.iva_generated', '240802'),
    ('vat.declaration.settled.vat_favor', '135520'),
    ('vat.declaration.settled.vat_payable', '240810'),
    ('wallet.debit.customer_advance', '280505'),
    ('wallet.debit.revenue', '413505'),
    ('wallet.topup.cash_bank', '110505'),
    ('wallet.topup.customer_advance', '280505'),
    ('withholding.applied.accounts_payable', '220505'),
    ('withholding.applied.expense', '519595'),
    ('withholding.applied.withholding_payable', '236570'),
    ('withholding.late_absorbed.expense', '539595'),
    ('withholding.practiced.retefuente_payable', '236525'),
    ('withholding.practiced.reteica_payable', '236805'),
    ('withholding.practiced.reteiva_payable', '236705'),
    ('withholding.suffered.retefuente_receivable', '135510'),
    ('withholding.suffered.reteica_receivable', '135517'),
    ('withholding.suffered.reteiva_receivable', '135515')
), name_guard(code, name, account_type, nature) AS (
  VALUES
    ('110505', 'Caja General', 'asset', 'debit'),
    ('111005', 'Moneda Nacional', 'asset', 'debit'),
    ('130505', 'Clientes Nacionales', 'asset', 'debit'),
    ('132005', 'Vinculados Económicos Nacionales', 'asset', 'debit'),
    ('133005', 'A Proveedores', 'asset', 'debit'),
    ('133015', 'A Trabajadores', 'asset', 'debit'),
    ('135510', 'Retención en la Fuente a Favor', 'asset', 'debit'),
    ('135515', 'IVA Retenido', 'asset', 'debit'),
    ('135517', 'ICA Retenido', 'asset', 'debit'),
    ('135520', 'Saldo a Favor en IVA', 'asset', 'debit'),
    ('136595', 'Otras Cuentas por Cobrar a Trabajadores', 'asset', 'debit'),
    ('138005', 'Deudores Varios', 'asset', 'debit'),
    ('138095', 'Otros Deudores Varios', 'asset', 'debit'),
    ('143505', 'Mercancías en Existencia', 'asset', 'debit'),
    ('152005', 'Maquinaria y Equipo Industrial', 'asset', 'debit'),
    ('159210', 'Maquinaria y Equipo', 'asset', 'credit'),
    ('220505', 'Proveedores Nacionales', 'liability', 'credit'),
    ('231505', 'A Compañías Vinculadas', 'liability', 'credit'),
    ('233520', 'Comisiones por Pagar', 'liability', 'credit'),
    ('236505', 'Salarios y Pagos Laborales', 'liability', 'credit'),
    ('236525', 'Compras', 'liability', 'credit'),
    ('236570', 'Otras Retenciones', 'liability', 'credit'),
    ('236705', 'IVA Retenido por Pagar', 'liability', 'credit'),
    ('236805', 'ICA Retenido por Pagar', 'liability', 'credit'),
    ('237005', 'Aportes EPS', 'liability', 'credit'),
    ('237006', 'Aportes ARL', 'liability', 'credit'),
    ('237025', 'Aportes Caja de Compensación', 'liability', 'credit'),
    ('237030', 'Aportes ICBF', 'liability', 'credit'),
    ('237035', 'Aportes SENA', 'liability', 'credit'),
    ('237095', 'Otras Deducciones de Nómina', 'liability', 'credit'),
    ('238005', 'Acreedores Varios', 'liability', 'credit'),
    ('238030', 'Fondos de Cesantías y/o Pensiones', 'liability', 'credit'),
    ('240802', 'IVA Generado por Ventas', 'liability', 'credit'),
    ('240804', 'IVA Descontable en Compras', 'liability', 'debit'),
    ('240810', 'IVA por Pagar - Liquidación', 'liability', 'credit'),
    ('241205', 'ICA por Pagar - Vigencia Corriente', 'liability', 'credit'),
    ('243605', 'Impuesto al Consumo', 'liability', 'credit'),
    ('250505', 'Salarios por Pagar', 'liability', 'credit'),
    ('251005', 'Cesantías Ley 50 de 1990', 'liability', 'credit'),
    ('251505', 'Intereses sobre Cesantías', 'liability', 'credit'),
    ('252005', 'Prima de Servicios', 'liability', 'credit'),
    ('252505', 'Vacaciones Consolidadas', 'liability', 'credit'),
    ('280505', 'Anticipos de Clientes', 'liability', 'credit'),
    ('370505', 'Utilidades Acumuladas', 'equity', 'credit'),
    ('413505', 'Venta de Mercancías', 'revenue', 'credit'),
    ('417005', 'Otras Actividades de Servicios', 'revenue', 'credit'),
    ('414505', 'Transporte Terrestre', 'revenue', 'credit'),
    ('417505', 'Devoluciones en Ventas', 'revenue', 'debit'),
    ('417510', 'Rebajas y Descuentos en Ventas', 'revenue', 'debit'),
    ('425005', 'Utilidad en Venta de Propiedad, Planta y Equipo', 'revenue', 'credit'),
    ('429505', 'Aprovechamientos', 'revenue', 'credit'),
    ('510506', 'Sueldos', 'expense', 'debit'),
    ('510527', 'Auxilio de Transporte', 'expense', 'debit'),
    ('510530', 'Cesantías', 'expense', 'debit'),
    ('510533', 'Intereses sobre Cesantías', 'expense', 'debit'),
    ('510536', 'Prima de Servicios', 'expense', 'debit'),
    ('510539', 'Vacaciones', 'expense', 'debit'),
    ('510560', 'Indemnizaciones Laborales', 'expense', 'debit'),
    ('510568', 'Aportes a EPS', 'expense', 'debit'),
    ('510569', 'Aportes a Pensión', 'expense', 'debit'),
    ('510570', 'Aportes a ARL', 'expense', 'debit'),
    ('510572', 'Aportes a Caja de Compensación', 'expense', 'debit'),
    ('510575', 'Aportes ICBF', 'expense', 'debit'),
    ('510578', 'Aportes SENA', 'expense', 'debit'),
    ('510595', 'Otros Gastos de Personal', 'expense', 'debit'),
    ('513520', 'Procesamiento Electrónico de Datos', 'expense', 'debit'),
    ('513550', 'Transporte, Fletes y Acarreos', 'expense', 'debit'),
    ('516010', 'Maquinaria y Equipo', 'expense', 'debit'),
    ('519595', 'Otros Gastos Diversos', 'expense', 'debit'),
    ('519910', 'Deudores', 'expense', 'debit'),
    ('520506', 'Sueldos', 'expense', 'debit'),
    ('520530', 'Cesantías', 'expense', 'debit'),
    ('520533', 'Intereses sobre Cesantías', 'expense', 'debit'),
    ('520536', 'Prima de Servicios', 'expense', 'debit'),
    ('520539', 'Vacaciones', 'expense', 'debit'),
    ('520568', 'Aportes a EPS', 'expense', 'debit'),
    ('520569', 'Aportes a Pensión', 'expense', 'debit'),
    ('520570', 'Aportes a ARL', 'expense', 'debit'),
    ('520572', 'Aportes a Caja de Compensación', 'expense', 'debit'),
    ('520575', 'Aportes ICBF', 'expense', 'debit'),
    ('520578', 'Aportes SENA', 'expense', 'debit'),
    ('523550', 'Transporte, Fletes y Acarreos', 'expense', 'debit'),
    ('529505', 'Faltantes de Inventario', 'expense', 'debit'),
    ('529595', 'Otros Gastos de Ventas', 'expense', 'debit'),
    ('530515', 'Comisiones', 'expense', 'debit'),
    ('531010', 'Venta de Propiedad, Planta y Equipo', 'expense', 'debit'),
    ('539595', 'Otros Gastos No Operacionales', 'expense', 'debit'),
    ('613505', 'Costo de Mercancías Vendidas', 'expense', 'debit'),
    ('720505', 'Sueldos y Jornales', 'expense', 'debit'),
    ('720530', 'Cesantías', 'expense', 'debit'),
    ('720533', 'Intereses sobre Cesantías', 'expense', 'debit'),
    ('720536', 'Prima de Servicios', 'expense', 'debit'),
    ('720539', 'Vacaciones', 'expense', 'debit'),
    ('720568', 'Aportes a EPS', 'expense', 'debit'),
    ('720569', 'Aportes a Pensión', 'expense', 'debit'),
    ('720570', 'Aportes a ARL', 'expense', 'debit'),
    ('720572', 'Aportes a Caja de Compensación', 'expense', 'debit'),
    ('720575', 'Aportes ICBF', 'expense', 'debit'),
    ('720578', 'Aportes SENA', 'expense', 'debit')
), candidates AS (
  SELECT m.id AS mapping_id, leaf.id AS leaf_id
  FROM accounting_account_mappings m
  JOIN chart_of_accounts cur ON cur.id = m.account_id
  JOIN key_default kd ON kd.mapping_key = m.mapping_key
  JOIN chart_of_accounts leaf
    ON leaf.organization_id = cur.organization_id
   AND leaf.accounting_entity_id IS NOT DISTINCT FROM cur.accounting_entity_id
   AND leaf.parent_id = cur.id
   AND leaf.is_active = TRUE
   AND leaf.accepts_entries = TRUE
   AND leaf.code = kd.code
  WHERE cur.accepts_entries = FALSE
    AND NOT EXISTS (
      SELECT 1 FROM name_guard g
      WHERE g.code = leaf.code
        AND (
          lower(translate(btrim(leaf.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'))
            <> lower(translate(btrim(g.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'))
          OR leaf.account_type::text <> g.account_type
          OR leaf.nature::text <> g.nature
        )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM chart_of_accounts own
      JOIN name_guard g ON g.code = own.code
      WHERE own.organization_id = cur.organization_id
        AND own.accounting_entity_id IS NOT DISTINCT FROM cur.accounting_entity_id
        AND own.parent_id = cur.id
        AND own.code = kd.code
        AND (
          lower(translate(btrim(own.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'))
            <> lower(translate(btrim(g.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'))
          OR own.account_type::text <> g.account_type
          OR own.nature::text <> g.nature
        )
    )
), targets AS (
  SELECT DISTINCT ON (mapping_id) mapping_id, leaf_id
  FROM candidates
  ORDER BY mapping_id, leaf_id
)
UPDATE accounting_account_mappings m
SET account_id = t.leaf_id, origin = 'system'
FROM targets t
WHERE m.id = t.mapping_id;
