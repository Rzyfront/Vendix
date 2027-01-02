import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { IMPORT_DEFERRED_KINDS } from '../../contracts/imports-contract';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { TableNormalizer } from '../../normalize/table-normalizer';
import type { NormalizedTable } from '../../normalize/normalize.types';
import { ruleLevel } from '../cascade/rule-level';
import { IMPORT_IGNORE_COLUMN } from '../cascade/target-labels';
import { SIIGO_PYME_8 } from './profiles/siigo.pyme-8';
import { ImportSourceProfileRegistry } from '../cascade/source-profiles';
import { join } from 'path';
import { catalogForSpecs, placeholderKeysWithRealHandler } from './fixtures/catalog-specs.fixtures-spec';
import {
  ALEGRA_CONTACTS_WITH_TYPE,
  ALEGRA_PRODUCTS,
  ALEGRA_THIRD_PARTIES,
  LOGGRO_CUSTOMERS,
  LOGGRO_PRODUCTS,
  OWN_EXCEL,
  SHOPIFY_CUSTOMERS,
  SHOPIFY_PRODUCTS,
  SIIGO_NUBE_CHART,
  SIIGO_NUBE_PRODUCTS,
  SIIGO_NUBE_THIRD_PARTIES,
  SIIGO_NUBE_TRIAL_BALANCE,
  SIIGO_PYME_PRODUCTS,
  SIIGO_PYME_THIRD_PARTIES,
  SOURCE_EXPORT_FIXTURES,
  SQUARE_CUSTOMERS,
  SQUARE_PRODUCTS,
  WOOCOMMERCE_PRODUCTS,
  WORLD_OFFICE_CHART,
  WORLD_OFFICE_INVENTORY,
  WORLD_OFFICE_THIRD_PARTIES,
  WORLD_OFFICE_TRIAL_BALANCE,
  type SourceExportFixture,
} from './fixtures/source-exports.fixtures-spec';
import {
  IMPORT_SOURCE_PROFILE_DEFINITIONS,
  ImportSourceProfileCatalog,
  registerSourceProfiles,
  sourceProfileColumnSemantics,
  sourceProfileDefinitionOf,
  sourceProfileHintsFor,
  sourceSystemDetectedText,
  sourceSystemDetectedTextFor,
} from './source-profile-catalog';
import {
  compileSourceProfile,
  sourceProfileUnmappedHeaders,
  type SourceProfileDefinition,
} from './source-profile-definition';

/**
 * u2-12 · Source-system profiles (D19, §3.3). Each fixture goes through the
 * REAL normalizer (u1-05) and the REAL R level (u2-02) with the built-in
 * profiles registered: signature, entity, mapping and normalization per
 * system, the version spec and the no-match spec.
 */

const normalizer = new TableNormalizer({ today: '2026-12-13' });
const specs = catalogForSpecs().list();

function registry(definitions?: readonly SourceProfileDefinition[]): ImportSourceProfileRegistry {
  const r = new ImportSourceProfileRegistry();
  registerSourceProfiles(r, definitions);
  return r;
}

const PROFILES = registry();

function normalize(fixture: SourceExportFixture): NormalizedTable {
  const [table] = normalizer.normalize({ table_key: 's1', locator: fixture.sheet_name ?? 'Hoja1', rows: fixture.rows });
  return table;
}

function classify(fixture: SourceExportFixture) {
  const table = normalize(fixture);
  const outcome = ruleLevel(
    { table_id: 's1', source_id: 1, table_key: 's1', locator: 'Hoja1', format: 'sheet', table, sheet_name: fixture.sheet_name },
    { catalog: specs, profiles: PROFILES, deferredKinds: IMPORT_DEFERRED_KINDS },
  );
  if (outcome.kind !== 'target') throw new Error(`expected a target outcome, got ${outcome.kind}`);
  const fields = Object.fromEntries(
    table.columns.map((c) => [c.header, outcome.columns.get(c.index) ?? null]),
  );
  const cell = (header: string, row: number) => {
    const column = table.columns.find((c) => c.header === header);
    if (!column) throw new Error(`no column ${header}`);
    return table.rows[row].cells[column.index];
  };
  return { table, outcome, fields, cell };
}

/** Signature, entity and version of the fixture's own profile. */
function expectRecognised(fixture: SourceExportFixture, target: string) {
  const r = classify(fixture);
  const [system, version] = fixture.profile.split('@');
  expect(r.outcome).toMatchObject({ target, decided_by: 'rule', confidence: 1, source_system: system });
  expect(r.outcome.profile).toMatchObject({ system, version });
  return r;
}

// The profiles cover every module: they are proven with all of them open (O5).
useImportScope();

