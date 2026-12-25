import { Prisma } from '@prisma/client';
import { matchesWhere } from './prisma-where-matcher';
import { BankAccountsService } from '../domains/store/accounting/bank-reconciliation/bank-accounts.service';
import { BankReconciliationAccessService } from '../domains/store/accounting/bank-reconciliation/bank-reconciliation-access.service';
import { BankStatementsService } from '../domains/store/accounting/bank-reconciliation/bank-statements.service';
import { BankTransactionsService } from '../domains/store/accounting/bank-reconciliation/bank-transactions.service';
import { CsvStatementParser } from '../domains/store/accounting/bank-reconciliation/parsers/csv-statement.parser';
import { Mt940StatementParser } from '../domains/store/accounting/bank-reconciliation/parsers/mt940-statement.parser';
import { OfxStatementParser } from '../domains/store/accounting/bank-reconciliation/parsers/ofx-statement.parser';
import { StatementParserFactory } from '../domains/store/accounting/bank-reconciliation/parsers/statement-parser.factory';
import { StatementReaderService } from '../domains/store/accounting/bank-reconciliation/parsers/statement-reader.service';
import { StatementAiReaderService } from '../domains/store/accounting/bank-reconciliation/statement-ai-reader.service';
import { S3PathHelper } from '../common/helpers/s3-path.helper';
import { ReconciliationMatchingService } from '../domains/store/accounting/bank-reconciliation/reconciliation-matching.service';
import { ReconciliationService } from '../domains/store/accounting/bank-reconciliation/reconciliation.service';
import { ReconciliationAdjustmentsService } from '../domains/store/accounting/bank-reconciliation/reconciliation-adjustments.service';
import { ReconciliationCauseAiService } from '../domains/store/accounting/bank-reconciliation/reconciliation-cause-ai.service';
import { StatementReconciliationService } from '../domains/store/accounting/bank-reconciliation/statement-reconciliation.service';

/**
 * QUI-1330 — base en memoria de la conciliación bancaria: los servicios reales,
 * viejos y nuevos, sobre las mismas filas. Los `where` se evalúan de verdad
 * (`matchesWhere`), así que un filtro de tienda olvidado hace fallar la prueba.
 */

type Row = Record<string, any>;

export const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const money = (value: number) => new Prisma.Decimal(value);

export const STORE = 10;
export const SISTER_STORE = 20;
export const ORGANIZATION = 1;
export const BANK_LEDGER_ACCOUNT = 1110;

export class BankReconciliationWorld {
  enabled = true;
  /** P11: sin clave, se puede reabrir. */
  allow_reopen: boolean | undefined = undefined;
  /** Tiendas que no dejan reabrir, además de lo anterior. */
  readonly locked_stores = new Set<number>();
  accounting = true;
  fiscal_scope: 'STORE' | 'ORGANIZATION' = 'STORE';
  store_id = STORE;
  /** Extractor de tablas con IA encendido, y saldo de IA de la tienda. */
  ai_active = true;
  ai_quota = true;
  /** Bucket en memoria. */
  readonly files = new Map<string, Buffer>();
  /** Lo que respondería la IA por página, y lo que se le envió. */
  ai_answer: Row = { tables: [] };
  readonly ai_calls: Row[] = [];
  readonly ai_jobs: Row[] = [];
  readonly audit_log: string[] = [];

  readonly tables: Record<string, Row[]> = {
    bank_accounts: [],
    bank_transactions: [],
    bank_reconciliations: [],
    bank_reconciliation_matches: [],
    bank_reconciliation_match_items: [],
    bank_statements: [],
    bank_reconciliation_adjustments: [],
    bank_reconciliation_closings: [],
    chart_of_accounts: [],
    fiscal_periods: [],
    fiscal_close_sessions: [],
    accounts_receivable: [],
    orders: [],
    workflow_definitions: [],
    audit_logs: [],
    users: [{ id: 5, first_name: 'Ana', last_name: 'Pérez', username: 'ana' }],
    accounting_entries: [],
    payments: [],
    commission_calculations: [],
    expenses: [],
    stores: [
      {
        id: STORE,
        organization_id: ORGANIZATION,
        is_active: true,
        slug: 'tienda',
        organizations: { id: ORGANIZATION, slug: 'org' },
      },
      { id: SISTER_STORE, organization_id: ORGANIZATION, is_active: true },
    ],
  };

