import { readFileSync } from 'fs';
import { join } from 'path';
import { getColombiaPucAccounts } from '../../../../common/services/data/colombia-puc.data';

/**
 * FF1 · TF1.1/TF1.2 (A2 · DT-27, RF2.1, RF4.2): contenido de M7 y M8.
 * La prueba real de aplicación (dos corridas sobre PostgreSQL 15 con datos) se
 * registra en el PR; aquí se fija lo que no puede cambiar sin que se note.
 */
const MIGRATIONS = join(__dirname, '../../../../../prisma/migrations');
const M7 = readFileSync(join(MIGRATIONS, '20270206090000_exogenous_format_configs/migration.sql'), 'utf8');
const M8 = readFileSync(join(MIGRATIONS, '20270206090100_exogenous_report_generations/migration.sql'), 'utf8');

const FIRST_DELIVERY = ['1001', '1003', '1005', '1006', '1007', '1008', '1009', '1010', '1012', '2276'];

const templateInserts = () =>
  [...M7.matchAll(/INSERT INTO "exogenous_format_templates"[\s\S]*?VALUES \((\d{4}), '(\d{4})', (\d+), '(\d+)', '[^']*', '([^']*)'/g)].map(
    (m) => ({ year: Number(m[1]), code: m[2], version: Number(m[3]), format_version: m[4], resolution: m[5] }),
  );

describe('M7 — plantillas oficiales de Vendix (FF1)', () => {
  it('publica los 10 formatos de la primera entrega para el año gravable 2026', () => {
    const rows = templateInserts();
    expect(rows.map((r) => r.code)).toEqual(FIRST_DELIVERY);
    expect(new Set(rows.map((r) => r.year))).toEqual(new Set([2026]));
    expect(new Set(rows.map((r) => r.version))).toEqual(new Set([1]));
  });

  it('cada plantilla cita la resolución DIAN y la versión del formato', () => {
    for (const row of templateInserts()) {
      expect(row.resolution).toMatch(/^Resolución DIAN \d+/);
      expect(Number(row.format_version)).toBeGreaterThan(0);
    }
  });

  it('cada formato trae al menos un concepto y las inserciones son idempotentes', () => {
    for (const code of FIRST_DELIVERY) {
      expect(M7).toContain(`t."format_code" = '${code}' AND t."version" = 1`);
    }
    const inserts = M7.match(/INSERT INTO/g) ?? [];
    const guarded = M7.match(/ON CONFLICT \([^)]*\) DO NOTHING;/g) ?? [];
    expect(guarded.length).toBe(inserts.length);
  });

  it('solo FKs ON DELETE RESTRICT y nada destructivo', () => {
    expect(M7.match(/ON DELETE (\w+)/g)?.every((m) => m === 'ON DELETE RESTRICT')).toBe(true);
    for (const sql of [M7, M8]) {
      expect(sql).toContain('-- DATA IMPACT:');
      expect(sql).not.toMatch(/\b(DROP|TRUNCATE|DELETE FROM|ON DELETE CASCADE)\b/i);
      expect(sql).not.toMatch(/^\s*UPDATE\s/im);
    }
  });
});

describe('M7 — plantilla 1001: cada cuenta en un solo concepto (P1 · TF1.1)', () => {
  type Rule = { column_code: string; account_pattern: string; match_type: string; exclude: boolean; movement: string };
  const block = M7.slice(M7.indexOf("VALUES (2026, '1001'"), M7.indexOf("VALUES (2026, '1003'"));
  const concepts = [
    ...block.matchAll(/SELECT t\."id", '(\d{4})', '[^']*', '[A-Z]+', [^,]+, '(\[.*?\])'::jsonb/g),
  ].map((m) => ({ code: m[1], rules: JSON.parse(m[2]) as Rule[] }));

  const takes = (rules: Rule[], account: string) => {
    const payments = rules.filter((r) => r.column_code === 'pago_deducible' && r.movement === 'DEBIT');
    const hit = (r: Rule) => (r.match_type === 'EXACT' ? account === r.account_pattern : account.startsWith(r.account_pattern));
    return payments.some((r) => !r.exclude && hit(r)) && !payments.some((r) => r.exclude && hit(r));
  };
  const conceptsOf = (account: string) => concepts.filter((c) => takes(c.rules, account)).map((c) => c.code);

  it.each([
    ['510506', '5001'], ['520506', '5001'], ['510530', '5001'],
    ['510568', '5011'], ['510569', '5011'], ['510570', '5011'], ['520568', '5011'], ['520570', '5011'],
    ['510572', '5010'], ['510575', '5010'], ['510578', '5010'], ['520572', '5010'],
    ['511005', '5002'], ['521005', '5002'], ['513505', '5004'], ['523595', '5004'],
    ['512010', '5005'], ['522005', '5005'],
    ['530520', '5006'], ['143505', '5007'], ['152805', '5008'],
    ['513005', '5016'], ['519595', '5016'], ['524505', '5016'], ['529595', '5016'],
    ['511505', '5015'], ['511515', '5015'], ['511570', '5015'], ['511595', '5015'], ['521505', '5015'],
  ])('la cuenta %s va solo al concepto %s', (account, code) => {
    expect(conceptsOf(account)).toEqual([code]);
  });

  it.each(['516005', '516505', '519905', '526005', '526505', '529905'])(
    'la cuenta %s (depreciación, amortización o provisión) no es un pago a terceros',
    (account) => {
      expect(conceptsOf(account)).toEqual([]);
    },
  );

  // P1-1 r2: los códigos se validan por el NOMBRE que tienen en el PUC que
  // siembra Vendix, no por el Decreto 2650.
  const puc = new Map(getColombiaPucAccounts().map((a) => [a.code, a.name]));
  const retentionsOf = (account: string) =>
    concepts
      .filter((c) => c.rules.some((r) => r.column_code === 'ret_renta' && !r.exclude && account.startsWith(r.account_pattern)))
      .map((c) => c.code);

  it.each([
    ['529505', 'Faltantes de Inventario'],
    ['530510', 'Reajuste Monetario - UPAC/UVR'],
    ['530515', 'Comisiones'],
    ['530525', 'Diferencia en Cambio'],
    ['159205', 'Construcciones y Edificaciones'],
  ])('la cuenta %s («%s» en el PUC de Vendix) no cae en ningún concepto de pagos', (account, name) => {
    expect(puc.get(account)).toBe(name);
    expect(conceptsOf(account)).toEqual([]);
  });

  it('5003 Comisiones queda sin reglas: Vendix no tiene cuenta de comisiones a terceros', () => {
    expect(concepts.find((c) => c.code === '5003')?.rules).toEqual([]);
  });

  it.each([
    ['236515', 'Honorarios', ['5002']],
    ['236520', 'Servicios', ['5004']],
    ['236530', 'Arrendamientos', ['5005']],
    ['236525', 'Compras', []],
  ])('la retención %s («%s» en el PUC de Vendix) va a %j', (account, name, expected) => {
    expect(puc.get(account)).toBe(name);
    expect(retentionsOf(account)).toEqual(expected);
  });

  it('cada retención apunta a una subcuenta 2365 del PUC cuyo nombre es el del concepto', () => {
    for (const c of concepts) {
      const conceptName = block.match(new RegExp(`SELECT t\\."id", '${c.code}', '([^']*)'`))?.[1];
      for (const r of c.rules.filter((x) => x.column_code === 'ret_renta')) {
        expect([r.account_pattern, puc.get(r.account_pattern)]).toEqual([r.account_pattern, conceptName]);
      }
    }
  });
});

describe('M7 — todos los formatos usan las cuentas con el nombre del PUC de Vendix (P1 r3 · TF1.1)', () => {
  type Rule = { column_code: string; account_pattern: string; match_type: string; exclude: boolean; movement: string };
  const puc = new Map(getColombiaPucAccounts().map((a) => [a.code, a.name]));
  const leaves = [...puc.keys()].filter((c) => c.length >= 6);
  const concepts = M7.split('INSERT INTO "exogenous_format_templates"')
    .slice(1)
    .flatMap((b) => {
      const format = b.match(/VALUES \(\d{4}, '(\d{4})'/)![1];
      return [...b.matchAll(/SELECT t\."id", '(\d{4})', '([^']*)', '[A-Z]+', [^,]+, '(\[.*?\])'::jsonb/g)].map((m) => ({
        format,
        code: m[1],
        name: m[2],
        rules: JSON.parse(m[3]) as Rule[],
      }));
    });
  const concept = (code: string) => concepts.find((c) => c.code === code)!;
  /** Subcuentas del PUC sembrado que toma una columna/sentido del concepto. */
  const takes = (code: string, column: string, movement: string) => {
    const rules = concept(code).rules.filter((r) => r.column_code === column && r.movement === movement);
    const hit = (r: Rule, a: string) => (r.match_type === 'EXACT' ? a === r.account_pattern : a.startsWith(r.account_pattern));
    return leaves.filter((a) => rules.some((r) => !r.exclude && hit(r, a)) && !rules.some((r) => r.exclude && hit(r, a)));
  };

  it('lee los 40 conceptos de los 10 formatos', () => {
    expect(concepts).toHaveLength(40);
    expect(new Set(concepts.map((c) => c.format)).size).toBe(10);
  });

  it('toda regla que suma apunta a una cuenta que existe en el PUC sembrado', () => {
    const missing = concepts.flatMap((c) =>
      c.rules.filter((r) => !r.exclude && !puc.has(r.account_pattern)).map((r) => `${c.code}:${r.account_pattern}`),
    );
    expect(missing).toEqual([]);
  });

  it.each([
    ['1302', 'Retención por ventas'],
    ['1120', 'Bonos'],
  ])('%s «%s» queda sin regla, pendiente del contador', (code, name) => {
    expect(concept(code).name).toBe(name);
    expect(concept(code).rules).toEqual([]);
  });

  it('1003: 1309 toma 135515 «IVA Retenido»; ICA retenido y la retefuente genérica no van a ningún concepto', () => {
    expect(puc.get('135515')).toBe('IVA Retenido');
    expect(takes('1309', 'retencion', 'DEBIT')).toEqual(['135515']);
    const used = concepts.filter((c) => c.format === '1003').flatMap((c) => c.rules.map((r) => r.account_pattern));
    expect(used).toEqual(['135515']);
  });

  it('1005 toma solo el IVA descontable y 1006 solo el generado y el impuesto al consumo', () => {
    expect([puc.get('240804'), puc.get('240802'), puc.get('243605')]).toEqual([
      'IVA Descontable en Compras',
      'IVA Generado por Ventas',
      'Impuesto al Consumo',
    ]);
    expect(takes('1005', 'iva_descontable', 'DEBIT')).toEqual(['240804']);
    expect(takes('1006', 'iva_generado', 'CREDIT')).toEqual(['240802']);
    expect(takes('1006', 'inc', 'CREDIT')).toEqual(['243605']);
    // La liquidación (DR 240802 / CR 240804 / CR 240810) y el pago a la DIAN
    // (DR 240810) no caen en ninguno de los dos.
    for (const c of [concept('1005'), concept('1006')]) {
      expect(c.rules.map((r) => r.account_pattern)).not.toContain('2408');
      expect(c.rules.map((r) => r.account_pattern)).not.toContain('240810');
    }
  });

  it('1007: 4003 toma solo intereses y rendimientos; el resto de 4210 va a 4002', () => {
    expect(takes('4003', 'ingresos', 'CREDIT')).toEqual(['421005', '421010']);
    expect(takes('4002', 'ingresos', 'CREDIT')).toEqual(expect.arrayContaining(['421020', '421040']));
    expect(takes('4002', 'ingresos', 'CREDIT')).not.toContain('421005');
  });

  it('1001: 5006 toma solo 530520 «Intereses» y 5007 no toma los anticipos a empleados', () => {
    expect(puc.get('530520')).toBe('Intereses');
    expect(takes('5006', 'pago_deducible', 'DEBIT')).toEqual(['530520']);
    expect(puc.get('145005')).toBe('Anticipos y Avances a Empleados');
    expect(takes('5007', 'pago_deducible', 'DEBIT')).not.toContain('145005');
  });

  it('1001: 5015 toma los impuestos de 5115 y 5215, que ya no caen en 5016', () => {
    expect([puc.get('5115'), puc.get('5215')]).toEqual(['Impuestos', 'Impuestos']);
    expect(takes('5015', 'pago_deducible', 'DEBIT')).toEqual(
      leaves.filter((a) => a.startsWith('5115') || a.startsWith('5215')),
    );
    expect(takes('5016', 'pago_deducible', 'DEBIT').filter((a) => /^5[12]15/.test(a))).toEqual([]);
  });

  it('1009: 2202 toma casa matriz, vinculadas, socios y dividendos; 2206 ya no', () => {
    expect([puc.get('2310'), puc.get('2315'), puc.get('2355'), puc.get('2360')]).toEqual([
      'A Casa Matriz',
      'A Compañías Vinculadas',
      'Deudas con Accionistas o Socios',
      'Dividendos o Participaciones por Pagar',
    ]);
    const related = ['231005', '231505', '235505', '235510', '236005'];
    expect(takes('2202', 'saldo', 'BALANCE_AT_CUTOFF')).toEqual(related);
    for (const a of related) expect(takes('2206', 'saldo', 'BALANCE_AT_CUTOFF')).not.toContain(a);
  });

  it('1009: 2805 «Anticipos y Avances Recibidos» queda fuera, pendiente del contador', () => {
    expect(puc.get('2805')).toBe('Anticipos y Avances Recibidos');
    const used = concepts.filter((c) => c.format === '1009').flatMap((c) => c.rules.map((r) => r.account_pattern));
    expect(used.some((p) => '280505'.startsWith(p))).toBe(false);
    expect(M7).toContain('2805 «Anticipos y Avances Recibidos» queda sin concepto');
  });

  it('M7 deja escrito que 5007 excluye por fuente los débitos de 1435 que no son compras', () => {
    expect(M7).toMatch(/5007[\s\S]{0,200}source_type/);
  });

  it('2276 incluye el personal de ventas (5205) en salarios y prestaciones', () => {
    expect(takes('2276', 'salarios', 'DEBIT')).toEqual(['510506', '510512', '510515', '520506', '520515']);
    expect(takes('2276', 'prestaciones', 'DEBIT')).toEqual([
      '510530', '510533', '510536', '510539', '520530', '520533', '520536', '520539',
    ]);
  });
});