describe('catálogo de perfiles de origen · contrato', () => {
  it('cada perfil compila y se registra; un id repetido falla al arrancar', () => {
    expect(PROFILES.list().map((p) => `${p.system}@${p.version}`)).toEqual(
      IMPORT_SOURCE_PROFILE_DEFINITIONS.map((d) => `${d.system}@${d.version}`),
    );
    expect(() => registry([...IMPORT_SOURCE_PROFILE_DEFINITIONS, IMPORT_SOURCE_PROFILE_DEFINITIONS[0]])).toThrow(
      /defined twice/,
    );
  });

  it('cubre Siigo, Alegra, World Office, Loggro, Shopify, WooCommerce y Square', () => {
    const systems = new Set(IMPORT_SOURCE_PROFILE_DEFINITIONS.map((d) => d.system));
    expect([...systems].sort()).toEqual(
      ['alegra', 'loggro', 'shopify', 'siigo', 'square', 'woocommerce', 'world_office'].sort(),
    );
  });

  it('cada campo mapeado existe en su destino del catálogo (sin campos inventados)', () => {
    for (const definition of IMPORT_SOURCE_PROFILE_DEFINITIONS) {
      for (const sheet of definition.sheets) {
        const spec = specs.find((s) => s.key === sheet.target);
        expect({ profile: `${definition.system}@${definition.version}`, sheet: sheet.name, has_spec: !!spec }).toEqual({
          profile: `${definition.system}@${definition.version}`,
          sheet: sheet.name,
          has_spec: true,
        });
        const known = new Set(spec!.fields.map((f) => f.key));
        const unknown = sheet.columns.filter((c) => c.field && !known.has(c.field)).map((c) => c.field);
        expect({ sheet: `${definition.system}@${definition.version} · ${sheet.name}`, unknown }).toEqual({
          sheet: `${definition.system}@${definition.version} · ${sheet.name}`,
          unknown: [],
        });
      }
    }
  });

  it('ningún destino de relleno (saldos iniciales) tiene ya un handler real: si aparece, se borra el relleno y los perfiles se validan contra el real', () => {
    // «cada campo mapeado existe…» compares opening_balances against a
    // placeholder of this unit; this tripwire fails the day u3-10 (or anyone)
    // declares the real handler, so a key drift cannot hide.
    expect(placeholderKeysWithRealHandler(join(__dirname, '../../../../..'))).toEqual([]);
  });

  it('una definición mal formada (firma sin columna declarada, campo repetido) falla al compilar', () => {
    const bad: SourceProfileDefinition = {
      system: 'demo',
      version: '1',
      label: 'Demo',
      formats: { date_order: 'dmy', decimal_separator: ',' },
      source: 'spec',
      sheets: [
        {
          name: 'Productos',
          target: 'products',
          required_headers: ['Código', 'Inexistente'],
          columns: [
            { header: 'Código', field: 'sku', semantic: 'sku' },
            { header: 'Referencia', field: 'sku', semantic: 'sku' },
          ],
        },
      ],
    };
    expect(() => compileSourceProfile(bad)).toThrow(/"Inexistente" is not a declared column/);
    expect(() => compileSourceProfile(bad)).toThrow(/field "sku" mapped twice/);
  });

  it('dos hojas de un perfil con la misma firma fallan al compilar (el match no podría distinguirlas)', () => {
    const sheet = {
      target: 'products' as const,
      required_headers: ['Código', 'Nombre'],
      columns: [
        { header: 'Código', field: 'sku', semantic: 'sku' as const },
        { header: 'Nombre', field: 'name', semantic: 'product_name' as const },
      ],
    };
    const twins: SourceProfileDefinition = {
      system: 'demo',
      version: '1',
      label: 'Demo',
      formats: { date_order: 'dmy', decimal_separator: ',' },
      source: 'spec',
      sheets: [
        { ...sheet, name: 'Productos' },
        { ...sheet, name: 'Servicios', required_headers: ['Nombre', 'Código'] },
      ],
    };
    expect(() => compileSourceProfile(twins)).toThrow(/sheet 1: same required_headers as sheet 0/);
  });

  it('las columnas conocidas sin campo llegan al registro como «No importar esta columna»', () => {
    const siigo = IMPORT_SOURCE_PROFILE_DEFINITIONS.find((d) => d.system === 'siigo' && d.version === 'nube-2024')!;
    const products = siigo.sheets.find((x) => x.name === 'Productos')!;
    expect(sourceProfileUnmappedHeaders(products)).toEqual(['Referencia de fábrica', 'Unidad de medida DIAN']);
    const compiled = compileSourceProfile(siigo).sheets[siigo.sheets.indexOf(products)];
    expect(Object.keys(compiled.columns ?? {})).toHaveLength(products.columns.length);
    expect(compiled.columns?.['Referencia de fábrica']).toBe(IMPORT_IGNORE_COLUMN);
    expect(compiled.columns?.['Unidad de medida DIAN']).toBe(IMPORT_IGNORE_COLUMN);
    expect(compiled.columns?.['Código del producto']).toBe('sku');
  });

  it('cada fixture la reconoce SOLO su perfil (agregar uno no roba la exportación de otro)', () => {
    for (const fixture of SOURCE_EXPORT_FIXTURES) {
      const table = normalize(fixture);
      const match = PROFILES.match(
        table.columns.map((c) => c.header),
        fixture.sheet_name,
      );
      const found = match ? sourceProfileDefinitionOf(match) : null;
      expect({ fixture: fixture.profile, got: match ? `${match.profile.system}@${match.profile.version}` : null, sheet: found?.sheet.name }).toEqual({
        fixture: fixture.profile,
        got: fixture.profile,
        sheet: fixture.sheet,
      });
    }
  });

  it('la definición de un perfil compilado de nuevo (otra copia del objeto) se resuelve por su firma', () => {
    const copy = new ImportSourceProfileRegistry();
    copy.registerSourceProfile(compileSourceProfile(IMPORT_SOURCE_PROFILE_DEFINITIONS[0]));
    const table = normalize(SIIGO_NUBE_CHART);
    const match = copy.match(table.columns.map((c) => c.header))!;
    expect(PROFILES.list()[0].sheets).not.toContain(match.sheet);
    expect(sourceProfileDefinitionOf(match)?.sheet.name).toBe('Catálogo de cuentas');
  });

  it('la firma se compara sin orden: una copia con los encabezados requeridos en otro orden resuelve la misma hoja', () => {
    const copy = new ImportSourceProfileRegistry();
    const compiled = compileSourceProfile(IMPORT_SOURCE_PROFILE_DEFINITIONS[0]);
    copy.registerSourceProfile({
      ...compiled,
      sheets: compiled.sheets.map((sheet) => ({ ...sheet, required_headers: [...sheet.required_headers].reverse() })),
    });
    const table = normalize(SIIGO_NUBE_THIRD_PARTIES);
    const match = copy.match(table.columns.map((c) => c.header))!;
    expect(sourceProfileDefinitionOf(match)?.sheet.name).toBe('Terceros');
  });

  it('el registrador Nest llena el registro al arrancar el módulo', () => {
    const r = new ImportSourceProfileRegistry();
    new ImportSourceProfileCatalog(r).onModuleInit();
    expect(r.list()).toHaveLength(IMPORT_SOURCE_PROFILE_DEFINITIONS.length);
  });

  it('el aviso se lee «Detectado: exportación de Siigo · Productos»', () => {
    expect(sourceSystemDetectedText({ system: 'Siigo', target: 'Productos' })).toBe(
      'Detectado: exportación de Siigo · Productos',
    );
    expect(sourceSystemDetectedTextFor('World Office', 'opening_balances')).toBe(
      'Detectado: exportación de World Office · Saldos iniciales',
    );
  });
});

