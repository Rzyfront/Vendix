import { EventEmitter2 } from '@nestjs/event-emitter';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { AuditService } from '../../../common/audit/audit.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { planEmissionMessage } from '../../../domains/store/subscriptions/services/plan-emission-gate.service';
import { VexFiscalAuditService } from '../../../domains/store/vex/services/vex-fiscal-audit.service';
import { AI_FISCAL_WRITE_APPLIED } from '../../../domains/store/vex/services/vex-fiscal-audit.labels';
import { AIToolRegistry } from '../ai-tool-registry';
import { FISCAL_WRITE_APPLIED_EVENT } from '../fiscal-write-applied.event';
import { createFiscalTools } from './fiscal.tools';
import { createFiscalVexTools } from './fiscal-vex.tools';

/**
 * FV1 · TV1 (R1, R5, R10 · RV1.1, RV0.7) — Vex en obligaciones, impuestos y el
 * asistente fiscal. Specs de comportamiento con efectos, a través del registro
 * real (propuesta → token → aplicar) y del auditor real de FV0:
 *  - las consultas no escriben;
 *  - «¿qué me falta para facturar?» = la lista del asistente;
 *  - sin plan con emisión, el aviso de plan y no se escribe;
 *  - aplicar deja una fila de auditoría con antes y después;
 *  - nada de ids internos en lo que ve el usuario (DT-68).
 */
const PERMISSIONS = [
  'store:fiscal:dashboard:read',
  'store:fiscal:obligations:read',
  'store:fiscal:obligations:write',
  'store:fiscal:evidence:write',
  'withholding:write',
];
const ctx = {
  user_id: 3,
  store_id: 7,
  organization_id: 2,
  permissions: PERMISSIONS,
  roles: ['owner'],
  is_owner: true,
  is_super_admin: false,
};
const scope = <T>(work: () => Promise<T>) =>
  RequestContextService.runIsolated(ctx, work) as Promise<T>;

const FISCAL_CTX = {
  organization_id: 2,
  store_id: 7,
  fiscal_scope: 'STORE',
  accounting_entity_id: 55,
  accounting_entity: { id: 55, legal_name: 'Tienda Centro SAS', tax_id: '900123456' },
};

/** La lista del asistente tal cual la entrega la fuente única (F5-R1). */
const WIZARD_LIST = {
  invoicing: [
    {
      key: 'dian.certificate',
      label: 'Certificado digital',
      family: 'invoicing',
      blocks_emission: true,
      action_route: '/admin/invoicing/activation',
      store_id: 7,
      store_name: 'Tienda Centro',
    },
    {
      key: 'taxes.default',
      label: 'Impuestos',
      family: 'invoicing',
      blocks_emission: false,
      action_route: '/admin/taxes',
      detail: 'Faltan las tarifas',
      store_id: 7,
      store_name: 'Tienda Centro',
    },
  ],
  accounting: [
    {
      key: 'accounting.puc',
      label: 'Plan de cuentas',
      family: 'accounting',
      blocks_emission: false,
      action_route: '/admin/fiscal/wizard',
      store_id: 7,
      store_name: 'Tienda Centro',
    },
  ],
  payroll: [],
};

const OBLIGATION = {
  id: 901,
  type: 'vat_return',
  status: 'submitted',
  periodicity: 'bimonthly',
  period_year: 2026,
  // Como lo guarda producción: el bimestre sep-oct lleva el mes de cierre.
  period_month: 10,
  period_start: new Date('2026-09-01T00:00:00Z'),
  period_end: new Date('2026-10-31T00:00:00Z'),
  evidence: null,
};

const CONCEPT = {
  id: 41,
  code: 'RETEICA-BOG',
  name: 'ReteICA Bogotá servicios',
  rate: 0.00966,
  min_uvt_threshold: 4,
  withholding_type: 'reteica',
  applies_to: 'service',
  account_code: '236801',
  is_active: true,
};

function blockingGate() {
  return {
    assertIncludes: jest.fn(async (family: string, _c: unknown, opts: any) => {
      throw new VendixHttpException(
        ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
        planEmissionMessage(opts?.document ?? 'invoice', 'Emprendedor', ': Pro'),
        { reason: 'emission', family },
      );
    }),
  };
}

