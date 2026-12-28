import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import { AuditService } from '../../../../common/audit/audit.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { S3PathHelper } from '../../../../common/helpers/s3-path.helper';
import { S3Service } from '../../../../common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { normalizeUploadFileName } from '../../bulk-uploads/bulk-file-fingerprint.util';
import { BankAccountsService } from './bank-accounts.service';
import { BankReconciliationAccessService } from './bank-reconciliation-access.service';
import {
  ColumnMappingConfig,
  ParsedTransaction,
} from './parsers/interfaces/parsed-transaction.interface';
import { compareAccountNumbers, findAccountBank, findBank } from './parsers/statement-bank.util';
import {
  StatementNotRecognizedError,
  StatementReaderService,
  StatementReading,
  TranscribedTable,
} from './parsers/statement-reader.service';
import {
  deleteStoredFile,
  StatementAiReaderService,
} from './statement-ai-reader.service';
import {
  RepeatableRow,
  rowFingerprint,
  splitRepeatedRows,
  toCents,
  toDayString,
} from './statement-matching.util';

type Account = Awaited<ReturnType<BankAccountsService['findOne']>>;

const MAPPING_COLUMNS = [
  'date_column',
  'description_column',
  'amount_column',
  'debit_column',
  'credit_column',
  'reference_column',
] as const;
const MAPPING_DATE_FORMATS = [
  'YYYY-MM-DD',
  'DD/MM/YYYY',
  'MM/DD/YYYY',
  'DD-MM-YYYY',
];

/** Un enlace para bajar el original dura lo que tarda en abrirse. */
const DOWNLOAD_SECONDS = 120;

/** Lo que la persona escribe o confirma en la pantalla. */
export interface StatementOptions {
  password?: string;
  opening_balance?: number;
  closing_balance?: number;
  /** Carga también los que parecen repetidos con otra descripción. */
  include_similar?: boolean;
  /** Cuántos parecidos vio al marcarlo: si ahora son otros, revisa de nuevo. */
  similar_seen?: number;
}

export type StatementProblem =
  | 'account_mismatch'
  | 'bank_mismatch'
  | 'balances_missing'
  | 'balances_mismatch';

interface EvaluatedStatement {
  reading: StatementReading;
  read_method: 'rules' | 'ai';
  sha256: string;
  column_mapping?: ColumnMappingConfig;
  opening_balance: number | null;
  closing_balance: number | null;
  /** Hay líneas sin leer: valen los saldos impresos, no los escritos. */
  balances_locked: { opening: boolean; closing: boolean };
  credits: number;
  debits: number;
  /** Lo que falta o sobra para que los saldos cuadren. */
  gap: number | null;
  account_check: ReturnType<typeof compareAccountNumbers>;
  /** El archivo nombra otro banco y no se ve el número de la cuenta. */
  other_bank: boolean;
  problem: StatementProblem | null;
  fresh: ParsedTransaction[];
  similar: ParsedTransaction[];
  repeated: number;
  /** El archivo trae identificadores puestos por el banco. */
  bank_ids: boolean;
}

/**
 * QUI-1330 — carga del extracto con el interruptor encendido: lee, comprueba
 * cuenta y saldos, separa lo repetido, guarda el original privado e importa.
 * Nada entra si los saldos no cuadran.
 */
@Injectable()
export class BankStatementsService {
  private readonly logger = new Logger(BankStatementsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly bank_accounts: BankAccountsService,
    private readonly access: BankReconciliationAccessService,
    private readonly reader: StatementReaderService,
    private readonly ai: StatementAiReaderService,
    private readonly s3: S3Service,
    private readonly paths: S3PathHelper,
    private readonly audit: AuditService,
  ) {}

  // ─── Leer y confirmar ──────────────────────────────────────────────