describe('perfil Siigo', () => {
  it('Siigo Nube · Productos: firma, entidad, mapeo y montos con coma decimal', () => {
    const r = expectRecognised(SIIGO_NUBE_PRODUCTS, 'products');
    expect(r.fields).toEqual({
      'Tipo de producto': 'product_type',
      'Categoría de inventarios o servicios': 'category_names',
      'Código del producto': 'sku',
      'Nombre del producto o servicio': 'name',
      Inventariable: 'track_inventory',
      // Known, no products field: R settles them as «No importar esta columna».
      'Referencia de fábrica': IMPORT_IGNORE_COLUMN,
      'Código de barras': 'barcode',
      'Unidad de medida DIAN': IMPORT_IGNORE_COLUMN,
      'Impuesto cargo': 'tax_category_names',
      'Precio de venta 1': 'base_price',
      'Costo promedio': 'cost_price',
      Marca: 'brand_name',
      'Descripción larga': 'description',
    });
    // The title rows of the report are not data.
    expect(r.table.rows).toHaveLength(3);
    expect(r.cell('Precio de venta 1', 0).value).toBe(4500.5);
    expect(r.cell('Costo promedio', 1).value).toBe(9800.75);
    expect(r.cell('Código de barras', 0).value).toBe('7701234500017');
  });

  it('Siigo Nube · Terceros: NIT con su DV separado y validado, fecha d/m/a', () => {
    const r = expectRecognised(SIIGO_NUBE_THIRD_PARTIES, 'customers');
    expect(r.fields).toMatchObject({ Identificación: 'document_number', 'Nombre tercero': 'full_name', 'Correo electrónico': 'email' });
    // «Tipo de régimen IVA» and «Fecha de creación» have no customers field: «No importar».
    expect(r.fields['Tipo de régimen IVA']).toBe(IMPORT_IGNORE_COLUMN);
    expect(r.cell('Identificación', 0)).toMatchObject({
      value: '900123456',
      document: { kind: 'nit', number: '900123456', dv: '8', provided_dv: '8' },
    });
    expect(r.cell('Identificación', 0).issue).toBeUndefined();
    expect(r.cell('Fecha de creación', 0).value).toBe('2024-03-15');
  });

  it('Siigo Nube · Balance de prueba → saldos iniciales con códigos PUC como texto', () => {
    const r = expectRecognised(SIIGO_NUBE_TRIAL_BALANCE, 'opening_balances');
    expect(r.outcome.movement).toBe('opening_balance');
    expect(r.cell('Código cuenta contable', 0).value).toBe('110505');
    expect(r.cell('Saldo final', 1).value).toBe(1100000);
  });

  it('Siigo Nube · Catálogo de cuentas: «Nivel» es jerarquía, nunca el tipo de cuenta', () => {
    const r = expectRecognised(SIIGO_NUBE_CHART, 'chart_of_accounts');
    expect(r.fields).toEqual({
      'Código cuenta contable': 'code',
      'Nombre cuenta contable': 'name',
      // «Clase», «Grupo», «Subcuenta» are not an account type: no field, «No importar».
      Nivel: IMPORT_IGNORE_COLUMN,
      Naturaleza: 'nature',
      Transaccional: 'accepts_entries',
      Activa: 'is_active',
    });
    expect([...r.outcome.columns.values()]).not.toContain('account_type');
    expect(r.cell('Código cuenta contable', 0).value).toBe('1');
    expect(r.cell('Código cuenta contable', 3).value).toBe('110505');
  });

  it('Siigo Pyme 8 · Terceros: NIT y datos de contacto; «Sucursal» es un código, nunca el nombre de la sede', () => {
    const r = expectRecognised(SIIGO_PYME_THIRD_PARTIES, 'customers');
    expect(r.fields).toEqual({
      Nit: 'document_number',
      Sucursal: IMPORT_IGNORE_COLUMN,
      'Nombre tercero': 'full_name',
      Dirección: 'address_line_1',
      Ciudad: 'city',
      'Teléfono 1': 'phone',
      'E-mail': 'email',
    });
    expect(r.table.rows).toHaveLength(2);
    expect(r.cell('Nit', 0).value).toBe('900123456');
    expect(r.cell('E-mail', 1).value).toBe('pagos@norte.example');
  });

  it('versión: Siigo Pyme 8 y Siigo Nube 2024 son dos layouts del mismo sistema, cada uno con su mapeo', () => {
    const pyme = expectRecognised(SIIGO_PYME_PRODUCTS, 'products');
    const nube = classify(SIIGO_NUBE_PRODUCTS);
    expect(pyme.outcome.source_system).toBe(nube.outcome.source_system);
    expect(pyme.outcome.profile!.version).toBe('pyme-8');
    expect(nube.outcome.profile!.version).toBe('nube-2024');
    expect(pyme.fields).toEqual({
      Línea: IMPORT_IGNORE_COLUMN,
      Grupo: 'category_names',
      Código: 'sku',
      'Nombre del producto': 'name',
      'Precio venta 1': 'base_price',
      'Costo unitario': 'cost_price',
    });
    // The code keeps its leading zeros (it is a SKU, not a number).
    // QUI-1471: the rate of the IVA is the tax of the product, never a column left out.
    expect(SIIGO_PYME_8.sheets[0].columns.find((c) => c.header === 'Porcentaje IVA')?.field).toBe('tax_category_names');
    expect(pyme.cell('Código', 0).value).toBe('0010001');
    expect(pyme.cell('Precio venta 1', 0).value).toBe(4500.5);
  });
});