describe('M8 — cada generación es un registro nuevo (R3 · DT-50)', () => {
  it('agrega las columnas de generación como nulas y deja la llave vieja intacta', () => {
    for (const col of ['config_id', 'accounting_entity_id', 'generation_number', 'format_version', 'config_version']) {
      expect(M8).toMatch(new RegExp(`ADD COLUMN IF NOT EXISTS "${col}" [A-Z]+(\\(\\d+\\))?[,;]\\n`));
    }
    expect(M8).toContain('ADD COLUMN IF NOT EXISTS "columns" JSONB');
    expect(M8).toContain(
      '"exogenous_reports_entity_year_format_generation_key"\n  ON "exogenous_reports"("accounting_entity_id", "fiscal_year", "format_code", "generation_number")',
    );
    expect(M8).not.toContain('exogenous_reports_organization_id_fiscal_year_format_code_key');
  });
});

describe('M9 — la llave vieja solo cubre lo generado con el motor anterior (P2-1 · DT-50)', () => {
  const M9 = readFileSync(
    join(MIGRATIONS, '20270206090200_exogenous_reports_legacy_unique_partial/migration.sql'),
    'utf8',
  );

  it('crea la llave parcial antes de retirar la completa y no toca filas', () => {
    const partial = M9.indexOf(
      'CREATE UNIQUE INDEX IF NOT EXISTS "exogenous_reports_legacy_org_year_format_key"\n  ON "exogenous_reports"("organization_id", "fiscal_year", "format_code")\n  WHERE "generation_number" IS NULL;',
    );
    const drop = M9.indexOf('DROP INDEX IF EXISTS "exogenous_reports_organization_id_fiscal_year_format_code_key";');
    expect(partial).toBeGreaterThan(-1);
    expect(drop).toBeGreaterThan(partial);
    expect(M9).toContain('-- DATA IMPACT:');
    const sql = M9.replace(/^--.*$/gm, '');
    expect(sql).not.toMatch(/\b(DROP TABLE|DROP COLUMN|TRUNCATE|DELETE FROM|CASCADE)\b/i);
    expect(sql).not.toMatch(/^\s*UPDATE\s/im);
  });

  it('el schema ya no declara la llave completa', () => {
    const schema = readFileSync(join(__dirname, '../../../../../prisma/schema.prisma'), 'utf8');
    const model = schema.slice(schema.indexOf('model exogenous_reports {'), schema.indexOf('model exogenous_report_lines {'));
    expect(model).not.toContain('@@unique([organization_id, fiscal_year, format_code])');
    expect(model).toContain('@@unique([accounting_entity_id, fiscal_year, format_code, generation_number]');
  });
});

