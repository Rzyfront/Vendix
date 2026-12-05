import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Writable } from 'stream';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { S3Service } from '@common/services/s3.service';
import { SubscriptionStateService } from '../../../store/subscriptions/services/subscription-state.service';
import { ZipWriter } from '../../../store/workflows/export/zip-archive';

const API_PARTNER = 'API_PARTNER';

/** Documents read per query while building the ZIP (XML bodies are large). */
const ZIP_BATCH = 200;

/** PDFs downloaded from S3 at the same time while streaming the ZIP. */
const PDF_CONCURRENCY = 3;

export interface DocumentsZipTarget {
  storeId: number;
  organizationId: number;
  filename: string;
}

export interface OffboardingStatus {
  store_id: number;
  /** Date the comercio stops renewing (end of the paid period), if any. */
  cancel_at: Date | null;
  /** Set once the partner offboarded the comercio: no new key can be created. */
  offboarded_at: Date | null;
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
   * Idempotent and safe under concurrent calls: the store row is locked, the
   * offboarding mark (`api_partner_store_offboardings`, one row per store) is
   * inserted with ON CONFLICT DO NOTHING, and only the call that inserted it
   * schedules the cancellation. Key creation takes the same lock and refuses
   * a store with the mark, so no key can slip in between. Never touches
   * `invoices`.
   */
  async offboard(storeId: number): Promise<OffboardingStatus & { keys_revoked: number }> {
    const { organizationId } = await this.requireOwnedStore(storeId);
    const db = this.prisma.withoutScope() as any;
    const userId = RequestContextService.getContext()?.user_id;

    const revoked: number = await db.$transaction(
      async (tx: any) => {
        await tx.$queryRaw`SELECT id FROM stores WHERE id = ${storeId} FOR NO KEY UPDATE`;
        const marked = await tx.api_partner_store_offboardings.createMany({
          data: [{ store_id: storeId, organization_id: organizationId, offboarded_by_user_id: userId ?? null }],
          skipDuplicates: true,
        });
        const keys = await tx.store_api_keys.updateMany({
          where: { store_id: storeId, organization_id: organizationId, revoked_at: null },
          data: { revoked_at: new Date() },
        });
        if (marked.count === 1) {
          const sub = await tx.store_subscriptions.findUnique({
            where: { store_id: storeId },
            select: { state: true, current_period_end: true, scheduled_cancel_at: true },
          });
          if (sub && sub.state !== 'cancelled' && !sub.scheduled_cancel_at && sub.current_period_end) {
            // Not renewed: it ends at the end of the period already paid (no refund).
            // A failure here rolls the mark and the revocation back, so a retry redoes it.
            const periodEnd = new Date(sub.current_period_end);
            const cancelAt = periodEnd.getTime() > Date.now() ? periodEnd : new Date();
            await this.subscriptionState.scheduleCancel(storeId, cancelAt, {
              reason: 'api_partner_offboard',
              triggeredByUserId: userId,
            });
          }
        }
        return keys.count;
      },
      { timeout: 15_000 },
    );

    this.logger.log(
      `Comercio ${storeId} dado de baja por la organización ${organizationId}: ${revoked} llave(s) revocada(s)`,
    );
    return {
      ...(await this.readStatus(storeId, organizationId)),
      keys_revoked: revoked,
    };
  }

  /**
   * Checks the comercio belongs to the organization (403/404 before any byte
   * of the ZIP is sent) and returns what `writeDocumentsZip` needs.
   */
  async documentsZipTarget(storeId: number): Promise<DocumentsZipTarget> {
    const { organizationId, slug } = await this.requireOwnedStore(storeId);
    const safeSlug = (slug || `comercio-${storeId}`).replace(/[^A-Za-z0-9_-]/g, '');
    return { storeId, organizationId, filename: `documentos-${safeSlug}.zip` };
  }

