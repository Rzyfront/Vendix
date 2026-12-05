import {
  PLAN_EMISSION_OBLIGATION_LINE,
  PlanEmissionDocument,
  PlanEmissionGateService,
} from './plan-emission-gate.service';

/**
 * QUI-680: the fiscal onboarding is open on every plan; the plan only stops
 * the EMISSION of what it does not include, with a clear message.
 */
describe('PlanEmissionGateService', () => {
  const emprendedor = {
    code: 'emprendedor-pro-monthly',
    name: 'Emprendedor',
    cycle: 'monthly',
  };
  const offers = [
    { code: 'empresarial-pro-monthly', name: 'Empresarial Pro', price: 1, currency: 'COP', cycle: 'monthly' },
    { code: 'empresarial-pro-annual', name: 'Empresarial Pro', price: 2, currency: 'COP', cycle: 'annual' },
    { code: 'ia-business', name: 'IA Business', price: 3, currency: 'COP', cycle: 'monthly' },
  ];

  const build = (opts: {
    store?: { current: typeof emprendedor | null; enabled: boolean | null } | Error;
    orgBlocked?: boolean;
  }) => {
    const planAccess: any = {
      emissionForStore: jest.fn(() =>
        opts.store instanceof Error
          ? Promise.reject(opts.store)
          : Promise.resolve(opts.store ?? { current: null, enabled: null }),
      ),
      emissionBlockedForOrganization: jest
        .fn()
        .mockResolvedValue(opts.orgBlocked ?? false),
      emissionDenial: jest.fn((module: string, current: unknown) =>
        Promise.resolve({
          module,
          module_name: 'Facturación electrónica',
          current_plan: current,
          required_plans: offers,
          upgrade_url: `/admin/subscription/plans?from=${module}`,
        }),
      ),
      // The matrix path must never decide the emission any more (QUI-680b).
      blockedForStore: jest.fn(),
      blockedForOrganization: jest.fn(),
      denial: jest.fn(),
    };
    return { gate: new PlanEmissionGateService(planAccess), planAccess };
  };

  const catchError = async (promise: Promise<unknown>): Promise<any> => {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error('expected a rejection');
  };

  it('plan configured not to emit (false) ⇒ PLAN_MODULE_NOT_INCLUDED with message and details', async () => {
    const { gate, planAccess } = build({
      store: { current: emprendedor, enabled: false },
    });

    const error = await catchError(
      gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
    );

    expect(error.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
    expect(error.getStatus()).toBe(403);
    const body = error.getResponse();
    expect(body.message).toBe(
      'No puedes emitir facturas porque tu plan Emprendedor no tiene facturación electrónica. Puedes dejar todo configurado y tus facturas en borrador; para emitirlas, cambia a un plan que la incluya: Empresarial Pro · IA Business. Si estás obligado a facturar electrónicamente, necesitas emitirlo con un plan que lo incluya o con tu proveedor actual.',
    );
    // F2-R4 · DT-3: every field of before stays; `family`/`document` are added.
    expect(body.details).toEqual({
      module: 'invoicing',
      module_name: 'Facturación electrónica',
      current_plan: emprendedor,
      required_plans: offers,
      upgrade_url: '/admin/subscription/plans?from=invoicing',
      reason: 'emission',
      family: 'invoicing',
      document: 'invoice',
    });
    expect(planAccess.emissionForStore).toHaveBeenCalledWith(10);
    expect(planAccess.emissionDenial).toHaveBeenCalledWith('invoicing', emprendedor);
    expect(planAccess.emissionBlockedForOrganization).not.toHaveBeenCalled();
    // The decision no longer comes from the module matrix.
    expect(planAccess.blockedForStore).not.toHaveBeenCalled();
    expect(planAccess.denial).not.toHaveBeenCalled();
  });

  it('plan configured to emit (true) ⇒ passes', async () => {
    const { gate, planAccess } = build({
      store: { current: emprendedor, enabled: true },
    });
    await expect(
      gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
    ).resolves.toBeUndefined();
    await expect(
      gate.assertIncludes('payroll', { organization_id: 6, store_id: 10 }),
    ).resolves.toBeUndefined();
    expect(planAccess.emissionDenial).not.toHaveBeenCalled();
  });

  it('plan with the flag undefined (null) ⇒ passes', async () => {
    const accesoExclusivo = { code: 'acceso-exclusivo-annual', name: 'Acceso exclusivo', cycle: 'annual' };
    const { gate } = build({ store: { current: accesoExclusivo as any, enabled: null } });
    await expect(
      gate.assertIncludes('invoicing', { organization_id: 1, store_id: 1 }),
    ).resolves.toBeUndefined();
  });

  it('store without a resolvable plan ⇒ passes', async () => {
    const { gate } = build({ store: { current: null, enabled: null } });
    await expect(
      gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
    ).resolves.toBeUndefined();
  });

  it('no store and no organization ⇒ passes without resolving', async () => {
    const { gate, planAccess } = build({});
    await expect(gate.assertIncludes('invoicing', {})).resolves.toBeUndefined();
    await expect(
      gate.assertIncludes('payroll', { organization_id: null, store_id: null }),
    ).resolves.toBeUndefined();
    expect(planAccess.emissionForStore).not.toHaveBeenCalled();
    expect(planAccess.emissionBlockedForOrganization).not.toHaveBeenCalled();
  });

  it('internal error resolving the plan ⇒ fail-open', async () => {
    const { gate } = build({ store: new Error('redis down') });
    await expect(
      gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
    ).resolves.toBeUndefined();
  });

  it('payroll ⇒ electronic payroll message', async () => {
    const { gate } = build({
      store: { current: emprendedor, enabled: false },
    });

    const error = await catchError(
      gate.assertIncludes('payroll', { organization_id: 6, store_id: 10 }),
    );

    expect(error.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
    expect(error.getResponse().message).toBe(
      'No puedes transmitir la nómina electrónica porque tu plan Emprendedor no la incluye. Puedes registrar empleados y liquidar la nómina; para transmitirla a la DIAN, cambia a un plan que la incluya: Empresarial Pro · IA Business.',
    );
    expect(error.getResponse().details).toMatchObject({
      module: 'payroll',
      reason: 'emission',
      family: 'payroll',
      document: 'payroll',
    });
  });

  it('organization where every store does not emit ⇒ blocks', async () => {
    const { gate, planAccess } = build({ orgBlocked: true });

    const error = await catchError(
      gate.assertIncludes('invoicing', { organization_id: 6 }),
    );

    expect(planAccess.emissionBlockedForOrganization).toHaveBeenCalledWith(6);
    expect(planAccess.emissionForStore).not.toHaveBeenCalled();
    expect(error.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
    expect(error.getResponse().message).toMatch(
      /^No puedes emitir facturas porque tu plan actual no tiene/,
    );
    expect(error.getResponse().details.current_plan).toBeNull();
  });

  it('organization with at least one store that may emit ⇒ passes', async () => {
    const { gate } = build({ orgBlocked: false });
    await expect(
      gate.assertIncludes('payroll', { organization_id: 6 }),
    ).resolves.toBeUndefined();
  });

  it('offers unavailable ⇒ still blocks, with a degraded payload', async () => {
    const { gate, planAccess } = build({
      store: { current: emprendedor, enabled: false },
    });
    planAccess.emissionDenial.mockRejectedValueOnce(new Error('db down'));

    const error = await catchError(
      gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
    );

    expect(error.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
    expect(error.getResponse().message).toContain(
      `cambia a un plan que la incluya. ${PLAN_EMISSION_OBLIGATION_LINE}`,
    );
    expect(error.getResponse().details).toMatchObject({
      module: 'invoicing',
      required_plans: [],
      reason: 'emission',
    });
  });

  /**
   * F2-R4 · F2-R12 (S3 table): one exact text per document; the plan and the
   * document are named, never an internal id.
   */
  describe('F2 · message per document', () => {
    const OPTS = ': Empresarial Pro · IA Business';
    const A1 = ` ${PLAN_EMISSION_OBLIGATION_LINE}`;
    const cases: Array<[PlanEmissionDocument, 'invoicing' | 'payroll', string]> = [
      ['invoice', 'invoicing', `No puedes emitir facturas porque tu plan Emprendedor no tiene facturación electrónica. Puedes dejar todo configurado y tus facturas en borrador; para emitirlas, cambia a un plan que la incluya${OPTS}.${A1}`],
      ['credit_note', 'invoicing', `No puedes emitir notas crédito ni débito porque tu plan Emprendedor no tiene facturación electrónica. Puedes dejar todo configurado y tus notas en borrador; para emitirlas, cambia a un plan que la incluya${OPTS}.${A1}`],
      ['debit_note', 'invoicing', `No puedes emitir notas crédito ni débito porque tu plan Emprendedor no tiene facturación electrónica. Puedes dejar todo configurado y tus notas en borrador; para emitirlas, cambia a un plan que la incluya${OPTS}.${A1}`],
      ['support_document', 'invoicing', `No puedes emitir documentos soporte porque tu plan Emprendedor no tiene facturación electrónica. Puedes dejar todo configurado y tus documentos soporte en borrador; para emitirlos, cambia a un plan que la incluya${OPTS}.${A1}`],
      ['support_adjustment', 'invoicing', `No puedes emitir documentos soporte porque tu plan Emprendedor no tiene facturación electrónica. Puedes dejar todo configurado y tus documentos soporte en borrador; para emitirlos, cambia a un plan que la incluya${OPTS}.${A1}`],
      ['pos_equivalent', 'invoicing', `La venta quedó registrada, pero no se emitió el documento electrónico POS porque tu plan Emprendedor no tiene facturación electrónica. Para emitirlo, cambia a un plan que la incluya${OPTS}.${A1}`],
      ['document_event', 'invoicing', `No puedes aceptar ni rechazar ante la DIAN documentos ya emitidos porque tu plan Emprendedor no tiene facturación electrónica. El documento FE-120 queda como está; para cerrarlo, cambia a un plan que la incluya${OPTS}.`],
      ['received_event', 'invoicing', `No puedes enviar a la DIAN eventos de facturas recibidas (acuse, recibo, aceptación o reclamo) porque tu plan Emprendedor no tiene facturación electrónica. Sin plan, regístralos en el portal de la DIAN para no perder los plazos; para hacerlo desde Vendix, cambia a un plan que la incluya${OPTS}.`],
      ['payroll', 'payroll', `No puedes transmitir la nómina electrónica porque tu plan Emprendedor no la incluye. Puedes registrar empleados y liquidar la nómina; para transmitirla a la DIAN, cambia a un plan que la incluya${OPTS}.`],
      ['payroll_adjustment', 'payroll', `No puedes transmitir la nómina electrónica porque tu plan Emprendedor no la incluye. Puedes registrar empleados y liquidar la nómina; para transmitirla a la DIAN, cambia a un plan que la incluya${OPTS}.`],
    ];

    it.each(cases)('%s ⇒ exact text, family and document in details', async (document, family, text) => {
      const { gate } = build({ store: { current: emprendedor, enabled: false } });
      const error = await catchError(
        gate.assertIncludes(
          family,
          { organization_id: 6, store_id: 10 },
          { document, document_number: 'FE-120' },
        ),
      );
      expect(error.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
      expect(error.getStatus()).toBe(403);
      expect(error.getResponse().message).toBe(text);
      expect(error.getResponse().details).toMatchObject({
        reason: 'emission',
        family,
        document,
        module: family,
      });
      // DT-68: no internal id in the text (store 10, organization 6).
      expect(error.getResponse().message).not.toMatch(/\b(10|6)\b|#\d/);
    });

    it('document_event without number ⇒ «El documento queda como está», no id', async () => {
      const { gate } = build({ store: { current: emprendedor, enabled: false } });
      const error = await catchError(
        gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }, { document: 'document_event' }),
      );
      expect(error.getResponse().message).toContain('El documento queda como está;');
    });

    it('plan with emission ⇒ no message for any document (F2-R14)', async () => {
      const { gate } = build({ store: { current: emprendedor, enabled: true } });
      for (const [document, family] of cases) {
        await expect(
          gate.assertIncludes(family, { organization_id: 6, store_id: 10 }, { document }),
        ).resolves.toBeUndefined();
      }
    });
  });

  /**
   * S16 (K5, K7, K10; P22 = B, P23 = A): una tienda de una organización
   * `API_PARTNER` emite SOLO con su suscripción al plan de API pagada y vigente.
   * Sin gracia, sin excepción del Súper Admin y nunca abierta si falla.
   */
  describe('aliado API_PARTNER (S16)', () => {
    const NOW = new Date('2026-12-03T15:00:00.000Z');
    const REQUIRED =
      'La emisión de este comercio requiere su suscripción al plan Vendix Factura API pagada';
    const EXPIRED =
      'La suscripción de este comercio al plan Vendix Factura API venció. Renuévala para seguir emitiendo.';

    const apiPlan = { id: 77, code: 'vendix-factura-api', name: 'Vendix Factura API', is_api_plan: true };

    const buildPartner = (opts: {
      accountType?: string;
      subscription?: Record<string, unknown> | null | Error;
      orgLookup?: Error;
      // Lo que diría el gate de plan de hoy (switch del plan): aunque diga
      // «emite», el aliado necesita su suscripción.
      planEnabled?: boolean | null;
    }) => {
      const { gate: _unused, planAccess } = build({
        store: { current: null, enabled: opts.planEnabled ?? true },
      });
      const prisma: any = {
        organizations: {
          findUnique: jest.fn(() =>
            opts.orgLookup
              ? Promise.reject(opts.orgLookup)
              : Promise.resolve({ account_type: opts.accountType ?? 'API_PARTNER' }),
          ),
        },
        store_subscriptions: {
          findUnique: jest.fn(() =>
            opts.subscription instanceof Error
              ? Promise.reject(opts.subscription)
              : Promise.resolve(opts.subscription ?? null),
          ),
        },
      };
      const gate = new PlanEmissionGateService(planAccess, prisma, () => NOW);
      return { gate, planAccess, prisma };
    };

    const active = (overrides: Record<string, unknown> = {}) => ({
      state: 'active',
      current_period_end: new Date('2027-12-03T15:00:00.000Z'),
      plan: apiPlan,
      ...overrides,
    });

    it('sin suscripción ⇒ 403 con el texto de suscripción requerida', async () => {
      const { gate } = buildPartner({ subscription: null });
      const error = await catchError(
        gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
      );
      expect(error.getStatus()).toBe(403);
      expect(error.errorCode).toBe('API_PLAN_SUBSCRIPTION_REQUIRED');
      expect(error.getResponse().message).toBe(REQUIRED);
    });

    it('active, plan de API y vigente ⇒ emite', async () => {
      const { gate } = buildPartner({ subscription: active() });
      await expect(
        gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
      ).resolves.toBeUndefined();
    });

    it('vencida hace 1 minuto (aunque siga en active) ⇒ 403 con el texto de vencida', async () => {
      const { gate } = buildPartner({
        subscription: active({ current_period_end: new Date(NOW.getTime() - 60_000) }),
      });
      const error = await catchError(
        gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
      );
      expect(error.getStatus()).toBe(403);
      expect(error.errorCode).toBe('API_PLAN_SUBSCRIPTION_EXPIRED');
      expect(error.getResponse().message).toBe(EXPIRED);
    });

    it('vence exactamente ahora ⇒ 403 (sin gracia, K5)', async () => {
      const { gate } = buildPartner({ subscription: active({ current_period_end: NOW }) });
      const error = await catchError(
        gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
      );
      expect(error.getResponse().message).toBe(EXPIRED);
    });

    it.each(['grace_soft', 'grace_hard', 'suspended', 'trial', 'pending_payment', 'no_plan'])(
      'estado %s ⇒ 403, ningún estado distinto de active emite',
      async (state) => {
        const { gate } = buildPartner({ subscription: active({ state }) });
        const error = await catchError(
          gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
        );
        expect(error.getStatus()).toBe(403);
      },
    );

    it('grace_soft con el período ya vencido ⇒ texto de vencida', async () => {
      const { gate } = buildPartner({
        subscription: active({ state: 'grace_soft', current_period_end: new Date(NOW.getTime() - 86_400_000) }),
      });
      const error = await catchError(
        gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
      );
      expect(error.getResponse().message).toBe(EXPIRED);
    });

    it('active pero con un plan que NO es de API ⇒ 403', async () => {
      const { gate } = buildPartner({
        subscription: active({ plan: { ...apiPlan, code: 'emprendedor', is_api_plan: false } }),
      });
      const error = await catchError(
        gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
      );
      expect(error.getResponse().message).toBe(REQUIRED);
    });

    it('error al leer la suscripción ⇒ 403 (nunca abierta)', async () => {
      const { gate } = buildPartner({ subscription: new Error('db down') });
      const error = await catchError(
        gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
      );
      expect(error.getStatus()).toBe(403);
      expect(error.getResponse().message).toBe(REQUIRED);
    });

    it('error al leer el tipo de cuenta ⇒ 403 (nunca abierta)', async () => {
      const { gate } = buildPartner({ orgLookup: new Error('db down') });
      const error = await catchError(
        gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
      );
      expect(error.getStatus()).toBe(403);
    });

    it('documentos activados por el Súper Admin y plan que «emite», sin suscripción ⇒ 403 (K7)', async () => {
      const { gate, planAccess } = buildPartner({ subscription: null, planEnabled: true });
      const error = await catchError(
        gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
      );
      expect(error.getResponse().message).toBe(REQUIRED);
      // El switch del plan no decide al aliado.
      expect(planAccess.emissionForStore).not.toHaveBeenCalled();
    });

    it('nómina del aliado sigue la misma regla', async () => {
      const { gate } = buildPartner({ subscription: null });
      const error = await catchError(
        gate.assertIncludes('payroll', { organization_id: 6, store_id: 10 }),
      );
      expect(error.getResponse().message).toBe(REQUIRED);
    });

    it('emisión a nivel de organización del aliado (sin tienda) ⇒ 403', async () => {
      const { gate } = buildPartner({ subscription: active() });
      const error = await catchError(gate.assertIncludes('invoicing', { organization_id: 6 }));
      expect(error.getStatus()).toBe(403);
    });

    it('cuenta normal (MULTI_STORE_ORG) ⇒ igual que hoy: sin suscripción y plan que emite, pasa', async () => {
      const { gate, prisma, planAccess } = buildPartner({
        accountType: 'MULTI_STORE_ORG',
        subscription: null,
        planEnabled: null,
      });
      await expect(
        gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
      ).resolves.toBeUndefined();
      expect(prisma.store_subscriptions.findUnique).not.toHaveBeenCalled();
      expect(planAccess.emissionForStore).toHaveBeenCalledWith(10);
    });

    it('cuenta normal con plan que no emite ⇒ el mismo PLAN_MODULE_NOT_INCLUDED de hoy', async () => {
      const { gate } = buildPartner({ accountType: 'SINGLE_STORE', planEnabled: false });
      const error = await catchError(
        gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
      );
      expect(error.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
    });
  });
});
