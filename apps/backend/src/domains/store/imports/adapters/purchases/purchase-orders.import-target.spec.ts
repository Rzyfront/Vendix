/* eslint-disable @typescript-eslint/no-explicit-any */
import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter2 } from '@nestjs/event-emitter';
import * as XLSX from 'xlsx';
import type { Prisma } from '@prisma/client';
import { RequestContextService, type RequestContext } from '@common/context/request-context.service';
import { computeNitDv } from '@common/utils/nit.util';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { SuppliersBulkImportHandler } from '../../../bulk-import/handlers/suppliers-bulk-import.handler';
import { BulkColumnMapperService } from '../../../bulk-import/services/bulk-column-mapper.service';
import { SuppliersService } from '../../../inventory/suppliers/suppliers.service';
import { PurchaseOrdersService } from '../../../orders/purchase-orders/purchase-orders.service';
import { FakeRedis, FixedPermissions, ManualSignals } from '../../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../../apply/import-apply.providers';
import { ImportApplyRepository } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import type { ImportApplyJobData, ImportApplyRowResult } from '../../apply/import-apply.types';
import { RegistryCascadeTargetCatalog } from '../../classify/cascade/target-catalog';
import { ImportCascadeService } from '../../classify/cascade/import-cascade.service';
import { forcedTargetRule } from '../../classify/cascade/rule-level';
import {
  IMPORT_TARGET_PERMISSIONS,
  importHandlerPermissionProblems,
  type ImportRunItem,
  type LaterActivity,
  type RevertOutcome,
} from '../../contracts/imports-contract';
import type { ImportTargetHandler } from '../../contracts/import-target-handler.types';
import { mapColumnsBySynonyms } from '@common/ai-ingest/sheets/column-mapper';
import { groupDocuments } from '../../extract/document/document-totals';
import { collect, rowsOf } from '../../extract/tabular/tabular.fixtures-spec';
import { XlsxWorkerExtractor } from '../../extract/tabular/xlsx.extractor';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../../staging/import-staging-decisions.service';
import { ImportStagingRepository } from '../../staging/import-staging.repository';
import { ImportStagingService } from '../../staging/import-staging.service';
import { ImportStagingValidationService } from '../../staging/import-staging-validation.service';
import { autoMapColumns } from '../../staging/staging-layout';
import { ProductsImportTargetAdapter } from '../products-import-target.adapter';
import { SuppliersImportTarget } from '../party/party-import-target.handler';
import { SuppliersImportTargetAdapter } from '../party/suppliers-import-target.adapter';
import {
  PURCHASE_ORDER_REVERT_MESSAGES,
  PurchaseOrdersImportTarget,
  groupPurchaseDocuments,
  purchaseTotals,
  readPurchaseHeader,
  readPurchaseLine,
} from './purchase-orders.import-target';

/**
 * u4-07 · facturas de proveedor → órdenes de compra en borrador
 * (odd/tasks/importador-universal.md §5.3.3 «Órdenes de compra», SP3, D10,
 * D18, D2; R7, R8; S7, S8, S12, S19).
 *
 * Como administradora de una tienda en Vendix, quiero soltar en Compras →
 * «Importar» las facturas de mis proveedores (PDF o foto) para revisar una
 * orden por factura, cargarlas como borrador sin que cambie mi stock y poder
 * deshacerlas mientras nadie las haya aprobado.
 *
 * Pasos en pantalla: Compras → «Importar» → soltar 2 PDF y 1 foto → Revisar
 * (3 órdenes, cada fila con su página) → responder las tarjetas → Cargar →
 * Compras muestra 3 órdenes «Borrador» y el stock igual → Deshacer → quedan
 * anuladas; la que ya se aprobó queda bloqueada con su motivo.
 *
 * The Postgres block runs the REAL staging, runner, writer
 * (`PurchaseOrdersService`), suppliers target and undo probe over a
 * disposable database; the reader's answer is simulated as it lands in the
 * staging. Rows are committed with unique tags.
 */

// ─── Pure rules ─────────────────────────────────────────────────────────────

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

const pure = () => new PurchaseOrdersImportTarget({} as never, {} as never, new ImportTargetRegistry());
const header = (values: Record<string, string>) =>
  readPurchaseHeader(Object.entries(values).map(([key, value]) => ({ key, value })));

describe('PurchaseOrdersImportTarget · contract', () => {
  it('declares the §5.5 permissions and the registry accepts it', () => {
    const target = pure();
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect(target.requiredPermission).toEqual(IMPORT_TARGET_PERMISSIONS.purchase_orders.load);
    expect(target.revertPermission).toEqual(['store:orders:purchase_orders:cancel']);
    expect([target.movements, target.undo, target.atomicity, target.impact()]).toEqual([['purchase'], 'exact', 'page', 'low']);
    const registry = new ImportTargetRegistry();
    registry.register(target);
    expect(registry.require('purchase_orders')).toBe(target);
  });

  it('the supplier never needs a column: it comes from «Datos del documento»', () => {
    expect(pure().headerCoveredFields()).toEqual(['supplier']);
    expect(pure().fields.filter((f) => f.required).map((f) => f.key)).toEqual(['quantity']);
  });
});

describe('purchase header', () => {
  it('reads the labels of both readers and what the person assigned wins', () => {
    const detected = [
      { key: 'Razón Social', value: 'Distribuidora ABC' },
      { key: 'N.I.T.', value: '900.123.456-7' },
      { key: 'Factura Electrónica de Venta No.', value: 'FE-1' },
      { key: 'Fecha de Emisión', value: '05/12/2026' },
      { key: 'Total a Pagar', value: '$ 119.000' },
    ];
    expect(readPurchaseHeader(detected)).toMatchObject({
      supplier: { value: 'Distribuidora ABC' },
      nit: { value: '900.123.456-7' },
      invoice_number: { value: 'FE-1' },
      date: { value: '05/12/2026' },
      total: { value: '$ 119.000' },
    });
    expect(
      readPurchaseHeader({ detected, assigned: { invoice_number: { value: 'FE-2' }, supplier: { header_key: 'N.I.T.' } } }),
    ).toMatchObject({
      invoice_number: { value: 'FE-2', assigned: true },
      supplier: { value: '900.123.456-7', assigned: true },
    });
    expect(readPurchaseHeader(null)).toEqual({});
  });

  const table = (id: string, table_key: string, values: Record<string, string>) => ({ id, table_key, header: header(values) });

  it('the pages of one invoice are one document, in page order whatever their id', () => {
    const groups = groupPurchaseDocuments([
      table('9', 'ai-p10', { total: '500' }),
      table('5', 'ai-p2', {}),
      table('7', 'ai-p1', { supplier: 'ABC', nit: '900123456-7', invoice_number: 'FE-1' }),
      table('8', 'ai-p3', { nit: '900.123.456', invoice_number: 'fe 1' }),
    ]);
    expect(groups.map((g) => g.map((t) => t.id))).toEqual([['7', '5', '8', '9']]);
  });

  it('reads the labels of the electronic invoice, with the time of the date', () => {
    expect(
      header({ 'Número factura': 'FE-9', 'Nombre emisor': 'ABC', 'Fecha y hora de generación': '05/12/2026 10:33:00' }),
    ).toMatchObject({ invoice_number: { value: 'FE-9' }, supplier: { value: 'ABC' }, date: { value: '05/12/2026 10:33:00' } });
  });

  it('orders the tables of a PDF with text (`p2t1`) and the ones written by hand by their page', () => {
    const one = { supplier: 'ABC', invoice_number: 'FE-1' };
    const groups = groupPurchaseDocuments([
      table('1', 'p2t1', {}),
      table('2', 'p1t2', {}),
      table('3', 'p1', one),
      { ...table('4', 'm1', {}), is_manual: true, locator: 'pág. 3 · a mano' },
    ]);
    expect(groups.map((g) => g.map((t) => t.id))).toEqual([['3', '2', '1', '4']]);
  });

  it('another number, NIT or supplier is another invoice; sheets without a header never join', () => {
    const ids = (tables: Parameters<typeof groupPurchaseDocuments>[0]) => groupPurchaseDocuments(tables).map((g) => g.map((t) => t.id));
    expect(
      ids([
        table('1', 'ai-p1', { supplier: 'ABC', invoice_number: 'FE-1' }),
        table('2', 'ai-p2', { supplier: 'ABC', invoice_number: 'FE-2' }),
        table('3', 'ai-p3', { supplier: 'XYZ' }),
      ]),
    ).toEqual([['1'], ['2'], ['3']]);
    expect(ids([table('1', 'ai-p1', { supplier: 'ABC' }), table('2', 'ai-p2', { supplier: 'ABC', nit: '1', invoice_number: 'FE-9' })])).toEqual([['1', '2']]);
    expect(ids([table('1', 'ai-p1', { nit: '900123456' }), table('2', 'ai-p2', { invoice_number: 'FE-9' })])).toEqual([['1'], ['2']]);
    expect(ids([table('1', 's1', {}), table('2', 's2', {})])).toEqual([['1'], ['2']]);
  });

  it('two suppliers with the same number are two invoices; what the person corrected does not split its pages', () => {
    const ids = (tables: Parameters<typeof groupPurchaseDocuments>[0]) => groupPurchaseDocuments(tables).map((g) => g.map((t) => t.id));
    const one = { supplier: 'ABC', nit: '900123456', invoice_number: '123' };
    expect(ids([table('1', 'ai-p1', one), table('2', 'ai-p2', { supplier: 'XYZ', nit: '800111222', invoice_number: '123' })])).toEqual([['1'], ['2']]);
    expect(
      ids([table('1', 'ai-p1', { supplier: 'Textiles Norte', invoice_number: '123' }), table('2', 'ai-p2', { supplier: 'Ferretería Sur', invoice_number: '123' })]),
    ).toEqual([['1'], ['2']]);
    // El mismo nombre escrito de otra forma sigue siendo la misma factura.
    expect(
      ids([table('1', 'ai-p1', { supplier: 'Textiles Norte', invoice_number: '123' }), table('2', 'ai-p2', { supplier: 'Textiles Norte S.A.S.', invoice_number: '123' })]),
    ).toEqual([['1', '2']]);
    // El NIT se leyó mal en las dos páginas y se corrigió en la primera.
    const fixed = {
      id: '1',
      table_key: 'ai-p1',
      header: readPurchaseHeader({ detected: Object.entries(one).map(([key, value]) => ({ key, value })), assigned: { nit: { value: '900999888' } } }),
    };
    expect(ids([fixed, table('2', 'ai-p2', one)])).toEqual([['1', '2']]);
    expect(ids([fixed, table('2', 'ai-p2', { nit: '900123456', invoice_number: '124' })])).toEqual([['1'], ['2']]);
  });

  it('la carga y la comprobación del total juntan las mismas páginas (u5-50)', () => {
    const [A, B, C] = ['900123456', '901999888', '830111222'];
    type Pairs = [string, string][];
    const cases: [Pairs[], number[][]][] = [
      [[[['NIT', A], ['NIT cliente', B]], [['NIT', B]]], [[1, 2]]],
      [[[['NIT', B]], [['NIT', A], ['NIT cliente', B]]], [[1, 2]]],
      [[[['NIT', A], ['Identificación cliente', B]], [['NIT', B]]], [[1, 2]]],
      [[[['NIT', A], ['Cliente NIT/CC', B]], [['NIT', B]]], [[1, 2]]],
      [[[['NIT', A], ['NIT', B]], [['NIT', B]]], [[1, 2]]],
      [[[['NIT', A]], [['NIT', B]]], [[1], [2]]],
      [[[['NIT', A], ['NIT cliente', B]], [['NIT proveedor', B]]], [[1], [2]]],
      [[[['NIT', A], ['NIT cliente', B]], [['NIT', B], ['NIT cliente', C]]], [[1], [2]]],
      [[[['Proveedor', 'Textiles Norte'], ['NIT', A], ['NIT cliente', B]], [['Proveedor', 'Ferretería Sur'], ['NIT', B]]], [[1], [2]]],
    ];
    // El dígito de verificación mal leído separa y junta por su número base, con o sin número de factura.
    const bad = (value: string) => `${value}-${(Number(computeNitDv(value)) + 1) % 10}`;
    const misread: [Pairs[], number[][]][] = [
      [[[['NIT', bad(A)]], [['NIT', B]]], [[1], [2]]],
      [[[['NIT', A]], [['NIT', bad(B)]]], [[1], [2]]],
      [[[['NIT', bad(A)]], [['NIT', bad(A)]]], [[1, 2]]],
      [[[['NIT', bad(A)]], [['NIT', A]]], [[1, 2]]],
      [[[['NIT', A], ['NIT cliente', B]], [['NIT', bad(B)]]], [[1, 2]]],
    ];
    const all = [...cases, ...misread].map(([pages, expected]) => [pages, expected, true] as const);
    for (const [pages, expected, numbered] of [...all, ...misread.map(([pages, expected]) => [pages, expected, false] as const)]) {
      const number: Pairs = numbered ? [['Factura No.', 'FE-1']] : [];
      const stored = pages.map((pairs, i) => ({ page: i + 1, header: [...number, ...pairs].map(([key, value]) => ({ key, value })) }));
      expect(groupDocuments(stored).map((g) => g.map((t) => t.page))).toEqual(expected);
      const tables = stored.map(({ page, header: pairs }) => ({ id: String(page), table_key: `ai-p${page}`, header: readPurchaseHeader(pairs) }));
      expect(groupPurchaseDocuments(tables).map((g) => g.map((t) => Number(t.id)))).toEqual(expected);
    }
  });
});

describe('un NIT que las dos páginas imprimen y puede ser el del comprador (u5-50)', () => {
  const [A, B] = ['900123456', '901999888'];
  type Pairs = [string, string][];
  const both = (pages: Pairs[]): number[][][] => {
    const stored = pages.map((pairs, i) => ({ page: i + 1, header: pairs.map(([key, value]) => ({ key, value })) }));
    const tables = stored.map(({ page, header: pairs }) => ({ id: String(page), table_key: `ai-p${page}`, header: readPurchaseHeader(pairs) }));
    return [groupDocuments(stored).map((g) => g.map((t) => t.page)), groupPurchaseDocuments(tables).map((g) => g.map((t) => Number(t.id)))];
  };
  const FE: Pairs = [['Factura No.', 'FE-1']];
  const SUR: Pairs = [['Proveedor', 'Ferretería Sur'], ['NIT', A], ['NIT', B]];
  const NORTE: Pairs = [['Proveedor', 'Textiles Norte'], ['NIT', B]];

  it('con otro nombre de proveedor son dos facturas, con o sin número y totales', () => {
    for (const pages of [
      [[...FE, ...SUR], [...FE, ...NORTE]],
      [[...FE, ...NORTE], [...FE, ...SUR]],
      [SUR, NORTE],
      [[...SUR, ['Total', '100']], [...NORTE, ['Total', '60']]],
    ] as Pairs[][]) {
      expect(both(pages)).toEqual([[[1], [2]], [[1], [2]]]);
    }
  });

  it('con el mismo número y el mismo nombre, o sin él, es una; sin número no basta para juntarlas en una orden', () => {
    expect(both([[...FE, ...SUR], [...FE, ['Proveedor', 'Ferretería Sur SAS'], ['NIT', B]]])).toEqual([[[1, 2]], [[1, 2]]]);
    expect(both([[...FE, ['NIT', A], ['NIT', B]], [...FE, ['NIT', B]]])).toEqual([[[1, 2]], [[1, 2]]]);
    expect(both([[['NIT', A], ['NIT', B], ['Total', '100']], [['NIT', B], ['Total', '60']]])).toEqual([[[1], [2]], [[1], [2]]]);
    // Sin totales no hay nada que cotejar: solo importa que la carga no las sume.
    expect(both([[['NIT', A], ['NIT', B]], [['NIT', B]]])[1]).toEqual([[1], [2]]);
  });
});

describe('las dos páginas imprimen el NIT de la tienda y la persona escribe el del proveedor (u5-50)', () => {
  const [A, B, C] = ['900123456', '901999888', '830111222'];
  type Pairs = [string, string][];
  const both = (pages: [string | null, Pairs][]): number[][][] => {
    const stored = pages.map(([nit, pairs], i) => ({
      page: i + 1,
      header: { detected: [...pairs, ['NIT', B]].map(([key, value]) => ({ key, value })), assigned: nit ? { nit: { value: nit } } : {} },
    }));
    const tables = stored.map(({ page, header: said }) => ({ id: String(page), table_key: `ai-p${page}`, header: readPurchaseHeader(said) }));
    return [groupDocuments(stored).map((g) => g.map((t) => t.page)), groupPurchaseDocuments(tables).map((g) => g.map((t) => Number(t.id)))];
  };
  const FE: Pairs = [['Factura No.', 'FE-1']];
  const SUR: Pairs = [['Proveedor', 'Ferretería Sur']];
  const NORTE: Pairs = [['Proveedor', 'Textiles Norte']];

  it.each<[string, [string | null, Pairs], [string | null, Pairs]]>([
    ['escribe los dos, sin número', [A, []], [C, []]],
    ['escribe los dos, con otro nombre', [A, SUR], [C, NORTE]],
    ['escribe los dos, con FE-1', [A, FE], [C, FE]],
    ['escribe los dos, con otro nombre y FE-1', [A, [...FE, ...SUR]], [C, [...FE, ...NORTE]]],
    ['escribe los dos, con totales', [A, [['Total', '100']]], [C, [['Total', '60']]]],
    ['escribe solo el de la primera, con otro nombre', [A, SUR], [null, NORTE]],
    ['escribe solo el de la segunda, con otro nombre', [null, SUR], [A, NORTE]],
    ['escribe solo uno, con otro nombre y FE-1', [A, [...FE, ...SUR]], [null, [...FE, ...NORTE]]],
  ])('%s: la comprobación y la carga las separan', (_label, first, second) => {
    expect(both([first, second])).toEqual([[[1], [2]], [[1], [2]]]);
  });

  it('la página que repite el NIT mal leído, sin nombre o con el mismo, sigue en su factura', () => {
    for (const more of [[], FE]) {
      for (const second of [[], SUR]) expect(both([[A, [...more, ...SUR]], [null, [...more, ...second]]])).toEqual([[[1, 2]], [[1, 2]]]);
    }
  });
});

