import { TicketsService } from './tickets.service';
import {
  ticket_attachment_type_enum,
  ticket_category_enum,
  ticket_priority_enum,
} from '@prisma/client';
import { ImageContext } from '@common/config/image-presets';
import { isSafeS3Key } from '@common/helpers/s3-url.helper';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { S3Service } from '@common/services/s3.service';

const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** Same contract as S3Service: keeps a `.webp` key and prefixes the thumbnail. */
const uploadedFor = (key: string) => ({
  key,
  thumbKey: key.replace(/([^/]+)$/, 'thumb_$1'),
});

describe('TicketsService · create with attachments (QUI-1205)', () => {
  function buildService(realS3?: S3Service) {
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
      uploadBase64: jest.fn(async (_base64: string, key: string) =>
        uploadedFor(key),
      ),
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
      (realS3 ?? s3Service) as any,
      (realS3 ? new S3PathHelper() : s3PathHelper) as any,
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
    // The main image may already be in S3 when the failure is the thumbnail's
    expect(s3Service.deleteFile).toHaveBeenCalledTimes(1);
    expect(s3Service.deleteFile).toHaveBeenCalledWith(
      s3Service.uploadBase64.mock.calls[0][1],
    );
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('cleans up previously uploaded S3 objects when a later attachment fails and never creates the ticket', async () => {
    const { service, orgPrisma, s3Service, eventEmitter } = buildService();
    const secondError = new Error('S3 upload timeout');

    s3Service.uploadBase64
      .mockImplementationOnce(async (_base64, key) => uploadedFor(key))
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
    const [firstKey, secondKey] = s3Service.uploadBase64.mock.calls.map(
      (call) => call[1],
    );
    expect(s3Service.deleteFile.mock.calls.map(([key]) => key)).toEqual([
      firstKey,
      uploadedFor(firstKey).thumbKey,
      secondKey,
    ]);
  });

  it('cleans up uploaded S3 objects if ticket persistence fails in DB', async () => {
    const { service, orgPrisma, s3Service, eventEmitter } = buildService();
    const dbError = new Error('Unique constraint failed on ticket_number');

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

    const key = s3Service.uploadBase64.mock.calls[0][1];
    expect(s3Service.deleteFile.mock.calls.map(([k]) => k)).toEqual([
      key,
      uploadedFor(key).thumbKey,
    ]);
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('uploads attachments before persisting ticket + attachments atomically and emits ticket.created', async () => {
    const { service, orgPrisma, s3Service, s3PathHelper, eventEmitter } =
      buildService();
    const callOrder: string[] = [];

    s3Service.uploadBase64.mockImplementation(async (_base64, key) => {
      callOrder.push('s3.uploadBase64');
      return uploadedFor(key);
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
        /^organizations\/demo-org-3\/support\/[0-9a-f-]{36}\/\d+-capture\.webp$/,
      ),
      'image/png',
      {
        generateThumbnail: true,
        context: ImageContext.SUPPORT,
      },
    );

    const uploadedKey = s3Service.uploadBase64.mock.calls[0][1];
    const createData = orgPrisma.support_tickets.create.mock.calls[0][0].data;
    expect(createData.attachments).toEqual({
      create: [
        expect.objectContaining({
          file_name: 'capture.png',
          file_key: uploadedKey,
          thumbnail_key: uploadedFor(uploadedKey).thumbKey,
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

  describe('with the real S3Service (only the network call is stubbed)', () => {
    function buildRealS3() {
      const config = {
        get: (name: string) =>
          name.startsWith('AWS_') && name.includes('KEY') ? 'test' : undefined,
      };
      const s3 = new S3Service(config as any, new S3PathHelper());
      const upload = jest
        .spyOn(s3 as any, 'uploadToS3')
        .mockResolvedValue(undefined);
      const remove = jest.spyOn(s3, 'deleteFile').mockResolvedValue(undefined);
      return { s3, upload, remove };
    }

    it.each(['50% off.png', '../50%2F..%2Foff.png', 'promo%.webp', 'año 100%'])(
      'stores "%s" under a safe key that can be signed and keeps the original name',
      async (fileName) => {
        const { s3, upload } = buildRealS3();
        const { service, orgPrisma } = buildService(s3);

        await service.create(3, 7, 11, {
          title: 'Discount image',
          description: 'The banner with the discount looks wrong.',
          attachments: [
            {
              base64_data: PNG_1X1,
              file_name: fileName,
              mime_type: 'image/png',
            },
          ],
        });

        const [row] =
          orgPrisma.support_tickets.create.mock.calls[0][0].data.attachments
            .create;
        expect(row.file_name).toBe(fileName);
        expect(upload.mock.calls.map((call) => call[1])).toEqual([
          row.file_key,
          row.thumbnail_key,
        ]);
        for (const key of [row.file_key, row.thumbnail_key]) {
          expect(isSafeS3Key(key)).toBe(true);
          await expect(s3.signUrl(key)).resolves.toContain('https://');
        }
      },
    );

    it('deletes the main image when its thumbnail fails to upload', async () => {
      const { s3, upload, remove } = buildRealS3();
      const { service, orgPrisma } = buildService(s3);
      const thumbError = new Error('thumbnail upload failed');
      upload.mockResolvedValueOnce(undefined).mockRejectedValueOnce(thumbError);

      await expect(
        service.create(3, 7, 11, {
          title: 'Thumbnail failure',
          description: 'Main image uploads and the thumbnail does not.',
          attachments: [
            {
              base64_data: PNG_1X1,
              file_name: 'capture.png',
              mime_type: 'image/png',
            },
          ],
        }),
      ).rejects.toThrow(thumbError);

      expect(remove).toHaveBeenCalledWith(upload.mock.calls[0][1]);
      expect(orgPrisma.support_tickets.create).not.toHaveBeenCalled();
    });
  });

  it('retries with a new number when another request took it, without uploading again', async () => {
    const { service, orgPrisma, s3Service, eventEmitter } = buildService();
    orgPrisma.support_tickets.count
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1);
    orgPrisma.support_tickets.create.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }),
    );

    const result = await service.create(3, 7, 11, {
      title: 'Simultaneous ticket',
      description: 'Two people create a ticket at the same time.',
      attachments: [
        { base64_data: 'AAAA', file_name: 'a.png', mime_type: 'image/png' },
      ],
    });

    expect(result.data.ticket_number).toBe('TKT30002');
    expect(s3Service.uploadBase64).toHaveBeenCalledTimes(1);
    expect(s3Service.deleteFile).not.toHaveBeenCalled();
    expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
  });

  it('stops retrying after 5 duplicate numbers and cleans up the uploaded files', async () => {
    const { service, orgPrisma, s3Service } = buildService();
    const duplicate = Object.assign(new Error('Unique constraint failed'), {
      code: 'P2002',
    });
    orgPrisma.support_tickets.create.mockRejectedValue(duplicate);

    await expect(
      service.create(3, 7, 11, {
        title: 'Always duplicated',
        description: 'The number is always taken by another ticket.',
        attachments: [
          { base64_data: 'AAAA', file_name: 'a.png', mime_type: 'image/png' },
        ],
      }),
    ).rejects.toThrow(duplicate);

    expect(orgPrisma.support_tickets.create).toHaveBeenCalledTimes(5);
    expect(s3Service.deleteFile).toHaveBeenCalledTimes(2);
  });
});