function build(over: { gate?: any; obligation?: any } = {}) {
  const deps = {
    contextResolver: { resolveForStore: jest.fn().mockResolvedValue(FISCAL_CTX) },
    fiscalScopeService: { findFiscalAccountingEntityId: jest.fn().mockResolvedValue(55) },
    emissionPending: { all: jest.fn().mockResolvedValue(WIZARD_LIST) },
    obligationsService: {
      findOne: jest.fn().mockResolvedValue(over.obligation ?? OBLIGATION),
      updateStatus: jest.fn(async (_c: unknown, _id: number, dto: any) => ({
        ...(over.obligation ?? OBLIGATION),
        status: dto.status,
      })),
      taxpayerProfile: jest.fn().mockResolvedValue({
        nit: '900123456',
        vat_responsible: true,
        inc_responsible: false,
        income_regime: 'SIMPLE',
        large_taxpayer: false,
        person_type: 'JURIDICA',
        vat_periodicity: null,
        raw_vat_periodicity: null,
        taxpayer_regime: 'SIMPLE',
      }),
      detectDefaultTypes: jest
        .fn()
        .mockResolvedValue(['vat_return', 'exogenous_report', 'simple_annual_return']),
    },
    evidenceService: {
      attachToObligation: jest.fn().mockResolvedValue({ id: 77, evidence_type: 'payment_receipt' }),
    },
    withholdingTaxService: {
      findAllConcepts: jest.fn().mockResolvedValue([CONCEPT]),
      updateConcept: jest.fn(async (_id: number, dto: any) => ({ ...CONCEPT, ...dto })),
      createConcept: jest.fn(async (dto: any) => ({ id: 42, ...dto, is_active: true })),
    },
    planEmissionGate: over.gate,
  };

  const created: any[] = [];
  const prisma = {
    audit_logs: {
      create: jest.fn(async ({ data }: any) => {
        created.push(data);
        return data;
      }),
    },
    organizations: {
      findUnique: jest.fn(async () => ({ name: 'Tech Solutions', fiscal_scope: 'STORE' })),
    },
    stores: { findUnique: jest.fn(async () => ({ name: 'Tienda Centro' })) },
  };
  const auditor = new VexFiscalAuditService(new AuditService(prisma as any), prisma as any);
  const events = new EventEmitter2();
  events.on(FISCAL_WRITE_APPLIED_EVENT, (e) => auditor.onFiscalWriteApplied(e));
  const confirmations = {
    issue: jest.fn().mockResolvedValue('tok'),
    redeem: jest.fn().mockResolvedValue('ok'),
  };
  const registry = new AIToolRegistry(confirmations as any, events);
  registry.registerMany(createFiscalVexTools(deps as any));
  // The read that shows the pending items today.
  registry.registerMany(
    createFiscalTools({} as any).filter((t) => t.name === 'get_fiscal_overview'),
  );
  return { deps, registry, confirmations, audit: created };
}

/** Escrituras de cada dependencia: ninguna debe correr en una consulta. */
function writeCalls(deps: ReturnType<typeof build>['deps']) {
  return [
    deps.obligationsService.updateStatus,
    deps.evidenceService.attachToObligation,
    deps.withholdingTaxService.updateConcept,
    deps.withholdingTaxService.createConcept,
  ].reduce((n, fn) => n + fn.mock.calls.length, 0);
}

async function proposal(registry: AIToolRegistry, tool: string, args: Record<string, unknown>) {
  const error: any = await registry.executeTool(tool, args).catch((e) => e);
  return { error, preview: error?.getResponse?.()?.details?.preview };
}

async function apply(registry: AIToolRegistry, tool: string, args: Record<string, unknown>) {
  return JSON.parse(
    await registry.executeTool(tool, args, { confirmationToken: 'tok' }),
  );
}

async function read(registry: AIToolRegistry, tool: string, args: Record<string, unknown> = {}) {
  return JSON.parse(await registry.executeTool(tool, args));
}

