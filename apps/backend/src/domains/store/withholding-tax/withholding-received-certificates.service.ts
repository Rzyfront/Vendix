import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  resolveStoreTimezone,
  zonedWallClockToUtc,
} from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { DocumentActor, DossiersService } from '../documents/dossiers.service';
import { StoredFilesService } from '../documents/stored-files.service';
import { ReceivedCertificatesQueryDto } from './dto/received-certificates-query.dto';

/** `field_key` of the dossier item that holds a customer's withholding certificate. */
export const WITHHOLDING_CERTIFICATE_FIELD_KEY = 'certificado_retencion';
/** Same stage the other record attachments use (Vex, T44). */
const DOSSIER_STAGE = 'records';
/** A certificate is a PDF or a photo/scan of it. */
const CERTIFICATE_ACCEPT = ['application/pdf', 'image/*'];

export interface CertificateUploadFile {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
}

export interface ReceivedCertificateFile {
  file_id: number;
  original_name: string;
  mime_type: string;
  uploaded_at: Date;
}

export interface OrderCertificateStatus {
  order_id: number;
  has_suffered_withholding: boolean;
  withholding_amount: number;
  has_certificate: boolean;
  certificate: ReceivedCertificateFile | null;
}

export interface ReceivedCertificateRow {
  order_id: number;
  order_number: string;
  order_date: Date | null;
  customer: {
    id: number;
    name: string;
    document_number: string | null;
  } | null;
  withholding_amount: number;
  has_certificate: boolean;
  certificate: ReceivedCertificateFile | null;
}

/**
 * QUI-576 — withholding certificates RECEIVED from withholding agent customers.
 *
 * When a customer withholds on a sale (`withholding_calculations.role =
 * 'suffered'` with the sale's `order_id`) the store must keep that customer's
 * certificate. The certificate is a `stored_file` inside the order's dossier
 * (`subject_type='order'`), filed with `field_key = 'certificado_retencion'`,
 * so it also shows in the order's "Documentos" panel. No new table: the
 * certificate status of an order is "has at least one such item"; with several
 * files the newest one is the current one.
 *
 * Read only over money: never touches the charge, the entries, the invoice or
 * the receivable.
 */