describe('la columna del impuesto (u5-50)', () => {
  const rate = (titles: string[]): string[][] => {
    const spec = { ...new RegistryCascadeTargetCatalog(new ImportTargetRegistry()).get('suppliers')!, key: 'purchase_orders' as const, fields: pure().fields };
    const columns = ['Código', 'Cantidad', ...titles].map((header, index) => ({ header, index }));
    const table = { columns, rows: [{ cells: columns.map(() => ({ raw: '1' })) }] };
    const byRules = [...forcedTargetRule({ table } as never, spec).columns].filter(([, field]) => field === 'tax_rate').map(([index]) => columns[index].header);
    const byName = autoMapColumns(columns.map(({ header, index }) => ({ ref: String(index), column_index: index, header, field: null, decided_by: 'user' })), pure().fields)
      .filter((c) => c.field === 'tax_rate').map((c) => c.header);
    return [byRules, byName];
  };

  it.each<[string, string]>([
    ['IVA', 'Impoconsumo'],
    ['% IVA', 'Impoconsumo'],
    ['IVA (%)', 'Impoconsumo'],
    ['IVA %', 'Impoconsumo %'],
    ['IVA', 'INC'],
    ['IVA %', 'INC %'],
    ['Impuesto', 'Impoconsumo'],
  ])('«%s» manda sobre «%s», en cualquier orden', (vat, other) => {
    expect(rate([vat, other])).toEqual([[vat], [vat]]);
    expect(rate([other, vat])).toEqual([[vat], [vat]]);
  });

  it('un título más largo tampoco le quita el campo al IVA; sola, la columna de INC sí es la tarifa', () => {
    expect(rate(['Impuesto al consumo', 'IVA 19%'])[0]).toEqual(['IVA 19%']);
    for (const title of ['INC', 'Impoconsumo', 'INC %']) expect(rate([title])).toEqual([[title], [title]]);
  });

  it.each(['Valor IVA', 'Vr. IVA', 'IVA 19%', 'Impuestos', 'Valor impuesto', 'Total con IVA'])('«%s» también nombra el IVA: el INC no toma la tarifa', (vat) => {
    for (const other of ['INC', 'Impoconsumo', 'INC %']) {
      for (const titles of [[vat, other], [other, vat]]) {
        for (const taken of rate(titles)) expect(taken).not.toContain(other);
      }
    }
  });

  it('«inc.» es «incluido» y «Valor INC» es dinero: ninguna es una tarifa', () => {
    for (const title of ['Total inc. impuestos', 'Vlr total inc. imp.', 'Precio inc. imp.', 'Valor INC', 'Base INC', 'INC ($)']) expect(rate([title])).toEqual([[], []]);
    // Un título que no es de un impuesto de la línea no le quita la tarifa al INC.
    for (const title of ['Tipo de impuesto', 'Total sin impuestos', 'Referencia']) expect(rate([title, 'INC'])).toEqual([['INC'], ['INC']]);
  });

  it('«Impo consumo» e «Imp. consumo» también toman la tarifa, y ceden ante el IVA', () => {
    for (const title of ['Impo consumo', 'Imp. consumo']) {
      expect(rate([title])).toEqual([[title], [title]]);
      expect(rate([title, 'IVA'])).toEqual([['IVA'], ['IVA']]);
    }
  });

  it('un impoconsumo en pesos no es una tarifa: la línea va sin él y lo dice; lo que eligió la persona sigue siendo una tarifa', () => {
    for (const tax_rate of ['8.000', '500', '80']) {
      const line = readPurchaseLine({ sku: 'A', quantity: '1', unit_cost: '1.000', tax_rate }, { tax_title: 'Impoconsumo', page: true });
      expect([line.tax_rate, line.issues.map((i) => [i.code, i.severity])]).toEqual([null, [['tax_left_out', 'warning']]]);
    }
    const line = { sku: 'A', quantity: '1', unit_cost: '1.000' };
    expect(readPurchaseLine({ ...line, tax_rate: '8' }, { tax_title: 'Impoconsumo', page: true })).toMatchObject({ tax_rate: 8, issues: [] });
    expect(readPurchaseLine({ ...line, tax_rate: '8' }, { tax_title: 'Impoconsumo', tax_in_money: true, page: true }).tax_rate).toBeNull();
    for (const [tax_rate, source] of [['8.000', { tax_title: 'Impoconsumo', tax_by_person: true }], ['8.000', { tax_title: 'Impoconsumo (%)' }], ['19.000', { tax_title: 'Vr. IVA' }]] as const) {
      expect(readPurchaseLine({ ...line, tax_rate }, { ...source, page: true }).issues).toEqual([expect.objectContaining({ field: 'tax_rate', code: 'invalid' })]);
    }
  });

  it('el error de la tarifa nombra el impuesto de la columna', () => {
    const said = (tax_title?: string) => readPurchaseLine({ sku: 'A', quantity: 1, unit_cost: 100, tax_rate: '8.000' }, { tax_title }).issues.map((i) => i.message);
    expect(said('Impoconsumo (%)')).toEqual(['El INC debe ser un porcentaje entre 0 y 100']);
    expect(said('IVA')).toEqual(['El IVA debe ser un porcentaje entre 0 y 100']);
    expect(said()).toEqual(['El IVA debe ser un porcentaje entre 0 y 100']);
  });
});

describe('purchase line', () => {
  const codes = (data: Record<string, unknown>) => readPurchaseLine(data).issues.map((i) => i.code);

  it('takes the unit cost from the line total when it is not printed', () => {
    expect(readPurchaseLine({ sku: 'A', quantity: '4', amount: '$ 10.000', tax_rate: '19%' })).toMatchObject({
      quantity: 4,
      unit_cost: 2500,
      tax_rate: 19,
      issues: [],
    });
    expect(readPurchaseLine({ sku: 'A', quantity: 1, unit_cost: 100, tax_rate: 0.19 }).tax_rate).toBe(19);
  });

  it('a line without product, quantity or cost is an error; fractions are not accepted (the order counts whole units)', () => {
    expect(codes({ quantity: 1, unit_cost: 1 })).toEqual(['product_required']);
    expect(codes({ sku: 'A', unit_cost: 1 })).toEqual(['required']);
    expect(codes({ sku: 'A', quantity: '2,5', unit_cost: 1 })).toEqual(['invalid']);
    expect(codes({ sku: 'A', quantity: 0, unit_cost: 1 })).toEqual(['invalid']);
    expect(codes({ sku: 'A', quantity: 1 })).toEqual(['required']);
    expect(codes({ sku: 'A', quantity: 1, unit_cost: -5 })).toEqual(['invalid']);
    expect(codes({ sku: 'A', quantity: 1, unit_cost: 5, tax_rate: 190 })).toEqual(['invalid']);
  });

  it('warns when quantity × cost is not the printed line total, with or without VAT', () => {
    expect(codes({ sku: 'A', quantity: 2, unit_cost: 100, amount: 238, tax_rate: 19 })).toEqual([]);
    expect(codes({ sku: 'A', quantity: 2, unit_cost: 100, amount: 180 })).toEqual(['line_total_mismatch']);
  });

  it('reads the discount as the line total tells: 10 × 1.000 with 10 % is 9.000', () => {
    const line = (data: Record<string, unknown>) => readPurchaseLine({ sku: 'A', quantity: 10, unit_cost: 1000, ...data });
    expect(line({ discount_percentage: '10 %', amount: 9000 })).toMatchObject({ discount: 1000, discount_percentage: 10, issues: [] });
    expect(line({ discount_percentage: 10, tax_rate: 19, amount: 10710 })).toMatchObject({ discount: 1000, issues: [] });
    expect(line({ discount_percentage: 0.1, amount: 9000 })).toMatchObject({ discount: 1000, issues: [] });
    expect(line({ discount_percentage: 10, discount_amount: 500, amount: 9500 })).toMatchObject({ discount: 500, discount_percentage: 10, issues: [] });
    expect(line({ discount_amount: '-1.000', amount: 9000 })).toMatchObject({ discount: 1000, issues: [] });
    // «Descuento: 50» que el total de la línea dice que es dinero, y «1.000», que nunca es un porcentaje.
    expect(line({ discount_percentage: 50, amount: 9950 })).toMatchObject({ discount: 50, discount_percentage: null, issues: [] });
    expect(line({ discount_percentage: '1.000', amount: 9000 })).toMatchObject({ discount: 1000, issues: [] });
    expect(line({ discount_amount: 10001 }).issues.map((i) => i.code)).toEqual(['too_large']);
    // Sin costo impreso, el total de la línea ya trae el descuento.
    expect(readPurchaseLine({ sku: 'A', quantity: 10, amount: 9000, discount_percentage: 10 })).toMatchObject({ unit_cost: 900, discount: 0 });
  });

  it('sin costo unitario nadie sabe aún si el total ya trae el descuento: lo dice y guarda las dos lecturas', () => {
    const line = readPurchaseLine({ sku: 'A', quantity: 10, amount: 10000, discount_percentage: 10 });
    expect([line.unit_cost, line.discount, line.issues.map((i) => i.code)]).toEqual([1000, 0, ['discount_unsure']]);
    expect(line.doubt?.other).toMatchObject({ unit_cost: 1000, discount: 1000, discount_percentage: 10, issues: [] });
    expect(line.doubt?.as_read.issues.map((i) => i.code)).toEqual(['discount_in_cost']);
  });

  it('un descuento impreso por unidad se reconoce por el total de la línea; un 100 % que contradice lo impreso es un error', () => {
    const line = (data: Record<string, unknown>) => {
      const read = readPurchaseLine({ sku: 'A', quantity: 10, unit_cost: 1000, ...data });
      return [read.discount, ...read.issues.map((i) => i.code)];
    };
    expect(line({ discount_amount: 100, amount: 9000 })).toEqual([1000]);
    expect(line({ discount_percentage: 100, amount: 9000 })).toEqual([1000]);
    expect(line({ discount_percentage: 100, amount: 8500 })).toEqual([10000, 'invalid', 'line_total_mismatch']);
    expect(line({ discount_percentage: 100, amount: 0 })).toEqual([10000]);
  });

  it('each column has its own cap', () => {
    expect(codes({ sku: 'A', quantity: 1, unit_cost: 99_999_999 })).toEqual([]);
    expect(codes({ sku: 'A', quantity: 1, unit_cost: 120_000_000 })).toEqual(['too_large']);
    expect(codes({ sku: 'A', quantity: 1, amount: 120_000_000 })).toEqual(['too_large']);
    expect(codes({ sku: 'A', quantity: 200, unit_cost: 99_999_999 })).toEqual(['too_large']);
  });

  it('a rate that is not VAT travels only when the invoice names the tax', () => {
    const tax = (tax_rate: unknown, more: Record<string, unknown> = {}, title?: string) => {
      const line = readPurchaseLine({ sku: 'A', quantity: 1, unit_cost: 100, tax_rate, ...more }, { tax_title: title });
      return [line.tax_rate, line.tax_type, ...line.issues.map((i) => i.code)];
    };
    expect(tax(8)).toEqual([null, null, 'tax_rate_unusual']);
    expect(tax(8, {}, 'IVA')).toEqual([null, null, 'tax_rate_unusual']);
    expect(tax('8 % INC')).toEqual([8, 'inc']);
    expect(tax(8, { tax_type: 'Impoconsumo' })).toEqual([8, 'inc']);
    expect(tax(8, {}, 'INC (%)')).toEqual([8, 'inc']);
    expect(tax('IVA 19%')).toEqual([19, null]);
    expect(tax(19)).toEqual([19, null]);
    expect(tax(0)).toEqual([0, null]);
    expect(tax('')).toEqual([null, null]);
    expect(tax('ocho')).toEqual([null, null, 'invalid']);
    // Un título con dos impuestos no dice cuál es: 19 y 5 son tarifas de IVA y 8 conserva su aviso.
    for (const title of ['IVA/INC', 'IVA e INC (%)', 'Impuesto (IVA o INC)']) {
      expect(tax(19, {}, title)).toEqual([19, null]);
      expect(tax(5, {}, title)).toEqual([5, null]);
      expect(tax(8, {}, title)).toEqual([null, null, 'tax_rate_unusual']);
    }
    expect(tax(19, { tax_type: 'IVA/INC' })).toEqual([19, null]);
    expect(tax(19, {}, 'Rete IVA')).toEqual([null, null, 'tax_rate_unusual']);
    // 0 % de otro impuesto no dice que la línea no lleve IVA (P4).
    for (const title of ['ReteICA', 'INC (%)', 'ICUI']) expect(tax(0, {}, title)).toEqual([null, null]);
    expect(tax(0, {}, 'IVA')).toEqual([0, null]);
  });

  it('«0,5» de descuento es 0,5 % o 50 % según lo que diga la factura; si no lo dice, avisa', () => {
    const line = (data: Record<string, unknown>, source = {}) => {
      const read = readPurchaseLine({ sku: 'A', quantity: 10, unit_cost: 1000, discount_percentage: 0.5, ...data }, source);
      return [read.discount, read.discount_percentage, ...read.issues.map((i) => i.code)];
    };
    expect(line({ amount: 9950 })).toEqual([50, 0.5]);
    expect(line({ amount: 5000 })).toEqual([5000, 50]);
    expect(line({}, { discount_sign: 'percent' })).toEqual([50, 0.5]);
    expect(line({}, { page: true })).toEqual([50, 0.5, 'discount_rate_unclear']);
    expect(line({})).toEqual([5000, 50, 'discount_rate_unclear']);
    expect(line({ discount_amount: 50 })).toEqual([50, 0.5]);
  });

  it('«50» de descuento sin signo ni totales se toma como 50 % y avisa; con el signo, el título o el total de la línea, no', () => {
    const line = (data: Record<string, unknown>, source = {}) => {
      const read = readPurchaseLine({ sku: 'A', quantity: 10, unit_cost: 1000, discount_percentage: 50, ...data }, source);
      return [read.discount, ...read.issues.map((i) => i.code)];
    };
    expect(line({}, { discount_title: 'Descuento' })).toEqual([5000, 'discount_percent_assumed']);
    for (const discount_title of ['% Dcto', 'Porcentaje de descuento', 'Dcto. porc.']) expect(line({}, { discount_title })).toEqual([5000]);
    expect(line({}, { discount_sign: 'percent' })).toEqual([5000]);
    expect(line({ amount: 5000 })).toEqual([5000]);
    expect(line({ amount: 9950 })).toEqual([50]);
  });

  it('«$ 50» es dinero; en dinero y sin ningún total, avisa que puede ser por unidad', () => {
    const line = (data: Record<string, unknown>, source = {}) => {
      const read = readPurchaseLine({ sku: 'A', quantity: 10, unit_cost: 1000, ...data }, source);
      return [read.discount, ...read.issues.map((i) => i.code)];
    };
    expect(line({ discount_percentage: '$ 50' })).toEqual([50, 'discount_unit_unclear']);
    expect(line({ discount_percentage: 50 }, { discount_sign: 'money' })).toEqual([50, 'discount_unit_unclear']);
    expect(line({ discount_percentage: '$ 50', amount: 9500 })).toEqual([500]);
    expect(line({ discount_percentage: '$ 50', amount: 9950 })).toEqual([50]);
    expect(line({ discount_amount: 100 })).toEqual([100, 'discount_unit_unclear']);
    expect(line({ discount_amount: 100, amount: 9900 })).toEqual([100]);
    // Una sola unidad, el título «Total descuento», o un valor que por unidad pasaría del costo: no hay duda.
    expect(line({ discount_amount: 100, quantity: 1 })).toEqual([100]);
    expect(line({ discount_amount: 100 }, { discount_amount_title: 'Total descuento' })).toEqual([100]);
    expect(line({ discount_amount: 1500 })).toEqual([1500]);
  });

  it('porcentaje y dinero que no coinciden: avisa; si el porcentaje dice que el dinero es por unidad, se resta por unidad', () => {
    const line = (data: Record<string, unknown>) => {
      const read = readPurchaseLine({ sku: 'A', quantity: 10, unit_cost: 1000, ...data });
      return [read.discount, read.discount_percentage, ...read.issues.map((i) => i.code)];
    };
    expect(line({ discount_percentage: 10, discount_amount: 100 })).toEqual([1000, 10]);
    expect(line({ discount_percentage: 10, discount_amount: 1000 })).toEqual([1000, 10]);
    expect(line({ discount_percentage: 10, discount_amount: 700 })).toEqual([700, 10, 'discount_disagrees']);
    expect(line({ discount_percentage: 33, discount_amount: 3333 })).toEqual([3333, 33]);
    expect(line({ discount_percentage: 10, discount_amount: 700, amount: 9300 })).toEqual([700, 10]);
  });

  it('con centavos, el descuento es la lectura más cercana al total de la línea', () => {
    const line = (data: Record<string, unknown>, source = {}) => readPurchaseLine({ sku: 'A', quantity: 10, unit_cost: 1, ...data }, source).discount;
    expect(line({ discount_percentage: 1, amount: 9 }, { page: true })).toBe(1);
    expect(line({ discount_percentage: 1, amount: 9.9 }, { page: true })).toBe(0.1);
    expect(line({ discount_amount: 0.1, amount: 9 })).toBe(1);
    expect(line({ discount_amount: 0.1, amount: 9.9 })).toBe(0.1);
  });

  it('«Excluido» y «Exento» son tarifa 0; otro texto sigue siendo un error', () => {
    const tax = (tax_rate: unknown) => {
      const line = readPurchaseLine({ sku: 'A', quantity: 1, unit_cost: 100, tax_rate });
      return [line.tax_rate, ...line.issues.map((i) => i.code)];
    };
    for (const none of ['Excluido', 'EXENTO', 'Exenta', 'Excluido de IVA', 'Exento 0 %']) expect(tax(none)).toEqual([0]);
    for (const other of ['Exento 19 %', 'Régimen simple', 'E']) expect(tax(other)).toEqual([null, 'invalid']);
    expect(readPurchaseLine({ sku: 'A', quantity: 1, unit_cost: 100, tax_rate: '8 % Impo consumo' })).toMatchObject({ tax_rate: 8, tax_type: 'inc' });
    expect(readPurchaseLine({ sku: 'A', quantity: 1, unit_cost: 100, tax_rate: '8 % Imp. consumo' })).toMatchObject({ tax_rate: 8, tax_type: 'inc' });
  });

  it('una hoja guarda «100 %» como 1: decide el total de la línea y, si no lo hay, avisa', () => {
    const line = (data: Record<string, unknown>, source = {}) => {
      const read = readPurchaseLine({ sku: 'A', quantity: 10, unit_cost: 1000, discount_percentage: 1, ...data }, { discount_title: '% Dcto', ...source });
      return [read.discount, ...read.issues.map((i) => i.code)];
    };
    expect(line({ amount: 0 })).toEqual([10000]);
    expect(line({ amount: 9900 })).toEqual([100]);
    expect(line({})).toEqual([100, 'discount_rate_unclear']);
    expect(line({}, { page: true })).toEqual([100]);
  });

  it('un guion en el descuento es «sin descuento», y una línea que cuesta 0 no baja de 0', () => {
    const line = (data: Record<string, unknown>) => {
      const read = readPurchaseLine({ sku: 'A', quantity: 10, unit_cost: 1000, ...data });
      return [read.discount, ...read.issues.map((i) => i.code)];
    };
    for (const none of ['-', '—', 'N/A', 'n.a.']) {
      expect(line({ discount_amount: none })).toEqual([0]);
      expect(line({ discount_percentage: none })).toEqual([0]);
    }
    expect(line({ discount_amount: '$ -1.000', amount: 9000 })).toEqual([1000]);
    expect(line({ discount_amount: 'mucho' })).toEqual([0, 'invalid']);
    expect(line({ unit_cost: 0, discount_amount: 500 })).toEqual([0]);
  });

  it('the printed total says whether the costs include the VAT', () => {
    const lines = [{ quantity: 2, unit_cost: 11900, tax_rate: 19 }];
    expect(purchaseTotals(lines, 23800)).toMatchObject({ includes_tax: true, matches: true });
    expect(purchaseTotals(lines, 28322)).toMatchObject({ includes_tax: false, matches: true });
    expect(purchaseTotals(lines, 50000)).toMatchObject({ includes_tax: false, matches: false });
    expect(purchaseTotals(lines, null)).toMatchObject({ includes_tax: false, matches: true });
  });
});

describe('PurchaseOrdersImportTarget · which table it takes', () => {
  const classify = async (rows: string[][], context_hint?: 'purchase_orders') => {
    const registry = new ImportTargetRegistry();
    registry.register(new ProductsImportTargetAdapter({ entity: 'products' } as never, {} as never, {} as never, {} as never));
    registry.register(pure());
    const cascade = new ImportCascadeService(
      new RegistryCascadeTargetCatalog(registry),
      forbidden('classifier (AI)'),
      forbidden('AI quota'),
      undefined,
      undefined,
      {},
    );
    const [table] = new TableNormalizer({ today: '2026-12-25' }).normalize({ table_key: 'ai-p1', locator: 'pág. 1', rows });
    const result = await cascade.classify({
      run_id: 7,
      run_public_id: 'run7',
      revision: 1,
      attempt: 1,
      store_id: 11,
      organization_id: 5,
      user_id: 2,
      ai_disabled: true,
      ...(context_hint ? { context_hint } : {}),
      tables: [{ table_id: 't', source_id: 1, table_key: 'ai-p1', locator: 'pág. 1', format: 'pdf', table }],
    } as never);
    return result.tables[0];
  };
  const invoice = [
    ['Código', 'Descripción', 'Cantidad', 'Valor unitario', 'IVA', 'Total'],
    ['CAM-1', 'Camisa azul', '2', '25000', '19', '50000'],
    ['PAN-1', 'Pantalón', '1', '60000', '19', '60000'],
  ];

  it('from Compras → «Importar» the lines of an invoice are a purchase, without AI', async () => {
    const table = await classify(invoice, 'purchase_orders');
    expect(table.target).toMatchObject({ key: 'purchase_orders' });
    expect(table.movement).toMatchObject({ kind: 'purchase' });
    expect(table.column_map.map((c) => c.field)).toEqual(['sku', 'name', 'quantity', 'unit_cost', 'tax_rate', 'amount']);
  });

  it('without that context a catalogue is never taken for a purchase (D4)', async () => {
    const table = await classify([
      ['SKU', 'Producto', 'Cantidad', 'Costo'],
      ['CAM-1', 'Camisa azul', '2', '25000'],
    ]);
    expect(table.target?.key).not.toBe('purchase_orders');
  });
});

