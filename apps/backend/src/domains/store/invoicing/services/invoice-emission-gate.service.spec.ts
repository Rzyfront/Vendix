import {
  EMISSION_WIZARD_URL,
  InvoiceEmissionGateService,
  emissionDocumentFor,
} from './invoice-emission-gate.service';
import { FiscalProcessReadinessService } from '@common/services/fiscal-process-readiness.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';

/**
 * La compuerta pertenece al acto de NUMERAR, no al tipo de documento.
 *
 * Estas pruebas fijan las tres conductas que hacen que sea segura reutilizarla
 * desde el carril de notas de crédito:
 *   1. área inactiva ⇒ `INVOICING_AREA_001` (fail-closed);
 *   2. configuración DIAN que no está viva ⇒ `INVOICING_ENABLEMENT_001`;
 *   3. **sin** configuración DIAN ⇒ pasa. Esta tercera es la que evita que
 *      cerrar el hueco sea una pérdida de función mayor que el hueco: medido el
 *      2026-08-24, 20 de las 21 tiendas de dev no tienen fila en
 *      `dian_configurations`.
 */

const construir = (opts: {
  areaEnabled: boolean;
  scope?: 'ORGANIZATION' | 'STORE';
  config: { environment: string; enablement_status: string } | null;
}) => {
  const findFirst = jest.fn().mockResolvedValue(opts.config);
  const prisma: any = {
    withoutScope: () => ({ dian_configurations: { findFirst } }),
  };
  const fiscalScope: any = {
    requireFiscalScope: jest.fn().mockResolvedValue(opts.scope || 'STORE'),
  };
  const fiscalGate: any = {
    isAreaEnabled: jest.fn().mockResolvedValue(opts.areaEnabled),
  };
  return {
    svc: new InvoiceEmissionGateService(prisma, fiscalScope, fiscalGate),
    findFirst,
    fiscalGate,
    fiscalScope,
  };
};