@Injectable()
export class WithholdingReceivedCertificatesService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly storedFiles: StoredFilesService,
    private readonly dossiers: DossiersService,
  ) {}

  private storeId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    return storeId;
  }

  /** The order of the CURRENT store (scoped prisma) or 404. */
  private async findOrder(orderId: number) {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: { id: true, order_number: true },
    });
    if (!order) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    return order;
  }

  /** Total withheld by the customer on the order (0 when none). */
  private async sufferedTotal(orderId: number): Promise<{ count: number; amount: number }> {
    const agg = await this.prisma.withholding_calculations.aggregate({
      where: { order_id: orderId, role: 'suffered' },
      _sum: { withholding_amount: true },
      _count: { _all: true },
    });
    return {
      count: agg._count?._all ?? 0,
      amount: Number(agg._sum?.withholding_amount ?? 0) || 0,
    };
  }

  /** Newest certificate of each order (live files only), by order id. */
  private async latestCertificates(
    storeId: number,
    orderIds: number[],
  ): Promise<Map<number, ReceivedCertificateFile>> {
    const out = new Map<number, ReceivedCertificateFile>();
    if (orderIds.length === 0) return out;
    const items = await this.prisma.dossier_items.findMany({
      where: {
        ...this.certificateItemWhere(storeId),
        dossier: {
          store_id: storeId,
          subject_type: 'order',
          subject_id: { in: orderIds },
        },
      },
      orderBy: { id: 'desc' },
      select: {
        created_at: true,
        dossier: { select: { subject_id: true } },
        file: { select: { id: true, original_name: true, mime_type: true } },
      },
    });
    for (const item of items) {
      const orderId = item.dossier?.subject_id;
      if (orderId == null || !item.file || out.has(orderId)) continue;
      out.set(orderId, {
        file_id: item.file.id,
        original_name: item.file.original_name,
        mime_type: item.file.mime_type,
        uploaded_at: item.created_at,
      });
    }
    return out;
  }

  private certificateItemWhere(storeId: number): Prisma.dossier_itemsWhereInput {
    return {
      store_id: storeId,
      kind: 'uploaded_file',
      field_key: WITHHOLDING_CERTIFICATE_FIELD_KEY,
      status: { not: 'superseded' },
      file: { is: { deleted_at: null, purged_at: null } },
    };
  }

  /**
   * SQL `EXISTS` over the order's live certificate (same rule as
   * `certificateItemWhere`), bound to the store. Correlated with `o.id`, so the
   * status filter never loads the certified ids into memory.
   */
  private certificateExistsSql(storeId: number): Prisma.Sql {
    return Prisma.sql`EXISTS (
      SELECT 1
      FROM dossiers d
      JOIN dossier_items di ON di.dossier_id = d.id
      JOIN stored_files sf ON sf.id = di.file_id
      WHERE d.store_id = ${storeId}
        AND d.subject_type = 'order'
        AND d.subject_id = o.id
        AND di.store_id = ${storeId}
        AND di.kind = 'uploaded_file'
        AND di.field_key = ${WITHHOLDING_CERTIFICATE_FIELD_KEY}
        AND di.status <> 'superseded'
        AND sf.deleted_at IS NULL
        AND sf.purged_at IS NULL
    )`;
  }

  /**
   * Attaches the customer's withholding certificate to a sale. 404 when the
   * order is not in the current store, 400 when it has no suffered withholding.
   * One transaction for the file row + dossier item; the S3 object is
   * discarded when they do not commit.
   */
  async uploadForOrder(
    orderId: number,
    file: CertificateUploadFile | undefined,
  ): Promise<{
    order_id: number;
    stored_file_id: number;
    dossier_id: number;
    dossier_item_id: number;
    original_name: string;
    uploaded_at: Date;
  }> {
    this.storeId();
    const order = await this.findOrder(orderId);
    const suffered = await this.sufferedTotal(order.id);
    if (suffered.count === 0) {
      throw new VendixHttpException(ErrorCodes.WHT_ORDER_WITHOUT_SUFFERED_WITHHOLDING);
    }
    if (!file?.buffer?.length) {
      throw new VendixHttpException(ErrorCodes.DOCUMENT_FILE_REQUIRED);
    }

    const userId = RequestContextService.getContext()?.user_id ?? null;
    const actor: DocumentActor = { type: 'user', id: userId };
    let uploadedKey: string | null = null;
    try {
      return await this.prisma.$transaction(async (tx: any) => {
        const stored = await this.storedFiles.upload(
          {
            buffer: file.buffer,
            originalName: file.originalname,
            mimeType: file.mimetype,
            source: 'upload',
            accept: CERTIFICATE_ACCEPT,
            folder: `records/order/${order.id}`,
            actor,
          },
          tx,
        );
        uploadedKey = stored.s3_key;
        const dossier = await this.dossiers.ensureForSubject(tx, {
          subject_type: 'order',
          subject_id: order.id,
          title: `Orden ${order.order_number ?? order.id}`,
        });
        const item = await this.dossiers.addSubjectFileItem(tx, {
          dossier_id: dossier.id,
          file_id: stored.id,
          stage_key: DOSSIER_STAGE,
          field_key: WITHHOLDING_CERTIFICATE_FIELD_KEY,
          note: 'Certificado de retención del cliente',
          actor,
        });
        return {
          order_id: order.id,
          stored_file_id: stored.id,
          dossier_id: dossier.id as number,
          dossier_item_id: item.id as number,
          original_name: stored.original_name,
          uploaded_at: (item.created_at as Date) ?? new Date(),
        };
      });
    } catch (error) {
      if (uploadedKey) await this.storedFiles.discardObject(uploadedKey);
      throw error;
    }
  }

  /** Order detail flag: suffered withholding and certificate status. */
  async getOrderStatus(orderId: number): Promise<OrderCertificateStatus> {
    const storeId = this.storeId();
    const order = await this.findOrder(orderId);
    const suffered = await this.sufferedTotal(order.id);
    if (suffered.count === 0) {
      return {
        order_id: order.id,
        has_suffered_withholding: false,
        withholding_amount: 0,
        has_certificate: false,
        certificate: null,
      };
    }
    const latest = (await this.latestCertificates(storeId, [order.id])).get(order.id) ?? null;
    return {
      order_id: order.id,
      has_suffered_withholding: true,
      withholding_amount: suffered.amount,
      has_certificate: latest !== null,
      certificate: latest,
    };
  }

  /**
   * Finance list: the store's sales with suffered withholding, newest first,
   * with their total withheld and certificate status.
   */
  async listReceived(query: ReceivedCertificatesQueryDto): Promise<{
    data: ReceivedCertificateRow[];
    total: number;
    page: number;
    limit: number;
  }> {
    const storeId = this.storeId();
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    // Ids + total in SQL: the certificate status is an `EXISTS` correlated with
    // the order (P2-1), so nothing unbounded is loaded or bound as parameters.
    const conds: Prisma.Sql[] = [
      Prisma.sql`o.store_id = ${storeId}`,
      Prisma.sql`EXISTS (
        SELECT 1 FROM withholding_calculations wc
        WHERE wc.order_id = o.id AND wc.role = 'suffered'
      )`,
    ];
    if (query.customer_id) conds.push(Prisma.sql`o.customer_id = ${query.customer_id}`);
    // Every word must match the order number or a customer field (legal name,
    // first/last name, document), so «Juan Pérez» finds Juan + Pérez.
    for (const word of (query.search ?? '').trim().split(/\s+/).filter(Boolean)) {
      const like = `%${escapeLike(word)}%`;
      conds.push(Prisma.sql`(
        o.order_number ILIKE ${like}
        OR u.legal_name ILIKE ${like}
        OR u.first_name ILIKE ${like}
        OR u.last_name ILIKE ${like}
        OR u.document_number ILIKE ${like}
      )`);
    }
    const createdAt = await this.dateRange(storeId, query.date_from, query.date_to);
    if (createdAt?.gte) conds.push(Prisma.sql`o.created_at >= ${utcTimestampSql(createdAt.gte)}`);
    if (createdAt?.lt) conds.push(Prisma.sql`o.created_at < ${utcTimestampSql(createdAt.lt)}`);
    if (query.status === 'with') conds.push(this.certificateExistsSql(storeId));
    if (query.status === 'without') {
      conds.push(Prisma.sql`NOT ${this.certificateExistsSql(storeId)}`);
    }
    const from = Prisma.sql`FROM orders o LEFT JOIN users u ON u.id = o.customer_id
      WHERE ${Prisma.join(conds, ' AND ')}`;

    const raw = this.prisma.withoutScope();
    const [countRows, pageRows] = await Promise.all([
      raw.$queryRaw<Array<{ total: number }>>(
        Prisma.sql`SELECT COUNT(*)::int AS total ${from}`,
      ),
      raw.$queryRaw<Array<{ id: number }>>(
        Prisma.sql`SELECT o.id ${from}
          ORDER BY o.created_at DESC, o.id DESC
          LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
      ),
    ]);
    const total = Number(countRows[0]?.total ?? 0);
    const ids = pageRows.map((r) => Number(r.id));

    if (ids.length === 0) return { data: [], total, page, limit };

    const found = await this.prisma.orders.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        order_number: true,
        created_at: true,
        users: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            legal_name: true,
            document_number: true,
          },
        },
      },
    });
    // Same order as the SQL page.
    const byId = new Map(found.map((o) => [o.id, o] as const));
    const orders: typeof found = [];
    for (const id of ids) {
      const order = byId.get(id);
      if (order) orders.push(order);
    }

    const [sums, certificates] = await Promise.all([
      this.prisma.withholding_calculations.groupBy({
        by: ['order_id'],
        where: { order_id: { in: ids }, role: 'suffered' },
        _sum: { withholding_amount: true },
      }),
      this.latestCertificates(storeId, ids),
    ]);
    const amountByOrder = new Map<number, number>();
    for (const s of sums as Array<{ order_id: number | null; _sum?: { withholding_amount?: unknown } }>) {
      if (s.order_id != null) {
        amountByOrder.set(s.order_id, Number(s._sum?.withholding_amount ?? 0) || 0);
      }
    }

    const data: ReceivedCertificateRow[] = orders.map((o) => {
      const certificate = certificates.get(o.id) ?? null;
      return {
        order_id: o.id,
        order_number: o.order_number,
        order_date: o.created_at,
        customer: o.users
          ? {
              id: o.users.id,
              name: customerName(o.users),
              document_number: o.users.document_number ?? null,
            }
          : null,
        withholding_amount: amountByOrder.get(o.id) ?? 0,
        has_certificate: certificate !== null,
        certificate,
      };
    });

    return { data, total, page, limit };
  }

  /**
   * Signed download URL of a certificate, for the Finance list
   * (`withholding:read`). The file must be a live `certificado_retencion` of
   * that order's dossier in the current store; anything else is a 404.
   */
  async certificateDownload(orderId: number, fileId: number) {
    const storeId = this.storeId();
    const order = await this.findOrder(orderId);
    const item = await this.prisma.dossier_items.findFirst({
      where: {
        ...this.certificateItemWhere(storeId),
        file_id: fileId,
        dossier: { store_id: storeId, subject_type: 'order', subject_id: order.id },
      },
      select: { file_id: true },
    });
    if (!item?.file_id) throw new VendixHttpException(ErrorCodes.DOCUMENT_NOT_FOUND);
    return this.storedFiles.signedDownloadUrl(item.file_id);
  }

  /** `YYYY-MM-DD` bounds in the store timezone → UTC `created_at` range. */
  private async dateRange(
    storeId: number,
    from?: string,
    to?: string,
  ): Promise<{ gte?: Date; lt?: Date } | null> {
    if (!from && !to) return null;
    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const range: { gte?: Date; lt?: Date } = {};
    if (from) {
      const [y, m, d] = from.split('-').map(Number);
      range.gte = zonedWallClockToUtc(y, m, d, 0, 0, 0, 0, tz);
    }
    if (to) {
      const [y, m, d] = to.split('-').map(Number);
      // Next local midnight: `to` is inclusive.
      const next = new Date(Date.UTC(y, m - 1, d + 1));
      range.lt = zonedWallClockToUtc(
        next.getUTCFullYear(),
        next.getUTCMonth() + 1,
        next.getUTCDate(),
        0,
        0,
        0,
        0,
        tz,
      );
    }
    return range;
  }
}

/** Legal name for companies (withholding agents usually are), else the person's name. */
function customerName(u: {
  legal_name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
}): string {
  const legal = u.legal_name?.trim();
  if (legal) return legal;
  const name = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
  return name || '—';
}

/** Escapes LIKE wildcards so the search text is matched literally. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** A UTC instant as a `timestamp` (the columns are `timestamp` without zone, in UTC). */
function utcTimestampSql(date: Date): Prisma.Sql {
  return Prisma.sql`(${date.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
}
