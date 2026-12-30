import { Module } from '@nestjs/common';
import { DashboardModule } from './dashboard/dashboard.module';
import { DomainsModule } from './domains/domains.module';
import { OrganizationsModule } from './organizations/organizations.module';
import { SuperadminAddressesModule } from './addresses/superadmin-addresses.module';
import { RolesModule } from './roles/roles.module';
import { PermissionsModule } from './permissions/permissions.module';
import { AuditModule } from './audit/audit.module';
import { StoresModule } from './stores/stores.module';
import { SuperadminWeeklyReportModule } from './weekly-report/superadmin-weekly-report.module';
import { UsersModule } from './users/users.module';
import { PaymentMethodsModule } from './payment-methods/payment-methods.module';
import { TemplatesModule } from './templates/templates.module';
import { CurrenciesModule } from './currencies/currencies.module';
import { ShippingModule } from './shipping/shipping.module';
import { LegalDocumentsModule } from './legal-documents/legal-documents.module';
import { SuperadminSupportModule } from './support/support.module';
import { AIEngineConfigModule } from './ai-engine/ai-engine.module';
import { HelpCenterAdminModule } from './help-center/help-center-admin.module';
import { MonitoringModule } from './monitoring/monitoring.module';
import { BackupModule } from './backups/backups.module';
import { PayrollDefaultsModule } from './payroll-defaults/payroll-defaults.module';
import { OfficialUvtModule } from './official-uvt/official-uvt.module';
import { OfficialFiscalModule } from './official-fiscal/official-fiscal.module';
import { SuperadminSubscriptionsModule } from './subscriptions/subscriptions.module';
import { SuperadminSettingsSyncModule } from './settings-sync/settings-sync.module';
import { SuperadminSocialSalesModule } from './social-sales/social-sales.module';
import { SuperadminMessagingPricesModule } from './messaging-prices/messaging-prices.module';
import { NotificationSoundsModule } from './notification-sounds/notification-sounds.module';
import { PlatformNotificationsModule } from './platform-notifications/platform-notifications.module';
import { SuperadminAccountingModule } from './accounting/superadmin-accounting.module';
import { SuperadminFiscalOperationsModule } from './fiscal-operations/superadmin-fiscal-operations.module';
import { SuperadminFiscalOnboardingModule } from './fiscal-onboarding/fiscal-onboarding.module';
import { SuperadminInvoicingModule } from './invoicing/superadmin-invoicing.module';
import { SuperadminTenantConfigModule } from './tenant-config/superadmin-tenant-config.module';
import { VendixWhatsappAdminModule } from './vendix-whatsapp/vendix-whatsapp-admin.module';
import { LearningRoutesAdminModule } from './learning-routes/learning-routes-admin.module';
import { LearningRoutesAiModule } from './learning-routes/ai/learning-routes-ai.module';
import { VideoLibraryAdminModule } from './video-library/video-library-admin.module';
import { WorkflowsOpsModule } from './workflows-ops/workflows-ops.module';

@Module({
  imports: [
    DashboardModule,
    DomainsModule,
    OrganizationsModule,
    SuperadminAddressesModule,
    PermissionsModule,
    RolesModule,
    StoresModule,
    SuperadminWeeklyReportModule,
    UsersModule,
    AuditModule,
    PaymentMethodsModule,
    TemplatesModule,
    CurrenciesModule,
    ShippingModule,
    LegalDocumentsModule,
    SuperadminSupportModule,
    AIEngineConfigModule,
    HelpCenterAdminModule,
    VideoLibraryAdminModule,
    LearningRoutesAdminModule,
    LearningRoutesAiModule,
    MonitoringModule,
    BackupModule,
    PayrollDefaultsModule,
    OfficialUvtModule,
    OfficialFiscalModule,
    SuperadminSubscriptionsModule,
    SuperadminSettingsSyncModule,
    SuperadminSocialSalesModule,
    VendixWhatsappAdminModule,
    SuperadminMessagingPricesModule,
    NotificationSoundsModule,
    PlatformNotificationsModule,
    SuperadminAccountingModule,
    SuperadminFiscalOperationsModule,
    SuperadminFiscalOnboardingModule,
    SuperadminInvoicingModule,
    SuperadminTenantConfigModule,
    WorkflowsOpsModule,
  ],
})
export class SuperadminDomainModule {}