// ─── Postgres ───────────────────────────────────────────────────────────────

const JOB = 'import-apply-u407-l1';
const PERMISSIONS = [
  'store:imports:use',
  'store:imports:revert',
  'store:orders:purchase_orders:create',
  'store:orders:purchase_orders:cancel',
  'store:inventory:suppliers:create',
  'store:inventory:suppliers:update',
];

/** Partial indexes (arbiters of the items merge) live only in the migration SQL. */
const PARTIAL_INDEXES: string[] =
  fs
    .readFileSync(
      path.resolve(__dirname, '../../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql'),
      'utf8',
    )
    .match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? [];

const COLUMNS = ['sku', 'name', 'quantity', 'unit_cost', 'tax_rate', 'amount'];
const TAG = `${process.pid}${Date.now().toString(36)}`;
let sequence = 0;
const uid = (): string => `${TAG}${++sequence}`;
const nit = (): string => String(800_000_000 + ((Date.now() + ++sequence * 7919) % 99_999_999));

interface Shop {
  organization_id: number;
  store_id: number;
  user_id: number;
  location_id: number;
}

/** One table as the reader leaves it: printed header and lines of one page. */
interface Page {
  key?: string;
  header?: Record<string, string>;
  lines: (string | number)[][];
  /** Fields and titles of the columns; without it, {@link COLUMNS}. */
  columns?: readonly (readonly [field: string, header: string])[];
}