  /** Filas creadas por el código que se prueba, no por la prueba. */
  private readonly written = new WeakSet<Row>();
  readonly prisma: Row;
  readonly access: BankReconciliationAccessService;
  readonly statement: StatementReconciliationService;
  readonly adjustments: ReconciliationAdjustmentsService;
  readonly reconciliations: ReconciliationService;
  readonly matching: ReconciliationMatchingService;
  readonly statements: BankStatementsService;
  readonly uploads: BankTransactionsService;
  /** El trabajo de la cola que lee con IA. */
  runAiJob: (params: Row) => Promise<unknown> = async () => undefined;

  constructor() {
    this.prisma = this.buildPrisma();
    const scope: any = {
      getFiscalScope: () => Promise.resolve(this.fiscal_scope),
      resolveAccountingEntityForFiscal: () => Promise.resolve({ id: 7 }),
    };
    const gate: any = {
      isAreaEnabled: () => Promise.resolve(this.accounting),
    };
    const accounts = {
      findOne: (id: number) => {
        const account = this.tables.bank_accounts.find((row) => row.id === id);
        return Promise.resolve({ ...account, can_edit: true });
      },
      updateBalance: () => Promise.resolve(),
    } as unknown as BankAccountsService;
    this.access = new BankReconciliationAccessService(
      this.prisma as any,
      scope,
      gate,
    );
    this.statement = new StatementReconciliationService(
      this.prisma as any,
      accounts,
      this.access,
    );
    const extraction: any = {
      extract: async (options: Row) => {
        this.ai_calls.push(options);
        if (this.ai_answer instanceof Error) throw this.ai_answer;
        return this.ai_answer;
      },
    };
    this.adjustments = new ReconciliationAdjustmentsService(
      this.prisma as any,
      this.statement,
      this.access,
      scope,
      new ReconciliationCauseAiService(this.prisma as any, extraction, {
        get: () => ({ check: async () => ({ allowed: this.ai_quota }) }),
      } as any),
    );
    this.reconciliations = new ReconciliationService(
      this.prisma as any,
      accounts,
      scope,
      this.statement,
    );
    this.matching = new ReconciliationMatchingService(
      this.prisma as any,
      this.reconciliations,
      this.statement,
    );
    const { statements, uploads } = this.buildUploads(accounts);
    this.statements = statements;
    this.uploads = uploads;
  }

  private buildUploads(accounts: BankAccountsService) {
    const factory = new StatementParserFactory(
      new CsvStatementParser(),
      new OfxStatementParser(),
      new Mt940StatementParser(),
    );
    const s3: any = {
      putObjectEncrypted: async (key: string, body: Buffer) => {
        this.files.set(key, body);
        return { versionId: '1' };
      },
      downloadFile: async (key: string) => {
        const file = this.files.get(key);
        if (!file) throw new Error('NoSuchKey');
        return file;
      },
      getPresignedUrl: async (_: string, seconds: number) =>
        `https://s3.test/firmado?expira=${seconds}`,
      listObjectVersions: async (prefix: string) => ({
        versions: [...this.files.keys()]
          .filter((key) => key.startsWith(prefix))
          .map((key) => ({ key, version_id: '1' })),
        next_key_marker: null,
        next_version_id_marker: null,
      }),
      deleteFile: async (key: string) => void this.files.delete(key),
    };
    const reader = new StatementReaderService(factory);
    const ai = new StatementAiReaderService(
      this.prisma as any,
      s3,
      reader,
      {
        extract: async (options: Row) => {
          this.ai_calls.push(options);
          if (this.ai_answer instanceof Error) throw this.ai_answer;
          return this.ai_answer;
        },
      } as any,
      {} as any,
      {
        enqueue: async (kind: string, _: unknown[], params: Row) => {
          this.ai_jobs.push({ kind, params });
          return { job_id: String(this.ai_jobs.length) };
        },
      } as any,
      {
        register: (_: string, handler: any) => {
          this.runAiJob = (params) => handler({ files: [], params });
        },
      } as any,
      { get: () => ({ check: async () => ({ allowed: this.ai_quota }) }) } as any,
    );
    ai.onModuleInit();
    const statements = new BankStatementsService(
      this.prisma as any,
      accounts,
      this.access,
      reader,
      ai,
      s3,
      new S3PathHelper(),
      {
        logCustom: async (_: number, action: string) =>
          void this.audit_log.push(action),
      } as any,
    );
    return {
      statements,
      uploads: new BankTransactionsService(
        this.prisma as any,
        accounts,
        factory,
        this.access,
        statements,
      ),
    };
  }

