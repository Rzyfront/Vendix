import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../../common/errors';
import { WhatsappTemplatesService } from './whatsapp-templates.service';
import {
  WhatsappGraphError,
  WhatsappTemplatesGraphClient,
} from './whatsapp-templates-graph.client';
import {
  WaTemplateDesign,
  toWaTemplateComponents,
} from './whatsapp-templates';

const STORE = 10;
const CHANNEL = {
  id: 5,
  store_id: STORE,
  channel_type: 'whatsapp',
  provider: 'meta_cloud',
  phone_number_id: 'pn-1',
  waba_id: 'waba-1',
  access_token_encrypted: 'enc',
};

const design = (over: Partial<WaTemplateDesign> = {}): WaTemplateDesign => ({
  name: 'promo_verano',
  language: 'es',
  category: 'MARKETING',
  header: null,
  body: { text: 'Hola {{1}}, tienes una oferta.', examples: ['Ana'] },
  footer: null,
  buttons: [],
  ...over,
});

const row = (over: Record<string, unknown> = {}) => ({
  id: 1,
  name: 'promo_verano',
  language: 'es',
  category: 'MARKETING',
  status: 'DRAFT',
  components: toWaTemplateComponents(design()),
  variable_bindings: ['{first_name}'],
  rejection_reason: null,
  meta_template_id: null,
  submitted_at: null,
  synced_at: null,
  created_at: new Date(),
  updated_at: new Date(),
  ...over,
});

function setup(options: { channel?: typeof CHANNEL | null } = {}) {
  const templates = {
    findFirst: jest.fn().mockResolvedValue(row()),
    findMany: jest.fn().mockResolvedValue([]),
    create: jest
      .fn()
      .mockImplementation(({ data }) => Promise.resolve(row({ id: 9, ...data }))),
    update: jest
      .fn()
      .mockImplementation(({ data }) => Promise.resolve(row(data))),
    delete: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const prisma = {
    crm_message_templates: templates,
    social_channels: {
      findFirst: jest
        .fn()
        .mockResolvedValue(options.channel === undefined ? CHANNEL : options.channel),
    },
  };
  const messaging = {
    toResolvedChannel: jest.fn().mockResolvedValue({
      id: 5,
      waba_id: 'waba-1',
      access_token: 'token',
      graph_version: 'v23.0',
    }),
  };
  const graph = {
    create: jest
      .fn()
      .mockResolvedValue({ id: 'meta-1', status: 'PENDING', category: 'MARKETING' }),
    edit: jest.fn().mockResolvedValue({ id: null, status: null, category: null }),
    list: jest.fn().mockResolvedValue([]),
  };
  const service = new WhatsappTemplatesService(
    prisma as never,
    messaging as never,
    graph as unknown as WhatsappTemplatesGraphClient,
  );
  return { service, templates, prisma, graph, messaging };
}

const asStore = <T>(fn: () => Promise<T>) =>
  RequestContextService.runIsolated(
    { store_id: STORE, user_id: 3, is_super_admin: false, is_owner: false },
    fn,
  );

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(VendixHttpException);
    return error as VendixHttpException;
  }
  throw new Error('expected a VendixHttpException');
};