  async preview(
    account: Account,
    file: Buffer,
    filename: string,
    raw_column_mapping?: string,
    options: StatementOptions = {},
  ) {
    const statement = await this.evaluate(
      account,
      file,
      filename,
      raw_column_mapping,
      options,
    );
    const { reading, fresh, similar, repeated } = statement;
    const { result } = reading;
    return {
      transactions: result.transactions,
      total_parsed: result.transactions.length,
      duplicates_found: repeated,
      new_transactions: fresh.length,
      errors: result.errors,
      account_number: result.account_number,
      statement_date: result.statement_date,
      opening_balance: statement.opening_balance,
      closing_balance: statement.closing_balance,
      statement: {
        bank: reading.bank,
        account_check: statement.account_check,
        period_start: toDayString(reading.period.start),
        period_end: toDayString(reading.period.end),
        period_source: reading.period_source,
        read_method: statement.read_method,
        credits: statement.credits,
        debits: statement.debits,
        gap: statement.gap,
        break_at: reading.break_at ? toDayString(reading.break_at) : null,
        similar: similar.length,
        problem: statement.problem,
        balances_locked: statement.balances_locked,
        // Solo avisa: el banco se nombra, pero no en el encabezado.
        other_bank:
          statement.problem !== 'bank_mismatch' && statement.other_bank
            ? (reading.bank?.name ?? null)
            : null,
      },
    };
  }

  async import(
    account: Account,
    file: Buffer,
    filename: string,
    raw_column_mapping?: string,
    options: StatementOptions = {},
  ) {
    const statement = await this.evaluate(
      account,
      file,
      filename,
      raw_column_mapping,
      options,
    );
    if (statement.problem) {
      throw new VendixHttpException(
        ErrorCodes.BANK_STATEMENT_NOT_CONFIRMED,
        this.problemMessage(statement),
        { problem: statement.problem, gap: statement.gap },
      );
    }

    // En una cuenta compartida la línea no es de quien sube el archivo: se
    // sabe de qué tienda es cuando se cruza.
    const store_id = RequestContextService.getContext()?.store_id ?? null;
    const shared = await this.access.isShared(account, store_id ?? 0);
    const { reading, column_mapping } = statement;

    const imported = await this.withStoredFile(
      account,
      file,
      filename,
      statement.sha256,
      async (tx, statement_id) => {
        // Con la cuenta ya bloqueada: otra carga pudo entrar desde la revisión.
        const { fresh, similar } = await this.splitRepeated(
          tx,
          account.id,
          reading.result.transactions,
          statement.bank_ids,
        );
        if (
          options.include_similar &&
          similar.length !== (options.similar_seen ?? 0)
        ) {
          throw new VendixHttpException(
            ErrorCodes.BANK_STATEMENT_NOT_CONFIRMED,
            'Se acaban de cargar otros movimientos en esta cuenta. Revisa el extracto otra vez.',
          );
        }
        return this.insertMovements(tx, {
          account,
          movements: options.include_similar ? [...fresh, ...similar] : fresh,
          statement_id,
          store_id: shared ? null : (store_id ?? account.store_id),
          column_mapping: raw_column_mapping ? column_mapping : undefined,
        });
      },
      (count) => ({
        status: 'imported',
        read_method: statement.read_method,
        bank_code: reading.bank?.code ?? null,
        period_start: utcDay(reading.period.start),
        period_end: utcDay(reading.period.end),
        opening_balance: statement.opening_balance,
        closing_balance: statement.closing_balance,
        movements_count: reading.result.transactions.length,
        imported_count: { increment: count },
        imported_at: new Date(),
      }),
    );
    await this.bank_accounts.updateBalance(account.id);

    const skipped = reading.result.transactions.length - imported;
    this.logger.log(
      `Imported ${imported} transactions for bank account ${account.id} (${skipped} skipped)`,
    );
    return {
      imported,
      total_parsed: reading.result.transactions.length,
      duplicates_skipped: skipped,
      errors: reading.result.errors,
    };
  }