describe('perfil Alegra', () => {
  it('Terceros: NIT con DV en su columna y montos', () => {
    const r = expectRecognised(ALEGRA_THIRD_PARTIES, 'customers');
    expect(r.fields).toEqual({
      'Tipo de identificación': 'document_type',
      'Número de identificación': 'document_number',
      DV: 'verification_digit',
      'Nombre o razón social': 'full_name',
      'Tipo de persona': 'person_type',
      'Responsabilidad tributaria': IMPORT_IGNORE_COLUMN,
      Correo: 'email',
      'Teléfono 1': 'phone',
      Celular: IMPORT_IGNORE_COLUMN,
      Dirección: 'address_line_1',
      Municipio: 'city',
      Departamento: 'state',
      'Tipo de contacto': IMPORT_IGNORE_COLUMN,
    });
    expect(r.cell('Número de identificación', 0).document).toMatchObject({ kind: 'nit', number: '901555222', dv: '9' });
    expect(r.cell('Correo', 1).value).toBe('ventas@escuadra.example');
  });

  it('Terceros con «Teléfono 1» vacío: el teléfono sale de «Celular»', () => {
    const [headers, ...rows] = ALEGRA_THIRD_PARTIES.rows;
    const at = headers.indexOf('Teléfono 1');
    const r = classify({ ...ALEGRA_THIRD_PARTIES, rows: [headers, ...rows.map((cells) => cells.map((c, i) => (i === at ? '' : c)))] });
    expect(r.fields).toMatchObject({ 'Teléfono 1': IMPORT_IGNORE_COLUMN, Celular: 'phone' });
  });

  it('Contactos con «Tipo de contacto»: van a clientes y la columna de tipo no se importa (decisión documentada)', () => {
    const r = expectRecognised(ALEGRA_CONTACTS_WITH_TYPE, 'customers');
    expect(r.fields['Tipo de contacto']).toBe(IMPORT_IGNORE_COLUMN);
    // A mixed column: a CC is not read as a NIT.
    expect(r.cell('Número de identificación', 1).document?.kind).not.toBe('nit');
    expect(r.cell('Número de identificación', 0).document).toMatchObject({ kind: 'nit', number: '901555222' });
  });

  it('Productos: precio base y costo con coma decimal', () => {
    const r = expectRecognised(ALEGRA_PRODUCTS, 'products');
    expect(r.fields).toMatchObject({ Nombre: 'name', Referencia: 'sku', 'Precio base': 'base_price', 'Costo inicial': 'cost_price' });
    expect(r.cell('Precio base', 0).value).toBe(8403.36);
    expect(r.cell('Precio base', 1).value).toBe(840.34);
  });
});

