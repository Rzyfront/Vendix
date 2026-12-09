import { RequestContextService } from '@common/context/request-context.service';
import { INVOICE_PROFILES_READ, TemplatesUsageService } from './templates-usage.service';

/**
 * QUI-1199 P5 (D7, E-C3) · «En uso».
 *
 * Como dueño de una tienda en Configuración → Plantillas, quiero ver dónde se
 * usa cada plantilla y que no me deje eliminar una que un flujo, una campaña o
 * un formato de impresión siguen usando, para que nada deje de enviarse o
 * imprimirse sin que me entere.
 *
 * Pasos en pantalla: en Correo, eliminar la plantilla asignada al correo
 * automático «Recordatorio de servicio»: aparece «La plantilla está en uso»
 * con la lista de usos; se ofrece desactivarla o reasignarla.
 */
function build(data: {
  assignments?: Array<{ scope: string; scope_ref: string; template_id: number; enabled: boolean }>;
  campaigns?: Array<{ id: number; name: string; status: string; template_name?: string; template_language?: string }>;
  products?: Array<{ id: number; name: string }>;
  workflows?: Array<{ id: number; name: string; status: string; is_enabled: boolean }>;
  configs?: Array<{ template_id: number; format_type: string; is_active: boolean; store: { id: number; name: string } }>;
  /** Every version row the single query returns, with the template its frozen config names. */
  profileVersions?: Array<{
    template_id: number;
    profile: { id: number; name: string; store_id?: number | null; current_version?: number };
    version?: number;
    invoices?: number;
  }>;
}) {
  const unscoped = {
    store_print_format_configs: { findMany: jest.fn().mockResolvedValue(data.configs ?? []) },
    invoice_profile_versions: {
      findMany: jest.fn(async () =>
        (data.profileVersions ?? []).map((row) => ({
          version: row.version ?? 1,
          config: { format: { template_id: row.template_id } },
          profile: { store_id: null, current_version: 1, ...row.profile },
          _count: { invoices: row.invoices ?? 0 },
        })),
      ),
    },
  };
  const prisma = {
    template_assignments: {
      findMany: jest.fn(async ({ where }) =>
        (data.assignments ?? []).filter((row) => where.template_id.in.includes(row.template_id)),
      ),
    },
    crm_campaigns: {
      findMany: jest.fn(async ({ where }) =>
        (data.campaigns ?? []).filter((row) =>
          where.id
            ? where.id.in.includes(row.id)
            : where.status.in.includes(row.status) &&
              where.OR.some(
                (or: { template_name: string; template_language: string }) =>
                  or.template_name === row.template_name && or.template_language === row.template_language,
              ),
        ),
      ),
    },
    products: { findMany: jest.fn().mockResolvedValue(data.products ?? []) },
    workflow_definitions: { findMany: jest.fn().mockResolvedValue(data.workflows ?? []) },
    withoutScope: jest.fn(() => unscoped),
  };
  return { service: new TemplatesUsageService(prisma as never), prisma, unscoped };
}

