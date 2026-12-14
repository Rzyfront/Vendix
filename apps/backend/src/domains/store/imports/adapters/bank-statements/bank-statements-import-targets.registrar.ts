import { Injectable, OnModuleInit } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { BankAccountsService } from '../../../accounting/bank-reconciliation/bank-accounts.service';
import { BankTransactionsService } from '../../../accounting/bank-reconciliation/bank-transactions.service';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { BankStatementImportTarget } from './bank-statement.import-target';

/**
 * Registers the bank statements target of the universal importer (u3-14,
 * §5.3.1 «Extractos»). There is no legacy handler to wrap: the adapter calls
 * the shared writer `BankTransactionsService.insertParsedTransactions` with
 * `{ tx }`, the same one «Importar extracto» of Bancos uses (D4).
 *
 * The statement extractor (`BankStatementExtractor`, OFX and MT940 through
 * the legacy `StatementParserFactory`) is NOT registered here: extractors
 * live in `TabularExtractorRegistry` (`extract/tabular/`, u1-04), which has
 * no registration API. The parent adds `new BankStatementExtractor(deps)`
 * to that list when it integrates the unit (§16.4), in the same change that
 * takes `bank_statement` out of `IMPORT_DEFERRED_KINDS`.
 *
 * Provider of `ImportsModule` (§16.3: the parent adds the line when it
 * integrates the unit, imports `AccountingModule`, which exports both
 * services, and runs `prisma-singleton:audit`).
 */
@Injectable()
export class BankStatementsImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly transactions: BankTransactionsService,
    private readonly accounts: BankAccountsService,
  ) {}

  onModuleInit(): void {
    this.registry.register(new BankStatementImportTarget(this.prisma, this.transactions, this.accounts));
  }
}
