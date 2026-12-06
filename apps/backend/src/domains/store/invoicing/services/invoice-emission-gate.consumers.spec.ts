import { FiscalProcessReadinessService } from '../../../../common/services/fiscal-process-readiness.service';
import { FiscalInvoiceThresholdService } from '../../../../common/services/fiscal-invoice-threshold.service';
import { InvoicingService } from '../invoicing.service';
import { InvoiceEmissionGateService } from './invoice-emission-gate.service';

/**
 * F5-R8 (Q6 = A) · T5.8 · fix P2-5 — the lock is ONE: the gate registers its
 * `evaluate` in `FiscalProcessReadinessService` (`onModuleInit`) and every
 * consumer asks through it. Built with the REAL readiness service, so a
 * missing registration makes these specs fail.
 */
describe('Emission held by pending items — consumers of the lock (F5-R8)', () => {
  const certificate = {
    key: 'dian.certificate',
    label: 'Certificado digital',
    family: 'invoicing',
    blocks_emission: true,
    action_route: '/admin/invoicing/activation',
  };
  const ctx = { organization_id: 6, store_id: 10 };

  const build = (opts: { flagged: boolean; areaEnabled?: boolean; pending?: any[] }) => {
    const prisma: any = {
      withoutScope: () => ({
        dian_configurations: { findFirst: jest.fn().mockResolvedValue(null) },
      }),
    };
    const fiscalScope: any = { requireFiscalScope: jest.fn().mockResolvedValue('STORE') };
    const fiscalGate: any = {
      isAreaEnabled: jest.fn().mockResolvedValue(opts.areaEnabled ?? true),
    };
    const resolver: any = {
      getStatusBlock: jest.fn().mockResolvedValue({
        fiscal_status: {
          invoicing: { state: 'ACTIVE', activated_with_pending: opts.flagged },
        },
      }),
    };
    const pendingService: any = {
      emissionPending: jest.fn().mockResolvedValue(opts.pending ?? [certificate]),
    };
    const readiness = new FiscalProcessReadinessService(prisma, fiscalScope);
    const gate = new InvoiceEmissionGateService(
      prisma,
      fiscalScope,
      fiscalGate,
      undefined,
      readiness,
      resolver,
      pendingService,
    );
    gate.onModuleInit();
    return { gate, readiness, fiscalGate };
  };

  describe('registration of the evaluator', () => {
    it('without onModuleInit the readiness service has no lock (null), so the specs below prove the wiring', async () => {
      const prisma: any = {};
      const readiness = new FiscalProcessReadinessService(prisma, {} as any);

      await expect(readiness.isAreaAutomationReady('invoicing', ctx)).resolves.toBeNull();
    });

    it('isAreaAutomationReady answers the gate verdict: held with code and list', async () => {
      const { readiness } = build({ flagged: true });

      await expect(readiness.isAreaAutomationReady('invoicing', ctx)).resolves.toMatchObject({
        ready: false,
        alert: true,
        code: 'INVOICING_PENDING_001',
        pending: [expect.objectContaining({ key: 'dian.certificate' })],
      });
    });

    it('isProcessReady("emission") lists the pending items (F2 contract)', async () => {
      const { readiness } = build({ flagged: true });

      await expect(readiness.isProcessReady('emission', ctx)).resolves.toMatchObject({
        ready: false,
        missing: [
          {
            code: 'dian.certificate',
            message: 'Certificado digital',
            action_route: '/admin/invoicing/activation',
          },
        ],
      });
    });
  });

  describe('switch: InvoicingService.getElectronicEmissionEligibility', () => {
    const eligibility = (gate: InvoiceEmissionGateService) => {
      const invoicing: any = Object.create(InvoicingService.prototype);
      invoicing.emissionGate = gate;
      invoicing.getContext = () => ctx;
      return (invoicing as InvoicingService).getElectronicEmissionEligibility();
    };

    afterEach(() => jest.restoreAllMocks());

    it('area active with a blocking pending item → not eligible, alert («Factura sin emitir»), code and list', async () => {
      const { gate } = build({ flagged: true });

      await expect(eligibility(gate)).resolves.toEqual({
        eligible: false,
        reason:
          'Así no va a funcionar la emisión: falta el certificado digital. La emisión electrónica empieza a funcionar cuando completes lo pendiente.',
        code: 'INVOICING_PENDING_001',
        pending: [
          {
            key: 'dian.certificate',
            label: 'Certificado digital',
            action_route: '/admin/invoicing/activation',
          },
        ],
        alert: true,
      });
    });

    it('area activated complete (not flagged) → eligible, same as before', async () => {
      const { gate } = build({ flagged: false });

      await expect(eligibility(gate)).resolves.toMatchObject({ eligible: true, alert: false });
    });

    it('area INACTIVE → not eligible without mark (DT-44)', async () => {
      const { gate } = build({ flagged: true, areaEnabled: false });

      await expect(eligibility(gate)).resolves.toMatchObject({
        eligible: false,
        alert: false,
        code: 'INVOICING_AREA_001',
      });
    });
  });

  describe('5 UVT threshold (anonymous sale)', () => {
    const UVT_2026 = 52_374;
    const threshold = (readiness: FiscalProcessReadinessService, fiscalGate: any) => {
      const globalPrisma: any = {
        uvt_values: { findFirst: jest.fn().mockResolvedValue({ value: UVT_2026 }) },
        organizations: { findUnique: jest.fn().mockResolvedValue({ country_code: 'CO' }) },
      };
      const svc = new FiscalInvoiceThresholdService(globalPrisma, fiscalGate, readiness);
      jest.spyOn(svc as any, 'resolveUvt').mockResolvedValue(UVT_2026);
      return svc;
    };
    const sale = {
      organization_id: 6,
      store_id: 10,
      total_amount: UVT_2026 * 5 + 1,
      has_customer: false,
      year: 2026,
    };

    it('emission held → the limit is not enforced: the anonymous sale over 5 UVT is charged (no invoice can be emitted)', async () => {
      const { readiness, fiscalGate } = build({ flagged: true });
      const svc = threshold(readiness, fiscalGate);

      await expect(svc.evaluate(sale)).resolves.toMatchObject({ enforced: false, exceeds: false });
      await expect(svc.assertInvoiceNotRequired(sale)).resolves.toMatchObject({ exceeds: false });
    });

    it('emission not held → same as before: over 5 UVT without buyer requires the invoice', async () => {
      const { readiness, fiscalGate } = build({ flagged: false });
      const svc = threshold(readiness, fiscalGate);

      await expect(svc.evaluate(sale)).resolves.toMatchObject({ enforced: true, exceeds: true });
      const error: any = await svc.assertInvoiceNotRequired(sale).catch((e) => e);
      expect(error.errorCode).toBe('FISCAL_UVT_INVOICE_REQUIRED');
    });
  });
});