describe('get_fiscal_wizard_pending_items · «¿qué me falta para facturar?»', () => {
  it('responde con la lista del asistente, en el mismo orden y con los mismos textos', () =>
    scope(async () => {
      const { deps, registry } = build();
      const answer = await read(registry, 'get_fiscal_wizard_pending_items');

      expect(deps.emissionPending.all).toHaveBeenCalledWith({ organization_id: 2, store_id: 7 });
      const shown = answer.areas.flatMap((a: any) => a.items.map((i: any) => i.label));
      const source = [...WIZARD_LIST.invoicing, ...WIZARD_LIST.accounting].map((i) => i.label);
      expect(shown).toEqual(source);
      expect(answer.areas.map((a: any) => a.area)).toEqual([
        'Facturación electrónica',
        'Contabilidad',
      ]);
      expect(answer.areas[0].items[1]).toEqual({
        label: 'Impuestos',
        detail: 'Faltan las tarifas',
        blocks_emission: false,
        where_to_fix: '/admin/taxes',
        store: 'Tienda Centro',
      });
      expect(answer.can_invoice).toBe(false);
      expect(answer.summary).toBe('Te faltan 1 paso(s) para poder facturar: Certificado digital.');
    }));

  it('corta la lista de pendientes y dice el total real', () =>
    scope(async () => {
      const { registry } = build();
      const answer = await read(registry, 'get_fiscal_wizard_pending_items', { limit: 1 });
      expect(answer.areas.flatMap((a: any) => a.items)).toHaveLength(1);
      expect(answer.total).toBe(WIZARD_LIST.invoicing.length + WIZARD_LIST.accounting.length);
      expect(answer.has_more).toBe(true);
      expect(answer.aviso).toMatch(/offset=1/);
    }));

  it('no escribe, no pide confirmación y no muestra ids ni claves internas', () =>
    scope(async () => {
      const { deps, registry, confirmations, audit } = build();
      const answer = await read(registry, 'get_fiscal_wizard_pending_items');
      const text = JSON.stringify(answer);
      expect(text).not.toMatch(/store_id|"key"|dian\.certificate|\b7\b/);
      expect(writeCalls(deps)).toBe(0);
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(audit).toHaveLength(0);
    }));

  it('sin pendientes que bloqueen, dice que puede facturar', () =>
    scope(async () => {
      const { deps, registry } = build();
      deps.emissionPending.all.mockResolvedValueOnce({ invoicing: [], accounting: [], payroll: [] });
      const answer = await read(registry, 'get_fiscal_wizard_pending_items');
      expect(answer).toEqual({
        can_invoice: true,
        summary: 'Nada bloquea la facturación electrónica según el asistente.',
        areas: [],
        total: 0,
        has_more: false,
      });
    }));

  it('sin plan con emisión: el aviso de plan sale primero y can_invoice es false, aunque el asistente esté completo', () =>
    scope(async () => {
      const gate = blockingGate();
      const { deps, registry, confirmations, audit } = build({ gate });
      deps.emissionPending.all.mockResolvedValueOnce({ invoicing: [], accounting: [], payroll: [] });
      const answer = await read(registry, 'get_fiscal_wizard_pending_items');
      const notice = planEmissionMessage('invoice', 'Emprendedor', ': Pro');

      expect(gate.assertIncludes).toHaveBeenCalledWith(
        'invoicing',
        { organization_id: 2, store_id: 7 },
        expect.objectContaining({ document: 'invoice' }),
      );
      expect(answer).toEqual({
        can_invoice: false,
        plan_notice: notice,
        summary: notice,
        areas: [],
        total: 0,
        has_more: false,
      });
      expect(answer.summary).not.toMatch(/Nada bloquea/);
      expect(writeCalls(deps)).toBe(0);
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(audit).toHaveLength(0);
    }));

  it('sin plan y con pendientes: primero el aviso de plan y a continuación la lista del asistente tal cual', () =>
    scope(async () => {
      const { registry } = build({ gate: blockingGate() });
      const answer = await read(registry, 'get_fiscal_wizard_pending_items');
      const notice = planEmissionMessage('invoice', 'Emprendedor', ': Pro');

      expect(Object.keys(answer)[0]).toBe('can_invoice');
      expect(answer.can_invoice).toBe(false);
      expect(answer.plan_notice).toBe(notice);
      expect(answer.summary.startsWith(notice)).toBe(true);
      expect(answer.summary).toContain('Te faltan 1 paso(s) para poder facturar: Certificado digital.');
      const shown = answer.areas.flatMap((a: any) => a.items.map((i: any) => i.label));
      expect(shown).toEqual([...WIZARD_LIST.invoicing, ...WIZARD_LIST.accounting].map((i) => i.label));
    }));

  it('con plan que incluye la emisión: la lista del asistente tal cual, sin aviso de plan', () =>
    scope(async () => {
      const gate = { assertIncludes: jest.fn().mockResolvedValue(undefined) };
      const { registry } = build({ gate });
      const answer = await read(registry, 'get_fiscal_wizard_pending_items');
      expect(gate.assertIncludes).toHaveBeenCalledTimes(1);
      expect(answer.plan_notice).toBeUndefined();
      expect(answer.can_invoice).toBe(false);
      expect(answer.summary).toBe('Te faltan 1 paso(s) para poder facturar: Certificado digital.');
    }));
});

