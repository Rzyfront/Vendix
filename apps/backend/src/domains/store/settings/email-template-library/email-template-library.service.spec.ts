// The real EmailService loads the SES/SMTP providers (nodemailer); the spec
// only needs the injection token.
jest.mock('../../../../email/email.service', () => ({ EmailService: class {} }));

import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { withEmailPreheader } from '../../../../email/services/email-preheader';
import {
  EmailTemplateLibraryService,
  imageSourcesToKeys,
  ownKeyPattern,
  sanitizeEmailHtml,
} from './email-template-library.service';

const KEY = 'organizations/demo-1/stores/tienda-2/marketing/email-templates/1-banner.png';
const SIGNED = `https://vendix-bucket.s3.us-east-1.amazonaws.com/${KEY}?X-Amz-Signature=abc&amp;X-Amz-Expires=86400`;

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    store_id: 2,
    kind: 'library',
    event_type: 'library_abc',
    name: 'Navidad',
    subject: 'Hola {{customer.first_name}}',
    body_html: `<img src="${KEY}"><p>{{promotion.code}}</p>`,
    body_text: null,
    variables: ['customer.first_name', 'promotion.code'],
    is_active: true,
    created_at: new Date('2026-12-01T00:00:00Z'),
    updated_at: new Date('2026-12-02T00:00:00Z'),
    ...overrides,
  };
}