  // ─── Datos ─────────────────────────────────────────────────────────

  account(overrides: Row = {}): Row {
    return this.add('bank_accounts', {
      id: 100,
      organization_id: ORGANIZATION,
      store_id: STORE,
      name: 'Bancolombia',
      status: 'active',
      opening_balance: money(0),
      chart_account_id: BANK_LEDGER_ACCOUNT,
      available_in_all_stores: true,
      store_assignments: [],
      column_mapping: null,
      ...overrides,
    });
  }

  line(
    id: number,
    date: string,
    amount: number,
    type: 'credit' | 'debit' = 'credit',
    overrides: Row = {},
  ): Row {
    return this.add('bank_transactions', {
      id,
      bank_account_id: 100,
      store_id: STORE,
      transaction_date: day(date),
      description: `Movimiento ${id}`,
      amount: money(amount),
      type,
      is_reconciled: false,
      external_id: null,
      ...overrides,
    });
  }

  /** Asiento que toca la cuenta del banco: positivo entra, negativo sale. */
  entry(id: number, date: string, amount: number, overrides: Row = {}): Row {
    return this.add('accounting_entries', {
      id,
      organization_id: ORGANIZATION,
      store_id: STORE,
      entry_number: `AE-${id}`,
      entry_date: day(date),
      description: `Asiento ${id}`,
      status: 'posted',
      source_type: 'manual',
      source_id: null,
      accounting_entry_lines: [
        {
          account_id: BANK_LEDGER_ACCOUNT,
          debit_amount: money(Math.max(amount, 0)),
          credit_amount: money(Math.max(-amount, 0)),
        },
      ],
      ...overrides,
    });
  }

  payment(id: number, at: string, amount: number, overrides: Row = {}): Row {
    return this.add('payments', {
      id,
      amount: money(amount),
      state: 'succeeded',
      paid_at: new Date(at),
      created_at: new Date(at),
      bank_account_id: 100,
      gateway_reference: null,
      orders: {
        order_number: `V-${id}`,
        store_id: STORE,
        stores: { organization_id: ORGANIZATION },
      },
      store_payment_method: {
        display_name: 'Transferencia',
        system_payment_method: { type: 'bank_transfer' },
      },
      ...overrides,
    });
  }

  expense(id: number, date: string, amount: number, overrides: Row = {}): Row {
    return this.add('expenses', {
      id,
      organization_id: ORGANIZATION,
      store_id: STORE,
      amount: money(amount),
      state: 'paid',
      description: `Gasto ${id}`,
      paid_at: null,
      expense_date: day(date),
      ...overrides,
    });
  }

  reconciliation(overrides: Row = {}): Row {
    return this.add('bank_reconciliations', {
      id: 1,
      bank_account_id: 100,
      period_start: day('2026-11-01'),
      period_end: day('2026-11-30'),
      opening_balance: money(0),
      statement_balance: money(0),
      reconciled_balance: money(0),
      difference: money(0),
      status: 'draft',
      closing_basis: null,
      book_balance: null,
      ...overrides,
    });
  }