describe('diagnose_tax_obligations_by_regime · sin escribir', () => {
  it('diagnostica con la clasificación y los tipos de «Generar obligaciones»', () =>
    scope(async () => {
      const { deps, registry, confirmations, audit } = build();
      const answer = await read(registry, 'diagnose_tax_obligations_by_regime', {
        period_year: 2026,
      });

      expect(deps.obligationsService.detectDefaultTypes).toHaveBeenCalledWith(FISCAL_CTX, {
        period_year: 2026,
      });
      expect(answer).toMatchObject({
        period: '2026',
        regime: 'Régimen Simple de Tributación',
        vat_responsible: true,
        person_type: 'Persona jurídica',
        obligations: [
          'Declaración de IVA',
          'Información exógena',
          'Declaración anual del Régimen Simple',
        ],
        writes: false,
      });
      expect(answer.notes).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/Régimen Simple el ICA va dentro del impuesto unificado/),
          'Falta indicar si tu IVA es bimestral o cuatrimestral en tus datos fiscales.',
        ]),
      );
      expect(JSON.stringify(answer)).not.toMatch(/vat_return|simple_annual_return|900123456/);
      expect(writeCalls(deps)).toBe(0);
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(audit).toHaveLength(0);
    }));

  it('un mes inválido se rechaza sin consultar', () =>
    scope(async () => {
      const { deps, registry } = build();
      const answer = await read(registry, 'diagnose_tax_obligations_by_regime', {
        period_year: 2026,
        period_month: 13,
      });
      expect(answer.error).toBe('Mes no válido: usa un número de 1 a 12.');
      expect(deps.obligationsService.detectDefaultTypes).not.toHaveBeenCalled();
    }));
});