describe('perfil World Office', () => {
  it('Balance de prueba → saldos iniciales: cuenta, tercero con NIT y saldos normalizados', () => {
    const r = expectRecognised(WORLD_OFFICE_TRIAL_BALANCE, 'opening_balances');
    expect(r.outcome.movement).toBe('opening_balance');
    expect(r.fields).toEqual({
      Cuenta: 'account_code',
      Descripción: 'account_name',
      Nit: 'third_party_tax_id',
      Tercero: 'third_party_name',
      'Saldo anterior': 'previous_balance',
      Débitos: 'debit',
      Créditos: 'credit',
      'Nuevo saldo': 'final_balance',
    });
    expect(r.table.rows).toHaveLength(3);
    expect(r.cell('Cuenta', 1).value).toBe('130505');
    expect(r.cell('Nit', 1).document).toMatchObject({ kind: 'nit', number: '900123456', dv: '8', provided_dv: '8' });
    expect(r.cell('Nuevo saldo', 0).value).toBe(1100000);
    expect(r.cell('Créditos', 1).value).toBe(500000);
  });

  it('Plan de cuentas → PUC con códigos de cuenta', () => {
    const r = expectRecognised(WORLD_OFFICE_CHART, 'chart_of_accounts');
    expect(r.fields).toMatchObject({ Código: 'code', 'Nombre de la cuenta': 'name', Naturaleza: 'nature', Auxiliar: 'accepts_entries' });
    // A code column: read as text, never as a number (the PUC keeps its digits).
    expect(['account_code', 'sku']).toContain(r.table.columns.find((c) => c.header === 'Código')!.semantic);
    expect(r.cell('Código', 2).value).toBe('110505');
    expect(r.cell('Código', 0).value).toBe('11');
  });
});

describe('perfil World Office · listados', () => {
  it('Terceros: identificación con DV en su columna, nombres o razón social', () => {
    const r = expectRecognised(WORLD_OFFICE_THIRD_PARTIES, 'customers');
    expect(r.fields).toEqual({
      'Tipo identificación': 'document_type',
      Identificación: 'document_number',
      'Dígito de verificación': 'verification_digit',
      'Primer nombre': 'first_name',
      'Primer apellido': 'last_name',
      'Razón social': 'legal_name',
      Ciudad: 'city',
      Email: 'email',
    });
    expect(r.cell('Identificación', 0).value).toBe('900123456');
    expect(r.cell('Primer nombre', 1).value).toBe('Carlos');
  });

  it('Inventario → productos: código con ceros a la izquierda y montos con coma decimal', () => {
    const r = expectRecognised(WORLD_OFFICE_INVENTORY, 'products');
    expect(r.fields).toEqual({
      Código: 'sku',
      Descripción: 'name',
      'Grupo de inventario': 'category_names',
      'Precio de venta': 'base_price',
      Costo: 'cost_price',
    });
    expect(r.cell('Código', 0).value).toBe('0101');
    expect(r.cell('Precio de venta', 0).value).toBe(4500.5);
    expect(r.cell('Costo', 1).value).toBe(9800.75);
  });
});

describe('perfil Loggro', () => {
  it('Productos: mapeo y precios con punto de miles', () => {
    const r = expectRecognised(LOGGRO_PRODUCTS, 'products');
    expect(r.fields).toEqual({
      'Código producto': 'sku',
      'Nombre producto': 'name',
      Categoría: 'category_names',
      'Precio venta': 'base_price',
      Costo: 'cost_price',
      'Tipo impuesto': 'tax_category_names',
    });
    expect(r.cell('Precio venta', 0).value).toBe(18000);
  });

  it('Clientes: documento y fecha d/m/a', () => {
    const r = expectRecognised(LOGGRO_CUSTOMERS, 'customers');
    expect(r.fields).toMatchObject({ 'Documento cliente': 'document_number', 'Nombre cliente': 'full_name' });
    expect(r.cell('Documento cliente', 0).value).toBe('1020304050');
    expect(r.cell('Fecha de registro', 1).value).toBe('2025-08-17');
  });
});

describe('perfil Shopify', () => {
  it('Productos: mapeo y montos con punto decimal; «Variant Grams» va al peso, que se lee en kilos', () => {
    const r = expectRecognised(SHOPIFY_PRODUCTS, 'products');
    expect(r.fields).toEqual({
      Handle: IMPORT_IGNORE_COLUMN,
      Title: 'name',
      Vendor: 'brand_name',
      Type: 'category_names',
      'Variant SKU': 'sku',
      'Variant Grams': 'weight',
      'Variant Price': 'base_price',
      'Cost per item': 'cost_price',
      'Variant Barcode': 'barcode',
    });
    expect(r.cell('Variant Price', 0).value).toBe(45000);
    expect(r.cell('Cost per item', 0).value).toBe(18000.5);
  });

  it('Clientes: nombres, correo y teléfono', () => {
    const r = expectRecognised(SHOPIFY_CUSTOMERS, 'customers');
    expect(r.fields).toMatchObject({ 'First Name': 'first_name', 'Last Name': 'last_name', Email: 'email', Phone: 'phone' });
    expect(r.cell('Phone', 0).value).toBe('+573001112233');
  });
});