  chartAccount(id: number, code: string, name = code, overrides: Row = {}): Row {
    return this.add('chart_of_accounts', {
      id,
      organization_id: ORGANIZATION,
      code,
      name,
      is_active: true,
      accepts_entries: true,
      ...overrides,
    });
  }

  private add(table: string, row: Row): Row {
    this.tables[table].push(row);
    return row;
  }

  // ─── Prisma en memoria ─────────────────────────────────────────────

  private readonly relations: Record<string, Record<string, (row: Row) => any>> =
    {
      bank_reconciliations: {
        bank_account: (row) => this.byId('bank_accounts', row.bank_account_id),
        matches: (row) =>
          this.where('bank_reconciliation_matches', {
            reconciliation_id: row.id,
          }),
        _count: () => ({ matches: 0 }),
      },
      bank_reconciliation_adjustments: {
        reconciliation: (row) =>
          this.byId('bank_reconciliations', row.reconciliation_id),
        accounting_entry: (row) =>
          this.byId('accounting_entries', row.accounting_entry_id),
      },
      chart_of_accounts: {
        parent: (row) => this.byId('chart_of_accounts', row.parent_id),
      },
      accounting_entries: {
        accounting_entry_lines: (row) => this.linesOf(row),
      },
      bank_transactions: {
        bank_account: (row) => this.byId('bank_accounts', row.bank_account_id),
        bank_reconciliation_matches: (row) =>
          this.where('bank_reconciliation_matches', {
            bank_transaction_id: row.id,
          }),
      },
      bank_reconciliation_matches: {
        bank_transaction: (row) =>
          this.byId('bank_transactions', row.bank_transaction_id),
        reconciliation: (row) =>
          this.byId('bank_reconciliations', row.reconciliation_id),
        accounting_entry: (row) =>
          this.byId('accounting_entries', row.accounting_entry_id),
        payment: (row) => this.byId('payments', row.payment_id),
        expense: (row) => this.byId('expenses', row.expense_id),
        items: (row) =>
          this.where('bank_reconciliation_match_items', { match_id: row.id }),
      },
      bank_reconciliation_match_items: {
        accounting_entry: (row) =>
          this.byId('accounting_entries', row.accounting_entry_id),
        payment: (row) => this.byId('payments', row.payment_id),
        expense: (row) => this.byId('expenses', row.expense_id),
      },
    };

  /** Líneas de un asiento, con su tienda y su encabezado. */
  private linesOf(entry: Row): Row[] {
    return entry.accounting_entry_lines.map((line: Row) => {
      const copy = { store_id: null, ...line };
      return Object.defineProperty(copy, 'entry', {
        enumerable: false,
        get: () => this.view('accounting_entries', entry),
      });
    });
  }

  /** Copia con relaciones perezosas: no se expanden al copiar la fila. */
  private view(table: string, row: Row): Row {
    const copy = { ...row };
    for (const [name, read] of Object.entries(this.relations[table] ?? {})) {
      Object.defineProperty(copy, name, {
        enumerable: false,
        get: () => read(row),
      });
    }
    return copy;
  }

  private byId(table: string, id: number | null): Row | null {
    const row = id && this.tables[table].find((item) => item.id === id);
    return row ? this.view(table, row) : null;
  }

  where(table: string, where: Row = {}): Row[] {
    return this.tables[table]
      .map((row) => this.view(table, row))
      .filter((row) => matchesWhere(row, where));
  }

  /**
   * Un campo que no está en el esquema hace fallar la consulta real; aquí
   * también. Solo el flujo nuevo: el de siempre pide `users.user_name`, que no
   * existe, y esa falla se conserva mientras el interruptor esté apagado.
   */
  private assertFields(table: string, args: Row = {}): void {
    if (!this.enabled) return;
    const check = (model_name: string, fields: Row = {}) => {
      const model = Prisma.dmmf.datamodel.models.find(
        (item) => item.name === model_name,
      );
      for (const [name, value] of Object.entries(fields)) {
        if (name === '_count') continue;
        const field = model?.fields.find((item) => item.name === name);
        if (!field) throw new Error(`Campo inexistente: ${model_name}.${name}`);
        if (value && typeof value === 'object') {
          check(field.type, { ...value.select, ...value.include });
        }
      }
    };
    check(table, { ...args.select, ...args.include });
  }

