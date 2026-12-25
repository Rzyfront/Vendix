import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { VendixWhatsappModule } from '../../../vendix-whatsapp/vendix-whatsapp.module';
import { AIChatModule } from '../ai-chat/ai-chat.module';
import { AnalyticsModule } from '../analytics/analytics.module';
import { CashRegistersModule } from '../cash-registers/cash-registers.module';
import { McpModule } from '../mcp/mcp.module';
import { OrdersModule } from '../orders/orders.module';
import { PaymentRequestsModule } from '../payment-requests/payment-requests.module';
import { SettingsModule } from '../settings/settings.module';
import { VexiModule } from '../vexi/vexi.module';
import { WithholdingTaxModule } from '../withholding-tax/withholding-tax.module';
import { VendixWhatsappApprovalsService } from './approvals.service';
import { FixedQueriesService } from './fixed-queries.service';
import { VendixWhatsappAssistantProcessor } from './vendix-whatsapp-assistant.processor';
import { VendixWhatsappAssistantService } from './vendix-whatsapp-assistant.service';

/** QUI-1380 — respuestas del WhatsApp de Vendix. Nadie importa este módulo. */
@Module({
  imports: [
    PrismaModule,
    VendixWhatsappModule,
    AIChatModule,
    AnalyticsModule,
    CashRegistersModule,
    McpModule,
    OrdersModule,
    PaymentRequestsModule,
    SettingsModule,
    VexiModule,
    WithholdingTaxModule,
  ],
  providers: [
    FixedQueriesService,
    VendixWhatsappApprovalsService,
    VendixWhatsappAssistantService,
    VendixWhatsappAssistantProcessor,
  ],
})
export class VendixWhatsappAssistantModule {}