describe('perfil WooCommerce', () => {
  it('Productos: mapeo, precio regular y de oferta con punto decimal', () => {
    const r = expectRecognised(WOOCOMMERCE_PRODUCTS, 'products');
    expect(r.fields).toMatchObject({
      Type: 'product_type',
      SKU: 'sku',
      Name: 'name',
      'Sale price': 'sale_price',
      'Regular price': 'base_price',
      Categories: 'category_names',
    });
    expect(r.cell('Regular price', 0).value).toBe(25000.5);
    expect(r.cell('Regular price', 1).value).toBe(42000.75);
  });
});

describe('perfil Square', () => {
  it('Productos: variación, SKU y precio', () => {
    const r = expectRecognised(SQUARE_PRODUCTS, 'products');
    expect(r.fields).toEqual({
      Token: IMPORT_IGNORE_COLUMN,
      'Item Name': 'name',
      // «Regular» / «Mediano»: not assumed to be a size axis.
      'Variation Name': IMPORT_IGNORE_COLUMN,
      SKU: 'sku',
      Category: 'category_names',
      Price: 'base_price',
    });
    expect(r.cell('Price', 1).value).toBe(7800.5);
  });

  it('Clientes: fechas m/d/a de EE. UU. con la operación de formato del perfil', () => {
    const r = expectRecognised(SQUARE_CUSTOMERS, 'customers');
    expect(r.fields).toMatchObject({ 'First Name': 'first_name', Surname: 'last_name', 'Email Address': 'email' });
    const date = r.table.columns.find((c) => c.header === 'Creation Date')!;
    // «12/31/2025» can only be m/d/a: read right whatever the store locale.
    expect(r.cell('Creation Date', 0).value).toBe('2025-12-31');
    expect(r.cell('Creation Date', 1).value).toBe('2026-01-15');
    expect(date.date_ambiguous).toBeFalsy();
  });

  it('Clientes con fechas ambiguas (todas ≤ 12): R emite la operación m/d/a del perfil', () => {
    const rows = [
      ['Reference ID', 'First Name', 'Surname', 'Email Address', 'Creation Date'],
      ['C-001', 'Laura', 'Martínez', 'laura@correo.example', '03/04/2026'],
      ['C-002', 'Carlos', 'Rodríguez', 'carlos@correo.example', '05/06/2026'],
    ];
    const r = classify({ profile: 'square@2024', sheet: 'Clientes', rows });
    const date = r.table.columns.find((c) => c.header === 'Creation Date')!;
    // The store locale reads d/m/a; the profile says m/d/a (US export).
    expect(date.date_ambiguous).toBe(true);
    expect(r.outcome.format_ops).toContainEqual({
      op: 'date_order',
      column: 'Creation Date',
      column_index: date.index,
      order: 'mdy',
    });
  });
});

