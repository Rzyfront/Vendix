import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Type } from '@nestjs/common';
import { routeHandlerPermissions } from '../../testing/controller-permissions';
import { PermissionsGuard } from '../../domains/auth/guards/permissions.guard';
import { MODULE_FLOW_KEY, ModuleFlowGuard } from './module-flow.guard';
import {
  PROCESS_READY_KEY,
  ProcessReadinessGuard,
} from './process-readiness.guard';

/**
 * F1 · T1.1 / T1.2 (F1-R1, F1-R2, F1-R3, F1-R8) — tabla método → decisión por
 * reflexión sobre los controladores que F1 toca:
 * - ningún handler de lectura o configuración lleva la guarda de área;
 * - la emisión (y aceptar/rechazar) la conserva, igual que hoy;
 * - las escrituras no emisoras de DT-38 llevan `@RequireProcessReady`;
 * - todos conservan `PermissionsGuard` y un `@Permissions` en cada handler;
 * - nómina sigue sin guarda de área (T1.2).
 */
const CONTROLLERS: Record<string, string> = {
  OrganizationFiscalController:
    '../../domains/fiscal-operations/organization-fiscal.controller',
  StoreFiscalController:
    '../../domains/fiscal-operations/store-fiscal.controller',
  OrgAccountMappingsController:
    '../../domains/organization/accounting/account-mappings/account-mappings.controller',
  OrgChartOfAccountsController:
    '../../domains/organization/accounting/chart-of-accounts/chart-of-accounts.controller',
  OrgFiscalPeriodsController:
    '../../domains/organization/accounting/fiscal-periods/fiscal-periods.controller',
  OrgJournalEntriesController:
    '../../domains/organization/accounting/journal-entries/journal-entries.controller',
  OrgAccountsPayableController:
    '../../domains/organization/accounts-payable/org-accounts-payable.controller',
  OrgAccountsReceivableController:
    '../../domains/organization/accounts-receivable/org-accounts-receivable.controller',
  OrgExogenousController:
    '../../domains/organization/exogenous/org-exogenous.controller',
  OrgIcaController: '../../domains/organization/taxes/org-ica.controller',
  OrgWithholdingTaxController:
    '../../domains/organization/withholding-tax/org-withholding-tax.controller',
  AccountMappingController:
    '../../domains/store/accounting/account-mappings/account-mapping.controller',
  EntryFailuresController:
    '../../domains/store/accounting/auto-entries/entry-failures.controller',
  BankAccountsController:
    '../../domains/store/accounting/bank-reconciliation/bank-accounts.controller',
  BankTransactionsController:
    '../../domains/store/accounting/bank-reconciliation/bank-transactions.controller',
  ReconciliationController:
    '../../domains/store/accounting/bank-reconciliation/reconciliation.controller',
  UnassignedPaymentsController:
    '../../domains/store/accounting/bank-reconciliation/unassigned-payments.controller',
  BudgetsController:
    '../../domains/store/accounting/budgets/budgets.controller',
  ChartOfAccountsController:
    '../../domains/store/accounting/chart-of-accounts/chart-of-accounts.controller',
  ConsolidationController:
    '../../domains/store/accounting/consolidation/consolidation.controller',
  FiscalPeriodsController:
    '../../domains/store/accounting/fiscal-periods/fiscal-periods.controller',
  FixedAssetCategoriesController:
    '../../domains/store/accounting/fixed-assets/fixed-asset-categories.controller',
  FixedAssetsController:
    '../../domains/store/accounting/fixed-assets/fixed-assets.controller',
  JournalEntriesController:
    '../../domains/store/accounting/journal-entries/journal-entries.controller',
  AccountingReportsController:
    '../../domains/store/accounting/reports/accounting-reports.controller',
  InvoiceDeliveryController:
    '../../domains/store/invoicing/delivery/invoice-delivery.controller',
  InvoiceDraftScanController:
    '../../domains/store/invoicing/invoice-draft-scan/invoice-draft-scan.controller',
  InvoicingController: '../../domains/store/invoicing/invoicing.controller',
  SupportDocumentScanController:
    '../../domains/store/invoicing/support-document-scan/support-document-scan.controller',
  PayrollRunsController:
    '../../domains/store/payroll/payroll-runs/payroll-runs.controller',
  WithholdingTaxController:
    '../../domains/store/withholding-tax/withholding-tax.controller',
};

