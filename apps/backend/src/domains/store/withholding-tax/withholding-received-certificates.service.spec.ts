import { Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import {
  WITHHOLDING_CERTIFICATE_FIELD_KEY,
  WithholdingReceivedCertificatesService,
} from './withholding-received-certificates.service';
import { ReceivedCertificatesQueryDto } from './dto/received-certificates-query.dto';

/**
 * QUI-576 — certificate of the withholding agent customer, linked to the sale
 * through the order's dossier (`field_key = 'certificado_retencion'`).
 */
describe('WithholdingReceivedCertificatesService', () => {
  const CONTEXT = { organization_id: 3, store_id: 7, user_id: 11 };
  const PDF = {
    buffer: Buffer.from('%PDF-1.4 certificado'),
    originalname: 'certificado.pdf',
    mimetype: 'application/pdf',
  };

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(CONTEXT as any);
  });
  afterEach(() => jest.restoreAllMocks());

  function build(opts: { order?: any; sufferedCount?: number; sufferedSum?: number } = {}) {
    const tx = { marker: 'tx' };
    const prisma = {
      orders: {
        // The scoped client only returns orders of the current store: an order
        // of another store comes back as null.
        findFirst: jest
          .fn()
          .mockResolvedValue(
            opts.order === undefined ? { id: 501, order_number: 'POS-0501' } : opts.order,
          ),
        count: jest.fn(),
        findMany: jest.fn(),
      },
      withholding_calculations: {
        aggregate: jest.fn().mockResolvedValue({
          _count: { _all: opts.sufferedCount ?? 1 },
          _sum: { withholding_amount: opts.sufferedSum ?? 2500 },
        }),
        groupBy: jest.fn(),
      },
      dossier_items: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
      raw: { $queryRaw: jest.fn() },
      withoutScope: jest.fn(),
    };
    prisma.withoutScope.mockReturnValue(prisma.raw);
    const storedFiles = {
      upload: jest.fn().mockResolvedValue({
        id: 77,
        s3_key: 'org/store/records/order/501/uuid.pdf',
        original_name: 'certificado.pdf',
      }),
      discardObject: jest.fn().mockResolvedValue(undefined),
      signedDownloadUrl: jest.fn().mockResolvedValue({ url: 'https://s3/signed', expires_in: 300 }),
    };
    const dossiers = {
      ensureForSubject: jest.fn().mockResolvedValue({ id: 55 }),
      addSubjectFileItem: jest
        .fn()
        .mockResolvedValue({ id: 66, created_at: new Date('2026-12-01T15:00:00Z') }),
    };
    const service = new WithholdingReceivedCertificatesService(
      prisma as any,
      storedFiles as any,
      dossiers as any,
    );
    return { service, prisma, storedFiles, dossiers, tx };
  }

  async function errorOf(p: Promise<unknown>): Promise<VendixHttpException> {
    try {
      await p;
    } catch (e) {
      return e as VendixHttpException;
    }
    throw new Error('expected an error');
  }

  describe('uploadForOrder', () => {
    it('guarda el archivo en el expediente de la orden con field_key certificado_retencion', async () => {
      const { service, prisma, storedFiles, dossiers, tx } = build();

      const result = await service.uploadForOrder(501, PDF);

      expect(prisma.withholding_calculations.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({ where: { order_id: 501, role: 'suffered' } }),
      );
      expect(storedFiles.upload).toHaveBeenCalledWith(
        expect.objectContaining({
          buffer: PDF.buffer,
          originalName: 'certificado.pdf',
          mimeType: 'application/pdf',
          accept: ['application/pdf', 'image/*'],
          folder: 'records/order/501',
          actor: { type: 'user', id: 11 },
        }),
        tx,
      );
      expect(dossiers.ensureForSubject).toHaveBeenCalledWith(tx, {
        subject_type: 'order',
        subject_id: 501,
        title: 'Orden POS-0501',
      });
      expect(dossiers.addSubjectFileItem).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          dossier_id: 55,
          file_id: 77,
          field_key: WITHHOLDING_CERTIFICATE_FIELD_KEY,
        }),
      );
      expect(result).toEqual(
        expect.objectContaining({
          order_id: 501,
          stored_file_id: 77,
          dossier_id: 55,
          dossier_item_id: 66,
          original_name: 'certificado.pdf',
        }),
      );
      expect(storedFiles.discardObject).not.toHaveBeenCalled();
    });

    it('orden sin retención sufrida → 400 WHT_ORDER_WITHOUT_SUFFERED_WITHHOLDING y no sube nada', async () => {
      const { service, storedFiles } = build({ sufferedCount: 0, sufferedSum: 0 });

      const error = await errorOf(service.uploadForOrder(501, PDF));

      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.getStatus()).toBe(400);
      expect(error.errorCode).toBe('WHT_ORDER_WITHOUT_SUFFERED_WITHHOLDING');
      expect(storedFiles.upload).not.toHaveBeenCalled();
    });

    it('orden de otra tienda (el scope no la encuentra) → 404 y no sube nada', async () => {
      const { service, prisma, storedFiles } = build({ order: null });

      const error = await errorOf(service.uploadForOrder(999, PDF));

      expect(error.getStatus()).toBe(404);
      expect(error.errorCode).toBe('ORD_FIND_001');
      expect(prisma.withholding_calculations.aggregate).not.toHaveBeenCalled();
      expect(storedFiles.upload).not.toHaveBeenCalled();
    });

    it('sin archivo (o vacío) → 400 DOCUMENT_FILE_REQUIRED y no sube nada', async () => {
      const { service, storedFiles } = build();

      const missing = await errorOf(service.uploadForOrder(501, undefined));
      const empty = await errorOf(
        service.uploadForOrder(501, { ...PDF, buffer: Buffer.alloc(0) }),
      );

      for (const error of [missing, empty]) {
        expect(error).toBeInstanceOf(VendixHttpException);
        expect(error.getStatus()).toBe(400);
        expect(error.errorCode).toBe('DOCUMENT_FILE_REQUIRED');
      }
      expect(storedFiles.upload).not.toHaveBeenCalled();
    });

    it('si el item del expediente falla, borra el objeto subido a S3', async () => {
      const { service, storedFiles, dossiers } = build();
      dossiers.addSubjectFileItem.mockRejectedValueOnce(new Error('boom'));

      await expect(service.uploadForOrder(501, PDF)).rejects.toThrow('boom');
      expect(storedFiles.discardObject).toHaveBeenCalledWith(
        'org/store/records/order/501/uuid.pdf',
      );
    });
  });

  describe('getOrderStatus', () => {
    it('marca retención sufrida y el certificado vigente (el más reciente)', async () => {
      const { service, prisma } = build({ sufferedSum: 2500 });
      prisma.dossier_items.findMany.mockResolvedValue([
        {
          created_at: new Date('2026-12-02T10:00:00Z'),
          dossier: { subject_id: 501 },
          file: { id: 90, original_name: 'nuevo.pdf', mime_type: 'application/pdf' },
        },
        {
          created_at: new Date('2026-12-01T10:00:00Z'),
          dossier: { subject_id: 501 },
          file: { id: 80, original_name: 'viejo.pdf', mime_type: 'application/pdf' },
        },
      ]);

      const status = await service.getOrderStatus(501);

      expect(status).toEqual({
        order_id: 501,
        has_suffered_withholding: true,
        withholding_amount: 2500,
        has_certificate: true,
        certificate: {
          file_id: 90,
          original_name: 'nuevo.pdf',
          mime_type: 'application/pdf',
          uploaded_at: new Date('2026-12-02T10:00:00Z'),
        },
      });
    });

    it('orden sin retención: no requiere certificado', async () => {
      const { service, prisma } = build({ sufferedCount: 0 });

      const status = await service.getOrderStatus(501);

      expect(status.has_suffered_withholding).toBe(false);
      expect(status.has_certificate).toBe(false);
      expect(prisma.dossier_items.findMany).not.toHaveBeenCalled();
    });
  });

  describe('listReceived', () => {
    /** SQL text with collapsed whitespace, plus its bound values. */
    function rawCalls(prisma: ReturnType<typeof build>['prisma']) {
      return prisma.raw.$queryRaw.mock.calls.map(([q]: [Prisma.Sql]) => ({
        sql: q.text.replace(/\s+/g, ' '),
        values: q.values,
      }));
    }

    function withOrders(prisma: ReturnType<typeof build>['prisma']) {
      prisma.raw.$queryRaw.mockImplementation(async (q: Prisma.Sql) =>
        q.sql.includes('COUNT(*)') ? [{ total: 2 }] : [{ id: 501 }, { id: 502 }],
      );
      // Prisma returns the page rows in any order: the SQL order wins.
      prisma.orders.findMany.mockResolvedValue([
        {
          id: 502,
          order_number: 'POS-0502',
          created_at: new Date('2026-12-01T16:00:00Z'),
          users: { id: 9, first_name: 'Agente', last_name: 'Retenedor', legal_name: null, document_number: '900123' },
        },
        {
          id: 501,
          order_number: 'POS-0501',
          created_at: new Date('2026-12-01T15:00:00Z'),
          users: {
            id: 9,
            first_name: 'Agente',
            last_name: 'Retenedor',
            legal_name: 'Retenedora S.A.S.',
            document_number: '900123',
          },
        },
      ]);
      prisma.withholding_calculations.groupBy.mockResolvedValue([
        { order_id: 501, _sum: { withholding_amount: '2500.00' } },
        { order_id: 502, _sum: { withholding_amount: '1000.35' } },
      ]);
      prisma.dossier_items.findMany.mockResolvedValue([
        {
          created_at: new Date('2026-12-01T17:00:00Z'),
          dossier: { subject_id: 501 },
          file: { id: 90, original_name: 'cert.pdf', mime_type: 'application/pdf' },
        },
      ]);
    }

    it('lista las ventas con retención sufrida de la tienda y marca con y sin certificado', async () => {
      const { service, prisma } = build();
      withOrders(prisma);

      const result = await service.listReceived({ page: 2, limit: 20 });

      const [count, pageQuery] = rawCalls(prisma);
      expect(count.sql).toContain('SELECT COUNT(*)::int AS total');
      for (const q of [count, pageQuery]) {
        expect(q.sql).toContain('o.store_id = $1');
        expect(q.values[0]).toBe(7);
        expect(q.sql).toContain("wc.order_id = o.id AND wc.role = 'suffered'");
        expect(q.sql).not.toContain('dossiers d');
      }
      expect(pageQuery.sql).toContain('ORDER BY o.created_at DESC, o.id DESC LIMIT');
      expect(pageQuery.values.slice(-2)).toEqual([20, 20]);
      expect(prisma.orders.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: [501, 502] } } }),
      );

      expect(result.total).toBe(2);
      expect(result.data.map((r) => r.order_id)).toEqual([501, 502]);
      expect(result.data[0]).toEqual(
        expect.objectContaining({
          order_id: 501,
          order_number: 'POS-0501',
          withholding_amount: 2500,
          has_certificate: true,
          // Withholding agents are usually companies: legal name first.
          customer: { id: 9, name: 'Retenedora S.A.S.', document_number: '900123' },
        }),
      );
      expect(result.data[0].certificate?.file_id).toBe(90);
      expect(result.data[1]).toEqual(
        expect.objectContaining({
          order_id: 502,
          withholding_amount: 1000.35,
          has_certificate: false,
          certificate: null,
          customer: { id: 9, name: 'Agente Retenedor', document_number: '900123' },
        }),
      );
    });

    it('status «with» filtra con EXISTS del certificado vivo de la tienda, sin cargar ids', async () => {
      const { service, prisma } = build();
      withOrders(prisma);

      await service.listReceived({ page: 1, limit: 20, status: 'with' });

      for (const q of rawCalls(prisma)) {
        expect(q.sql).toContain('AND EXISTS ( SELECT 1 FROM dossiers d');
        expect(q.sql).not.toContain('NOT EXISTS');
        expect(q.sql).toContain("d.subject_type = 'order' AND d.subject_id = o.id");
        expect(q.sql).toContain("di.status <> 'superseded'");
        expect(q.sql).toContain('sf.deleted_at IS NULL AND sf.purged_at IS NULL');
        expect(q.values).toContain('certificado_retencion');
        // store_id bound for the order, the dossier and the dossier item.
        expect(q.values.filter((v: unknown) => v === 7)).toHaveLength(3);
      }
      // The certified ids are never loaded into memory.
      expect(prisma.dossier_items.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.dossier_items.findMany.mock.calls[0][0].where.dossier.subject_id).toEqual({
        in: [501, 502],
      });
    });

    it('filtra por cliente, por «sin certificado» y por fecha en la zona de la tienda', async () => {
      const { service, prisma } = build();
      withOrders(prisma);

      await service.listReceived({
        page: 1,
        limit: 20,
        customer_id: 9,
        status: 'without',
        date_from: '2026-12-01',
        date_to: '2026-12-01',
      });

      const [count] = rawCalls(prisma);
      expect(count.sql).toContain('o.customer_id = $2');
      expect(count.values[1]).toBe(9);
      expect(count.sql).toContain('AND NOT EXISTS ( SELECT 1 FROM dossiers d');
      // Default store timezone America/Bogota (UTC-5): the local day
      // 2026-12-01 spans 05:00Z → 04:59:59.999Z of the next day.
      expect(count.sql).toContain("o.created_at >= ($3::timestamptz AT TIME ZONE 'UTC')");
      expect(count.sql).toContain("o.created_at <= ($4::timestamptz AT TIME ZONE 'UTC')");
      expect(count.values[2]).toBe('2026-12-01T05:00:00.000Z');
      expect(count.values[3]).toBe('2026-12-02T04:59:59.999Z');
    });

    it.each([
      ['Desde', { date_from: '2026-12-01T08:30' }, '>=', '<=', '2026-12-01T13:30:00.000Z'],
      ['Hasta', { date_to: '2026-12-01T17:45' }, '<=', '>=', '2026-12-01T22:45:59.999Z'],
    ])('filtra por hora con solo «%s»', async (_name, dates, used, unused, instant) => {
      const { service, prisma } = build();
      withOrders(prisma);

      await service.listReceived({ page: 1, limit: 20, ...dates });

      const [count] = rawCalls(prisma);
      expect(count.sql).toContain(`o.created_at ${used} ($2::timestamptz AT TIME ZONE 'UTC')`);
      expect(count.sql).not.toContain(`o.created_at ${unused}`);
      expect(count.values[1]).toBe(instant);
    });

    it.each([
      ['2026-12-01', true],
      ['2026-12-01T08:30', true],
      ['2026-02-30', false],
      ['2026-12-01T24:00', false],
    ])('la fecha %s se acepta: %s', async (date_to, ok) => {
      const errors = await validate(plainToInstance(ReceivedCertificatesQueryDto, { date_to }));
      expect(errors.map((e) => e.property)).toEqual(ok ? [] : ['date_to']);
    });

    it('busca cada palabra en orden, razón social, nombre, apellido y documento', async () => {
      const { service, prisma } = build();
      withOrders(prisma);

      await service.listReceived({ page: 1, limit: 20, search: '  Juan  Pé%rez ' });

      const [count] = rawCalls(prisma);
      for (const column of ['o.order_number', 'u.legal_name', 'u.first_name', 'u.last_name', 'u.document_number']) {
        expect(count.sql).toContain(`${column} ILIKE`);
      }
      // One AND-ed group per word; LIKE wildcards are matched literally.
      expect(count.values).toEqual(expect.arrayContaining(['%Juan%', '%Pé\\%rez%']));
      expect(count.values.filter((v: unknown) => v === '%Juan%')).toHaveLength(5);
      expect(count.sql).toContain('LEFT JOIN users u ON u.id = o.customer_id');
    });

    it('sin resultados no consulta filas, montos ni certificados', async () => {
      const { service, prisma } = build();
      prisma.raw.$queryRaw.mockImplementation(async (q: Prisma.Sql) =>
        q.sql.includes('COUNT(*)') ? [{ total: 0 }] : [],
      );

      const result = await service.listReceived({ page: 1, limit: 20 });

      expect(result).toEqual({ data: [], total: 0, page: 1, limit: 20 });
      expect(prisma.orders.findMany).not.toHaveBeenCalled();
      expect(prisma.withholding_calculations.groupBy).not.toHaveBeenCalled();
    });
  });

  describe('certificateDownload', () => {
    it('firma la descarga solo de un certificado del expediente de esa orden en la tienda', async () => {
      const { service, prisma, storedFiles } = build();
      prisma.dossier_items.findFirst.mockResolvedValue({ file_id: 90 });

      const result = await service.certificateDownload(501, 90);

      expect(prisma.dossier_items.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            store_id: 7,
            kind: 'uploaded_file',
            field_key: WITHHOLDING_CERTIFICATE_FIELD_KEY,
            file_id: 90,
            dossier: { store_id: 7, subject_type: 'order', subject_id: 501 },
          }),
        }),
      );
      expect(storedFiles.signedDownloadUrl).toHaveBeenCalledWith(90);
      expect(result).toEqual({ url: 'https://s3/signed', expires_in: 300 });
    });

    it('archivo que no es certificado de esa orden → 404 DOCUMENT_NOT_FOUND sin firmar', async () => {
      const { service, prisma, storedFiles } = build();
      prisma.dossier_items.findFirst.mockResolvedValue(null);

      const error = await errorOf(service.certificateDownload(501, 12345));

      expect(error.getStatus()).toBe(404);
      expect(error.errorCode).toBe('DOCUMENT_NOT_FOUND');
      expect(storedFiles.signedDownloadUrl).not.toHaveBeenCalled();
    });

    it('orden de otra tienda → 404 ORD_FIND_001 sin buscar el archivo', async () => {
      const { service, prisma, storedFiles } = build({ order: null });

      const error = await errorOf(service.certificateDownload(999, 90));

      expect(error.errorCode).toBe('ORD_FIND_001');
      expect(prisma.dossier_items.findFirst).not.toHaveBeenCalled();
      expect(storedFiles.signedDownloadUrl).not.toHaveBeenCalled();
    });
  });
});
