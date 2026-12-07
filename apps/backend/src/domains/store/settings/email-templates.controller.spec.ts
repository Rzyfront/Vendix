import { RequestContextService } from '@common/context/request-context.service';
import { EmailTemplatesController } from './email-templates.controller';

/**
 * QUI-1131: library templates (`kind = 'library'`) share the table with the
 * automatic-email overrides; this endpoint must never read, overwrite or
 * delete them.
 */
describe('EmailTemplatesController · automatic-email overrides only (QUI-1131)', () => {
  let prisma: {
    email_templates: Record<string, jest.Mock>;
    withoutScope: jest.Mock;
  };
  let controller: EmailTemplatesController;
  const response = { success: jest.fn((data) => data) };

  beforeEach(() => {
    const defaults = { findMany: jest.fn().mockResolvedValue([]) };
    prisma = {
      email_templates: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }) => ({ id: 1, ...data })),
        update: jest.fn(),
        delete: jest.fn(),
      },
      withoutScope: jest.fn(() => ({ email_templates: defaults })),
    };
    controller = new EmailTemplatesController(
      prisma as never,
      {} as never,
      response as never,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 2 } as never);
  });

  afterEach(() => jest.restoreAllMocks());

  it('lists only the store event overrides', async () => {
    await controller.findAll();
    expect(prisma.email_templates.findMany.mock.calls[0][0].where).toEqual({
      store_id: 2,
      kind: 'event',
    });
  });

  it('rejects a library key with a 404 instead of colliding with it (500)', async () => {
    await expect(
      controller.upsert('library_abc', { subject: 's', body_html: '<p>x</p>' }),
    ).rejects.toMatchObject({ status: 404 });
    expect(prisma.email_templates.update).not.toHaveBeenCalled();
    expect(prisma.email_templates.create).not.toHaveBeenCalled();
  });

  it('only looks up event overrides when saving one', async () => {
    await controller.upsert('order_created', { subject: 's', body_html: '<p>x</p>' });
    expect(prisma.email_templates.findFirst).toHaveBeenCalledWith({
      where: { event_type: 'order_created', kind: 'event' },
    });
    expect(prisma.email_templates.create).toHaveBeenCalled();
  });

  it('does not delete a library template', async () => {
    await controller.delete('library_abc');
    expect(prisma.email_templates.findFirst).toHaveBeenCalledWith({
      where: { event_type: 'library_abc', kind: 'event' },
    });
    expect(prisma.email_templates.delete).not.toHaveBeenCalled();
  });
});
