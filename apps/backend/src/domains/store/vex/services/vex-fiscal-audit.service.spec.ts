import { EventEmitter2 } from '@nestjs/event-emitter';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { FISCAL_WRITE_APPLIED_EVENT } from '../../../../ai-engine/tools/fiscal-write-applied.event';
import type { RegisteredTool } from '../../../../ai-engine/tools/interfaces/tool.interface';
import { AuditService } from '../../../../common/audit/audit.service';
import { AUDIT_REDACTED } from '../../../../common/audit/audit-redaction.util';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VexFiscalAuditService } from './vex-fiscal-audit.service';
import { AI_FISCAL_WRITE_APPLIED } from './vex-fiscal-audit.labels';

/**
 * FV0 · TV0.3 (R4, A4 · RV0.5) — aplicar un cambio fiscal o contable deja UNA
 * fila de auditoría con antes y después, secretos redactados. Individual y
 * lote pasan por el mismo punto (`AIToolRegistry.executeTool` con token: el
 * ejecutor de lotes lo llama paso a paso), así que el conteo de filas prueba
 * ambos caminos sin duplicar.
 */
const ctx = {
  user_id: 3,
  store_id: 1,
  organization_id: 2,
  permissions: ['p'],
  roles: ['owner'],
  is_owner: true,
  is_super_admin: false,
};
const scope = <T>(work: () => Promise<T>) =>
  RequestContextService.runIsolated(ctx, work) as Promise<T>;

function fiscalTool(over: Partial<RegisteredTool> = {}): RegisteredTool {
  return {
    name: 'upload_dian_certificate',
    domain: 'invoicing',
    description: 'x',
    parameters: { type: 'object', properties: {} },
    requiredPermissions: ['p'],
    requiresConfirmation: true,
    fiscalResponsibility: 'strict',
    irreversible: true,
    preview: async () => ({
      status: 'ok',
      target: 'Certificado de firma de Tienda Centro',
      changes: [
        { field: 'issuer', label: 'Emisor', from: 'GSE', to: 'Certicámara' },
        { field: 'pin', label: 'PIN', from: '1111', to: '2222' },
      ],
    }),
    handler: jest.fn().mockResolvedValue(
      JSON.stringify({ ok: true, technical_key: 'tk-secret', valid_until: '2027-12-31' }),
    ),
    ...over,
  };
}

function build() {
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
  const audit = new AuditService(prisma as any);
  const listener = new VexFiscalAuditService(audit, prisma as any);
  const events = new EventEmitter2();
  events.on(FISCAL_WRITE_APPLIED_EVENT, (e) => listener.onFiscalWriteApplied(e));
  const confirmations = {
    issue: jest.fn().mockResolvedValue('tok'),
    redeem: jest.fn().mockResolvedValue('ok'),
  };
  const registry = new AIToolRegistry(confirmations as any, events);
  return { registry, created, prisma };
}

