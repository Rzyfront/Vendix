import { Injectable, NotFoundException } from '@nestjs/common';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { S3Service } from '@common/services/s3.service';
import { ListPartnerDocumentsQueryDto } from './dto/documents.dto';

// Same literal as the merchants service: the generated client may not carry
// the `API_PARTNER` enum value yet.
const API_PARTNER = 'API_PARTNER';

/** Comercios are Colombian: date filters are whole days in Colombia time. */
const COLOMBIA_OFFSET = '-05:00';

const LIST_SELECT = {
  id: true,
  store_id: true,
  invoice_number: true,
  invoice_type: true,
  status: true,
  dian_status: true,
  cufe: true,
  total_amount: true,
  currency: true,
  issue_date: true,
  customer_name: true,
  customer_tax_id: true,
  store: { select: { id: true, name: true } },
} as const;

const DETAIL_SELECT = {
  ...LIST_SELECT,
  subtotal_amount: true,
  tax_amount: true,
  sent_at: true,
  accepted_at: true,
  provider_response: true,
  pdf_url: true,
  xml_document: true,
  related_invoice: { select: { id: true, invoice_number: true } },
} as const;

/**
 * «Documentos» of the partner (S17, H12): the documents its comercios emitted,
 * read only. Isolation: every query filters by the organization of the
 * request context; a document of another organization reads as 404. No
 * counter and no accounting here (H1, H12). Test-key documents are simulated
 * and never persisted, so everything listed is production.
 */
@Injectable()
export class ApiPartnerDocumentsService {
  constructor(
    private readonly prisma: OrganizationPrismaService,
    private readonly s3: S3Service,
  ) {}

  async list(query: ListPartnerDocumentsQueryDto) {
    const organizationId = await this.requirePartnerOrganization();
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;

    const where: Record<string, unknown> = {
      organization_id: organizationId,
      // A draft was never emitted: not a document of the API.
      status: { not: 'draft' },
    };
    if (query.store_id) where.store_id = query.store_id;
    if (query.invoice_type) where.invoice_type = query.invoice_type;
    if (query.dian_status) where.dian_status = query.dian_status;
    const issueDate: Record<string, Date> = {};
    if (query.date_from) {
      issueDate.gte = new Date(`${query.date_from}T00:00:00.000${COLOMBIA_OFFSET}`);
    }
    if (query.date_to) {
      issueDate.lte = new Date(`${query.date_to}T23:59:59.999${COLOMBIA_OFFSET}`);
    }
    if (Object.keys(issueDate).length) where.issue_date = issueDate;

    const db = this.prisma.withoutScope() as any;
    const [rows, total] = await Promise.all([
      db.invoices.findMany({
        where,
        select: LIST_SELECT,
        orderBy: [{ issue_date: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      db.invoices.count({ where }),
    ]);

    return {
      data: rows.map((row: any) => this.toListItem(row)),
      total,
      page,
      limit,
    };
  }

  async findOne(id: number) {
    const row = await this.findOwned(id, DETAIL_SELECT);
    const { pdf_url, xml_document, ...rest } = row;
    return {
      ...this.toListItem(rest),
      subtotal_amount: Number(row.subtotal_amount ?? 0),
      tax_amount: Number(row.tax_amount ?? 0),
      sent_at: row.sent_at,
      accepted_at: row.accepted_at,
      dian_response: row.provider_response ?? null,
      related_document: row.related_invoice ?? null,
      has_pdf: !!pdf_url,
      has_xml: !!xml_document,
    };
  }

  /** Signed URL of the stored PDF; null while it is not generated yet. */
  async getPdfUrl(id: number): Promise<string | null> {
    const row = await this.findOwned(id, { id: true, invoice_number: true, pdf_url: true });
    if (!row.pdf_url) return null;
    return this.s3.getPresignedUrl(row.pdf_url, 3600, {
      downloadName: `${this.fileName(row)}.pdf`,
    });
  }

  /** Signed XML of the document; null when it has none. */
  async getXml(id: number): Promise<{ xml: string; filename: string } | null> {
    const row = await this.findOwned(id, { id: true, invoice_number: true, xml_document: true });
    if (!row.xml_document) return null;
    return { xml: row.xml_document, filename: `${this.fileName(row)}.xml` };
  }

  private async findOwned(id: number, select: Record<string, unknown>): Promise<any> {
    const organizationId = await this.requirePartnerOrganization();
    const db = this.prisma.withoutScope() as any;
    const row = await db.invoices.findFirst({
      where: { id, organization_id: organizationId, status: { not: 'draft' } },
      select,
    });
    if (!row) throw new NotFoundException('Documento no encontrado');
    return row;
  }

  private toListItem(row: any) {
    return {
      id: row.id,
      store_id: row.store_id,
      store_name: row.store?.name ?? null,
      number: row.invoice_number ?? null,
      invoice_type: row.invoice_type,
      status: row.status,
      dian_status: row.dian_status,
      cufe: row.cufe ?? null,
      total_amount: Number(row.total_amount ?? 0),
      currency: row.currency ?? 'COP',
      issue_date: row.issue_date,
      customer_name: row.customer_name ?? null,
      customer_tax_id: row.customer_tax_id ?? null,
    };
  }

  private fileName(row: { id: number; invoice_number?: string | null }): string {
    return (row.invoice_number ?? '').replace(/[^A-Za-z0-9_-]/g, '') || `documento-${row.id}`;
  }

  private async requirePartnerOrganization(): Promise<number> {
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
    return organizationId;
  }
}
