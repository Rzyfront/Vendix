import { Module, OnModuleInit } from '@nestjs/common';
import { AccountsReceivableController } from './accounts-receivable.controller';
import { AccountsReceivableService } from './accounts-receivable.service';
import { ArAgingService } from './services/ar-aging.service';
import { ArCollectionService } from './services/ar-collection.service';
import { PaymentAgreementService } from './services/payment-agreement.service';
import { ArCollectionActivityService } from './services/ar-collection-activity.service';
import { CreditSurplusService } from './services/credit-surplus.service';
import { ArEventsListener } from './listeners/ar-events.listener';
import { CreditInstallmentRemindersJob } from './jobs/credit-installment-reminders.job';
import { CreditInstallmentReminderEmailListener } from './listeners/credit-installment-reminder-email.listener';
import { EmailModule } from '../../../email/email.module';
import { CashRegistersModule } from '../cash-registers/cash-registers.module';
import { ResponseModule } from '../../../common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
// The receivables-payables tool family spans both sides of the ledger; this
// module owns the registration and imports the AP side (which does not import
// back, so no cycle).
import { AccountsPayableModule } from '../accounts-payable/accounts-payable.module';
import { AccountsPayableService } from '../accounts-payable/accounts-payable.service';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createReceivablesPayablesTools } from '../../../ai-engine/tools/domains/receivables-payables.tools';
import { createReceivablesVexTools } from '../../../ai-engine/tools/domains/receivables-vex.tools';
// FV4 · TV4: el perfil de cobro edita al cliente con el servicio de la pantalla
// de clientes. CustomersModule no importa este módulo, así que no hay ciclo DI.
import { CustomersModule } from '../customers/customers.module';
import { CustomersService } from '../customers/customers.service';
import { S3Module } from '../../../common/services/s3.module';
import { S3Service } from '../../../common/services/s3.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
} from '../../../common/utils/store-timezone.util';
import { TemplateFlowsModule } from '../template-flows/template-flows.module';

@Module({
  // EmailModule: recordatorio de cuota al cliente por correo.
  imports: [
    // QUI-1131: existing automatic emails can send a store template instead.
    TemplateFlowsModule,
    PrismaModule,
    ResponseModule,
    AccountsPayableModule,
    CashRegistersModule,
    EmailModule,
    CustomersModule,
    S3Module,
  ],
  controllers: [AccountsReceivableController],
  providers: [
    AccountsReceivableService,
    ArAgingService,
    ArCollectionService,
    PaymentAgreementService,
    ArCollectionActivityService,
    CreditSurplusService,
    ArEventsListener,
    CreditInstallmentRemindersJob,
    CreditInstallmentReminderEmailListener,
  ],
  exports: [AccountsReceivableService, ArCollectionActivityService],
})
export class AccountsReceivableModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly receivable: AccountsReceivableService,
    private readonly payable: AccountsPayableService,
    private readonly aging: ArAgingService,
    private readonly agreements: PaymentAgreementService,
    private readonly customers: CustomersService,
    private readonly s3: S3Service,
    private readonly storePrisma: StorePrismaService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createReceivablesPayablesTools({
        accountsReceivableService: this.receivable,
        accountsPayableService: this.payable,
      }),
    );
    // FV4 · TV4: Vex en cartera (edades, estado de cuenta, exportación,
    // perfil de cobro, acuerdo de pago y castigo) sobre los servicios de la
    // pantalla. Sin cupo de crédito (R14).
    this.toolRegistry.registerMany(
      createReceivablesVexTools({
        accountsReceivableService: this.receivable,
        agingService: this.aging,
        agreementService: this.agreements,
        customersService: this.customers,
        s3: this.s3,
        storeTimezone: (store_id) =>
          store_id
            ? resolveStoreTimezone(this.storePrisma, store_id)
            : Promise.resolve(DEFAULT_STORE_TIMEZONE),
      }),
    );
  }
}
