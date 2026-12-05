import { Module } from '@nestjs/common';
import { OrganizationsModule } from './organizations/organizations.module';
import { UsersModule } from './users/users.module';
import { RolesModule } from './roles/roles.module';

import { DomainsModule } from './domains/domains.module';
import { StoresModule } from './stores/stores.module';
import { AddressesModule } from './addresses/addresses.module';

import { SettingsModule } from './settings/settings.module';
import { SessionsModule } from './sessions/sessions.module';
import { LoginAttemptsModule } from './login-attempts/login-attempts.module';
import { PaymentPoliciesModule } from './payment-policies/payment-policies.module';
import { AuditModule } from './audit/audit.module';
import { ResellerModule } from './reseller/reseller.module';
import { OrganizationOrdersModule } from './orders/organization-orders.module';
import { OrgSubscriptionsModule } from './subscriptions/subscriptions.module';
import { OrgAccountingModule } from './accounting/accounting.module';
import { OrgInventoryModule } from './inventory/inventory.module';
import { OrgReportsModule } from './reports/reports.module';
import { OrgPurchaseOrdersModule } from './purchase-orders/purchase-orders.module';
import { OrgPayrollSettingsModule } from './payroll/payroll-settings.module';
import { OrgPayrollModule } from './payroll/org-payroll.module';
import { OrgInvoicingModule } from './invoicing/invoicing.module';
import { OrgTaxesModule } from './taxes/taxes.module';
// Fiscal CRUD parity twins (org-owns-fiscal) — delegate to store services
// via OrgAccountingScopeService.runWithStoreContext.
import { OrgWithholdingTaxModule } from './withholding-tax/org-withholding-tax.module';
import { OrgExogenousModule } from './exogenous/org-exogenous.module';
import { OrgIcaModule } from './taxes/org-ica.module';
import { OrgAccountsReceivableModule } from './accounts-receivable/org-accounts-receivable.module';
import { OrgAccountsPayableModule } from './accounts-payable/org-accounts-payable.module';
import { OrgAccessGateModule } from './access-gate/org-access-gate.module';
import { ApiPartnerMerchantsModule } from './api-partner/merchants/merchants.module';
import { ApiPartnerFiscalModule } from './api-partner/fiscal/api-partner-fiscal.module';
import { ApiPartnerDocumentsModule } from './api-partner/documents/documents.module';
import { ApiPartnerOffboardingModule } from './api-partner/offboarding/offboarding.module';

@Module({
  imports: [
    OrganizationsModule,
    UsersModule,
    RolesModule,

    DomainsModule,
    StoresModule,
    AddressesModule,
    SettingsModule,
    SessionsModule,
    LoginAttemptsModule,
    PaymentPoliciesModule,
    AuditModule,
    ResellerModule,
    OrganizationOrdersModule,
    OrgSubscriptionsModule,
    OrgAccountingModule,
    OrgInventoryModule,
    OrgReportsModule,
    OrgPurchaseOrdersModule,
    OrgPayrollSettingsModule,
    OrgPayrollModule,
    OrgInvoicingModule,
    OrgTaxesModule,
    OrgWithholdingTaxModule,
    OrgExogenousModule,
    OrgIcaModule,
    OrgAccountsReceivableModule,
    OrgAccountsPayableModule,
    OrgAccessGateModule,
    ApiPartnerMerchantsModule,
    ApiPartnerFiscalModule,
    ApiPartnerDocumentsModule,
    ApiPartnerOffboardingModule,
  ],
})
export class OrganizationDomainModule {}