describe('configure_withholding_and_ica · vista previa, confirmación y plan', () => {
  it('propone con antes y después, sin escribir hasta confirmar', () =>
    scope(async () => {
      const { deps, registry, confirmations } = build();
      const { error, preview } = await proposal(registry, 'configure_withholding_and_ica', {
        concept_code: 'reteica-bog',
        rate_percent: 1.104,
      });

      expect(error?.errorCode).toBe('AI_AGENT_005');
      expect(preview).toMatchObject({
        status: 'ok',
        target: 'Concepto de retención «ReteICA Bogotá servicios»',
        changes: [{ field: 'rate', label: 'Tarifa', from: '0.966 %', to: '1.104 %' }],
        fiscalResponsibility: 'strict',
      });
      expect(JSON.stringify(preview)).not.toMatch(/\b41\b/);
      expect(confirmations.issue).toHaveBeenCalledTimes(1);
      expect(writeCalls(deps)).toBe(0);
    }));

  it('al confirmar escribe con el servicio de la pantalla y deja auditoría con antes y después', () =>
    scope(async () => {
      const { deps, registry, audit } = build();
      const answer = await apply(registry, 'configure_withholding_and_ica', {
        concept_code: 'RETEICA-BOG',
        rate_percent: 1.104,
      });

      // Solo la tarifa: el tipo (reteICA) y la base mínima no se tocan.
      expect(deps.withholdingTaxService.updateConcept).toHaveBeenCalledWith(41, {
        rate: 0.01104,
      });
      expect(answer).toMatchObject({ applied: true, action: 'Concepto actualizado' });
      expect(audit).toHaveLength(1);
      expect(audit[0].action).toBe(AI_FISCAL_WRITE_APPLIED);
      expect(audit[0].old_values).toEqual({ rate: '0.966 %' });
      expect(audit[0].new_values).toMatchObject({ rate: '1.104 %' });
      expect(audit[0].metadata).toMatchObject({
        action_label: 'Configurar retenciones e ICA',
        module_label: 'Retenciones y declaraciones',
        fiscal_responsibility: 'strict',
        irreversible: false,
      });
    }));

  it('al cambiar a qué aplica, dice la cuenta que quedó y avisa del cambio', () =>
    scope(async () => {
      const { deps, registry } = build();
      const notice = 'El concepto ahora usa 236525.';
      const before = { ...CONCEPT, applies_to: 'purchase', account_code: '236540' };
      const after = {
        ...before,
        applies_to: 'service',
        account_code: '236525',
        supplier_type_filter: 'persona_natural',
      };
      deps.withholdingTaxService.findAllConcepts.mockResolvedValue([before] as any);
      deps.withholdingTaxService.updateConcept.mockImplementation(async () => {
        deps.withholdingTaxService.findAllConcepts.mockResolvedValue([after] as any);
        return { ...after, account_notice: notice } as any;
      });
      const answer = await apply(registry, 'configure_withholding_and_ica', {
        concept_code: before.code,
        applies_to: 'service',
      });
      expect(answer).toMatchObject({
        aviso_cuenta: notice,
        verificado: true,
        quedo: {
          aplica_a: 'Servicios',
          cuenta_contable: '236525',
          tipo_de_proveedor: 'persona_natural',
        },
      });
    }));

  describe('concepto que sigue la tabla oficial (QUI-1208)', () => {
    // Propio 2,5 % desde 27 UVT; oficial 3 % desde 10.
    const FOLLOWER = {
      ...CONCEPT,
      code: 'RF-COMPRAS',
      name: 'Compras',
      rate: '0.02500',
      min_uvt_threshold: '27.00',
      withholding_type: 'retefuente',
      applies_to: 'purchase',
      official_code: 'COMPRAS',
      official: { name: 'Compras', rate: 0.03, min_uvt_threshold: 10 },
    };
    const TOOL = 'configure_withholding_and_ica';
    const setup = (concept: Record<string, unknown> = FOLLOWER) => {
      const built = build();
      built.deps.withholdingTaxService.findAllConcepts.mockResolvedValue([concept] as any);
      built.deps.withholdingTaxService.updateConcept.mockImplementation(
        async (_id: number, dto: any) => ({ ...concept, official: undefined, ...dto }),
      );
      return built;
    };

    it.each([
      [2.5, '2.5 %', 0.025],
      [4, '4 %', 0.04],
    ])('«ponla en %s %%» parte de la oficial, avisa y deja de seguirla', (rate_percent, to, rate) =>
      scope(async () => {
        const { deps, registry } = setup();
        const args = { concept_code: 'RF-COMPRAS', rate_percent };
        const { preview } = await proposal(registry, TOOL, args);
        expect(preview.changes).toEqual([
          { field: 'rate', label: 'Tarifa', from: '3 %', to },
          // No se pidió, pero al soltar la tabla vuelve la base propia.
          { field: 'min_uvt_threshold', label: 'Base mínima (UVT)', from: 10, to: 27 },
        ]);
        expect(preview.message).toContain('deja de seguirla');

        const answer = await apply(registry, TOOL, args);
        expect(deps.withholdingTaxService.updateConcept).toHaveBeenCalledWith(
          41,
          { rate },
          { unfollow_official: true },
        );
        expect(answer.concept).toMatchObject({ rate: to, min_uvt_threshold: 27 });
      }),
    );

    it('pedir la tarifa oficial que ya rige no cambia nada', () =>
      scope(async () => {
        const { registry } = setup();
        const { preview } = await proposal(registry, TOOL, {
          concept_code: 'RF-COMPRAS',
          rate_percent: 3,
        });
        expect(preview.status).toBe('error');
        expect(preview.message).toContain('ya tiene esos valores');
      }));

    it('cambiar el nombre repitiendo la tarifa vigente sigue la tabla', () =>
      scope(async () => {
        const { deps, registry } = setup();
        const args = { concept_code: 'RF-COMPRAS', name: 'Compras 2027', rate_percent: 3 };
        const { preview } = await proposal(registry, TOOL, args);
        expect(preview.message).not.toContain('tabla oficial');
        const answer = await apply(registry, TOOL, args);
        expect(deps.withholdingTaxService.updateConcept).toHaveBeenCalledWith(41, {
          name: 'Compras 2027',
        });
        expect(answer.concept).toMatchObject({ rate: '3 %', min_uvt_threshold: 10 });
      }));

    it('al soltarla guarda también lo pedido que coincide con el oficial', () =>
      scope(async () => {
        const { deps, registry } = setup();
        await apply(registry, TOOL, {
          concept_code: 'RF-COMPRAS',
          rate_percent: 4,
          min_uvt_threshold: 10,
        });
        expect(deps.withholdingTaxService.updateConcept).toHaveBeenCalledWith(
          41,
          { rate: 0.04, min_uvt_threshold: 10 },
          { unfollow_official: true },
        );
      }));

    it('si el valor oficial ya no rige, compara con el propio y también avisa', () =>
      scope(async () => {
        const { registry } = setup({ ...FOLLOWER, official: null });
        const { preview } = await proposal(registry, TOOL, {
          concept_code: 'RF-COMPRAS',
          rate_percent: 4,
        });
        expect(preview.changes).toEqual([
          { field: 'rate', label: 'Tarifa', from: '2.5 %', to: '4 %' },
        ]);
        expect(preview.message).toContain('deja de seguirla');
      }));
  });

  it('un código nuevo con sus datos se crea; sin datos, se explica qué falta y no escribe', () =>
    scope(async () => {
      const { deps, registry } = build();
      const missing = await proposal(registry, 'configure_withholding_and_ica', {
        concept_code: 'RF-HON',
        rate_percent: 10,
      });
      expect(missing.preview.status).toBe('error');
      expect(missing.preview.message).toMatch(/No existe un concepto con el código RF-HON/);
      // Sin tipo de retención no se crea (el DTO lo volvería retefuente en silencio).
      const noType = await proposal(registry, 'configure_withholding_and_ica', {
        concept_code: 'RETEICA-MED',
        name: 'ReteICA Medellín',
        rate_percent: 0.7,
        applies_to: 'service',
      });
      expect(noType.preview.status).toBe('error');
      expect(noType.preview.message).toMatch(/Faltan: Tipo de retención\./);

      const answer = await apply(registry, 'configure_withholding_and_ica', {
        concept_code: 'RF-HON',
        name: 'Honorarios',
        rate_percent: 10,
        applies_to: 'fees',
        withholding_type: 'retefuente',
      });
      expect(deps.withholdingTaxService.createConcept).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'RF-HON', rate: 0.1, applies_to: 'fees' }),
      );
      expect(answer).toMatchObject({ applied: true, action: 'Concepto creado' });
      const card = await proposal(registry, 'configure_withholding_and_ica', {
        concept_code: 'RF-HON',
        name: 'Honorarios',
        rate_percent: 10,
        applies_to: 'fees',
        withholding_type: 'retefuente',
      });
      // La vista previa muestra también lo que el DTO pone por defecto.
      expect(card.preview.changes).toEqual(
        expect.arrayContaining([
          { field: 'withholding_type', label: 'Tipo de retención', from: null, to: 'Retención en la fuente' },
          { field: 'min_uvt_threshold', label: 'Base mínima (UVT)', from: null, to: 0 },
        ]),
      );
    }));

  it('sin plan con emisión: el aviso de plan, sin token y sin escribir (ni con token)', () =>
    scope(async () => {
      const gate = blockingGate();
      const { deps, registry, confirmations, audit } = build({ gate });
      const { preview } = await proposal(registry, 'configure_withholding_and_ica', {
        concept_code: 'RETEICA-BOG',
        rate_percent: 1.104,
      });
      expect(preview.status).toBe('error');
      expect(preview.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
      expect(preview.message).toBe(planEmissionMessage('invoice', 'Emprendedor', ': Pro'));
      expect(confirmations.issue).not.toHaveBeenCalled();

      const forced = await apply(registry, 'configure_withholding_and_ica', {
        concept_code: 'RETEICA-BOG',
        rate_percent: 1.104,
      });
      expect(forced.error).toBe(planEmissionMessage('invoice', 'Emprendedor', ': Pro'));
      expect(writeCalls(deps)).toBe(0);
      expect(audit).toHaveLength(0);
    }));
});