describe('InvoiceEmissionGateService', () => {
  it('área fiscal inactiva ⇒ INVOICING_AREA_001, y no llega a consultar la habilitación', async () => {
    const { svc, findFirst } = construir({ areaEnabled: false, config: null });

    await expect(
      svc.assertAreaActive({ organization_id: 6, store_id: 10 }),
    ).rejects.toMatchObject({ errorCode: 'INVOICING_AREA_001' });

    // Fail-closed: el área es la primera puerta y corta antes.
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('configuración en test ⇒ INVOICING_ENABLEMENT_001, con el ambiente y el estado en details', async () => {
    const { svc } = construir({
      areaEnabled: true,
      config: { environment: 'test', enablement_status: 'testing' },
    });

    try {
      await svc.assertAreaActive({ organization_id: 6, store_id: 10 });
      throw new Error('debía lanzar');
    } catch (e: any) {
      expect(e.errorCode).toBe('INVOICING_ENABLEMENT_001');
      expect(e.getStatus()).toBe(403);
      // DT-3: los dos campos de antes siguen; F2 agrega `family`, `pending`
      // (certificado + habilitación: la fila no tiene certificado) y el asistente.
      expect(e.getResponse().details).toEqual({
        environment: 'test',
        enablement_status: 'testing',
        family: 'invoicing',
        store_id: 10,
        pending: [
          { key: 'dian.certificate', label: 'Certificado digital', action_route: '/admin/invoicing/activation' },
          { key: 'dian.enablement', label: 'Habilitación ante la DIAN en producción', action_route: '/admin/invoicing/activation' },
        ],
        wizard_url: EMISSION_WIZARD_URL,
      });
      expect(e.message).toMatch(
        /^Así no va a funcionar la emisión: falta el certificado digital y la habilitación ante la DIAN en producción\./,
      );
    }
  });

  it('producción pero no enabled ⇒ sigue bloqueando: hacen falta LAS DOS condiciones', async () => {
    const { svc } = construir({
      areaEnabled: true,
      config: { environment: 'production', enablement_status: 'testing' },
    });

    await expect(
      svc.assertAreaActive({ organization_id: 6, store_id: 10 }),
    ).rejects.toMatchObject({ errorCode: 'INVOICING_ENABLEMENT_001' });
  });

  it('enabled pero en test ⇒ también bloquea', async () => {
    const { svc } = construir({
      areaEnabled: true,
      config: { environment: 'test', enablement_status: 'enabled' },
    });

    await expect(
      svc.assertAreaActive({ organization_id: 6, store_id: 10 }),
    ).rejects.toMatchObject({ errorCode: 'INVOICING_ENABLEMENT_001' });
  });

  it('producción + enabled ⇒ pasa', async () => {
    const { svc } = construir({
      areaEnabled: true,
      config: { environment: 'production', enablement_status: 'enabled' },
    });

    await expect(
      svc.assertAreaActive({ organization_id: 6, store_id: 10 }),
    ).resolves.toBeUndefined();
  });

  it('SIN configuración DIAN ⇒ pasa. Es la indulgencia deliberada, y sin ella la compuerta rompería 20 de 21 tiendas', async () => {
    const { svc, findFirst } = construir({ areaEnabled: true, config: null });

    await expect(
      svc.assertAreaActive({ organization_id: 6, store_id: 10 }),
    ).resolves.toBeUndefined();

    // Consultó y decidió pasar; no es que se saltara la consulta.
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('sin organization_id utilizable no consulta nada: no se puede resolver el alcance del NIT', async () => {
    const { svc, findFirst, fiscalScope } = construir({
      areaEnabled: true,
      config: { environment: 'test', enablement_status: 'testing' },
    });

    await expect(
      svc.assertElectronicEmissionLive({ store_id: 10 }),
    ).resolves.toBeUndefined();

    expect(fiscalScope.requireFiscalScope).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('el alcance decide el filtro: ORGANIZATION busca por organización con store_id null; STORE por tienda', async () => {
    const org = construir({
      areaEnabled: true,
      scope: 'ORGANIZATION',
      config: { environment: 'production', enablement_status: 'enabled' },
    });
    await org.svc.assertAreaActive({ organization_id: 6, store_id: 10 });
    expect(org.findFirst.mock.calls[0][0].where).toEqual({
      organization_id: 6,
      store_id: null,
      configuration_type: 'invoicing',
    });

    const tienda = construir({
      areaEnabled: true,
      scope: 'STORE',
      config: { environment: 'production', enablement_status: 'enabled' },
    });
    await tienda.svc.assertAreaActive({ organization_id: 6, store_id: 10 });
    expect(tienda.findFirst.mock.calls[0][0].where).toEqual({
      store_id: 10,
      configuration_type: 'invoicing',
    });
  });

  it('el área se pregunta con el MISMO criterio que send/accept: isAreaEnabled(org, store, "invoicing")', async () => {
    const { svc, fiscalGate } = construir({
      areaEnabled: true,
      config: null,
    });

    await svc.assertAreaActive({ organization_id: 6, store_id: 10 });

    expect(fiscalGate.isAreaEnabled).toHaveBeenCalledWith(6, 10, 'invoicing');
  });
});

/**
 * QUI-680: el onboarding fiscal está abierto en todos los planes; el plan sólo
 * bloquea la EMISIÓN. F2 (DT-4): el plan va PRIMERO, antes del área y de la
 * habilitación.
 */
describe('InvoiceEmissionGateService — plan (QUI-680)', () => {
  const planError = new VendixHttpException(
    ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
    'Tu plan Emprendedor no incluye la emisión de documentos electrónicos.',
    { module: 'invoicing', reason: 'emission' },
  );

  const construirConPlan = (opts: {
    areaEnabled: boolean;
    planBlocks: boolean;
  }) => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const prisma: any = {
      withoutScope: () => ({ dian_configurations: { findFirst } }),
    };
    const fiscalScope: any = {
      requireFiscalScope: jest.fn().mockResolvedValue('STORE'),
    };
    const fiscalGate: any = {
      isAreaEnabled: jest.fn().mockResolvedValue(opts.areaEnabled),
    };
    const planGate: any = {
      assertIncludes: opts.planBlocks
        ? jest.fn().mockRejectedValue(planError)
        : jest.fn().mockResolvedValue(undefined),
    };
    return {
      svc: new InvoiceEmissionGateService(prisma, fiscalScope, fiscalGate, planGate),
      planGate,
      findFirst,
      fiscalGate,
    };
  };

  it('área activa + plan sin FE ⇒ PLAN_MODULE_NOT_INCLUDED, sin llegar a la habilitación', async () => {
    const { svc, planGate, findFirst } = construirConPlan({
      areaEnabled: true,
      planBlocks: true,
    });

    await expect(
      svc.assertAreaActive({ organization_id: 6, store_id: 10 }),
    ).rejects.toMatchObject({ errorCode: 'PLAN_MODULE_NOT_INCLUDED' });

    expect(planGate.assertIncludes).toHaveBeenCalledWith(
      'invoicing',
      { organization_id: 6, store_id: 10 },
      { document: 'invoice', document_number: undefined },
    );
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('F2 (DT-4): área inactiva + plan sin FE ⇒ manda el PLAN; no se pregunta el área', async () => {
    const { svc, planGate, fiscalGate } = construirConPlan({
      areaEnabled: false,
      planBlocks: true,
    });

    await expect(
      svc.assertAreaActive({ organization_id: 6, store_id: 10 }),
    ).rejects.toMatchObject({ errorCode: 'PLAN_MODULE_NOT_INCLUDED' });

    expect(planGate.assertIncludes).toHaveBeenCalledTimes(1);
    expect(fiscalGate.isAreaEnabled).not.toHaveBeenCalled();
  });

  it('F2: área inactiva + plan con FE ⇒ INVOICING_AREA_001 con lo que falta', async () => {
    const { svc } = construirConPlan({ areaEnabled: false, planBlocks: false });
    try {
      await svc.assertAreaActive({ organization_id: 6, store_id: 10 });
      throw new Error('debía lanzar');
    } catch (e: any) {
      expect(e.errorCode).toBe('INVOICING_AREA_001');
      expect(e.getStatus()).toBe(403);
      expect(e.message).toMatch(
        /^Así no va a funcionar la emisión: falta activar la facturación electrónica\./,
      );
      expect(e.getResponse().details).toEqual({
        family: 'invoicing',
        store_id: 10,
        pending: [
          {
            key: 'fiscal.invoicing_area',
            label: 'Activar la facturación electrónica',
            action_route: EMISSION_WIZARD_URL,
          },
        ],
        wizard_url: EMISSION_WIZARD_URL,
      });
    }
  });

  it('plan que incluye FE ⇒ pasa y sigue a la habilitación', async () => {
    const { svc, findFirst } = construirConPlan({
      areaEnabled: true,
      planBlocks: false,
    });

    await expect(
      svc.assertAreaActive({ organization_id: 6, store_id: 10 }),
    ).resolves.toBeUndefined();
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('sin plan gate inyectado ⇒ comportamiento previo (no consulta el plan)', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const svc = new InvoiceEmissionGateService(
      { withoutScope: () => ({ dian_configurations: { findFirst } }) } as any,
      { requireFiscalScope: jest.fn().mockResolvedValue('STORE') } as any,
      { isAreaEnabled: jest.fn().mockResolvedValue(true) } as any,
    );

    await expect(
      svc.assertAreaActive({ organization_id: 6, store_id: 10 }),
    ).resolves.toBeUndefined();
    expect(findFirst).toHaveBeenCalledTimes(1);
  });
});

/**
 * F2 · T2.1/T2.0: `assertCanEmit` por documento, `evaluate` (el mismo candado
 * sin lanzar) y su registro como proceso `emission` de `isProcessReady`.
 */
describe('InvoiceEmissionGateService — F2', () => {
  const planError = new VendixHttpException(
    ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
    'No puedes emitir facturas porque tu plan Emprendedor no tiene facturación electrónica.',
    { module: 'invoicing', reason: 'emission', upgrade_url: '/admin/subscription/plans?from=invoicing' },
  );

  const make = (opts: {
    planBlocks?: boolean;
    areaEnabled?: boolean;
    config?: Record<string, unknown> | null;
  }) => {
    const findFirst = jest.fn().mockResolvedValue(opts.config ?? null);
    const prisma: any = { withoutScope: () => ({ dian_configurations: { findFirst } }) };
    const fiscalScope: any = { requireFiscalScope: jest.fn().mockResolvedValue('STORE') };
    const fiscalGate: any = { isAreaEnabled: jest.fn().mockResolvedValue(opts.areaEnabled ?? true) };
    const planGate: any = {
      assertIncludes: opts.planBlocks
        ? jest.fn().mockRejectedValue(planError)
        : jest.fn().mockResolvedValue(undefined),
    };
    const readiness = new FiscalProcessReadinessService({} as any, {} as any);
    const svc = new InvoiceEmissionGateService(prisma, fiscalScope, fiscalGate, planGate, readiness);
    svc.onModuleInit();
    return { svc, planGate, fiscalGate, findFirst, readiness };
  };

  it('assertCanEmit pasa el documento y el número al plan (DT-73: la tienda del documento)', async () => {
    const { svc, planGate } = make({});
    await svc.assertCanEmit('invoicing', 'credit_note', { organization_id: 6, store_id: 44 }, { document_number: 'NC-9' });
    expect(planGate.assertIncludes).toHaveBeenCalledWith(
      'invoicing',
      { organization_id: 6, store_id: 44 },
      { document: 'credit_note', document_number: 'NC-9' },
    );
  });

  it('enablement:false no consulta la habilitación', async () => {
    const { svc, findFirst } = make({ config: { environment: 'test', enablement_status: 'testing' } });
    await expect(
      svc.assertCanEmit('invoicing', 'invoice', { organization_id: 6, store_id: 10 }, { enablement: false }),
    ).resolves.toBeUndefined();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('con certificado cargado, el pendiente es solo la habilitación', async () => {
    const { svc } = make({
      config: { environment: 'test', enablement_status: 'testing', certificate_s3_key: 'k', certificate_kms_key_id: null },
    });
    await expect(svc.assertAreaActive({ organization_id: 6, store_id: 10 })).rejects.toMatchObject({
      message: expect.stringMatching(/^Así no va a funcionar la emisión: falta la habilitación ante la DIAN en producción\./),
    });
  });

  it('evaluate: plan sin emisión ⇒ ready=false, código de plan, alert=false (DT-44)', async () => {
    const { svc } = make({ planBlocks: true, areaEnabled: false });
    await expect(svc.evaluate('invoicing', 'pos_equivalent', { organization_id: 6, store_id: 10 })).resolves.toEqual({
      ready: false,
      code: 'PLAN_MODULE_NOT_INCLUDED',
      reason: planError.message,
      upgrade_url: '/admin/subscription/plans?from=invoicing',
      pending: [],
      alert: false,
    });
  });

  it('evaluate: área sin activar ⇒ INVOICING_AREA_001, alert=false', async () => {
    const { svc } = make({ areaEnabled: false });
    const r = await svc.evaluate('invoicing', 'invoice', { organization_id: 6, store_id: 10 });
    expect(r).toMatchObject({ ready: false, code: 'INVOICING_AREA_001', alert: false });
    expect(r.pending.map((p) => p.key)).toEqual(['fiscal.invoicing_area']);
  });

  it('evaluate: área activa y habilitación pendiente ⇒ alert=true con pending', async () => {
    const { svc } = make({ config: { environment: 'test', enablement_status: 'testing' } });
    const r = await svc.evaluate('invoicing', 'invoice', { organization_id: 6, store_id: 10 });
    expect(r).toMatchObject({ ready: false, code: 'INVOICING_ENABLEMENT_001', alert: true });
    expect(r.pending.map((p) => p.key)).toEqual(['dian.certificate', 'dian.enablement']);
  });

  it('evaluate: todo listo ⇒ ready=true, sin aviso (R3)', async () => {
    const { svc } = make({ config: { environment: 'production', enablement_status: 'enabled' } });
    await expect(svc.evaluate('invoicing', 'invoice', { organization_id: 6, store_id: 10 })).resolves.toEqual({
      ready: true,
      code: null,
      reason: null,
      pending: [],
      alert: false,
    });
  });

  describe('T2.0 · isProcessReady("emission") delega en el candado (F2-R6)', () => {
    it('plan sin emisión ⇒ ready=false con el motivo de plan', async () => {
      const { readiness } = make({ planBlocks: true });
      const r = await readiness.isProcessReady('emission', { organization_id: 6, store_id: 10 });
      expect(r.ready).toBe(false);
      expect(r.action_label).toBe('emitir documentos electrónicos');
      expect(r.missing).toEqual([
        {
          code: 'PLAN_MODULE_NOT_INCLUDED',
          message: planError.message,
          action_route: '/admin/subscription/plans?from=invoicing',
        },
      ]);
    });

    it('sin certificado ⇒ missing con el certificado', async () => {
      const { readiness } = make({ config: { environment: 'test', enablement_status: 'not_started' } });
      const r = await readiness.isProcessReady('emission', { organization_id: 6, store_id: 10 });
      expect(r.ready).toBe(false);
      expect(r.missing[0]).toEqual({
        code: 'dian.certificate',
        message: 'Certificado digital',
        action_route: '/admin/invoicing/activation',
      });
    });

    it('todo listo ⇒ ready=true', async () => {
      const { readiness } = make({ config: { environment: 'production', enablement_status: 'enabled' } });
      await expect(readiness.isProcessReady('emission', { organization_id: 6, store_id: 10 })).resolves.toEqual({
        ready: true,
        action_label: 'emitir documentos electrónicos',
        missing: [],
      });
    });

    it('sin el módulo de facturación cargado ⇒ error de cableado, nunca «listo»', async () => {
      const readiness = new FiscalProcessReadinessService({} as any, {} as any);
      await expect(readiness.isProcessReady('emission', { organization_id: 6, store_id: 10 })).rejects.toThrow(
        /emission evaluator not registered/,
      );
    });
  });

  it('emissionDocumentFor: cada tipo con su texto', () => {
    expect(emissionDocumentFor('sales_invoice')).toBe('invoice');
    expect(emissionDocumentFor('export_invoice')).toBe('invoice');
    expect(emissionDocumentFor('credit_note')).toBe('credit_note');
    expect(emissionDocumentFor('debit_note')).toBe('debit_note');
    expect(emissionDocumentFor('support_document')).toBe('support_document');
    expect(emissionDocumentFor('support_adjustment_note')).toBe('support_adjustment');
    expect(emissionDocumentFor('pos_equivalent_document')).toBe('pos_equivalent');
    expect(emissionDocumentFor(undefined)).toBe('invoice');
  });
});