describe('VexFiscalAuditService · TV0.3', () => {
  it('aplicar una escritura fiscal deja una fila con antes, después y nombres legibles', () =>
    scope(async () => {
      const { registry, created } = build();
      registry.register(fiscalTool());
      await registry.executeTool(
        'upload_dian_certificate',
        { certificate_base64: 'MIIB...', password: 'p12pass' },
        { confirmationToken: 'tok', agentKey: 'vex' },
      );

      expect(created).toHaveLength(1);
      const row = created[0];
      expect(row.action).toBe(AI_FISCAL_WRITE_APPLIED);
      expect(row.user_id).toBe(3);
      expect(row.store_id).toBe(1);
      expect(row.old_values).toEqual({ issuer: 'GSE', pin: AUDIT_REDACTED });
      expect(row.new_values.issuer).toBe('Certicámara');
      expect(row.metadata).toMatchObject({
        source: 'ai_agent',
        agent_key: 'vex',
        action_label: 'Cargar certificado de firma',
        module_label: 'Facturación electrónica',
        subject: 'Certificado de firma de Tienda Centro',
        fiscal_responsibility: 'strict',
        irreversible: true,
        fiscal_scope: 'STORE',
        fiscal_entity: 'Tienda Centro',
      });
    }));

  it('los secretos quedan redactados (PIN, .p12, clave técnica, contraseña)', () =>
    scope(async () => {
      const { registry, created } = build();
      registry.register(fiscalTool());
      await registry.executeTool(
        'upload_dian_certificate',
        { certificate_base64: 'MIIB...', password: 'p12pass' },
        { confirmationToken: 'tok' },
      );
      const serialized = JSON.stringify(created[0]);
      for (const secret of ['1111', '2222', 'MIIB...', 'p12pass', 'tk-secret']) {
        expect(serialized).not.toContain(secret);
      }
      expect(created[0].new_values.pin).toBe(AUDIT_REDACTED);
      expect(created[0].new_values.result.technical_key).toBe(AUDIT_REDACTED);
      expect(created[0].metadata.arguments.certificate_base64).toBe(AUDIT_REDACTED);
      expect(created[0].metadata.arguments.password).toBe(AUDIT_REDACTED);
    }));

  it('un lote de dos pasos fiscales y uno no fiscal deja exactamente dos filas (sin duplicar)', () =>
    scope(async () => {
      const { registry, created } = build();
      registry.register(fiscalTool({ name: 'update_puc_account', domain: 'accounting', fiscalResponsibility: 'standard', irreversible: false }));
      registry.register(fiscalTool({ name: 'create_puc_account', domain: 'accounting', fiscalResponsibility: 'standard', irreversible: false }));
      const { fiscalResponsibility: _omit, ...plain } = fiscalTool({ name: 'update_product_price', domain: 'products', irreversible: false });
      registry.register(plain);
      // Mismo camino que WriteBatchExecutorService: executeTool con token por paso.
      for (const tool of ['update_puc_account', 'create_puc_account', 'update_product_price'])
        await registry.executeTool(tool, {}, { confirmationToken: 'tok' });

      expect(created.map((r) => r.metadata.tool)).toEqual([
        'update_puc_account',
        'create_puc_account',
      ]);
    }));

  it('una escritura que devolvió {error} no aplicó nada: sin fila', () =>
    scope(async () => {
      const { registry, created } = build();
      registry.register(
        fiscalTool({
          handler: jest.fn().mockResolvedValue(JSON.stringify({ error: 'Período cerrado', next_step: 'x' })),
        }),
      );
      await registry.executeTool('upload_dian_certificate', {}, { confirmationToken: 'tok' });
      expect(created).toHaveLength(0);
    }));

  it('la propuesta (sin token) no deja fila: solo aplicar audita', () =>
    scope(async () => {
      const { registry, created } = build();
      registry.register(fiscalTool());
      await registry.executeTool('upload_dian_certificate', {}).catch(() => undefined);
      expect(created).toHaveLength(0);
    }));

  it('una falla de la auditoría no convierte la escritura aplicada en error', () =>
    scope(async () => {
      const { registry, prisma } = build();
      prisma.audit_logs.create.mockRejectedValueOnce(new Error('db down'));
      registry.register(fiscalTool());
      await expect(
        registry.executeTool('upload_dian_certificate', {}, { confirmationToken: 'tok' }),
      ).resolves.toContain('"ok":true');
    }));

  it('tienda bajo fiscal_scope ORGANIZATION: la entidad fiscal es la organización', () =>
    scope(async () => {
      const { registry, created, prisma } = build();
      prisma.organizations.findUnique.mockResolvedValueOnce({ name: 'Tech Solutions', fiscal_scope: 'ORGANIZATION' });
      registry.register(fiscalTool());
      await registry.executeTool('upload_dian_certificate', {}, { confirmationToken: 'tok' });
      expect(created[0].metadata).toMatchObject({
        fiscal_scope: 'ORGANIZATION',
        fiscal_entity: 'Tech Solutions',
      });
    }));
});
