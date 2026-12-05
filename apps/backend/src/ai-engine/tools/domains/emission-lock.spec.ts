import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { RequestContextService } from '../../../common/context/request-context.service';
import { planEmissionMessage } from '../../../domains/store/subscriptions/services/plan-emission-gate.service';
import { AIToolRegistry } from '../ai-tool-registry';
import { createInvoicingTools } from './invoicing.tools';
import { createPayrollTools } from './payroll.tools';

/**
 * FV0 · TV0.5 (R5, R10, A3 · RV0.7) — con un plan sin emisión, la vista previa
 * de toda herramienta N3 devuelve el aviso de plan (mismo código y texto que
 * la pantalla, F2) y el registro NO emite token. Aceptar o rechazar ante la
 * DIAN, igual (DT-72).
 */
const ctx = {
  user_id: 3,
  store_id: 1,
  organization_id: 2,
  permissions: [
    'store:invoicing:send',
    'store:invoicing:update',
    'store:invoicing:accept',
    'store:payroll:runs:manage',
  ],
  roles: ['owner'],
  is_owner: true,
  is_super_admin: false,
};
const scope = <T>(work: () => Promise<T>) =>
  RequestContextService.runIsolated(ctx, work) as Promise<T>;

function blockingGate() {
  return {
    assertIncludes: jest.fn(async (family: string, _c: unknown, opts: any) => {
      const document = opts?.document ?? (family === 'payroll' ? 'payroll' : 'invoice');
      throw new VendixHttpException(
        ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
        planEmissionMessage(document, 'Emprendedor', ': Pro', opts?.document_number),
        { reason: 'emission', family, document },
      );
    }),
  };
}

const invoice = {
  id: 10,
  invoice_number: 'NC-7',
  invoice_type: 'credit_note',
  status: 'sent',
  customer_name: 'Ana Pérez',
};

function registryWith(gate: ReturnType<typeof blockingGate> | undefined) {
  const confirmations = {
    issue: jest.fn().mockResolvedValue('tok'),
    redeem: jest.fn().mockResolvedValue('ok'),
  };
  const invoicingService = { findOne: jest.fn().mockResolvedValue(invoice) };
  const invoiceFlowService = { getValidTransitions: jest.fn().mockReturnValue(['accepted', 'rejected', 'cancelled']) };
  const registry = new AIToolRegistry(confirmations as any);
  registry.registerMany(
    createInvoicingTools({
      invoicingService,
      invoiceFlowService,
      planEmissionGate: gate,
    } as any),
  );
  registry.registerMany(
    createPayrollTools({ payrollRunsService: {}, payrollFlowService: {}, planEmissionGate: gate } as any),
  );
  return { registry, confirmations };
}

async function proposal(registry: AIToolRegistry, tool: string, args: Record<string, unknown>) {
  const error: any = await registry.executeTool(tool, args).catch((e) => e);
  return { error, preview: error?.getResponse?.()?.details?.preview };
}

describe('candado de emisión en preview() · TV0.5', () => {
  // Los permisos reales de cada herramienta se leen del registro para no
  // depender de su nombre exacto.
  beforeAll(() => {
    const { registry } = registryWith(undefined);
    const perms = new Set<string>(ctx.permissions);
    for (const name of ['send_invoice_dian', 'accept_invoice', 'send_payroll_dian', 'create_invoice_from_order'])
      for (const p of registry.get(name)?.requiredPermissions ?? []) perms.add(p);
    ctx.permissions = [...perms];
  });

  it('enviar a la DIAN sin plan: aviso de plan con el texto de la pantalla y sin token', () =>
    scope(async () => {
      const gate = blockingGate();
      const { registry, confirmations } = registryWith(gate);
      const { error, preview } = await proposal(registry, 'send_invoice_dian', { invoice_id: 10 });

      expect(error?.errorCode).toBe('AI_AGENT_005');
      expect(preview.status).toBe('error');
      expect(preview.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
      // Documento real (nota crédito), mismo texto que la UI de F2.
      expect(preview.message).toBe(planEmissionMessage('credit_note', 'Emprendedor', ': Pro', 'NC-7'));
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(gate.assertIncludes).toHaveBeenCalledWith(
        'invoicing',
        { organization_id: 2, store_id: 1 },
        { document: 'credit_note', document_number: 'NC-7' },
      );
    }));

  it.each(['accept', 'reject'])(
    'aceptar o rechazar ante la DIAN sin plan (%s): aviso de plan y sin token',
    (action) =>
      scope(async () => {
        const gate = blockingGate();
        const { registry, confirmations } = registryWith(gate);
        const { preview } = await proposal(registry, 'accept_invoice', { invoice_id: 10, action });

        expect(preview.status).toBe('error');
        expect(preview.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
        expect(preview.message).toBe(planEmissionMessage('document_event', 'Emprendedor', ': Pro', 'NC-7'));
        expect(preview.message).not.toMatch(/\b10\b/);
        expect(confirmations.issue).not.toHaveBeenCalled();
      }),
  );

  it('cancelar un borrador no es un acto ante la DIAN: no pasa por el candado', () =>
    scope(async () => {
      const gate = blockingGate();
      const { registry } = registryWith(gate);
      await proposal(registry, 'accept_invoice', { invoice_id: 10, action: 'cancel' });
      expect(gate.assertIncludes).not.toHaveBeenCalled();
    }));

  it('transmitir la nómina electrónica sin plan: aviso de plan y sin token', () =>
    scope(async () => {
      const gate = blockingGate();
      const { registry, confirmations } = registryWith(gate);
      const { preview } = await proposal(registry, 'send_payroll_dian', { payroll_run_id: 4 });

      expect(preview.status).toBe('error');
      expect(preview.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
      expect(preview.message).toBe(planEmissionMessage('payroll', 'Emprendedor', ': Pro'));
      expect(confirmations.issue).not.toHaveBeenCalled();
    }));

  it('FV1 · facturar una orden sin plan: aviso de plan, sin token y sin crear la factura (ni con token)', () =>
    scope(async () => {
      const gate = blockingGate();
      const { registry, confirmations } = registryWith(gate);
      const { preview } = await proposal(registry, 'create_invoice_from_order', { order_id: 1045 });

      expect(preview.status).toBe('error');
      expect(preview.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
      expect(preview.message).toBe(planEmissionMessage('invoice', 'Emprendedor', ': Pro'));
      expect(preview.message).not.toMatch(/1045/);
      expect(confirmations.issue).not.toHaveBeenCalled();

      const forced = JSON.parse(
        await registry.executeTool('create_invoice_from_order', { order_id: 1045 }, { confirmationToken: 'tok' }),
      );
      // El servicio de prueba no tiene `createFromOrder`: llegar a él daría
      // otro error. El aviso de plan prueba que no se creó nada.
      expect(forced.error).toBe(planEmissionMessage('invoice', 'Emprendedor', ': Pro'));
    }));

  it('con plan, el candado deja seguir a la vista previa de siempre', () =>
    scope(async () => {
      const gate = { assertIncludes: jest.fn().mockResolvedValue(undefined) };
      const { registry } = registryWith(gate as any);
      const { preview } = await proposal(registry, 'accept_invoice', { invoice_id: 10, action: 'accept' });
      expect(gate.assertIncludes).toHaveBeenCalledTimes(1);
      expect(preview?.errorCode).toBeUndefined();
    }));
});