describe('tipo semántico por columna al normalizador (column_semantics de u1-05)', () => {
  it('sourceProfileHintsFor: cada columna conocida trae su tipo semántico, orden de fecha y separador decimal', () => {
    const table = normalize(SIIGO_NUBE_THIRD_PARTIES);
    const hints = sourceProfileHintsFor(PROFILES, table.columns.map((c) => c.header));
    const at = (header: string) => hints.get(table.columns.find((c) => c.header === header)!.index);
    // Mixed CC / CE / NIT column: no document kind forced.
    expect(at('Identificación')).toEqual({ field: 'document_number', semantic: 'document' });
    expect(at('Fecha de creación')).toEqual({ field: null, semantic: 'date', date_order: 'dmy' });
    const shop = normalize(SHOPIFY_PRODUCTS);
    const shopHints = sourceProfileHintsFor(PROFILES, shop.columns.map((c) => c.header));
    expect(shopHints.get(shop.columns.find((c) => c.header === 'Variant Price')!.index)).toEqual({
      field: 'base_price',
      semantic: 'money',
      decimal_separator: '.',
    });
  });

  it('sourceProfileColumnSemantics: tipos de valor por headerKey; nombres, teléfonos y correos se dejan a la inferencia (D8)', () => {
    const table = normalize(SIIGO_NUBE_THIRD_PARTIES);
    const declared = sourceProfileColumnSemantics(PROFILES, table.columns.map((c) => c.header));
    expect(declared[headerKey('Identificación')]).toEqual({ semantic: 'document' });
    expect(declared[headerKey('Fecha de creación')]).toEqual({ semantic: 'date', date_order: 'dmy' });
    expect(declared[headerKey('Nombre tercero')]).toBeUndefined();
    expect(declared[headerKey('Teléfono')]).toBeUndefined();
    expect(declared[headerKey('Correo electrónico')]).toBeUndefined();
    expect(sourceProfileColumnSemantics(PROFILES, normalize(OWN_EXCEL).columns.map((c) => c.header))).toEqual({});
  });

  it('el perfil corrige la inferencia: una columna de códigos PUC con decimales leída como número sale como código de cuenta', () => {
    // «Cuenta» with sub-account codes the normalizer would read as plain
    // integers once the header says nothing: with the profile they stay
    // account codes (text, zeros kept) and the amounts use the comma.
    const fixture = WORLD_OFFICE_TRIAL_BALANCE;
    const plain = normalize(fixture);
    const declared = sourceProfileColumnSemantics(PROFILES, plain.columns.map((c) => c.header), fixture.sheet_name);
    const [typed] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: fixture.rows,
      column_semantics: declared,
    });
    for (const [key, hint] of Object.entries(declared)) {
      const column = typed.columns.find((c) => c.header_key === key)!;
      expect({ column: column.header, semantic: column.semantic, confidence: column.confidence }).toEqual({
        column: column.header,
        semantic: hint.semantic,
        confidence: 1,
      });
    }
  });

  it('códigos PUC bajo un encabezado genérico: inferidos como número, con el perfil quedan como código de cuenta (texto)', () => {
    // Same column, two readings: inferred from «Código» and its values, and
    // declared by a profile as account codes.
    const rows = [
      ['Código', 'Descripción'],
      ['11', 'Disponible'],
      ['1105', 'Caja'],
      ['110505', 'Caja general'],
    ];
    const [inferred] = normalizer.normalize({ table_key: 's1', locator: 'Hoja1', rows });
    expect(inferred.columns[0].semantic).not.toBe('account_code');
    const [typed] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows,
      column_semantics: { [headerKey('Código')]: { semantic: 'account_code' } },
    });
    expect(typed.columns[0]).toMatchObject({ semantic: 'account_code', confidence: 1 });
    expect(typed.rows.map((r) => r.cells[0].value)).toEqual(['11', '1105', '110505']);
    // The undeclared column keeps its inference.
    expect(typed.columns[1].semantic).toBe(inferred.columns[1].semantic);
  });

  it('un NIT declarado se lee como NIT con su DV aunque la columna no lo diga', () => {
    const rows = [
      ['Código tercero', 'Razón social'],
      ['900123456', 'Comercializadora Andina SAS'],
      ['800765432', 'Distribuciones del Norte SAS'],
    ];
    const [typed] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows,
      column_semantics: { [headerKey('Código tercero')]: { semantic: 'document', document_kind: 'nit' } },
    });
    expect(typed.columns[0]).toMatchObject({ semantic: 'document', document_kind: 'nit', confidence: 1 });
    expect(typed.rows[0].cells[0].document).toMatchObject({ kind: 'nit', number: '900123456', dv: '8' });
  });

  it('fechas y separador declarados: sin ambigüedad ni pregunta; lo que SheetJS dibujó en en-US conserva su lectura', () => {
    const rows = [
      ['Fecha', 'Valor'],
      ['03/04/2026', '5.000'],
      ['05/06/2026', '12.500'],
    ];
    const [inferred] = normalizer.normalize({ table_key: 's1', locator: 'Hoja1', rows });
    expect(inferred.columns[0].date_ambiguous).toBe(true);
    const column_semantics = {
      [headerKey('Fecha')]: { semantic: 'date' as const, date_order: 'dmy' as const },
      [headerKey('Valor')]: { semantic: 'money' as const, decimal_separator: ',' as const },
    };
    const [typed] = normalizer.normalize({ table_key: 's1', locator: 'Hoja1', rows, column_semantics });
    expect(typed.columns[0]).toMatchObject({ semantic: 'date', date_order: 'dmy' });
    expect(typed.columns[0].date_ambiguous).toBeUndefined();
    expect(typed.columns[1].decimal_ambiguous).toBeUndefined();
    expect(typed.rows.map((r) => [r.cells[0].value, r.cells[1].value])).toEqual([
      ['2026-04-03', 5000],
      ['2026-06-05', 12500],
    ]);
    // A date cell SheetJS rendered («3/15/24») is en-US whatever the profile says.
    const [rendered] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [['Fecha'], ['3/15/24'], ['11/28/23']],
      text_rendering: 'sheetjs',
      column_semantics: { [headerKey('Fecha')]: { semantic: 'date', date_order: 'dmy' } },
    });
    expect(rendered.rows.map((r) => r.cells[0].value)).toEqual(['2024-03-15', '2023-11-28']);
  });

  it('coma decimal declarada: «320,125», «0,125» y «1234,567» se leen con la coma como decimal, nunca como miles', () => {
    const rows = [
      ['Costo', 'Cantidad'],
      ['4.500,50', '0,125'],
      ['320,125', '12,5'],
      ['1234,567', '5.000'],
    ];
    const column_semantics = {
      [headerKey('Costo')]: { semantic: 'money' as const, decimal_separator: ',' as const },
      [headerKey('Cantidad')]: { semantic: 'number' as const, decimal_separator: ',' as const },
    };
    const [typed] = normalizer.normalize({ table_key: 's1', locator: 'Hoja1', rows, column_semantics });
    expect(typed.columns[0].decimal_ambiguous).toBeUndefined();
    expect(typed.rows.map((r) => [r.cells[0].value, r.cells[1].value])).toEqual([
      [4500.5, 0.125],
      [320.125, 12.5],
      [1234.567, 5000],
    ]);
    expect(typed.rows.every((r) => r.cells.every((c) => !c.issue))).toBe(true);
  });

  it.each([
    ['otros valores dicen que la coma es de miles', ['$1,250,000', '$25,000', '$8,500'], [1250000, 25000, 8500], undefined],
    ['solo grupos de tres cifras con coma: se pregunta', ['$900,000', '$12,500'], [900000, 12500], true],
    ['«85.50» dice que el punto es el decimal', ['85.50', '12,500'], [85.5, 12500], undefined],
    ['hay de las dos formas: se pregunta', ['85.50', '12,5', '12,500'], [85.5, 12.5, 12500], true],
  ])('coma decimal declarada que el archivo contradice · %s', (_case, values, read, ambiguous) => {
    const column_semantics = { [headerKey('Precio venta')]: { semantic: 'money' as const, decimal_separator: ',' as const } };
    const [typed] = normalizer.normalize({ table_key: 's1', locator: 'Hoja1', rows: [['Precio venta'], ...values.map((v) => [v])], column_semantics });
    expect(typed.columns[0].decimal_ambiguous).toBe(ambiguous);
    expect(typed.columns[0].decimal_contradicts).toBe(true);
    expect(typed.rows.map((r) => r.cells[0].value)).toEqual(read);
  });

  it('en las fixtures la inferencia propia del normalizador coincide con el tipo declarado (aviso de declaraciones erradas)', () => {
    // Without column_semantics: a declaration that disagrees with what the
    // normalizer infers on its own fixture shows up here.
    const compatible: Record<string, readonly string[]> = {
      document: ['document'],
      account_code: ['account_code', 'sku'],
      date: ['date'],
      money: ['money', 'number', 'integer'],
    };
    const typed = new Set(Object.keys(compatible));
    for (const fixture of SOURCE_EXPORT_FIXTURES) {
      const table = normalize(fixture);
      const hints = sourceProfileHintsFor(PROFILES, table.columns.map((c) => c.header), fixture.sheet_name);
      for (const [index, hint] of hints) {
        if (!typed.has(hint.semantic)) continue;
        const column = table.columns.find((c) => c.index === index)!;
        expect({ fixture: fixture.profile, column: column.header, ok: compatible[hint.semantic].includes(column.semantic) }).toEqual({
          fixture: fixture.profile,
          column: column.header,
          ok: true,
        });
        for (const row of table.rows) {
          const cell = row.cells[index];
          if (!cell.raw) continue;
          expect({ column: column.header, issue: cell.issue ?? null }).toEqual({ column: column.header, issue: null });
          if (hint.semantic === 'money') expect(typeof cell.value).toBe('number');
          if (hint.semantic === 'date') expect(cell.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
          if (hint.semantic === 'account_code') expect(cell.value).toMatch(/^\d+$/);
          if (hint.semantic === 'document') expect(cell.document?.number).toMatch(/^\d+$/);
        }
      }
    }
  });

  it('un perfil con fechas d/m/a resuelve con su operación de formato una columna ambigua', () => {
    const rows = [
      ['Tipo documento cliente', 'Documento cliente', 'Nombre cliente', 'Fecha de registro'],
      ['CC', '1020304050', 'Laura Martínez', '03/04/2026'],
      ['CC', '52987654', 'Carlos Rodríguez', '05/06/2026'],
    ];
    const r = classify({ profile: 'loggro@2024', sheet: 'Clientes', rows });
    const date = r.table.columns.find((c) => c.header === 'Fecha de registro')!;
    expect(date.date_ambiguous).toBe(true);
    // The profile says d/m/a (Loggro): R carries the op; nobody asks K.
    expect(r.outcome.format_ops).toContainEqual({
      op: 'date_order',
      column: 'Fecha de registro',
      column_index: date.index,
      order: 'dmy',
    });
  });
});

