import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RequestContextService } from '@common/context/request-context.service';
import { BulkColumnMapperService } from '../../../bulk-import/services/bulk-column-mapper.service';
import { buildKQuestions } from '../../classify/cascade/classifier-level';
import { ImportCascadeService } from '../../classify/cascade/import-cascade.service';
import { ruleLevel } from '../../classify/cascade/rule-level';
import { RegistryCascadeTargetCatalog } from '../../classify/cascade/target-catalog';
import { IMPORT_TARGET_LABELS } from '../../classify/cascade/target-labels';
import { IMPORT_DEFERRED_KINDS, type ImportFormatClass, type ImportStagingRow, type ImportTargetKey } from '../../contracts/imports-contract';
import { UBL_HEADERS } from '../../extract/tabular/xml.extractor';
import { ReceivedDocumentsXmlImportTarget } from '../../extract/xml-ubl-derive/received-documents-xml.import-target';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { DocumentLinesImportTarget } from '../document-lines/document-lines.import-target';
import { ExpensesImportTarget } from '../expenses/expenses.import-target';
import { InventoryAdjustmentsImportTarget } from '../inventory-adjustments.import-target';
import { MenuItemsImportTarget, ServicesImportTarget } from '../bulk-import-target.handler';
import { MenuItemsImportTargetAdapter } from '../menu-items-import-target.adapter';
import { PriceTierOverridesImportTarget } from '../price-tier-overrides.import-target';
import { ProductsImportTargetAdapter } from '../products-import-target.adapter';
import { ServicesImportTargetAdapter } from '../services-import-target.adapter';
import { RoomsImportTarget } from './rooms.import-target';

/**
 * u3-18 · clasificación (D10, D11, D20): al salir de `IMPORT_DEFERRED_KINDS`,
 * una lista de habitaciones y un XML UBL se reconocen sin IA junto a TODOS los
 * destinos que compiten, y ningún otro archivo cambia de módulo.
 */

const forbidden = (name: string): never =>
  new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === 'then') return undefined;
        throw new Error(`${name}.${String(prop)} must not be used`);
      },
    },
  ) as never;

/** The list as the parent leaves it when it integrates u3-18. */
const INTEGRATED = Object.fromEntries(
  Object.entries(IMPORT_DEFERRED_KINDS).filter(([key]) => key !== 'rooms' && key !== 'received_documents_xml'),
);

interface Options {
  format?: ImportFormatClass;
  deferred?: object;
  context_hint?: ImportTargetKey;
  mine?: boolean;
  head_text?: string;
  /** The run used its K calls: what is open goes to the person. */
  no_ai?: boolean;
}

const catalog = (mine: boolean) => {
  const mapper = new BulkColumnMapperService();
  const registry = new ImportTargetRegistry();
  registry.register(new ProductsImportTargetAdapter({ entity: 'products' } as never, {} as never, {} as never, mapper));
  registry.register(new InventoryAdjustmentsImportTarget({} as never, {} as never));
  registry.register(new ExpensesImportTarget({} as never, {} as never, {} as never, {} as never));
  registry.register(new PriceTierOverridesImportTarget({} as never, {} as never));
  registry.register(new DocumentLinesImportTarget({} as never));
  registry.register(new MenuItemsImportTarget(new MenuItemsImportTargetAdapter({ entity: 'menu_items' } as never, {} as never)));
  registry.register(new ServicesImportTarget(new ServicesImportTargetAdapter({ entity: 'services' } as never, {} as never, mapper)));
  if (mine) {
    registry.register(new RoomsImportTarget({} as never, {} as never));
    registry.register(new ReceivedDocumentsXmlImportTarget({} as never));
  }
  return new RegistryCascadeTargetCatalog(registry);
};

const normalize = (rows: string[][]) =>
  new TableNormalizer({ today: '2026-12-24' }).normalize({ table_key: 's1', locator: 's1', rows })[0];

