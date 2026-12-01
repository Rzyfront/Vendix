import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import {
  WITHHOLDING_CERTIFICATE_FIELD_KEY,
  WithholdingReceivedCertificatesService,
} from './withholding-received-certificates.service';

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
      dossier_items: { findMany: jest.fn().mockResolvedValue([]) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const storedFiles = {
      upload: jest.fn().mockResolvedValue({
        id: 77,
        s3_key: 'org/store/records/order/501/uuid.pdf',
        original_name: 'certificado.pdf',
      }),
      discardObject: jest.fn().mockResolvedValue(undefined),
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
    function withOrders(prisma: ReturnType<typeof build>['prisma']) {
      prisma.orders.count.mockResolvedValue(2);
      prisma.orders.findMany.mockResolvedValue([
        {
          id: 501,
          order_number: 'POS-0501',
          created_at: new Date('2026-12-01T15:00:00Z'),
          users: { id: 9, first_name: 'Agente', last_name: 'Retenedor', document_number: '900123' },
        },
        {
          id: 502,
          order_number: 'POS-0502',
          created_at: new Date('2026-12-01T16:00:00Z'),
          users: { id: 9, first_name: 'Agente', last_name: 'Retenedor', document_number: '900123' },
        },
      ]);
      prisma.withholding_calculations.groupBy.mockResolvedValue([
        { order_id: 501, _sum: { withholding_amount: '2500.00' } },
        { order_id: 502, _sum: { withholding_amount: '1000.00' } },
      ]);
      prisma.dossier_items.findMany.mockResolvedValue([
        {
          created_at: new Date('2026-12-01T17:00:00Z'),
          dossier: { subject_id: 501 },
          file: { id: 90, original_name: 'cert.pdf', mime_type: 'application/pdf' },
        },
      ]);
    }

    it('lista las ventas con retención sufrida y marca con y sin certificado', async () => {
      const { service, prisma } = build();
      withOrders(prisma);

      const result = await service.listReceived({ page: 1, limit: 20 });

      const where = prisma.orders.findMany.mock.calls[0][0].where;
      expect(where.AND).toContainEqual({
        withholding_calculations: { some: { role: 'suffered' } },
      });
      expect(result.total).toBe(2);
      expect(result.data[0]).toEqual(
        expect.objectContaining({
          order_id: 501,
          order_number: 'POS-0501',
          withholding_amount: 2500,
          has_certificate: true,
          customer: { id: 9, name: 'Agente Retenedor', document_number: '900123' },
        }),
      );
      expect(result.data[0].certificate?.file_id).toBe(90);
      expect(result.data[1]).toEqual(
        expect.objectContaining({
          order_id: 502,
          withholding_amount: 1000,
          has_certificate: false,
          certificate: null,
        }),
      );
    });

    it('filtra por cliente, por «sin certificado» y por fecha en la zona de la tienda', async () => {
      const { service, prisma } = build();
      withOrders(prisma);
      // First dossier_items call = certified ids for the status filter.
      prisma.dossier_items.findMany.mockResolvedValueOnce([{ dossier: { subject_id: 501 } }]);

      await service.listReceived({
        page: 1,
        limit: 20,
        customer_id: 9,
        status: 'without',
        date_from: '2026-12-01',
        date_to: '2026-12-01',
      });

      const and = prisma.orders.findMany.mock.calls[0][0].where.AND;
      expect(and).toContainEqual({ customer_id: 9 });
      expect(and).toContainEqual({ id: { notIn: [501] } });
      // Default store timezone America/Bogota (UTC-5): the local day
      // 2026-12-01 spans 05:00Z → 05:00Z of the next day.
      expect(and).toContainEqual({
        created_at: {
          gte: new Date('2026-12-01T05:00:00.000Z'),
          lt: new Date('2026-12-02T05:00:00.000Z'),
        },
      });
    });
  });
});