describe('TemplatesUsageService (QUI-1199 D7)', () => {
  describe('correo', () => {
    it('lista cada asignación con su nombre y marca activas solo las encendidas', async () => {
      const { service } = build({
        assignments: [
          { scope: 'automatic_email', scope_ref: 'service_reminder', template_id: 5, enabled: true },
          { scope: 'order_event', scope_ref: 'paid', template_id: 5, enabled: false },
          { scope: 'product', scope_ref: '31', template_id: 5, enabled: true },
          { scope: 'workflow_node', scope_ref: '4:send_mail', template_id: 5, enabled: true },
          { scope: 'workflow_node', scope_ref: '8:send_mail', template_id: 5, enabled: true },
          { scope: 'automatic_email', scope_ref: 'customer_updated', template_id: 6, enabled: true },
        ],
        products: [{ id: 31, name: 'Corte de cabello' }],
        workflows: [
          { id: 4, name: 'Bienvenida', status: 'active', is_enabled: true },
          { id: 8, name: 'Recompra', status: 'active', is_enabled: false },
        ],
      });

      const uses = await service.emailUses([5, 6, 7]);

      expect(uses.get(5)).toEqual([
        {
          kind: 'automatic_email',
          ref: 'service_reminder',
          label: 'Correo automático: recordatorio de servicio',
          active: true,
        },
        { kind: 'order_event', ref: 'paid', label: 'Evento de orden: Orden pagada', active: false },
        { kind: 'product', ref: '31', label: 'Producto: Corte de cabello', active: true },
        { kind: 'workflow_node', ref: '4:send_mail', label: 'Flujo: Bienvenida', active: true },
        // r7 H23: a paused flow can be turned back on, so it still blocks; the label says it is off.
        { kind: 'workflow_node', ref: '8:send_mail', label: 'Flujo: Recompra (apagado)', active: true },
      ]);
      expect(uses.get(6)).toHaveLength(1);
      expect(uses.get(7)).toBeUndefined();
    });

    it('una campaña bloquea solo mientras puede enviar (borrador, programada, enviando)', async () => {
      const { service } = build({
        assignments: [
          { scope: 'campaign', scope_ref: '1', template_id: 5, enabled: true },
          { scope: 'campaign', scope_ref: '2', template_id: 5, enabled: true },
          { scope: 'campaign', scope_ref: '3', template_id: 5, enabled: false },
        ],
        campaigns: [
          { id: 1, name: 'Black Friday', status: 'scheduled' },
          { id: 2, name: 'Navidad 2025', status: 'sent' },
          { id: 3, name: 'Borrador apagado', status: 'draft' },
        ],
      });

      const uses = (await service.emailUses([5])).get(5) ?? [];

      expect(uses.map((use) => [use.label, use.active])).toEqual([
        ['Campaña: Black Friday', true],
        ['Campaña: Navidad 2025', false],
        ['Campaña: Borrador apagado', false],
      ]);
    });

    it('sin ids no consulta nada', async () => {
      const { service, prisma } = build({});
      expect((await service.emailUses([])).size).toBe(0);
      expect(prisma.template_assignments.findMany).not.toHaveBeenCalled();
    });
  });

  describe('WhatsApp', () => {
    it('suma las campañas viejas que la nombran por nombre e idioma sin asignación', async () => {
      const { service } = build({
        assignments: [{ scope: 'campaign', scope_ref: '8', template_id: 9, enabled: true }],
        campaigns: [
          { id: 8, name: 'Con asignación', status: 'draft', template_name: 'promo', template_language: 'es' },
          { id: 11, name: 'Vieja', status: 'scheduled', template_name: 'promo', template_language: 'es' },
          { id: 12, name: 'Otro idioma', status: 'scheduled', template_name: 'promo', template_language: 'en' },
          { id: 13, name: 'Ya enviada', status: 'sent', template_name: 'promo', template_language: 'es' },
        ],
      });

      const uses = (await service.whatsappUses([{ id: 9, name: 'promo', language: 'es' }])).get(9) ?? [];

      expect(uses.map((use) => [use.ref, use.label, use.active])).toEqual([
        ['8', 'Campaña: Con asignación', true],
        ['11', 'Campaña: Vieja', true],
      ]);
    });
  });

  describe('impresión', () => {
    const viewerWith = (permissions: string[]) =>
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ permissions, is_owner: false, is_super_admin: false } as never);
    beforeEach(() => viewerWith([INVOICE_PROFILES_READ]));
    afterEach(() => jest.restoreAllMocks());

    it('r11 H13 · quien no puede listar perfiles de facturación (cajero) ve el uso sin nombre ni id', async () => {
      viewerWith(['store:settings:read', 'invoicing:read']);
      const { service } = build({
        profileVersions: [
          { template_id: 3, profile: { id: 4, name: 'Centro', store_id: 10 } },
          { template_id: 3, profile: { id: 6, name: 'Organización', store_id: null } },
          { template_id: 3, profile: { id: 2, name: 'Sede Norte', store_id: 11 } },
        ],
      });
      const fromCentro = (await service.printTemplateUses(1, [3], 10)).get(3) ?? [];
      expect(fromCentro.map((use) => [use.kind, use.ref, use.label, use.active])).toEqual([
        ['invoice_profile', 'profile-1', 'Un perfil de facturación', true],
        ['invoice_profile', 'profile-2', 'Un perfil de facturación', true],
        ['invoice_profile', 'profile-3', 'Un perfil de facturación de otra tienda de la organización', true],
      ]);
      expect(JSON.stringify(fromCentro)).not.toMatch(/Centro|Organización"|Sede Norte/);
    });

    it('una plantilla de biblioteca está en uso por formatos de cualquier tienda y por perfiles de facturación', async () => {
      const { service, unscoped } = build({
        configs: [
          { template_id: 3, format_type: 'pos_sale_ticket', is_active: true, store: { id: 10, name: 'Centro' } },
          { template_id: 3, format_type: 'pos_sale_ticket', is_active: false, store: { id: 11, name: 'Norte' } },
        ],
        profileVersions: [
          { template_id: 3, profile: { id: 2, name: 'POS' } },
          { template_id: 3, profile: { id: 2, name: 'POS' } },
          { template_id: 4, profile: { id: 5, name: 'Cotizaciones' } },
          // Never asked for: ignored.
          { template_id: 99, profile: { id: 7, name: 'Otro' } },
        ],
      });

      // An organization-level caller sees every store by name.
      const uses = (await service.printTemplateUses(1, [3, 4], null)).get(3) ?? [];

      expect(uses.map((use) => [use.kind, use.ref, use.label, use.active])).toEqual([
        ['print_format', '10:pos_sale_ticket', 'Formato de impresión de la tienda Centro', true],
        ['print_format', '11:pos_sale_ticket', 'Formato de impresión de la tienda Norte', true],
        ['invoice_profile', '2', 'Perfil de facturación: POS', true],
      ]);
      // The organization is the boundary of the unscoped read.
      expect(unscoped.store_print_format_configs.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { organization_id: 1, template_id: { in: [3, 4] } } }),
      );
      // H16 · one query for every template, not one per template.
      expect(unscoped.invoice_profile_versions.findMany).toHaveBeenCalledTimes(1);
      expect(unscoped.invoice_profile_versions.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            profile: { organization_id: 1 },
            OR: [
              { config: { path: ['format', 'template_id'], equals: 3 } },
              { config: { path: ['format', 'template_id'], equals: 4 } },
            ],
          },
        }),
      );
      const other = (await service.printTemplateUses(1, [3, 4], null)).get(4) ?? [];
      expect(other.map((use) => [use.kind, use.ref])).toEqual([['invoice_profile', '5']]);
      // r7 H23: from store 10 the sister store is not named, but still blocks.
      const fromCentro = (await service.printTemplateUses(1, [3, 4], 10)).get(3) ?? [];
      expect(fromCentro.map((use) => [use.ref, use.label, use.active])).toEqual([
        ['10:pos_sale_ticket', 'Formato de impresión de la tienda Centro', true],
        // r9 H9 · nor is its id exposed.
        ['other-store-1', 'Formato de impresión de otra tienda de la organización', true],
        ['2', 'Perfil de facturación: POS', true],
      ]);
    });

    it('r9 H9 · desde una tienda, el perfil de facturación de otra tienda no se nombra ni expone su id', async () => {
      const { service } = build({
        profileVersions: [
          { template_id: 3, profile: { id: 2, name: 'Sede Norte', store_id: 11 } },
          { template_id: 3, profile: { id: 4, name: 'Centro', store_id: 10 } },
          { template_id: 3, profile: { id: 6, name: 'Organización', store_id: null } },
        ],
      });
      const fromCentro = (await service.printTemplateUses(1, [3], 10)).get(3) ?? [];
      expect(fromCentro.map((use) => [use.ref, use.label])).toEqual([
        ['other-store-1', 'Perfil de facturación de otra tienda de la organización'],
        ['4', 'Perfil de facturación: Centro'],
        ['6', 'Perfil de facturación: Organización'],
      ]);
      expect(JSON.stringify(fromCentro)).not.toContain('Sede Norte');
    });

    it('r9 H10 · solo cuenta la versión actual del perfil o una con facturas emitidas', async () => {
      const { service } = build({
        profileVersions: [
          // Old version, nobody issued with it: the profile already moved on.
          { template_id: 3, version: 1, invoices: 0, profile: { id: 2, name: 'POS', current_version: 2 } },
          // Old version with issued invoices: they reprint with it.
          { template_id: 4, version: 1, invoices: 3, profile: { id: 5, name: 'Facturas', current_version: 2 } },
          // Current version.
          { template_id: 8, version: 2, invoices: 0, profile: { id: 7, name: 'Mostrador', current_version: 2 } },
        ],
      });
      const uses = await service.printTemplateUses(1, [3, 4, 8], null);
      expect(uses.get(3)).toBeUndefined();
      expect(uses.get(4)?.map((use) => use.label)).toEqual(['Perfil de facturación: Facturas (facturas emitidas)']);
      expect(uses.get(8)?.map((use) => use.label)).toEqual(['Perfil de facturación: Mostrador']);
    });
  });

  describe('assertNotInUse', () => {
    it('responde 409 TEMPLATE_IN_USE_001 con solo los usos activos', () => {
      const { service } = build({});
      const live = { kind: 'product' as const, ref: '1', label: 'Producto: A', active: true };
      const idle = { kind: 'order_event' as const, ref: 'paid', label: 'Evento', active: false };

      let error: { errorCode?: string; getStatus?: () => number; getResponse?: () => unknown } = {};
      try {
        service.assertNotInUse([live, idle]);
      } catch (e) {
        error = e as typeof error;
      }

      expect(error.errorCode).toBe('TEMPLATE_IN_USE_001');
      expect(error.getStatus?.()).toBe(409);
      expect(JSON.stringify(error.getResponse?.())).toContain('Producto: A');
      expect(JSON.stringify(error.getResponse?.())).not.toContain('Evento');
    });

    it('sin usos activos no bloquea', () => {
      const { service } = build({});
      expect(() => service.assertNotInUse(undefined)).not.toThrow();
      expect(() =>
        service.assertNotInUse([{ kind: 'campaign', ref: '2', label: 'Campaña: vieja', active: false }]),
      ).not.toThrow();
    });
  });
});