const classify = async (rows: string[][], options: Options = {}) => {
  const service = new ImportCascadeService(
    catalog(options.mine ?? true),
    forbidden('classifier (AI)'),
    forbidden('AI quota'),
    undefined,
    undefined,
    (options.deferred ?? INTEGRATED) as never,
  );
  const result = await service.classify({
    run_id: 7,
    run_public_id: 'run7',
    revision: 1,
    attempt: 1,
    store_id: 11,
    organization_id: 5,
    user_id: 2,
    ...(options.context_hint ? { context_hint: options.context_hint } : {}),
    ...(options.no_ai ? { k_calls_used: 20 } : {}),
    tables: [
      {
        table_id: 's1',
        source_id: 1,
        table_key: 's1',
        locator: 's1',
        format: options.format ?? 'sheet',
        table: normalize(rows),
        ...(options.head_text ? { head_text: options.head_text } : {}),
      },
    ],
  });
  return result.tables.find((t) => t.table_id === 's1')!;
};

const rule = (rows: string[][], options: Options = {}) =>
  ruleLevel(
    { table_id: 's1', source_id: 1, table_key: 's1', locator: 's1', format: options.format ?? 'sheet', table: normalize(rows) },
    { catalog: catalog(options.mine ?? true).list(), deferredKinds: (options.deferred ?? INTEGRATED) as never, contextHint: options.context_hint ?? null },
  );

const LIST = [
  ['Habitación', 'Tipo', 'Piso', 'Notas'],
  ...Array.from({ length: 12 }, (_, i) => [String(101 + i), i < 8 ? 'Doble' : 'Suite', '1', i ? '' : 'Vista al mar']),
];

describe('Habitaciones · deja de ser «aún no se importa aquí»', () => {
  it('con la clave en la lista sigue diferida; sin ella es `rooms`, con todas sus columnas y sin IA', async () => {
    expect((await classify(LIST, { deferred: IMPORT_DEFERRED_KINDS })).deferred_kind).toBe('rooms');
    const t = await classify(LIST);
    expect(t.deferred_kind ?? null).toBeNull();
    expect(t.target).toMatchObject({ key: 'rooms', decided_by: 'rule' });
    expect(t.movement).toMatchObject({ kind: 'create' });
    expect(t.column_map.map((c) => c.field)).toEqual(['code', 'unit_type', 'floor', 'notes']);
  });

  it('otros encabezados de la misma lista: «Código · Tipo de habitación», «Cuarto · Tipo · Torre»', async () => {
    const a = await classify([['Código', 'Tipo de habitación', 'Piso'], ['101', 'Doble', '1'], ['102', 'Suite', '1']]);
    expect(a.target).toMatchObject({ key: 'rooms', decided_by: 'rule' });
    expect(a.column_map.map((c) => c.field)).toEqual(['code', 'unit_type', 'floor']);
    const b = await classify([['Cuarto', 'Tipo', 'Torre'], ['101', 'Doble', 'A'], ['102', 'Suite', 'B']]);
    expect(b.target).toMatchObject({ key: 'rooms' });
    expect(b.column_map.map((c) => c.field)).toEqual(['code', 'unit_type', 'zone']);
  });

  it('la tabla de un PDF con texto y la de una foto leída tras «Leer con IA» se clasifican igual', async () => {
    for (const format of ['pdf', 'image'] as const) {
      const t = await classify(LIST, { format });
      expect(t.target).toMatchObject({ key: 'rooms', decided_by: 'rule' });
      expect(t.column_map.map((c) => c.field)).toEqual(['code', 'unit_type', 'floor', 'notes']);
    }
  });

  it('aceptación: las 12 filas de la foto se validan y se cargan igual que las de un Excel', async () => {
    const units = {
      createBulk: jest.fn(async (dto: { codes: string[] }) => dto.codes.map((code) => ({ id: Number(code), code }))),
    };
    const db = {
      stores: { findFirst: async () => ({ industries: ['hospitality'] }) },
      lodging_unit_types: {
        findMany: async () => [
          { id: 1, name: 'Doble', code: null, is_active: true },
          { id: 2, name: 'Suite', code: null, is_active: true },
        ],
      },
      $queryRaw: async () => [],
    };
    const target = new RoomsImportTarget({ withoutScope: () => db } as never, units as never);
    const load = async (format: ImportFormatClass) => {
      const { column_map } = await classify(LIST, { format });
      const rows = LIST.slice(1).map((cells, i) => ({
        id: i + 1,
        table_id: '1',
        row_ref: `r${i}`,
        row_number: i + 1,
        data: Object.fromEntries(column_map.map((c, at) => [c.field, cells[at]])),
        action: 'create',
        status: 'valid',
        issues: [],
      })) as unknown as ImportStagingRow[];
      return RequestContextService.runIsolated({ store_id: 11, organization_id: 5, user_id: 2 } as never, async () => {
        const checked = await target.validateRows(rows, { table_id: '1', movement: 'create' });
        const results = await target.applyPage(rows, {
          tx: db,
          run_public_id: 'run',
          snapshot: { run_id: 7, store_id: 11, organization_id: 5 },
        } as never);
        return { actions: checked.map((c) => c.action), results };
      });
    };
    const photo = await load('image');
    expect(photo.actions).toEqual(Array(12).fill('create'));
    expect(photo.results.map((r) => r.status)).toEqual(Array(12).fill('created'));
    expect(units.createBulk).toHaveBeenCalledTimes(2); // one call per type
    expect(await load('sheet')).toEqual(photo);
  });

  it('una lista de reservas de otro sistema no es una lista de habitaciones', async () => {
    const t = await classify([
      ['Habitación', 'Tipo', 'Huésped', 'Check in', 'Check out'],
      ['101', 'Doble', 'Ana', '2026-01-02', '2026-01-04'],
    ]);
    expect(t.unsupported_kind).toBe('lodging_reservations');
  });
});

