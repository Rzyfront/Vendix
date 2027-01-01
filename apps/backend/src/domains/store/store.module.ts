import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { BrandsModule } from './brands/brands.module';
import { CategoriesModule } from './categories/categories.module';
import { ProductsModule } from './products/products.module';
import { RefundsModule } from './refunds/refunds.module';
import { TaxesModule } from './taxes/taxes.module';
import { StoreOfficialFiscalModule } from './official-fiscal/official-fiscal.module';
import { OrdersModule } from './orders/orders.module';
import { PaymentsModule } from './payments/payments.module';
import { AddressesModule } from './addresses/addresses.module';
import { StoresModule } from './stores/stores.module';
import { InventoryModule } from './inventory/inventory.module';
import { PurchaseOrdersModule } from './orders/purchase-orders/purchase-orders.module';
import { StoreUsersModule } from './store-users/store-users.module';
import { StoreSecurityModule } from './security/store-security.module';
import { AttendanceModule } from './attendance/attendance.module';
import { SettingsModule } from './settings/settings.module';
import { StoreAIAgentsModule } from './ai-agents/ai-agents.module';
import { CustomersModule } from './customers/customers.module';
import { CrmInboxModule } from './customers/crm/conversations/crm-inbox.module';
import { CrmContactLinkModule } from './customers/crm/contact-link/crm-contact-link.module';
import { CustomerCrmModule } from './customers/crm/customer-crm.module';
import { TemplateFlowsModule } from './template-flows/template-flows.module';
import { EmailVexDesignModule } from './email-vex-design/email-vex-design.module';
import { StoreDomainsModule } from './domains/domains.module';
import { ShippingModule } from './shipping/shipping.module';
import { ExpensesModule } from './expenses/expenses.module';
import { ExpensesAnalyticsModule } from './expenses/analytics/expenses-analytics.module';
import { StoreLegalDocumentsModule } from './legal-documents/legal-documents.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { NotificationsModule } from './notifications/notifications.module';
import { InvoicingModule } from './invoicing/invoicing.module';
import { AccountingModule } from './accounting/accounting.module';
import { PayrollModule } from './payroll/payroll.module';
import { StorePayrollSettingsModule } from './payroll/payroll-settings.module';
import { ReportsModule } from './reports/reports.module';
import { StoreRolesModule } from './roles/store-roles.module';
import { PromotionsModule } from './promotions/promotions.module';
import { CouponsModule } from './coupons/coupons.module';
import { QuotationsModule } from './quotations/quotations.module';
import { QuotationProfilesModule } from './backend-quotations-profiles/quotation-profiles.module';
import { ContractsModule } from './contracts/contracts.module';
import { CashRegistersModule } from './cash-registers/cash-registers.module';
import { CloseNoticeModule } from './cash-registers/close-notice/close-notice.module';
import { KdsModule } from './kds/kds.module';
import { KdsVoiceModule } from './kds/voice/kds-voice.module';
import { LayawayModule } from './layaway/layaway.module';
import { DocumentsModule } from './documents/documents.module';
import { DocumentChecksModule } from './documents/checks/document-checks.module';
import { WorkflowsModule } from './workflows/workflows.module';
import { WithholdingTaxModule } from './withholding-tax/withholding-tax.module';
import { WithholdingReceivedCertificatesModule } from './withholding-tax/withholding-received-certificates.module';
import { ExogenousModule } from './exogenous/exogenous.module';
import { ReservationsModule } from './reservations/reservations.module';
import { ScheduledOrdersModule } from './scheduled-orders/scheduled-orders.module';
import { SchedulingModule } from './scheduling/scheduling.module';
import { ProductOptionsModule } from './product-options/product-options.module';
import { ReviewsModule } from './reviews/reviews.module';
import { AIChatModule } from './ai-chat/ai-chat.module';
import { VendixWhatsappAssistantModule } from './vendix-whatsapp-assistant/vendix-whatsapp-assistant.module';
import { VexiModule } from './vexi/vexi.module';
import { VexModule } from './vex/vex.module';
import { DispatchCouriersModule } from './dispatch-couriers/dispatch-couriers.module';
import { DispatchNotesModule } from './dispatch-notes/dispatch-notes.module';
import { DispatchRoutesModule } from './dispatch-routes/dispatch-routes.module';
import { CarrierModule } from './carrier/carrier.module';
import { LoyaltyModule } from './loyalty/loyalty.module';
import { McpModule } from './mcp/mcp.module';
import { AccountsReceivableModule } from './accounts-receivable/accounts-receivable.module';
import { WalletModule } from './wallet/wallet.module';
import { AccountsPayableModule } from './accounts-payable/accounts-payable.module';
import { CommissionsModule } from './commissions/commissions.module';
import { PaymentLinksModule } from './payment-links/payment-links.module';
import { PaymentRequestsModule } from './payment-requests/payment-requests.module';
import { PaymentValidationModule } from './payment-validation/payment-validation.module';
import { ReportedPaymentsModule } from './reported-payments/reported-payments.module';
import { PaymentCheckToolsModule } from './payment-check-tools/payment-check-tools.module';
import { PaymentVoiceModule } from './payment-voice/payment-voice.module';
import { CustomerQueueModule } from './customer-queue/customer-queue.module';
import { InvoiceDataRequestsModule } from './invoicing/invoice-data-requests/invoice-data-requests.module';
import { MetadataModule } from './metadata/metadata.module';
import { AccessModule } from '../../common/access/access.module';
import { StoreAccessGateModule } from './access-gate/store-access-gate.module';
import { DataCollectionModule } from './data-collection/data-collection.module';
import { ConsultationsModule } from './consultations/consultations.module';
import { SubscriptionsModule } from './subscriptions/subscriptions.module';
import { ChannelsModule } from './integrations/channels/channels.module';
import { MessagingChannelsModule } from './integrations/channels/messaging-channels.module';
import { MarketingAdCreativesModule } from './marketing-ad-creatives/marketing-ad-creatives.module';
import { PriceTiersModule } from './price-tiers/price-tiers.module';
import { UnitTypesModule } from './hospitality/unit-types/unit-types.module';
import { UnitsModule } from './hospitality/units/units.module';
import { LodgingReservationsModule } from './hospitality/reservations/reservations.module';
import { LodgingRatesModule } from './hospitality/rates/rates.module';
import { HousekeepingModule } from './hospitality/housekeeping/housekeeping.module';
import { LodgingChannelsModule } from './hospitality/channels/channels.module';
import { LodgingComplianceModule } from './hospitality/compliance/compliance.module';
import { RecipesModule } from './recipes/recipes.module';
import { ProductionOrdersModule } from './production/production.module';
import { ManufacturingModule } from './manufacturing/manufacturing.module';
import { KitchenFireModule } from './kitchen-fire/kitchen-fire.module';
import { TablesModule } from './tables/tables.module';
import { TrashModule } from './trash/trash.module';
import { MenusModule } from './menus/menus.module';
import { MembershipPlansModule } from './membership-plans/membership-plans.module';
import { MembershipsModule } from './memberships/memberships.module';
import { MembershipAccessModule } from './membership-access/membership-access.module';
import { UomModule } from './uom/uom.module';
import { BulkUploadsModule } from './bulk-uploads/bulk-uploads.module';
import { ImportCleanupModule } from './imports/cleanup/import-cleanup.module';
import { BulkImportModule } from './bulk-import/bulk-import.module';
import { ImportsModule } from './imports/imports.module';
import { WeeklyReportModule } from './weekly-report/weekly-report.module';
import { PrintFormatsModule } from './print-formats/print-formats.module';
import { VendixPrintModule } from './vendix-print/vendix-print.module';
import { KitchenPrintModule } from './kitchen-print/kitchen-print.module';
import { PrintTemplateDesignModule } from './print-formats/vex-design/print-template-design.module';
import { TemplatesModule } from './templates/templates.module';
import { CrmModule } from './crm/crm.module';
import { AppsModule } from './apps/apps.module';
import { ServiceStationsModule } from './service-stations/service-stations.module';
import { ServiceSessionsModule } from './service-sessions/service-sessions.module';
import { ServiceDepositsModule } from './service-deposits/service-deposits.module';
import { ServiceRemindersModule } from './service-reminders/service-reminders.module';
import { ServiceBudgetsModule } from './service-budgets/service-budgets.module';
import { RemindersModule } from './reminders/reminders.module';
import { AiAgentMemoryModule } from './ai-agent-memory/ai-agent-memory.module';

