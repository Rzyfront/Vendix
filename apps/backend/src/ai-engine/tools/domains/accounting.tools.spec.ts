import { RequestContextService } from '@common/context/request-context.service';
import {
  createAccountingTools,
  AccountingToolDeps,
} from './accounting.tools';
import { AIToolRegistry } from '../ai-tool-registry';
import { RegisteredTool } from '../interfaces/tool.interface';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';

/**
 * Paso 6 track A — contrato F-1 / F-9 / F-12 (reads P0 contables).
 * Paso 11 track A — contrato F-2..F-13 (writes contables + P1).
 *
 * Patrón canónico T4: (a) happy/sad con sad sin tocar deps, (b) snapshot de
 * salida con literales (`toEqual`, sin `.snap`), (c) forma
 * `{error, next_step}` en ES en los fallos guiados, (d) permiso declarado por
 * tool, (e) `readOnly: true` en los 11 reads sin `requiresConfirmation`,
 * `requiresConfirmation: true` + `preview` con sujeto humano en los 10
 * writes, con re-verificación en handler (el mundo pudo moverse entre
 * preview y apply).
 */
describe('accounting.tools · F-1 get_journal_entry / F-9 list_account_mappings / F-12 list_entry_failures', () => {
  const CONTEXT = { organization_id: 3, store_id: 7, user_id: 11 };

  const ENTITY_TAG = {
    id: 55,
    name: 'Tienda Centro SAS',
    tax_id: '900123456',
    fiscal_scope: 'STORE',
    operating_scope: 'STORE',
    store_id: 7,
  };

  function baseDeps(overrides: Record<string, any> = {}) {
    const deps = {
      reportsService: {},
      fiscalPeriodsService: {
        findAll: jest.fn(),
        findOne: jest.fn(),
        create: jest.fn(),
        close: jest.fn(),
      },
      journalEntriesService: {
        findAll: jest.fn(),
        findOne: jest.fn(),
        create: jest.fn(),
      },
      entryFlowService: { post: jest.fn(), void: jest.fn() },
      chartOfAccountsService: {
        findAll: jest.fn(),
        findOne: jest.fn(),
        findByCode: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      fiscalScopeService: {
        findFiscalAccountingEntityId: jest.fn().mockResolvedValue(55),
        findAccountingEntityDescription: jest.fn().mockResolvedValue({
          id: 55,
          name: 'Tienda Centro SAS',
          tax_id: '900123456',
          fiscal_scope: 'STORE',
          operating_scope: 'STORE',
          store_id: 7,
        }),
      },
      accountMappingService: {
        getMappings: jest.fn(),
        resolve: jest.fn(),
        bulkUpsertMappings: jest.fn(),
        resetToDefaults: jest.fn(),
      },
      entryFailureService: {
        listUnresolved: jest.fn(),
        findOne: jest.fn(),
        findOneForCurrentTenant: jest.fn(),
        enqueueRetry: jest.fn(),
        storeNamesForCurrentTenant: jest
          .fn()
          .mockResolvedValue(new Map([[7, 'Tienda Centro']])),
      },
      ...overrides,
    } as any;
    return { deps: deps as AccountingToolDeps, raw: deps };
  }

  function buildTools(overrides: Record<string, any> = {}) {
    const { deps, raw } = baseDeps(overrides);
    return { deps: raw, tools: createAccountingTools(deps) };
  }

  function getTool(tools: RegisteredTool[], name: string): RegisteredTool {
    const tool = tools.find((t) => t.name === name);
    if (!tool?.handler) throw new Error(`${name} sin handler`);
    return tool;
  }

  const run = async (
    tools: RegisteredTool[],
    name: string,
    args: Record<string, any>,
    context: Record<string, any> = CONTEXT,
  ) => JSON.parse(await getTool(tools, name).handler!(args, context as any));

  const WRITES = [
    'create_journal_entry',
    'post_journal_entry',
    'void_journal_entry',
    'create_fiscal_period',
    'close_fiscal_period',
    'create_puc_account',
    'update_puc_account',
    'update_account_mapping',
    'reset_account_mappings',
    'retry_entry_failure',
  ];

  const preview = async (
    tools: RegisteredTool[],
    name: string,
    args: Record<string, any>,
    context: Record<string, any> = CONTEXT,
  ) => {
    const tool = getTool(tools, name);
    if (!tool.preview) throw new Error(`${name} sin preview`);
    return tool.preview(args, context as any);
  };

  describe('registro', () => {
    it('expone exactamente los 21 tools del dominio accounting (11 reads + 10 writes)', () => {
      const { tools } = buildTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        'list_fiscal_periods',
        'get_income_statement',
        'get_balance_sheet',
        'get_trial_balance',
        'get_account_ledger',
        'get_vat_summary',
        'get_recent_journal_entries',
        'find_puc_account',
        'get_journal_entry',
        'list_account_mappings',
        'list_entry_failures',
        ...WRITES,
      ]);
      for (const tool of tools) {
        expect(tool.domain).toBe('accounting');
        expect(tool.version).toBe('1');
      }
    });

    it('(e) los 10 writes exigen confirmación + preview, sin readOnly', () => {
      const { tools } = buildTools();
      for (const name of WRITES) {
        const tool = getTool(tools, name);
        expect(tool.requiresConfirmation).toBe(true);
        expect(typeof tool.preview).toBe('function');
        expect(tool.readOnly).toBeUndefined();
        expect(tool.clientSide).toBeUndefined();
        expect(typeof tool.handler).toBe('function');
      }
    });

    it('(d) cada write declara el permiso de su ruta HTTP dueña', () => {
      const { tools } = buildTools();
      const expected: Record<string, string> = {
        create_journal_entry: 'store:accounting:journal_entries:create',
        post_journal_entry: 'store:accounting:journal_entries:post',
        void_journal_entry: 'store:accounting:journal_entries:void',
        create_fiscal_period: 'store:accounting:fiscal_periods:create',
        close_fiscal_period: 'store:accounting:fiscal_periods:update',
        create_puc_account: 'store:accounting:chart_of_accounts:create',
        update_puc_account: 'store:accounting:chart_of_accounts:update',
        update_account_mapping: 'store:accounting:account_mappings:update',
        reset_account_mappings: 'store:accounting:account_mappings:create',
        retry_entry_failure: 'store:accounting:journal_entries:update',
      };
      for (const [name, perm] of Object.entries(expected)) {
        expect(getTool(tools, name).requiredPermissions).toEqual([perm]);
      }
    });

    it('cada write cita su read habilitante en la descripción', () => {
      const { tools } = buildTools();
      const expected: Record<string, string[]> = {
        create_journal_entry: ['list_account_mappings', 'list_fiscal_periods'],
        post_journal_entry: ['get_journal_entry'],
        void_journal_entry: ['get_journal_entry'],
        create_fiscal_period: ['list_fiscal_periods'],
        close_fiscal_period: ['list_fiscal_periods'],
        create_puc_account: ['find_puc_account'],
        update_puc_account: ['find_puc_account'],
        update_account_mapping: ['list_account_mappings'],
        reset_account_mappings: ['list_account_mappings'],
        retry_entry_failure: ['list_entry_failures'],
      };
      for (const [name, markers] of Object.entries(expected)) {
        const description = getTool(tools, name).description;
        for (const marker of markers) {
          expect(description).toContain(marker);
        }
      }
    });

    it('F-1/F-12 exigen journal_entries:read y F-9 exige account_mappings:read', () => {
      const { tools } = buildTools();
      expect(
        getTool(tools, 'get_journal_entry').requiredPermissions,
      ).toEqual(['store:accounting:journal_entries:read']);
      expect(
        getTool(tools, 'list_entry_failures').requiredPermissions,
      ).toEqual(['store:accounting:journal_entries:read']);
      expect(
        getTool(tools, 'list_account_mappings').requiredPermissions,
      ).toEqual(['store:accounting:account_mappings:read']);
    });

    it('los 3 son reads puros: readOnly sin confirmación ni preview', () => {
      const { tools } = buildTools();
      for (const name of [
        'get_journal_entry',
        'list_account_mappings',
        'list_entry_failures',
      ]) {
        const tool = getTool(tools, name);
        expect(tool.readOnly).toBe(true);
        expect(tool.requiresConfirmation).toBeUndefined();
        expect(tool.preview).toBeUndefined();
        expect(tool.clientSide).toBeUndefined();
        expect(typeof tool.handler).toBe('function');
      }
    });

    it('solo F-1 declara requerido (entry_id)', () => {
      const { tools } = buildTools();
      expect(getTool(tools, 'get_journal_entry').requiredAlone).toEqual([
        'entry_id',
      ]);
      expect(
        getTool(tools, 'list_account_mappings').parameters.required,
      ).toBeUndefined();
      expect(
        getTool(tools, 'list_entry_failures').parameters.required,
      ).toBeUndefined();
    });
  });

  describe('get_journal_entry (F-1)', () => {
    const ENTRY_ROW = {
      id: 901,
      entry_number: 'AE-2026-000114',
      entry_date: new Date('2026-09-15T05:00:00.000Z'),
      entry_type: 'auto_payment',
      status: 'posted',
      description: 'Pago POS multi-medio orden #4821',
      source_type: 'payment.received',
      source_id: 4821,
      store: { name: 'Tienda Centro' },
      fiscal_period: { name: 'Septiembre 2026' },
      total_debit: 33000,
      total_credit: 33000,
      accounting_entry_lines: [
        {
          account: {
            code: '1105',
            name: 'Caja',
            account_type: 'asset',
            nature: 'debit',
          },
          debit_amount: 30000,
          credit_amount: 0,
          description: 'Efectivo orden #4821',
          third_party_name: null,
          third_party_tax_id: null,
        },
        {
          account: {
            code: '1355',
            name: 'Anticipo impuestos retefuente',
            account_type: 'asset',
            nature: 'debit',
          },
          debit_amount: 3000,
          credit_amount: 0,
          description: 'Rete sufrida cliente agente',
          third_party_name: 'Cliente Agente SAS',
          third_party_tax_id: '900999111',
        },
        {
          account: {
            code: '4135',
            name: 'Ventas',
            account_type: 'revenue',
            nature: 'credit',
          },
          debit_amount: 0,
          credit_amount: 33000,
          description: null,
          third_party_name: null,
          third_party_tax_id: null,
        },
      ],
    };

    it('(b) happy: snapshot exacto con balance y tercero', async () => {
      const { deps, tools } = buildTools();
      deps.journalEntriesService.findOne.mockResolvedValue(ENTRY_ROW);

      const answer = await run(tools, 'get_journal_entry', { entry_id: 901 });

      expect(deps.journalEntriesService.findOne).toHaveBeenCalledWith(901);
      expect(answer).toEqual({
        accounting_entity: ENTITY_TAG,
        entry: {
          id: 901,
          entry_number: 'AE-2026-000114',
          entry_date: '2026-09-15',
          entry_type: 'auto_payment',
          status: 'posted',
          description: 'Pago POS multi-medio orden #4821',
          source: { type: 'payment.received', id: 4821 },
          store: 'Tienda Centro',
          fiscal_period: 'Septiembre 2026',
          total_debit: 33000,
          total_credit: 33000,
          is_balanced: true,
          lines: [
            {
              account_code: '1105',
              account_name: 'Caja',
              account_type: 'asset',
              nature: 'debit',
              debit: 30000,
              credit: 0,
              description: 'Efectivo orden #4821',
              third_party: null,
              third_party_tax_id: null,
            },
            {
              account_code: '1355',
              account_name: 'Anticipo impuestos retefuente',
              account_type: 'asset',
              nature: 'debit',
              debit: 3000,
              credit: 0,
              description: 'Rete sufrida cliente agente',
              third_party: 'Cliente Agente SAS',
              third_party_tax_id: '900999111',
            },
            {
              account_code: '4135',
              account_name: 'Ventas',
              account_type: 'revenue',
              nature: 'credit',
              debit: 0,
              credit: 33000,
              description: null,
              third_party: null,
              third_party_tax_id: null,
            },
          ],
          lines_count: 3,
        },
      });
    });

    it('corta las líneas y dice el total real', async () => {
      const { deps, tools } = buildTools();
      deps.journalEntriesService.findOne.mockResolvedValue({
        ...ENTRY_ROW,
        accounting_entry_lines: Array.from(
          { length: 150 },
          () => ENTRY_ROW.accounting_entry_lines[0],
        ),
      });

      const answer = await run(tools, 'get_journal_entry', { entry_id: 901 });

      expect(answer.entry.lines).toHaveLength(100);
      expect(answer.entry.lines_count).toBe(150);
      expect(answer.total).toBe(150);
      expect(answer.has_more).toBe(true);
    });

    it('(a) sad: entry_id inválido → {error, next_step} y cero queries', async () => {
      const { deps, tools } = buildTools();

      const answer = await run(tools, 'get_journal_entry', {
        entry_id: 'abc',
      });

      expect(answer.error).toContain('entry_id inválido');
      expect(answer.next_step).toContain('get_recent_journal_entries');
      expect(deps.journalEntriesService.findOne).not.toHaveBeenCalled();
    });

    it('(c) asiento inexistente → {error} del guard, sin next_step inventado', async () => {
      const { deps, tools } = buildTools();
      deps.journalEntriesService.findOne.mockRejectedValue(
        new Error('ACC_FIND_002'),
      );

      const answer = await run(tools, 'get_journal_entry', { entry_id: 404 });

      expect(answer).toEqual({
        error: 'No se pudo completar por un fallo interno.',
      });
    });
  });

  describe('list_account_mappings (F-9)', () => {
    const MAPPINGS = [
      {
        mapping_key: 'invoice.validated.vat_payable',
        account_code: '240802',
        account_id: 88,
        description: 'IVA generado en ventas',
        source: 'organization',
      },
      {
        mapping_key: 'payment.received.cash',
        account_code: '110501',
        account_id: 12,
        description: 'Caja general tienda centro',
        source: 'store',
      },
      {
        mapping_key: 'withholding.suffered.retefuente_receivable',
        account_code: '135510',
        account_id: undefined,
        description: 'Anticipo retefuente sufrida',
        source: 'default',
      },
    ];

    it('(b) happy: snapshot con cascada store/organization/default', async () => {
      const { deps, tools } = buildTools();
      deps.accountMappingService.getMappings.mockResolvedValue(MAPPINGS);

      const answer = await run(tools, 'list_account_mappings', {});

      expect(deps.accountMappingService.getMappings).toHaveBeenCalledWith(
        3,
        undefined,
        7,
      );
      expect(answer).toEqual({
        accounting_entity: ENTITY_TAG,
        summary: '3 mapeo(s) efectivo(s)',
        filters: { prefix: null },
        mappings: [
          {
            mapping_key: 'invoice.validated.vat_payable',
            account_code: '240802',
            account_id: 88,
            description: 'IVA generado en ventas',
            source: 'organization',
          },
          {
            mapping_key: 'payment.received.cash',
            account_code: '110501',
            account_id: 12,
            description: 'Caja general tienda centro',
            source: 'store',
          },
          {
            mapping_key: 'withholding.suffered.retefuente_receivable',
            account_code: '135510',
            account_id: null,
            description: 'Anticipo retefuente sufrida',
            source: 'default',
          },
        ],
        mappings_total: 3,
        mappings_omitted: 0,
        notes:
          'source indica la cascada: store = override de tienda, organization = base de organización, default = default del sistema.',
      });
    });

    it('prefix se propaga al service como filtro', async () => {
      const { deps, tools } = buildTools();
      deps.accountMappingService.getMappings.mockResolvedValue([MAPPINGS[0]]);

      const answer = await run(tools, 'list_account_mappings', {
        prefix: 'invoice.',
      });

      expect(deps.accountMappingService.getMappings).toHaveBeenCalledWith(
        3,
        'invoice.',
        7,
      );
      expect(answer.filters).toEqual({ prefix: 'invoice.' });
      expect(answer.mappings).toHaveLength(1);
    });

    it('(a) sad: sin organización → {error, next_step} y cero queries', async () => {
      const { deps, tools } = buildTools();

      const answer = await run(
        tools,
        'list_account_mappings',
        {},
        { store_id: 7 },
      );

      expect(answer.error).toContain('Sin organización en contexto');
      expect(answer.next_step).toBeDefined();
      expect(deps.accountMappingService.getMappings).not.toHaveBeenCalled();
    });
  });

  describe('list_entry_failures (F-12)', () => {
    const FAILURES = [
      {
        id: 77,
        handler_key: 'payment.received',
        source_type: 'payment.received',
        source_id: 4821,
        store_id: 7,
        event_payload: { source_type: 'payment.received', document_number: 'FV-1024' },
        // Caso QUI-576: rama sin factura debita bruto + DR 1355 → desbalance
        // igual a la retención. La tool lo expone tal cual; el reintento (F-13)
        // lo cita, no lo recalcula.
        error_message:
          'Unbalanced entry: debit=33000, credit=30000, difference=3000',
        attempt_count: 3,
        created_at: new Date('2026-09-15T10:00:00.000Z'),
      },
      {
        id: 78,
        handler_key: 'purchase_order.received',
        source_type: 'purchase_order.received',
        source_id: 55,
        store_id: null,
        error_message: 'No open fiscal period covers entry_date 2026-09-15',
        attempt_count: 1,
        created_at: new Date('2026-09-16T10:00:00.000Z'),
      },
    ];

    it('(b) happy: snapshot con fallo QUI-576 y next_step a F-13', async () => {
      const { deps, tools } = buildTools();
      deps.entryFailureService.listUnresolved.mockResolvedValue({
        data: FAILURES,
        total: 2,
        page: 1,
        limit: 20,
      });

      const answer = await run(tools, 'list_entry_failures', {});

      expect(deps.entryFailureService.listUnresolved).toHaveBeenCalledWith(
        1,
        20,
      );
      expect(answer).toEqual({
        accounting_entity: ENTITY_TAG,
        summary: '2 fallo(s) de contabilización sin resolver',
        failures: [
          {
            failure_ref: 77,
            label: 'Pago FV-1024 · Tienda Centro · 2026-09-15',
            event: 'Pago',
            document: 'FV-1024',
            store: 'Tienda Centro',
            error_message:
              'Unbalanced entry: debit=33000, credit=30000, difference=3000',
            attempt_count: 3,
            created_at: '2026-09-15',
          },
          {
            failure_ref: 78,
            label: 'Orden de compra · Organización (sin tienda) · 2026-09-16',
            event: 'Orden de compra',
            document: null,
            store: 'Organización (sin tienda)',
            error_message:
              'No open fiscal period covers entry_date 2026-09-15',
            attempt_count: 1,
            created_at: '2026-09-16',
          },
        ],
        page: 1,
        limit: 20,
        total_unresolved: 2,
        next_step:
          'Para reintentar un fallo usa retry_entry_failure con su failure_ref; al usuario nómbralo por su label (evento, documento, tienda y fecha), nunca por números internos. Si el error menciona periodo cerrado o cuenta inexistente, resuelve eso primero.',
      });
      expect(
        deps.entryFailureService.storeNamesForCurrentTenant,
      ).toHaveBeenCalledWith([7]);
    });

    it('R4 · DT-68: lo visible del fallo no trae id del fallo, de la tienda ni del documento', async () => {
      const { deps, tools } = buildTools();
      deps.entryFailureService.listUnresolved.mockResolvedValue({
        data: FAILURES,
        total: 2,
        page: 1,
        limit: 20,
      });

      const answer = await run(tools, 'list_entry_failures', {});

      for (const f of answer.failures) {
        expect(f).not.toHaveProperty('id');
        expect(f).not.toHaveProperty('store_id');
        expect(f).not.toHaveProperty('source');
        expect(f.label).not.toMatch(/#|\b(77|78|4821|55|7)\b/);
      }
      expect(answer.next_step).not.toContain('citando su id');
    });

    it('FQ1 fix3 · DT-68: error_message con ids sale sin ellos y conserva la descripción', async () => {
      const { deps, tools } = buildTools();
      const RAW = [
        'Accounting entity #3 does not belong to store #7',
        'Unable to resolve accounting entity for organization #12',
        'Refund #812 has unexplained fiscal residual',
        'Missing mapping (store_id=7, order_id: 4821) for debit=33000',
        'Retained account requires recovery of events [4821, 4822]',
        'Invalid amount in row 15 of 9f1c2d3e-1a2b-4c3d-8e9f-0a1b2c3d4e5f',
        "Account code '130505' not found in chart of accounts",
      ];
      deps.entryFailureService.listUnresolved.mockResolvedValue({
        data: RAW.map((error_message, i) => ({
          ...FAILURES[0],
          id: 90 + i,
          error_message,
        })),
        total: RAW.length,
        page: 1,
        limit: 20,
      });

      const answer = await run(tools, 'list_entry_failures', {});
      const shown = answer.failures.map((f: any) => f.error_message);

      expect(shown).toEqual([
        'Accounting entity el documento does not belong to Tienda Centro',
        'Unable to resolve accounting entity for tu organización',
        'Refund el documento has unexplained fiscal residual',
        'Missing mapping (Tienda Centro, el documento) for debit=33000',
        'Retained account requires recovery of events (los documentos)',
        'Invalid amount in el registro of el documento',
        "Account code '130505' not found in chart of accounts",
      ]);
      for (const message of shown) {
        expect(message).not.toMatch(/#|\b(3|7|12|812|4821|4822|15)\b|_id|9f1c2d3e/);
      }
    });

    it('sin fallos → summary en cero y sin next_step', async () => {
      const { deps, tools } = buildTools();
      deps.entryFailureService.listUnresolved.mockResolvedValue({
        data: [],
        total: 0,
        page: 1,
        limit: 20,
      });

      const answer = await run(tools, 'list_entry_failures', {});

      expect(answer.summary).toContain('No hay fallos');
      expect(answer.failures).toEqual([]);
      expect(answer.next_step).toBeUndefined();
    });
  });

  describe('create_journal_entry (F-2)', () => {
    const PERIOD_OPEN = {
      id: 5,
      name: 'Septiembre 2026',
      start_date: new Date('2026-09-01'),
      end_date: new Date('2026-09-30'),
      status: 'open',
    };
    const ACCOUNTS: Record<string, any> = {
      '1105': {
        id: 12,
        code: '1105',
        name: 'Caja',
        accepts_entries: true,
      },
      '4295': {
        id: 99,
        code: '4295',
        name: 'Ingresos diversos',
        accepts_entries: true,
      },
    };
    const DRAFT_ARGS = {
      fiscal_period_id: 5,
      entry_date: '2026-09-15',
      description: 'Ajuste de caja septiembre',
      lines: [
        { account_code: '1105', debit: 50000, credit: 0 },
        { account_code: '4295', debit: 0, credit: 50000 },
      ],
    };

    function mockHappy(deps: any) {
      deps.fiscalPeriodsService.findOne.mockResolvedValue(PERIOD_OPEN);
      deps.chartOfAccountsService.findByCode.mockImplementation(
        async (code: string) => ACCOUNTS[code] ?? null,
      );
      return deps;
    }

    it('(b) preview happy: sujeto humano + líneas + totales', async () => {
      const { deps, tools } = buildTools();
      mockHappy(deps);

      const result = await preview(tools, 'create_journal_entry', DRAFT_ARGS);

      expect(result).toEqual({
        status: 'ok',
        target: 'Ajuste de caja septiembre',
        changes: [
          {
            field: 'line.1105',
            label: '1105 Caja',
            from: null,
            to: 'Débito 50000',
          },
          {
            field: 'line.4295',
            label: '4295 Ingresos diversos',
            from: null,
            to: 'Crédito 50000',
          },
          {
            field: 'totals',
            label: 'Totales débito = crédito',
            from: null,
            to: '50000 (periodo Septiembre 2026)',
          },
        ],
        message:
          'Se creará en estado borrador: no afecta reportes hasta que se postee con post_journal_entry.',
        domain: 'accounting',
      });
    });

    it('(b) handler happy: crea en borrador vía el servicio dueño', async () => {
      const { deps, tools } = buildTools();
      mockHappy(deps);
      deps.journalEntriesService.create.mockResolvedValue({
        id: 901,
        entry_number: 'MAN-2026-000001',
        entry_date: new Date('2026-09-15T05:00:00.000Z'),
        status: 'draft',
        description: 'Ajuste de caja septiembre',
        total_debit: 50000,
        total_credit: 50000,
      });

      const answer = await run(tools, 'create_journal_entry', DRAFT_ARGS);

      expect(deps.journalEntriesService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          fiscal_period_id: 5,
          lines: [
            expect.objectContaining({ account_id: 12, debit_amount: 50000 }),
            expect.objectContaining({ account_id: 99, credit_amount: 50000 }),
          ],
        }),
      );
      expect(answer).toEqual({
        accounting_entity: ENTITY_TAG,
        created: {
          id: 901,
          entry_number: 'MAN-2026-000001',
          entry_date: '2026-09-15',
          status: 'draft',
          description: 'Ajuste de caja septiembre',
          total_debit: 50000,
          total_credit: 50000,
        },
        next_step:
          'Asiento creado en borrador. Para contabilizarlo usa post_journal_entry citando este ID.',
        verificado: false,
        nota: expect.stringContaining('No lo repitas'),
      });
    });

    it('desbalanceado → preview error (sin proponer) y handler {error, next_step} sin crear', async () => {
      const { deps, tools } = buildTools();
      mockHappy(deps);
      const bad = {
        ...DRAFT_ARGS,
        lines: [
          { account_code: '1105', debit: 50000, credit: 0 },
          { account_code: '4295', debit: 0, credit: 49999 },
        ],
      };

      const previewResult = await preview(tools, 'create_journal_entry', bad);
      expect(previewResult.status).toBe('error');
      expect(previewResult.message).toContain('desbalanceado');

      const answer = await run(tools, 'create_journal_entry', bad);
      expect(answer.error).toContain('desbalanceado');
      expect(answer.next_step).toContain('±0.001');
      expect(deps.journalEntriesService.create).not.toHaveBeenCalled();
    });

    it('(c) periodo cerrado → {error, next_step}, sin crear', async () => {
      const { deps, tools } = buildTools();
      mockHappy(deps);
      deps.fiscalPeriodsService.findOne.mockResolvedValue({
        ...PERIOD_OPEN,
        status: 'closed',
      });

      const answer = await run(tools, 'create_journal_entry', DRAFT_ARGS);

      expect(answer.error).toContain('está closed');
      expect(answer.next_step).toContain('list_fiscal_periods');
      expect(deps.journalEntriesService.create).not.toHaveBeenCalled();
    });

    it('(c) cuenta inexistente → {error, next_step} con find_puc_account', async () => {
      const { deps, tools } = buildTools();
      mockHappy(deps);
      deps.chartOfAccountsService.findByCode.mockImplementation(
        async (code: string) =>
          code === '1105' ? ACCOUNTS['1105'] : null,
      );

      const answer = await run(tools, 'create_journal_entry', DRAFT_ARGS);

      expect(answer.error).toContain('4295');
      expect(answer.next_step).toContain('find_puc_account');
      expect(deps.journalEntriesService.create).not.toHaveBeenCalled();
    });

    it('(a) sad: args inválidos no tocan services', async () => {
      const { deps, tools } = buildTools();

      const answer = await run(tools, 'create_journal_entry', {
        fiscal_period_id: 'x',
        lines: [{ account_code: '1105', debit: 1, credit: 0 }],
      });

      expect(answer.error).toContain('fiscal_period_id inválido');
      expect(deps.fiscalPeriodsService.findOne).not.toHaveBeenCalled();
      expect(
        deps.chartOfAccountsService.findByCode,
      ).not.toHaveBeenCalled();
      expect(deps.journalEntriesService.create).not.toHaveBeenCalled();
    });

    it('QUI-1112: sin concepto (nota de contabilidad) → preview error y handler sin crear', async () => {
      const { deps, tools } = buildTools();
      const { description: _omit, ...noConcept } = DRAFT_ARGS as any;

      const previewResult = await preview(tools, 'create_journal_entry', noConcept);
      expect(previewResult.status).toBe('error');
      expect(previewResult.message).toContain('Falta el concepto');

      const answer = await run(tools, 'create_journal_entry', {
        ...noConcept,
        description: '   ',
      });
      expect(answer.error).toContain('nota de contabilidad');
      expect(deps.journalEntriesService.create).not.toHaveBeenCalled();
    });
  });

  describe('circuito de confirmación vía registry (F-2)', () => {
    const ARGS = {
      fiscal_period_id: 5,
      entry_date: '2026-09-15',
      description: 'Ajuste de caja septiembre',
      lines: [
        { account_code: '1105', debit: 50000, credit: 0 },
        { account_code: '4295', debit: 0, credit: 50000 },
      ],
    };

    function buildRegistry(confirmations: {
      issue: jest.Mock;
      redeem: jest.Mock;
    }) {
      const { deps, tools } = buildTools();
      deps.fiscalPeriodsService.findOne.mockResolvedValue({
        id: 5,
        name: 'Septiembre 2026',
        status: 'open',
      });
      deps.chartOfAccountsService.findByCode.mockImplementation(
        async (code: string) =>
          ({
            '1105': { id: 12, code: '1105', name: 'Caja', accepts_entries: true },
            '4295': {
              id: 99,
              code: '4295',
              name: 'Ingresos diversos',
              accepts_entries: true,
            },
          })[code] ?? null,
      );
      deps.journalEntriesService.create.mockResolvedValue({
        id: 901,
        entry_number: 'MAN-2026-000001',
        entry_date: new Date('2026-09-15T05:00:00.000Z'),
        status: 'draft',
        description: 'Ajuste de caja septiembre',
        total_debit: 50000,
        total_credit: 50000,
      });
      const registry = new AIToolRegistry(confirmations as any);
      registry.register(getTool(tools, 'create_journal_entry'));
      return { deps, registry };
    }

    let contextSpy: jest.SpyInstance;
    beforeEach(() => {
      contextSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({
          ...CONTEXT,
          permissions: ['store:accounting:journal_entries:create'],
          roles: [],
        } as any);
    });
    afterEach(() => {
      contextSpy.mockRestore();
    });

    it('sin token → AI_AGENT_005 porta diff + token', async () => {
      const confirmations = {
        issue: jest.fn().mockResolvedValue('tok-1'),
        redeem: jest.fn(),
      };
      const { registry } = buildRegistry(confirmations);

      const failure: VendixHttpException = await registry
        .executeTool('create_journal_entry', ARGS)
        .catch((error) => error);

      expect(failure).toBeInstanceOf(VendixHttpException);
      expect(failure.errorCode).toBe('AI_AGENT_005');
      const body = failure.getResponse() as any;
      expect(body.details.confirmation_token).toBe('tok-1');
      expect(body.details.preview.status).toBe('ok');
      expect(body.details.preview.target).toContain('Ajuste de caja');
      expect(confirmations.issue).toHaveBeenCalledWith(
        'create_journal_entry',
        expect.objectContaining({ fiscal_period_id: 5 }),
        11,
      );
    });

    it('doble apply aplica una sola vez', async () => {
      const confirmations = {
        issue: jest.fn(),
        redeem: jest
          .fn()
          .mockResolvedValueOnce('ok')
          .mockResolvedValueOnce('expired'),
      };
      const { deps, registry } = buildRegistry(confirmations);

      const first = await registry.executeTool('create_journal_entry', ARGS, {
        confirmationToken: 'tok-1',
      });
      expect(JSON.parse(first).created.id).toBe(901);

      const failure: VendixHttpException = await registry
        .executeTool('create_journal_entry', ARGS, {
          confirmationToken: 'tok-1',
        })
        .catch((error) => error);

      expect(failure.errorCode).toBe('AI_AGENT_005');
      expect(deps.journalEntriesService.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('post_journal_entry (F-3) / void_journal_entry (F-4)', () => {
    const DRAFT = {
      id: 901,
      entry_number: 'MAN-2026-000001',
      status: 'draft',
      description: 'Ajuste de caja septiembre',
      total_debit: 50000,
      total_credit: 50000,
      fiscal_period: { name: 'Septiembre 2026' },
    };
    const POSTED = { ...DRAFT, status: 'posted' };

    it('F-3 preview happy cita número + descripción humana', async () => {
      const { deps, tools } = buildTools();
      deps.journalEntriesService.findOne.mockResolvedValue(DRAFT);

      const result = await preview(tools, 'post_journal_entry', {
        entry_id: 901,
      });

      expect(result).toEqual({
        status: 'ok',
        target: 'MAN-2026-000001 — Ajuste de caja septiembre',
        changes: [
          { field: 'status', label: 'Estado', from: 'draft', to: 'posted' },
          {
            field: 'totals',
            label: 'Totales débito = crédito',
            from: null,
            to: '50000 (Septiembre 2026)',
          },
        ],
        message:
          'Al postear, el asiento empieza a afectar balance, P&G y auxiliares. Solo procede si el periodo sigue abierto.',
        domain: 'accounting',
      });
    });

    it('F-3 handler happy postea vía JournalEntryFlowService', async () => {
      const { deps, tools } = buildTools();
      deps.journalEntriesService.findOne.mockResolvedValue(DRAFT);
      deps.entryFlowService.post.mockResolvedValue(POSTED);

      const answer = await run(tools, 'post_journal_entry', { entry_id: 901 });

      expect(deps.entryFlowService.post).toHaveBeenCalledWith(901);
      expect(answer.posted.status).toBe('posted');
      expect(answer.accounting_entity).toEqual(ENTITY_TAG);
    });

    it('F-3 preview: un periodo que no está abierto no llega a la tarjeta', async () => {
      const { deps, tools } = buildTools();
      deps.journalEntriesService.findOne.mockResolvedValue({
        ...DRAFT,
        fiscal_period: { name: 'Agosto 2026', status: 'closed' },
      });

      const result = await preview(tools, 'post_journal_entry', { entry_id: 901 });

      expect(result.status).toBe('error');
      expect(result.message).toContain('Agosto 2026');
      expect(result.message).toContain('list_fiscal_periods');
    });

    it('F-3 handler: el rechazo del servicio lleva código; un fallo interno no', async () => {
      const { deps, tools } = buildTools();
      deps.journalEntriesService.findOne.mockResolvedValue(DRAFT);
      deps.entryFlowService.post.mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.FISCAL_PERIOD_NOT_OPEN),
      );
      const refused = await run(tools, 'post_journal_entry', { entry_id: 901 });
      expect(refused.error_code).toBe('FISCAL_PERIOD_NOT_OPEN');
      expect(refused.next_step).toContain('list_fiscal_periods');

      deps.entryFlowService.post.mockRejectedValueOnce(new Error('timeout'));
      const unknown = await run(tools, 'post_journal_entry', { entry_id: 901 });
      expect(unknown.error_code).toBeUndefined();
      expect(JSON.stringify(unknown)).not.toContain('no se posteó');
    });

    it('F-3 re-verifica: si ya no es draft → {error, next_step}, post intacto', async () => {
      const { deps, tools } = buildTools();
      deps.journalEntriesService.findOne.mockResolvedValue(POSTED);

      const previewResult = await preview(tools, 'post_journal_entry', {
        entry_id: 901,
      });
      expect(previewResult.status).toBe('error');
      expect(previewResult.message).toContain('posted');

      const answer = await run(tools, 'post_journal_entry', { entry_id: 901 });
      expect(answer.error).toContain('ya no está en borrador');
      expect(answer.next_step).toContain('get_journal_entry');
      expect(deps.entryFlowService.post).not.toHaveBeenCalled();
    });

    // FV2 · TV2: anular exige motivo y período abierto.
    const OPEN_POSTED = {
      ...POSTED,
      status: 'posted',
      fiscal_period: { name: 'Septiembre 2026', status: 'open' },
    };
    const CLOSED_POSTED = {
      ...OPEN_POSTED,
      fiscal_period: { name: 'Agosto 2026', status: 'closed' },
    };
    const REASON = 'Se registró dos veces la misma venta';

    it('F-4 preview warning: anuncia la reversión y el motivo, con nombres (sin ids)', async () => {
      const { deps, tools } = buildTools();
      deps.journalEntriesService.findOne.mockResolvedValue(OPEN_POSTED);

      const result = await preview(tools, 'void_journal_entry', {
        entry_id: 901,
        reason: REASON,
      });

      expect(result.status).toBe('warning');
      expect(result.target).toBe('MAN-2026-000001 — Ajuste de caja septiembre');
      expect(result.changes).toEqual([
        { field: 'status', label: 'Estado del asiento', from: 'Contabilizado', to: 'Anulado' },
        {
          field: 'reversal',
          label: 'Asiento de reversión',
          from: null,
          to: expect.stringContaining('efecto neto cero'),
        },
        { field: 'reason', label: 'Motivo', from: null, to: REASON },
      ]);
      expect(JSON.stringify(result)).not.toContain('901');
      expect(deps.entryFlowService.void).not.toHaveBeenCalled();
    });

    it('F-4 handler happy anula vía flow con el motivo y reporta el reverso', async () => {
      const { deps, tools } = buildTools();
      deps.journalEntriesService.findOne.mockResolvedValue(OPEN_POSTED);
      deps.entryFlowService.void.mockResolvedValue({
        ...OPEN_POSTED,
        status: 'voided',
      });
      deps.journalEntriesService.findAll.mockResolvedValue({
        data: [
          {
            id: 902,
            entry_number: 'AE-2026-000115',
            source: { reversal_of_entry_number: 'MAN-2026-000001' },
          },
        ],
      });

      const answer = await run(tools, 'void_journal_entry', {
        entry_id: 901,
        reason: REASON,
      });

      expect(deps.entryFlowService.void).toHaveBeenCalledWith(901, {
        reason: REASON,
      });
      expect(answer.voided).toEqual({
        entry_number: 'MAN-2026-000001',
        status: 'Anulado',
        reason: REASON,
        reversal_entry_number: 'AE-2026-000115',
      });
    });

    it('F-4 resuelve el asiento por su número, como lo nombra la persona', async () => {
      const { deps, tools } = buildTools();
      deps.journalEntriesService.findAll.mockResolvedValue({
        data: [{ id: 901, entry_number: 'MAN-2026-000001' }],
      });
      deps.journalEntriesService.findOne.mockResolvedValue(OPEN_POSTED);

      const result = await preview(tools, 'void_journal_entry', {
        entry_number: 'man-2026-000001',
        reason: REASON,
      });

      expect(result.status).toBe('warning');
      expect(deps.journalEntriesService.findOne).toHaveBeenCalledWith(901);
    });

    it('F-4 sad: sin motivo → rechazo en preview y handler, void intacto', async () => {
      const { deps, tools } = buildTools();
      deps.journalEntriesService.findOne.mockResolvedValue(OPEN_POSTED);

      const result = await preview(tools, 'void_journal_entry', { entry_id: 901 });
      expect(result.status).toBe('error');
      expect(result.message).toContain('hace falta el motivo');

      const answer = await run(tools, 'void_journal_entry', {
        entry_id: 901,
        reason: '  ',
      });
      expect(answer.error).toContain('hace falta el motivo');
      expect(deps.entryFlowService.void).not.toHaveBeenCalled();
    });

    it('F-4 sad: período cerrado → rechazo claro, void intacto', async () => {
      const { deps, tools } = buildTools();
      deps.journalEntriesService.findOne.mockResolvedValue(CLOSED_POSTED);

      const result = await preview(tools, 'void_journal_entry', {
        entry_id: 901,
        reason: REASON,
      });
      expect(result.status).toBe('error');
      expect(result.message).toBe(
        'El asiento MAN-2026-000001 es del período Agosto 2026, que está cerrado. Desde Vex solo se anulan asientos de un período abierto.',
      );

      const answer = await run(tools, 'void_journal_entry', {
        entry_id: 901,
        reason: REASON,
      });
      expect(answer.error).toContain('que está cerrado');
      expect(answer.next_step).toContain('reabra el período');
      expect(deps.entryFlowService.void).not.toHaveBeenCalled();
    });

    it('F-4 sad: borrador no se anula → error, void intacto', async () => {
      const { deps, tools } = buildTools();
      deps.journalEntriesService.findOne.mockResolvedValue({
        ...DRAFT,
        fiscal_period: { name: 'Septiembre 2026', status: 'open' },
      });

      const answer = await run(tools, 'void_journal_entry', {
        entry_id: 901,
        reason: REASON,
      });

      expect(answer.error).toContain('solo se anulan asientos contabilizados');
      expect(deps.entryFlowService.void).not.toHaveBeenCalled();
    });

    it('F-4 contrato: escritura contable irreversible (nunca en lote) y exige motivo', () => {
      const { tools } = buildTools();
      const tool = getTool(tools, 'void_journal_entry');
      expect(tool.requiresConfirmation).toBe(true);
      expect(tool.irreversible).toBe(true);
      expect(tool.fiscalResponsibility).toBe('standard');
      expect(tool.parameters.required).toEqual(['reason']);
    });
  });

  describe('create_fiscal_period (F-5) / close_fiscal_period (F-6)', () => {
    const PERIOD_ARGS = {
      name: 'Octubre 2026',
      start_date: '2026-10-01',
      end_date: '2026-10-31',
    };

    it('F-5 preview + handler happy', async () => {
      const { deps, tools } = buildTools();
      deps.fiscalPeriodsService.findAll.mockResolvedValue([]);
      deps.fiscalPeriodsService.create.mockResolvedValue({
        id: 10,
        name: 'Octubre 2026',
        start_date: new Date('2026-10-01'),
        end_date: new Date('2026-10-31'),
        status: 'open',
        _count: { accounting_entries: 0 },
      });

      const previewResult = await preview(
        tools,
        'create_fiscal_period',
        PERIOD_ARGS,
      );
      expect(previewResult).toEqual({
        status: 'ok',
        target: 'Periodo fiscal "Octubre 2026"',
        changes: [
          {
            field: 'range',
            label: 'Rango',
            from: null,
            to: '2026-10-01 a 2026-10-31',
          },
          { field: 'status', label: 'Estado inicial', from: null, to: 'open' },
        ],
        domain: 'accounting',
      });

      const answer = await run(tools, 'create_fiscal_period', PERIOD_ARGS);
      expect(deps.fiscalPeriodsService.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Octubre 2026' }),
      );
      expect(answer.created).toEqual({
        id: 10,
        name: 'Octubre 2026',
        start_date: '2026-10-01',
        end_date: '2026-10-31',
        status: 'open',
        entries_count: 0,
      });
    });

    it('F-5 solape → preview error, create intacto', async () => {
      const { deps, tools } = buildTools();
      deps.fiscalPeriodsService.findAll.mockResolvedValue([
        {
          id: 9,
          name: 'Septiembre 2026',
          start_date: new Date('2026-09-01'),
          end_date: new Date('2026-10-15'),
          status: 'open',
        },
      ]);

      const result = await preview(tools, 'create_fiscal_period', PERIOD_ARGS);

      expect(result.status).toBe('error');
      expect(result.message).toContain('solapa');
      expect(deps.fiscalPeriodsService.create).not.toHaveBeenCalled();
    });

    it('F-6 preview warning con frase de consecuencia + handler happy', async () => {
      const { deps, tools } = buildTools();
      deps.fiscalPeriodsService.findOne.mockResolvedValue({
        id: 5,
        name: 'Septiembre 2026',
        start_date: new Date('2026-09-01'),
        end_date: new Date('2026-09-30'),
        status: 'open',
      });
      deps.journalEntriesService.findAll.mockResolvedValue({
        data: [],
        meta: { total: 0 },
      });
      deps.fiscalPeriodsService.close.mockResolvedValue({
        id: 5,
        name: 'Septiembre 2026',
        start_date: new Date('2026-09-01'),
        end_date: new Date('2026-09-30'),
        status: 'closed',
        closed_at: new Date('2026-10-01T05:00:00.000Z'),
        _count: { accounting_entries: 42 },
      });

      const previewResult = await preview(tools, 'close_fiscal_period', {
        fiscal_period_id: 5,
      });
      expect(previewResult.status).toBe('warning');
      expect(previewResult.message).toContain('acto de control');
      expect(previewResult.target).toContain('Septiembre 2026');

      const answer = await run(tools, 'close_fiscal_period', {
        fiscal_period_id: 5,
      });
      // C1 (r2 H13): a close approved through Vex is audited with source `vex`.
      expect(deps.fiscalPeriodsService.close).toHaveBeenCalledWith(5, 'vex');
      expect(answer.closed.status).toBe('closed');
      expect(answer.closed.entries_count).toBe(42);
    });

    it('F-6 con borradores → preview error que cita el conteo', async () => {
      const { deps, tools } = buildTools();
      deps.fiscalPeriodsService.findOne.mockResolvedValue({
        id: 5,
        name: 'Septiembre 2026',
        status: 'open',
      });
      deps.journalEntriesService.findAll.mockResolvedValue({
        data: [{ id: 1 }],
        meta: { total: 3 },
      });

      const result = await preview(tools, 'close_fiscal_period', {
        fiscal_period_id: 5,
      });

      expect(result.status).toBe('error');
      expect(result.message).toContain('3 asiento(s) en borrador');
      expect(deps.fiscalPeriodsService.close).not.toHaveBeenCalled();
    });
  });

  describe('create_puc_account (F-7) / update_puc_account (F-8)', () => {
    it('F-7 preview + handler happy', async () => {
      const { deps, tools } = buildTools();
      deps.chartOfAccountsService.findByCode.mockResolvedValue(null);
      deps.chartOfAccountsService.findOne.mockResolvedValue({
        id: 3,
        code: '1105',
        name: 'Caja',
      });
      deps.chartOfAccountsService.create.mockResolvedValue({
        id: 44,
        code: '110505',
        name: 'Caja menor oficina',
        account_type: 'asset',
        nature: 'debit',
        level: 3,
        accepts_entries: true,
        parent: { code: '1105', name: 'Caja' },
      });
      const args = {
        code: '110505',
        name: 'Caja menor oficina',
        account_type: 'asset',
        nature: 'debit',
        parent_id: 3,
        accepts_entries: true,
      };

      const previewResult = await preview(tools, 'create_puc_account', args);
      expect(previewResult.status).toBe('ok');
      expect(previewResult.target).toBe(
        'Cuenta PUC 110505 Caja menor oficina',
      );

      const answer = await run(tools, 'create_puc_account', args);
      expect(deps.chartOfAccountsService.create).toHaveBeenCalledWith(
        expect.objectContaining({ code: '110505', parent_id: 3 }),
      );
      expect(answer.created).toEqual({
        id: 44,
        code: '110505',
        name: 'Caja menor oficina',
        account_type: 'asset',
        nature: 'debit',
        level: 3,
        accepts_entries: true,
        parent: '1105 Caja',
      });
    });

    it('F-7 código ocupado → preview error, create intacto', async () => {
      const { deps, tools } = buildTools();
      deps.chartOfAccountsService.findByCode.mockResolvedValue({
        id: 12,
        code: '1105',
        name: 'Caja',
      });

      const result = await preview(tools, 'create_puc_account', {
        code: '1105',
        name: 'Otra caja',
        account_type: 'asset',
        nature: 'debit',
      });

      expect(result.status).toBe('error');
      expect(result.message).toContain('ya existe');
      expect(deps.chartOfAccountsService.create).not.toHaveBeenCalled();
    });

    it('F-8 preview muestra from→to + handler happy', async () => {
      const { deps, tools } = buildTools();
      deps.chartOfAccountsService.findOne.mockResolvedValue({
        id: 44,
        code: '110505',
        name: 'Caja menor',
        parent_id: 3,
        is_active: true,
        accepts_entries: true,
      });
      deps.chartOfAccountsService.update.mockResolvedValue({
        id: 44,
        code: '110505',
        name: 'Caja menor oficina',
        level: 3,
        is_active: true,
        accepts_entries: true,
      });

      const previewResult = await preview(tools, 'update_puc_account', {
        account_id: 44,
        name: 'Caja menor oficina',
      });
      expect(previewResult).toEqual({
        status: 'ok',
        target: '110505 Caja menor',
        changes: [
          {
            field: 'name',
            label: 'Nombre',
            from: 'Caja menor',
            to: 'Caja menor oficina',
          },
        ],
        domain: 'accounting',
      });

      const answer = await run(tools, 'update_puc_account', {
        account_id: 44,
        name: 'Caja menor oficina',
      });
      expect(deps.chartOfAccountsService.update).toHaveBeenCalledWith(
        44,
        expect.objectContaining({ name: 'Caja menor oficina' }),
      );
      expect(answer.updated.name).toBe('Caja menor oficina');
    });

    it('F-8 sin campos → preview error, update intacto', async () => {
      const { deps, tools } = buildTools();
      deps.chartOfAccountsService.findOne.mockResolvedValue({
        id: 44,
        code: '110505',
        name: 'Caja menor',
      });

      const result = await preview(tools, 'update_puc_account', {
        account_id: 44,
      });

      expect(result.status).toBe('error');
      expect(deps.chartOfAccountsService.update).not.toHaveBeenCalled();
    });
  });

  describe('update_account_mapping (F-10) / reset_account_mappings (F-11)', () => {
    const ACCOUNT = {
      id: 88,
      code: '240802',
      name: 'IVA generado',
      accepts_entries: true,
    };

    it('F-10 preview + handler happy: solo override, defaults intactos', async () => {
      const { deps, tools } = buildTools();
      deps.chartOfAccountsService.findByCode.mockResolvedValue(ACCOUNT);
      deps.accountMappingService.resolve.mockResolvedValue({
        account_code: '2408',
        configured_code: '2408',
        source: 'default',
      });
      deps.accountMappingService.bulkUpsertMappings.mockResolvedValue([{}]);
      const args = {
        mapping_key: 'invoice.validated.vat_payable',
        account_code: '240802',
      };

      const previewResult = await preview(
        tools,
        'update_account_mapping',
        args,
      );
      expect(previewResult.status).toBe('ok');
      expect(previewResult.target).toBe(
        'invoice.validated.vat_payable → 240802 IVA generado',
      );
      expect(previewResult.message).toContain('Solo se escribe el override');

      const answer = await run(tools, 'update_account_mapping', args);
      expect(
        deps.accountMappingService.bulkUpsertMappings,
      ).toHaveBeenCalledWith(
        3,
        [{ mapping_key: 'invoice.validated.vat_payable', account_id: 88 }],
        7,
      );
      expect(answer.updated).toEqual({
        mapping_key: 'invoice.validated.vat_payable',
        previous_account_code: '2408',
        previous_source: 'default',
        account_code: '240802',
        account_name: 'IVA generado',
        scope: 'store',
      });
    });

    it('F-10 clave desconocida → preview error con F-9', async () => {
      const { deps, tools } = buildTools();
      deps.chartOfAccountsService.findByCode.mockResolvedValue(ACCOUNT);
      deps.accountMappingService.resolve.mockResolvedValue(null);

      const result = await preview(tools, 'update_account_mapping', {
        mapping_key: 'inventada.clave',
        account_code: '240802',
      });

      expect(result.status).toBe('error');
      expect(result.message).toContain('list_account_mappings');
      expect(
        deps.accountMappingService.bulkUpsertMappings,
      ).not.toHaveBeenCalled();
    });

    // r7 H16: the save rejects a grouping account (D6), so the preview says
    // it cannot be saved instead of «la contabilización fallará».
    it('F-10 cuenta no-hoja → error: no se puede guardar', async () => {
      const { deps, tools } = buildTools();
      deps.chartOfAccountsService.findByCode.mockResolvedValue({
        ...ACCOUNT,
        accepts_entries: false,
      });
      deps.accountMappingService.resolve.mockResolvedValue({
        account_code: '2408',
        configured_code: '2408',
        source: 'default',
      });

      const result = await preview(tools, 'update_account_mapping', {
        mapping_key: 'invoice.validated.vat_payable',
        account_code: '240802',
      });

      expect(result.status).toBe('error');
      expect(result.message).toContain('No se puede guardar');
      expect(result.message).toContain('no acepta movimientos');
      expect(result.message).not.toContain('fallará');
    });

    it('r7 H16: F-10 cuenta de otro tipo → error con el motivo del guardado', async () => {
      const { deps, tools } = buildTools();
      deps.chartOfAccountsService.findByCode.mockResolvedValue({
        ...ACCOUNT,
        code: '519595',
        name: 'Otros gastos diversos',
        account_type: 'expense',
        accepts_entries: true,
      });
      deps.accountMappingService.resolve.mockResolvedValue({
        account_code: '240802',
        configured_code: '240802',
        source: 'default',
      });

      const result = await preview(tools, 'update_account_mapping', {
        mapping_key: 'invoice.validated.vat_payable',
        account_code: '519595',
      });

      expect(result.status).toBe('error');
      expect(result.message).toContain('es de tipo gasto o costo');
    });

    // r14 H3 (L32): the preview rejects by NATURE a contra account for a
    // concept of the opposite nature and accepts the concept's own contra.
    it('r14 H3: F-10 «Cobro en efectivo» con 159210 se rechaza por naturaleza', async () => {
      const { deps, tools } = buildTools();
      deps.chartOfAccountsService.findByCode.mockResolvedValue({
        ...ACCOUNT,
        code: '159210',
        name: 'Depreciación acumulada',
        account_type: 'asset',
        nature: 'credit',
        accepts_entries: true,
      });
      deps.accountMappingService.resolve.mockResolvedValue({
        account_code: '110505',
        configured_code: '110505',
        source: 'default',
      });

      const result = await preview(tools, 'update_account_mapping', {
        mapping_key: 'payment.received.cash',
        account_code: '159210',
      });

      expect(result.status).toBe('error');
      expect(result.message).toContain('tiene naturaleza crédito');
    });

    it('r14 H3: F-10 una correctora en su propio concepto se acepta', async () => {
      const { deps, tools } = buildTools();
      deps.chartOfAccountsService.findByCode.mockResolvedValue({
        ...ACCOUNT,
        code: '159210',
        name: 'Depreciación acumulada',
        account_type: 'asset',
        nature: 'credit',
        accepts_entries: true,
      });
      deps.accountMappingService.resolve.mockResolvedValue({
        account_code: '159210',
        configured_code: '159210',
        source: 'default',
      });

      const result = await preview(tools, 'update_account_mapping', {
        mapping_key: 'depreciation.monthly.accumulated_depreciation',
        account_code: '159210',
      });

      expect(result.status).toBe('ok');
    });

    it('F-11 preview + handler happy: borra overrides, cita claves', async () => {
      const { deps, tools } = buildTools();
      deps.accountMappingService.getMappings.mockResolvedValue([
        {
          mapping_key: 'payment.received.cash',
          account_code: '110501',
          source: 'store',
        },
        {
          mapping_key: 'invoice.validated.vat_payable',
          account_code: '240802',
          source: 'organization',
        },
        {
          mapping_key: 'invoice.validated.revenue',
          account_code: '4135',
          source: 'default',
        },
      ]);
      deps.accountMappingService.resetToDefaults.mockResolvedValue(undefined);

      const previewResult = await preview(
        tools,
        'reset_account_mappings',
        {},
      );
      expect(previewResult.status).toBe('warning');
      expect(previewResult.target).toContain('2 personalización(es)');
      expect(previewResult.changes).toHaveLength(2);

      const answer = await run(tools, 'reset_account_mappings', {});
      expect(
        deps.accountMappingService.resetToDefaults,
      ).toHaveBeenCalledWith(3, 7);
      expect(answer.reset).toEqual({
        overrides_removed: 2,
        scope: 'store',
        keys: ['payment.received.cash', 'invoice.validated.vat_payable'],
      });
    });

    it('F-11 sin overrides → preview error, reset intacto', async () => {
      const { deps, tools } = buildTools();
      deps.accountMappingService.getMappings.mockResolvedValue([
        {
          mapping_key: 'invoice.validated.revenue',
          account_code: '4135',
          source: 'default',
        },
      ]);

      const result = await preview(tools, 'reset_account_mappings', {});

      expect(result.status).toBe('error');
      expect(result.message).toContain('No hay personalizaciones');
      expect(
        deps.accountMappingService.resetToDefaults,
      ).not.toHaveBeenCalled();
    });
  });

  describe('retry_entry_failure (F-13)', () => {
    const FAILURE = {
      id: 77,
      handler_key: 'payment.received',
      source_type: 'payment.received',
      source_id: 4821,
      store_id: 7,
      event_payload: { document_number: 'FV-1024' },
      created_at: new Date('2026-09-15T10:00:00.000Z'),
      error_message: 'Unbalanced entry: debit=33000, credit=30000',
      attempt_count: 3,
      resolved_at: null,
    };

    it('(b) preview + handler happy citan el fallo F-12', async () => {
      const { deps, tools } = buildTools();
      deps.entryFailureService.findOneForCurrentTenant.mockResolvedValue(FAILURE);
      deps.entryFailureService.enqueueRetry.mockResolvedValue(undefined);

      const previewResult = await preview(tools, 'retry_entry_failure', {
        failure_id: 77,
      });
      expect(previewResult).toEqual({
        status: 'ok',
        target: 'Pago FV-1024 · Tienda Centro · 2026-09-15',
        changes: [
          {
            field: 'retry',
            label: 'Reintento',
            from: 'fallido (3 intento(s))',
            to: 'reintento encolado',
          },
        ],
        message: expect.stringContaining('Unbalanced entry'),
        domain: 'accounting',
      });

      const answer = await run(tools, 'retry_entry_failure', {
        failure_id: 77,
      });
      expect(deps.entryFailureService.enqueueRetry).toHaveBeenCalledWith(77);
      expect(answer.enqueued).toEqual({
        label: 'Pago FV-1024 · Tienda Centro · 2026-09-15',
        event: 'Pago',
        document: 'FV-1024',
        store: 'Tienda Centro',
      });
      expect(JSON.stringify(answer)).not.toMatch(/\b(77|4821)\b/);
      expect(answer.next_step).toContain('list_entry_failures');
    });

    it('FQ1 fix3 · DT-68: la tarjeta de confirmación y el error de encolado no llevan ids', async () => {
      const { deps, tools } = buildTools();
      deps.entryFailureService.findOneForCurrentTenant.mockResolvedValue({
        ...FAILURE,
        error_message:
          'Accounting entity #3 does not belong to store #7 (order_id=4821)',
      });
      deps.entryFailureService.enqueueRetry.mockRejectedValue(
        new Error('Queue rejected job for store_id=7 failure #77'),
      );

      const previewResult = await preview(tools, 'retry_entry_failure', {
        failure_id: 77,
      });
      expect(previewResult.message).toBe(
        'Último error: Accounting entity el documento does not belong to Tienda Centro (el documento). Si menciona periodo cerrado o cuenta inexistente, resuelve eso primero o el reintento volverá a fallar.',
      );

      const answer = await run(tools, 'retry_entry_failure', {
        failure_id: 77,
      });
      expect(answer.error).toBe(
        'No se pudo completar por un fallo interno.',
      );
      // El «3» de «fallido (3 intento(s))» es el conteo, no un id: se mira el mensaje.
      expect(previewResult.message).not.toMatch(/#|\b(3|7|77|4821)\b|_id/);
      expect(JSON.stringify(answer)).not.toMatch(/#|\b(3|7|77|4821)\b/);
    });

    it('fallo ya resuelto → preview error, enqueue intacto', async () => {
      const { deps, tools } = buildTools();
      deps.entryFailureService.findOneForCurrentTenant.mockResolvedValue({
        ...FAILURE,
        resolved_at: new Date('2026-09-16'),
      });

      const result = await preview(tools, 'retry_entry_failure', {
        failure_id: 77,
      });

      expect(result.status).toBe('error');
      expect(result.message).toContain('ya quedó registrado');
      expect(deps.entryFailureService.enqueueRetry).not.toHaveBeenCalled();
    });

    it('FQ1 TQ1.1: fallo de otra tienda u organización → no existe, nada encolado', async () => {
      const { deps, tools } = buildTools();
      deps.entryFailureService.findOneForCurrentTenant.mockRejectedValue(
        new Error('ACC_ENTRY_FAILURE_NOT_FOUND'),
      );

      const previewResult = await preview(tools, 'retry_entry_failure', {
        failure_id: 77,
      });
      const NOT_FOUND =
        'No encontramos ese asiento automático pendiente en esta tienda. Vuelve a la lista de asientos pendientes y elige uno de los que aparecen.';
      expect(previewResult.status).toBe('error');
      expect(previewResult.message).toBe(NOT_FOUND);
      expect(previewResult.target).toBe('Asiento automático pendiente');
      expect(JSON.stringify(previewResult)).not.toContain('77');

      const answer = await run(tools, 'retry_entry_failure', {
        failure_id: 77,
      });
      expect(answer.error).toBe(`${NOT_FOUND} No se encoló nada.`);
      expect(answer.error_code).toBe('ACC_ENTRY_FAILURE_NOT_FOUND');
      expect(JSON.stringify(answer)).not.toContain('77');
      expect(deps.entryFailureService.findOne).not.toHaveBeenCalled();
      expect(deps.entryFailureService.enqueueRetry).not.toHaveBeenCalled();
    });

    it('(a) sad: failure_id inválido no toca services', async () => {
      const { deps, tools } = buildTools();

      const answer = await run(tools, 'retry_entry_failure', {
        failure_id: -2,
      });

      expect(answer.error).toBe('No identifiqué el asiento pendiente.');
      expect(answer.next_step).toContain('list_entry_failures');
      expect(deps.entryFailureService.findOneForCurrentTenant).not.toHaveBeenCalled();
      expect(deps.entryFailureService.enqueueRetry).not.toHaveBeenCalled();
    });
  });
  /**
   * r6 H5 — Como contador con el IVA mapeado a otra auxiliar (o un plan
   * importado), quiero que la IA rotule «IVA generado/descontable» con la
   * cuenta que usa el motor, no con el número 240802/240804.
   */
  describe('get_vat_summary (r6 H5)', () => {
    const acc = (code: string, credit: number) => ({
      account_code: code,
      account_name: code,
      total_debit: 0,
      total_credit: credit,
      closing_balance: credit,
      lines: [],
    });
    const ledger = {
      getSubsidiaryLedgerByAccountRange: jest.fn().mockResolvedValue({
        accounts: [acc('240801', 1900), acc('240802', 50), acc('240805', 700)],
        grand_total: { total_debit: 0, total_credit: 2650, closing_balance: 2650 },
      }),
    };

    it('rotula con la cuenta resuelta de cada concepto', async () => {
      const { tools, deps } = buildTools({ reportsService: ledger });
      deps.accountMappingService.resolve.mockImplementation(
        async ({ mapping_key }: { mapping_key: string }) =>
          ({
            'vat.declaration.settled.iva_generated': { account_code: '240801' },
            'vat.declaration.settled.iva_deductible': { account_code: '240805' },
            'vat.declaration.settled.vat_payable': null,
          })[mapping_key] ?? null,
      );

      const out = await run(tools, 'get_vat_summary', {});

      expect(out.iva_generado_ventas.code).toBe('240801');
      expect(out.iva_descontable_compras.code).toBe('240805');
      expect(out.iva_por_pagar_liquidado).toBeNull();
      expect(out.other_vat_accounts.map((a: any) => a.code)).toEqual(['240802']);
      expect(deps.accountMappingService.resolve).toHaveBeenCalledWith({
        organization_id: 3,
        mapping_key: 'vat.declaration.settled.iva_generated',
        store_id: 7,
      });
    });

    // L30: the ledger range comes from the RESOLVED VAT accounts, not 2408.
    it('L30: con el IVA mapeado fuera de 2408 consulta el grupo de las cuentas resueltas', async () => {
      const reports = {
        getSubsidiaryLedgerByAccountRange: jest
          .fn()
          .mockImplementation(async ({ account_code }: { account_code: string }) => ({
            accounts: [
              account_code === '2367'
                ? acc('236701', 900)
                : acc('246801', 300),
            ],
            grand_total: {
              total_debit: 0,
              total_credit: 0,
              closing_balance: account_code === '2367' ? 900 : 300,
            },
          })),
      };
      const { tools, deps } = buildTools({ reportsService: reports });
      deps.accountMappingService.resolve.mockImplementation(
        async ({ mapping_key }: { mapping_key: string }) =>
          ({
            'vat.declaration.settled.iva_generated': { account_code: '236701' },
            'vat.declaration.settled.iva_deductible': { account_code: '246801' },
            'vat.declaration.settled.vat_payable': null,
          })[mapping_key] ?? null,
      );

      const out = await run(tools, 'get_vat_summary', {});

      const groups = reports.getSubsidiaryLedgerByAccountRange.mock.calls
        .map(([q]: any[]) => q.account_code)
        .sort();
      expect(groups).toEqual(['2367', '2468']);
      expect(out.iva_generado_ventas.code).toBe('236701');
      expect(out.iva_descontable_compras.code).toBe('246801');
      // Net payable = generated (credit) minus deductible (debit): 900 - 300.
      expect(out.net_vat_payable).toBe(600);
      expect(out).not.toHaveProperty('net_balance_2408');
    });

    // r7 H16: without a valid account for the concept the row is not
    // labelled with the literal 240802 (it may mean something else here).
    it('sin cuenta válida no rotula por número: lo dice y remite a Mapeos', async () => {
      const { tools, deps } = buildTools({ reportsService: ledger });
      deps.accountMappingService.resolve.mockResolvedValue(null);

      const out = await run(tools, 'get_vat_summary', {});

      expect(out.iva_generado_ventas).toBeNull();
      expect(out.iva_descontable_compras).toBeNull();
      expect(out.other_vat_accounts.map((a: any) => a.code)).toContain('240802');
      expect(out.notes).toContain('sin cuenta válida (revisa Mapeos)');
    });
  });
});