describe('XML UBL · «Documento recibido (XML)»', () => {
  const UBL = [
    [...UBL_HEADERS],
    ['invoice', 'FE-101', 'a'.repeat(96), '2026-11-05', 'COP', '900123456', 'Proveedor SAS', '901000001', 'Mi Tienda', '19000', '119000', '2'],
  ];
  const HEAD = readFileSync(join(__dirname, '../../../../received-documents/__fixtures__/email/invoice.xml'), 'utf8').slice(0, 4096);

  it('con la clave en la lista sigue diferido; sin ella es `received_documents_xml` y muestra el encabezado', async () => {
    const before = await classify(UBL, { format: 'xml', head_text: HEAD, deferred: IMPORT_DEFERRED_KINDS });
    expect(before.deferred_kind).toBe('received_documents_xml');
    const t = await classify(UBL, { format: 'xml', head_text: HEAD });
    expect(t.deferred_kind ?? null).toBeNull();
    expect(t.unsupported_kind ?? null).toBeNull();
    expect(t.target).toMatchObject({ key: 'received_documents_xml', decided_by: 'rule' });
    expect(t.column_map.map((c) => c.field)).toEqual([...UBL_HEADERS]);
  });

  it('una tabla que nadie reconoce ofrece «Habitaciones» para elegirla, nunca «Documento recibido (XML)»', async () => {
    const t = await classify([['Dato 1', 'Dato 2'], ['x', 'y'], ['z', 'w']], { no_ai: true });
    const values = t.decisions.flatMap((d) => (d.options ?? []).map((o) => o.value));
    expect(values).toContain('rooms');
    expect(values).not.toContain('received_documents_xml');
    // Neither does the question to the AI.
    const plan = { askTarget: true, fieldSpecs: [], movements: [], columns: [], doubts: [] };
    const asked = JSON.stringify(buildKQuestions(plan, catalog(true).list(), INTEGRATED));
    expect(asked).toContain('rooms');
    expect(asked).not.toContain('received_documents_xml');
    expect(IMPORT_TARGET_LABELS.received_documents_xml).toBe('Documento recibido (XML)');
  });

  it('un XML dentro de un ZIP (sin el texto del archivo) se reconoce por la tabla del extractor', async () => {
    expect((await classify(UBL, { format: 'zip' })).target).toMatchObject({ key: 'received_documents_xml' });
    expect((await classify(UBL, { format: 'zip', deferred: IMPORT_DEFERRED_KINDS })).deferred_kind).toBe('received_documents_xml');
  });

  it('un Excel con CUFE no es un XML: nunca se ofrece como documento recibido', () => {
    for (const headers of [['CUFE', 'Número', 'Fecha', 'Total'], ['number', 'total', 'currency']]) {
      const outcome = rule([headers, headers.map((_, i) => `${i + 1}`)]);
      expect(outcome.kind === 'target' ? outcome.target : null).not.toBe('received_documents_xml');
      expect(outcome.kind === 'target' ? outcome.candidates.map((c) => c.key) : []).not.toContain('received_documents_xml');
    }
  });
});

