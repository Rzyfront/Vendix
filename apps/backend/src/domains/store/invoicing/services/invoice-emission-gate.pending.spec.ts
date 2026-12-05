import { InvoiceEmissionGateService } from './invoice-emission-gate.service';

/**
 * F5-R8 (Q6 = A · DT-39, DT-44) · T5.8 — an invoicing area activated by the
 * assistant with pending items is ACTIVE but holds emission: nothing goes to
 * the DIAN while a blocking pending item remains. Areas activated complete
 * (or before F5) are never flagged and behave exactly as before.
 */
describe('InvoiceEmissionGateService — emission held by pending items (F5-R8)', () => {
  const certificate = {
    key: 'dian.certificate',
    label: 'Certificado digital',
    family: 'invoicing',
    blocks_emission: true,
    action_route: '/admin/invoicing/activation',
  };
  const withholding = {
    key: 'legal_data.withholding_role',
    label: 'Agente de retención',
    family: 'invoicing',
    blocks_emission: false,
    action_route: '/admin/fiscal/wizard',
  };

  const build = (opts: {
    areaEnabled?: boolean;
    flagged?: boolean;
    pending?: any[];
    config?: { environment: string; enablement_status: string } | null;
    plan?: { assertIncludes: jest.Mock };
  }) => {
    const prisma: any = {
      withoutScope: () => ({
        dian_configurations: {
          findFirst: jest.fn().mockResolvedValue(opts.config ?? null),
        },
      }),
    };
    const fiscalScope: any = { requireFiscalScope: jest.fn().mockResolvedValue('STORE') };
    const fiscalGate: any = {
      isAreaEnabled: jest.fn().mockResolvedValue(opts.areaEnabled ?? true),
    };
    const resolver: any = {
      getStatusBlock: jest.fn().mockResolvedValue({
        fiscal_status: {
          invoicing: {
            state: 'ACTIVE',
            ...(opts.flagged !== undefined && { activated_with_pending: opts.flagged }),
          },
        },
      }),
    };
    const pendingService: any = {
      emissionPending: jest.fn().mockResolvedValue(opts.pending ?? []),
    };
    const svc = new InvoiceEmissionGateService(
      prisma,
      fiscalScope,
      fiscalGate,
      opts.plan as any,
      undefined,
      resolver,
      pendingService,
    );
    return { svc, resolver, pendingService };
  };
  const ctx = { organization_id: 6, store_id: 10 };

  it('area ACTIVE with a blocking pending item → not eligible, alert, code and list (sale gets «Factura sin emitir»)', async () => {
    const { svc } = build({ flagged: true, pending: [certificate, withholding] });

    const result = await svc.evaluate('invoicing', 'invoice', ctx);

    expect(result).toMatchObject({
      ready: false,
      alert: true,
      code: 'INVOICING_PENDING_001',
      pending: [
        {
          key: 'dian.certificate',
          label: 'Certificado digital',
          action_route: '/admin/invoicing/activation',
        },
      ],
    });
    expect(result.reason).toBe(
      'Así no va a funcionar la emisión: falta el certificado digital. La emisión electrónica empieza a funcionar cuando completes lo pendiente.',
    );
  });

  it('manual emission answers the 403 with the list (F2 contract)', async () => {
    const { svc } = build({ flagged: true, pending: [certificate] });

    const error: any = await svc.assertAreaActive(ctx).catch((e) => e);

    expect(error.errorCode).toBe('INVOICING_PENDING_001');
    expect(error.getStatus()).toBe(403);
    expect(error.getResponse().details).toMatchObject({
      family: 'invoicing',
      store_id: 10,
      pending: [expect.objectContaining({ key: 'dian.certificate' })],
      wizard_url: '/admin/fiscal/wizard',
    });
  });

  it('pending items completed → emits again on the next action, without listener or migration', async () => {
    const { svc } = build({ flagged: true, pending: [withholding] });

    await expect(svc.isAreaAutomationReady('invoicing', ctx)).resolves.toMatchObject({
      ready: true,
      alert: false,
    });
  });

  it('area activated complete or before F5 (not flagged) → same as before, pending never read', async () => {
    const { svc, pendingService } = build({ pending: [certificate] });

    await expect(svc.evaluate('invoicing', 'invoice', ctx)).resolves.toMatchObject({
      ready: true,
      code: null,
    });
    expect(pendingService.emissionPending).not.toHaveBeenCalled();
  });

  it('area INACTIVE → INVOICING_AREA_001 without mark (DT-44), pending never read', async () => {
    const { svc, pendingService } = build({ areaEnabled: false, flagged: true, pending: [certificate] });

    await expect(svc.evaluate('invoicing', 'invoice', ctx)).resolves.toMatchObject({
      ready: false,
      alert: false,
      code: 'INVOICING_AREA_001',
    });
    expect(pendingService.emissionPending).not.toHaveBeenCalled();
  });

  it('send/accept of an already numbered document (enablement: false) does not ask for pending items', async () => {
    const { svc, pendingService } = build({ flagged: true, pending: [certificate] });

    await expect(
      svc.assertCanEmit('invoicing', 'invoice', ctx, { enablement: false }),
    ).resolves.toBeUndefined();
    expect(pendingService.emissionPending).not.toHaveBeenCalled();
  });
});
