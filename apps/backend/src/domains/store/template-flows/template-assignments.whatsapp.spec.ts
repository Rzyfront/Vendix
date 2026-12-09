import { TemplateAssignmentsService, isValidScopeRef } from './template-assignments.service';
import { toWaTemplateComponents } from '../customers/crm/templates/whatsapp-templates';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * QUI-1132 · WhatsApp assignments of the shared templates contract: a
 * carousel resolves for every flow (campaign, product, order event, workflow
 * node) when each card keeps its file in Vendix, the same rule the sender and
 * the template list use.
 */
const STORE_ID = 5;
const folder = 'organizations/1/stores/5/whatsapp-templates';

const card = (n: number) => ({
  header: { format: 'IMAGE' as const, media_handle: `h${n}` },
  body: { text: `Hola {{1}}, mira la tarjeta ${n}`, examples: ['Ana'] },
  buttons: [{ type: 'QUICK_REPLY' as const, text: 'Lo quiero' }],
});

const carousel = toWaTemplateComponents({
  name: 'catalogo',
  language: 'es',
  category: 'MARKETING',
  header: null,
  body: { text: 'Novedades de {{1}} para ti', examples: ['Tienda'] },
  footer: null,
  buttons: [],
  format: 'CAROUSEL',
  carousel: { cards: [card(1), card(2)] },
});

const carouselRow = (keys: string[]) => ({
  status: 'APPROVED',
  components: carousel,
  header_media: { format: 'IMAGE', cards: keys.map((key) => ({ s3_key: key, filename: null })) },
});

const assignment = (over: Record<string, unknown> = {}) => ({
  id: 1,
  store_id: STORE_ID,
  scope: 'campaign',
  scope_ref: '12',
  channel: 'whatsapp',
  template_id: 9,
  enabled: true,
  ...over,
});

function setup(template: Record<string, unknown> | null, rows = [assignment()]) {
  const globalPrisma = {
    template_assignments: {
      findFirst: jest.fn().mockResolvedValue(rows[0] ?? null),
      findMany: jest.fn().mockResolvedValue(rows),
    },
    crm_message_templates: { findFirst: jest.fn().mockResolvedValue(template) },
    email_templates: { findFirst: jest.fn() },
  };
  const prisma = {
    // r9 H11: the locked write runs on the same client (template row found).
    $queryRaw: jest.fn().mockResolvedValue([{ id: 9 }]),
    $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    template_assignments: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn(),
      update: jest.fn().mockResolvedValue(assignment()),
    },
    crm_message_templates: { findFirst: jest.fn() },
  };
  const service = new TemplateAssignmentsService(prisma as never, globalPrisma as never);
  return { service, prisma, globalPrisma };
}

describe('QUI-1132 · TemplateAssignmentsService con plantillas de WhatsApp', () => {
  describe('P1-1 · un carrusel sale por cualquier asignación', () => {
    const scopes = [
      ['campaign', '12'],
      ['product', '40'],
      ['order_event', 'paid'],
      ['workflow_node', '31:n_ab12'],
    ] as const;

    it.each(scopes)('resolve devuelve la asignación de %s cuando cada tarjeta tiene su archivo', async (scope, ref) => {
      const { service } = setup(carouselRow([`${folder}/c1.jpg`, `${folder}/c2.jpg`]), [
        assignment({ scope, scope_ref: ref }),
      ]);
      expect(await service.resolve(STORE_ID, scope, ref, 'whatsapp')).toMatchObject({ template_id: 9 });
    });

    it('resolveAll (producto y eventos de la orden) incluye el carrusel', async () => {
      const { service } = setup(carouselRow([`${folder}/c1.jpg`, `${folder}/c2.jpg`]), [
        assignment({ scope: 'order_event', scope_ref: 'paid' }),
      ]);
      expect(await service.resolveAll(STORE_ID, 'order_event', 'paid')).toHaveLength(1);
    });

    it('no resuelve un carrusel con una tarjeta sin archivo', async () => {
      const { service } = setup(carouselRow([`${folder}/c1.jpg`, '']));
      expect(await service.resolve(STORE_ID, 'campaign', '12', 'whatsapp')).toBeNull();
      expect(await service.resolveAll(STORE_ID, 'campaign', '12')).toEqual([]);
    });

    it('no resuelve una plantilla que no está aprobada', async () => {
      const { service } = setup({ ...carouselRow([`${folder}/c1.jpg`, `${folder}/c2.jpg`]), status: 'PENDING' });
      expect(await service.resolve(STORE_ID, 'campaign', '12', 'whatsapp')).toBeNull();
    });
  });

  describe('P2-3 · identidad del nodo de Flujos igual a QUI-1131', () => {
    it('acepta <definition_id>:<node_key> y rechaza otros formatos', () => {
      expect(isValidScopeRef('workflow_node', '31:n_0123456789abcdef')).toBe(true);
      expect(isValidScopeRef('workflow_node', '9f1c2d3e-0000-4000-8000-000000000000')).toBe(false);
      expect(isValidScopeRef('workflow_node', 'n_ab12')).toBe(false);
      expect(isValidScopeRef('campaign', '12')).toBe(true);
      expect(isValidScopeRef('product', 'abc')).toBe(false);
      expect(isValidScopeRef('order_event', 'paid')).toBe(true);
      expect(isValidScopeRef('order_event', 'otro')).toBe(false);
    });

    it('upsert rechaza un scope_ref inválido sin escribir', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: STORE_ID } as never);
      const { service, prisma } = setup(carouselRow([]));
      await expect(
        service.upsert({ scope: 'workflow_node', scope_ref: 'uuid-sin-definicion', channel: 'whatsapp', template_id: 9 }),
      ).rejects.toMatchObject({ errorCode: expect.any(String) });
      expect(prisma.template_assignments.create).not.toHaveBeenCalled();
    });

    it('dos guardados a la vez (P2002) actualizan la fila ganadora en vez de responder 500', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: STORE_ID } as never);
      const { service, prisma, globalPrisma } = setup(carouselRow([]));
      globalPrisma.crm_message_templates.findFirst.mockResolvedValue({ status: 'APPROVED', components: [], header_media: null });
      prisma.template_assignments.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(assignment({ id: 77, scope: 'workflow_node', scope_ref: '31:n_ab12' }));
      prisma.template_assignments.create.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
      await service.upsert({ scope: 'workflow_node', scope_ref: '31:n_ab12', channel: 'whatsapp', template_id: 9, enabled: true });
      expect(prisma.template_assignments.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 77, store_id: STORE_ID }, data: expect.objectContaining({ template_id: 9, enabled: true }) }),
      );
    });
  });
});