describe('EmailTemplateLibraryService (QUI-1131)', () => {
  let prisma: {
    email_templates: Record<string, jest.Mock>;
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let s3: { signUrl: jest.Mock; getBucketName: jest.Mock };
  let service: EmailTemplateLibraryService;
  let tokens: { resolve: jest.Mock; assertOrderOfStore: jest.Mock };
  let assets: { publishImageKeys: jest.Mock };
  let email: { sendEmail: jest.Mock };
  let globalPrisma: { users: { findFirst: jest.Mock } };
  let versions: { record: jest.Mock; captureOriginal: jest.Mock; forget: jest.Mock };
  let usage: { emailUses: jest.Mock; assertNotInUse: jest.Mock };

  beforeEach(() => {
    prisma = {
      // r9 H11: the locked write runs on the same client (template row found).
      $queryRaw: jest.fn().mockResolvedValue([{ id: 9 }]),
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
      email_templates: {
        findMany: jest.fn().mockResolvedValue([makeRow()]),
        findFirst: jest.fn().mockResolvedValue(makeRow()),
        create: jest.fn(async ({ data }) => makeRow({ ...data, id: 8 })),
        update: jest.fn(async ({ data }) => makeRow(data)),
        delete: jest.fn().mockResolvedValue(makeRow()),
      },
    };
    s3 = {
      signUrl: jest.fn(async (key: string) => `https://signed/${key}`),
      getBucketName: jest.fn().mockReturnValue('vendix-bucket'),
    };
    tokens = {
      resolve: jest.fn().mockResolvedValue({}),
      assertOrderOfStore: jest.fn().mockResolvedValue(undefined),
    };
    assets = { publishImageKeys: jest.fn((html: string) => html) };
    email = { sendEmail: jest.fn().mockResolvedValue({ success: true }) };
    globalPrisma = {
      users: { findFirst: jest.fn().mockResolvedValue({ email: 'yo@tienda.co' }) },
    };
    versions = {
      record: jest.fn().mockResolvedValue(undefined),
      captureOriginal: jest.fn().mockResolvedValue(undefined),
      forget: jest.fn().mockResolvedValue(undefined),
    };
    usage = {
      emailUses: jest.fn().mockResolvedValue(new Map()),
      assertNotInUse: jest.fn(),
    };
    service = new EmailTemplateLibraryService(
      prisma as never,
      s3 as never,
      tokens as never,
      assets as never,
      email as never,
      globalPrisma as never,
      versions as never,
      usage as never,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({
        store_id: 2,
        organization_id: 1,
        user_id: 5,
        permissions: ['store:customers:read', 'store:orders:read'],
      } as never);
  });

  afterEach(() => jest.restoreAllMocks());

  it('creates a library template with its own key, the variables it uses and stable image keys', async () => {
    const result = await service.create({
      name: ' Promo ',
      subject: 'Hola {{customer.first_name}}',
      body_html: `<img src="${SIGNED}"><a href="#" onclick="x()">{{order.total}}</a><script>alert(1)</script>`,
    });

    const data = prisma.email_templates.create.mock.calls[0][0].data;
    expect(data.store_id).toBe(2);
    expect(data.kind).toBe('library');
    expect(data.event_type).toMatch(/^library_[0-9a-f]{16}$/);
    expect(data.name).toBe('Promo');
    expect(data.body_html).toBe(`<img src="${KEY}"><a href="#">{{order.total}}</a>`);
    expect(data.variables).toEqual(['customer.first_name', 'order.total']);
    // The editor receives a fresh signed URL, never the bare key.
    expect(result.body_html).toContain(`src="https://signed/${KEY}"`);
  });

  it('lists only library templates, filtered by name or subject', async () => {
    await service.findAll({ search: 'navi' });
    const where = prisma.email_templates.findMany.mock.calls[0][0].where;
    expect(where.kind).toBe('library');
    expect(where.OR).toEqual([
      { name: { contains: 'navi', mode: 'insensitive' } },
      { subject: { contains: 'navi', mode: 'insensitive' } },
    ]);
  });

  describe('QUI-1199 · E-C1 · variables validadas con el catálogo único', () => {
    it('crear con una variable mal escrita responde 422 con su campo y no guarda', async () => {
      await expect(
        service.create({ name: 'Promo', subject: 'Hola {{customer.nombre}}', body_html: '<p>{{order.total}}</p>' }),
      ).rejects.toMatchObject({
        errorCode: 'TEMPLATE_VARIABLE_INVALID_001',
        response: {
          message: 'La variable «customer.nombre» no existe para las plantillas de correo.',
          details: { issues: [expect.objectContaining({ field: 'subject', key: 'customer.nombre', index: 5 })] },
        },
      });
      expect(prisma.email_templates.create).not.toHaveBeenCalled();
    });

    it('editar el contenido revisa asunto, HTML y texto plano juntos', async () => {
      await expect(
        service.update(7, { body_text: 'Gracias {{cliente.nombre}}', body_html: '<p>{{promo.code}}</p>' }),
      ).rejects.toMatchObject({
        errorCode: 'TEMPLATE_VARIABLE_INVALID_001',
        response: {
          message: 'Hay 2 variables que no existen: promo.code, cliente.nombre. Corrígelas antes de guardar.',
        },
      });
      expect(prisma.email_templates.update).not.toHaveBeenCalled();
    });

    it('activar, desactivar o renombrar no depende de las variables ya guardadas (D11)', async () => {
      prisma.email_templates.findFirst.mockResolvedValue(makeRow({ body_html: '<p>{{customer_name}}</p>' }));
      await service.update(7, { is_active: false, name: 'Otra' });
      expect(prisma.email_templates.update).toHaveBeenCalled();
    });

    it('D91 · restaurar escribe de vuelta una variable fuera del catálogo; editar la sigue rechazando', async () => {
      const saved = { body_html: '<p>{{order.order_number}}</p>', subject: 'Pedido {{order.order_number}}' };
      await expect(service.update(7, saved)).rejects.toMatchObject({ errorCode: 'TEMPLATE_VARIABLE_INVALID_001' });
      expect(prisma.email_templates.update).not.toHaveBeenCalled();

      await service.update(7, saved, { source: 'restore', skipVariableValidation: true });
      expect(prisma.email_templates.update).toHaveBeenCalledTimes(1);
      expect(prisma.email_templates.update.mock.calls[0][0].data.body_html).toContain('{{order.order_number}}');
    });

    it('H18 · la «Original» se guarda antes de pisar el contenido, y si no se puede el guardado no ocurre', async () => {
      await service.update(7, { subject: 'Nuevo asunto' });
      expect(versions.captureOriginal).toHaveBeenCalledWith('email', '7', expect.objectContaining({ subject: expect.any(String) }));
      expect(versions.captureOriginal.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.email_templates.update.mock.invocationCallOrder[0],
      );

      prisma.email_templates.update.mockClear();
      versions.captureOriginal.mockRejectedValueOnce(new Error('db down'));
      await expect(service.update(7, { subject: 'Otro' })).rejects.toThrow('db down');
      expect(prisma.email_templates.update).not.toHaveBeenCalled();
    });

    it('r4 H10 · activar o desactivar no escribe la «Original»: el interruptor no depende de guardar una versión', async () => {
      versions.captureOriginal.mockRejectedValue(new Error('lock_timeout'));

      await service.update(7, { is_active: false });

      expect(versions.captureOriginal).not.toHaveBeenCalled();
      expect(prisma.email_templates.update).toHaveBeenCalledTimes(1);
    });

    it('acepta variables del catálogo con texto alternativo', async () => {
      await service.create({
        name: 'Promo',
        subject: 'Hola {{customer.first_name|amigo}}',
        body_html: '<p>{{promotion.code}}</p>',
        body_text: '{{store.name}}',
      });
      expect(prisma.email_templates.create).toHaveBeenCalled();
    });
  });

  describe('QUI-1199 · E-C2 · activar/desactivar con aviso de usos', () => {
    it('el listado cuenta solo usos vivos: una campaña ya enviada no cuenta (H15)', async () => {
      prisma.email_templates.findMany.mockResolvedValue([makeRow({ id: 7 }), makeRow({ id: 8 })]);
      usage.emailUses.mockResolvedValue(
        new Map([
          [
            7,
            [
              { kind: 'workflow_node', ref: '1:a', label: 'a', active: true },
              { kind: 'order_event', ref: 'paid', label: 'b', active: true },
              { kind: 'campaign', ref: '3', label: 'c', active: false },
            ],
          ],
          [8, [{ kind: 'campaign', ref: '4', label: 'd', active: false }]],
        ]),
      );
      const rows = await service.findAll({});
      expect(usage.emailUses).toHaveBeenCalledWith([7, 8]);
      expect(rows.map((row) => [row.id, row.active_uses])).toEqual([
        [7, 2],
        [8, 0],
      ]);
    });

    it('desactivar guarda is_active y responde con los usos vivos que dejarán de enviar la plantilla', async () => {
      usage.emailUses.mockResolvedValue(
        new Map([[7, [{ kind: 'order_event', ref: 'paid', label: 'b', active: true }]]]),
      );
      const result = await service.update(7, { is_active: false });
      expect(prisma.email_templates.update.mock.calls[0][0].data.is_active).toBe(false);
      expect(result).toMatchObject({ is_active: false, active_uses: 1 });
    });

    it('sin plantillas no consulta asignaciones', async () => {
      prisma.email_templates.findMany.mockResolvedValue([]);
      await expect(service.findAll({})).resolves.toEqual([]);
      expect(usage.emailUses).not.toHaveBeenCalled();
    });
  });

  it('answers not found for an event override or another store template', async () => {
    prisma.email_templates.findFirst.mockResolvedValue(null);
    await expect(service.findOne(99)).rejects.toMatchObject({
      errorCode: 'EMAIL_TEMPLATE_NOT_FOUND',
    });
    expect(prisma.email_templates.findFirst).toHaveBeenCalledWith({
      where: { id: 99, kind: 'library' },
    });
  });

  it('duplicates a template as a new library row named "(copia)"', async () => {
    await service.duplicate(7);
    const data = prisma.email_templates.create.mock.calls[0][0].data;
    expect(data.name).toBe('Navidad (copia)');
    expect(data.event_type).not.toBe('library_abc');
    expect(data.body_html).toBe(makeRow().body_html);
  });

  it('recomputes the variables when the body changes', async () => {
    await service.update(7, { body_html: '<p>{{store.name}}</p>' });
    const data = prisma.email_templates.update.mock.calls[0][0].data;
    expect(data.variables).toEqual(['customer.first_name', 'store.name']);
  });

  it('previews the draft with sample data and signed images', async () => {
    const result = await service.preview({
      subject: 'Hola {{customer.first_name}}',
      body_html: `<img src="${KEY}"><p>{{promotion.code}} {{unknown.var}}</p>`,
    });
    expect(result.subject).toBe('Hola María');
    expect(result.body_html).toBe(
      `<img src="https://signed/${KEY}"><p>NAVIDAD20 </p>`,
    );
  });

  describe('visual design (design_json)', () => {
    const MJML_SIGNED = `<mjml><mj-body><mj-section><mj-column><mj-image src="${SIGNED}" /></mj-column></mj-section></mj-body></mjml>`;
    const MJML_KEY = MJML_SIGNED.replace(SIGNED, KEY);

    it('saves the MJML with image keys and returns it signed', async () => {
      const result = await service.create({
        name: 'D',
        subject: 's',
        body_html: '<p>x</p>',
        design_json: { mjml: MJML_SIGNED, project: { pages: [] } },
      });
      const data = prisma.email_templates.create.mock.calls[0][0].data;
      expect(data.design_json).toEqual({ mjml: MJML_KEY });
      prisma.email_templates.findFirst.mockResolvedValue(
        makeRow({ design_json: { mjml: MJML_KEY } }),
      );
      const detail = await service.findOne(7);
      expect(detail.design_json?.mjml).toContain(`src="https://signed/${KEY}"`);
      expect(detail.has_design).toBe(true);
      expect(result.design_json).toEqual({ mjml: expect.any(String) });
    });

    it('updates the design and rejects invalid ones', async () => {
      await service.update(7, { design_json: { mjml: MJML_SIGNED } });
      expect(prisma.email_templates.update.mock.calls[0][0].data.design_json).toEqual({
        mjml: MJML_KEY,
      });
      for (const bad of [
        { mjml: 3 },
        {},
        { mjml: 'x'.repeat(500_001) },
        [] as never,
      ]) {
        await expect(
          service.update(7, { design_json: bad as never }),
        ).rejects.toMatchObject({ errorCode: 'EMAIL_TEMPLATE_DESIGN_INVALID' });
      }
    });

    it('design_json null quita el diseño visual guardado (restaurar una versión sin MJML) y conserva la prevista', async () => {
      prisma.email_templates.findFirst.mockResolvedValue(
        makeRow({ design_json: { mjml: MJML_KEY, preheader: 'Solo hoy' } }),
      );
      await service.update(7, { design_json: null, body_html: '<p>x</p>' }, { skipVariableValidation: true });
      expect(prisma.email_templates.update.mock.calls[0][0].data.design_json).toEqual({ preheader: 'Solo hoy' });

      prisma.email_templates.findFirst.mockResolvedValue(makeRow({ design_json: { mjml: MJML_KEY } }));
      await service.update(7, { design_json: null, body_html: '<p>x</p>' });
      expect(prisma.email_templates.update.mock.calls[1][0].data.design_json).toBe(Prisma.JsonNull);
    });

    it('returns no design for templates created with HTML', async () => {
      const detail = await service.findOne(7);
      expect(detail.design_json).toBeNull();
      expect(detail.has_design).toBe(false);
    });

    it('copies the design when duplicating', async () => {
      prisma.email_templates.findFirst.mockResolvedValue(
        makeRow({ design_json: { mjml: MJML_KEY } }),
      );
      await service.duplicate(7);
      expect(prisma.email_templates.create.mock.calls[0][0].data.design_json).toEqual({
        mjml: MJML_KEY,
      });
    });
  });

  describe('QUI-1199 · prevista del asunto (preheader)', () => {
    const DOC = '<html><body style="margin:0"><p>{{promotion.code}}</p></body></html>';

    it('al crear, la guarda en design_json y la escribe oculta justo después de <body>', async () => {
      await service.create({
        name: 'Promo',
        subject: 'Hola',
        body_html: DOC,
        preheader: '  Solo hoy, {{customer.first_name}}  ',
      });
      const data = prisma.email_templates.create.mock.calls[0][0].data;
      expect(data.design_json).toEqual({ preheader: 'Solo hoy, {{customer.first_name}}' });
      expect(data.body_html).toMatch(
        /^<html><body style="margin:0"><!--vendix-preheader--><div class="vendix-preheader" style="display:none;[^"]*mso-hide:all;">Solo hoy, \{\{customer\.first_name\}\}<\/div><!--\/vendix-preheader--><p>/,
      );
      // Its variables count as used by the template.
      expect(data.variables).toEqual(['customer.first_name', 'promotion.code']);
    });

    it('el detalle la devuelve aparte y el HTML del editor no la incluye', async () => {
      prisma.email_templates.findFirst.mockResolvedValue(
        makeRow({
          body_html: withEmailPreheader('<p>x</p>', 'Solo hoy'),
          design_json: { mjml: '<mjml/>', preheader: 'Solo hoy' },
        }),
      );
      const detail = await service.findOne(7);
      expect(detail.preheader).toBe('Solo hoy');
      expect(detail.body_html).toBe('<p>x</p>');
      expect(detail.design_json).toEqual({ mjml: '<mjml/>' });
      expect(detail.has_design).toBe(true);
    });

    it('una plantilla sin prevista no cambia ni un byte al guardar, activar o renombrar', async () => {
      const current = makeRow();
      for (const dto of [{ is_active: false }, { name: 'Otra' }, { subject: 'Nuevo' }]) {
        prisma.email_templates.update.mockClear();
        await service.update(7, dto);
        const data = prisma.email_templates.update.mock.calls[0][0].data;
        expect(data.body_html).toBe(current.body_html);
        expect(data).not.toHaveProperty('design_json');
      }
      prisma.email_templates.update.mockClear();
      await service.update(7, { body_html: '<p>{{store.name}}</p>' });
      const data = prisma.email_templates.update.mock.calls[0][0].data;
      expect(data.body_html).toBe('<p>{{store.name}}</p>');
      expect(data).not.toHaveProperty('design_json');
      expect(withEmailPreheader(current.body_html, null)).toBe(current.body_html);
    });

    it('cambiarla reemplaza el bloque (nunca lo duplica) y vacía la quita', async () => {
      prisma.email_templates.findFirst.mockResolvedValue(
        makeRow({
          body_html: withEmailPreheader('<p>x</p>', 'Vieja'),
          design_json: { mjml: '<mjml/>', preheader: 'Vieja' },
        }),
      );
      await service.update(7, { preheader: 'Nueva' });
      let data = prisma.email_templates.update.mock.calls[0][0].data;
      expect(data.body_html).toBe(withEmailPreheader('<p>x</p>', 'Nueva'));
      expect(data.body_html.match(/<!--vendix-preheader-->/g)).toHaveLength(1);
      expect(data.design_json).toEqual({ mjml: '<mjml/>', preheader: 'Nueva' });

      // The editor sends the HTML without the block plus the field.
      await service.update(7, { body_html: '<p>y</p>', preheader: '' });
      data = prisma.email_templates.update.mock.calls[1][0].data;
      expect(data.body_html).toBe('<p>y</p>');
      expect(data.design_json).toEqual({ mjml: '<mjml/>' });

      // A restored version brings the HTML with its block: it is not stacked.
      await service.update(7, { body_html: withEmailPreheader('<p>z</p>', 'Vieja'), preheader: 'Vieja' });
      data = prisma.email_templates.update.mock.calls[2][0].data;
      expect(data.body_html).toBe(withEmailPreheader('<p>z</p>', 'Vieja'));
    });

    it('sin diseño ni prevista design_json vuelve a null', async () => {
      prisma.email_templates.findFirst.mockResolvedValue(
        makeRow({
          body_html: withEmailPreheader('<p>x</p>', 'Vieja'),
          design_json: { preheader: 'Vieja' },
        }),
      );
      await service.update(7, { preheader: null });
      const data = prisma.email_templates.update.mock.calls[0][0].data;
      expect(data.body_html).toBe('<p>x</p>');
      expect(data.design_json).toBe(Prisma.JsonNull);
    });

    it('una variable inexistente en la prevista responde 422 con el campo preheader', async () => {
      await expect(
        service.create({ name: 'P', subject: 'Hola', body_html: '<p>x</p>', preheader: 'Hola {{cliente.nombre}}' }),
      ).rejects.toMatchObject({ errorCode: 'TEMPLATE_VARIABLE_INVALID_001' });
      expect(prisma.email_templates.create).not.toHaveBeenCalled();
    });

    it('la vista previa usa el mismo bloque del guardado y devuelve la prevista con datos', async () => {
      const result = await service.preview({
        subject: 'Hola {{customer.first_name}}',
        body_html: DOC,
        preheader: 'Tu código {{promotion.code}} <ya>',
      });
      expect(result.preheader).toBe('Tu código NAVIDAD20 <ya>');
      expect(result.body_html).toContain(
        '<!--vendix-preheader--><div class="vendix-preheader"',
      );
      expect(result.body_html).toContain('>Tu código NAVIDAD20 &lt;ya&gt;</div>');
      const none = await service.preview({ subject: 's', body_html: '<p>x</p>' });
      expect(none.preheader).toBe('');
      expect(none.body_html).toBe('<p>x</p>');
    });

    it('el envío lleva la prevista porque viaja dentro del HTML guardado', async () => {
      prisma.email_templates.findFirst.mockResolvedValue(
        makeRow({
          body_html: withEmailPreheader('<p>{{promotion.code}}</p>', 'Hola {{customer.first_name}}'),
          design_json: { preheader: 'Hola {{customer.first_name}}' },
        }),
      );
      await service.testSend(7);
      const html = email.sendEmail.mock.calls[0][2] as string;
      expect(html).toContain('>Hola María</div><!--/vendix-preheader--><p>NAVIDAD20</p>');
    });
  });

  describe('preview with a real customer', () => {
    it('merges the real values over the sample ones', async () => {
      tokens.resolve.mockResolvedValue({
        customer: { first_name: 'Laura', email: '' },
      });
      const result = await service.preview({
        subject: 'Hola {{customer.first_name}}',
        body_html: '<p>{{promotion.code}} {{customer.email}}</p>',
        customer_id: 31,
      });
      expect(tokens.resolve).toHaveBeenCalledWith(2, { customer_id: 31 });
      expect(result.subject).toBe('Hola Laura');
      expect(result.body_html).toContain('NAVIDAD20');
      expect(result.body_html).not.toContain('{{');
      expect(result.customer_found).toBe(true);
    });

    it('D93 · a real order fills the order, its items and its customer; an explicit customer wins', async () => {
      tokens.resolve.mockResolvedValue({
        customer: { first_name: 'Laura' },
        order: { number: 'ORD-77', items_summary: '2 × Taza' },
      });
      const result = await service.preview({
        subject: 'Pedido {{order.number}} de {{customer.first_name}}',
        body_html: '<p>{{order.items_summary}}</p>',
        order_id: 77,
      });
      expect(tokens.assertOrderOfStore).toHaveBeenCalledWith(2, 77);
      expect(tokens.resolve).toHaveBeenCalledWith(2, { order_id: 77 });
      expect(result.subject).toBe('Pedido ORD-77 de Laura');
      expect(result.body_html).toContain('2 × Taza');
      expect(result).toMatchObject({ order_found: true, customer_found: true });

      await service.preview({ subject: 's', body_html: '<p>x</p>', order_id: 77, customer_id: 31 });
      // The resolver reads customer_id first, so the chosen customer wins over the order's.
      expect(tokens.resolve).toHaveBeenLastCalledWith(2, { order_id: 77, customer_id: 31 });
    });

    it('D93 · an order of another store answers 404 and renders nothing', async () => {
      tokens.assertOrderOfStore.mockRejectedValue(
        Object.assign(new Error('Order not found'), { errorCode: 'ORD_FIND_001' }),
      );
      await expect(
        service.preview({ subject: 's', body_html: '<p>x</p>', order_id: 999 }),
      ).rejects.toMatchObject({ errorCode: 'ORD_FIND_001' });
      expect(tokens.resolve).not.toHaveBeenCalled();
    });

    it('without customer or order it renders sample data and reports neither found', async () => {
      const result = await service.preview({ subject: 'Hola {{customer.first_name}}', body_html: '<p>x</p>' });
      expect(result).toMatchObject({ subject: 'Hola María', customer_found: false, order_found: false });
      expect(tokens.assertOrderOfStore).not.toHaveBeenCalled();
      expect(tokens.resolve).not.toHaveBeenCalled();
    });

    it('falls back to sample data when the customer is not of the store', async () => {
      tokens.resolve.mockResolvedValue({ store: { name: 'Mi tienda' } });
      const result = await service.preview({
        subject: 'Hola {{customer.first_name}}',
        body_html: '<p>x</p>',
        customer_id: 999,
      });
      expect(result.subject).toBe('Hola María');
      expect(result.customer_found).toBe(false);
    });
  });

  describe('r5 H2 · datos reales solo con el permiso de esos datos', () => {
    const withPermissions = (permissions: string[]) =>
      (RequestContextService.getContext as jest.Mock).mockReturnValue({
        store_id: 2,
        organization_id: 1,
        user_id: 5,
        permissions,
      } as never);

    it('vista previa con una orden real sin store:orders:read responde AUTH_PERM_001 y no lee nada', async () => {
      withPermissions(['store:templates:read']);
      await expect(
        service.preview({ subject: 's', body_html: '<p>x</p>', order_id: 77 }),
      ).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
      expect(tokens.assertOrderOfStore).not.toHaveBeenCalled();
      expect(tokens.resolve).not.toHaveBeenCalled();
    });

    it('vista previa con un cliente real sin store:customers:read responde AUTH_PERM_001 y no lee nada', async () => {
      withPermissions(['store:templates:read', 'store:orders:read']);
      await expect(
        service.preview({ subject: 's', body_html: '<p>x</p>', customer_id: 31 }),
      ).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
      expect(tokens.resolve).not.toHaveBeenCalled();
    });

    it('la prueba de envío con orden o cliente reales sin permiso responde AUTH_PERM_001 sin enviar ni gastar cupo', async () => {
      withPermissions(['store:templates:read']);
      await expect(service.testSend(7, undefined, 77)).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
      await expect(service.testSend(7, 31)).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
      expect(tokens.assertOrderOfStore).not.toHaveBeenCalled();
      expect(tokens.resolve).not.toHaveBeenCalled();
      expect(email.sendEmail).not.toHaveBeenCalled();
    });

    it('r8 H16 · como antes del módulo, store:email_templates:read previsualiza con un cliente real (no con una orden)', async () => {
      withPermissions(['store:email_templates:read']);
      tokens.resolve.mockResolvedValue({ customer: { first_name: 'Laura' } });
      await expect(service.preview({ subject: 'Hola {{customer.first_name}}', body_html: '<p>x</p>', customer_id: 31 })).resolves.toMatchObject({
        subject: 'Hola Laura',
      });
      await expect(
        service.preview({ subject: 's', body_html: '<p>x</p>', order_id: 77 }),
      ).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
      expect(tokens.assertOrderOfStore).not.toHaveBeenCalled();
    });

    it('r8 H16 · como antes del módulo, store:email_templates:write envía la prueba con un cliente real (no con una orden)', async () => {
      withPermissions(['store:email_templates:write']);
      tokens.resolve.mockResolvedValue({ customer: { first_name: 'Laura' } });
      await expect(service.testSend(7, 31)).resolves.toEqual({ sent_to: 'yo@tienda.co' });
      await expect(service.testSend(7, undefined, 77)).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      // The read permission alone never sent a test.
      withPermissions(['store:email_templates:read']);
      await expect(service.testSend(7, 31)).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    });

    it('con datos de ejemplo no pide permisos de órdenes ni clientes', async () => {
      withPermissions(['store:templates:read']);
      await expect(service.preview({ subject: 's', body_html: '<p>x</p>' })).resolves.toBeDefined();
    });
  });

  describe('test send', () => {
    it('sends the saved template to the current user with the [Prueba] prefix', async () => {
      tokens.resolve.mockResolvedValue({ customer: { first_name: 'Laura' } });
      const result = await service.testSend(7, 31);
      expect(globalPrisma.users.findFirst).toHaveBeenCalledWith({
        where: { id: 5 },
        select: { email: true },
      });
      const [to, subject, html] = email.sendEmail.mock.calls[0];
      expect(to).toBe('yo@tienda.co');
      expect(subject).toBe('[Prueba] Hola Laura');
      expect(html).toContain('NAVIDAD20');
      expect(result).toEqual({ sent_to: 'yo@tienda.co' });
    });

    it('D93 · sends with the data of a real order; a foreign order is a 404 that does not spend the quota', async () => {
      tokens.resolve.mockResolvedValue({ order: { number: 'ORD-77' } });
      await service.testSend(7, undefined, 77);
      expect(tokens.assertOrderOfStore).toHaveBeenCalledWith(2, 77);
      expect(tokens.resolve).toHaveBeenCalledWith(2, { order_id: 77 });

      tokens.assertOrderOfStore.mockRejectedValue(
        Object.assign(new Error('Order not found'), { errorCode: 'ORD_FIND_001' }),
      );
      email.sendEmail.mockClear();
      for (let i = 0; i < 12; i++) {
        await expect(service.testSend(7, undefined, 999)).rejects.toMatchObject({ errorCode: 'ORD_FIND_001' });
      }
      expect(email.sendEmail).not.toHaveBeenCalled();
    });

    it('uses sample data when no customer is chosen', async () => {
      await service.testSend(7);
      expect(tokens.resolve).not.toHaveBeenCalled();
      expect(email.sendEmail.mock.calls[0][1]).toBe('[Prueba] Hola María');
    });

    it('r11 H7 · sends the unsaved draft (with its preheader) and stores nothing', async () => {
      await service.testSend(7, undefined, undefined, {
        subject: ' Borrador {{customer.first_name}} ',
        body_html: '<p>Nuevo {{promotion.code}}</p>',
        preheader: 'Solo hoy',
      });
      expect(email.sendEmail.mock.calls[0][1]).toBe('[Prueba] Borrador María');
      const html = email.sendEmail.mock.calls[0][2] as string;
      expect(html).toContain('>Solo hoy</div><!--/vendix-preheader--><p>Nuevo NAVIDAD20</p>');
      expect(prisma.email_templates.update).not.toHaveBeenCalled();
      expect(versions.record).not.toHaveBeenCalled();
    });

    it('r11 H7 · a draft with an invalid variable answers the same 422 as saving and sends nothing', async () => {
      await expect(
        service.testSend(7, undefined, undefined, { subject: 'Hola', body_html: '<p>{{orden.numero_malo}}</p>' }),
      ).rejects.toMatchObject({ errorCode: 'TEMPLATE_VARIABLE_INVALID_001' });
      expect(email.sendEmail).not.toHaveBeenCalled();
    });

    it('fails when the user has no e-mail', async () => {
      globalPrisma.users.findFirst.mockResolvedValue({ email: null });
      await expect(service.testSend(7)).rejects.toMatchObject({
        errorCode: 'EMAIL_TEMPLATE_NO_TEST_RECIPIENT',
      });
      expect(email.sendEmail).not.toHaveBeenCalled();
    });

    it('fails when the template is inactive', async () => {
      prisma.email_templates.findFirst.mockResolvedValue(
        makeRow({ is_active: false }),
      );
      await expect(service.testSend(7)).rejects.toMatchObject({
        errorCode: 'EMAIL_TEMPLATE_INACTIVE',
      });
    });

    it('reports a provider failure', async () => {
      email.sendEmail.mockResolvedValue({ success: false, error: 'boom' });
      await expect(service.testSend(7)).rejects.toMatchObject({
        errorCode: 'EMAIL_TEMPLATE_TEST_SEND_FAILED',
      });
    });

    it('allows 10 test emails per user per hour', async () => {
      for (let i = 0; i < 10; i++) await service.testSend(7);
      await expect(service.testSend(7)).rejects.toMatchObject({
        errorCode: 'EMAIL_TEMPLATE_TEST_RATE_LIMITED',
      });
      expect(email.sendEmail).toHaveBeenCalledTimes(10);
    });
  });

  // QUI-1199 P5 (D9) · Como dueño, quiero que cada guardado de una plantilla
  // de correo quede en su Historial (con lo anterior como «Original» la primera
  // vez), y que cambiar solo el estado no llene el historial.
  describe('QUI-1199 · versiones al guardar', () => {
    it('editar el contenido escribe versión con el antes y el después', async () => {
      await service.update(7, { subject: 'Nuevo asunto' }, { source: 'vex', label: 'Propuesta de Vex' });

      expect(versions.record).toHaveBeenCalledWith({
        channel: 'email',
        ref: '7',
        before: expect.objectContaining({ subject: 'Hola {{customer.first_name}}' }),
        after: expect.objectContaining({ subject: 'Nuevo asunto' }),
        source: 'vex',
        label: 'Propuesta de Vex',
      });
    });

    it('crear y duplicar dejan su primera versión como «original» con el contenido de partida', async () => {
      await service.create({ name: 'Nueva', subject: 'Hola', body_html: '<p>Hola</p>' });
      await service.duplicate(7);
      expect(
        versions.record.mock.calls.map(([input]) => [input.ref, input.source, input.label, input.before]),
      ).toEqual([
        ['8', 'original', 'Creada', undefined],
        ['8', 'original', 'Duplicada', undefined],
      ]);
      expect(versions.record.mock.calls[0][0].after).toMatchObject({ subject: 'Hola', body_html: '<p>Hola</p>' });
    });
  });

  describe('QUI-1199 · H16 · vista previa de lo guardado en una sola llamada', () => {
    it('renderiza lo guardado con datos de ejemplo, sin el bloque de prevista en el HTML de entrada', async () => {
      prisma.email_templates.findFirst.mockResolvedValue(
        makeRow({
          subject: 'Hola {{customer.first_name|amigo}}',
          body_html: withEmailPreheader('<p>Cuerpo</p>', 'Solo hoy'),
          design_json: { preheader: 'Solo hoy' },
        }),
      );
      const result = await service.previewSaved(7);
      expect(prisma.email_templates.findFirst).toHaveBeenCalledTimes(1);
      expect(result.body_html).toContain('<p>Cuerpo</p>');
      expect(result.subject).toContain('Hola');
      expect(result.preheader).toBe('Solo hoy');
      // The block is written once, never stacked on the stored one.
      expect(result.body_html.match(/<!--vendix-preheader-->/g)).toHaveLength(1);
    });

    it('una plantilla que no es de la tienda responde 404', async () => {
      prisma.email_templates.findFirst.mockResolvedValue(null);
      await expect(service.previewSaved(99)).rejects.toMatchObject({ errorCode: 'EMAIL_TEMPLATE_NOT_FOUND' });
    });
  });

  // QUI-1199 P5 (E-C3, D7) · Como dueño, quiero que no me deje eliminar una
  // plantilla que un correo automático, una orden, un flujo o una campaña aún
  // usan, para que ese correo no vuelva al genérico sin que me entere.
  describe('QUI-1199 · eliminar una plantilla en uso', () => {
    it('consulta los usos y no borra si alguno está activo', async () => {
      const uses = [{ kind: 'automatic_email', ref: 'service_reminder', label: 'x', active: true }];
      usage.emailUses.mockResolvedValue(new Map([[7, uses]]));
      usage.assertNotInUse.mockImplementation(() => {
        throw new Error('TEMPLATE_IN_USE_001');
      });

      await expect(service.remove(7)).rejects.toThrow('TEMPLATE_IN_USE_001');
      expect(usage.emailUses).toHaveBeenCalledWith([7]);
      expect(usage.assertNotInUse).toHaveBeenCalledWith(uses);
      expect(prisma.email_templates.delete).not.toHaveBeenCalled();
    });

    it('r9 H11 · cuenta los usos con la fila bloqueada, dentro de la misma transacción que borra', async () => {
      await service.remove(7);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      const lock = prisma.$queryRaw.mock.calls[0][0] as { text: string; values: unknown[] };
      expect(lock.text).toBe('SELECT id FROM email_templates WHERE id = $1 FOR UPDATE');
      expect(lock.values).toEqual([7]);
      expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(usage.emailUses.mock.invocationCallOrder[0]);
      expect(usage.emailUses.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.email_templates.delete.mock.invocationCallOrder[0],
      );
    });

    it('sin usos activos la elimina como antes', async () => {
      await service.remove(7);
      expect(prisma.email_templates.delete).toHaveBeenCalledWith({ where: { id: 7 } });
      // r4 H17 · its history goes with it, after the delete.
      expect(versions.forget).toHaveBeenCalledWith('email', '7');
      expect(versions.forget.mock.invocationCallOrder[0]).toBeGreaterThan(
        prisma.email_templates.delete.mock.invocationCallOrder[0],
      );
    });
  });
});

describe('email HTML normalization (QUI-1131)', () => {
  it('strips scripts, inline handlers and javascript: links', () => {
    expect(
      sanitizeEmailHtml(
        '<a href="javascript:alert(1)" onmouseover=\'x()\'>A</a><script src="x.js"></script>',
      ),
    ).toBe('<a href="#">A</a>');
  });

  it('strips embedded frames, objects, base and meta refresh', () => {
    expect(
      sanitizeEmailHtml(
        '<p>a</p><iframe src="https://x"></iframe><object data="x"></object><embed src="x"><base href="https://evil"><meta http-equiv="refresh" content="0;url=x"><img srcdoc="x" src="y">',
      ),
    ).toBe('<p>a</p><img src="y">');
  });

  it('keeps foreign image URLs and variables untouched', () => {
    const html =
      '<img src="https://cdn.example.com/a.png"><img src="{{product.image_url}}">';
    expect(imageSourcesToKeys(html, ownKeyPattern(1, 2), 'vendix-bucket')).toBe(html);
  });

  it('only turns into keys the images of its own organization and bucket', () => {
    const own = ownKeyPattern(1, 2);
    expect(imageSourcesToKeys(`<img src="${SIGNED}">`, own, 'vendix-bucket')).toBe(
      `<img src="${KEY}">`,
    );
    // Another organization (org 11 is not org 1) or another bucket.
    const otherOrg = SIGNED.replace('demo-1', 'otra-11');
    expect(imageSourcesToKeys(`<img src="${otherOrg}">`, own, 'vendix-bucket')).toBe(
      `<img src="${otherOrg}">`,
    );
    expect(imageSourcesToKeys(`<img src="${SIGNED}">`, own, 'otro-bucket')).toBe(
      `<img src="${SIGNED}">`,
    );
  });

});

describe('EmailTemplateLibraryService · image signing scope (QUI-1131)', () => {
  it('only signs images of its own store, never other stores or documents of the organization', async () => {
    const s3 = {
      signUrl: jest.fn(async (key: string) => `https://signed/${key}`),
      getBucketName: jest.fn().mockReturnValue('vendix-bucket'),
    };
    const service = new EmailTemplateLibraryService(
      {} as never,
      s3 as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 2, organization_id: 1 } as never);
    const otherStore = 'organizations/demo-1/stores/otra-3/marketing/a.png';
    const orgDocument = 'organizations/demo-1/payroll/nomina.png';
    const storePdf = 'organizations/demo-1/stores/tienda-2/documents/rut.pdf';

    await service.preview({
      subject: 's',
      body_html: `<img src="${otherStore}"><img src="${orgDocument}"><img src="${storePdf}"><img src="${KEY}">`,
    });

    expect(s3.signUrl.mock.calls.map(([key]) => key)).toEqual([KEY]);
    jest.restoreAllMocks();
  });

  it('never signs a key of another organization', async () => {
    const s3 = {
      signUrl: jest.fn(async (key: string) => `https://signed/${key}`),
      getBucketName: jest.fn().mockReturnValue('vendix-bucket'),
    };
    const service = new EmailTemplateLibraryService(
      {} as never,
      s3 as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 2, organization_id: 1 } as never);
    const foreign = 'organizations/otra-11/stores/x-5/marketing/a.png';
    const legacyOwn = 'organizations/1/stores/2/marketing/b.png';

    const result = await service.preview({
      subject: 's',
      body_html: `<img src="${foreign}"><img src="${KEY}"><img src="${legacyOwn}">`,
    });

    expect(s3.signUrl.mock.calls.map(([key]) => key)).toEqual([KEY, legacyOwn]);
    expect(result.body_html).toContain(`src="${foreign}"`);
    expect(result.body_html).toContain(`src="https://signed/${KEY}"`);
    jest.restoreAllMocks();
  });
});
