import { Module, OnModuleInit } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ExpensesController } from './expenses.controller';
import { ExpensesService } from './expenses.service';
import { ExpenseFlowService } from './expense-flow/expense-flow.service';
import { ExpenseOpeningService } from './expense-flow/expense-opening.service';
import { ExpenseReceiptService } from './expense-receipt.service';
import { ExpenseScannerService } from './expense-scanner.service';
import { ExpenseScanProcessor } from './expense-scan.processor';
import { ResponseModule } from '../../../common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { S3Module } from '../../../common/services/s3.module';
import { AiIngestModule } from '../../../common/ai-ingest/ai-ingest.module';
import { CashRegistersModule } from '../cash-registers/cash-registers.module';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createExpenseTools } from '../../../ai-engine/tools/domains/expenses.tools';
import { createExpenseCategoryTools } from '../../../ai-engine/tools/domains/store-lists.tools';

@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    // ia-cargas F5a: the scan reads the invoice by pages (shared reader) and
    // the upload travels through S3, not Redis.
    S3Module,
    AiIngestModule,
    // QUI-1423: un gasto pagado con dinero de la caja sale de la caja abierta.
    CashRegistersModule,
    // Cola dedicada para el OCR asíncrono de facturas de gasto. El root BullMQ
    // (conexión Redis) es @Global vía QueueModule, así que aquí solo se declara
    // la cola local del dominio.
    BullModule.registerQueue({ name: 'expense-scan' }),
  ],
  controllers: [ExpensesController],
  providers: [
    ExpensesService,
    ExpenseFlowService,
    ExpenseOpeningService,
    ExpenseReceiptService,
    ExpenseScannerService,
    ExpenseScanProcessor,
  ],
  // ExpenseFlowService: Flujos runs expense actions and voids gated expenses.
  // ExpenseOpeningService: the importer asks about the same opening balances.
  exports: [ExpensesService, ExpenseFlowService, ExpenseOpeningService],
})
export class ExpensesModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly expenses: ExpensesService,
    private readonly expenseFlow: ExpenseFlowService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createExpenseTools({
        expensesService: this.expenses,
        expenseFlowService: this.expenseFlow,
      }),
    );
    this.toolRegistry.registerMany(
      createExpenseCategoryTools({
        expensesService: this.expenses,
      }),
    );
  }
}
