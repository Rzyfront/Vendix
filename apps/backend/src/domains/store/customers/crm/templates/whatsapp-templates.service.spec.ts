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
  header_media: null,
  rejection_reason: null,
  meta_template_id: null,
  submitted_at: null,
  synced_at: null,
  edited_at: null,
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
  const stores = {
    findUnique: jest.fn().mockResolvedValue({
      id: STORE,
      slug: 'tienda',
      organizations: { id: 2, slug: 'org' },
    }),
  };
  const prisma = {
    // r9 H11: the locked write runs on the same client (template row found).
    $queryRaw: jest.fn().mockResolvedValue([{ id: 9 }]),
    $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    crm_message_templates: templates,
    crm_messages: { groupBy: jest.fn().mockResolvedValue([]) },
    withoutScope: () => ({ stores }),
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
    resolveMetaAppId: jest.fn().mockResolvedValue('app-1'),
  };
  const graph = {
    create: jest
      .fn()
      .mockResolvedValue({ id: 'meta-1', status: 'PENDING', category: 'MARKETING' }),
    edit: jest.fn().mockResolvedValue({ id: null, status: null, category: null }),
    list: jest.fn().mockResolvedValue([]),
    uploadMedia: jest.fn().mockResolvedValue('4::handle'),
  };
  const s3 = {
    uploadFile: jest.fn().mockImplementation((_buffer, key) => Promise.resolve(key)),
    getPresignedUrl: jest.fn().mockResolvedValue('https://s3/signed'),
  };
  const s3Path = {
    buildStorePath: (org: { slug: string; id: number }, store: { slug: string; id: number }) =>
      `organizations/${org.slug}-${org.id}/stores/${store.slug}-${store.id}`,
  };
  const versions = {
    record: jest.fn().mockResolvedValue(undefined),
    captureOriginal: jest.fn().mockResolvedValue(undefined),
    forget: jest.fn().mockResolvedValue(undefined),
  };
  const usage = {
    whatsappUses: jest.fn().mockResolvedValue(new Map()),
    assertNotInUse: jest.fn(),
  };
  const eventEmitter = { emit: jest.fn() };
  const service = new WhatsappTemplatesService(
    prisma as never,
    messaging as never,
    graph as unknown as WhatsappTemplatesGraphClient,
    s3 as never,
    s3Path as never,
    versions as never,
    usage as never,
    eventEmitter as never,
  );
  return { service, templates, prisma, graph, messaging, s3, versions, usage, eventEmitter };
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
        // The older `{first_name}` binding is kept as its catalog token.
        variable_bindings: { header: '', body: ['customer.first_name'], buttons: [] },
        components: toWaTemplateComponents(design()),
      });
      expect(result.design.name).toBe('promo_verano');
    });

    // QUI-1199 (H8 · D106): the starting content is version 1 `original`.
    it('H8 · stores the starting content as the original version, and still creates if that fails', async () => {
      const { service, templates, versions } = setup();
      templates.findFirst.mockResolvedValueOnce(null);
      await asStore(() => service.create({ design: design(), variable_bindings: ['{first_name}'] }));
      expect(versions.captureOriginal).toHaveBeenCalledWith(
        'whatsapp',
        expect.any(String),
        expect.objectContaining({ design: expect.objectContaining({ name: 'promo_verano' }) }),
        'Creada',
      );
      expect(versions.record).not.toHaveBeenCalled();

      templates.findFirst.mockResolvedValueOnce(null);
      versions.captureOriginal.mockRejectedValueOnce(new Error('db down'));
      await expect(
        asStore(() => service.create({ design: design(), variable_bindings: ['{first_name}'] })),
      ).resolves.toMatchObject({ name: 'promo_verano' });
    });

    it('saves which business data fills the header, each variable and each button', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValueOnce(null);
      const bindings = { header: 'store.name', body: ['customer.first_name'], buttons: ['', 'promotion.code'] };
      const result = await asStore(() => service.create({ design: design(), variable_bindings: bindings }));
      expect(templates.create.mock.calls[0][0].data.variable_bindings).toEqual(bindings);
      expect(result.variable_bindings).toEqual(bindings);

      const bad = await failure(
        asStore(() =>
          service.create({ design: design(), variable_bindings: { header: 'customer.password', body: [], buttons: [] } }),
        ),
      );
      expect(bad.errorCode).toBe('CRM_WA_TEMPLATE_007');
    });

    it('D91 · restoring bindings saved before the catalog is not rejected; editing them still is', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValue(row({ status: 'DRAFT' }));
      const old = { header: '', body: ['order.order_number'], buttons: [] };

      const rejected = await failure(asStore(() => service.update(1, { design: design(), variable_bindings: old })));
      expect(rejected.errorCode).toBe('CRM_WA_TEMPLATE_007');
      expect(templates.update).not.toHaveBeenCalled();

      await asStore(() =>
        service.update(1, { design: design(), variable_bindings: old }, { source: 'restore', skipVariableValidation: true }),
      );
      expect(templates.update.mock.calls[0][0].data.variable_bindings).toEqual(old);
    });

    it('H18 · captures the original before the first overwrite; a failed capture stops the save', async () => {
      const { service, templates, versions } = setup();
      templates.findFirst.mockResolvedValue(row({ status: 'DRAFT' }));
      await asStore(() => service.update(1, { design: design(), variable_bindings: [] }));
      expect(versions.captureOriginal).toHaveBeenCalledWith('whatsapp', '1', expect.anything());
      expect(versions.captureOriginal.mock.invocationCallOrder[0]).toBeLessThan(
        templates.update.mock.invocationCallOrder[0],
      );

      templates.update.mockClear();
      versions.captureOriginal.mockRejectedValueOnce(new Error('db down'));
      await expect(asStore(() => service.update(1, { design: design(), variable_bindings: [] }))).rejects.toThrow('db down');
      expect(templates.update).not.toHaveBeenCalled();
    });

    it('keeps the file of a media header only when Vendix gave it to this store', async () => {
      const { service, templates } = setup();
      const folder = 'organizations/org-2/stores/tienda-10/whatsapp-templates';
      const media = (key: string) =>
        design({ header: { format: 'IMAGE', media_handle: '4::h', media_key: key, filename: 'promo.png' } });
      templates.findFirst.mockResolvedValueOnce(null);
      await asStore(() => service.create({ design: media(`${folder}/a-promo.png`) }));
      expect(templates.create.mock.calls[0][0].data.header_media).toEqual({
        format: 'IMAGE',
        s3_key: `${folder}/a-promo.png`,
        filename: 'promo.png',
      });

      const foreign = await failure(
        asStore(() => service.create({ design: media('organizations/x-1/stores/y-3/whatsapp-templates/a.png') })),
      );
      expect(foreign.errorCode).toBe('CRM_WA_TEMPLATE_007');
    });

    it('saves an authentication template with Meta\'s one-time-code preset', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValueOnce(null);
      await asStore(() =>
        service.create({
          design: design({
            name: 'codigo_acceso',
            category: 'AUTHENTICATION',
            authentication: { security_recommendation: true, code_expiration_minutes: 10, button_text: 'Copiar código' },
          }),
        }),
      );
      expect(templates.create.mock.calls[0][0].data.components).toEqual([
        { type: 'BODY', add_security_recommendation: true },
        { type: 'FOOTER', code_expiration_minutes: 10 },
        { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', text: 'Copiar código' }] },
      ]);
      const late = await failure(
        asStore(() =>
          service.create({
            design: design({
              name: 'codigo_acceso',
              category: 'AUTHENTICATION',
              authentication: { security_recommendation: false, code_expiration_minutes: 120, button_text: 'Copiar' },
            }),
          }),
        ),
      );
      expect(late.errorCode).toBe('CRM_WA_TEMPLATE_007');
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

    it('QUI-1199: an unknown binding names the variable and where it is', async () => {
      const { service } = setup();
      const error = await failure(
        asStore(() =>
          service.create({ design: design(), variable_bindings: { header: '', body: ['customer.first_name', 'customer.password'], buttons: [] } }),
        ),
      );
      expect(error.errorCode).toBe('CRM_WA_TEMPLATE_007');
      expect(error.getResponse()).toMatchObject({
        message: 'La variable «customer.password» no existe para las plantillas de WhatsApp.',
        details: {
          issues: [
            {
              field: 'variable_bindings.body.1',
              message: 'La variable «customer.password» no existe para las plantillas de WhatsApp.',
            },
          ],
        },
      });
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

  describe('QUI-1199 · E-W4 · tope de variables del cuerpo', () => {
    const body = (n: number) =>
      `Hola ${Array.from({ length: n }, (_, i) => `dato {{${i + 1}}}`).join(', ')} fin.`;
    const save = (n: number) => ({
      design: design({ body: { text: body(n), examples: Array.from({ length: n }, () => 'x') } }),
      variable_bindings: { body: Array.from({ length: n }, () => '') },
    });

    it('guarda un borrador con 10 variables', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValueOnce(null); // no name clash
      await expect(asStore(() => service.create(save(10) as never))).resolves.toBeDefined();
    });

    it('rechaza un borrador con 11 variables con un mensaje claro', async () => {
      const { service, templates } = setup();
      const error = await failure(asStore(() => service.create(save(11) as never)));
      expect(error.message).toBe('El cuerpo admite hasta 10 variables; tiene 11.');
      expect(templates.create).not.toHaveBeenCalled();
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
    it('refuses to edit or submit a synced template with a product carousel', async () => {
      const { service, templates, graph } = setup();
      templates.findFirst.mockResolvedValue(
        row({
          status: 'REJECTED',
          components: [
            { type: 'BODY', text: 'Hola' },
            { type: 'CAROUSEL', cards: [{ components: [{ type: 'HEADER', format: 'PRODUCT' }] }] },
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

  describe('QUI-1132 · P2-3 · carrusel y oferta por tiempo limitado', () => {
    const folder = 'organizations/org-2/stores/tienda-10/whatsapp-templates';
    const card = (n: number, key = `${folder}/c${n}.jpg`) => ({
      header: { format: 'IMAGE' as const, media_handle: `4::c${n}`, media_key: key, filename: `c${n}.jpg` },
      body: { text: `Tarjeta ${n}`, examples: [] },
      buttons: [{ type: 'URL' as const, text: 'Ver', url: 'https://tienda.co' }],
    });
    const carousel = (cards = [card(1), card(2)]) =>
      design({ format: 'CAROUSEL', carousel: { cards } });
    const offer = () =>
      design({
        format: 'LIMITED_TIME_OFFER',
        limited_time_offer: { text: 'Solo hoy', has_expiration: true },
        buttons: [
          { type: 'COPY_CODE', example: 'NAVIDAD20' },
          { type: 'URL', text: 'Comprar', url: 'https://tienda.co' },
        ],
      });

    it('guarda un carrusel con el archivo de cada tarjeta y lo manda a Meta con el handle de cada una', async () => {
      const { service, templates, graph } = setup();
      templates.findFirst.mockResolvedValueOnce(null);
      await asStore(() =>
        service.create({
          design: carousel(),
          variable_bindings: {
            header: '',
            body: ['customer.first_name'],
            buttons: [],
            cards: [
              { body: [], buttons: [] },
              { body: [], buttons: [] },
            ],
          },
        }),
      );
      const data = templates.create.mock.calls[0][0].data;
      expect(data.components).toEqual(toWaTemplateComponents(carousel()));
      expect(data.header_media).toEqual({
        format: 'IMAGE',
        cards: [
          { s3_key: `${folder}/c1.jpg`, filename: 'c1.jpg' },
          { s3_key: `${folder}/c2.jpg`, filename: 'c2.jpg' },
        ],
      });
      expect(data.variable_bindings).toEqual({
        header: '',
        body: ['customer.first_name'],
        buttons: [],
        cards: [
          { body: [], buttons: [] },
          { body: [], buttons: [] },
        ],
      });

      templates.findFirst.mockResolvedValue(
        row({ components: data.components, header_media: data.header_media }),
      );
      await asStore(() => service.submit(1));
      const sent = graph.create.mock.calls[0][1].components;
      expect(sent[1].cards.map((c: any) => c.components[0].example.header_handle[0])).toEqual(['4::c1', '4::c2']);
    });

    it('al leerla devuelve cada tarjeta con su archivo firmado y se puede enviar', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValueOnce(
        row({
          status: 'APPROVED',
          components: toWaTemplateComponents(carousel()),
          header_media: {
            format: 'IMAGE',
            cards: [
              { s3_key: `${folder}/c1.jpg`, filename: 'c1.jpg' },
              { s3_key: `${folder}/c2.jpg`, filename: 'c2.jpg' },
            ],
          },
        }),
      );
      const read = await asStore(() => service.get(1));
      expect(read.editable_in_vendix).toBe(true);
      expect(read.send_blocker).toBeNull();
      expect(read.design.format).toBe('CAROUSEL');
      expect(read.design.carousel?.cards[1].header).toMatchObject({
        media_key: `${folder}/c2.jpg`,
        media_url: 'https://s3/signed',
      });

      templates.findFirst.mockResolvedValueOnce(
        row({
          status: 'APPROVED',
          components: toWaTemplateComponents(carousel()),
          header_media: { format: 'IMAGE', cards: [{ s3_key: `${folder}/c1.jpg`, filename: 'c1.jpg' }, { s3_key: '', filename: null }] },
        }),
      );
      expect((await asStore(() => service.get(1))).send_blocker).toContain('tarjetas del carrusel sin archivo');
    });

    it('rechaza el archivo de una tarjeta que no es de esta tienda', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValueOnce(null);
      const foreign = await failure(
        asStore(() =>
          service.create({ design: carousel([card(1), card(2, 'organizations/x-1/stores/y-3/whatsapp-templates/c.jpg')]) }),
        ),
      );
      expect(foreign.errorCode).toBe('CRM_WA_TEMPLATE_007');
      expect(templates.create).not.toHaveBeenCalled();
    });

    it('un carrusel en una plantilla de utilidad no se guarda ni como borrador', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValueOnce(null);
      const error = await failure(
        asStore(() => service.create({ design: { ...carousel(), category: 'UTILITY' } })),
      );
      expect(error.errorCode).toBe('CRM_WA_TEMPLATE_007');
      expect(error.message).toContain('solo existe en plantillas de marketing');
    });

    it('guarda una oferta con título, cuenta regresiva y las horas de vencimiento', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValueOnce(null);
      await asStore(() =>
        service.create({ design: offer(), variable_bindings: { header: '', body: [], buttons: ['', ''], offer_expiration_hours: 48 } }),
      );
      const data = templates.create.mock.calls[0][0].data;
      expect(data.components).toEqual(toWaTemplateComponents(offer()));
      expect(data.components[0]).toEqual({
        type: 'LIMITED_TIME_OFFER',
        limited_time_offer: { text: 'Solo hoy', has_expiration: true },
      });
      expect(data.variable_bindings.offer_expiration_hours).toBe(48);
    });

    it('rechaza unas horas de vencimiento fuera de 1 a 720', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValueOnce(null);
      const error = await failure(
        asStore(() => service.create({ design: offer(), variable_bindings: { header: '', body: [], buttons: [], offer_expiration_hours: 721 } })),
      );
      expect(error.errorCode).toBe('CRM_WA_TEMPLATE_007');
      expect(error.message).toContain('entre 1 y 720 horas');
      expect(templates.create).not.toHaveBeenCalled();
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

    it('r5 NIT · la primera versión de la copia es su «original», como en correo', async () => {
      const { service, versions } = setup();
      await asStore(() => service.duplicate(1));
      expect(versions.record).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'whatsapp', source: 'original', label: 'Duplicada' }),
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
      // In flight before calling Meta, so the status webhook can find it.
      expect(templates.update.mock.calls[0][0].data).toEqual({ submitted_at: expect.any(Date) });
      expect(templates.update.mock.calls[1][0].data).toMatchObject({
        meta_template_id: 'meta-1',
        rejection_reason: null,
      });
      expect(templates.updateMany).toHaveBeenCalledWith({
        where: { id: 1, status: 'DRAFT' },
        data: { status: 'PENDING' },
      });
    });

    it('never moves back a status Meta\'s webhook already set while Meta answered', async () => {
      const { service, templates } = setup();
      // The webhook approved it first: the conditional write matches no row.
      templates.updateMany.mockResolvedValueOnce({ count: 0 });
      await asStore(() => service.submit(1));
      expect(templates.update.mock.calls[1][0].data).not.toHaveProperty('status');
      expect(templates.updateMany.mock.calls[0][0].where).toEqual({ id: 1, status: 'DRAFT' });
    });

    it('sends the media header with the handle Meta reviews', async () => {
      const { service, templates, graph } = setup();
      const withMedia = design({ header: { format: 'DOCUMENT', media_handle: '4::doc' } });
      templates.findFirst.mockResolvedValue(
        row({
          components: toWaTemplateComponents(withMedia),
          header_media: { format: 'DOCUMENT', s3_key: 'organizations/org-2/stores/tienda-10/whatsapp-templates/f.pdf', filename: 'f.pdf' },
        }),
      );
      await asStore(() => service.submit(1));
      expect(graph.create.mock.calls[0][1].components[0]).toEqual({
        type: 'HEADER',
        format: 'DOCUMENT',
        example: { header_handle: ['4::doc'] },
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
      expect(templates.update.mock.calls[1][0].data).toMatchObject({
        meta_template_id: 'meta-1',
        rejection_reason: null,
      });
      expect(templates.updateMany.mock.calls[0][0]).toEqual({
        where: { id: 1, status: 'REJECTED' },
        data: { status: 'PENDING' },
      });
    });

    it('surfaces the Meta error and saves nothing', async () => {
      const { service, templates, graph } = setup();
      graph.create.mockRejectedValue(new WhatsappGraphError('Contenido no permitido'));
      const error = await failure(asStore(() => service.submit(1)));
      expect(error.errorCode).toBe('CRM_WA_TEMPLATE_006');
      expect(error.message).toBe('Meta rechazó la plantilla: Contenido no permitido');
      // Only the in-flight mark is undone; content and status stay as they were.
      expect(templates.update.mock.calls.map(([call]) => call.data)).toEqual([
        { submitted_at: expect.any(Date) },
        { submitted_at: null },
      ]);
      expect(templates.updateMany).not.toHaveBeenCalled();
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
      expect(result).toEqual({ created: 1, updated: 1, conflicts: 0, disabled: 0 });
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

  describe('QUI-1199 · E-W3 · sync no pisa una edición local sin reenviar', () => {
    const remote = (status: string) => ({
      id: 'm1',
      name: 'promo_verano',
      language: 'es',
      category: 'MARKETING',
      status,
      rejected_reason: 'INVALID_FORMAT',
      components: [{ type: 'BODY', text: 'Texto que Meta rechazó' }],
    });
    const local = (editedAt: string | null, syncedAt: string | null, updatedAt = '2026-12-08T12:00:00Z') => ({
      id: 1,
      name: 'promo_verano',
      language: 'es',
      status: 'REJECTED',
      meta_template_id: 'm1',
      edited_at: editedAt ? new Date(editedAt) : null,
      updated_at: new Date(updatedAt),
      synced_at: syncedAt ? new Date(syncedAt) : null,
      submitted_at: new Date('2026-12-08T08:00:00Z'),
    });

    it('una rechazada editada después del último sync conserva sus componentes y categoría; el estado sí se actualiza', async () => {
      const { service, templates, graph } = setup();
      templates.findMany.mockResolvedValue([local('2026-12-08T10:00:00Z', '2026-12-08T09:00:00Z')]);
      graph.list.mockResolvedValue([remote('PAUSED')]);
      const result = await asStore(() => service.sync());
      expect(result.updated).toBe(1);
      const data = templates.update.mock.calls[0][0].data;
      expect(data).toMatchObject({ status: 'PAUSED', meta_template_id: 'm1' });
      expect(data).not.toHaveProperty('components');
      expect(data).not.toHaveProperty('category');
      // The edit stays newer than the sync, so the next sync keeps it too.
      expect(data).not.toHaveProperty('synced_at');
    });

    it('sin edición local posterior, Meta manda como antes y la marca de edición se reinicia', async () => {
      const { service, templates, graph } = setup();
      templates.findMany.mockResolvedValue([local('2026-12-08T09:00:00Z', '2026-12-08T09:00:00Z')]);
      graph.list.mockResolvedValue([remote('REJECTED')]);
      await asStore(() => service.sync());
      const data = templates.update.mock.calls[0][0].data;
      expect(data.components).toEqual([{ type: 'BODY', text: 'Texto que Meta rechazó' }]);
      expect(data.synced_at).toBeInstanceOf(Date);
    });

    it('D98 · una fila ya sincronizada con updated_at del servidor posterior pero sin edición del editor sigue bajando el contenido', async () => {
      const { service, templates, graph } = setup();
      // A synced REJECTED row: the server bumped `updated_at` after `synced_at`
      // (status-only syncs, activation) but nobody edited it in the editor.
      templates.findMany.mockResolvedValue([
        local(null, '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z'),
        { ...local('2026-12-08T08:30:00Z', '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z'), id: 2, name: 'otra' },
      ]);
      graph.list.mockResolvedValue([remote('REJECTED')]);
      await asStore(() => service.sync());
      const data = templates.update.mock.calls[0][0].data;
      expect(data.components).toEqual([{ type: 'BODY', text: 'Texto que Meta rechazó' }]);
      expect(data.synced_at).toBeInstanceOf(Date);
    });

    it('D98 · el editor marca edited_at al guardar y la sincronización nunca la escribe', async () => {
      const { service, templates, graph } = setup();
      templates.findFirst.mockResolvedValue(row({ status: 'REJECTED', meta_template_id: 'meta-1' }));
      await asStore(() => service.update(1, { design: design(), variable_bindings: [] }));
      expect(templates.update.mock.calls[0][0].data.edited_at).toBeInstanceOf(Date);

      templates.update.mockClear();
      templates.findMany.mockResolvedValue([local('2026-12-08T10:00:00Z', '2026-12-08T09:00:00Z')]);
      graph.list.mockResolvedValue([remote('REJECTED')]);
      await asStore(() => service.sync());
      expect(templates.update.mock.calls[0][0].data).not.toHaveProperty('edited_at');
    });

    it('una enviada desde Vendix y nunca sincronizada usa la fecha de envío como referencia', async () => {
      const { service, templates, graph } = setup();
      templates.findMany.mockResolvedValue([local('2026-12-08T10:00:00Z', null)]);
      graph.list.mockResolvedValue([remote('REJECTED')]);
      await asStore(() => service.sync());
      expect(templates.update.mock.calls[0][0].data).not.toHaveProperty('components');
    });

    it('si Meta ya la aprobó (reenviada desde otro lado), Meta manda aunque haya edición local', async () => {
      const { service, templates, graph } = setup();
      templates.findMany.mockResolvedValue([local('2026-12-08T10:00:00Z', '2026-12-08T09:00:00Z')]);
      graph.list.mockResolvedValue([remote('APPROVED')]);
      await asStore(() => service.sync());
      const data = templates.update.mock.calls[0][0].data;
      expect(data).toMatchObject({ status: 'APPROVED' });
      expect(data.components).toEqual([{ type: 'BODY', text: 'Texto que Meta rechazó' }]);
    });
  });

  describe('sync (local drafts and deleted templates)', () => {
    it('keeps a local draft never sent to Meta that shares its name', async () => {
      const { service, templates, graph } = setup();
      templates.findMany.mockResolvedValue([
        { id: 1, name: 'promo_verano', language: 'es', status: 'DRAFT', meta_template_id: null },
      ]);
      graph.list.mockResolvedValue([
        { id: 'm1', name: 'promo_verano', language: 'es', category: 'MARKETING', status: 'APPROVED', components: [] },
      ]);
      const result = await asStore(() => service.sync());
      expect(result).toEqual({ created: 0, updated: 0, conflicts: 1, disabled: 0 });
      expect(templates.update).not.toHaveBeenCalled();
    });

    it('disables the templates deleted in Meta, so no picker offers them', async () => {
      const { service, templates, graph } = setup();
      templates.findMany.mockResolvedValue([
        { id: 1, name: 'vieja', language: 'es', status: 'APPROVED', meta_template_id: 'gone' },
        { id: 2, name: 'viva', language: 'es', status: 'APPROVED', meta_template_id: 'm2' },
      ]);
      graph.list.mockResolvedValue([
        { id: 'm2', name: 'viva', language: 'es', category: 'MARKETING', status: 'APPROVED', components: [] },
      ]);
      const result = await asStore(() => service.sync());
      expect(result.disabled).toBe(1);
      expect(templates.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [1] } },
        data: { status: 'DISABLED', synced_at: expect.any(Date) },
      });
    });

    it('QUI-1196: approved templates that stop being approved send their flows to «Requiere atención»', async () => {
      const { service, templates, graph, eventEmitter } = setup();
      templates.findMany.mockResolvedValue([
        { id: 1, name: 'vieja', language: 'es', status: 'APPROVED', meta_template_id: 'gone' },
        { id: 2, name: 'pausada', language: 'es', status: 'APPROVED', meta_template_id: 'm2' },
        { id: 3, name: 'sigue', language: 'es', status: 'APPROVED', meta_template_id: 'm3' },
        { id: 4, name: 'rechazada', language: 'es', status: 'REJECTED', meta_template_id: 'm4' },
      ]);
      graph.list.mockResolvedValue([
        { id: 'm2', name: 'pausada', language: 'es', category: 'UTILITY', status: 'PAUSED', components: [] },
        { id: 'm3', name: 'sigue', language: 'es', category: 'UTILITY', status: 'APPROVED', components: [] },
        { id: 'm4', name: 'rechazada', language: 'es', category: 'UTILITY', status: 'REJECTED', components: [] },
      ]);
      await asStore(() => service.sync());
      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit).toHaveBeenCalledWith('notification_flows.whatsapp_degraded', {
        store_id: STORE,
        reason: 'template_not_approved',
        template_ids: [2, 1],
        was_approved: true,
      });
    });

    // QUI-1196 (D70): approved again → the flows come back on their own.
    it('QUI-1196: templates approved again bring their flows back', async () => {
      const { service, templates, graph, eventEmitter } = setup();
      templates.findMany.mockResolvedValue([
        { id: 2, name: 'pausada', language: 'es', status: 'PAUSED', meta_template_id: 'm2' },
        { id: 3, name: 'sigue', language: 'es', status: 'APPROVED', meta_template_id: 'm3' },
      ]);
      graph.list.mockResolvedValue([
        { id: 'm2', name: 'pausada', language: 'es', category: 'UTILITY', status: 'APPROVED', components: [] },
        { id: 'm3', name: 'sigue', language: 'es', category: 'UTILITY', status: 'APPROVED', components: [] },
      ]);
      await asStore(() => service.sync());
      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit).toHaveBeenCalledWith('notification_flows.whatsapp_restored', {
        store_id: STORE,
        reason: 'template_not_approved',
        template_ids: [2],
      });
    });

    it('QUI-1196: a sync without lost approvals announces nothing', async () => {
      const { service, templates, graph, eventEmitter } = setup();
      templates.findMany.mockResolvedValue([
        { id: 3, name: 'sigue', language: 'es', status: 'APPROVED', meta_template_id: 'm3' },
      ]);
      graph.list.mockResolvedValue([
        { id: 'm3', name: 'sigue', language: 'es', category: 'UTILITY', status: 'APPROVED', components: [] },
      ]);
      await asStore(() => service.sync());
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('uploadMedia', () => {
    const file = (over: Record<string, unknown> = {}) => ({
      buffer: Buffer.from('png'),
      mimetype: 'image/png',
      size: 3,
      originalname: 'Promo Navidad.png',
      ...over,
    });

    it('keeps the file in the store folder and uploads it to Meta for review', async () => {
      const { service, graph, s3 } = setup();
      const result = await asStore(() => service.uploadMedia(file(), 'image'));
      const key = s3.uploadFile.mock.calls[0][1] as string;
      expect(key.startsWith('organizations/org-2/stores/tienda-10/whatsapp-templates/')).toBe(true);
      expect(graph.uploadMedia).toHaveBeenCalledWith(
        expect.objectContaining({ waba_id: 'waba-1' }),
        'app-1',
        expect.objectContaining({ mimetype: 'image/png' }),
      );
      expect(result).toMatchObject({ format: 'IMAGE', media_handle: '4::handle', media_key: key, media_url: 'https://s3/signed' });
    });

    it('refuses a file Meta would not accept for that header', async () => {
      const { service, s3 } = setup();
      for (const [over, format] of [
        [{ mimetype: 'image/gif' }, 'IMAGE'],
        [{ size: 6 * 1024 * 1024 }, 'IMAGE'],
        [{}, 'LOCATION'],
      ] as const) {
        const error = await failure(asStore(() => service.uploadMedia(file(over), format)));
        expect(error.errorCode).toBe('CRM_WA_TEMPLATE_007');
      }
      expect(s3.uploadFile).not.toHaveBeenCalled();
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
      expect(result).toEqual({ created: 0, updated: 1, conflicts: 0, disabled: 0 });
      expect(templates.updateMany.mock.calls[0][0]).toMatchObject({
        where: { social_channel_id: 5, name: 'promo', language: 'es' },
        data: { status: 'APPROVED', meta_template_id: 'm3' },
      });
    });
  });

  describe('present', () => {
    it('flags templates Vendix cannot send and the ones the editor cannot hold', async () => {
      const { service, templates } = setup();
      const imageHeader = [
        { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['h'] } },
        { type: 'BODY', text: 'Hola {{1}}' },
      ];
      templates.findFirst.mockResolvedValueOnce(row({ status: 'APPROVED', components: imageHeader }));
      const noFile = await asStore(() => service.get(1));
      expect(noFile.send_blocker).toContain('multimedia');
      expect(noFile.campaign_blocker).toBe(noFile.send_blocker);
      expect(noFile.editable_in_vendix).toBe(true);

      templates.findFirst.mockResolvedValueOnce(
        row({ status: 'APPROVED', components: imageHeader, header_media: { format: 'IMAGE', s3_key: 'k/p.png', filename: 'p.png' } }),
      );
      const withFile = await asStore(() => service.get(1));
      expect(withFile.send_blocker).toBeNull();
      expect(withFile.design.header).toMatchObject({ format: 'IMAGE', media_key: 'k/p.png', media_url: 'https://s3/signed' });

      templates.findFirst.mockResolvedValueOnce(
        row({
          components: [
            { type: 'BODY', text: 'Hola' },
            { type: 'CAROUSEL', cards: [{ components: [{ type: 'HEADER', format: 'PRODUCT' }] }] },
          ],
        }),
      );
      expect((await asStore(() => service.get(1))).editable_in_vendix).toBe(false);

      const plain = await asStore(() => service.get(1));
      expect(plain.send_blocker).toBeNull();
      expect(plain.editable_in_vendix).toBe(true);
    });

    it('reports sent, delivered, read and failed of each template', async () => {
      const { service, prisma } = setup();
      prisma.crm_messages.groupBy.mockResolvedValue([
        { template_name: 'promo_verano', template_language: 'es', status: 'read', _count: { _all: 2 } },
        { template_name: 'promo_verano', template_language: 'es', status: 'delivered', _count: { _all: 3 } },
        { template_name: 'promo_verano', template_language: 'es', status: 'sent', _count: { _all: 1 } },
        { template_name: 'promo_verano', template_language: 'es', status: 'failed', _count: { _all: 4 } },
        { template_name: 'promo_verano', template_language: 'en', status: 'read', _count: { _all: 9 } },
      ]);
      const result = await asStore(() => service.get(1));
      expect(result.metrics).toEqual({ sent: 6, delivered: 5, read: 2, failed: 4 });
    });
  });

  describe('remove', () => {
    it('deletes a never-sent DRAFT', async () => {
      const { service, templates, versions } = setup();
      await asStore(() => service.remove(1));
      expect(templates.delete).toHaveBeenCalledWith({ where: { id: 1 } });
      // r4 H17 · its history goes with it.
      expect(versions.forget).toHaveBeenCalledWith('whatsapp', '1');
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

    // QUI-1199 P5 (D7): a draft a flow or campaign points at is not deleted.
    it('QUI-1199 · refuses to delete a draft a flow or a campaign still uses', async () => {
      const { service, templates, usage } = setup();
      const uses = [{ kind: 'campaign', ref: '4', label: 'Campaña: Verano', active: true }];
      usage.whatsappUses.mockResolvedValue(new Map([[1, uses]]));
      usage.assertNotInUse.mockImplementation(() => {
        throw new Error('TEMPLATE_IN_USE_001');
      });

      await expect(asStore(() => service.remove(1))).rejects.toThrow('TEMPLATE_IN_USE_001');
      expect(usage.whatsappUses).toHaveBeenCalledWith([expect.objectContaining({ id: 1, name: 'promo_verano', language: 'es' })]);
      expect(usage.assertNotInUse).toHaveBeenCalledWith(uses);
      expect(templates.delete).not.toHaveBeenCalled();
    });
  });

  // QUI-1199 P5 (D8) · Como dueño, quiero desactivar una plantilla de WhatsApp
  // (aunque esté aprobada) para que deje de usarse en flujos y campañas sin
  // borrarla ni volver a pasar por Meta.
  describe('QUI-1199 · setActive', () => {
    it.each(['DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED'])(
      'switches a %s template off and on without touching its content',
      async (status) => {
        const { service, templates, graph, versions } = setup();
        templates.findFirst.mockResolvedValue(row({ status, meta_template_id: status === 'DRAFT' ? null : 'm' }));

        const result = await asStore(() => service.setActive(1, false));

        expect(templates.update).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 1 }, data: { is_active: false } }),
        );
        expect(result).toMatchObject({ is_active: false });
        expect(graph.edit).not.toHaveBeenCalled();
        expect(versions.record).not.toHaveBeenCalled();
      },
    );

    it('404 when the template is not of the store', async () => {
      const { service, templates } = setup();
      templates.findFirst.mockResolvedValue(null);
      const error = await failure(asStore(() => service.setActive(1, false)));
      expect(error.errorCode).toBe('CRM_WA_TEMPLATE_001');
      expect(templates.update).not.toHaveBeenCalled();
    });
  });

  // QUI-1199 P5 (D9) · every save is a version; restore sends it back.
  describe('QUI-1199 · versions', () => {
    it('a save records the design before and after', async () => {
      const { service, versions } = setup();
      await asStore(() =>
        service.update(1, { design: design(), variable_bindings: ['{first_name}'] }, { source: 'restore', label: 'Restaurada la versión 1' }),
      );
      expect(versions.record).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'whatsapp',
          ref: '1',
          before: expect.objectContaining({ design: expect.objectContaining({ name: 'promo_verano' }) }),
          after: expect.objectContaining({ design: expect.objectContaining({ name: 'promo_verano' }) }),
          source: 'restore',
          label: 'Restaurada la versión 1',
        }),
      );
    });

    it('the snapshot keeps the stored header file key, never a signed URL', async () => {
      const { service, templates } = setup();
      const key = 'organizations/org-2/stores/tienda-10/whatsapp-templates/a.png';
      templates.findFirst.mockResolvedValue(
        row({
          components: toWaTemplateComponents(design({ header: { format: 'IMAGE' } } as Partial<WaTemplateDesign>)),
          header_media: { format: 'IMAGE', s3_key: key, filename: 'a.png' },
        }),
      );

      const snapshot = await asStore(() => service.snapshot(1));

      expect(snapshot.design.header).toMatchObject({ media_key: key, filename: 'a.png' });
      expect(JSON.stringify(snapshot)).not.toContain('https://');
    });
  });
});
