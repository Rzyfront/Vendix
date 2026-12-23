// The real EmailService loads the SES/SMTP providers (nodemailer); the spec
// only needs the injection token.
jest.mock('../../../../email/email.service', () => ({ EmailService: class {} }));

import { readFileSync } from 'fs';
import { join } from 'path';
import { RequestContextService } from '@common/context/request-context.service';
import { EMAIL_BASE_TEMPLATES } from './email-base-templates';
import { buildSampleEmailTemplateData } from '../../../../email/services/email-template-variables';
import { EmailTemplateLibraryService } from './email-template-library.service';

/**
 * QUI-1199 (P14, criterio «cada plantilla existente fue verificada») · Cada
 * punto de partida de correo que ofrece el editor (`EMAIL_BASE_TEMPLATES`)
 * recorre el servicio real de la biblioteca: crear con su diseño, validar sus
 * variables contra el catálogo único del backend, editar el asunto y guardar
 * como versión, previsualizar con datos de ejemplo y enviar la prueba con el
 * prefijo «[Prueba]». En ningún paso queda una variable sin resolver.
 *
 * Historia: como dueño de tienda, cualquier plantilla de partida que elijo en
 * Configuración → Plantillas → Correo se guarda, se ve con datos y se envía.
 */
describe('Cada plantilla de partida de correo: crear, editar, guardar, previsualizar y enviar (QUI-1199 P14)', () => {
  const sample = buildSampleEmailTemplateData();
  const storeName = String((sample.store as Record<string, unknown>).name);

  let rows: Map<number, Record<string, unknown>>;
  let prisma: { email_templates: Record<string, jest.Mock>; template_assignments: { groupBy: jest.Mock } };
  let email: { sendEmail: jest.Mock };
  let versions: { record: jest.Mock; captureOriginal: jest.Mock; forget: jest.Mock };
  let service: EmailTemplateLibraryService;

  beforeEach(() => {
    rows = new Map();
    const stamp = new Date('2026-12-08T00:00:00Z');
    prisma = {
      email_templates: {
        create: jest.fn(async ({ data }) => {
          const row = { id: 40 + rows.size, is_active: true, created_at: stamp, updated_at: stamp, ...data };
          rows.set(row.id, row);
          return row;
        }),
        findFirst: jest.fn(async ({ where }) => rows.get(where.id) ?? null),
        update: jest.fn(async ({ where, data }) => {
          const row = { ...rows.get(where.id), ...data };
          rows.set(where.id, row);
          return row;
        }),
      },
      template_assignments: { groupBy: jest.fn().mockResolvedValue([]) },
    };
    email = { sendEmail: jest.fn().mockResolvedValue({ success: true }) };
    versions = {
      record: jest.fn().mockResolvedValue(undefined),
      captureOriginal: jest.fn().mockResolvedValue(undefined),
      forget: jest.fn().mockResolvedValue(undefined),
    };
    service = new EmailTemplateLibraryService(
      prisma as never,
      { signUrl: jest.fn(async (key: string) => key), getBucketName: jest.fn().mockReturnValue('bucket') } as never,
      { resolve: jest.fn().mockResolvedValue({}) } as never,
      { publishImageKeys: jest.fn((html: string) => html) } as never,
      email as never,
      { users: { findFirst: jest.fn().mockResolvedValue({ email: 'yo@tienda.co' }) } } as never,
      versions as never,
      { emailUses: jest.fn().mockResolvedValue(new Map()), assertNotInUse: jest.fn() } as never,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 2, organization_id: 1, user_id: 5 } as never);
  });

  afterEach(() => jest.restoreAllMocks());

  it('the starting points are the same bytes the editor ships (shared contract)', () => {
    // Three byte-identical copies (no executable shared package between runtimes).
    const repoRoot = join(__dirname, '../../../../../../..');
    const [canonical, ...copies] = [
      'libs/shared-types/email-base-templates.ts',
      'apps/backend/src/domains/store/settings/email-template-library/email-base-templates.ts',
      'apps/frontend/src/app/shared/constants/email-base-templates.ts',
    ].map((path) => ({ path, bytes: readFileSync(join(repoRoot, path)) }));
    copies.forEach((copy) =>
      expect({ copy: copy.path, equal: copy.bytes.equals(canonical.bytes) }).toEqual({ copy: copy.path, equal: true }),
    );
  });

  // QUI-1222 adds «Comprobante de compra» (id `invoice`) to the starting points.
  it('the editor offers the seven starting points', () => {
    expect(EMAIL_BASE_TEMPLATES.map((t) => t.id)).toEqual([
      'blank',
      'promotion',
      'welcome',
      'newsletter',
      'order-confirmation',
      'invoice',
      'booking-reminder',
    ]);
  });

  it.each(EMAIL_BASE_TEMPLATES.map((t) => [t.name, t] as const))('%s', async (_name, starter) => {
    // Crear: el editor envía el diseño y su HTML; el catálogo único lo valida.
    const created = await service.create({
      name: starter.name,
      subject: starter.subject,
      body_html: starter.mjml,
      design_json: { mjml: starter.mjml },
      preheader: 'Lo nuevo de {{store.name}}',
    });
    const id = created.id as number;
    expect(rows.get(id)).toMatchObject({ kind: 'library', store_id: 2, subject: starter.subject });
    expect(versions.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ channel: 'email', ref: String(id), label: 'Creada' }),
    );

    // Editar y guardar: el asunto cambia y queda una versión con antes y después.
    const subject = `${starter.subject} · {{store.name}}`;
    await service.update(id, { subject });
    expect(rows.get(id)?.subject).toBe(subject);
    expect(versions.record).toHaveBeenLastCalledWith(
      expect.objectContaining({
        channel: 'email',
        ref: String(id),
        before: expect.objectContaining({ subject: starter.subject }),
        after: expect.objectContaining({ subject }),
      }),
    );

    // Previsualizar con datos de ejemplo: todo resuelto.
    const preview = await service.preview({ subject, body_html: starter.mjml, preheader: 'Lo nuevo de {{store.name}}' });
    expect(preview.subject).not.toContain('{{');
    expect(preview.subject).toContain(storeName);
    expect(preview.body_html).not.toContain('{{');
    expect(preview.body_html).toContain(storeName);
    expect(preview.preheader).toBe(`Lo nuevo de ${storeName}`);

    // Enviar prueba: lo guardado, con «[Prueba]» y sin variables sueltas.
    await expect(service.testSend(id)).resolves.toEqual({ sent_to: 'yo@tienda.co' });
    const [to, sentSubject, sentHtml] = email.sendEmail.mock.calls[0];
    expect(to).toBe('yo@tienda.co');
    expect(sentSubject).toBe(`[Prueba] ${preview.subject}`);
    expect(sentHtml).not.toContain('{{');
    expect(sentHtml).toContain(`Lo nuevo de ${storeName}`);
  });

  it('a starting point edited with a misspelled variable is rejected before saving', async () => {
    const [starter] = EMAIL_BASE_TEMPLATES;
    await expect(
      service.create({ name: starter.name, subject: '{{cliente.nombre}}', body_html: starter.mjml }),
    ).rejects.toMatchObject({ errorCode: 'TEMPLATE_VARIABLE_INVALID_001' });
    expect(prisma.email_templates.create).not.toHaveBeenCalled();
  });
});
