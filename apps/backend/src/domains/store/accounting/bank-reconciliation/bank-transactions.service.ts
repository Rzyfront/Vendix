import { Injectable, Logger } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { QueryBankTransactionDto } from './dto/query-bank-transaction.dto';
import { BankAccountsService } from './bank-accounts.service';
import { StatementParserFactory } from './parsers/statement-parser.factory';
import { Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { BankReconciliationAccessService } from './bank-reconciliation-access.service';
import {
  ColumnMappingConfig,
  ParsedTransaction,
} from './parsers/interfaces/parsed-transaction.interface';
import { rowFingerprint, splitRepeatedRows } from './statement-matching.util';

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

@Injectable()
export class BankTransactionsService {
  private readonly logger = new Logger(BankTransactionsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly bank_accounts_service: BankAccountsService,
    private readonly statement_parser_factory: StatementParserFactory,
    // QUI-1330: flujo nuevo, detrás del interruptor por tienda.
    private readonly access: BankReconciliationAccessService,
  ) {}

  async findAll(query: QueryBankTransactionDto) {
    const {
      bank_account_id,
      store_id,
      date_from,
      date_to,
      is_reconciled,
      search,
      page,
      limit,
    } = query;

    // QUI-1061 — valida visibilidad de la cuenta bancaria en el contexto actual.
    const account = await this.bank_accounts_service.findOne(bank_account_id);
    const own_lines = await this.ownLinesFilter(account);

    const skip = ((page || 1) - 1) * (limit || 50);
    const take = limit || 50;

    const where: Prisma.bank_transactionsWhereInput = {
      bank_account_id,
      ...(store_id !== undefined && { store_id }),
      ...(date_from && {
        transaction_date: {
          gte: new Date(date_from),
          ...(date_to && { lte: new Date(date_to) }),
        },
      }),
      ...(date_to &&
        !date_from && {
          transaction_date: { lte: new Date(date_to) },
        }),
      ...(is_reconciled !== undefined && { is_reconciled }),
      ...(search && {
        OR: [
          { description: { contains: search, mode: 'insensitive' as const } },
          { reference: { contains: search, mode: 'insensitive' as const } },
          { counterparty: { contains: search, mode: 'insensitive' as const } },
        ],
      }),
      ...(own_lines && { AND: [own_lines] }),
    };

    const [data, total] = await Promise.all([
      this.prisma.bank_transactions.findMany({
        where,
        skip,
        take,
        orderBy: { transaction_date: 'desc' },
        include: {
          store: {
            select: { id: true, name: true },
          },
          bank_reconciliation_matches: {
            select: {
              id: true,
              match_type: true,
              confidence_score: true,
              accounting_entry: {
                select: { id: true, entry_number: true, description: true },
              },
            },
          },
        },
      }),
      this.prisma.bank_transactions.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page: page || 1,
        limit: take,
        total_pages: Math.ceil(total / take),
      },
    };
  }

  async importStatement(
    bank_account_id: number,
    file: Buffer,
    filename: string,
    raw_column_mapping?: string,
  ) {
    const account = await this.bank_accounts_service.findOne(bank_account_id);
    if (account.can_edit === false) {
      throw new VendixHttpException(ErrorCodes.BANK_ACCOUNT_ORG_MANAGED);
    }
    if (await this.access.isEnabled()) {
      return this.importNewMovements(
        account,
        file,
        filename,
        raw_column_mapping,
      );
    }

    let column_mapping: any = undefined;
    if (account.column_mapping) {
      column_mapping = account.column_mapping;
    }

    let parse_result;
    try {
      parse_result = await this.statement_parser_factory.parse(
        file,
        filename,
        column_mapping,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      throw new VendixHttpException(ErrorCodes.STATEMENT_PARSE_ERROR, message);
    }

    if (parse_result.transactions.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.STATEMENT_PARSE_ERROR,
        'No transactions found in the file',
      );
    }

    const origin_store_id =
      RequestContextService.getContext()?.store_id ?? account.store_id ?? null;

    // Prepare records for insert
    const records = parse_result.transactions.map((tx) => ({
      bank_account_id,
      store_id: origin_store_id,
      transaction_date: tx.date,
      value_date: tx.value_date || null,
      description: tx.description,
      amount: tx.amount,
      type: tx.type,
      reference: tx.reference || null,
      external_id: tx.external_id || null,
      counterparty: tx.counterparty || null,
    }));

    // Use createMany with skipDuplicates (deduplication by bank_account_id + external_id)
    const result = await this.prisma.bank_transactions.createMany({
      data: records,
      skipDuplicates: true,
    });

    // Recalculate balance
    await this.bank_accounts_service.updateBalance(bank_account_id);

    this.logger.log(
      `Imported ${result.count} transactions for bank account ${bank_account_id} (${parse_result.transactions.length - result.count} duplicates skipped)`,
    );

    return {
      imported: result.count,
      total_parsed: parse_result.transactions.length,
      duplicates_skipped: parse_result.transactions.length - result.count,
      errors: parse_result.errors,
    };
  }

  async previewImport(
    bank_account_id: number,
    file: Buffer,
    filename: string,
    raw_column_mapping?: string,
  ) {
    const account = await this.bank_accounts_service.findOne(bank_account_id);
    if (await this.access.isEnabled()) {
      const { result, fresh, repeated } = await this.readStatement(
        account,
        file,
        filename,
        raw_column_mapping,
      );
      return {
        transactions: result.transactions,
        total_parsed: result.transactions.length,
        duplicates_found: repeated,
        new_transactions: fresh.length,
        errors: result.errors,
        account_number: result.account_number,
        statement_date: result.statement_date,
        opening_balance: result.opening_balance,
        closing_balance: result.closing_balance,
      };
    }

    let column_mapping: any = undefined;
    if (account.column_mapping) {
      column_mapping = account.column_mapping;
    }

    let parse_result;
    try {
      parse_result = await this.statement_parser_factory.parse(
        file,
        filename,
        column_mapping,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      throw new VendixHttpException(ErrorCodes.STATEMENT_PARSE_ERROR, message);
    }

    // Check for existing external_ids to report duplicates
    const external_ids = parse_result.transactions
      .map((tx) => tx.external_id)
      .filter(Boolean) as string[];

    let duplicate_count = 0;
    if (external_ids.length > 0) {
      duplicate_count = await this.prisma.bank_transactions.count({
        where: {
          bank_account_id,
          external_id: { in: external_ids },
        },
      });
    }

    return {
      transactions: parse_result.transactions,
      total_parsed: parse_result.transactions.length,
      duplicates_found: duplicate_count,
      new_transactions: parse_result.transactions.length - duplicate_count,
      errors: parse_result.errors,
      account_number: parse_result.account_number,
      statement_date: parse_result.statement_date,
      opening_balance: parse_result.opening_balance,
      closing_balance: parse_result.closing_balance,
    };
  }

  // ─── QUI-1330 · detrás del interruptor por tienda ──────────────────

  private async ownLinesFilter(
    account: Awaited<ReturnType<BankAccountsService['findOne']>>,
  ): Promise<Prisma.bank_transactionsWhereInput | null> {
    if (!(await this.access.isEnabled())) return null;
    const policy = await this.access.policy();
    return (await this.access.isResponsible(account, policy))
      ? null
      : this.access.ownLinesWhere(policy.store_id);
  }

  private async importNewMovements(
    account: Awaited<ReturnType<BankAccountsService['findOne']>>,
    file: Buffer,
    filename: string,
    raw_column_mapping?: string,
  ) {
    const { result, fresh, repeated, column_mapping } =
      await this.readStatement(account, file, filename, raw_column_mapping);

    // En una cuenta compartida la línea no es de quien sube el archivo: se
    // sabe de qué tienda es cuando se cruza.
    const store_id = RequestContextService.getContext()?.store_id ?? null;
    const shared = await this.access.isShared(account, store_id ?? 0);
    const created = await this.prisma.bank_transactions.createMany({
      data: fresh.map((tx) => ({
        bank_account_id: account.id,
        store_id: shared ? null : (store_id ?? account.store_id),
        transaction_date: tx.date,
        value_date: tx.value_date || null,
        description: tx.description,
        amount: tx.amount,
        type: tx.type,
        reference: tx.reference || null,
        external_id: tx.external_id || null,
        counterparty: tx.counterparty || null,
      })),
      // Dos envíos simultáneos del mismo archivo generan los mismos id.
      skipDuplicates: true,
    });
    if (raw_column_mapping && column_mapping) {
      await this.prisma.bank_accounts.update({
        where: { id: account.id },
        data: {
          column_mapping: column_mapping as unknown as Prisma.InputJsonValue,
        },
      });
    }
    await this.bank_accounts_service.updateBalance(account.id);

    const skipped = repeated + (fresh.length - created.count);
    this.logger.log(
      `Imported ${created.count} transactions for bank account ${account.id} (${skipped} duplicates skipped)`,
    );
    return {
      imported: created.count,
      total_parsed: result.transactions.length,
      duplicates_skipped: skipped,
      errors: result.errors,
    };
  }

  /** Lee el archivo y separa lo nuevo de lo que ya estaba (H2, H13). */
  private async readStatement(
    account: Awaited<ReturnType<BankAccountsService['findOne']>>,
    file: Buffer,
    filename: string,
    raw_column_mapping?: string,
  ) {
    const policy = await this.access.policy();
    if (!(await this.access.isResponsible(account, policy))) {
      throw new VendixHttpException(ErrorCodes.BANK_ACCOUNT_ORG_MANAGED);
    }
    const column_mapping = raw_column_mapping
      ? this.withSavedOptions(
          this.parseColumnMapping(raw_column_mapping),
          account.column_mapping as unknown as ColumnMappingConfig | null,
        )
      : ((account.column_mapping as unknown as ColumnMappingConfig | null) ??
        undefined);

    // Excel guarda el CSV con una marca invisible al inicio que se pega al
    // nombre de la primera columna.
    const has_bom = file.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
    const content = has_bom ? file.subarray(3) : file;

    let result;
    let bank_ids: boolean;
    try {
      const format = this.statement_parser_factory.getParser(filename, content);
      // Solo OFX (o una columna de id) trae un identificador puesto por el
      // banco; en CSV y MT940 lo calcula el lector y se repite.
      bank_ids =
        format === 'ofx' ||
        (format === 'csv' && !!column_mapping?.external_id_column);
      result = await this.statement_parser_factory.parse(
        content,
        filename,
        column_mapping,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      throw new VendixHttpException(ErrorCodes.STATEMENT_PARSE_ERROR, message);
    }
    if (result.transactions.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.STATEMENT_PARSE_ERROR,
        'No encontramos movimientos en el archivo. Revisa las columnas elegidas.',
      );
    }

    const times = result.transactions.map((tx) => tx.date.getTime());
    const first = times.reduce((a, b) => Math.min(a, b));
    const last = times.reduce((a, b) => Math.max(a, b));
    const with_id: ParsedTransaction[] = result.transactions.filter(
      (tx) => bank_ids && !!tx.external_id,
    );
    const without_id: ParsedTransaction[] = result.transactions.filter(
      (tx) => !bank_ids || !tx.external_id,
    );
    const stored = await this.prisma.bank_transactions.findMany({
      where: {
        bank_account_id: account.id,
        OR: [
          { transaction_date: { gte: new Date(first), lte: new Date(last) } },
          {
            external_id: { in: with_id.map((tx) => tx.external_id as string) },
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
    const fresh: ParsedTransaction[] = [];
    let repeated = 0;
    for (const tx of with_id) {
      const external_id = tx.external_id as string;
      if (taken.has(external_id)) {
        repeated++;
      } else {
        taken.add(external_id);
        fresh.push(tx);
      }
    }
    const split = splitRepeatedRows<ParsedTransaction>(
      without_id,
      stored.map((row) => ({
        date: row.transaction_date,
        amount: Number(row.amount),
        type: row.type,
        description: row.description,
      })),
    );
    repeated += split.repeated;
    for (const tx of split.fresh) {
      const base =
        tx.external_id ||
        createHash('sha256')
          .update(rowFingerprint(tx))
          .digest('hex')
          .substring(0, 16);
      let external_id = base;
      for (let n = 2; taken.has(external_id); n++) external_id = `${base}-${n}`;
      taken.add(external_id);
      fresh.push({ ...tx, external_id });
    }
    return { result, fresh, repeated, column_mapping };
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

  /** Con el bloqueo de la conciliación: no borra lo que otra persona cruza. */
  private async removeUnmatched(
    id: number,
    bank_account_id: number,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT id FROM bank_accounts WHERE id = ${bank_account_id} FOR NO KEY UPDATE`;
      const { count } = await tx.bank_transactions.deleteMany({
        where: {
          id,
          bank_account_id,
          is_reconciled: false,
          bank_reconciliation_matches: { none: {} },
        },
      });
      if (count === 0) {
        throw new VendixHttpException(
          ErrorCodes.BANK_TRANSACTION_ALREADY_RECONCILED,
        );
      }
    });
  }

  async remove(id: number) {
    const transaction = await this.prisma.bank_transactions.findFirst({
      where: { id },
    });

    if (!transaction) {
      throw new VendixHttpException(ErrorCodes.BANK_TRANSACTION_NOT_FOUND);
    }

    const account = await this.bank_accounts_service.findOne(
      transaction.bank_account_id,
    );
    const enabled = await this.access.isEnabled();
    if (
      account.can_edit === false ||
      (enabled &&
        !(await this.access.isResponsible(account, await this.access.policy())))
    ) {
      throw new VendixHttpException(ErrorCodes.BANK_ACCOUNT_ORG_MANAGED);
    }

    if (transaction.is_reconciled) {
      throw new VendixHttpException(
        ErrorCodes.BANK_TRANSACTION_ALREADY_RECONCILED,
      );
    }

    const bank_account_id = transaction.bank_account_id;

    if (enabled) {
      await this.removeUnmatched(id, bank_account_id);
    } else {
      await this.prisma.bank_transactions.delete({
        where: { id },
      });
    }

    // Recalculate balance
    await this.bank_accounts_service.updateBalance(bank_account_id);
  }
}