describe('Cero regresión: los demás archivos quedan donde estaban', () => {
  const FILES: Record<string, string[][]> = {
    productos: [['Nombre', 'SKU', 'Precio', 'Costo', 'Cantidad'], ['Tuerca', 'A1', '500', '100', '3'], ['Perno', 'A2', '600', '200', '4']],
    'productos con tipo': [['Código', 'Nombre', 'Tipo', 'Precio'], ['A1', 'Tuerca', 'Ferretería', '500'], ['A2', 'Perno', 'Ferretería', '600']],
    'código y tipo': [['Código', 'Tipo'], ['A1', 'Ferretería'], ['A2', 'Hogar']],
    'código, tipo y notas': [['Código', 'Tipo', 'Notas'], ['A1', 'Ferretería', 'x'], ['A2', 'Hogar', 'y']],
    conteo: [['SKU', 'Bodega', 'Cantidad', 'Costo unitario'], ['A1', 'Principal', '3', '100'], ['A2', 'Principal', '4', '200']],
    'plan de cuentas': [['Código', 'Nombre', 'Tipo'], ['1105', 'Caja', 'Activo'], ['2205', 'Proveedores', 'Pasivo']],
    clientes: [['Nombre', 'Documento', 'Teléfono', 'Correo', 'Notas'], ['Ana', '123', '300', 'a@x.co', 'vip'], ['Luis', '456', '301', 'l@x.co', '']],
    proveedores: [['Código', 'Proveedor', 'NIT', 'Teléfono'], ['P1', 'Uno', '900123456', '300'], ['P2', 'Dos', '900123457', '301']],
    gastos: [['Fecha', 'Categoría', 'Descripción', 'Valor'], ['2026-11-01', 'Arriendo', 'Local', '1000'], ['2026-11-02', 'Luz', 'Energía', '2000']],
    pedido: [['Pedido', 'SKU', 'Producto', 'Cantidad'], ['OC-7', 'A1', 'Tuerca', '3'], ['OC-7', 'A2', 'Perno', '4']],
    'estaciones por zona': [['Nombre', 'Tipo', 'Zona'], ['Cocina', 'kitchen', 'A'], ['Barra', 'bar', 'B']],
  };

  it.each(Object.entries(FILES))('%s', (_name, rows) => {
    const before = rule(rows, { mine: false });
    const after = rule(rows);
    const facts = (o: ReturnType<typeof rule>) =>
      o.kind === 'target' ? [o.target, o.decided_by, [...o.columns.entries()]] : [o.kind, 'deferred_kind' in o ? o.deferred_kind : null];
    expect(facts(after)).toEqual(facts(before));
  });
});