/** Rutas que conservan `ModuleFlowGuard`: emisión, validar (numera), aceptar/rechazar y eventos DIAN. */
const EXPECTED_MODULE_FLOW: Record<string, Record<string, string>> = {
  InvoicingController: {
    'POST purchase-orders/:purchaseOrderId/support-document': 'invoicing',
    'POST orders/:orderId/emit': 'invoicing',
    'POST financial-accounts/:accountId/emit': 'invoicing',
    // Termina un documento soporte que quedó en proceso en la DIAN (QUI-1382).
    'POST :id/confirm-support': 'invoicing',
    'POST :id/events': 'invoicing',
    'POST :id/issue': 'invoicing',
    // Numera el borrador: gasta consecutivo DIAN (P2-2 de la revisión r1).
    'PATCH :id/validate': 'invoicing',
    'PATCH :id/send': 'invoicing',
    'PATCH :id/accept': 'invoicing',
    'PATCH :id/reject': 'invoicing',
  },
  OrgExogenousController: { 'POST reports/:id/submit': 'accounting' },
};

/** Escrituras no emisoras de DT-38 con su proceso. */
const EXPECTED_PROCESS_READY: Record<string, Record<string, string>> = {
  JournalEntriesController: {
    'POST /': 'manual_journal_entry',
    'PATCH :id/post': 'manual_journal_entry',
  },
  OrgJournalEntriesController: {
    'POST /': 'manual_journal_entry',
    'PATCH :id/post': 'manual_journal_entry',
  },
  PayrollRunsController: {
    'POST :id/calculate': 'payroll_settlement',
    'PATCH :id/approve': 'payroll_settlement',
  },
  WithholdingTaxController: { 'POST apply/:invoiceId': 'withholding_apply' },
  StoreFiscalController: { 'POST declarations/draft': 'tax_declaration_draft' },
  OrganizationFiscalController: {
    'POST declarations/draft': 'tax_declaration_draft',
  },
};

function load(name: string): Type<unknown> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(CONTROLLERS[name])[name];
}

describe('Controladores fiscales: guardas por handler (F1 T1.1/T1.2)', () => {
  describe.each(Object.keys(CONTROLLERS))('%s', (name) => {
    const controller = load(name);
    const proto = controller.prototype as Record<string, unknown>;
    const handlers = routeHandlerPermissions(controller);
    const norm = (route: string) => route.replace(/ $/, ' /');

    it('la clase no lleva la guarda de área (lectura y configuración abiertas)', () => {
      expect(Reflect.getMetadata(MODULE_FLOW_KEY, controller)).toBeUndefined();
      const class_guards: unknown[] =
        Reflect.getMetadata(GUARDS_METADATA, controller) ?? [];
      expect(class_guards).not.toContain(ModuleFlowGuard);
      expect(class_guards).toContain(PermissionsGuard);
    });

    it('cada handler conserva un @Permissions (F1-R8)', () => {
      expect(handlers.length).toBeGreaterThan(0);
      for (const h of handlers) expect(h.permissions.length).toBeGreaterThan(0);
    });

    it('solo la emisión conserva ModuleFlowGuard (F1-R1, F1-R3)', () => {
      const found: Record<string, string> = {};
      for (const h of handlers) {
        const area = Reflect.getMetadata(
          MODULE_FLOW_KEY,
          proto[h.handler] as object,
        );
        if (area) {
          found[norm(h.route)] = area;
          const guards: unknown[] =
            Reflect.getMetadata(GUARDS_METADATA, proto[h.handler] as object) ??
            [];
          expect(guards).toContain(ModuleFlowGuard);
        }
      }
      expect(found).toEqual(EXPECTED_MODULE_FLOW[name] ?? {});
    });

    it('las escrituras no emisoras de DT-38 piden @RequireProcessReady (F1-R2)', () => {
      const found: Record<string, string> = {};
      for (const h of handlers) {
        const process = Reflect.getMetadata(
          PROCESS_READY_KEY,
          proto[h.handler] as object,
        );
        if (process) found[norm(h.route)] = process;
      }
      expect(found).toEqual(EXPECTED_PROCESS_READY[name] ?? {});
      if (EXPECTED_PROCESS_READY[name]) {
        expect(Reflect.getMetadata(GUARDS_METADATA, controller)).toContain(
          ProcessReadinessGuard,
        );
      }
    });
  });

  it('nómina sigue sin guarda de área (T1.2)', () => {
    const controller = load('PayrollRunsController');
    for (const h of routeHandlerPermissions(controller)) {
      expect(
        Reflect.getMetadata(
          MODULE_FLOW_KEY,
          (controller.prototype as any)[h.handler],
        ),
      ).toBeUndefined();
    }
  });
});