  /** Guarda el original y pide la lectura con IA del formato desconocido. */
  async startAiReading(
    account: Account,
    file: Buffer,
    filename: string,
    options: StatementOptions = {},
  ): Promise<{ job_id: string }> {
    await this.assertResponsible(account);
    const opened = await this.reader.open(file, filename);
    let pages: string[];
    try {
      await this.reader.read(opened, { password: options.password });
      throw new VendixHttpException(
        ErrorCodes.BANK_STATEMENT_AI_UNAVAILABLE,
        'Este extracto se lee sin IA.',
      );
    } catch (error) {
      if (!(error instanceof StatementNotRecognizedError)) throw error;
      pages = error.pages;
    }
    const status = await this.ai.status();
    if (status !== 'available') {
      throw new VendixHttpException(
        ErrorCodes.BANK_STATEMENT_AI_UNAVAILABLE,
        status === 'no_quota'
          ? 'La tienda ya usó su saldo de IA. Sube el extracto en Excel o CSV.'
          : undefined,
      );
    }
    let stored: { id: number; s3_key: string } | undefined;
    await this.withStoredFile(
      account,
      file,
      filename,
      sha256Of(file),
      async (_, id, s3_key) => {
        stored = { id, s3_key };
        return 0;
      },
      () => ({ status: 'reading' }),
    );
    return this.ai.start(
      stored as { id: number; s3_key: string },
      pages,
      !!options.password,
    );
  }

  // ─── Originales ────────────────────────────────────────────────────

  async list(bank_account_id: number) {
    const account = await this.bank_accounts.findOne(bank_account_id);
    await this.assertResponsible(account);
    const rows = await this.prisma.bank_statements.findMany({
      where: { bank_account_id: account.id },
      orderBy: { created_at: 'desc' },
      take: 60,
      select: {
        id: true,
        file_name: true,
        status: true,
        read_method: true,
        period_start: true,
        period_end: true,
        movements_count: true,
        created_at: true,
        s3_key: true,
      },
    });
    return rows.map(({ s3_key, ...row }) => ({ ...row, has_file: !!s3_key }));
  }

  async download(id: number): Promise<{ url: string }> {
    const statement = await this.findWithFile(id);
    const url = await this.s3.getPresignedUrl(
      statement.s3_key,
      DOWNLOAD_SECONDS,
      { downloadName: statement.file_name },
    );
    await this.track('bank_statement.download', id);
    return { url };
  }

  /** Borra el archivo (P13). Los movimientos y las conciliaciones quedan. */
  async removeFile(id: number): Promise<void> {
    const statement = await this.findWithFile(id);
    await deleteStoredFile(this.s3, statement.s3_key);
    await this.prisma.bank_statements.updateMany({
      where: { id },
      data: { s3_key: null, ai_tables: Prisma.DbNull },
    });
    await this.track('bank_statement.delete_file', id);
  }

  // ─── Internos ──────────────────────────────────────────────────────

  private async assertResponsible(account: Account): Promise<void> {
    if (!(await this.access.isEnabled())) {
      throw new VendixHttpException(ErrorCodes.BANK_STATEMENT_NOT_FOUND);
    }
    const policy = await this.access.policy();
    if (!(await this.access.isResponsible(account, policy))) {
      throw new VendixHttpException(ErrorCodes.BANK_ACCOUNT_ORG_MANAGED);
    }
  }

  private async findWithFile(id: number) {
    const statement = await this.prisma.bank_statements.findFirst({
      where: { id },
      select: {
        id: true,
        bank_account_id: true,
        file_name: true,
        s3_key: true,
      },
    });
    if (!statement?.s3_key) {
      throw new VendixHttpException(ErrorCodes.BANK_STATEMENT_NOT_FOUND);
    }
    await this.assertResponsible(
      await this.bank_accounts.findOne(statement.bank_account_id),
    );
    return { ...statement, s3_key: statement.s3_key };
  }

  private async track(action: string, id: number): Promise<void> {
    const user_id = RequestContextService.getContext()?.user_id;
    if (user_id) {
      await this.audit.logCustom(user_id, action, 'bank_statements', {}, id);
    }
  }