  private model(table: string, scope: () => Row) {
    // Una lista pedida con su propio `where` llega filtrada, como en Prisma.
    const project = (row: Row, args: Row) => {
      const fields = { ...args.select, ...args.include };
      for (const [name, value] of Object.entries<any>(fields)) {
        if (!value?.where) continue;
        const items = row[name].filter((item: Row) =>
          matchesWhere(item, value.where),
        );
        Object.defineProperty(row, name, { value: items });
      }
      return row;
    };
    const read = (where?: Row) =>
      this.where(table, { AND: [where ?? {}, scope()] });
    const raw = (id: number) =>
      this.tables[table].find((item) => item.id === id) as Row;
    // El detalle se borra con su cruce (ON DELETE CASCADE).
    const cascade = (ids: number[]) => {
      if (table !== 'bank_reconciliation_matches') return;
      this.tables.bank_reconciliation_match_items =
        this.tables.bank_reconciliation_match_items.filter(
          (item) => !ids.includes(item.match_id),
        );
    };
    const create = ({ items, ...data }: Row): Row => {
      // La unicidad (conciliación, movimiento) de la base.
      if (
        table === 'bank_reconciliation_matches' &&
        this.tables[table].some(
          (row) =>
            row.reconciliation_id === data.reconciliation_id &&
            row.bank_transaction_id === data.bank_transaction_id,
        )
      ) {
        throw new Error('P2002');
      }
      const id = Math.max(0, ...this.tables[table].map((row) => row.id)) + 1;
      // Valor por defecto de la columna en la base.
      const defaults: Row =
        (
          {
            bank_reconciliations: { status: 'draft' },
            bank_reconciliation_adjustments: { created_at: new Date() },
            bank_reconciliation_closings: { reopened_at: null },
            accounting_entries: { accounting_entry_lines: [] },
          } as Record<string, Row>
        )[table] ?? {};
      const row = this.add(table, { id, ...defaults, ...data });
      this.written.add(row);
      for (const item of items?.create ?? []) {
        const details = this.tables.bank_reconciliation_match_items;
        const detail = { id: details.length + 1, match_id: id, ...item };
        details.push(detail);
        this.written.add(detail);
      }
      return this.view(table, row);
    };
    return {
      findMany: async (args: Row = {}) => {
        this.assertFields(table, args);
        return read(args.where).map((row) => project(row, args));
      },
      findFirst: async ({ where, orderBy, ...args }: Row = {}) => {
        this.assertFields(table, args);
        const rows = read(where);
        // El último criterio primero: el orden estable respeta los demás.
        for (const order of [orderBy ?? []].flat().reverse()) {
          const [key, direction] = Object.entries(order)[0];
          const sign = direction === 'desc' ? -1 : 1;
          rows.sort((a, b) =>
            typeof a[key] === 'string'
              ? sign * a[key].localeCompare(b[key])
              : sign * (Number(a[key]) - Number(b[key])),
          );
        }
        return rows[0] ?? null;
      },
      count: async ({ where }: Row = {}) => read(where).length,
      create: async ({ data, ...args }: Row) => {
        this.assertFields(table, args);
        return create(data);
      },
      createMany: async ({ data, skipDuplicates }: Row) => {
        // La unicidad (cuenta, external_id) de la base.
        const fresh = data.filter(
          (row: Row, index: number) =>
            !skipDuplicates ||
            ![...this.tables[table], ...data.slice(0, index)].some(
              (other) =>
                row.external_id &&
                other.bank_account_id === row.bank_account_id &&
                other.external_id === row.external_id,
            ),
        );
        fresh.forEach(create);
        return { count: fresh.length };
      },
      update: async ({ where, data, ...args }: Row) => {
        this.assertFields(table, args);
        const row = raw(where.id);
        for (const [key, value] of Object.entries<any>(data)) {
          row[key] = value?.increment
            ? (row[key] ?? 0) + value.increment
            : value;
        }
        return this.view(table, row);
      },
      updateMany: async ({ where, data }: Row) => {
        const rows = read(where);
        rows.forEach((row) => Object.assign(raw(row.id), data));
        return { count: rows.length };
      },
      delete: async ({ where }: Row) => {
        const index = this.tables[table].indexOf(raw(where.id));
        cascade([where.id]);
        return this.tables[table].splice(index, 1)[0];
      },
      deleteMany: async ({ where }: Row) => {
        const ids = read(where).map((row) => row.id);
        cascade(ids);
        this.tables[table] = this.tables[table].filter(
          (row) => !ids.includes(row.id),
        );
        return { count: ids.length };
      },
    };
  }