describe('M11 — tope de cuantías menores configurable (EXO-T0)', () => {
  const M11 = readFileSync(
    join(MIGRATIONS, '20270209090000_exogenous_minor_amount_basis/migration.sql'),
    'utf8',
  );
  const SCHEMA = readFileSync(join(MIGRATIONS, '../schema.prisma'), 'utf8');

  // Sentencias sin los comentarios: el encabezado DATA IMPACT nombra lo que no hace.
  const SQL = M11.replace(/--.*$/gm, '');

  it('es aditiva e idempotente: nada destructivo ni mutación de filas', () => {
    expect(M11).toContain('-- DATA IMPACT:');
    expect(SQL).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE|CASCADE|RENAME)\b/i);
    expect(SQL.match(/^\s*(ALTER|CREATE|DO|END|BEGIN|IF)\b/gim)?.length).toBeGreaterThan(0);
    expect(M11).toContain(`ADD VALUE IF NOT EXISTS 'UPDATE_MINOR_AMOUNT_BASIS'`);
    expect(M11).toMatch(/ADD COLUMN IF NOT EXISTS "minor_amount_basis"/);
    expect(M11).toMatch(/IF NOT EXISTS \(SELECT 1 FROM pg_type WHERE typname = 'exogenous_minor_amount_basis_enum'\)/);
  });

  it('el valor por defecto es total_tercero, en la migración y en el schema', () => {
    expect(M11).toMatch(/CREATE TYPE "exogenous_minor_amount_basis_enum" AS ENUM \('total_tercero', 'por_columna'\)/);
    expect(M11).toMatch(/"minor_amount_basis" "exogenous_minor_amount_basis_enum" NOT NULL DEFAULT 'total_tercero'/);
    expect(SCHEMA).toMatch(/minor_amount_basis\s+exogenous_minor_amount_basis_enum\s+@default\(total_tercero\)/);
  });
});