  private async evaluate(
    account: Account,
    file: Buffer,
    filename: string,
    raw_column_mapping: string | undefined,
    options: StatementOptions,
  ): Promise<EvaluatedStatement> {
    await this.assertResponsible(account);
    const saved =
      account.column_mapping as unknown as ColumnMappingConfig | null;
    const column_mapping = raw_column_mapping
      ? this.withSavedOptions(
          this.parseColumnMapping(raw_column_mapping),
          saved,
        )
      : (saved ?? undefined);
    const sha256 = sha256Of(file);
    const { reading, read_method } = await this.read(
      account.id,
      file,
      filename,
      sha256,
      column_mapping,
      options.password,
    );

    const { result, format, bank } = reading;
    const sum = (type: 'credit' | 'debit') =>
      result.transactions
        .filter((tx) => tx.type === type)
        .reduce((total, tx) => total + toCents(tx.amount), 0);
    const credits = sum('credit');
    const debits = sum('debit');
    // Con líneas sin leer, cambiar un saldo impreso escondería lo que falta.
    const incomplete = result.errors.length > 0;
    const balances_locked = {
      opening: incomplete && result.opening_balance !== undefined,
      closing: incomplete && result.closing_balance !== undefined,
    };
    const opening =
      (balances_locked.opening ? undefined : options.opening_balance) ??
      result.opening_balance ??
      null;
    const closing =
      (balances_locked.closing ? undefined : options.closing_balance) ??
      result.closing_balance ??
      null;
    const gap =
      opening === null || closing === null
        ? null
        : toCents(opening) + credits - debits - toCents(closing);

    const own_number = account.account_number ?? '';
    const own_printed = result.account_candidates?.find(
      (number) => compareAccountNumbers(number, own_number) === 'match',
    );
    result.account_number = own_printed ?? result.account_number;
    const account_check = compareAccountNumbers(
      result.account_number,
      own_number,
    );
    const own_bank =
      findAccountBank(account) ?? findBank(account.bank_code ?? '');
    const other_bank =
      account_check === 'unknown' &&
      !!bank &&
      !!own_bank &&
      bank.code !== own_bank.code;
    const problem = this.problemOf(
      account_check,
      other_bank && reading.bank_in_header,
      gap,
    );
    // Solo OFX (o una columna de id) trae un identificador puesto por el
    // banco; en CSV y MT940 lo calcula el lector y se repite.
    const bank_ids =
      format === 'ofx' ||
      (format === 'csv' && !!column_mapping?.external_id_column);
    const split = await this.splitRepeated(
      this.prisma,
      account.id,
      result.transactions,
      bank_ids,
    );
    return {
      reading,
      read_method,
      sha256,
      column_mapping,
      opening_balance: opening,
      closing_balance: closing,
      credits: credits / 100,
      debits: debits / 100,
      gap: gap === null ? null : gap / 100,
      balances_locked,
      account_check,
      other_bank,
      problem,
      bank_ids,
      ...split,
    };
  }

  private problemOf(
    account_check: EvaluatedStatement['account_check'],
    is_other_bank: boolean,
    gap: number | null,
  ): StatementProblem | null {
    if (account_check === 'mismatch') return 'account_mismatch';
    if (is_other_bank) return 'bank_mismatch';
    if (gap === null) return 'balances_missing';
    return gap === 0 ? null : 'balances_mismatch';
  }

  private problemMessage({ problem, reading }: EvaluatedStatement): string {
    switch (problem) {
      case 'account_mismatch':
        return 'El extracto es de otra cuenta. Elige la cuenta correcta.';
      case 'bank_mismatch':
        return `El extracto es de ${reading.bank?.name}. Elige la cuenta correcta.`;
      case 'balances_missing':
        return 'Escribe el saldo inicial y el saldo final del extracto.';
      default:
        return 'Los movimientos no cuadran con los saldos del extracto. No se cargó nada.';
    }
  }

