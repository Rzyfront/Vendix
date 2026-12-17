import { TicketsService } from './tickets.service';
import {
  ticket_attachment_type_enum,
  ticket_category_enum,
  ticket_priority_enum,
} from '@prisma/client';
import { ImageContext } from '@common/config/image-presets';

describe('TicketsService · create with attachments (QUI-1205)', () => {
  function buildService() {
    const orgPrisma = {
      organizations: {
        findUnique: jest.fn().mockResolvedValue({ id: 3, slug: 'demo-org' }),
      },
      support_tickets: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(async ({ data }: any) => ({
          id: 101,
          ...data,
        })),
      },
    };
    const globalPrisma = {};
    const s3Service = {
      uploadBase64: jest.fn(),
      deleteFile: jest.fn().mockResolvedValue(undefined),
    };
    const s3PathHelper = {
      buildOrgEntityPath: jest
        .fn()
        .mockImplementation(
          (org: { id: number; slug: string }, entity: string) =>
            `organizations/${org.slug}-${org.id}/${entity}`,
        ),
    };
    const eventEmitter = {
      emit: jest.fn(),
    };

    const service = new TicketsService(
      orgPrisma as any,
      globalPrisma as any,
      s3Service as any,
      s3PathHelper as any,
      eventEmitter as any,
    );

    return { service, orgPrisma, s3Service, s3PathHelper, eventEmitter };
  }

  it('does not create a ticket or emit ticket.created when uploadBase64 rejects', async () => {
    const { service, orgPrisma, s3Service, eventEmitter } = buildService();
    const uploadError = new Error(
      'Input buffer contains unsupported image format',
    );
    s3Service.uploadBase64.mockRejectedValueOnce(uploadError);

    await expect(
      service.create(3, 7, 11, {
        title: 'Broken image ticket',
        description: 'Attempting to attach a corrupted or unsupported image.',
        category: ticket_category_enum.PROBLEM,
        priority: ticket_priority_enum.P2,
        attachments: [
          {
            base64_data: 'not-a-valid-image',
            file_name: 'bad.bmp',
            mime_type: 'image/bmp',
          },
        ],
      }),
    ).rejects.toThrow(uploadError);

    expect(orgPrisma.support_tickets.create).not.toHaveBeenCalled();
    expect(s3Service.deleteFile).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('cleans up previously uploaded S3 objects when a later attachment fails and never creates the ticket', async () => {
    const { service, orgPrisma, s3Service, eventEmitter } = buildService();
    const secondError = new Error('S3 upload timeout');

    s3Service.uploadBase64
      .mockResolvedValueOnce({
        key: 'organizations/demo-org-3/support/TKT30001/1-first.webp',
        thumbKey:
          'organizations/demo-org-3/support/TKT30001/thumb_1-first.webp',
      })
      .mockRejectedValueOnce(secondError);

    // Even if one cleanup call fails, remaining keys are still cleaned up and original error propagates
    s3Service.deleteFile
      .mockRejectedValueOnce(new Error('Transient delete error'))
      .mockResolvedValueOnce(undefined);

    await expect(
      service.create(3, 7, 11, {
        title: 'Two images ticket',
        description: 'Second image upload fails after first succeeds.',
        attachments: [
          {
            base64_data: 'AAAA',
            file_name: 'first.png',
            mime_type: 'image/png',
          },
          {
            base64_data: 'BBBB',
            file_name: 'second.png',
            mime_type: 'image/png',
          },
        ],
      }),
    ).rejects.toThrow(secondError);

    expect(orgPrisma.support_tickets.create).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
    expect(s3Service.deleteFile).toHaveBeenCalledTimes(2);
    expect(s3Service.deleteFile).toHaveBeenCalledWith(
      'organizations/demo-org-3/support/TKT30001/1-first.webp',
    );
    expect(s3Service.deleteFile).toHaveBeenCalledWith(
      'organizations/demo-org-3/support/TKT30001/thumb_1-first.webp',
    );
  });

  it('cleans up uploaded S3 objects if ticket persistence fails in DB', async () => {
    const { service, orgPrisma, s3Service, eventEmitter } = buildService();
    const dbError = new Error('Unique constraint failed on ticket_number');

    s3Service.uploadBase64.mockResolvedValueOnce({
      key: 'organizations/demo-org-3/support/TKT30001/1-evidence.webp',
      thumbKey:
        'organizations/demo-org-3/support/TKT30001/thumb_1-evidence.webp',
    });
    orgPrisma.support_tickets.create.mockRejectedValueOnce(dbError);

    await expect(
      service.create(3, 7, 11, {
        title: 'DB failure after upload',
        description: 'S3 upload succeeds but database insert fails.',
        attachments: [
          {
            base64_data: 'AAAA',
            file_name: 'evidence.png',
            mime_type: 'image/png',
          },
        ],
      }),
    ).rejects.toThrow(dbError);

    expect(s3Service.deleteFile).toHaveBeenCalledTimes(2);
    expect(s3Service.deleteFile).toHaveBeenCalledWith(
      'organizations/demo-org-3/support/TKT30001/1-evidence.webp',
    );
    expect(s3Service.deleteFile).toHaveBeenCalledWith(
      'organizations/demo-org-3/support/TKT30001/thumb_1-evidence.webp',
    );
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('uploads attachments before persisting ticket + attachments atomically and emits ticket.created', async () => {
    const { service, orgPrisma, s3Service, s3PathHelper, eventEmitter } =
      buildService();
    const callOrder: string[] = [];

    s3Service.uploadBase64.mockImplementation(async () => {
      callOrder.push('s3.uploadBase64');
      return {
        key: 'organizations/demo-org-3/support/TKT30001/1-capture.webp',
        thumbKey:
          'organizations/demo-org-3/support/TKT30001/thumb_1-capture.webp',
      };
    });
    orgPrisma.support_tickets.create.mockImplementation(
      async ({ data }: any) => {
        callOrder.push('prisma.support_tickets.create');
        return { id: 101, ...data };
      },
    );

    const result = await service.create(3, 7, 11, {
      title: 'POS sync issue',
      description: 'Orders take more than 10 seconds to appear in history.',
      category: ticket_category_enum.PROBLEM,
      priority: ticket_priority_enum.P2,
      attachments: [
        {
          base64_data: Buffer.from('png-bytes').toString('base64'),
          file_name: 'capture.png',
          mime_type: 'image/png',
        },
      ],
    });

    expect(callOrder).toEqual([
      's3.uploadBase64',
      'prisma.support_tickets.create',
    ]);
    expect(s3PathHelper.buildOrgEntityPath).toHaveBeenCalledWith(
      { id: 3, slug: 'demo-org' },
      'support',
    );
    expect(s3Service.uploadBase64).toHaveBeenCalledWith(
      Buffer.from('png-bytes').toString('base64'),
      expect.stringMatching(
        /^organizations\/demo-org-3\/support\/TKT30001\/\d+-capture\.png$/,
      ),
      'image/png',
      {
        generateThumbnail: true,
        context: ImageContext.SUPPORT,
      },
    );

    const createData = orgPrisma.support_tickets.create.mock.calls[0][0].data;
    expect(createData.attachments).toEqual({
      create: [
        expect.objectContaining({
          file_name: 'capture.png',
          file_key:
            'organizations/demo-org-3/support/TKT30001/1-capture.webp',
          thumbnail_key:
            'organizations/demo-org-3/support/TKT30001/thumb_1-capture.webp',
          file_size: Buffer.from('png-bytes').length,
          file_type: ticket_attachment_type_enum.IMAGE,
          mime_type: 'image/png',
          uploaded_by_user_id: 11,
        }),
      ],
    });
    expect(result).toEqual({
      success: true,
      data: expect.objectContaining({
        id: 101,
        ticket_number: 'TKT30001',
      }),
    });
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'ticket.created',
      expect.objectContaining({
        ticket_id: 101,
        ticket_number: 'TKT30001',
        organization_id: 3,
        store_id: 7,
      }),
    );
  });

  it('creates ticket without calling S3 when no attachments are provided', async () => {
    const { service, orgPrisma, s3Service, eventEmitter } = buildService();

    const result = await service.create(3, 7, 11, {
      title: 'General question',
      description: 'Need help configuring store schedules.',
    });

    expect(s3Service.uploadBase64).not.toHaveBeenCalled();
    expect(
      orgPrisma.support_tickets.create.mock.calls[0][0].data.attachments,
    ).toBeUndefined();
    expect(result.success).toBe(true);
    expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
  });
});
