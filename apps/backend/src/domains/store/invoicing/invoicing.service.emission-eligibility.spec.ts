import { InvoicingService } from './invoicing.service';
import { InvoiceEmissionGateService } from './services/invoice-emission-gate.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';

/**
 * F2-R7 (DT-39, DT-44) — el interruptor de elegibilidad llama al MISMO candado
 * de emisión (plan → área → habilitación) y devuelve
 * `{ eligible, reason, code, pending?, alert }`. Sus seis llamadas (POS ×2,
 * ecommerce/webhook, emisión de un paso, facturación masiva, hospitalidad)
 * siguen leyendo `eligible`/`reason` igual que antes.
 */
describe('InvoicingService.getElectronicEmissionEligibility (F2-R7)', () => {
  const planError = new VendixHttpException(
    ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
    'No puedes emitir facturas porque tu plan Emprendedor no tiene facturación electrónica.',
    { reason: 'emission', upgrade_url: '/admin/subscription/plans?from=invoicing' },
  );

  const build = (opts: {
    planBlocks?: boolean;
    areaEnabled?: boolean;
    config?: Record<string, unknown> | null;
  }) => {
    const findFirst = jest.fn().mockResolvedValue(opts.config ?? null);
    const fiscalGate = { isAreaEnabled: jest.fn().mockResolvedValue(opts.areaEnabled ?? true) };
    const planGate = {
      assertIncludes: opts.planBlocks
        ? jest.fn().mockRejectedValue(planError)
        : jest.fn().mockResolvedValue(undefined),
    };
    const gate = new InvoiceEmissionGateService(
      { withoutScope: () => ({ dian_configurations: { findFirst } }) } as any,
      { requireFiscalScope: jest.fn().mockResolvedValue('STORE') } as any,
      fiscalGate as any,
      planGate as any,
    );
    // Solo se ejerce el interruptor: el resto del servicio no participa.
    const service = Object.create(InvoicingService.prototype) as InvoicingService;
    (service as any).emissionGate = gate;
    return { service, planGate, fiscalGate, findFirst };
  };

  const ctx = {
    user_id: 9,
    organization_id: 6,
    store_id: 10,
    is_owner: false,
    is_super_admin: false,
  } as any;
  const ask = (service: InvoicingService, document?: any) =>
    RequestContextService.run(ctx, () =>
      service.getElectronicEmissionEligibility(document),
    );

  it('plan sin emisión y área sin activar ⇒ el motivo es el PLAN (DT-4), alert=false', async () => {
    const { service, fiscalGate } = build({ planBlocks: true, areaEnabled: false });
    await expect(ask(service)).resolves.toEqual({
      eligible: false,
      reason: planError.message,
      code: 'PLAN_MODULE_NOT_INCLUDED',
      alert: false,
    });
    expect(fiscalGate.isAreaEnabled).not.toHaveBeenCalled();
  });

  it('el documento llega al plan (POS pide el texto pos_equivalent)', async () => {
    const { service, planGate } = build({ planBlocks: true });
    await ask(service, 'pos_equivalent');
    expect(planGate.assertIncludes).toHaveBeenCalledWith(
      'invoicing',
      { organization_id: 6, store_id: 10 },
      { document: 'pos_equivalent', document_number: undefined },
    );
  });

  it('plan con emisión y área sin activar ⇒ INVOICING_AREA_001 con pending, alert=false', async () => {
    const { service } = build({ areaEnabled: false });
    const r = await ask(service);
    expect(r).toMatchObject({ eligible: false, code: 'INVOICING_AREA_001', alert: false });
    expect(r.pending?.map((p) => p.key)).toEqual(['fiscal.invoicing_area']);
    expect(r.reason).toMatch(/^Así no va a funcionar la emisión/);
  });

  it('área activa y habilitación en trámite ⇒ INVOICING_ENABLEMENT_001, alert=true', async () => {
    const { service } = build({ config: { environment: 'test', enablement_status: 'testing', certificate_s3_key: 'k' } });
    const r = await ask(service);
    expect(r).toMatchObject({ eligible: false, code: 'INVOICING_ENABLEMENT_001', alert: true });
    expect(r.pending?.map((p) => p.key)).toEqual(['dian.enablement']);
  });

  it('todo listo ⇒ eligible, sin motivo ni pending (R3)', async () => {
    const { service } = build({ config: { environment: 'production', enablement_status: 'enabled' } });
    await expect(ask(service)).resolves.toEqual({
      eligible: true,
      reason: null,
      code: null,
      alert: false,
    });
  });

  it('sin configuración DIAN y plan con emisión ⇒ eligible, igual que antes (indulgencia)', async () => {
    const { service, findFirst } = build({ config: null });
    await expect(ask(service)).resolves.toMatchObject({ eligible: true });
    expect(findFirst).toHaveBeenCalledTimes(1);
  });
});