describe('sin perfil', () => {
  it('un Excel propio no coincide con ningún perfil y R sigue con sinónimos', () => {
    const table = normalize(OWN_EXCEL);
    expect(PROFILES.match(table.columns.map((c) => c.header))).toBeNull();
    const r = ruleLevel(
      { table_id: 's1', source_id: 1, table_key: 's1', locator: 'Hoja1', format: 'sheet', table },
      { catalog: specs, profiles: PROFILES, deferredKinds: IMPORT_DEFERRED_KINDS },
    );
    expect(r).toMatchObject({ kind: 'target' });
    expect((r as { source_system?: string }).source_system).toBeUndefined();
    expect((r as { profile?: unknown }).profile).toBeUndefined();
  });

  it('una plantilla genérica «Nombre · Código · Precio» no se confunde con ningún sistema', () => {
    for (const headers of [
      ['Nombre', 'Código', 'Precio'],
      ['Nombre', 'Sku', 'Precio', 'Costo'],
      ['Nombres', 'Apellidos', 'Cédula', 'Correo', 'Teléfono'],
      ['Cuenta', 'Nombre', 'Débito', 'Crédito'],
      ['Name', 'SKU', 'Price'],
      // Alegra's required four alone: an own Excel, not «exportación de Alegra».
      ['Nombre', 'Referencia', 'Precio base', 'Impuesto'],
      // Siigo's two required headers alone: an own Excel too.
      ['Código del producto', 'Nombre del producto o servicio', 'Precio'],
    ]) {
      expect({ headers, match: PROFILES.match(headers) }).toEqual({ headers, match: null });
    }
  });

  it('las firmas usan solo encabezados declarados (headerKey estable)', () => {
    for (const definition of IMPORT_SOURCE_PROFILE_DEFINITIONS) {
      for (const sheet of definition.sheets) {
        const declared = new Set(sheet.columns.map((c) => headerKey(c.header)));
        for (const h of sheet.required_headers) expect(declared.has(headerKey(h))).toBe(true);
      }
    }
  });
});