  private buildPrisma(): Row {
    // El cliente real agrega solo la tienda de la sesión (o la entidad
    // fiscal en los asientos); `withoutScope` no agrega nada.
    const scopes: Record<string, () => Row> = {
      payments: () => ({ orders: { store_id: this.store_id } }),
      expenses: () => ({ store_id: this.store_id }),
      accounting_entries: () =>
        this.fiscal_scope === 'STORE' ? { store_id: this.store_id } : {},
    };
    const client: Row = {};
    const unscoped: Row = {};
    for (const table of Object.keys(this.tables)) {
      client[table] = this.model(table, scopes[table] ?? (() => ({})));
      unscoped[table] = this.model(table, () => ({}));
    }
    const entryLines = (where: Row): Row[] =>
      this.where('accounting_entries', scopes.accounting_entries())
        .flatMap((entry) => entry.accounting_entry_lines)
        .filter((line: Row) => matchesWhere(line, where));
    client.accounting_entry_lines = {
      createMany: async ({ data }: Row) => {
        for (const { entry_id, ...line } of data) {
          this.tables.accounting_entries
            .find((entry) => entry.id === entry_id)!
            .accounting_entry_lines.push(line);
        }
        return { count: data.length };
      },
      count: async ({ where }: Row) => entryLines(where).length,
      aggregate: async ({ where }: Row) => {
        const lines = entryLines(where);
        const sum = (key: string) =>
          lines.reduce(
            (total: Prisma.Decimal, item: Row) => total.plus(item[key]),
            money(0),
          );
        return {
          _sum: {
            debit_amount: sum('debit_amount'),
            credit_amount: sum('credit_amount'),
          },
        };
      },
    };
    const settingsOf = (store_id: number) => ({
      settings: {
        bank_reconciliation: {
          enabled: this.enabled,
          ...(this.allow_reopen !== undefined && {
            allow_reopen: this.allow_reopen,
          }),
          ...(this.locked_stores.has(store_id) && { allow_reopen: false }),
        },
      },
      stores: { timezone: 'America/Bogota' },
    });
    // El cliente de la tienda solo lee la configuración de la suya.
    client.store_settings = {
      findFirst: async () => settingsOf(this.store_id),
    };
    unscoped.store_settings = {
      findFirst: async ({ where }: Row) => settingsOf(where.store_id),
    };
    unscoped.ai_engine_applications = {
      findUnique: async () => ({ is_active: this.ai_active }),
    };
    client.withoutScope = () => unscoped;
    client.$queryRaw = async () => [];
    client.$executeRaw = async () => 0;
    // Todo o nada, como en la base: un error deja las filas como estaban.
    // Lo que otra persona guardó mientras tanto se queda.
    client.$transaction = async (run: (tx: Row) => Promise<unknown>) => {
      const before = Object.entries(this.tables).map(
        ([table, rows]) =>
          [table, rows.map((row) => [row, { ...row }] as const)] as const,
      );
      try {
        return await run(client);
      } catch (error) {
        for (const [table, rows] of before) {
          const known = new Set(rows.map(([row]) => row));
          this.tables[table] = [
            ...rows.map(([row, copy]) => Object.assign(row, copy)),
            ...this.tables[table].filter(
              (row) => !known.has(row) && !this.written.has(row),
            ),
          ];
        }
        throw error;
      }
    };
    return client;
  }
}