  private async read(
    bank_account_id: number,
    file: Buffer,
    filename: string,
    sha256: string,
    column_mapping?: ColumnMappingConfig,
    password?: string,
  ): Promise<Pick<EvaluatedStatement, 'reading' | 'read_method'>> {
    const opened = await this.reader.open(file, filename);
    try {
      return {
        reading: await this.reader.read(opened, { password, column_mapping }),
        read_method: 'rules',
      };
    } catch (error) {
      if (!(error instanceof StatementNotRecognizedError)) throw error;
      const stored = await this.prisma.bank_statements.findFirst({
        where: { bank_account_id, file_sha256: sha256 },
        select: { ai_tables: true },
      });
      if (!stored?.ai_tables) {
        throw new VendixHttpException(
          ErrorCodes.BANK_STATEMENT_NOT_RECOGNIZED,
          `${error.message} Prueba con el extracto en Excel o CSV.`,
          { ai: await this.ai.status() },
        );
      }
      try {
        return {
          reading: await this.reader.read(opened, {
            transcribed: stored.ai_tables as unknown as TranscribedTable[],
            original_pages: error.pages,
          }),
          read_method: 'ai',
        };
      } catch (failure) {
        if (!(failure instanceof StatementNotRecognizedError)) throw failure;
        throw new VendixHttpException(
          ErrorCodes.STATEMENT_PARSE_ERROR,
          'La IA tampoco pudo leer los movimientos. Sube el extracto en Excel o CSV.',
        );
      }
    }
  }

  /** Separa lo nuevo de lo que ya estaba (H2, H13) y de lo que se parece. */
  private async splitRepeated(
    client: Pick<Prisma.TransactionClient, 'bank_transactions'>,
    bank_account_id: number,
    transactions: ParsedTransaction[],
    bank_ids: boolean,
  ): Promise<Pick<EvaluatedStatement, 'fresh' | 'similar' | 'repeated'>> {
    const times = transactions.map((tx) => tx.date.getTime());
    const first = times.reduce((a, b) => Math.min(a, b));
    const last = times.reduce((a, b) => Math.max(a, b));
    const has_id = (tx: ParsedTransaction) => bank_ids && !!tx.external_id;
    // Hay bancos que reutilizan el identificador: solo es el mismo movimiento
    // si además coinciden fecha, valor y sentido.
    const content = (row: Pick<RepeatableRow, 'date' | 'amount' | 'type'>) =>
      rowFingerprint({ ...row, description: '' });
    const reusedId = (tx: ParsedTransaction) =>
      `${(tx.external_id as string).slice(0, 238)}#${shortHash(content(tx))}`;
    const with_id = transactions.filter(has_id);
    const without_id = transactions.filter((tx) => !has_id(tx));
    const stored = await client.bank_transactions.findMany({
      where: {
        bank_account_id,
        OR: [
          {
            transaction_date: {
              gte: utcDay(new Date(first)),
              lte: new Date(last),
            },
          },
          {
            external_id: {
              in: with_id.flatMap((tx) => [
                tx.external_id as string,
                reusedId(tx),
              ]),
            },
          },
        ],
      },
      select: {
        transaction_date: true,
        amount: true,
        type: true,
        description: true,
        external_id: true,
      },
    });

    const taken = new Set(
      stored.flatMap((row) => (row.external_id ? [row.external_id] : [])),
    );
    // Lo guardado que nadie de este archivo ha explicado todavía.
    let unexplained = stored.map((row) => ({
      external_id: row.external_id,
      date: row.transaction_date,
      amount: Number(row.amount),
      type: row.type,
      description: row.description,
    }));
    const stored_by_id = new Map(
      unexplained.flatMap((row) =>
        row.external_id ? [[row.external_id, row] as const] : [],
      ),
    );
    const explained = new Set<(typeof unexplained)[number]>();
    const candidates: ParsedTransaction[] = [];
    let repeated = 0;
    const seen = new Set<string>();
    for (const tx of with_id) {
      const key = `${tx.external_id}|${content(tx)}`;
      const same = [tx.external_id as string, reusedId(tx)]
        .map((id) => stored_by_id.get(id))
        .find((row) => row && content(row) === content(tx));
      if (same) explained.add(same);
      if (same || seen.has(key)) {
        repeated++;
      } else {
        seen.add(key);
        candidates.push(tx);
      }
    }
    unexplained = unexplained.filter((row) => !explained.has(row));
    const split = splitRepeatedRows<ParsedTransaction>(without_id, unexplained);
    repeated += split.repeated;
    unexplained = splitRepeatedRows<(typeof unexplained)[number]>(
      unexplained,
      without_id,
    ).fresh;

    // Mismo día, valor y sentido con otra descripción: el mismo mes subido
    // antes en otro formato se cargaría dos veces.
    const all_candidates = [...candidates, ...split.fresh];
    const left = new Map<string, number>();
    for (const row of unexplained) {
      const key = content(row);
      left.set(key, (left.get(key) ?? 0) + 1);
    }
    const fresh: ParsedTransaction[] = [];
    const similar: ParsedTransaction[] = [];
    for (const tx of all_candidates) {
      const key = content(tx);
      const count = left.get(key) ?? 0;
      left.set(key, count - 1);
      const base = tx.external_id || shortHash(rowFingerprint(tx));
      let external_id = has_id(tx) && taken.has(base) ? reusedId(tx) : base;
      for (let n = 2; taken.has(external_id); n++) external_id = `${base}-${n}`;
      taken.add(external_id);
      (count > 0 ? similar : fresh).push({ ...tx, external_id });
    }
    return { fresh, similar, repeated };
  }