describe('record_fiscal_payment_or_evidence · período y obligación reales', () => {
  const PAYMENT = {
    kind: 'payment',
    obligation_id: 901,
    expected_period_year: 2026,
    expected_period_month: 10,
    expected_type: 'vat_return',
    reference: 'Formulario 300 n.º 4910',
    amount: 1250000,
    paid_at: '2026-11-20',
  };

  it('la vista previa nombra la obligación, advierte que no se deshace y no escribe', () =>
    scope(async () => {
      const { deps, registry } = build();
      const { preview } = await proposal(registry, 'record_fiscal_payment_or_evidence', PAYMENT);
      expect(preview).toMatchObject({
        status: 'warning',
        target: 'IVA bimestral sep-oct 2026',
        fiscalResponsibility: 'strict',
        message:
          'Una obligación pagada queda cerrada y no se puede reabrir. En Obligaciones fiscales queda pagada con la fecha de hoy; la fecha del comprobante queda en la evidencia.',
      });
      expect(preview.changes).toEqual(
        expect.arrayContaining([
          { field: 'estado', label: 'Estado', from: 'Presentada', to: 'Pagada' },
          { field: 'valor_pagado', label: 'Valor pagado', from: null, to: 1250000 },
        ]),
      );
      expect(JSON.stringify(preview)).not.toMatch(/\b901\b/);
      expect(writeCalls(deps)).toBe(0);
    }));

  it('si el usuario habló de otro período o impuesto, no registra sobre la obligación equivocada', () =>
    scope(async () => {
      const { deps, registry } = build();
      for (const wrong of [
        { expected_period_month: 12 },
        { expected_period_year: 2025 },
        { expected_type: 'withholding_return' },
      ]) {
        const { preview } = await proposal(registry, 'record_fiscal_payment_or_evidence', {
          ...PAYMENT,
          ...wrong,
        });
        expect(preview.status).toBe('error');
        expect(preview.message).toMatch(/«IVA bimestral sep-oct 2026», que no corresponde/);
      }
      const forced = await apply(registry, 'record_fiscal_payment_or_evidence', {
        ...PAYMENT,
        expected_period_month: 12,
      });
      expect(forced.error).toMatch(/no corresponde/);
      expect(writeCalls(deps)).toBe(0);
    }));

  it('cualquier mes del bimestre nombra la misma obligación (septiembre u octubre)', () =>
    scope(async () => {
      const { registry } = build();
      for (const month of [9, 10]) {
        const { preview } = await proposal(registry, 'record_fiscal_payment_or_evidence', {
          ...PAYMENT,
          expected_period_month: month,
        });
        expect(preview.status).toBe('warning');
        expect(preview.target).toBe('IVA bimestral sep-oct 2026');
      }
      const august = await proposal(registry, 'record_fiscal_payment_or_evidence', {
        ...PAYMENT,
        expected_period_month: 8,
      });
      expect(august.preview.status).toBe('error');
    }));

  it('si la evidencia se guarda pero el estado no cambia, lo dice claro y queda auditado', () =>
    scope(async () => {
      const { deps, registry, audit } = build();
      deps.obligationsService.updateStatus.mockRejectedValueOnce(
        new Error('Invalid fiscal obligation status transition from submitted to paid'),
      );
      const answer = await apply(registry, 'record_fiscal_payment_or_evidence', PAYMENT);
      expect(answer).toMatchObject({
        applied: true,
        partial: true,
        error:
          'Se guardó la evidencia, pero la obligación no quedó pagada. Revisa su estado en Obligaciones fiscales antes de reintentar.',
      });
      expect(deps.evidenceService.attachToObligation).toHaveBeenCalledTimes(1);
      expect(audit).toHaveLength(1);
      expect(audit[0].new_values.result).toMatchObject({ partial: true });
    }));

  it('el pago solo procede si la obligación está presentada o aceptada; fecha futura o previa al período, no', () =>
    scope(async () => {
      const pending = build({ obligation: { ...OBLIGATION, status: 'ready' } });
      const notSubmitted = await proposal(pending.registry, 'record_fiscal_payment_or_evidence', PAYMENT);
      expect(notSubmitted.preview.message).toMatch(/solo se registra el pago de una obligación presentada o aceptada/);

      const { registry } = build();
      const future = await proposal(registry, 'record_fiscal_payment_or_evidence', {
        ...PAYMENT,
        paid_at: '2999-01-01',
      });
      expect(future.preview.message).toMatch(/^La fecha del pago no puede ser futura\./);
      const before = await proposal(registry, 'record_fiscal_payment_or_evidence', {
        ...PAYMENT,
        paid_at: '2026-08-31',
      });
      expect(before.preview.message).toMatch(/anterior al período/);
    }));

  it('al confirmar adjunta la evidencia, la marca pagada y audita antes y después', () =>
    scope(async () => {
      const { deps, registry, audit } = build();
      const answer = await apply(registry, 'record_fiscal_payment_or_evidence', PAYMENT);

      expect(deps.evidenceService.attachToObligation).toHaveBeenCalledWith(
        [FISCAL_CTX],
        901,
        expect.objectContaining({ evidence_type: 'payment_receipt' }),
      );
      expect(deps.obligationsService.updateStatus).toHaveBeenCalledWith(
        [FISCAL_CTX],
        901,
        expect.objectContaining({
          status: 'paid',
          evidence_id: 77,
          payment_info: { amount: 1250000, paid_at: '2026-11-20', reference: 'Formulario 300 n.º 4910' },
        }),
      );
      expect(answer).toMatchObject({ applied: true, obligation: 'IVA bimestral sep-oct 2026', status: 'Pagada' });
      expect(audit).toHaveLength(1);
      expect(audit[0].old_values).toMatchObject({ estado: 'Presentada' });
      expect(audit[0].new_values).toMatchObject({ estado: 'Pagada', valor_pagado: 1250000 });
      expect(audit[0].metadata).toMatchObject({
        action_label: 'Registrar pago o evidencia de una obligación',
        module_label: 'Obligaciones fiscales',
        irreversible: true,
      });
    }));

  it('la fecha que dice el usuario es la del comprobante: va en la evidencia y no se muestra ni se audita como la fecha guardada', () =>
    scope(async () => {
      const { deps, registry, audit } = build();
      const { preview } = await proposal(registry, 'record_fiscal_payment_or_evidence', PAYMENT);
      expect(preview.changes.map((c: any) => c.field)).not.toContain('fecha_pago');
      expect(preview.changes).toEqual(
        expect.arrayContaining([
          {
            field: 'evidencia',
            label: 'Evidencia',
            from: 'Sin evidencia',
            to: 'Recibo de pago (Formulario 300 n.º 4910), pago del 2026-11-20 según el comprobante',
          },
        ]),
      );
      expect(preview.message).toContain('queda pagada con la fecha de hoy');

      const answer = await apply(registry, 'record_fiscal_payment_or_evidence', PAYMENT);
      expect(deps.evidenceService.attachToObligation).toHaveBeenCalledWith(
        [FISCAL_CTX],
        901,
        expect.objectContaining({ metadata: expect.objectContaining({ paid_at: '2026-11-20' }) }),
      );
      expect(answer).toMatchObject({ receipt_paid_at: '2026-11-20' });
      expect(answer.paid_at).toBeUndefined();
      expect(answer.note).toContain('la fecha del comprobante queda en la evidencia');
      expect(audit).toHaveLength(1);
      expect(audit[0].new_values).not.toHaveProperty('fecha_pago');
      expect(JSON.stringify(audit[0].new_values)).toContain('pago del 2026-11-20 según el comprobante');
    }));

  it('solo evidencia: adjunta sin cambiar el estado', () =>
    scope(async () => {
      const { deps, registry } = build({ obligation: { ...OBLIGATION, status: 'ready' } });
      const answer = await apply(registry, 'record_fiscal_payment_or_evidence', {
        kind: 'evidence',
        obligation_id: 901,
        evidence_type: 'declaration_pdf',
      });
      expect(deps.evidenceService.attachToObligation).toHaveBeenCalledTimes(1);
      expect(deps.obligationsService.updateStatus).not.toHaveBeenCalled();
      expect(answer).toEqual({
        applied: true,
        obligation: 'IVA bimestral sep-oct 2026',
        evidence: 'Formulario de la declaración (PDF)',
        verificado: false,
        nota: expect.stringContaining('No lo repitas'),
      });
    }));
});
