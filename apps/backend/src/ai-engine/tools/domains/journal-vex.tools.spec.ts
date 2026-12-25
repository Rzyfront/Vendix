import * as ExcelJS from 'exceljs';
import { RequestContextService } from '../../../common/context/request-context.service';
import type { RegisteredTool } from '../interfaces/tool.interface';
import {
  JOURNAL_EXPORT_LINE_CAP,
  createJournalVexTools,
} from './journal-vex.tools';

/**
 * FV2 · TV2 (R1 · RV1.1) — Vex en asientos, trazabilidad y libros auxiliares.
 * Consultas y exportaciones: sin tarjeta ni aviso (R8), sin ids al usuario
 * (DT-68), origen de FT1 sin recalcular, libro auxiliar de FT2 y archivos con
 * las columnas RT3 y totales iguales a pantalla.
 */

const CONTEXT = { organization_id: 1, store_id: 7, user_id: 3 };

const RT3_HEADERS = [
  'Fecha',
  'Número de asiento',
  'Tipo',
  'Estado',
  'Tipo de documento origen',
  'Número de documento origen',
  'Referencia',
  'Código de cuenta',
  'Nombre de cuenta',
  'Tipo de documento del tercero',
  'NIT o documento',
  'DV',
  'Tercero',
  'Tienda',
  'Centro de costo',
  'Descripción',
  'Débito',
  'Crédito',
];

const LINKED_SOURCE = {
  status: 'linked',
  display: 'Factura FE-1045',
  label: 'Factura',
  operation: 'Venta',
  reference: 'FE-1045',
  document_type: 'invoice',
  document_id: 555,
  third_party: { name: 'ACME S.A.S.', tax_id: '900123456' },
  route: { path: '/admin/invoicing/invoices' },
  reversal_of_entry_number: null,
};

function entry(overrides: Record<string, any> = {}) {
  return {
    id: 901,
    entry_number: 'AE-2026-000123',
    entry_type: 'auto_invoice',
    entry_type_label: 'Venta',
    status: 'posted',
    status_label: 'Contabilizado',
    description: 'Venta FE-1045',
    entry_date: new Date('2026-06-10T00:00:00.000Z'),
    total_debit: '119000.00',
    total_credit: '119000.00',
    source_reference: 'FE-1045',
    fiscal_period: { name: 'Junio 2026', status: 'open' },
    store: { id: 7, name: 'Tienda Centro' },
    source: LINKED_SOURCE,
    accounting_entry_lines: [
      {
        id: 1,
        account: { id: 11, code: '130505', name: 'Clientes nacionales' },
        description: 'Cartera FE-1045',
        debit_amount: '119000.00',
        credit_amount: '0.00',
        third_party_name: 'ACME S.A.S.',
        third_party_tax_id: '900123456',
        third_party_dv: '7',
        third_party_document_type: 'nit',
        store_name: 'Tienda Centro',
      },
      {
        id: 2,
        account: { id: 12, code: '413505', name: 'Comercio al por menor' },
        description: null,
        debit_amount: '0.00',
        credit_amount: '119000.00',
        third_party_name: null,
        third_party_tax_id: null,
        third_party_dv: null,
        third_party_document_type: null,
        store_name: 'Tienda Centro',
      },
    ],
    ...overrides,
  };
}

function buildDeps() {
  return {
    journalEntriesService: {
      findAll: jest.fn(),
      findOne: jest.fn(),
      findBySource: jest.fn(),
      searchSourceDocuments: jest.fn(),
    },
    reportsService: { getAuxiliaryLedger: jest.fn() },
    s3: {
      uploadFile: jest.fn(async (_b: Buffer, key: string) => key),
      getPresignedUrl: jest.fn(async () => 'https://s3.example/signed'),
    },
    storeTimezone: jest.fn(async () => 'America/Bogota'),
  };
}

function build() {
  const deps = buildDeps();
  const tools = createJournalVexTools(deps as any);
  return { deps, tools };
}

function getTool(tools: RegisteredTool[], name: string): RegisteredTool {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`missing ${name}`);
  return tool;
}

async function run(
  tools: RegisteredTool[],
  name: string,
  args: Record<string, any>,
): Promise<any> {
  return JSON.parse(await getTool(tools, name).handler!(args, CONTEXT as any));
}