describe('WhatsappTemplatesService', () => {
  describe('create', () => {
    it('saves a DRAFT with Meta-format components on the connected channel', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValueOnce(null); // no name clash
      const result = await asStore(() =>
        service.create({ design: design(), variable_bindings: ['{first_name}'] }),
      );
      expect(templates.create.mock.calls[0][0].data).toMatchObject({
        store_id: STORE,
        social_channel_id: 5,
        status: 'DRAFT',
        variable_bindings: ['{first_name}'],
        components: toWaTemplateComponents(design()),
      });
      expect(result.design.name).toBe('promo_verano');
    });

    it('fails with a clear error when no channel is connected', async () => {
      const { service, templates } = setup({ channel: null });
      const error = await failure(
        asStore(() => service.create({ design: design() })),
      );
      expect(error.errorCode).toBe('CRM_WA_TEMPLATE_002');
      expect(error.message).toContain('Conecta el canal de WhatsApp');
      expect(templates.create).not.toHaveBeenCalled();
    });

    it('rejects an invalid name and unknown bindings', async () => {
      const { service } = setup();
      expect(
        (await failure(asStore(() => service.create({ design: design({ name: 'Bad Name' }) })))).errorCode,
      ).toBe('CRM_WA_TEMPLATE_007');
      expect(
        (await failure(asStore(() => service.create({ design: design(), variable_bindings: ['{nope}'] })))).errorCode,
      ).toBe('CRM_WA_TEMPLATE_007');
    });

    it('rejects a duplicated name and language on the channel', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValue({ id: 2 });
      const error = await failure(
        asStore(() => service.create({ design: design() })),
      );
      expect(error.errorCode).toBe('CRM_WA_TEMPLATE_003');
    });
  });

  describe('update', () => {
    it('refuses to edit an APPROVED template', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValue(row({ status: 'APPROVED' }));
      const error = await failure(
        asStore(() => service.update(1, { design: design() })),
      );
      expect(error.errorCode).toBe('CRM_WA_TEMPLATE_004');
      expect(templates.update).not.toHaveBeenCalled();
    });

    it('keeps name and language fixed once the template has a Meta id', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValue(
        row({ status: 'REJECTED', meta_template_id: 'meta-1' }),
      );
      const error = await failure(
        asStore(() => service.update(1, { design: design({ name: 'otro_nombre' }) })),
      );
      expect(error.errorCode).toBe('CRM_WA_TEMPLATE_007');
    });
  });

  describe('unsupported Meta formats', () => {
    it('refuses to edit or submit a synced template with an image header', async () => {
      const { service, templates, graph } = setup();
      templates.findFirst.mockResolvedValue(
        row({
          status: 'REJECTED',
          components: [
            { type: 'HEADER', format: 'IMAGE' },
            { type: 'BODY', text: 'Hola' },
          ],
        }),
      );
      const onUpdate = await failure(
        asStore(() => service.update(1, { design: design(), variable_bindings: [] })),
      );
      expect(onUpdate.getStatus()).toBe(409);
      const onSubmit = await failure(asStore(() => service.submit(1)));
      expect(onSubmit.message).toContain('Edítala en Meta');
      expect(templates.update).not.toHaveBeenCalled();
      expect(graph.edit).not.toHaveBeenCalled();
    });
  });

  describe('duplicate', () => {
    it('names the copy _copia, then _copia_2', async () => {
      const { service, templates } = setup();
      templates.findMany.mockResolvedValue([
        { name: 'promo_verano' },
        { name: 'promo_verano_copia' },
      ]);
      await asStore(() => service.duplicate(1));
      expect(templates.create.mock.calls[0][0].data).toMatchObject({
        name: 'promo_verano_copia_2',
        status: 'DRAFT',
        variable_bindings: ['{first_name}'],
      });
      expect(templates.create.mock.calls[0][0].data).not.toHaveProperty(
        'meta_template_id',
      );
    });

    it('uses _copia when free', async () => {
      const { service, templates } = setup();
      await asStore(() => service.duplicate(1));
      expect(templates.create.mock.calls[0][0].data.name).toBe(
        'promo_verano_copia',
      );
    });
  });

  describe('submit', () => {
    it('returns 400 with the issues and never calls Meta when the design is invalid', async () => {
      const { service, templates, graph } = setup();
      templates.findFirst.mockResolvedValue(
        row({ components: toWaTemplateComponents(design({ body: { text: '', examples: [] } })) }),
      );
      const error = await failure(asStore(() => service.submit(1)));
      expect(error.errorCode).toBe('CRM_WA_TEMPLATE_005');
      expect(error.getStatus()).toBe(400);
      expect((error.getResponse() as any).details.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ field: 'body.text' })]),
      );
      expect(graph.create).not.toHaveBeenCalled();
      expect(graph.edit).not.toHaveBeenCalled();
    });

    it('creates the template in Meta and stores id, PENDING and submitted_at', async () => {
      const { service, templates, graph } = setup();
      await asStore(() => service.submit(1));
      expect(graph.create).toHaveBeenCalledWith(
        { waba_id: 'waba-1', access_token: 'token', graph_version: 'v23.0', channel_id: 5 },
        {
          name: 'promo_verano',
          language: 'es',
          category: 'MARKETING',
          components: toWaTemplateComponents(design()),
        },
      );
      expect(templates.update.mock.calls[0][0].data).toMatchObject({
        meta_template_id: 'meta-1',
        status: 'PENDING',
        rejection_reason: null,
        submitted_at: expect.any(Date),
      });
    });

    it('edits through the Meta id when a rejected template is resubmitted', async () => {
      const { service, templates, graph } = setup();
      templates.findFirst.mockResolvedValue(
        row({ status: 'REJECTED', meta_template_id: 'meta-1', rejection_reason: 'x' }),
      );
      await asStore(() => service.submit(1));
      expect(graph.create).not.toHaveBeenCalled();
      expect(graph.edit).toHaveBeenCalledWith(
        expect.anything(),
        'meta-1',
        { category: 'MARKETING', components: toWaTemplateComponents(design()) },
      );
      expect(templates.update.mock.calls[0][0].data).toMatchObject({
        meta_template_id: 'meta-1',
        status: 'PENDING',
        rejection_reason: null,
      });
    });

    it('surfaces the Meta error and saves nothing', async () => {
      const { service, templates, graph } = setup();
      graph.create.mockRejectedValue(new WhatsappGraphError('Contenido no permitido'));
      const error = await failure(asStore(() => service.submit(1)));
      expect(error.errorCode).toBe('CRM_WA_TEMPLATE_006');
      expect(error.message).toBe('Meta rechazó la plantilla: Contenido no permitido');
      expect(templates.update).not.toHaveBeenCalled();
    });
  });

  describe('sync', () => {
    it('creates missing templates and updates existing ones without touching bindings', async () => {
      const { service, templates, graph } = setup();
      templates.findMany.mockResolvedValue([
        { id: 1, name: 'promo_verano', language: 'es' },
      ]);
      graph.list.mockResolvedValue([
        {
          id: 'm1',
          name: 'promo_verano',
          language: 'es',
          category: 'MARKETING',
          status: 'REJECTED',
          rejected_reason: 'INVALID_FORMAT',
          components: [{ type: 'BODY', text: 'Hola' }],
        },
        {
          id: 'm2',
          name: 'nueva',
          language: 'es',
          category: 'UTILITY',
          status: 'APPROVED',
          rejected_reason: 'NONE',
          components: [{ type: 'BODY', text: 'Hola' }],
        },
      ]);
      const result = await asStore(() => service.sync());
      expect(result).toEqual({ created: 1, updated: 1 });
      const updateData = templates.update.mock.calls[0][0].data;
      expect(updateData).toMatchObject({
        meta_template_id: 'm1',
        status: 'REJECTED',
        rejection_reason: 'INVALID_FORMAT',
      });
      expect(updateData).not.toHaveProperty('variable_bindings');
      expect(templates.create.mock.calls[0][0].data).toMatchObject({
        name: 'nueva',
        status: 'APPROVED',
        rejection_reason: null,
        variable_bindings: [],
        social_channel_id: 5,
      });
    });
  });

  describe('sync (concurrency)', () => {
    it('updates instead of failing when a parallel sync created the row first (P2002)', async () => {
      const { service, templates, graph } = setup();
      graph.list.mockResolvedValue([
        { id: 'm3', name: 'promo', language: 'es', category: 'MARKETING', status: 'APPROVED', components: [] },
      ]);
      templates.create.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
      const result = await asStore(() => service.sync());
      expect(result).toEqual({ created: 0, updated: 1 });
      expect(templates.updateMany.mock.calls[0][0]).toMatchObject({
        where: { social_channel_id: 5, name: 'promo', language: 'es' },
        data: { status: 'APPROVED', meta_template_id: 'm3' },
      });
    });
  });

  describe('present', () => {
    it('flags templates campaigns cannot send and the ones the editor cannot hold', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValueOnce(
        row({
          status: 'APPROVED',
          components: [
            { type: 'HEADER', format: 'IMAGE' },
            { type: 'BODY', text: 'Hola {{1}}' },
          ],
        }),
      );
      const media = await asStore(() => service.get(1));
      expect(media.campaign_blocker).toContain('multimedia');
      expect(media.editable_in_vendix).toBe(false);

      const plain = await asStore(() => service.get(1));
      expect(plain.campaign_blocker).toBeNull();
      expect(plain.editable_in_vendix).toBe(true);
    });
  });

  describe('remove', () => {
    it('deletes a never-sent DRAFT', async () => {
      const { service, templates } = setup();
      await asStore(() => service.remove(1));
      expect(templates.delete).toHaveBeenCalledWith({ where: { id: 1 } });
    });

    it.each([
      ['an APPROVED template', { status: 'APPROVED', meta_template_id: 'm' }],
      ['a draft already sent to Meta', { status: 'DRAFT', meta_template_id: 'm' }],
    ])('refuses to delete %s', async (_label, over) => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValue(row(over));
      const error = await failure(asStore(() => service.remove(1)));
      expect(error.errorCode).toBe('CRM_WA_TEMPLATE_004');
      expect(templates.delete).not.toHaveBeenCalled();
    });
  });
});