  /**
   * Una fila por archivo y cuenta. El original sube antes de la transacción;
   * si algo falla y era nuevo, se borra para no dejar copias sueltas.
   */
  private async withStoredFile(
    account: Account,
    file: Buffer,
    filename: string,
    file_sha256: string,
    action: (
      tx: Prisma.TransactionClient,
      statement_id: number,
      s3_key: string,
    ) => Promise<number>,
    changes: (count: number) => Prisma.bank_statementsUncheckedUpdateInput,
  ): Promise<number> {
    const same_file = { bank_account_id: account.id, file_sha256 };
    const existing = await this.prisma.bank_statements.findFirst({
      where: same_file,
      select: { s3_key: true },
    });
    const uploaded = existing?.s3_key
      ? null
      : await this.upload(file, filename);
    let used_upload = false;
    try {
      const count = await this.prisma.$transaction(
        async (tx: Prisma.TransactionClient) => {
          await tx.$queryRaw`SELECT id FROM bank_accounts WHERE id = ${account.id} FOR NO KEY UPDATE`;
          const current = await tx.bank_statements.findFirst({
            where: same_file,
            select: { id: true, s3_key: true },
          });
          const s3_key = current?.s3_key ?? uploaded;
          if (!s3_key) {
            // Alguien borró el archivo mientras tanto.
            throw new VendixHttpException(ErrorCodes.BANK_STATEMENT_NOT_FOUND);
          }
          used_upload = s3_key === uploaded;
          const context = RequestContextService.getContext();
          const id =
            current?.id ??
            (
              await tx.bank_statements.create({
                data: {
                  ...same_file,
                  organization_id: account.organization_id,
                  store_id: context?.store_id ?? null,
                  created_by_user_id: context?.user_id ?? null,
                  file_name: normalizeUploadFileName(filename),
                  file_size: file.length,
                  s3_key,
                  status: 'reading',
                },
                select: { id: true },
              })
            ).id;
          const inserted = await action(tx, id, s3_key);
          await tx.bank_statements.update({
            where: { id },
            data: { ...changes(inserted), s3_key },
          });
          return inserted;
        },
        { timeout: 30_000 },
      );
      if (uploaded && !used_upload) await this.discard(uploaded);
      return count;
    } catch (error) {
      if (uploaded) await this.discard(uploaded);
      throw error;
    }
  }