describeDestructiveE2E('PurchaseOrdersImportTarget · Revisar, Cargar y Deshacer (Postgres)', () => {
  jest.setTimeout(180_000);

  let prisma: StorePrismaService;
  let registry: ImportTargetRegistry;
  let target: PurchaseOrdersImportTarget;
  let validation: ImportStagingValidationService;
  let staging: ImportStagingService;
  let view: ImportRunViewService;
  let runner: ImportApplyRunner;
  let shop: Shop;
  let other: Shop;
  const events = { emit: jest.fn() };

  const db = () => prisma.withoutScope() as unknown as Prisma.TransactionClient & { $transaction: any };
  const as = <T>(who: Shop, fn: () => Promise<T>, permissions = PERMISSIONS): Promise<T> =>
    RequestContextService.runIsolated(
      { store_id: who.store_id, organization_id: who.organization_id, user_id: who.user_id, is_super_admin: false, is_owner: false, permissions } as RequestContext,
      fn,
    );

  async function createShop(): Promise<Shop> {
    const tag = uid().toLowerCase();
    const organization = await db().organizations.create({
      data: { name: `Org ${tag}`, slug: `org-${tag}`, email: `org-${tag}@harness.test` },
    });
    const organization_id = organization.id;
    const store = await db().stores.create({ data: { organization_id, name: `Tienda ${tag}`, slug: `store-${tag}` } });
    const user = await db().users.create({
      data: { organization_id, username: `u-${tag}`, email: `u-${tag}@harness.test`, first_name: 'Ana', last_name: 'Ruiz', password: 'not-a-real-hash' },
    });
    const location = await db().inventory_locations.create({
      data: { organization_id, store_id: store.id, name: 'Principal', code: `B-${tag}`.slice(0, 20) },
    });
    return { organization_id, store_id: store.id, user_id: user.id, location_id: location.id };
  }

  const supplier = (who: Shop, name: string, tax_id: string | null, state = 'active') =>
    db().suppliers.create({
      data: { organization_id: who.organization_id, store_id: who.store_id, name, code: `C-${uid()}`.slice(0, 40), tax_id, state: state as never },
    });
  const product = (who: Shop, sku: string, name: string) =>
    db().products.create({ data: { store_id: who.store_id, name, slug: `p-${uid()}`, sku, base_price: 1000 } as never });

  /** The files as the analysis leaves them, validated by the real staging. */
  async function review(who: Shop, files: Page[][], permissions = PERMISSIONS) {
    const tenant = { store_id: who.store_id, organization_id: who.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: who.user_id, number: ++sequence, status: 'ready' },
    });
    const tables: bigint[] = [];
    for (const [f, pages] of files.entries()) {
      const source = await db().import_sources.create({
        data: { ...tenant, run_id: run.id, file_name: `factura-${f + 1}.pdf`, sha256: `${f}`.repeat(64), size_bytes: 1, storage_status: 'stored' },
      });
      for (const [p, page] of pages.entries()) {
        const table = await db().import_tables.create({
          data: {
            ...tenant,
            run_id: run.id,
            source_id: source.id,
            table_key: page.key ?? `ai-p${p + 1}`,
            locator: `pág. ${p + 1}`,
            target_key: 'purchase_orders',
            movement: 'purchase',
            status: 'ready',
            column_map: (page.columns ?? COLUMNS.map((field) => [field, field] as const)).map(([field, header], column_index) => ({
              column_index, header, field, decided_by: 'llm',
            })),
            ...(page.header ? { document_header: Object.entries(page.header).map(([key, value]) => ({ key, value })) } : {}),
          },
        });
        tables.push(table.id);
        await db().import_staging_rows.createMany({
          data: page.lines.map((cells, i) => ({
            ...tenant,
            run_id: run.id,
            table_id: table.id,
            row_ref: `${source.id}:p${p + 1}:f${i + 2}`,
            row_number: i + 1,
            raw: { cells: cells.map(String) },
            action: 'create',
            status: 'valid',
          })),
        });
      }
    }
    const fresh = () => db().import_runs.findUniqueOrThrow({ where: { id: run.id } }) as Promise<any>;
    await as(who, async () => {
      for (const id of tables) await validation.revalidateTable(await fresh(), id);
      await new ImportStagingDecisionsService(prisma).settle(await fresh());
    }, permissions);
    const cards = () => db().import_decisions.findMany({ where: { run_id: run.id, status: { not: 'obsolete' } }, orderBy: { id: 'asc' } });
    const rows = () => db().import_staging_rows.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
    const codes = async () => (await rows()).map((r) => [r.status, r.action, ...(r.errors as { code: string }[]).map((e) => e.code)]);
    const answer = async (kind: string, value: string, tableId?: bigint) => {
      const card = (await cards()).find((c) => c.kind === kind && (tableId === undefined || c.table_id === tableId))!;
      await as(who, async () => staging.decide(run.public_id, card.id, { revision: (await fresh()).revision, value }), permissions);
    };
    const load = async (granted = permissions): Promise<ImportApplyJobData> => {
      const current = await fresh();
      await db().import_runs.update({
        where: { id: run.id },
        data: { status: 'queued', apply_job_id: JOB, confirmed_revision: current.revision },
      });
      const job: ImportApplyJobData = {
        run_id: run.id,
        public_id: run.public_id,
        ...tenant,
        user_id: who.user_id,
        roles: [],
        permissions: granted,
        request_id: `import-run-${run.public_id}`,
        kind: 'confirm',
        queued_attempts: 0,
        enqueued_at: new Date().toISOString(),
      };
      await as(who, () => runner.execute(job, JOB), granted);
      return job;
    };
    const items = () => db().import_run_items.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
    const orders = async () => {
      const ids = (await items()).filter((i) => i.entity === 'purchase_orders').map((i) => i.entity_id as number);
      return db().purchase_orders.findMany({
        where: { id: { in: ids } },
        orderBy: { id: 'asc' },
        include: { purchase_order_items: { orderBy: { id: 'asc' } } },
      });
    };
    return { run, tables, fresh, cards, rows, codes, answer, load, items, orders };
  }

  /** «Deshacer», last item first, each in its Serializable transaction. */
  async function undo(who: Shop, runId: number) {
    const found = await db().import_run_items.findMany({ where: { run_id: runId }, orderBy: { id: 'desc' } });
    const out: { entity: string; status: string; reason?: string; message_key?: string; blocked: string[] }[] = [];
    for (const row of found) {
      const item = {
        ...row,
        id: Number(row.id),
        table_id: String(row.table_id),
        applied_at: row.applied_at.toISOString(),
      } as unknown as ImportRunItem;
      const handler = registry.require(row.entity as never) as unknown as ImportTargetHandler;
      const [outcome, activity] = await as<readonly [RevertOutcome, LaterActivity[]]>(who, () =>
        db().$transaction(
          async (tx: Prisma.TransactionClient) => {
            const ctx = { tx, revert_public_id: crypto.randomUUID(), now: new Date() };
            const before = await handler.laterActivity([item], ctx);
            return [(await handler.revert([item], [], ctx))[0], before] as const;
          },
          { isolationLevel: 'Serializable' },
        ),
      );
      if (outcome.status === 'reverted') {
        await db().import_run_items.update({ where: { id: row.id }, data: { revert_status: 'reverted', reverted_at: new Date() } });
      }
      out.push({ entity: row.entity, status: outcome.status, reason: outcome.reason, message_key: outcome.message_key, blocked: activity.map((a) => a.reason) });
    }
    return out;
  }

  /** What an import of purchases must never write, for the whole store. */
  const sideEffects = async (who: Shop) => ({
    movements: await db().inventory_movements.count({ where: { organization_id: who.organization_id } }),
    stock: await db().stock_levels.count({ where: { products: { store_id: who.store_id } } }),
    entries: await db().accounting_entries.count({ where: { organization_id: who.organization_id } }),
    payments: await db().purchase_order_payments.count({ where: { purchase_order: { organization_id: who.organization_id } } }),
    schedules: await db().purchase_order_payment_schedules.count({
      where: { purchase_orders: { organization_id: who.organization_id } },
    }),
  });
  const NOTHING = { movements: 0, stock: 0, entries: 0, payments: 0, schedules: 0 };

  beforeAll(async () => {
    assertDisposableDatabase();
    prisma = new StorePrismaService();
    await (prisma as unknown as { onModuleInit?: () => Promise<void> }).onModuleInit?.();
    for (const sql of PARTIAL_INDEXES) await (db() as any).$executeRawUnsafe(sql);

    const none = {} as never;
    // The writer of the screen; in the `{ tx }` path it uses none of these.
    const writer = new PurchaseOrdersService(
      prisma, none, none, none, none, none, forbidden('audit'), none, none, none, events as never, none, none, none, none,
    );
    registry = new ImportTargetRegistry();
    const suppliers = new SuppliersService(prisma, new OperatingScopeService(prisma as never), new EventEmitter2());
    registry.register(
      new SuppliersImportTarget(
        new SuppliersImportTargetAdapter(new SuppliersBulkImportHandler(prisma, suppliers, new BulkColumnMapperService()), prisma),
      ),
    );
    target = new PurchaseOrdersImportTarget(prisma, writer, registry);
    registry.register(target);

    const repo = new ImportStagingRepository(prisma);
    const access = new ImportRunAccessService(prisma);
    const decisions = new ImportStagingDecisionsService(prisma);
    validation = new ImportStagingValidationService(prisma, repo, registry, decisions);
    view = new ImportRunViewService(prisma, repo, registry, decisions, access, { forStore: async () => ({ ai_plan_enabled: false }) } as never);
    staging = new ImportStagingService(prisma, repo, registry, access, view, validation, decisions);
    runner = new ImportApplyRunner(
      new ImportApplyRepository(),
      new ImportApplyLockService(new FakeRedis() as never),
      registry,
      new PrismaImportApplyTransactions(prisma),
      new FixedPermissions('all'),
      new ManualSignals(),
      new SystemImportApplyClock(),
    );
  });

  beforeEach(async () => {
    events.emit.mockClear();
    shop = await createShop();
    other = await createShop();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  const catalogue = async (who: Shop) => {
    await product(who, 'CAM-1', 'Camisa azul');
    await product(who, 'PAN-1', 'Pantalón negro');
  };

  it('aceptación: 2 PDF y 1 foto → 3 órdenes en Revisar, 3 borradores al cargar sin mover stock; deshacer las anula y la aprobada queda bloqueada', async () => {
    await catalogue(shop);
    const [n1, n2, n3] = [nit(), nit(), nit()];
    const abc = await supplier(shop, 'Distribuidora ABC', n1);
    await supplier(shop, 'Textiles XYZ', n2);
    await supplier(shop, 'Insumos QRS', n3);
    const page = (name: string, tax: string, number: string, lines: Page['lines'], total: string): Page[] => [
      { header: { Proveedor: name, NIT: tax, 'Factura N.º': number, Fecha: '05/12/2026', Total: total }, lines },
    ];
    const w = await review(shop, [
      page('Distribuidora ABC', n1, 'FE-1', [['CAM-1', 'Camisa azul', 2, '25.000', 19, '50.000'], ['PAN-1', 'Pantalón negro', 1, '60.000', 19, '60.000']], '$ 130.900'),
      page('Textiles XYZ', n2, 'FE-2', [['CAM-1', 'Camisa azul', 10, 20000, '', 200000]], '200000'),
      page('Insumos QRS', n3, 'FE-3', [['', 'pantalon negro', 3, 50000, '', 150000]], '150000'),
    ]);

    // Revisar: 3 encabezados con sus líneas y la página de cada fila.
    expect(await w.cards()).toEqual([]);
    expect((await w.fresh()).status).toBe('ready');
    expect(await w.codes()).toEqual([
      ['warning', 'create', 'document_folded'],
      ['warning', 'create', 'document_line'],
      ['warning', 'create', 'tax_unconfirmed'],
      ['warning', 'create', 'product_by_name', 'tax_unconfirmed'],
    ]);
    const tables = await db().import_tables.findMany({ where: { run_id: w.run.id }, orderBy: { id: 'asc' } });
    const headers = tables.map((t) => view.documentHeaderView(t as never)?.fields.map((f) => f.value));
    expect(headers.map((h) => h?.[0])).toEqual(['Distribuidora ABC', 'Textiles XYZ', 'Insumos QRS']);
    expect(tables.map((t) => t.row_count)).toEqual([2, 1, 1]);
    expect((await w.rows()).every((r) => /:p1:f\d+$/.test(r.row_ref))).toBe(true);
    // Lo que responde `GET …/imports/:id` con esas mismas tablas.
    const seen = await as(shop, async () => view.view(await w.fresh()));
    expect(seen.tables.map((t) => [t.target, t.counts.create, t.document_header?.fields[0]?.value])).toEqual([
      ['purchase_orders', 2, 'Distribuidora ABC'],
      ['purchase_orders', 1, 'Textiles XYZ'],
      ['purchase_orders', 1, 'Insumos QRS'],
    ]);
    expect(await sideEffects(shop)).toEqual(NOTHING);

    const job = await w.load();
    expect((await w.fresh()).status).toBe('completed');
    const orders = await w.orders();
    expect(orders).toHaveLength(3);
    expect(orders.every((o) => o.status === 'draft' && o.payment_status === 'unpaid' && o.location_id === shop.location_id)).toBe(true);
    expect(orders[0]).toMatchObject({ supplier_id: abc.id, supplier_invoice_number: 'FE-1', created_by_user_id: shop.user_id });
    expect(orders[0].supplier_invoice_date?.toISOString().slice(0, 10)).toBe('2026-12-05');
    expect(Number(orders[0].subtotal_amount)).toBe(110000);
    expect(Number(orders[0].total_amount)).toBe(130900);
    expect(orders[0].purchase_order_items.map((i) => [i.quantity_ordered, Number(i.unit_cost)])).toEqual([[2, 25000], [1, 60000]]);
    expect(await sideEffects(shop)).toEqual(NOTHING);
    expect(await db().purchase_orders.count({ where: { organization_id: other.organization_id } })).toBe(0);
    expect(events.emit).not.toHaveBeenCalled();
    expect((await w.items()).map((i) => [i.entity, i.action, i.undo_mode])).toEqual(Array(3).fill(['purchase_orders', 'created', 'exact']));

    // Alguien aprueba la segunda antes de deshacer.
    await db().purchase_orders.update({ where: { id: orders[1].id }, data: { status: 'approved' } });
    const outcomes = await undo(shop, job.run_id);
    expect(outcomes.map((o) => [o.status, o.reason, o.message_key])).toEqual([
      ['reverted', undefined, 'imports.revert.purchase_orders.cancelled'],
      ['blocked', 'used_downstream', 'imports.revert.purchase_orders.approved'],
      ['reverted', undefined, 'imports.revert.purchase_orders.cancelled'],
    ]);
    expect(PURCHASE_ORDER_REVERT_MESSAGES['imports.revert.purchase_orders.approved']).toContain('Ya se aprobó');
    const after = await w.orders();
    expect(after.map((o) => o.status)).toEqual(['cancelled', 'approved', 'cancelled']);
    expect(after[0].internal_notes).toBe(`Anulada: Reversión de importación #${w.run.number}`);
    expect(after[1].internal_notes).toBeNull();
    expect(await sideEffects(shop)).toEqual(NOTHING);
  });

  it('un proveedor que no existe va a tarjeta; «Crear» lo crea con la orden y deshacer archiva los dos', async () => {
    await catalogue(shop);
    const tax = nit();
    // El mismo NIT en otra organización no cuenta.
    await supplier(other, 'Ajeno', tax);
    const w = await review(shop, [[{ header: { Proveedor: 'Nuevo SAS', NIT: tax, Factura: 'N-1' }, lines: [['CAM-1', 'Camisa azul', 1, 100, '', 100]] }]]);
    const [card] = await w.cards();
    expect(card).toMatchObject({ kind: 'supplier', status: 'open' });
    expect((card.options as { value: string }[]).map((o) => o.value)).toEqual(['create']);
    expect((await w.codes())[0]).toEqual(expect.arrayContaining(['error', 'supplier_not_found']));

    await w.answer('supplier', 'create');
    expect((await w.codes())[0]).toEqual(expect.arrayContaining(['warning', 'create', 'supplier_will_be_created']));
    expect(await db().suppliers.count({ where: { organization_id: shop.organization_id } })).toBe(0);
    const job = await w.load();
    const created = await db().suppliers.findFirstOrThrow({ where: { organization_id: shop.organization_id } });
    expect(created).toMatchObject({ name: 'Nuevo SAS', tax_id: tax, state: 'active' });
    expect((await w.orders())[0]).toMatchObject({ supplier_id: created.id, status: 'draft' });
    expect((await w.items()).map((i) => i.entity).sort()).toEqual(['purchase_orders', 'suppliers']);

    expect((await undo(shop, job.run_id)).map((o) => [o.entity, o.status])).toEqual([
      ['purchase_orders', 'reverted'],
      ['suppliers', 'reverted'],
    ]);
    expect((await db().suppliers.findUniqueOrThrow({ where: { id: created.id } })).state).toBe('archived');
  });

  it('elegir en la tarjeta un proveedor que ya existe; el mismo nombre con otro NIT nunca se toma solo', async () => {
    await catalogue(shop);
    const same = await supplier(shop, 'Distribuidora ABC', nit());
    const w = await review(shop, [[{ header: { Proveedor: 'Distribuidora ABC', NIT: nit(), Factura: 'F-1' }, lines: [['CAM-1', '', 1, 100, '', '']] }]]);
    expect((await w.cards()).map((c) => c.kind)).toEqual(['supplier']);
    await w.answer('supplier', String(same.id));
    expect((await w.codes())[0][0]).not.toBe('error');
    await w.load();
    expect((await w.orders())[0].supplier_id).toBe(same.id);
  });

  it('sin permiso de crear proveedores, «Crear» no carga la factura', async () => {
    await catalogue(shop);
    const only = PERMISSIONS.filter((p) => !p.includes('suppliers'));
    const w = await review(shop, [[{ header: { Proveedor: 'Nuevo', NIT: nit() }, lines: [['CAM-1', '', 1, 100, '', '']] }]], only);
    await w.answer('supplier', 'create');
    expect((await w.codes())[0]).toEqual(expect.arrayContaining(['error', 'supplier_permission']));
    // Aunque la fila llegue a la carga, el proveedor no se crea.
    await db().import_staging_rows.updateMany({ where: { run_id: w.run.id }, data: { status: 'valid', action: 'create', errors: [] } });
    await w.load();
    expect(await db().suppliers.count({ where: { organization_id: shop.organization_id } })).toBe(0);
    expect(await db().purchase_orders.count({ where: { organization_id: shop.organization_id } })).toBe(0);
  });

  it('un proveedor inactivo no se usa ni se duplica', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'Viejo', tax, 'inactive');
    const w = await review(shop, [[{ header: { Proveedor: 'Viejo', NIT: tax }, lines: [['CAM-1', '', 1, 100, '', '']] }]]);
    expect(await w.cards()).toEqual([]);
    expect((await w.codes())[0]).toEqual(expect.arrayContaining(['error', 'supplier_inactive']));
  });

  it('escribir el proveedor en «Datos del documento» vuelve a validar todas las páginas de la factura', async () => {
    await catalogue(shop);
    const tax = nit();
    const abc = await supplier(shop, 'ABC', tax);
    const w = await review(shop, [
      [
        { header: { 'Factura N.º': 'H-1' }, lines: [['CAM-1', '', 1, 100, '', 100]] },
        { key: 'ai-p2', header: { Total: '160' }, lines: [['PAN-1', '', 1, 60, '', 60]] },
      ],
    ]);
    expect((await w.codes()).map((c) => [c[0], c.includes('supplier_required')])).toEqual([['error', true], ['error', true]]);
    await as(shop, async () =>
      staging.setHeader(w.run.public_id, w.tables[0], { revision: (await w.fresh()).revision, fields: { nit: { value: tax } } }),
    );
    expect(await w.cards()).toEqual([]);
    expect((await w.codes()).map((c) => c[1])).toEqual(['create', 'create']);
    await w.load();
    const [order] = await w.orders();
    expect(order).toMatchObject({ supplier_id: abc.id, supplier_invoice_number: 'H-1' });
    expect(order.purchase_order_items).toHaveLength(2);
  });

  it('un producto que no está va a tarjeta: corregir el SKU la cierra, o la orden carga sin esa línea', async () => {
    await catalogue(shop);
    await product(other, 'OTRO-1', 'De otra tienda');
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const file: Page[] = [{ header: { NIT: tax, Factura: 'P-1' }, lines: [['CAM-1', 'Camisa azul', 1, 100, '', 100], ['OTRO-1', 'Flete', 1, 50, '', 50]] }];

    const fixed = await review(shop, [file]);
    expect((await fixed.cards()).map((c) => [c.kind, (c.suggested as any).details])).toEqual([['purchase_lines', { lines: 1, message: '1 línea no está en tu catálogo' }]]);
    expect(await fixed.codes()).toEqual([
      expect.arrayContaining(['error', 'document_lines_invalid']),
      expect.arrayContaining(['error', 'product_not_found']),
    ]);
    const [, bad] = await fixed.rows();
    await as(shop, async () =>
      staging.editRow(fixed.run.public_id, fixed.tables[0], bad.row_ref, { revision: (await fixed.fresh()).revision, cells: { '0': 'PAN-1' } }),
    );
    expect(await fixed.cards()).toEqual([]);
    expect((await fixed.codes()).map((c) => c[1])).toEqual(['create', 'create']);
    expect((await fixed.fresh()).status).toBe('ready');

    const without = await review(shop, [file]);
    await without.answer('purchase_lines', 'exclude');
    expect((await without.codes()).map((c) => [c[1], c[2]])).toEqual([
      ['create', expect.any(String)],
      ['skip', 'line_left_out'],
    ]);
    await without.load();
    const [order] = await without.orders();
    expect(order.purchase_order_items).toHaveLength(1);
    expect(Number(order.total_amount)).toBe(100);
  });

  it('cargar sin una línea vale para la que se preguntó: si después otra se queda sin producto, vuelve a preguntar', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [
      [{ header: { NIT: tax, Factura: 'P-2', Fecha: '2026-12-01' }, lines: [['CAM-1', '', 1, 100, 0, 100], ['NO-1', '', 1, 50, 0, 50], ['PAN-1', '', 1, 30, 0, 30], ['NO-2', '', 1, 20, 0, 20]] }],
    ]);
    const sku = async (index: number, value: string) => {
      const row = (await w.rows())[index];
      await as(shop, async () => staging.editRow(w.run.public_id, w.tables[0], row.row_ref, { revision: (await w.fresh()).revision, cells: { '0': value } }));
    };
    const state = async () => [(await w.cards()).map((c) => c.status), (await w.codes()).map((c) => c[1])];
    await w.answer('purchase_lines', 'exclude');
    expect(await state()).toEqual([['resolved'], ['create', 'skip', 'create', 'skip']]);
    // Corregir una de las preguntadas no vuelve a preguntar por la otra.
    await sku(3, 'CAM-1');
    expect(await state()).toEqual([['resolved'], ['create', 'skip', 'create', 'create']]);
    await sku(2, 'NO-3');
    expect(await state()).toEqual([['open'], ['error', 'error', 'error', 'error']]);
    await w.answer('purchase_lines', 'exclude');
    expect(await state()).toEqual([['resolved'], ['create', 'skip', 'skip', 'create']]);
    await w.load();
    expect((await w.orders())[0].purchase_order_items).toHaveLength(2);
  });

  it('una factura de 2 páginas es UNA orden con todas sus líneas; una página con error no deja cargar la otra', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const file: Page[] = [
      { key: 'ai-p2', header: { Total: '160' }, lines: [['PAN-1', '', 1, 60, '', 60]] },
      { key: 'ai-p1', header: { NIT: tax, Factura: 'M-1', Fecha: '2026-12-01' }, lines: [['CAM-1', '', 1, 100, '', 100]] },
    ];
    const w = await review(shop, [file]);
    expect(await w.codes()).toEqual([
      ['warning', 'create', 'document_line'],
      ['warning', 'create', 'tax_unconfirmed', 'document_folded'],
    ]);
    await w.load();
    const orders = await w.orders();
    expect(orders).toHaveLength(1);
    expect(orders[0].purchase_order_items).toHaveLength(2);
    expect(Number(orders[0].total_amount)).toBe(160);
    expect(await w.items()).toHaveLength(1);
    expect(await db().purchase_orders.count({ where: { organization_id: shop.organization_id } })).toBe(1);

    file[0].lines[0][2] = 'dos';
    file[1].header!.Factura = 'M-2';
    const broken = await review(shop, [file]);
    expect((await broken.codes()).map((c) => c[0])).toEqual(['error', 'error']);
    const [bad] = await broken.rows();
    await as(shop, async () =>
      staging.editRow(broken.run.public_id, broken.tables[0], bad.row_ref, { revision: (await broken.fresh()).revision, cells: { '2': '2' } }),
    );
    // La otra página se vuelve a validar sola.
    expect((await broken.codes()).map((c) => c[1])).toEqual(['create', 'create']);
  });

  it.each([
    ['dejarla por fuera', null],
    ['moverla a otro módulo', 'suppliers'],
  ])('página 2 con filas que no son de la factura: %s libera la página 1 sin editar nada más', async (_label, target_key) => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [
      [
        { header: { NIT: tax, Factura: 'T-1', Fecha: '2026-12-01' }, lines: [['CAM-1', '', 1, 100, 0, 100]] },
        { lines: [['Nota', 'Ver el anexo', 'n/a', 'x', '', 'x']] },
      ],
    ]);
    expect((await w.codes())[0]).toEqual(['error', 'error', 'document_lines_invalid']);
    await as(shop, async () => staging.moveTable(w.run.public_id, w.tables[1], { revision: (await w.fresh()).revision, target_key }));
    expect((await w.codes())[0]).toEqual(['valid', 'create']);
    if (target_key !== null) return;
    await w.load();
    const [order] = await w.orders();
    expect(order.purchase_order_items).toHaveLength(1);
  });

  it('dejar por fuera la página con el proveedor: la que queda lo dice en Revisar y pregunta', async () => {
    await catalogue(shop);
    await supplier(shop, 'Otro', nit());
    const w = await review(shop, [
      [
        { header: { Proveedor: 'Nuevo SAS', NIT: nit(), Factura: 'Q-1' }, lines: [['CAM-1', '', 1, 100, '', 100]] },
        { lines: [['PAN-1', '', 1, 60, '', 60]] },
      ],
    ]);
    await w.answer('supplier', 'create');
    expect((await w.codes()).map((c) => c[1])).toEqual(['create', 'create']);
    await as(shop, async () => staging.moveTable(w.run.public_id, w.tables[0], { revision: (await w.fresh()).revision, target_key: null }));
    expect((await w.codes())[1]).toEqual(expect.arrayContaining(['error', 'supplier_required']));
    expect((await w.cards()).map((c) => [c.kind, c.status, c.table_id])).toEqual([['supplier', 'open', w.tables[1]]]);
  });

  it('cambiar el número de una página la separa y vuelve a validar las que quedan sueltas', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [
      [
        { header: { NIT: tax, Factura: 'S-1', Fecha: '2026-12-01' }, lines: [['CAM-1', '', 1, 100, 0, 100]] },
        { header: { NIT: tax, Factura: 'S-1' }, lines: [['PAN-1', '', 'dos', 60, '', 60]] },
      ],
    ]);
    expect((await w.codes())[0]).toContain('document_lines_invalid');
    await as(shop, async () =>
      staging.setHeader(w.run.public_id, w.tables[1], { revision: (await w.fresh()).revision, fields: { invoice_number: { value: 'S-2' } } }),
    );
    expect(await w.codes()).toEqual([['valid', 'create'], expect.arrayContaining(['error', 'invalid'])]);
  });

  it('dos proveedores con el mismo número en un PDF son dos órdenes, cada una con el suyo', async () => {
    await catalogue(shop);
    const [n1, n2] = [nit(), nit()];
    const [a, b] = [await supplier(shop, 'ABC', n1), await supplier(shop, 'XYZ', n2)];
    const w = await review(shop, [
      [
        { header: { NIT: n1, Factura: '123' }, lines: [['CAM-1', '', 1, 100, '', 100]] },
        { header: { NIT: n2, Factura: '123' }, lines: [['PAN-1', '', 1, 60, '', 60]] },
      ],
    ]);
    await w.load();
    expect((await w.orders()).map((o) => [o.supplier_id, o.purchase_order_items.length])).toEqual([[a.id, 1], [b.id, 1]]);
  });

  it('corregir el NIT después de elegir proveedor vuelve a preguntar; el nombre solo, no', async () => {
    await catalogue(shop);
    const chosen = await supplier(shop, 'Elegido', nit());
    const w = await review(shop, [[{ header: { Proveedor: 'Nuevo', NIT: nit(), Factura: 'K-1' }, lines: [['CAM-1', '', 1, 100, '', 100]] }]]);
    const setHeader = async (fields: Record<string, { value: string }>) =>
      as(shop, async () => staging.setHeader(w.run.public_id, w.tables[0], { revision: (await w.fresh()).revision, fields }));
    await w.answer('supplier', String(chosen.id));
    await setHeader({ supplier: { value: 'Nuevo S.A.S.' } });
    expect((await w.cards())[0].status).toBe('resolved');
    await setHeader({ nit: { value: nit() } });
    expect((await w.cards())[0]).toMatchObject({ kind: 'supplier', status: 'open' });
    expect((await w.codes())[0]).toEqual(expect.arrayContaining(['error', 'supplier_not_found']));
  });

  it('el NIT de la propia tienda no es el del proveedor: avisa y no ofrece crearla', async () => {
    await catalogue(shop);
    const own = nit();
    await db().stores.update({ where: { id: shop.store_id }, data: { tax_id: own } });
    await supplier(shop, 'Otro', nit());
    const w = await review(shop, [[{ header: { Proveedor: 'Distribuidora', NIT: own, Factura: 'O-1' }, lines: [['CAM-1', '', 1, 100, '', 100]] }]]);
    expect((await w.codes())[0]).toEqual(expect.arrayContaining(['error', 'supplier_not_found', 'nit_is_own']));
    const [card] = await w.cards();
    expect((card.options as { value: string }[]).map((o) => o.value)).not.toContain('create');
  });

  it('una factura que no cuadra dice una sola cosa: la tarjeta del total, que frena la carga hasta responder', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [[{ header: { NIT: tax, Factura: 'I-1', Fecha: '2026-12-01', Total: '90' }, lines: [['CAM-1', '', 1, 100, 0, 100]] }]]);
    expect(await w.codes()).toEqual([['valid', 'create']]);
    const [card, ...rest] = await w.cards();
    expect([card.kind, card.impact, card.status, rest]).toEqual(['document_total', 'high', 'open', []]);
    expect((await w.fresh()).status).toBe('needs_input');
    await w.answer('document_total', (card.options as { value: string }[])[0].value);
    expect((await w.fresh()).status).toBe('ready');
    await w.load();
    expect(Number((await w.orders())[0].total_amount)).toBe(100);
  });

  it.each([
    ['Descuento', '10', '90', 'document_discount', 'descuento general de 10'],
    ['IVA', '19', '119', 'document_total_mismatch', '«IVA» por 19'],
  ])('la factura cobra aparte «%s»: se avisa cuánto es, no se reparte y no hay tarjeta', async (label, amount, total, code, words) => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [
      [{ header: { NIT: tax, Factura: 'I-2', Fecha: '2026-12-01', [label]: amount, Total: total }, lines: [['CAM-1', '', 1, 100, '', 100]] }],
    ]);
    expect(await w.cards()).toEqual([]);
    expect(await w.codes()).toEqual([['warning', 'create', code, 'tax_unconfirmed']]);
    expect(JSON.stringify((await w.rows())[0].errors)).toContain(words);
    await w.load();
    const [order] = await w.orders();
    expect([Number(order.total_amount), Number(order.discount_amount ?? 0)]).toEqual([100, 0]);
  });

  it('con varias bodegas pregunta a cuál llega; una inactiva no se ofrece', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const second = await db().inventory_locations.create({
      data: { organization_id: shop.organization_id, store_id: shop.store_id, name: 'Norte', code: `N-${uid()}`.slice(0, 20) },
    });
    await db().inventory_locations.create({
      data: { organization_id: shop.organization_id, store_id: shop.store_id, name: 'Cerrada', code: `X-${uid()}`.slice(0, 20), is_active: false },
    });
    const w = await review(shop, [[{ header: { NIT: tax, Factura: 'B-1' }, lines: [['CAM-1', '', 1, 100, '', '']] }]]);
    const [card] = await w.cards();
    expect((card.options as { value: string }[]).map((o) => o.value)).toEqual([String(shop.location_id), String(second.id)]);
    // D13: no mueve stock ni contabilidad; la factura espera en error, no la importación.
    expect(card).toMatchObject({ impact: 'low', status: 'open' });
    expect((await w.codes())[0]).toEqual(expect.arrayContaining(['error', 'location_required']));
    // Abren otra bodega con la importación a la vista: la tarjeta la ofrece.
    const third = await db().inventory_locations.create({
      data: { organization_id: shop.organization_id, store_id: shop.store_id, name: 'Sur', code: `S-${uid()}`.slice(0, 20) },
    });
    await as(shop, async () => staging.open(await w.fresh()));
    expect(((await w.cards())[0].options as { value: string }[]).map((o) => o.value)).toContain(String(third.id));
    await w.answer('location', String(second.id));
    expect((await w.codes())[0][1]).toBe('create');
    await w.load();
    expect((await w.orders())[0].location_id).toBe(second.id);
  });

  it('la misma factura dos veces en la importación (PDF y foto) deja UNA orden; en otra importación avisa', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const file: Page[] = [{ header: { NIT: tax, Factura: 'R-1', Fecha: '2026-12-01' }, lines: [['CAM-1', '', 1, 100, 0, 100]] }];
    const w = await review(shop, [file, file]);
    // Revisar ya lo dice en las dos, con el archivo que la repite.
    expect(await w.codes()).toEqual(Array(2).fill(['warning', 'create', 'invoice_repeated_in_run']));
    expect(JSON.stringify((await w.rows())[0].errors)).toContain('factura-2.pdf');
    await w.load();
    expect(await w.orders()).toHaveLength(1);
    expect((await w.rows()).map((r) => r.status)).toEqual([expect.not.stringMatching('error'), 'error']);
    expect(JSON.stringify((await w.rows())[1].errors)).toContain('repetida en la importación');
    // El mismo número escrito de otra forma es la misma factura.
    file[0].header!.Factura = 'r 1';
    const again = await review(shop, [file]);
    expect(await again.codes()).toEqual([['warning', 'create', 'invoice_already_loaded']]);
    // Dejar por fuera una de las dos quita el aviso de la otra.
    file[0].header!.Factura = 'R-2';
    const pair = await review(shop, [file, file]);
    await as(shop, async () => staging.moveTable(pair.run.public_id, pair.tables[1], { revision: (await pair.fresh()).revision, target_key: null }));
    expect((await pair.codes())[0]).toEqual(['valid', 'create']);
  });

  it('una línea que dejó de ser válida después de Revisar no escribe nada', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [[{ header: { NIT: tax, Factura: 'Z-1' }, lines: [['CAM-1', '', 1, 100, '', ''], ['PAN-1', '', 1, 100, '', '']] }]]);
    await db().products.updateMany({ where: { store_id: shop.store_id, sku: 'PAN-1' }, data: { state: 'archived' } });
    await w.load();
    expect(await db().purchase_orders.count({ where: { organization_id: shop.organization_id } })).toBe(0);
    expect((await w.rows()).every((r) => r.status === 'error')).toBe(true);
  });

  it('un producto con variantes pide el SKU de la variante, y con él compra la variante', async () => {
    const base = await product(shop, 'ZAP', 'Zapato');
    const variant = await db().product_variants.create({ data: { product_id: base.id, sku: 'ZAP-40', name: '40' } as never });
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [[{ header: { NIT: tax, Factura: 'V-1' }, lines: [['ZAP', '', 1, 100, '', '']] }]]);
    expect((await w.codes())[0]).toEqual(expect.arrayContaining(['error', 'variant_required']));
    const [row] = await w.rows();
    await as(shop, async () =>
      staging.editRow(w.run.public_id, w.tables[0], row.row_ref, { revision: (await w.fresh()).revision, cells: { '0': 'ZAP-40' } }),
    );
    await w.load();
    expect((await w.orders())[0].purchase_order_items[0]).toMatchObject({ product_id: base.id, product_variant_id: variant.id });
  });

  it.each([
    ['partial', 'unpaid', 'imports.revert.purchase_orders.received'],
    ['draft', 'partial', 'imports.revert.purchase_orders.paid'],
  ])('orden «%s» con pago «%s» → used_downstream, sin tocarla', async (status, payment_status, message) => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [[{ header: { NIT: tax, Factura: 'U-1' }, lines: [['CAM-1', '', 1, 100, '', '']] }]]);
    const job = await w.load();
    const [order] = await w.orders();
    await db().purchase_orders.update({ where: { id: order.id }, data: { status, payment_status } as never });
    expect(await undo(shop, job.run_id)).toEqual([
      expect.objectContaining({ status: 'blocked', reason: 'used_downstream', message_key: message, blocked: ['used_downstream'] }),
    ]);
    expect((await w.orders())[0]).toMatchObject({ status, payment_status, internal_notes: null });
  });

  it('una orden ya anulada desde Compras cuenta como deshecha; desde otra tienda no se toca', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [[{ header: { NIT: tax, Factura: 'C-1' }, lines: [['CAM-1', '', 1, 100, '', '']] }]]);
    const job = await w.load();
    const [order] = await w.orders();
    expect((await undo(other, job.run_id))[0].status).not.toBe('reverted');
    expect((await w.orders())[0].status).toBe('draft');
    await db().purchase_orders.update({ where: { id: order.id }, data: { status: 'cancelled' } });
    expect(await undo(shop, job.run_id)).toEqual([expect.objectContaining({ status: 'reverted', reason: 'already_reverted' })]);
  });

  describe('tienda con flujo de aprobación de compras (P4)', () => {
    const governed = async (tax: string) => {
      await catalogue(shop);
      await supplier(shop, 'ABC', tax);
      await db().stores.update({ where: { id: shop.store_id }, data: { industries: ['administration'] as never } });
      const definition = await db().workflow_definitions.create({
        data: {
          organization_id: shop.organization_id,
          store_id: shop.store_id,
          key: `po-${uid()}`,
          name: 'Aprobar compras',
          status: 'active',
          created_by_user_id: shop.user_id,
        } as never,
      });
      const version = await db().workflow_versions.create({
        data: {
          store_id: shop.store_id,
          definition_id: definition.id,
          version: 1,
          published_by_user_id: shop.user_id,
          schema_version: 'vendix.workflow/v1',
          definition: { governs: { operation: 'purchase_order.approve', min_amount: 0 } },
          definition_hash: 'b'.repeat(64),
        } as never,
      });
      await db().workflow_definitions.update({ where: { id: definition.id }, data: { published_version_id: version.id } as never });
    };
    const gates = () =>
      db().workflow_approval_gates.findMany({
        where: { store_id: shop.store_id },
        select: { operation: true, entity_id: true, status: true, amount: true },
      });

    it.each([
      ['todas las líneas con tarifa', [19, 5], 1, false],
      ['una línea sin tarifa', [19, ''], 0, true],
      ['0 explícito', [19, 0], 1, false],
    ])('%s → %#', async (_label, rates, requests, warned) => {
      const tax = nit();
      await governed(tax);
      const w = await review(shop, [
        [{ header: { NIT: tax, Factura: 'G-1' }, lines: [['CAM-1', '', 1, 100, rates[0], ''], ['PAN-1', '', 1, 100, rates[1], '']] }],
      ]);
      expect((await w.codes())[0].includes('tax_unconfirmed')).toBe(warned);
      await w.load();
      const [order] = await w.orders();
      expect(order.status).toBe('draft');
      expect((await gates()).map((g) => [g.operation, g.entity_id, g.status])).toEqual(
        Array(requests).fill(['purchase_order.approve', order.id, 'pending']),
      );
    });

    it('confirmar el IVA y aprobar deja una sola solicitud, por el total con IVA', async () => {
      const tax = nit();
      await governed(tax);
      const w = await review(shop, [[{ header: { NIT: tax, Factura: 'G-2' }, lines: [['CAM-1', '', 1, 100, '', '']] }]]);
      await w.load();
      const [order] = await w.orders();
      expect(await gates()).toEqual([]);
      const none = {} as never;
      // Compras: the same service, with the audit of the screen.
      const screen = new PurchaseOrdersService(
        prisma, none, none, none, none, none, { log: jest.fn(), logCustom: jest.fn() } as never, none, none, none, events as never, none, none, none, none,
      );
      const approve = () => as(shop, () => screen.approve(order.id));
      await expect(approve()).rejects.toThrow();
      expect(await gates()).toEqual([]);
      await as(shop, () => screen.confirmLineTaxes(order.id, [{ line_id: order.purchase_order_items[0].id, tax_rate: 19 }]));
      await approve().catch(() => undefined);
      expect((await gates()).map((g) => [g.entity_id, g.status, Number(g.amount)])).toEqual([[order.id, 'pending', 119]]);
    });
  });

  it('el aviso de impuestos (`tax_warning`) que devuelva la compra queda en la fila cargada', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const { writer } = target as unknown as { writer: PurchaseOrdersService };
    const w = await review(shop, [[{ header: { NIT: tax, Factura: 'W-1' }, lines: [['CAM-1', '', 1, 100, 19, '']] }]]);
    const real = writer.create.bind(writer);
    const spy = jest.spyOn(writer, 'create').mockImplementation(async (body, options) => ({ ...(await real(body, options)), tax_warning: 'La compra no cambió los impuestos de «Camisa azul»' }) as never);
    try {
      await w.load();
    } finally {
      spy.mockRestore();
    }
    expect((await w.rows())[0].errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'tax_warning', severity: 'warning' })]));
  });

  const DISCOUNTS = [['sku', 'Código'], ['quantity', 'Cantidad'], ['unit_cost', 'Valor unitario'], ['discount_percentage', '% Dcto'], ['tax_rate', 'IVA'], ['amount', 'Total']] as const;

  it('una factura con 10 % de descuento por línea queda por lo facturado, sin aviso', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [
      [
        {
          columns: DISCOUNTS,
          header: { NIT: tax, Factura: 'D-1', Fecha: '2026-12-01', Total: '10.710' },
          lines: [['CAM-1', 10, '1.000', '10 %', 19, '9.000']],
        },
      ],
    ]);
    expect(await w.codes()).toEqual([['valid', 'create']]);
    expect(await w.cards()).toEqual([]);
    await w.load();
    const [order] = await w.orders();
    expect([Number(order.subtotal_amount), Number(order.tax_amount), Number(order.total_amount)]).toEqual([9000, 1710, 10710]);
    const [line] = order.purchase_order_items;
    expect([Number(line.discount_amount), Number(line.discount_percentage)]).toEqual([1000, 10]);
  });

  it('«0,5 %» sigue siendo 0,5 % al pasar por Revisar, donde la celda pierde el signo', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [
      [{ columns: DISCOUNTS, header: { NIT: tax, Factura: 'D-2', Fecha: '2026-12-01' }, lines: [['CAM-1', 10, '1.000', '0,5 %', 0, '']] }],
    ]);
    expect(await w.codes()).toEqual([['valid', 'create']]);
    await w.load();
    const [order] = await w.orders();
    expect([Number(order.purchase_order_items[0].discount_amount), Number(order.total_amount)]).toEqual([50, 9950]);
  });

  it('con descuento e IVA por línea y sin columna de total, la factura cuadra y no frena', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [
      [{ columns: DISCOUNTS.slice(0, 5), header: { NIT: tax, Factura: 'D-3', Fecha: '2026-12-01', Total: '10.710' }, lines: [['CAM-1', 10, '1.000', '10 %', 19]] }],
    ]);
    expect(await w.cards()).toEqual([]);
    expect(await w.codes()).toEqual([['valid', 'create']]);
  });

  it.each([
    ['con el IVA impreso', { Subtotal: '100.000', Descuento: '10.000', IVA: '17.100', Total: '107.100' }],
    ['sin el IVA impreso', { Descuento: '10.000', Total: '107.100' }],
  ])('descuento general en una factura con IVA por línea, %s: dice el descuento y no que falte el IVA', async (_label, figures) => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [[{ header: { NIT: tax, Factura: 'D-4', Fecha: '2026-12-01', ...figures }, lines: [['CAM-1', '', 1, '100.000', 19, '100.000']] }]]);
    expect((await w.codes())[0]).toEqual(['warning', 'create', 'document_discount']);
    const said = JSON.stringify((await w.rows())[0].errors);
    expect(said).toContain('descuento general de 10.000');
    expect(said).toContain('la orden se carga por 119.000, por encima de lo facturado');
    expect(said).not.toContain('IVA');
  });

  it.each([
    ['sin descuento', { Total: '150.000' }, 'document_total_mismatch', 'la factura dice 150.000'],
    ['con descuento general', { Descuento: '10.000', Total: '140.000' }, 'document_discount', 'descuento general de 10.000'],
  ])('cargar sin una línea, %s: dice por cuánto queda la orden y cuánto dice la factura', async (_label, figures, code, words) => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [
      [
        {
          header: { NIT: tax, Factura: 'D-5', Fecha: '2026-12-01', ...figures },
          lines: [['CAM-1', '', 1, '100.000', 0, '100.000'], ['NO-HAY', 'Otra cosa', 1, '50.000', 0, '50.000']],
        },
      ],
    ]);
    await w.answer('purchase_lines', 'exclude');
    expect((await w.codes())[0]).toEqual(['warning', 'create', code]);
    const said = JSON.stringify((await w.rows())[0].errors);
    expect(said).toContain(words);
    expect(said).toContain('Sin la línea que queda fuera, la orden se carga por 100.000');
  });

  it('dejar una línea fuera no cambia que los costos ya traigan el IVA', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [
      [{ header: { NIT: tax, Factura: 'D-6', Fecha: '2026-12-01', Total: '178.500' }, lines: [['CAM-1', '', 1, '119.000', 19, '119.000'], ['NO-HAY', 'Otra', 1, '59.500', 19, '59.500']] }],
    ]);
    await w.answer('purchase_lines', 'exclude');
    expect((await w.codes())[0]).toContain('costs_include_tax');
    await w.load();
    expect(Number((await w.orders())[0].total_amount)).toBe(119000);
  });

  /** One invoice of «ABC» with both products in the catalogue. */
  const invoice = async (pages: (tax: string) => Page[]) => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    return review(shop, [pages(tax)]);
  };
  const said = async (w: Awaited<ReturnType<typeof review>>) => JSON.stringify((await w.rows()).map((r) => r.errors));
  const CAM = (cost: string, tax: number | string = 0) => ['CAM-1', '', 1, cost, tax, cost];
  const PAN = (cost: string) => ['PAN-1', '', 1, cost, 0, cost];

  describe('el aviso del total calla solo si la tarjeta del documento está abierta para esas páginas', () => {
    const first = (tax: string) => ({ NIT: tax, Factura: 'T-1', Fecha: '2026-12-01' });
    it.each<[string, (tax: string) => Page[], number, string, string]>([
      [
        'original y copia de 2 páginas, total en la última',
        (tax) => [0, 1].flatMap(() => [{ header: first(tax), lines: [CAM('50.000')] }, { header: { Total: '150.000' }, lines: [PAN('100.000')] }]),
        2, '150.000', '300.000',
      ],
      [
        'la copia se leyó con otro nombre',
        (tax) => [
          { header: first(tax), lines: [['', 'Camisa azul', 1, '50.000', 0, '50.000']] },
          { header: { Total: '150.000' }, lines: [['', 'Pantalón negro', 1, '100.000', 0, '100.000']] },
          { header: first(tax), lines: [['CAM-1', 'Camisa azull', 1, '50.000', 0, '50.000']] },
          { header: { Total: '150.000' }, lines: [['PAN-1', 'Pantalon negr', 1, '100.000', 0, '100.000']] },
        ],
        0, '150.000', '300.000',
      ],
      [
        'original y copia de 3 páginas',
        (tax) => [0, 1].flatMap(() => [
          { header: first(tax), lines: [CAM('50.000')] },
          { lines: [PAN('100.000')] },
          { header: { Total: '160.000' }, lines: [CAM('10.000')] },
        ]),
        3, '160.000', '320.000',
      ],
      [
        'dos facturas del mismo NIT, solo la primera con número',
        (tax) => [
          { header: first(tax), lines: [CAM('50.000')] },
          { header: { Total: '80.000' }, lines: [PAN('30.000')] },
          { header: { NIT: tax, Total: '150.000' }, lines: [PAN('150.000')] },
        ],
        0, '150.000', '230.000',
      ],
    ])('%s: sin tarjeta, avisa', async (_label, pages, questions, printed, sum) => {
      const w = await invoice(pages);
      expect((await w.cards()).map((c) => c.kind)).toEqual(Array(questions).fill('relation'));
      for (const card of await w.cards()) await w.answer('relation', 'all', card.table_id!);
      expect((await w.cards()).filter((c) => c.kind === 'document_total')).toEqual([]);
      expect((await w.codes())[0]).toContain('document_total_mismatch');
      expect(await said(w)).toContain(`El total impreso (${printed}) no coincide con la suma de las líneas (${sum})`);
    });

    it('de 2 páginas: elegir la original y su última página deja la orden por la factura, sin aviso', async () => {
      const w = await invoice((tax) => [0, 1].flatMap(() => [{ header: first(tax), lines: [CAM('50.000')] }, { header: { Total: '150.000' }, lines: [PAN('100.000')] }]));
      for (const card of await w.cards()) await w.answer('relation', `keep:${card.table_id}`, card.table_id!);
      expect((await w.cards()).filter((c) => c.kind !== 'relation')).toEqual([]);
      expect(await said(w)).not.toContain('document_total_mismatch');
      await w.load();
      expect(Number((await w.orders())[0].total_amount)).toBe(150000);
    });

    it('original y copia a las que les falta lo mismo: dos tarjetas iguales no callan que la orden suma las dos', async () => {
      const w = await invoice((tax) => [0, 1].flatMap(() => [{ header: first(tax), lines: [CAM('50.000')] }, { header: { Total: '160.000' }, lines: [PAN('100.000')] }]));
      for (const card of (await w.cards()).filter((c) => c.kind === 'relation')) await w.answer('relation', 'all', card.table_id!);
      expect(await said(w)).toContain('El total impreso (160.000) no coincide con la suma de las líneas (300.000)');
    });

    it('una factura de 2 páginas que no cuadra: solo la tarjeta; al corregirla y dañarla, uno solo de los dos', async () => {
      const w = await invoice((tax) => [{ header: first(tax), lines: [CAM('50.000')] }, { header: { Total: '160.000' }, lines: [PAN('100.000')] }]);
      const cost = async (value: string) => {
        const row = (await w.rows())[1];
        await as(shop, async () => staging.editRow(w.run.public_id, w.tables[1], row.row_ref, { revision: (await w.fresh()).revision, cells: { '3': value, '5': value } }));
      };
      const kinds = async () => (await w.cards()).filter((c) => c.status === 'open').map((c) => c.kind);
      expect([await kinds(), (await said(w)).includes('document_total_mismatch')]).toEqual([['document_total'], false]);
      await cost('110.000');
      expect([await kinds(), (await said(w)).includes('document_total_mismatch')]).toEqual([[], false]);
      await cost('90.000');
      expect([await kinds(), (await said(w)).includes('document_total_mismatch')]).toEqual([['document_total'], false]);
    });

    it('la copia de una factura larga se pregunta, no se manda a dividir', async () => {
      const lines = Array.from({ length: 200 }, (_, i) => ['CAM-1', '', i + 1, 100, 0, (i + 1) * 100]);
      const w = await invoice((tax) => [{ header: first(tax), lines }, { header: first(tax), lines }]);
      expect((await w.cards()).map((c) => c.kind)).toEqual(['relation']);
      await w.answer('relation', `keep:${w.tables[0]}`);
      expect(await said(w)).not.toContain('too_many_lines');
    });
  });

  it.each([
    ['flete', { IVA: '19.000', Flete: '5.000', Total: '124.000' }, '«Flete» por 5.000'],
    ['retención en la fuente', { IVA: '19.000', 'Retención en la fuente': '2.500', Total: '116.500' }, '«Retención en la fuente» por 2.500'],
    ['reteICA', { IVA: '19.000', ReteICA: '966', Total: '118.034' }, '«ReteICA» por 966'],
  ])('IVA en cada línea y %s aparte: dice solo eso, no que falten impuestos', async (_label, figures, words) => {
    const w = await invoice((tax) => [{ header: { NIT: tax, Factura: 'T-2', Fecha: '2026-12-01', ...figures }, lines: [CAM('100.000', 19)] }]);
    expect(await w.cards()).toEqual([]);
    expect(await w.codes()).toEqual([['warning', 'create', 'document_total_mismatch']]);
    expect(await said(w)).toContain(words);
    expect(await said(w)).not.toContain('impuestos');
  });

  it.each<[string, Record<string, string>, string[][], number | string, string, string]>([
    ['con el total en el encabezado', { Total: '90.000' }, [['Subtotal', '100.000'], ['Descuento', '10.000'], ['Total', '90.000']], '', '10.000', '100.000'],
    ['sin total en el encabezado', {}, [['Subtotal', '100.000'], ['Descuento', '10.000'], ['Total', '90.000']], '', '10.000', '100.000'],
    ['con IVA solo en el cuadro', { Total: '105.000' }, [['Subtotal', '100.000'], ['Descuento', '5.000'], ['IVA', '10.000'], ['Total', '105.000']], '', '5.000', '100.000'],
    ['con IVA en cada línea', { Total: '107.100' }, [['Subtotal', '100.000'], ['Descuento', '10.000'], ['IVA', '17.100'], ['Total', '107.100']], 19, '10.000', '119.000'],
  ])('el descuento general impreso en el cuadro de totales se avisa, %s', async (_label, figures, box, rate, discount, order) => {
    const w = await invoice((tax) => [
      { header: { NIT: tax, Factura: 'T-3', Fecha: '2026-12-01', ...figures }, lines: [CAM('100.000', rate)] },
      { key: 'ai-p1-t2', lines: box.map(([label, value]) => ['', label, '', '', '', value]) },
    ]);
    expect(await w.cards()).toEqual([]);
    expect((await w.codes())[0]).toEqual(['warning', 'create', 'document_discount', ...(rate === '' ? ['tax_unconfirmed'] : [])]);
    expect((await w.codes()).slice(1)).toEqual(box.map(() => ['warning', 'skip', 'tax_table_aside']));
    expect(await said(w)).toContain(`descuento general de ${discount}`);
    expect(await said(w)).toContain(`la orden se carga por ${order}, por encima de lo facturado`);
  });

  it('el IVA que solo está en el cuadro se dice cuánto es', async () => {
    const w = await invoice((tax) => [
      { header: { NIT: tax, Factura: 'T-4', Fecha: '2026-12-01' }, lines: [CAM('100.000', '')] },
      { key: 'ai-p1-t2', lines: [['', 'IVA 19 %', '', '', '', '19.000'], ['', 'Total', '', '', '', '119.000']] },
    ]);
    expect((await w.codes())[0]).toEqual(['warning', 'create', 'document_total_mismatch', 'tax_unconfirmed']);
    expect(await said(w)).toContain('por 19.000');
  });

  const NO_COST = [['sku', 'Código'], ['quantity', 'Cantidad'], ['discount_percentage', '% Dcto'], ['tax_rate', 'IVA %'], ['amount', 'Subtotal']] as const;
  it.each<[string, string | null, number, string, number, string[]]>([
    ['el total resta el descuento', '9.000', 0, '10.000', 9000, []],
    ['el total resta el descuento y suma el IVA', '10.710', 19, '10.000', 10710, []],
    ['la línea ya lo traía', '9.000', 0, '9.000', 9000, ['discount_in_cost']],
    ['la factura no trae total', null, 0, '10.000', 10000, ['discount_unsure']],
  ])('sin costo unitario, %s', async (_label, total, rate, amount, order, codes) => {
    const w = await invoice((tax) => [
      { columns: NO_COST, header: { NIT: tax, Factura: 'T-5', Fecha: '2026-12-01', ...(total ? { Total: total } : {}) }, lines: [['CAM-1', 10, '10 %', rate, amount]] },
    ]);
    expect(await w.cards()).toEqual([]);
    expect((await w.codes())[0].slice(2)).toEqual(codes);
    await w.load();
    expect(Number((await w.orders())[0].total_amount)).toBe(order);
  });

  it('un costo que ya traía el descuento, con un flete aparte: no se resta otra vez', async () => {
    const w = await invoice((tax) => [
      { columns: DISCOUNTS, header: { NIT: tax, Factura: 'T-6', Fecha: '2026-12-01', Flete: '500', Total: '9.500' }, lines: [['CAM-1', 10, '900', '10 %', 0, '9.000']] },
    ]);
    expect((await w.codes())[0].slice(2)).toEqual(['discount_in_cost', 'document_total_mismatch']);
    await w.load();
    expect(Number((await w.orders())[0].total_amount)).toBe(9000);
  });

  it.each([['al 0 %', 0], ['sin tarifa', '']])('dejar fuera la única línea gravada, con costos que traían el IVA: la que queda, %s, sí carga', async (_label, rate) => {
    const w = await invoice((tax) => [
      { header: { NIT: tax, Factura: 'T-7', Fecha: '2026-12-01', Total: '219.000' }, lines: [CAM('100.000', rate), ['NO-HAY', 'Otra', 1, '119.000', 19, '119.000']] },
    ]);
    await w.answer('purchase_lines', 'exclude');
    expect(await said(w)).toContain('la orden se carga por 100.000');
    expect(await said(w)).not.toContain('costs_include_tax');
    await w.load();
    const orders = await w.orders();
    expect(orders.map((o) => Number(o.total_amount))).toEqual([100000]);
  });

  describe('«Total» antes del IVA y «Total a pagar» en el encabezado', () => {
    const load = async (figures: Record<string, string>, cost = '100.000', columns?: Page['columns']) => {
      const w = await invoice((tax) => [{ ...(columns ? { columns } : {}), header: { NIT: tax, Factura: 'T-20', Fecha: '2026-12-01', ...figures }, lines: [CAM(cost, 19)] }]);
      expect((await w.cards()).map((c) => c.kind)).toEqual([]);
      const codes = (await w.codes())[0].slice(2);
      const words = await said(w);
      await w.load();
      const [order] = await w.orders();
      return { codes, words, total: Number(order.total_amount), included: order.prices_include_tax };
    };

    it.each<[string, Record<string, string>, string[]]>([
      ['en ese orden', { Total: '100.000', IVA: '19.000', 'Total a pagar': '119.000' }, []],
      ['al revés', { 'Total a pagar': '119.000', IVA: '19.000', Total: '100.000' }, []],
      ['con otro nombre', { 'Valor total': '100.000', IVA: '19.000', 'Neto a pagar': '119.000' }, []],
      ['con retención', { Total: '100.000', IVA: '19.000', 'Retención en la fuente': '2.500', 'Total a pagar': '116.500' }, ['document_total_mismatch']],
      ['con el total ya con IVA y retención', { Total: '119.000', IVA: '19.000', 'Retención en la fuente': '2.500', 'Total a pagar': '116.500' }, []],
    ])('%s: la orden queda por 119.000 y no dice que el costo ya trae el IVA', async (_label, figures, codes) => {
      expect(await load(figures)).toMatchObject({ codes, total: 119000, included: false });
    });

    it('unos costos que sí traen el IVA siguen igual', async () => {
      expect(await load({ Total: '119.000', IVA: '19.000', 'Total a pagar': '119.000' }, '119.000')).toMatchObject({ codes: ['costs_include_tax'], total: 119000, included: true });
    });

    it('el total que escribe la persona manda sobre los impresos', async () => {
      const w = await invoice((tax) => [{ header: { NIT: tax, Factura: 'T-21', Fecha: '2026-12-01', Total: '119.000', 'Total a pagar': '119.000' }, lines: [CAM('100.000', 19)] }]);
      await as(shop, async () => staging.setHeader(w.run.public_id, w.tables[0], { revision: (await w.fresh()).revision, fields: { total: { value: '100.000' } } }));
      expect((await w.codes())[0]).toContain('costs_include_tax');
    });

    it('un descuento general que vale justo lo mismo que el IVA no lo vuelve incluido', async () => {
      const { codes, words, total } = await load({ Descuento: '19.000', IVA: '19.000', Total: '100.000' });
      expect([codes, total]).toEqual([['document_discount'], 119000]);
      expect(words).toContain('descuento general de 19.000');
    });

    it('unos costos con el INC incluido nombran el INC', async () => {
      const w = await invoice((tax) => [{ header: { NIT: tax, Factura: 'T-22', Fecha: '2026-12-01', Total: '108' }, lines: [CAM('108', '8 % INC')] }]);
      expect(await said(w)).toContain('Los costos de la factura ya incluyen el INC');
    });
  });

  const MONEY_OFF = [['sku', 'Código'], ['quantity', 'Cantidad'], ['unit_cost', 'Valor unitario'], ['discount_percentage', 'Descuento'], ['tax_rate', 'IVA']] as const;
  it.each<[string, string | number, string | number, string | null, number, string[]]>([
    ['«19» al lado de un IVA de «19 %»', 19, '19 %', null, 963.9, ['discount_percent_assumed']],
    ['«19 %» en su propia celda', '19 %', '19 %', null, 963.9, []],
    ['«$ 50» es dinero', '$ 50', 0, null, 950, []],
    ['«$ 50» con el total que lo confirma', '$ 50', 0, '950', 950, []],
  ])('el signo del descuento es el de su celda: %s', async (_label, discount, rate, total, order, codes) => {
    const w = await invoice((tax) => [
      { columns: MONEY_OFF, header: { NIT: tax, Factura: 'T-23', Fecha: '2026-12-01', ...(total ? { Total: total } : {}) }, lines: [['CAM-1', 1, '1.000', discount, rate]] },
    ]);
    expect((await w.codes())[0].slice(2)).toEqual(codes);
    await w.load();
    expect(Number((await w.orders())[0].total_amount)).toBe(order);
  });

  it.each<[string, string | null, string[]]>([
    ['sin totales avisa', null, ['discount_unit_unclear']],
    ['el total de la factura lo confirma', '49.500', []],
  ])('un descuento en dinero de 500 en 10 × 5.000, %s', async (_label, total, codes) => {
    const columns = [['sku', 'Código'], ['quantity', 'Cantidad'], ['unit_cost', 'Valor unitario'], ['discount_amount', 'Vr Dcto'], ['tax_rate', 'IVA']] as const;
    const w = await invoice((tax) => [{ columns, header: { NIT: tax, Factura: 'T-24', Fecha: '2026-12-01', ...(total ? { Total: total } : {}) }, lines: [['CAM-1', 10, '5.000', '500', 0]] }]);
    expect((await w.codes())[0].slice(2)).toEqual(codes);
    if (codes.length > 0) expect(await said(w)).toContain('revisa que no sean 5.000');
    await w.load();
    expect(Number((await w.orders())[0].total_amount)).toBe(49500);
  });

  it.each(['Excluido', 'Exento'])('un IVA «%s» carga al 0 %% y no queda por confirmar', async (rate) => {
    const w = await invoice((tax) => [{ header: { NIT: tax, Factura: 'T-25', Fecha: '2026-12-01', Total: '100.000' }, lines: [CAM('100.000', rate)] }]);
    expect(await w.codes()).toEqual([['valid', 'create']]);
    await w.load();
    const [order] = await w.orders();
    expect([Number(order.total_amount), Number(order.purchase_order_items[0].tax_rate)]).toEqual([100000, 0]);
  });

  it.each<[string, string, Record<string, string>, string[]]>([
    ['avisa', 'Total', {}, ['line_tax_unclear']],
    ['el título dice que es antes de IVA', 'Subtotal', {}, []],
    ['la factura trae su total', 'Total', { Total: '14.161' }, []],
    ['la factura trae ese IVA', 'Total', { IVA: '2.261' }, []],
  ])('un total de línea con IVA 19 y sin costo unitario, %s', async (_label, title, figures, codes) => {
    const columns = [['sku', 'Código'], ['quantity', 'Cantidad'], ['tax_rate', 'IVA'], ['amount', title]] as const;
    const w = await invoice((tax) => [{ columns, header: { NIT: tax, Factura: 'T-26', Fecha: '2026-12-01', ...figures }, lines: [['CAM-1', 10, 19, '11.900']] }]);
    expect((await w.codes())[0].slice(2)).toEqual(codes);
  });

  it('dos páginas con las mismas líneas y otro total se preguntan, aunque el total mal leído cuadre con la suma (u5-50)', async () => {
    const page = (Total: string) => (tax: string): Page => ({ header: { NIT: tax, Factura: 'T-27', Fecha: '2026-12-01', Total }, lines: [CAM('100')] });
    const w = await invoice((tax) => [page('100')(tax), page('200')(tax)]);
    expect((await w.cards()).map((c) => [c.kind, c.status])).toEqual([['relation', 'open']]);
    expect(await w.codes()).toEqual(Array(2).fill(['error', 'error', 'pages_repeated']));
    await w.answer('relation', 'all');
    await w.load();
    expect(Number((await w.orders())[0].total_amount)).toBe(200);
  });

  describe('el cotejo del total (u5-50)', () => {
    const head = (tax: string, more: Record<string, string> = {}) => ({ NIT: tax, Factura: 'U-1', Fecha: '2026-12-01', ...more });
    const kinds = async (w: Awaited<ReturnType<typeof review>>) => (await w.cards()).map((c) => c.kind);
    const count = () => db().purchase_orders.count({ where: { organization_id: shop.organization_id } });

    it.each<[string, readonly (readonly [string, string])[], (string | number)[], string | null, number, string[]]>([
      ['el costo ya trae el descuento, sin total', DISCOUNTS, ['CAM-1', 10, '900', '10 %', 0, '9.000'], null, 9000, ['discount_unsure']],
      ['lo mismo sin costo unitario', NO_COST, ['CAM-1', 10, '10 %', 0, '9.000'], null, 9000, ['discount_unsure']],
      ['el total de la factura dice que ya lo traía', DISCOUNTS, ['CAM-1', 10, '900', '10 %', 0, '9.000'], '9.000', 9000, ['discount_in_cost']],
      ['el total de la factura dice que falta restarlo', DISCOUNTS, ['CAM-1', 10, '1.000', '10 %', 0, '10.000'], '9.000', 9000, ['line_total_mismatch']],
      ['el total de la línea ya lo resta', DISCOUNTS, ['CAM-1', 10, '1.000', '10 %', 0, '9.000'], '9.000', 9000, []],
      ['el total de la línea ya lo resta, sin total de la factura', DISCOUNTS, ['CAM-1', 10, '1.000', '10 %', 0, '9.000'], null, 9000, []],
    ])('10 unidades con 10 %%: %s', async (_label, columns, cells, total, order, codes) => {
      const w = await invoice((tax) => [{ columns, header: head(tax, total ? { Total: total } : {}), lines: [cells] }]);
      expect((await w.codes())[0].slice(2)).toEqual(codes);
      if (codes.includes('discount_unsure')) expect(await said(w)).toContain('ya trae el descuento de');
      expect(await kinds(w)).toEqual([]);
      await w.load();
      expect((await w.orders()).map((o) => Number(o.total_amount))).toEqual([order]);
    });

    it.each<[string, string[]]>([['11.710', ['document_total']], ['10.710', []]])('descuento e IVA por línea con total %s', async (Total, cards) => {
      const w = await invoice((tax) => [{ columns: DISCOUNTS.slice(0, 5), header: head(tax, { Total }), lines: [['CAM-1', 10, '1.000', '10 %', 19]] }]);
      expect(await kinds(w)).toEqual(cards);
    });

    it.each<[string, string[]]>([['160.650', []], ['161.650', ['document_total']]])('IVA por línea, descuento general de 15.000 y total %s', async (Total, cards) => {
      const w = await invoice((tax) => [{ header: head(tax, { Descuento: '15.000', Total }), lines: [CAM('150.000', 19)] }]);
      expect(await kinds(w)).toEqual(cards);
      if (cards.length === 0) expect((await w.codes())[0]).toEqual(['warning', 'create', 'document_discount']);
      else expect((await w.fresh()).status).toBe('needs_input');
    });

    it.each<[string, string, string]>([
      ['la copia se leyó mal', '100', '110'],
      ['el original se leyó mal', '110', '100'],
    ])('original y copia con totales distintos, %s: un solo mensaje, que nombra la copia', async (_label, first, second) => {
      const w = await invoice((tax) => [first, second].map((Total) => ({ header: head(tax, { Total }), lines: [CAM('100')] })));
      expect(await kinds(w)).toEqual(['relation']);
      expect(JSON.stringify((await w.cards())[0].suggested)).toContain('¿son el original y su copia?');
      expect(await w.codes()).toEqual(Array(2).fill(['error', 'error', 'pages_repeated']));
      expect((await w.fresh()).status).toBe('needs_input');
      await w.load();
      expect(await count()).toBe(0);
    });

    it('la respuesta no afloja el freno: la página mal leída que se elige abre la tarjeta del total', async () => {
      const w = await invoice((tax) => ['100', '110'].map((Total) => ({ header: head(tax, { Total }), lines: [CAM('100')] })));
      await w.answer('relation', `keep:${w.tables[1]}`);
      expect((await w.cards()).map((c) => [c.kind, c.status])).toEqual([['relation', 'resolved'], ['document_total', 'open']]);
      expect(await said(w)).not.toContain('document_total_mismatch');
      await w.answer('relation', `keep:${w.tables[0]}`);
      expect(await kinds(w)).toEqual(['relation']);
      await w.answer('relation', 'all');
      // «No son copias»: un solo mensaje, la tarjeta de la página que no cuadra.
      expect((await w.cards()).map((c) => [c.kind, c.status])).toEqual([['relation', 'resolved'], ['document_total', 'open']]);
      expect(await said(w)).not.toContain('document_total_mismatch');
    });

    it('«No son copias» y solo una página imprime el total: un solo mensaje, la tarjeta', async () => {
      const w = await invoice((tax) => [{ header: head(tax, { Total: '100' }), lines: [CAM('100')] }, { header: head(tax), lines: [CAM('100')] }]);
      await w.answer('relation', 'all');
      expect([(await kinds(w)).includes('document_total'), (await said(w)).includes('document_total_mismatch')]).toEqual([true, false]);
      expect(await said(w)).not.toContain('varias facturas');
    });

    it.each<[string, (string | number)[], Record<string, string>]>([
      ['redondeado a la decena', ['CAM-1', 1, '12.350', '5', 19], { Subtotal: '12.350', Descuento: '620', IVA: '2.229', Total: '13.959' }],
      ['«33 %» redondeado', ['CAM-1', 1, '1.000', '33', 19], { Descuento: '333', IVA: '126,73', Total: '793,73' }],
      ['con uno general en la misma cifra', ['CAM-1', 10, '1.000', '10', 19], { Descuento: '1.500', IVA: '1.710', Total: '10.210' }],
      ['otro 10 % general', ['CAM-1', 10, '1.000', '10', 19], { Descuento: '10 %', Total: '9.639' }],
    ])('una factura correcta con el descuento %s no abre la tarjeta del total', async (label, cells, figures) => {
      const w = await invoice((tax) => [{ columns: DISCOUNTS.slice(0, 5), header: head(tax, figures), lines: [cells] }]);
      expect(await kinds(w)).toEqual([]);
      // La orden no lleva el general: dice cuánto es.
      if (label.includes('general')) expect(await said(w)).toContain(`descuento general de ${label.startsWith('otro') ? '900' : '500'} `);
      expect((await w.fresh()).status).toBe('ready');
    });

    const TITLES = ['Código', 'Cantidad', 'Valor unitario'];
    /** The columns as the classifier maps them. */
    const mapped = async (titles: string[], cells: (string | number)[], total: string) => {
      const all = [...TITLES, ...titles];
      const columns = autoMapColumns(all.map((title, i) => ({ ref: String(i), column_index: i, header: title, field: null, decided_by: 'user' })), pure().fields)
        .map((c) => [c.field as string, c.header] as const);
      return invoice((tax) => [{ columns, header: head(tax, { Total: total }), lines: [['CAM-1', 1, '1.000', ...cells]] }]);
    };
    it.each<[string[], (string | number)[], string | null]>([
      [['IVA', 'Impoconsumo'], [19, 0], null],
      [['Impoconsumo', 'IVA'], [0, 19], null],
      [['INC', 'IVA'], ['', 19], null],
      [['IVA', 'INC'], [19, 0], null],
      [['IVA', 'Impoconsumo'], [19, '500'], '«500» en «Impoconsumo»'],
      [['Impoconsumo', 'IVA'], ['500', 19], '«500» en «Impoconsumo»'],
    ])('columnas %j con %j: la línea lleva su IVA', async (titles, cells, left) => {
      const w = await mapped(titles, cells, '1.190');
      expect(await kinds(w)).toEqual([]);
      const codes = (await w.codes())[0];
      expect(codes).not.toContain('tax_unconfirmed');
      expect(codes.includes('tax_left_out')).toBe(left !== null);
      if (left) expect(await said(w)).toContain(left);
      await w.load();
      expect((await w.orders()).map((o) => Number(o.total_amount))).toEqual([1190]);
    });

    it.each<[string[], string[], string[]]>([
      [['Valor IVA', 'Impoconsumo'], ['190', '80'], ['«80» en «Impoconsumo»']],
      [['Vr. IVA', 'Impoconsumo'], ['19.000', '8.000'], ['en «Impoconsumo»']],
      [['Impuestos', 'Impoconsumo'], ['19.000', '8.000'], ['en «Impoconsumo»']],
      [['Valor IVA', 'INC'], ['190', '8'], ['«8» en «INC»']],
      [['IVA 19%', 'INC'], ['190', '8'], ['«8» en «INC»']],
      [['Impoconsumo'], ['8.000'], ['en «Impoconsumo» y no es una tarifa']],
      [['Impoconsumo'], ['80'], ['«80» en «Impoconsumo» y no es una tarifa']],
    ])('columnas %j con %j: la factura carga sin impuesto y dice lo que falta', async (titles, cells, left) => {
      const all = [...TITLES, ...titles];
      const columns = autoMapColumns(all.map((title, i) => ({ ref: String(i), column_index: i, header: title, field: null, decided_by: 'user' })), pure().fields)
        .map((c) => [c.field as string, c.header] as const);
      const w = await invoice((tax) => [{ columns, header: head(tax), lines: [['CAM-1', 1, '1.000', ...cells]] }]);
      expect((await w.codes())[0]).toEqual(['warning', 'create', 'tax_left_out', 'tax_unconfirmed']);
      for (const words of left) expect(await said(w)).toContain(words);
      await w.load();
      const [order] = await w.orders();
      expect(Number(order.total_amount)).toBe(1000);
      expect(await db().purchase_order_item_taxes.count({ where: { purchase_order_item_id: order.purchase_order_items[0].id } })).toBe(0);
    });

    it('«INC %» y «Valor INC»: solo avisa la línea que no lleva su INC', async () => {
      const columns = [['sku', 'Código'], ['quantity', 'Cantidad'], ['unit_cost', 'Valor unitario'], ['tax_rate', 'INC %'], ['', 'Valor INC']] as const;
      const w = await invoice((tax) => [{ columns, header: head(tax), lines: [['CAM-1', 1, '1.000', '8', '80'], ['PAN-1', 1, '500', '', '40']] }]);
      expect((await w.codes()).map((c) => c.includes('tax_left_out'))).toEqual([false, true]);
      expect(await said(w)).toContain('«40» en «Valor INC»');
      await w.load();
      expect((await w.orders()).map((o) => Number(o.total_amount))).toEqual([1580]);
    });

    it('una columna de INC en pesos lo es entera: el 8 y el 80 al lado de un 8.000 tampoco son tarifas', async () => {
      const columns = [['sku', 'Código'], ['quantity', 'Cantidad'], ['unit_cost', 'Valor unitario'], ['tax_rate', 'Impoconsumo']] as const;
      const w = await invoice((tax) => [
        { columns, header: head(tax), lines: [['CAM-1', 1, '1.000', '8.000'], ['PAN-1', 1, '500', '80']] },
        { columns, header: {}, lines: [['CAM-1', 1, '700', '8'], ['PAN-1', 1, '300', '0']] },
      ]);
      expect((await w.codes()).map((c) => [c[0], c.includes('tax_left_out')])).toEqual([['warning', true], ['warning', true], ['warning', true], ['warning', false]]);
      await w.load();
      expect((await w.orders()).map((o) => Number(o.total_amount))).toEqual([2500]);
    });

    it('si la persona elige el INC y la tabla trae el IVA aparte, la línea dice que ese IVA no va', async () => {
      const columns = [['sku', 'Código'], ['quantity', 'Cantidad'], ['unit_cost', 'Valor unitario'], ['', 'Valor IVA'], ['tax_rate', 'INC']] as const;
      const w = await invoice((tax) => [{ columns, header: head(tax), lines: [['CAM-1', 1, '1.000', '190', '8']] }]);
      expect((await w.codes())[0]).toContain('tax_left_out');
      expect(await said(w)).toContain('«190» en «Valor IVA»');
    });

    it.each(['1.000', '900'])('el costo ya trae el descuento y «Total descuentos %s» es el de la línea, no uno general', async (off) => {
      const w = await invoice((tax) => [{ columns: DISCOUNTS, header: head(tax, { 'Total descuentos': off }), lines: [['CAM-1', 10, '900', '10 %', 0, '9.000']] }]);
      expect((await w.codes())[0].slice(2)).toEqual(['discount_unsure']);
    });

    it('un descuento general de verdad se sigue diciendo aunque la línea esté en duda', async () => {
      const w = await invoice((tax) => [{ columns: DISCOUNTS, header: head(tax, { Descuento: '2.500' }), lines: [['CAM-1', 10, '900', '10 %', 0, '9.000']] }]);
      expect((await w.codes())[0].slice(2)).toEqual(['discount_unsure', 'document_discount']);
    });

    it('un descuento redondeado no es «un descuento general de 2,5»', async () => {
      const w = await invoice((tax) => [
        { columns: DISCOUNTS.slice(0, 5), header: head(tax, { Subtotal: '12.350', Descuento: '620', IVA: '2.229', Total: '13.959' }), lines: [['CAM-1', 1, '12.350', '5 %', 19]] },
      ]);
      expect([await kinds(w), (await w.codes())[0].slice(2)]).toEqual([[], ['document_total_mismatch']]);
      expect(await said(w)).toContain('difieren en 2,5 por el redondeo');
      expect(await said(w)).not.toContain('descuento general');
    });

    it.each<[string, Record<string, string>, readonly (readonly [string, string])[], (string | number)[], string[]]>([
      ['con otro general', { 'Descuento general': '500', IVA: '1.615', Total: '11.115' }, DISCOUNTS.slice(0, 5), ['CAM-1', 10, '1.000', '10 %', 19], ['document_total']],
      ['con otro general, bien', { 'Descuento general': '500', IVA: '1.615', Total: '10.115' }, DISCOUNTS.slice(0, 5), ['CAM-1', 10, '1.000', '10 %', 19], []],
      ['sin columna de IVA', { IVA: '1.710', Total: '11.710' }, DISCOUNTS.slice(0, 4), ['CAM-1', 10, '1.000', '10 %'], ['document_total']],
      ['sin columna de IVA, bien', { IVA: '1.710', Total: '10.710' }, DISCOUNTS.slice(0, 4), ['CAM-1', 10, '1.000', '10 %'], []],
    ])('el IVA de después del descuento, %s: nunca con las líneas sin él', async (_label, figures, columns, cells, cards) => {
      const w = await invoice((tax) => [{ columns, header: head(tax, figures), lines: [cells] }]);
      expect(await kinds(w)).toEqual(cards);
    });

    it.each<[string, Record<string, string>, Record<string, string>]>([
      ['el mismo número de factura', { Factura: 'FE-1' }, { Factura: 'FE-1' }],
      ['el mismo número y cada una con su total', { Factura: 'FE-1', Total: '100' }, { Factura: 'FE-1', Total: '60' }],
      ['sin número de factura', {}, {}],
    ])('dos proveedores y un dígito de verificación mal leído, %s: nunca una sola orden', async (_label, first, second) => {
      await catalogue(shop);
      const [a, b] = ['900123456', '901999888'];
      const one = await supplier(shop, 'ABC', a);
      const two = await supplier(shop, 'XYZ', b);
      const bad = `${a}-${(Number(computeNitDv(a)) + 1) % 10}`;
      const w = await review(shop, [[
        { header: { NIT: bad, Fecha: '2026-12-01', ...first }, lines: [CAM('100')] },
        { header: { NIT: b, Fecha: '2026-12-01', ...second }, lines: [PAN('60')] },
      ]]);
      await w.load();
      expect((await w.orders()).map((o) => [o.supplier_id, Number(o.total_amount)])).toEqual([[one.id, 100], [two.id, 60]]);
    });

    it('una factura con el dígito mal leído en sus dos páginas y el número solo en la segunda: una orden', async () => {
      await catalogue(shop);
      await supplier(shop, 'ABC', '900123456');
      const bad = `900123456-${(Number(computeNitDv('900123456')) + 1) % 10}`;
      const w = await review(shop, [[
        { header: { NIT: bad, Fecha: '2026-12-01' }, lines: [CAM('100')] },
        { header: { NIT: bad, Factura: 'FE-1' }, lines: [PAN('60')] },
      ]]);
      await w.load();
      expect((await w.orders()).map((o) => Number(o.total_amount))).toEqual([160]);
    });

    it('«Cargar la orden sin esas líneas» y ninguna en el catálogo: 0 órdenes, y lo dice', async () => {
      const w = await invoice((tax) => [{ header: head(tax), lines: [['NO-1', 'Flete', 1, 50, 0, 50], ['NO-2', 'Empaque', 1, 20, 0, 20]] }]);
      await w.answer('purchase_lines', 'exclude');
      expect(await w.codes()).toEqual(Array(2).fill(['warning', 'skip', 'line_left_out']));
      expect(await said(w)).toContain('no se crea la orden');
      expect(await said(w)).not.toContain('se carga sin esta línea');
      await w.load();
      expect(await count()).toBe(0);
    });

    it.each(['INC', 'Impoconsumo'])('una columna «%s» con 8 entra como INC, no como IVA', async (title) => {
      const fields = Object.fromEntries(pure().fields.map((f) => [f.key, [...(f.synonyms ?? []), f.label]]));
      expect(mapColumnsBySynonyms([title], fields).get(title)).toBe('tax_rate');
      const columns = [['sku', 'Código'], ['quantity', 'Cantidad'], ['unit_cost', 'Valor unitario'], ['tax_rate', title]] as const;
      const w = await invoice((tax) => [{ columns, header: head(tax, { Total: '108' }), lines: [['CAM-1', 1, 100, 8]] }]);
      expect(await w.codes()).toEqual([['valid', 'create']]);
      await w.load();
      const [order] = await w.orders();
      const taxes = await db().purchase_order_item_taxes.findMany({ where: { purchase_order_item_id: order.purchase_order_items[0].id } });
      expect([Number(order.total_amount), taxes.map((t) => [t.tax_type, Number(t.tax_rate)])]).toEqual([108, [['inc', 8]]]);
    });

    it('«Descuento: 10 %» sin total: dice 10.000, nunca 10; con el total que le corresponde no frena', async () => {
      const w = await invoice((tax) => [{ header: head(tax, { Descuento: '10 %' }), lines: [CAM('100.000')] }]);
      expect([await kinds(w), await said(w)]).toEqual([[], expect.stringContaining('descuento general de 10.000')]);
      shop = await createShop();
      const total = await invoice((tax) => [{ header: head(tax, { Descuento: '10 %', Total: '90.000' }), lines: [CAM('100.000')] }]);
      expect([await kinds(total), await said(total)]).toEqual([[], expect.stringContaining('descuento general de 10.000')]);
    });

    it('un Excel con 100 % de descuento: la línea queda en 0 o avisa, nunca 1 % callado', async () => {
      const book = XLSX.utils.book_new();
      const sheet = XLSX.utils.aoa_to_sheet([['% Dcto'], [1]]);
      sheet.A2.z = '0%';
      XLSX.utils.book_append_sheet(book, sheet, 'Hoja1');
      const buffer = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      const chunks = await collect(
        new XlsxWorkerExtractor().extract({ source_id: 1, file_name: 'compra.xlsx', mime: '', format: 'sheet', size_bytes: buffer.length, buffer }, { store_id: 1, locale: 'es-CO' }),
      );
      const cell = String(rowsOf(chunks).flatMap((row) => row).pop());
      const load = async (discount: string) => {
        shop = await createShop();
        const w = await invoice((tax) => [
          { key: 'Hoja1', columns: DISCOUNTS.slice(0, 5), header: head(tax), lines: [['CAM-1', 10, '1.000', discount, 0], ['PAN-1', 1, '500', '', 0]] },
        ]);
        const codes = (await w.codes())[0].slice(2);
        await w.load();
        return [codes.includes('discount_rate_unclear'), Number((await w.orders())[0].purchase_order_items[0].discount_amount)];
      };
      expect(cell).toBe('100%');
      expect(await load(cell)).toEqual([false, 10000]);
      // La celda sin formato: nadie sabe si es 1 % o 100 %.
      expect(await load('1')).toEqual([true, 100]);
    });

    it('un producto borrado entre las dos páginas de la carga: su línea queda sin orden y las demás con ella', async () => {
      await product(shop, 'BOR-1', 'Bufanda');
      const w = await invoice((tax) => [
        { header: head(tax), lines: [CAM('100')] },
        { lines: [PAN('60'), ['BOR-1', '', 1, 40, 0, 40]] },
      ]);
      const apply = target.applyPage.bind(target);
      let pages = 0;
      const results: ImportApplyRowResult[] = [];
      const spy = jest.spyOn(target, 'applyPage').mockImplementation(async (rows, ctx) => {
        if (++pages === 2) await (ctx.tx as Prisma.TransactionClient).products.deleteMany({ where: { store_id: shop.store_id, sku: 'BOR-1' } });
        const page = await apply(rows, ctx);
        results.push(...page);
        return page;
      });
      try {
        await w.load();
      } finally {
        spy.mockRestore();
      }
      const [order] = await w.orders();
      expect([pages, order.purchase_order_items.length]).toEqual([2, 2]);
      expect(results.map((r) => [r.status, r.entity_id])).toEqual([['created', order.id], ['skipped', order.id], ['skipped', undefined]]);
      expect(await count()).toBe(1);
    });

    it('corregir o confirmar a mano el NIT de la primera página no junta a dos proveedores', async () => {
      await catalogue(shop);
      const [a, b] = [nit(), nit()];
      await supplier(shop, 'ABC', a);
      await supplier(shop, 'XYZ', b);
      const w = await review(shop, [
        [
          { header: { NIT: a, Fecha: '2026-12-01' }, lines: [CAM('100')] },
          { header: { NIT: a }, lines: [PAN('10')] },
          { header: { NIT: b, Fecha: '2026-12-01' }, lines: [CAM('200')] },
          { lines: [PAN('20')] },
        ],
      ]);
      await as(shop, async () => staging.setHeader(w.run.public_id, w.tables[0], { revision: (await w.fresh()).revision, fields: { nit: { value: a } } }));
      await w.load();
      expect((await w.orders()).map((o) => Number(o.total_amount))).toEqual([110, 220]);
    });

    it('FE-1 con «NIT cliente» y otra página que trae ese mismo NIT: una factura y una orden; sin el rótulo, dos', async () => {
      const buyer = nit();
      const pages = (more: Record<string, string>) => (tax: string): Page[] => [
        { header: { NIT: tax, Factura: 'FE-1', Fecha: '2026-12-01', ...more }, lines: [CAM('100')] },
        { header: { NIT: buyer, Factura: 'FE-1', Total: '160' }, lines: [PAN('60')] },
      ];
      const one = await invoice(pages({ 'NIT cliente': buyer }));
      expect([await kinds(one), (await one.codes()).map((c) => c[0])]).toEqual([[], ['warning', 'warning']]);
      await one.load();
      expect((await one.orders()).map((o) => Number(o.total_amount))).toEqual([160]);
      shop = await createShop();
      const two = await invoice(pages({}));
      // La segunda es de otro proveedor, que la tienda no tiene: se pregunta.
      expect(await kinds(two)).toEqual(expect.arrayContaining(['document_total']));
      expect((await two.codes())[1]).toEqual(expect.arrayContaining(['error', 'supplier_not_found']));
    });
  });

  describe('dos proveedores que imprimen el NIT de la tienda, sin decir de quién es', () => {
    it.each<[string, Record<string, string>, [string, string] | null]>([
      ['con el mismo número FE-1', { Factura: 'FE-1' }, null],
      ['sin número', {}, null],
      ['sin número y con totales', {}, ['100', '60']],
    ])('%s: nunca una sola orden de 160', async (_label, more, totals) => {
      await catalogue(shop);
      const [sur, norte, buyer] = [nit(), nit(), nit()];
      const seller = await supplier(shop, 'Ferretería Sur', sur);
      await supplier(shop, 'Textiles Norte', norte);
      const w = await review(shop, [
        [
          { header: { Proveedor: 'Ferretería Sur', NIT: sur, 'N.I.T.': buyer, Fecha: '2026-12-01', ...more, ...(totals ? { Total: totals[0] } : {}) }, lines: [CAM('100')] },
          { header: { Proveedor: 'Textiles Norte', NIT: buyer, Fecha: '2026-12-01', ...more, ...(totals ? { Total: totals[1] } : {}) }, lines: [PAN('60')] },
        ],
      ]);
      // La segunda trae solo el NIT de la tienda: se pregunta de quién es y no carga sola.
      expect((await w.codes())[1]).toEqual(expect.arrayContaining(['error', 'supplier_not_found']));
      await w.load();
      expect((await w.orders()).map((o) => [Number(o.total_amount), o.supplier_id])).toEqual([[100, seller.id]]);
    });
  });

  describe('las dos páginas imprimen el NIT de la tienda y la persona escribe el del proveedor', () => {
    const FE = { Factura: 'FE-1' };
    const names = [{ Proveedor: 'Ferretería Sur' }, { Proveedor: 'Textiles Norte' }];
    it.each<[string, Record<string, string>[], [boolean, boolean], number[]]>([
      ['los dos, sin número ni nombres', [{}, {}], [true, true], [100000, 60000]],
      ['los dos, con otro nombre', names, [true, true], [100000, 60000]],
      ['los dos, con otro nombre y FE-1', names.map((name) => ({ ...name, ...FE })), [true, true], [100000, 60000]],
      ['los dos, con otro nombre y totales', [{ ...names[0], Total: '100.000' }, { ...names[1], Total: '60.000' }], [true, true], [100000, 60000]],
      ['solo el de la primera, con otro nombre', names, [true, false], [100000]],
      ['solo el de la segunda, con otro nombre', names, [false, true], [60000]],
    ])('escribe %s: nunca una sola orden de 160.000', async (_label, more, written, totals) => {
      await catalogue(shop);
      const [sur, norte, buyer] = [nit(), nit(), nit()];
      const sellers = [await supplier(shop, 'Ferretería Sur', sur), await supplier(shop, 'Textiles Norte', norte)];
      const w = await review(shop, [
        [
          { header: { NIT: buyer, Fecha: '2026-12-01', ...more[0] }, lines: [CAM('100.000')] },
          { header: { NIT: buyer, Fecha: '2026-12-01', ...more[1] }, lines: [PAN('60.000')] },
        ],
      ]);
      for (const [i, value] of [sur, norte].entries()) {
        if (!written[i]) continue;
        await as(shop, async () => staging.setHeader(w.run.public_id, w.tables[i], { revision: (await w.fresh()).revision, fields: { nit: { value } } }));
      }
      const codes = await w.codes();
      written.forEach((is, i) => (is ? expect(codes[i]).not.toContain('error') : expect(codes[i]).toEqual(expect.arrayContaining(['error', 'supplier_not_found']))));
      await w.load();
      const orders = (await w.orders()).map((o) => [Number(o.total_amount), o.supplier_id]);
      expect(orders).toEqual(totals.map((total) => [total, sellers[total === 100000 ? 0 : 1].id]));
    });
  });

  it('la línea ya neta y un solo «Descuento» que junta el suyo y uno general: sin tarjeta, y lo dice', async () => {
    const figures = { Descuento: '1.500', IVA: '1.615', Total: '10.115' };
    const w = await invoice((tax) => [
      { columns: DISCOUNTS, header: { NIT: tax, Factura: 'T-30', Fecha: '2026-12-01', ...figures }, lines: [['CAM-1', 10, '1.000', '10 %', 19, '9.000']] },
    ]);
    expect((await w.cards()).map((c) => c.kind)).toEqual([]);
    expect((await w.codes())[0]).toContain('document_discount');
    expect(await said(w)).toContain('descuento general de 500');
  });

  it.each<[string, string | null, number, string[]]>([
    ['«Total 9,00»: es 1 de dinero', '9,00', 9, []],
    ['«Total 9,90»: es el 1 %', '9,90', 9.9, []],
    ['sin total avisa', null, 9.9, ['discount_percent_assumed']],
  ])('un descuento «1» en 10 × 1,00, %s', async (_label, total, order, codes) => {
    const columns = [['sku', 'Código'], ['quantity', 'Cantidad'], ['unit_cost', 'Valor unitario'], ['discount_percentage', 'Descuento'], ['tax_rate', 'IVA']] as const;
    const w = await invoice((tax) => [{ columns, header: { NIT: tax, Factura: 'T-31', Fecha: '2026-12-01', ...(total ? { Total: total } : {}) }, lines: [['CAM-1', 10, '1,00', 1, 0]] }]);
    expect((await w.codes())[0].slice(2)).toEqual(codes);
    await w.load();
    expect(Number((await w.orders())[0].total_amount)).toBe(order);
  });

  const boxOf = (figures: Record<string, string>): (string | number)[][] => Object.entries(figures).map(([label, value]) => ['', label, '', '', '', value]);

  describe('el cuadro de totales de la página que quedó como copia no cuenta', () => {
    const first = (tax: string) => ({ NIT: tax, Factura: 'T-8', Fecha: '2026-12-01' });
    const twice = (own: Record<string, string>, copy: Record<string, string>, rate = 0, header = {}) => (tax: string): Page[] => [
      { key: 'ai-p1', header: first(tax), lines: [CAM('100.000', rate)] },
      { key: 'ai-p1-t2', lines: boxOf(own) },
      { key: 'ai-p2', header: first(tax), lines: [CAM('100.000', rate)] },
      { key: 'ai-p2-t2', header, lines: boxOf(copy) },
    ];
    const good = { Subtotal: '100.000', Descuento: '10.000', Total: '90.000' };
    const kinds = async (w: Awaited<ReturnType<typeof review>>) => (await w.cards()).map((c) => c.kind);

    it.each([
      ['un total mayor', { ...good, Total: '96.000' }, {}],
      ['un total menor', { ...good, Total: '80.000' }, {}],
      ['otro descuento', { ...good, Descuento: '16.000' }, {}],
      ['lo mismo', good, {}],
      ['otro total, también en su encabezado', { ...good, Total: '96.000' }, { Total: '96.000' }],
    ])('la copia dice %s: queda el descuento general y ninguna tarjeta del total', async (_label, copy, header) => {
      const w = await invoice(twice(good, copy, 0, header));
      await w.answer('relation', `keep:${w.tables[0]}`);
      expect(await kinds(w)).toEqual(['relation']);
      expect((await w.codes())[0]).toEqual(['warning', 'create', 'document_discount']);
      expect(await said(w)).toContain('descuento general de 10.000');
      expect((await w.codes()).slice(5).flat()).not.toContain('tax_table_aside');
      await w.load();
      expect(Number((await w.orders())[0].total_amount)).toBe(100000);
    });

    it('con IVA por línea, un total mal leído en la copia no hace que los costos «ya traigan» el IVA', async () => {
      const w = await invoice(twice({ Total: '119.000' }, { Total: '100.000' }, 19));
      await w.answer('relation', `keep:${w.tables[0]}`);
      expect(await kinds(w)).toEqual(['relation']);
      expect((await w.codes())[0]).toEqual(['valid', 'create']);
      await w.load();
      expect(Number((await w.orders())[0].total_amount)).toBe(119000);
    });

    it('si se elige la segunda página, el que no cuenta es el cuadro de la primera', async () => {
      const w = await invoice(twice({ ...good, Total: '96.000' }, good));
      await w.answer('relation', `keep:${w.tables[2]}`);
      expect(await kinds(w)).toEqual(['relation']);
      expect((await w.codes())[4]).toEqual(['warning', 'create', 'document_discount']);
    });

    it('«No son copias»: los dos cuadros cuentan', async () => {
      const w = await invoice(twice({ Total: '100.000' }, { Total: '200.000' }));
      await w.answer('relation', 'all');
      expect(await kinds(w)).toEqual(['relation']);
      expect((await w.codes()).filter((c) => c.includes('tax_table_aside'))).toHaveLength(2);
      expect(await said(w)).not.toContain('document_total_mismatch');
    });

    it('el cuadro solo en la página siguiente va con su copia; si es el único de la factura, cuenta', async () => {
      const pages = (own: Record<string, string> | null) => (tax: string): Page[] => [
        { key: 'ai-p1', header: first(tax), lines: [CAM('100.000')] },
        ...(own ? [{ key: 'ai-p2', lines: boxOf(own) }] : []),
        { key: 'ai-p3', header: first(tax), lines: [CAM('100.000')] },
        { key: 'ai-p4', lines: boxOf(own ? { ...good, Total: '80.000' } : good) },
      ];
      const both = await invoice(pages(good));
      await both.answer('relation', `keep:${both.tables[0]}`);
      expect(await kinds(both)).toEqual(['relation']);
      expect((await both.codes())[0]).toEqual(['warning', 'create', 'document_discount']);

      shop = await createShop();
      const single = await invoice(pages(null));
      await single.answer('relation', `keep:${single.tables[0]}`);
      expect((await single.codes())[0]).toEqual(['warning', 'create', 'document_discount']);
    });
  });

  it.each(['Descuento global', 'Descuento general', 'Descuento comercial'])('«%s» es un descuento: dice cuánto es y no frena', async (label) => {
    const w = await invoice((tax) => [{ header: { NIT: tax, Factura: 'T-9', Fecha: '2026-12-01', [label]: '10.000', Total: '90.000' }, lines: [CAM('100.000')] }]);
    expect((await w.cards()).map((c) => c.kind)).toEqual([]);
    expect((await w.codes())[0]).toEqual(['warning', 'create', 'document_discount']);
    expect(await said(w)).toContain('descuento general de 10.000');
  });

  it.each<[string, Record<string, string>, (string | number)[], string[]]>([
    ['de la factura: dice su valor', { Descuento: '10 %' }, ['CAM-1', 10, '10.000', '', 0], ['document_discount']],
    ['el mismo que ya trae la línea: no es otro', { Descuento: '10 %' }, ['CAM-1', 10, '10.000', '10 %', 0], []],
    ['con su valor al lado: es uno solo', { Descuento: '10 %', 'Total descuento': '10.000' }, ['CAM-1', 10, '10.000', '', 0], ['document_discount']],
  ])('un descuento general en porcentaje, %s', async (_label, figures, line, codes) => {
    const w = await invoice((tax) => [{ columns: DISCOUNTS.slice(0, 5), header: { NIT: tax, Factura: 'T-10', Fecha: '2026-12-01', ...figures }, lines: [line] }]);
    expect((await w.codes())[0].slice(2)).toEqual(codes);
    if (codes.length > 0) expect(await said(w)).toContain('descuento general de 10.000');
  });

  it.each<[string, string, string | null, string[]]>([
    ['sin totales', 'Descuento', null, ['discount_percent_assumed']],
    ['con «%» en el título', '% Dcto', null, []],
    ['con el total de la factura que lo confirma', 'Descuento', '5.000', []],
  ])('un descuento de «50» en 10 × 1.000, %s: carga 5.000', async (_label, title, total, codes) => {
    const columns = [['sku', 'Código'], ['quantity', 'Cantidad'], ['unit_cost', 'Valor unitario'], ['discount_percentage', title], ['tax_rate', 'IVA']] as const;
    const w = await invoice((tax) => [{ columns, header: { NIT: tax, Factura: 'T-11', Fecha: '2026-12-01', ...(total ? { Total: total } : {}) }, lines: [['CAM-1', 10, '1.000', 50, 0]] }]);
    expect((await w.cards()).map((c) => c.kind)).toEqual([]);
    expect((await w.codes())[0].slice(2)).toEqual(codes);
    if (codes.length > 0) expect(await said(w)).toContain('Revisa que no sean 50 pesos');
    await w.load();
    expect(Number((await w.orders())[0].total_amount)).toBe(5000);
  });

  it.each([['tax_type', 'tax_rate'], ['name', 'tax_rate'], ['tax_rate', 'unit_cost']])('un cuadro «Impuesto · %% · Valor» queda aparte (leído como %s y %s)', async (tax_field, rate_field) => {
    const w = await invoice((tax) => [
      { key: 'ai-p1', header: { NIT: tax, Factura: 'T-12', Fecha: '2026-12-01', Total: '119.000' }, lines: [CAM('100.000', 19)] },
      { key: 'ai-p1-t2', columns: [[tax_field, 'Impuesto'], [rate_field, '%'], ['amount', 'Valor']], lines: [['IVA', 19, '19.000'], ['Excluido', 0, 0]] },
    ]);
    expect(await w.codes()).toEqual([['valid', 'create'], ...Array(2).fill(['warning', 'skip', 'tax_table_aside'])]);
    expect((await w.cards()).map((c) => c.kind)).toEqual([]);
  });

  it('una línea sin producto en una tabla de mercancía sigue frenando, aunque nombre el impuesto', async () => {
    const w = await invoice((tax) => [
      { key: 'ai-p1', header: { NIT: tax, Factura: 'T-13', Fecha: '2026-12-01' }, lines: [CAM('100.000', 19)] },
      { key: 'ai-p1-t2', columns: [['name', 'Descripción'], ['tax_type', 'Impuesto'], ['amount', 'Valor']], lines: [['', 'IVA', '19.000']] },
    ]);
    expect((await w.codes())[1]).toEqual(expect.arrayContaining(['error', 'product_required']));
  });

  it('un producto que empieza por «Base» no es el cuadro de impuestos: frena hasta tener su cantidad', async () => {
    await catalogue(shop);
    await product(shop, 'BAS-1', 'Base líquida mate');
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [
      [
        { header: { NIT: tax, Factura: 'C-10', Fecha: '2026-12-01' }, lines: [['CAM-1', '', 1, 100, 0, 100]] },
        { lines: [['BAS-1', 'Base líquida mate', '', 50, 0, 50]] },
        { lines: [['', 'Base para cama doble', '', 50, 0, 50]] },
      ],
    ]);
    expect((await w.codes()).map((c) => c[0])).toEqual(['error', 'error', 'error']);
    expect((await w.codes()).flat()).not.toContain('tax_table_aside');
  });

  it.each([['sin total', {}], ['con el total que cuadra', { Total: '119' }]])('un cuadro con «Tarifa · Base · IVA» queda aparte por sus títulos, %s', async (_label, figures) => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [
      [
        { header: { NIT: tax, Factura: 'C-11', Fecha: '2026-12-01', ...figures }, lines: [['CAM-1', '', 1, 100, 19, 100]] },
        { columns: [['name', 'Tarifa'], ['unit_cost', 'Base'], ['amount', 'IVA']], lines: [['Gravado 19 %', 100, 19], ['Exento', 0, 0]] },
      ],
    ]);
    expect(await w.codes()).toEqual([['valid', 'create'], ...Array(2).fill(['warning', 'skip', 'tax_table_aside'])]);
    expect(await w.cards()).toEqual([]);
    await w.load();
    expect(Number((await w.orders())[0].total_amount)).toBe(119);
  });

  it('excluir la línea A y archivar el producto de B antes de cargar → error y 0 órdenes', async () => {
    await catalogue(shop);
    const tax = nit();
    const file: Page[] = [
      { header: { Proveedor: 'Nuevo SAS', NIT: tax, Factura: 'X-1' }, lines: [['CAM-1', '', 1, 100, 0, ''], ['NO-HAY', 'Flete', 1, 50, 0, ''], ['PAN-1', '', 1, 60, 0, '']] },
    ];
    const w = await review(shop, [file]);
    await w.answer('purchase_lines', 'exclude');
    await w.answer('supplier', 'create');
    expect((await w.codes()).map((c) => c[1])).toEqual(['create', 'skip', 'create']);
    await db().products.updateMany({ where: { store_id: shop.store_id, sku: 'PAN-1' }, data: { state: 'archived' } });
    await w.load();
    expect(await db().purchase_orders.count({ where: { organization_id: shop.organization_id } })).toBe(0);
    // El proveedor de una factura que no carga tampoco queda creado.
    expect(await db().suppliers.count({ where: { organization_id: shop.organization_id } })).toBe(0);
    const [first, out] = await w.rows();
    expect(first.status).toBe('error');
    expect(JSON.stringify(first.errors)).toContain('PAN-1');
    expect(out.status).not.toBe('error');
  });

  it('un costo de 120.000.000 es un error en Revisar', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [[{ header: { NIT: tax, Factura: 'M-1' }, lines: [['CAM-1', '', 1, '120.000.000', 0, '']] }]]);
    expect((await w.codes())[0]).toEqual(expect.arrayContaining(['error', 'too_large']));
    expect(JSON.stringify((await w.rows())[0].errors)).toContain('99.999.999');
  });

  it('8 % sin nombre no viaja como IVA; «INC» sí viaja, como INC', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [
      [{ header: { NIT: tax, Factura: 'T-8' }, lines: [['CAM-1', '', 1, 100, 8, 108], ['PAN-1', '', 1, 100, '8 % INC', 108]] }],
    ]);
    const [unnamed, inc] = await w.codes();
    expect(unnamed).toEqual(expect.arrayContaining(['warning', 'tax_rate_unusual', 'tax_unconfirmed']));
    expect(inc).toEqual(['warning', 'create', 'document_line']);
    await w.load();
    const [order] = await w.orders();
    expect(order.purchase_order_items.map((i) => [i.tax_type, i.tax_rate === null ? null : Number(i.tax_rate), Number(i.tax_amount)])).toEqual([
      ['iva', null, 0],
      ['inc', 0, 8],
    ]);
    const taxes = await db().purchase_order_item_taxes.findMany({ where: { purchase_order_item_id: { in: order.purchase_order_items.map((i) => i.id) } } });
    expect(taxes.map((t) => [t.tax_type, Number(t.tax_rate)])).toEqual([['inc', 8]]);
  });

  describe('original y copia en un solo PDF', () => {
    const twoPages = (tax: string, number: string): Page[] => {
      const page: Page = { header: { NIT: tax, Factura: number, Fecha: '2026-12-01', Total: '100' }, lines: [['CAM-1', '', 1, 100, 0, 100]] };
      return [page, page];
    };

    it('pregunta cuál queda: sin respuesta 0 órdenes; con ella, una sola vez las cantidades', async () => {
      await catalogue(shop);
      const tax = nit();
      await supplier(shop, 'ABC', tax);
      const silent = await review(shop, [twoPages(tax, 'O-1')]);
      expect(await silent.codes()).toEqual(Array(2).fill(['error', 'error', 'pages_repeated']));
      const [card, ...rest] = await silent.cards();
      expect(rest).toEqual([]);
      expect(card).toMatchObject({ kind: 'relation', status: 'open', table_id: silent.tables[0] });
      expect((card.options as { label: string }[]).map((o) => o.label)).toEqual([
        'Cargar solo la página 1',
        'Cargar solo la página 2',
        'No son copias: cargar todas',
      ]);
      await silent.load();
      expect(await db().purchase_orders.count({ where: { organization_id: shop.organization_id } })).toBe(0);

      const w = await review(shop, [twoPages(tax, 'O-2')]);
      await w.answer('relation', `keep:${w.tables[1]}`);
      expect(await w.codes()).toEqual([['warning', 'skip', 'page_copy_left_out'], ['valid', 'create']]);
      expect((await w.cards()).map((c) => [c.kind, c.status])).toEqual([['relation', 'resolved']]);
      await w.load();
      const [order] = await w.orders();
      expect(order.purchase_order_items.map((i) => i.quantity_ordered)).toEqual([1]);
      expect(Number(order.total_amount)).toBe(100);
    });

    it('«No son copias» las suma; corregir una línea antes de responder no quita la pregunta', async () => {
      await catalogue(shop);
      const tax = nit();
      await supplier(shop, 'ABC', tax);
      const pages = twoPages(tax, 'O-3').map((page) => ({ ...page, header: { NIT: tax, Factura: 'O-3' } }));
      const all = await review(shop, [pages]);
      await all.answer('relation', 'all');
      await all.load();
      expect((await all.orders())[0].purchase_order_items).toHaveLength(2);

      const edited = await review(shop, [pages.map((page) => ({ ...page, header: { NIT: tax, Factura: 'O-4' } }))]);
      const [, second] = await edited.rows();
      await as(shop, async () =>
        staging.editRow(edited.run.public_id, edited.tables[1], second.row_ref, { revision: (await edited.fresh()).revision, cells: { '0': 'PAN-1' } }),
      );
      expect((await edited.cards()).map((c) => [c.kind, c.status])).toEqual([['relation', 'open']]);
      expect((await edited.codes()).map((c) => [c[0], c.includes('pages_repeated')])).toEqual(Array(2).fill(['error', true]));
      await edited.answer('relation', 'all');
      expect((await edited.codes()).map((c) => c[1])).toEqual(['create', 'create']);
    });

    it('«No son copias» con el total impreso en cada página: dice que la orden queda por encima', async () => {
      await catalogue(shop);
      const tax = nit();
      await supplier(shop, 'ABC', tax);
      const w = await review(shop, [twoPages(tax, 'O-6')]);
      await w.answer('relation', 'all');
      expect(await w.cards()).toEqual([expect.objectContaining({ kind: 'relation', status: 'resolved' })]);
      expect((await w.codes())[0]).toContain('document_total_mismatch');
      expect(JSON.stringify((await w.rows())[0].errors)).toContain('El total impreso (100) no coincide con la suma de las líneas (200)');
    });

    it.each([
      ['el SKU', { '0': 'PAN-1' }, 300],
      ['la cantidad', { '2': '2' }, 400],
      ['el costo', { '3': '101' }, 301],
    ])('corregir %s de la página elegida conserva la respuesta: la copia no vuelve a sumar', async (_label, cells, total) => {
      await catalogue(shop);
      const tax = nit();
      await supplier(shop, 'ABC', tax);
      const page: Page = { header: { NIT: tax, Factura: 'O-7', Fecha: '2026-12-01', Total: '300' }, lines: [['CAM-1', '', 1, 100, 0, 100], ['PAN-1', '', 2, 100, 0, 200]] };
      const w = await review(shop, [[page, page]]);
      await w.answer('relation', `keep:${w.tables[0]}`);
      const [first] = await w.rows();
      await as(shop, async () =>
        staging.editRow(w.run.public_id, w.tables[0], first.row_ref, { revision: (await w.fresh()).revision, cells: cells as Record<string, string> }),
      );
      expect((await w.cards()).find((c) => c.kind === 'relation')).toMatchObject({ status: 'resolved' });
      expect((await w.codes()).map((c) => c[1])).toEqual(['create', 'create', 'skip', 'skip']);
      await w.load();
      const [order] = await w.orders();
      expect(order.purchase_order_items).toHaveLength(2);
      expect(Number(order.total_amount)).toBe(total);
    });

    it('dejar por fuera una de las dos páginas quita la pregunta', async () => {
      await catalogue(shop);
      const tax = nit();
      await supplier(shop, 'ABC', tax);
      const w = await review(shop, [twoPages(tax, 'O-8')]);
      await as(shop, async () => staging.moveTable(w.run.public_id, w.tables[1], { revision: (await w.fresh()).revision, target_key: null }));
      expect(await w.cards()).toEqual([]);
      expect((await w.codes())[0]).toEqual(['valid', 'create']);
    });

    it('un producto que se deja fuera no vuelve iguales dos páginas distintas al cargar', async () => {
      await catalogue(shop);
      const tax = nit();
      await supplier(shop, 'ABC', tax);
      const w = await review(shop, [
        [
          { header: { NIT: tax, Factura: 'O-5' }, lines: [['CAM-1', '', 1, 100, 0, ''], ['NO-1', '', 1, 5, 0, '']] },
          { header: { NIT: tax, Factura: 'O-5' }, lines: [['CAM-1', '', 1, 100, 0, ''], ['NO-2', '', 1, 5, 0, '']] },
        ],
      ]);
      for (const table of w.tables) await w.answer('purchase_lines', 'exclude', table);
      await w.load();
      expect((await w.orders())[0].purchase_order_items).toHaveLength(2);
    });
  });

  it('dos proveedores activos con el mismo NIT: el texto lo dice y ofrece los dos primero', async () => {
    await catalogue(shop);
    const tax = nit();
    const [a, b] = [await supplier(shop, 'ABC Norte', tax), await supplier(shop, 'ABC Sur', tax)];
    await supplier(shop, 'AAA', nit());
    const w = await review(shop, [[{ header: { Proveedor: 'AAA', NIT: tax, Factura: 'N-2' }, lines: [['CAM-1', '', 1, 100, 0, '']] }]]);
    expect((await w.codes())[0]).toEqual(expect.arrayContaining(['error', 'supplier_ambiguous']));
    expect(JSON.stringify((await w.rows())[0].errors)).toContain('Hay 2 proveedores activos');
    expect(((await w.cards())[0].options as { value: string }[]).slice(0, 2).map((o) => o.value)).toEqual([String(a.id), String(b.id)]);
    await w.answer('supplier', String(b.id));
    await w.load();
    expect((await w.orders())[0].supplier_id).toBe(b.id);
  });

  it.each([
    ['en otra página', 'ai-p2'],
    ['en la misma página', 'ai-p1-t2'],
  ])('un cuadro de impuestos %s queda aparte, a la vista y sin bloquear', async (_label, key) => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [
      [
        { header: { NIT: tax, Factura: 'C-9', Fecha: '2026-12-01' }, lines: [['CAM-1', '', 1, 100, 19, 100]] },
        { key, lines: [['', 'IVA 19 %', '', 100, 19, 19]] },
      ],
    ]);
    expect(await w.codes()).toEqual([['valid', 'create'], ['warning', 'skip', 'tax_table_aside']]);
    await w.load();
    const [order] = await w.orders();
    expect(order.purchase_order_items).toHaveLength(1);
    expect(Number(order.total_amount)).toBe(119);
  });

  it('un fallo después de crear la orden, en la misma página → 0 órdenes a medias', async () => {
    await catalogue(shop);
    const tax = nit();
    await supplier(shop, 'ABC', tax);
    const w = await review(shop, [[{ header: { NIT: tax, Factura: 'F-9' }, lines: [['CAM-1', '', 1, 100, 0, ''], ['PAN-1', '', 1, 60, 0, '']] }]]);
    let written = 0;
    const captured = jest.spyOn(target, 'captureAfter').mockImplementation(async (ids, _fields, ctx) => {
      written = await ctx.tx.purchase_orders.count({ where: { id: { in: ids } } });
      throw new Error('falla después de escribir');
    });
    try {
      await w.load().catch(() => undefined);
    } finally {
      captured.mockRestore();
    }
    expect(written).toBe(1);
    expect(await db().purchase_orders.count({ where: { organization_id: shop.organization_id } })).toBe(0);
    expect(await db().purchase_order_items.count({ where: { purchase_orders: { organization_id: shop.organization_id } } })).toBe(0);
    expect(await w.items()).toEqual([]);
  });
});