describe('M12 — columnas que cuentan para el tope de cuantías menores (EXO-T0)', () => {
  const M12 = readFileSync(
    join(MIGRATIONS, '20270209090100_exogenous_minor_amount_columns/migration.sql'),
    'utf8',
  );
  const SQL = M12.replace(/--.*$/gm, '');
  const targets = Object.fromEntries(
    [...SQL.matchAll(/\('(\d{4})', ARRAY\[([^\]]*)\]\)/g)].map((m) => [
      m[1],
      [...m[2].matchAll(/'([^']+)'/g)].map((c) => c[1]),
    ]),
  );
  const templateColumns = (code: string) => {
    const m = M7.match(new RegExp(`VALUES \\(2026, '${code}', 1, [\\s\\S]*?'(\\[[^']*\\])'::jsonb`));
    return (JSON.parse(m![1]) as Array<{ code: string }>).map((c) => c.code);
  };

  it('marca solo pagos o abonos: en la 1001 los pagos, en la 1007 los ingresos (sin devoluciones)', () => {
    expect(targets).toEqual({
      '1001': ['pago_deducible', 'pago_no_deducible'],
      '1007': ['ingresos'],
      '1008': ['saldo'],
      '1009': ['saldo'],
    });
    for (const [code, columns] of Object.entries(targets)) {
      for (const column of columns) expect(templateColumns(code)).toContain(column);
    }
    expect(targets['1001']).not.toEqual(expect.arrayContaining(['ret_renta']));
    expect(targets['1007']).not.toContain('devoluciones');
  });

  it('UPDATE acotado e idempotente, sin nada destructivo', () => {
    expect(M12).toContain('-- DATA IMPACT:');
    expect(SQL).not.toMatch(/\b(DROP|TRUNCATE|DELETE|CASCADE|RENAME)\b/i);
    expect(SQL).toMatch(/WHERE t\."format_code" = targets\."format_code"\s+AND t\."fiscal_year" = 2026\s+AND t\."version" = 1\s+AND t\."is_system" = true/);
    expect(SQL).toContain(`IS DISTINCT FROM 'true'::jsonb`);
    expect(SQL).toContain('ORDER BY e.ord');
  });
});