async function readWorkbook(buffer: Buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as any);
  const sheet = (name: string) => {
    const ws = workbook.getWorksheet(name);
    if (!ws) throw new Error(`missing sheet ${name}`);
    const rows: any[][] = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      rows.push((row.values as any[]).slice(1));
    });
    return rows;
  };
  return { names: workbook.worksheets.map((w) => w.name), sheet };
}

const NAMES = [
  'trace_journal_entry_origin',
  'find_journal_entries_by_source',
  'get_subsidiary_ledger',
  'export_journal_entries',
  'export_subsidiary_ledger',
];

describe('journal-vex.tools · FV2 (TV2)', () => {
  describe('contrato', () => {
    it('las cinco herramientas son consultas: sin tarjeta, sin aviso, sin vista previa (R8)', () => {
      const { tools } = build();
      expect(tools.map((t) => t.name)).toEqual(NAMES);
      for (const tool of tools) {
        expect(tool.readOnly).toBe(true);
        expect(tool.requiresConfirmation).toBeUndefined();
        expect(tool.fiscalResponsibility).toBeUndefined();
        expect(tool.irreversible).toBeUndefined();
        expect(tool.preview).toBeUndefined();
        expect(tool.domain).toBe('accounting');
      }
    });

    it('exigen el permiso de la pantalla que reusan (nunca elevan)', () => {
      const { tools } = build();
      const expected: Record<string, string> = {
        trace_journal_entry_origin: 'store:accounting:journal_entries:read',
        find_journal_entries_by_source: 'store:accounting:journal_entries:read',
        export_journal_entries: 'store:accounting:journal_entries:read',
        get_subsidiary_ledger: 'store:accounting:reports:read',
        export_subsidiary_ledger: 'store:accounting:reports:read',
      };
      for (const [name, perm] of Object.entries(expected)) {
        expect(getTool(tools, name).requiredPermissions).toEqual([perm]);
      }
    });

    it('ningún texto dice «Vexi»', () => {
      const { tools } = build();
      expect(JSON.stringify(tools.map((t) => [t.description, t.parameters]))).not.toMatch(/vexi/i);
    });
  });

  describe('trace_journal_entry_origin', () => {
    it('asiento por número → su documento origen tal cual lo resuelve FT1, sin ids', async () => {
      const { deps, tools } = build();
      deps.journalEntriesService.findAll.mockResolvedValue({
        data: [{ id: 901, entry_number: 'AE-2026-000123' }],
      });
      deps.journalEntriesService.findOne.mockResolvedValue(entry());

      const answer = await run(tools, 'trace_journal_entry_origin', {
        entry_number: 'ae-2026-000123',
      });

      expect(deps.journalEntriesService.findAll).toHaveBeenCalledWith(
        expect.objectContaining({ search: 'ae-2026-000123' }),
      );
      expect(deps.journalEntriesService.findOne).toHaveBeenCalledWith(901);
      expect(answer.entry).toEqual({
        number: 'AE-2026-000123',
        date: '2026-06-10',
        type: 'Venta',
        status: 'Contabilizado',
        description: 'Venta FE-1045',
        period: 'Junio 2026',
        total_debit: 119000,
        total_credit: 119000,
      });
      expect(answer.origin).toEqual({
        display: 'Factura FE-1045',
        document: 'Factura',
        number: 'FE-1045',
        operation: 'Venta',
        third_party: 'ACME S.A.S. · NIT 900123456',
      });
      const text = JSON.stringify(answer);
      expect(text).not.toContain('901');
      expect(text).not.toContain('555');
    });

    it('sin documento → «Sin documento origen», nunca un origen inventado', async () => {
      const { deps, tools } = build();
      deps.journalEntriesService.findOne.mockResolvedValue(
        entry({
          source: {
            status: 'without_source',
            display: 'Sin documento origen',
            label: 'Sin documento origen',
          },
        }),
      );

      const answer = await run(tools, 'trace_journal_entry_origin', { entry_id: 901 });

      expect(answer.origin).toEqual({ display: 'Sin documento origen' });
    });

    it('una reversión dice qué asiento revierte', async () => {
      const { deps, tools } = build();
      deps.journalEntriesService.findOne.mockResolvedValue(
        entry({
          source: { ...LINKED_SOURCE, reversal_of_entry_number: 'AE-2026-000100' },
        }),
      );

      const answer = await run(tools, 'trace_journal_entry_origin', { entry_id: 901 });

      expect(answer.origin.reverses_entry).toBe('AE-2026-000100');
    });

    it('número que no existe → error guiado, sin findOne', async () => {
      const { deps, tools } = build();
      deps.journalEntriesService.findAll.mockResolvedValue({ data: [] });

      const answer = await run(tools, 'trace_journal_entry_origin', {
        entry_number: 'AE-2026-999999',
      });

      expect(answer.error).toBe('No encontré el asiento AE-2026-999999 en esta tienda.');
      expect(deps.journalEntriesService.findOne).not.toHaveBeenCalled();
    });
  });

  describe('find_journal_entries_by_source', () => {
    it('documento por número → asientos y totales del panel de FT1, sin ids', async () => {
      const { deps, tools } = build();
      deps.journalEntriesService.searchSourceDocuments.mockResolvedValue([
        { document_id: 555, display: 'Factura FE-1045', reference: 'FE-1045' },
      ]);
      deps.journalEntriesService.findBySource.mockResolvedValue({
        document: { display: 'Factura FE-1045' },
        entries: [
          entry(),
          entry({
            id: 950,
            entry_number: 'AE-2026-000130',
            entry_type_label: 'Venta',
            status_label: 'Contabilizado',
            description: 'Reversal of AE-2026-000123',
            source: { ...LINKED_SOURCE, reversal_of_entry_number: 'AE-2026-000123' },
          }),
        ],
        totals: { count: 2, total_debit: 238000, total_credit: 238000 },
      });

      const answer = await run(tools, 'find_journal_entries_by_source', {
        document_type: 'invoice',
        document_number: 'FE-1045',
      });

      expect(deps.journalEntriesService.searchSourceDocuments).toHaveBeenCalledWith(
        expect.objectContaining({
          document_type: 'invoice',
          search: 'FE-1045',
          reference_only: true,
        }),
      );
      expect(deps.journalEntriesService.findBySource).toHaveBeenCalledWith({
        document_type: 'invoice',
        document_id: 555,
      });
      expect(answer.document).toBe('Factura FE-1045');
      expect(answer.entries.map((e: any) => e.number)).toEqual([
        'AE-2026-000123',
        'AE-2026-000130',
      ]);
      expect(answer.entries[1].reverses_entry).toBe('AE-2026-000123');
      expect(answer.totals).toEqual({ count: 2, total_debit: 238000, total_credit: 238000 });
      const text = JSON.stringify(answer);
      expect(text).not.toContain('555');
      expect(text).not.toContain('"id"');
    });

    it('varios documentos coinciden → pregunta cuál, sin leer asientos', async () => {
      const { deps, tools } = build();
      deps.journalEntriesService.searchSourceDocuments.mockResolvedValue([
        { document_id: 1, display: 'Orden ORD-10', reference: 'ORD-10', document_date: '2026-06-01' },
        { document_id: 2, display: 'Orden ORD-100', reference: 'ORD-100', document_date: '2026-06-02' },
      ]);

      const answer = await run(tools, 'find_journal_entries_by_source', {
        document_type: 'order',
        document_number: 'ORD-1',
      });

      expect(answer.ambiguous).toBe(true);
      expect(answer.options.map((o: any) => o.document)).toEqual(['Orden ORD-10', 'Orden ORD-100']);
      expect(deps.journalEntriesService.findBySource).not.toHaveBeenCalled();
    });

    it('documento inexistente → error claro', async () => {
      const { deps, tools } = build();
      deps.journalEntriesService.searchSourceDocuments.mockResolvedValue([]);

      const answer = await run(tools, 'find_journal_entries_by_source', {
        document_type: 'invoice',
        document_number: 'FE-9',
      });

      expect(answer.error).toBe('No encontré factura con el número FE-9 en esta tienda.');
    });
  });

  const LEDGER = {
    account: { code: '1305', name: 'Clientes' },
    third_party: null,
    date_from: '2026-06-01',
    date_to: '2026-06-30',
    accounts: [
      {
        account_code: '130505',
        account_name: 'Clientes nacionales',
        nature: 'debit',
        nature_label: 'Débito',
        opening_balance: 50000,
        total_debit: 119000,
        total_credit: 20000,
        closing_balance: 149000,
        lines: [
          {
            entry_id: 901,
            entry_number: 'AE-2026-000123',
            entry_date: new Date('2026-06-10T00:00:00.000Z'),
            entry_description: 'Venta FE-1045',
            line_description: 'Cartera FE-1045',
            entry_type_label: 'Venta',
            status_label: 'Contabilizado',
            source_reference: 'FE-1045',
            source: LINKED_SOURCE,
            third_party_name: 'ACME S.A.S.',
            third_party_tax_id: '900123456',
            third_party_document_type: 'nit',
            third_party_dv: '7',
            third_party_display: 'ACME S.A.S. · NIT 900123456-7',
            store_name: 'Tienda Centro',
            debit_amount: 119000,
            credit_amount: 0,
            running_balance: 169000,
          },
          {
            entry_id: 902,
            entry_number: 'AE-2026-000124',
            entry_date: new Date('2026-06-12T00:00:00.000Z'),
            entry_description: 'Pago FE-1045',
            line_description: null,
            entry_type_label: 'Pago',
            status_label: 'Contabilizado',
            source_reference: null,
            source: { status: 'without_source', display: 'Sin documento origen', label: 'Sin documento origen' },
            third_party_name: 'ACME S.A.S.',
            third_party_tax_id: '900123456',
            third_party_document_type: null,
            third_party_dv: null,
            third_party_display: 'ACME S.A.S. · NIT 900123456',
            store_name: 'Tienda Centro',
            debit_amount: 0,
            credit_amount: 20000,
            running_balance: 149000,
          },
        ],
      },
    ],
    totals: { opening_balance: 50000, total_debit: 119000, total_credit: 20000, closing_balance: 149000 },
    lines_truncated: false,
    line_limit: 10000,
  };

  describe('topes de las listas', () => {
    it('find_journal_entries_by_source: 50 asientos por defecto y total real', async () => {
      const { deps, tools } = build();
      deps.journalEntriesService.searchSourceDocuments.mockResolvedValue([
        { document_id: 555, display: 'Factura FE-1045', reference: 'FE-1045' },
      ]);
      deps.journalEntriesService.findBySource.mockResolvedValue({
        entries: Array.from({ length: 60 }, () => entry()),
        totals: { count: 60, total_debit: 1, total_credit: 1 },
      });

      const answer = await run(tools, 'find_journal_entries_by_source', {
        document_type: 'invoice',
        document_number: 'FE-1045',
      });

      expect(answer.entries).toHaveLength(50);
      expect(answer.total).toBe(60);
      expect(answer.has_more).toBe(true);
    });

    it('get_subsidiary_ledger: 50 cuentas como máximo y lo dice', async () => {
      const { deps, tools } = build();
      deps.reportsService.getAuxiliaryLedger.mockResolvedValue({
        ...LEDGER,
        accounts: Array.from({ length: 60 }, () => LEDGER.accounts[0]),
      });

      const answer = await run(tools, 'get_subsidiary_ledger', { account_code: '1305' });

      expect(answer.accounts).toHaveLength(50);
      expect(answer.accounts_total).toBe(60);
      expect(answer.has_more).toBe(true);
    });
  });

  describe('get_subsidiary_ledger', () => {
    it('saldo inicial, movimientos y saldo final del servicio de FT2, sin ids', async () => {
      const { deps, tools } = build();
      deps.reportsService.getAuxiliaryLedger.mockResolvedValue(LEDGER);

      const answer = await run(tools, 'get_subsidiary_ledger', {
        account_code: '1305',
        date_from: '2026-06-01',
        date_to: '2026-06-30',
      });

      expect(deps.reportsService.getAuxiliaryLedger).toHaveBeenCalledWith({
        account_code: '1305',
        third_party: undefined,
        date_from: '2026-06-01',
        date_to: '2026-06-30',
      });
      expect(answer.account).toBe('1305 Clientes');
      expect(answer.totals).toEqual(LEDGER.totals);
      const section = answer.accounts[0];
      expect(section).toEqual(
        expect.objectContaining({
          account: '130505 Clientes nacionales',
          opening_balance: 50000,
          closing_balance: 149000,
        }),
      );
      expect(section.movements[0]).toEqual({
        date: '2026-06-10',
        entry_number: 'AE-2026-000123',
        origin: 'Factura FE-1045',
        third_party: 'ACME S.A.S. · NIT 900123456-7',
        store: 'Tienda Centro',
        cost_center: null,
        description: 'Cartera FE-1045',
        debit: 119000,
        credit: 0,
        balance: 169000,
      });
      expect(section.movements[1].origin).toBe('Sin documento origen');
      expect(JSON.stringify(answer)).not.toContain('entry_id');
    });

    it('recorta los movimientos del chat, nunca los saldos, y ofrece exportar', async () => {
      const { deps, tools } = build();
      deps.reportsService.getAuxiliaryLedger.mockResolvedValue(LEDGER);

      const answer = await run(tools, 'get_subsidiary_ledger', {
        account_code: '1305',
        max_lines: 1,
      });

      expect(answer.accounts[0].movements).toHaveLength(1);
      expect(answer.accounts[0].closing_balance).toBe(149000);
      expect(answer.movements_shown).toBe(1);
      expect(answer.movements_total).toBe(2);
      expect(answer.next_step).toContain('export_subsidiary_ledger');
    });

    it('a una IA externa le entrega todo: el recorte y el aviso son de su página', async () => {
      const { deps, tools } = build();
      deps.reportsService.getAuxiliaryLedger.mockResolvedValue({
        ...LEDGER,
        accounts: [
          { ...LEDGER.accounts[0], lines: Array(260).fill(LEDGER.accounts[0].lines[0]) },
        ],
      });
      const ask = (args: Record<string, unknown> = {}) =>
        RequestContextService.runIsolated(
          { is_super_admin: false, is_owner: true, external_ai: true },
          () => run(tools, 'get_subsidiary_ledger', { account_code: '1305', ...args }),
        );

      const answer = await ask();
      expect(answer.accounts[0].movements).toHaveLength(260);
      expect(answer.movements_total).toBe(260);
      expect(answer).not.toHaveProperty('movements_shown');

      const some = await ask({ max_lines: 10 });
      expect(some).toMatchObject({ movements_shown: 10, movements_total: 260 });
      expect(some.next_step).not.toContain('export_subsidiary_ledger');
    });

    it('con más de 50 cuentas, cuenta como mostrados solo los movimientos que envía', async () => {
      const { deps, tools } = build();
      deps.reportsService.getAuxiliaryLedger.mockResolvedValue({
        ...LEDGER,
        accounts: Array.from({ length: 60 }, () => ({
          ...LEDGER.accounts[0],
          lines: [LEDGER.accounts[0].lines[0]],
        })),
      });

      const answer = await run(tools, 'get_subsidiary_ledger', { account_code: '1' });

      expect(answer.accounts).toHaveLength(50);
      expect(answer).toMatchObject({
        accounts_total: 60,
        movements_shown: 50,
        movements_total: 60,
      });
    });

    it('libro topado por el servicio → lo dice; los saldos siguen siendo del rango completo', async () => {
      const { deps, tools } = build();
      deps.reportsService.getAuxiliaryLedger.mockResolvedValue({ ...LEDGER, lines_truncated: true });

      const answer = await run(tools, 'get_subsidiary_ledger', { account_code: '1305' });

      expect(answer.movements_limit_note).toContain('más de 10.000 movimientos');
      expect(answer.totals).toEqual(LEDGER.totals);
    });

    it('sin cuenta ni tercero → pide uno, sin consultar', async () => {
      const { deps, tools } = build();
      const answer = await run(tools, 'get_subsidiary_ledger', {});
      expect(answer.error).toContain('Elige una cuenta, un tercero o un centro de costo');
      expect(deps.reportsService.getAuxiliaryLedger).not.toHaveBeenCalled();
    });
  });

  describe('export_journal_entries', () => {
    it('XLSX con columnas RT3, hoja «Filtros» y totales iguales a pantalla; sin confirmación', async () => {
      const { deps, tools } = build();
      deps.journalEntriesService.findAll
        .mockResolvedValueOnce({ data: [entry()], meta: { total: 2, total_pages: 2 } })
        .mockResolvedValueOnce({
          data: [
            entry({
              entry_number: 'MAN-2026-000001',
              entry_type: 'manual',
              entry_type_label: 'Manual',
              source_reference: null,
              total_debit: '5000.00',
              total_credit: '5000.00',
              source: { status: 'without_source', display: 'Sin documento origen', label: 'Sin documento origen' },
              accounting_entry_lines: [
                {
                  account: { code: '110505', name: 'Caja general' },
                  description: 'Ajuste',
                  debit_amount: '5000.00',
                  credit_amount: '0.00',
                  store_name: 'Tienda Centro',
                },
                {
                  account: { code: '530505', name: 'Gastos bancarios' },
                  description: 'Ajuste',
                  debit_amount: '0.00',
                  credit_amount: '5000.00',
                  store_name: 'Tienda Centro',
                },
              ],
            }),
          ],
          meta: { total: 2, total_pages: 2 },
        });

      const answer = await run(tools, 'export_journal_entries', {
        date_from: '2026-06-01',
        date_to: '2026-06-30',
        status: 'posted',
      });

      expect(deps.journalEntriesService.findAll).toHaveBeenNthCalledWith(1, {
        date_from: '2026-06-01',
        date_to: '2026-06-30',
        status: 'posted',
        page: 1,
        limit: 500,
        sort_by: 'id',
        sort_order: 'asc',
      });
      expect(deps.journalEntriesService.findAll).toHaveBeenCalledTimes(2);
      expect(answer.entries).toBe(2);
      expect(answer.lines).toBe(4);
      // Totales = suma de los asientos de la pantalla.
      expect(answer.totals).toEqual({ total_debit: 124000, total_credit: 124000 });
      expect(answer.s3_key).toMatch(/^vex-exports\/stores\/7\/.+asientos_contables_.+\.xlsx$/);
      expect(answer.note).toContain('vex_render_file');

      const buffer = deps.s3.uploadFile.mock.calls[0][0] as Buffer;
      const book = await readWorkbook(buffer);
      expect(book.names).toEqual(['Filtros', 'Asientos']);
      const lines = book.sheet('Asientos');
      expect(lines[0]).toEqual(RT3_HEADERS);
      expect(lines[1].slice(1, 16)).toEqual([
        'AE-2026-000123',
        'Venta',
        'Contabilizado',
        'Factura',
        'FE-1045',
        'FE-1045',
        '130505',
        'Clientes nacionales',
        'NIT',
        '900123456',
        '7',
        'ACME S.A.S.',
        'Tienda Centro',
        '',
        'Cartera FE-1045',
      ]);
      expect(lines[3][4]).toBe('Sin documento origen');
      const totals = lines[lines.length - 1];
      expect(totals[1]).toBe('Totales');
      expect(totals[16]).toBe(124000);
      expect(totals[17]).toBe(124000);
      const filters = book.sheet('Filtros').map((r) => `${r[0]}: ${r[1]}`);
      expect(filters).toEqual(
        expect.arrayContaining([
          'Desde: 2026-06-01',
          'Hasta: 2026-06-30',
          'Estado: Contabilizado',
          'Asientos: 2',
          'Líneas: 4',
        ]),
      );
      expect(JSON.stringify(lines)).not.toContain('901');
    });

    it('el archivo sale en orden de fecha aunque la página venga por id', async () => {
      const { deps, tools } = build();
      deps.journalEntriesService.findAll.mockResolvedValue({
        data: [
          entry({ entry_number: 'AE-2026-000200', entry_date: new Date('2026-06-20T00:00:00.000Z') }),
          entry({ entry_number: 'AE-2026-000100', entry_date: new Date('2026-06-05T00:00:00.000Z') }),
        ],
        meta: { total: 2, total_pages: 1 },
      });

      await run(tools, 'export_journal_entries', {});

      const lines = (await readWorkbook(deps.s3.uploadFile.mock.calls[0][0] as Buffer)).sheet('Asientos');
      expect(lines.slice(1, 5).map((r) => r[1])).toEqual([
        'AE-2026-000100',
        'AE-2026-000100',
        'AE-2026-000200',
        'AE-2026-000200',
      ]);
    });

    it('si lo leído no cuadra con el total de la pantalla → rechazo, sin archivo', async () => {
      const { deps, tools } = build();
      deps.journalEntriesService.findAll
        .mockResolvedValueOnce({ data: [entry()], meta: { total: 3, total_pages: 2 } })
        .mockResolvedValueOnce({ data: [entry()], meta: { total: 3, total_pages: 2 } });

      const answer = await run(tools, 'export_journal_entries', {});

      expect(answer.error).toContain('no cuadre con la pantalla');
      expect(deps.s3.uploadFile).not.toHaveBeenCalled();
    });

    it(`más de ${JOURNAL_EXPORT_LINE_CAP} líneas → rechazo, nunca un archivo recortado`, async () => {
      const { deps, tools } = build();
      const many = Array.from({ length: JOURNAL_EXPORT_LINE_CAP / 2 + 1 }, () => entry());
      deps.journalEntriesService.findAll.mockResolvedValue({
        data: many,
        meta: { total: many.length, total_pages: 1 },
      });

      const answer = await run(tools, 'export_journal_entries', {});

      expect(answer.error).toContain('no se exporta un archivo recortado');
      expect(deps.s3.uploadFile).not.toHaveBeenCalled();
    });

    it('filtro fuera de catálogo → error, sin consultar', async () => {
      const { deps, tools } = build();
      const answer = await run(tools, 'export_journal_entries', { status: 'borrado' });
      expect(answer.error).toContain('Estado no reconocido');
      expect(deps.journalEntriesService.findAll).not.toHaveBeenCalled();
    });

    it('sin asientos → error guiado, sin subir nada', async () => {
      const { deps, tools } = build();
      deps.journalEntriesService.findAll.mockResolvedValue({ data: [], meta: { total: 0, total_pages: 0 } });
      const answer = await run(tools, 'export_journal_entries', {});
      expect(answer.error).toBe('No hay asientos con esos filtros.');
      expect(deps.s3.uploadFile).not.toHaveBeenCalled();
    });
  });

  describe('export_subsidiary_ledger', () => {
    it('XLSX con saldo inicial, movimientos con saldo y saldo final; totales = pantalla', async () => {
      const { deps, tools } = build();
      deps.reportsService.getAuxiliaryLedger.mockResolvedValue(LEDGER);

      const answer = await run(tools, 'export_subsidiary_ledger', {
        account_code: '1305',
        date_from: '2026-06-01',
        date_to: '2026-06-30',
      });

      expect(answer.totals).toEqual(LEDGER.totals);
      expect(answer.movements).toBe(2);
      expect(answer.s3_key).toMatch(/^vex-exports\/stores\/7\/.+libro_auxiliar_.+\.xlsx$/);

      const book = await readWorkbook(deps.s3.uploadFile.mock.calls[0][0] as Buffer);
      expect(book.names).toEqual(['Filtros', 'Resumen', 'Libro auxiliar']);
      const rows = book.sheet('Libro auxiliar');
      expect(rows[0]).toEqual([...RT3_HEADERS, 'Saldo']);
      expect(rows[1][15]).toBe('Saldo inicial');
      expect(rows[1][18]).toBe(50000);
      expect(rows[2][1]).toBe('AE-2026-000123');
      expect(rows[2][9]).toBe('NIT');
      expect(rows[2][11]).toBe('7');
      expect(rows[2][18]).toBe(169000);
      expect(rows[3][4]).toBe('Sin documento origen');
      expect(rows[4][15]).toBe('Saldo final');
      expect(rows[4][18]).toBe(149000);
      const totals = rows[rows.length - 1];
      expect(totals[1]).toBe('Totales');
      expect(totals[16]).toBe(119000);
      expect(totals[17]).toBe(20000);
      expect(totals[18]).toBe(149000);
      const summary = book.sheet('Resumen');
      expect(summary[1]).toEqual(['130505', 'Clientes nacionales', 'Débito', 50000, 119000, 20000, 149000]);
    });

    it('libro que pasa el tope → rechazo, nunca un archivo recortado', async () => {
      const { deps, tools } = build();
      deps.reportsService.getAuxiliaryLedger.mockResolvedValue({ ...LEDGER, lines_truncated: true });

      const answer = await run(tools, 'export_subsidiary_ledger', { account_code: '1305' });

      expect(answer.error).toContain('no se exporta un archivo recortado');
      expect(deps.s3.uploadFile).not.toHaveBeenCalled();
    });

    it('fecha mal escrita → error claro, sin consultar', async () => {
      const { deps, tools } = build();
      const answer = await run(tools, 'export_subsidiary_ledger', {
        account_code: '1305',
        date_from: '01/06/2026',
      });
      expect(answer.error).toBe('date_from debe tener el formato AAAA-MM-DD.');
      expect(deps.reportsService.getAuxiliaryLedger).not.toHaveBeenCalled();
    });
  });
});
