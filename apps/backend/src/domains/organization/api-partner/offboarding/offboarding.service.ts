import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import AdmZip = require('adm-zip');
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { S3Service } from '@common/services/s3.service';
import { SubscriptionStateService } from '../../../store/subscriptions/services/subscription-state.service';

const API_PARTNER = 'API_PARTNER';

/** Documents read per query while building the ZIP (XML bodies are large). */
const ZIP_BATCH = 200;

export interface OffboardingStatus {
  store_id: number;
  /** Date the comercio stops renewing (end of the paid period), if any. */
  cancel_at: Date | null;
  auto_renew: boolean | null;
  subscription_state: string | null;
  active_keys: number;
}

/**
 * «Dar de baja» a comercio (S6, C6, P30 = A): the subscription is not renewed,
 * every API key of the comercio is revoked, and its documents are KEPT (they
 * are fiscal records: never deleted). The partner can download a ZIP with the
 * XML and PDF of that comercio only.
 *
 * Isolation: the comercio must be a store of the organization of the request
 * context; any other store reads as 404.
 */
@Injectable()
export class ApiPartnerOffboardingService {
  private readonly logger = new Logger(ApiPartnerOffboardingService.name);

  constructor(
    private readonly prisma: OrganizationPrismaService,
    private readonly s3: S3Service,
    private readonly subscriptionState: SubscriptionStateService,
  ) {}

  async status(storeId: number): Promise<OffboardingStatus> {
    const { organizationId } = await this.requireOwnedStore(storeId);
    return this.readStatus(storeId, organizationId);
  }

  /**
   * Idempotent: a second call finds the cancellation already scheduled and no
   * active key left. Never touches `invoices`.
   */
  async offboard(storeId: number): Promise<OffboardingStatus & { keys_revoked: number }> {
    const { organizationId } = await this.requireOwnedStore(storeId);
    const db = this.prisma.withoutScope() as any;
    const userId = RequestContextService.getContext()?.user_id;

    const sub = await db.store_subscriptions.findUnique({
      where: { store_id: storeId },
      select: { state: true, current_period_end: true, scheduled_cancel_at: true },
    });
    if (sub && sub.state !== 'cancelled' && !sub.scheduled_cancel_at && sub.current_period_end) {
      // Not renewed: it ends at the end of the period already paid (no refund).
      const periodEnd = new Date(sub.current_period_end);
      const cancelAt = periodEnd.getTime() > Date.now() ? periodEnd : new Date();
      await this.subscriptionState.scheduleCancel(storeId, cancelAt, {
        reason: 'api_partner_offboard',
        triggeredByUserId: userId,
      });
    }

    const revoked = await db.store_api_keys.updateMany({
      where: { store_id: storeId, organization_id: organizationId, revoked_at: null },
      data: { revoked_at: new Date() },
    });

    this.logger.log(
      `Comercio ${storeId} dado de baja por la organización ${organizationId}: ${revoked.count} llave(s) revocada(s)`,
    );
    return {
      ...(await this.readStatus(storeId, organizationId)),
      keys_revoked: revoked.count,
    };
  }

  /** ZIP with the XML and PDF of every document of THIS comercio only. */
  async documentsZip(storeId: number): Promise<{ buffer: Buffer; filename: string; documents: number }> {
    const { organizationId, slug } = await this.requireOwnedStore(storeId);
    const db = this.prisma.withoutScope() as any;
    const zip = new AdmZip();
    const missing: string[] = [];
    let documents = 0;
    let cursor: number | undefined;

    for (;;) {
      const batch: any[] = await db.invoices.findMany({
        where: {
          store_id: storeId,
          organization_id: organizationId,
          status: { not: 'draft' },
          OR: [{ xml_document: { not: null } }, { pdf_url: { not: null } }],
        },
        select: { id: true, invoice_number: true, invoice_type: true, xml_document: true, pdf_url: true },
        orderBy: { id: 'asc' },
        take: ZIP_BATCH,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (!batch.length) break;
      for (const doc of batch) {
        const name = this.fileName(doc);
        documents++;
        if (doc.xml_document) {
          zip.addFile(`xml/${name}.xml`, Buffer.from(doc.xml_document, 'utf-8'));
        }
        if (doc.pdf_url) {
          try {
            zip.addFile(`pdf/${name}.pdf`, await this.s3.downloadFile(doc.pdf_url));
          } catch (err) {
            missing.push(`${name}.pdf`);
            this.logger.warn(`PDF del documento ${doc.id} no disponible: ${(err as Error)?.message ?? err}`);
          }
        }
      }
      cursor = batch[batch.length - 1].id;
      if (batch.length < ZIP_BATCH) break;
    }

    if (missing.length) {
      zip.addFile(
        'LEEME.txt',
        Buffer.from(
          `No se pudieron incluir estos PDF (el XML sí va en la carpeta xml):\n${missing.join('\n')}\n`,
          'utf-8',
        ),
      );
    }
    if (!documents) {
      zip.addFile('LEEME.txt', Buffer.from('Este comercio no tiene documentos emitidos.\n', 'utf-8'));
    }

    const safeSlug = (slug || `comercio-${storeId}`).replace(/[^A-Za-z0-9_-]/g, '');
    return { buffer: zip.toBuffer(), filename: `documentos-${safeSlug}.zip`, documents };
  }

  private async readStatus(storeId: number, organizationId: number): Promise<OffboardingStatus> {
    const db = this.prisma.withoutScope() as any;
    const [sub, activeKeys] = await Promise.all([
      db.store_subscriptions.findUnique({
        where: { store_id: storeId },
        select: { state: true, auto_renew: true, scheduled_cancel_at: true },
      }),
      db.store_api_keys.count({
        where: { store_id: storeId, organization_id: organizationId, revoked_at: null },
      }),
    ]);
    return {
      store_id: storeId,
      cancel_at: sub?.scheduled_cancel_at ?? null,
      auto_renew: sub?.auto_renew ?? null,
      subscription_state: sub?.state ?? null,
      active_keys: activeKeys,
    };
  }

  private fileName(doc: { id: number; invoice_number?: string | null; invoice_type?: string }): string {
    const number = (doc.invoice_number ?? '').replace(/[^A-Za-z0-9_-]/g, '');
    return number ? `${doc.invoice_type ?? 'documento'}-${number}` : `documento-${doc.id}`;
  }

  private async requireOwnedStore(storeId: number): Promise<{ organizationId: number; slug: string | null }> {
    const organizationId = RequestContextService.getOrganizationId();
    if (!organizationId) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }
    const org = await this.prisma.organizations.findUnique({
      where: { id: organizationId },
      select: { account_type: true },
    });
    if ((org?.account_type as string | undefined) !== API_PARTNER) {
      throw new VendixHttpException(ErrorCodes.API_PARTNER_REQUIRED);
    }
    const store = await (this.prisma.withoutScope() as any).stores.findFirst({
      where: { id: storeId, organization_id: organizationId },
      select: { id: true, slug: true },
    });
    if (!store) throw new NotFoundException('Comercio no encontrado');
    return { organizationId, slug: store.slug ?? null };
  }
}
