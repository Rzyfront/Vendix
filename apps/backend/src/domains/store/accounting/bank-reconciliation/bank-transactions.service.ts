import { Injectable, Logger } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { QueryBankTransactionDto } from './dto/query-bank-transaction.dto';
import { BankAccountsService } from './bank-accounts.service';
import { StatementParserFactory } from './parsers/statement-parser.factory';
import type { ParsedTransaction } from './parsers/interfaces/parsed-transaction.interface';
import { Prisma } from '@prisma/client';
import { BankReconciliationAccessService } from './bank-reconciliation-access.service';
import {
  BankStatementsService,
  StatementOptions,
} from './bank-statements.service';

@Injectable()
export class BankTransactionsService {
  private readonly logger = new Logger(BankTransactionsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly bank_accounts_service: BankAccountsService,
    private readonly statement_parser_factory: StatementParserFactory,
    // QUI-1330: flujo nuevo, detrás del interruptor por tienda.
    private readonly access: BankReconciliationAccessService,
    private readonly statements: BankStatementsService,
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

    const [rows, total] = await Promise.all([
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
                select: {
                  id: true,
                  entry_number: true,
                  description: true,
                  store_id: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.bank_transactions.count({ where }),
    ]);

    const own_store_id = own_lines
      ? RequestContextService.getContext()?.store_id
      : null;
    return {
      // Quien no concilia la cuenta compartida no recibe el registro de otra
      // tienda, aunque el movimiento sea de la suya.
      data: rows.map((row) => ({
        ...row,
        bank_reconciliation_matches: row.bank_reconciliation_matches.map(
          ({ accounting_entry, ...match }) => {
            const { store_id: entry_store_id, ...entry } =
              accounting_entry ?? {};
            const visible =
              accounting_entry !== null &&
              (own_store_id === null || entry_store_id === own_store_id);
            return { ...match, accounting_entry: visible ? entry : null };
          },
        ),
      })),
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
    options?: StatementOptions,
  ) {
    const account = await this.bank_accounts_service.findOne(bank_account_id);
    if (account.can_edit === false) {
      throw new VendixHttpException(ErrorCodes.BANK_ACCOUNT_ORG_MANAGED);
    }
    if (await this.access.isEnabled()) {
      return this.statements.import(
        account,
        file,
        filename,
        raw_column_mapping,
        options,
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

    const result = await this.insertParsedTransactions(
      bank_account_id,
      parse_result.transactions,
      { origin_store_id },
    );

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

  /**
   * Shared writer of a parsed statement (C1: the legacy «Importar extracto»
   * and the universal importer, u3-14). Inserts with `skipDuplicates`
   * (deduplication by `bank_account_id + external_id`) and recalculates the
   * account balance.
   *
   * - Without `tx` (legacy path, unchanged): `createMany` on the scoped
   *   client and `updateBalance(bank_account_id)`; returns `{ count }`.
   * - With `tx` (importer page transaction): `createManyAndReturn`, which
   *   returns ONLY the rows it created (`created`: one per id), and the
   *   balance is recalculated inside the same `tx`.
   *
   * `origin_store_id` defaults to the store of the request context.
   */
  async insertParsedTransactions(
    bank_account_id: number,
    rows: ParsedTransaction[],
    options: {
      tx?: Prisma.TransactionClient;
      origin_store_id?: number | null;
    } = {},
  ): Promise<{
    count: number;
    created?: { id: number; external_id: string | null }[];
  }> {
    const origin_store_id =
      options.origin_store_id !== undefined
        ? options.origin_store_id
        : (RequestContextService.getContext()?.store_id ?? null);

    // Prepare records for insert
    const records = rows.map((tx) => ({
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

    if (options.tx) {
      const created = await options.tx.bank_transactions.createManyAndReturn({
        data: records,
        skipDuplicates: true,
        select: { id: true, external_id: true },
      });
      await this.bank_accounts_service.updateBalance(
        bank_account_id,
        options.tx,
      );
      return { count: created.length, created };
    }

    // Use createMany with skipDuplicates (deduplication by bank_account_id + external_id)
    const result = await this.prisma.bank_transactions.createMany({
      data: records,
      skipDuplicates: true,
    });

    // Recalculate balance
    await this.bank_accounts_service.updateBalance(bank_account_id);

    return { count: result.count };
  }

  /** QUI-1330: pide a la IA la lectura de un formato que no reconocemos. */
  async startAiReading(
    bank_account_id: number,
    file: Buffer,
    filename: string,
    options?: StatementOptions,
  ) {
    const account = await this.bank_accounts_service.findOne(bank_account_id);
    return this.statements.startAiReading(account, file, filename, options);
  }

  async previewImport(
    bank_account_id: number,
    file: Buffer,
    filename: string,
    raw_column_mapping?: string,
    options?: StatementOptions,
  ) {
    const account = await this.bank_accounts_service.findOne(bank_account_id);
    if (await this.access.isEnabled()) {
      return this.statements.preview(
        account,
        file,
        filename,
        raw_column_mapping,
        options,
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