@Module({
  imports: [
    StoreAIAgentsModule,
    BrandsModule,
    CategoriesModule,
    ProductsModule,
    RefundsModule,
    TaxesModule,
    StoreOfficialFiscalModule,
    PurchaseOrdersModule,
    OrdersModule,
    PaymentsModule,
    AddressesModule,
    StoresModule,
    InventoryModule,
    StoreUsersModule,
    StoreSecurityModule,
    AttendanceModule,
    SettingsModule,
    CustomersModule,
    CrmInboxModule,
    CrmContactLinkModule,
    CustomerCrmModule,
    TemplateFlowsModule,
    EmailVexDesignModule,
    StoreDomainsModule,
    ShippingModule,
    ExpensesModule,
    ExpensesAnalyticsModule,
    StoreLegalDocumentsModule,
    AnalyticsModule,
    NotificationsModule,
    InvoicingModule,
    AccountingModule,
    PayrollModule,
    StorePayrollSettingsModule,
    ReportsModule,
    StoreRolesModule,
    PromotionsModule,
    CouponsModule,
    QuotationsModule,
    QuotationProfilesModule,
    ContractsModule,
    CashRegistersModule,
    CloseNoticeModule,
    KdsModule,
    KdsVoiceModule,
    LayawayModule,
    WorkflowsModule,
    DocumentsModule,
    DocumentChecksModule,
    WithholdingTaxModule,
    // QUI-576: certificados de retención recibidos de clientes agentes retenedores.
    WithholdingReceivedCertificatesModule,
    ExogenousModule,
    ReservationsModule,
    ScheduledOrdersModule,
    SchedulingModule,
    ProductOptionsModule,
    ReviewsModule,
    AIChatModule,
    // QUI-1380: preguntas por el WhatsApp de Vendix.
    VendixWhatsappAssistantModule,
    VexiModule,
    VexModule,
    DispatchCouriersModule,
    DispatchNotesModule,
    DispatchRoutesModule,
    CarrierModule,
    LoyaltyModule,
    McpModule,
    AccountsReceivableModule,
    WalletModule,
    AccountsPayableModule,
    CommissionsModule,
    PaymentLinksModule,
    PaymentRequestsModule,
    // QUI-1197 — módulo Pagos + asistente de validación de pagos.
    PaymentValidationModule,
    ReportedPaymentsModule,
    PaymentCheckToolsModule,
    PaymentVoiceModule,
    CustomerQueueModule,
    InvoiceDataRequestsModule,
    MetadataModule,
    AccessModule,
    StoreAccessGateModule,
    DataCollectionModule,
    ConsultationsModule,
    SubscriptionsModule,
    ChannelsModule,
    MessagingChannelsModule,
    MarketingAdCreativesModule,
    PriceTiersModule,
    UnitTypesModule,
    UnitsModule,
    LodgingReservationsModule,
    LodgingRatesModule,
    HousekeepingModule,
    LodgingChannelsModule,
    LodgingComplianceModule,
    RecipesModule,
    ProductionOrdersModule,
    ManufacturingModule,
    KitchenFireModule,
    TablesModule,
    TrashModule,
    MenusModule,
    MembershipPlansModule,
    MembershipsModule,
    MembershipAccessModule,
    UomModule,
    BulkUploadsModule,
    BulkImportModule,
    ImportCleanupModule,
    ImportsModule,
    WeeklyReportModule,
    PrintFormatsModule,
    VendixPrintModule,
    KitchenPrintModule,
    PrintTemplateDesignModule,
    TemplatesModule,
    CrmModule,
    AppsModule,
    ServiceStationsModule,
    ServiceSessionsModule,
    ServiceDepositsModule,
    ServiceRemindersModule,
    ServiceBudgetsModule,
    RemindersModule,
    AiAgentMemoryModule,
  ],
  exports: [PrintFormatsModule],
})
export class StoreDomainModule {}