  private async insertMovements(
    tx: Prisma.TransactionClient,
    input: {
      account: Account;
      movements: ParsedTransaction[];
      statement_id: number;
      store_id: number | null;
      column_mapping?: ColumnMappingConfig;
    },
  ): Promise<number> {
    const { account } = input;
    const created = await tx.bank_transactions.createMany({
      data: input.movements.map((movement) => ({
        bank_account_id: account.id,
        bank_statement_id: input.statement_id,
        store_id: input.store_id,
        transaction_date: movement.date,
        value_date: movement.value_date || null,
        description: movement.description,
        amount: movement.amount,
        type: movement.type,
        reference: movement.reference || null,
        external_id: movement.external_id || null,
        counterparty: movement.counterparty || null,
      })),
      // Dos envíos simultáneos del mismo archivo generan los mismos id.
      skipDuplicates: true,
    });
    if (input.column_mapping) {
      await tx.bank_accounts.update({
        where: { id: account.id },
        data: {
          column_mapping:
            input.column_mapping as unknown as Prisma.InputJsonValue,
        },
      });
    }
    return created.count;
  }

  private async upload(file: Buffer, filename: string): Promise<string> {
    const context = RequestContextService.getContext();
    const store = await this.prisma.withoutScope().stores.findFirst({
      where: {
        id: context?.store_id ?? 0,
        organization_id: context?.organization_id ?? 0,
      },
      select: {
        id: true,
        slug: true,
        organizations: { select: { id: true, slug: true } },
      },
    });
    if (!store) throw new VendixHttpException(ErrorCodes.STORE_FIND_001);
    const extension =
      /\.[a-z0-9]{2,5}$/i.exec(filename)?.[0].toLowerCase() ?? '';
    // El nombre original puede traer datos de la persona: no va en la ruta.
    const key = `${this.paths.buildBankStatementPath(store.organizations, store)}/${randomUUID()}${extension}`;
    await this.s3.putObjectEncrypted(key, file, 'application/octet-stream');
    return key;
  }

  private async discard(key: string): Promise<void> {
    await deleteStoredFile(this.s3, key).catch(() =>
      this.logger.warn('Unused bank statement file not deleted'),
    );
  }

  /**
   * La pantalla solo elige columnas: lo demás que la cuenta ya tenía se
   * conserva. Las filas por saltar, solo si el archivo es del mismo formato.
   */
  private withSavedOptions(
    chosen: ColumnMappingConfig,
    saved: ColumnMappingConfig | null,
  ): ColumnMappingConfig {
    if (!saved) return chosen;
    const { external_id_column, counterparty_column, skip_rows } = saved;
    return {
      ...chosen,
      ...(external_id_column && { external_id_column }),
      ...(counterparty_column && { counterparty_column }),
      ...(skip_rows &&
        saved.date_column === chosen.date_column && { skip_rows }),
    };
  }

  private parseColumnMapping(raw: string): ColumnMappingConfig {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      value = null;
    }
    const source =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    const mapping: Record<string, string> = {};
    for (const key of MAPPING_COLUMNS) {
      const column = source[key];
      if (typeof column === 'string' && column && column.length <= 200) {
        mapping[key] = column;
      }
    }
    if (MAPPING_DATE_FORMATS.includes(source.date_format as string)) {
      mapping.date_format = source.date_format as string;
    }
    if (source.decimal_separator === ',' || source.decimal_separator === '.') {
      mapping.decimal_separator = source.decimal_separator;
    }
    if (
      !mapping.date_column ||
      !mapping.description_column ||
      !(
        mapping.amount_column ||
        (mapping.debit_column && mapping.credit_column)
      )
    ) {
      throw new VendixHttpException(ErrorCodes.INVALID_COLUMN_MAPPING);
    }
    return mapping as unknown as ColumnMappingConfig;
  }
}

const shortHash = (text: string): string =>
  createHash('sha256').update(text).digest('hex').substring(0, 16);

const sha256Of = (file: Buffer): string =>
  createHash('sha256').update(file).digest('hex');

/** Los lectores arman la fecha en hora local; la columna guarda el día. */
const utcDay = (date: Date): Date =>
  new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