  /**
   * Streams a ZIP with the XML and PDF of every document of THIS comercio only
   * into `out`. Memory stays bounded: documents are read 200 at a time and at
   * most `PDF_CONCURRENCY` PDFs are held while each entry is handed to the
   * archive, which writes it to `out` as it goes. Names that collide after
   * sanitizing get a `-2`, `-3`… suffix instead of overwriting each other.
   */
  async writeDocumentsZip(
    target: DocumentsZipTarget,
    out: Writable,
  ): Promise<{ documents: number; missing: string[] }> {
    const { storeId, organizationId } = target;
    const db = this.prisma.withoutScope() as any;
    const zip = new ZipWriter(out);
    const usedNames = new Set<string>();
    const missing: string[] = [];
    let documents = 0;
    let cursor: number | undefined;

    try {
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

        for (let i = 0; i < batch.length; i += PDF_CONCURRENCY) {
          const group = batch.slice(i, i + PDF_CONCURRENCY);
          const pdfs = await Promise.allSettled(
            group.map((doc) => (doc.pdf_url ? this.s3.downloadFile(doc.pdf_url) : Promise.resolve(null))),
          );
          for (let j = 0; j < group.length; j++) {
            const doc = group[j];
            const name = this.uniqueName(this.fileName(doc), usedNames);
            documents++;
            if (doc.xml_document) {
              await zip.add(`xml/${name}.xml`, Buffer.from(doc.xml_document, 'utf-8'));
            }
            const pdf = pdfs[j];
            if (pdf.status === 'fulfilled' && pdf.value) {
              await zip.add(`pdf/${name}.pdf`, pdf.value);
            } else if (pdf.status === 'rejected') {
              missing.push(`${name}.pdf`);
              const err = pdf.reason as Error | undefined;
              this.logger.warn(`PDF del documento ${doc.id} no disponible: ${err?.message ?? err}`);
            }
          }
        }
        cursor = batch[batch.length - 1].id;
        if (batch.length < ZIP_BATCH) break;
      }

      if (missing.length) {
        await zip.add(
          'LEEME.txt',
          `No se pudieron incluir estos PDF (el XML sí va en la carpeta xml):\n${missing.join('\n')}\n`,
        );
      } else if (!documents) {
        await zip.add('LEEME.txt', 'Este comercio no tiene documentos emitidos.\n');
      }
      await zip.finalize();
    } catch (err) {
      zip.abort();
      if (!out.destroyed) out.destroy(err as Error);
      throw err;
    }
    return { documents, missing };
  }

  private async readStatus(storeId: number, organizationId: number): Promise<OffboardingStatus> {
    const db = this.prisma.withoutScope() as any;
    const [sub, activeKeys, mark] = await Promise.all([
      db.store_subscriptions.findUnique({
        where: { store_id: storeId },
        select: { state: true, auto_renew: true, scheduled_cancel_at: true },
      }),
      db.store_api_keys.count({
        where: { store_id: storeId, organization_id: organizationId, revoked_at: null },
      }),
      db.api_partner_store_offboardings.findUnique({
        where: { store_id: storeId },
        select: { offboarded_at: true },
      }),
    ]);
    return {
      store_id: storeId,
      cancel_at: sub?.scheduled_cancel_at ?? null,
      offboarded_at: mark?.offboarded_at ?? null,
      auto_renew: sub?.auto_renew ?? null,
      subscription_state: sub?.state ?? null,
      active_keys: activeKeys,
    };
  }

  private fileName(doc: { id: number; invoice_number?: string | null; invoice_type?: string }): string {
    const number = (doc.invoice_number ?? '').replace(/[^A-Za-z0-9_-]/g, '');
    return number ? `${doc.invoice_type ?? 'documento'}-${number}` : `documento-${doc.id}`;
  }

  /** `name`, or `name-2`, `name-3`… when sanitizing made two documents collide. */
  private uniqueName(name: string, used: Set<string>): string {
    let candidate = name;
    for (let n = 2; used.has(candidate); n++) candidate = `${name}-${n}`;
    used.add(candidate);
    return candidate;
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
