import { RequestContextService } from '@common/context/request-context.service';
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
  };
  let s3: { signUrl: jest.Mock; getBucketName: jest.Mock };
  let service: EmailTemplateLibraryService;

  beforeEach(() => {
    prisma = {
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
    service = new EmailTemplateLibraryService(prisma as never, s3 as never);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 2, organization_id: 1 } as never);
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
    const service = new EmailTemplateLibraryService({} as never, s3 as never);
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
    const service = new EmailTemplateLibraryService({} as never, s3 as never);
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
