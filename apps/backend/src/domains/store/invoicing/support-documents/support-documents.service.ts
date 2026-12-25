import { PracticedConcept } from '../../withholding-tax/practiced-withholding-lines';
import { Injectable, Logger } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { S3Service } from '../../../../common/services/s3.service';
import { S3PathHelper } from '../../../../common/helpers/s3-path.helper';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { RequestContextService } from '../../../../common/context/request-context.service';
import {
  localDateString,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
import {
  applyOfficialWithholding,
  isCivilDate,
} from '../../../../common/services/official-fiscal-resolver';
import { resolveUvt } from '../../../../common/services/uvt-resolver';
import {
  VENDOR_SUPPORT_DOCUMENT_ACCOUNT_RULE,
  matchesEntityRule,
} from '../../accounting/shared/entity-account-code';
import { resolveIdentificationType } from '../validators/customer-fiscal-identity.validator';
import { findClosedDeclarationsOfInvoice } from '../../../fiscal-operations/services/store-support-declarations.util';
import {
  computeSupportGaps,
  type SupportGap,
} from '../purchase-order-support/purchase-order-support-gaps';
import { InvoiceFlowService } from '../invoice-flow/invoice-flow.service';
import { InvoicingService } from '../invoicing.service';
import type { UpdateInvoiceDto } from '../dto/update-invoice.dto';

const ATTACHMENT_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png']);
export const SUPPORT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

/** QUI-1382 — lo que la tienda hace alrededor de un documento soporte. */
@Injectable()
export class SupportDocumentsService {
  private readonly logger = new Logger(SupportDocumentsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly s3_paths: S3PathHelper,
    private readonly invoicing: InvoicingService,
    private readonly flow: InvoiceFlowService,
  ) {}

  /** Lo que el formulario ofrece: cuentas, retenciones vigentes y ajuste de envío. */
  async formOptions(on_date?: string) {
    const { store_id, organization_id } = RequestContextService.getContext()!;
    const date =
      on_date ||
      localDateString(
        new Date(),
        await resolveStoreTimezone(this.prisma, Number(store_id)),
      );
    if (!isCivilDate(date)) {
      throw new VendixHttpException(
        ErrorCodes.OFFICIAL_FISCAL_INVALID,
        'La fecha debe tener el formato AAAA-MM-DD.',
      );
    }
    const [accounts, concepts, settings] = await Promise.all([
      this.prisma.chart_of_accounts.findMany({
        where: { is_active: true, accepts_entries: true },
        select: { code: true, name: true },
        orderBy: { code: 'asc' },
      }),
      this.prisma.withholding_concepts.findMany({
        where: { is_active: true },
        orderBy: [{ withholding_type: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.store_settings.findFirst({
        where: { store_id },
        select: { settings: true },
      }),
    ]);
    const effective = await applyOfficialWithholding<PracticedConcept>(
      this.prisma.withoutScope(),
      concepts,
      date,
    );
    const uvt = effective.some((row) => row.min_uvt_threshold > 0)
      ? await resolveUvt(this.prisma.withoutScope(), {
          organization_id: Number(organization_id),
          year: Number(date.slice(0, 4)),
        })
      : null;
    const codes = new Set<string>();
    return {
      auto_emit:
        (settings?.settings as Record<string, any> | null)?.invoicing
          ?.support_document?.auto_emit === true,
      accounts: accounts.filter(
        ({ code }) =>
          matchesEntityRule(code, VENDOR_SUPPORT_DOCUMENT_ACCOUNT_RULE) &&
          !codes.has(code) &&
          codes.add(code),
      ),
      withholding_concepts: effective.map(
        ({ concept, rate, min_uvt_threshold }) => ({
          id: concept.id,
          name: concept.name,
          withholding_type: concept.withholding_type,
          rate,
          min_base: Math.round(min_uvt_threshold * (uvt?.value ?? 0)),
        }),
      ),
    };
  }

  /** Qué le falta a la ficha del proveedor para emitirle un documento soporte. */
  async supplierReadiness(
    supplier_id: number,
  ): Promise<{ ready: boolean; missing: SupportGap[] }> {
    const supplier = await this.prisma.suppliers.findFirst({
      where: { id: supplier_id },
      select: {
        id: true,
        name: true,
        tax_id: true,
        document_type: true,
        verification_digit: true,
        addresses: {
          select: { address_line1: true, city: true, municipality_code: true },
        },
      },
    });
    if (!supplier) throw new VendixHttpException(ErrorCodes.SUPPLIER_FIND_001);
    const missing = computeSupportGaps({
      po_status: '',
      supplier,
      draft: {},
    }).filter((gap) => gap.target === 'supplier');
    // Anexo del documento soporte (DSAJ25a): a un residente solo se le acepta
    // el NIT del RUT; con cédula la DIAN rechaza y el número ya se gastó.
    if (resolveIdentificationType(supplier.document_type)?.code === '13') {
      missing.push({
        code: 'SUPPLIER_DOCUMENT_TYPE_REQUIRED',
        field: 'supplier.document_type',
        label:
          'La DIAN no acepta cédula en el documento soporte: usa el NIT del RUT del proveedor',
        target: 'supplier',
      });
    }
    return { ready: missing.length === 0, missing };
  }

  /** Antes de numerar: un proveedor incompleto termina en rechazo de la DIAN. */
  async assertSupplierReady(supplier_id?: number | null): Promise<void> {
    if (!supplier_id) return;
    const { missing } = await this.supplierReadiness(supplier_id);
    if (missing.length === 0) return;
    throw new VendixHttpException(
      ErrorCodes.INVOICING_SUPPORT_PO_001,
      `Completa la ficha del proveedor: ${missing.map((gap) => gap.label).join('. ')}.`,
      { missing },
    );
  }

  /** Corrige un documento rechazado; se reenvía con el mismo número. */
  async correct(id: number, dto: UpdateInvoiceDto) {
    await this.flow.assertSupportCorrectable(id);
    const { supplier_id } = await this.findDocument(id);
    await this.assertSupplierReady(dto.supplier_id ?? supplier_id);
    return this.invoicing.update(id, dto, { correct_support: true });
  }

  async uploadAttachment(id: number, file?: Express.Multer.File) {
    if (!file) throw new VendixHttpException(ErrorCodes.MEDIA_FILE_REQUIRED_001);
    const content_type = file.mimetype?.toLowerCase() ?? '';
    if (!ATTACHMENT_TYPES.has(content_type)) {
      throw new VendixHttpException(
        ErrorCodes.VALIDATION_FILE_TYPE,
        'El soporte del proveedor debe ser un PDF o una foto JPG o PNG.',
      );
    }
    const document = await this.findDocument(id);
    const { store } = document;
    const name = (file.originalname || 'soporte')
      .replace(/[^A-Za-z0-9._-]/g, '_')
      .replace(/\.{2,}/g, '.')
      .slice(-120);
    const key = await this.s3.uploadFile(
      file.buffer,
      `${this.s3_paths.buildSupportDocumentAttachmentPath(store.organizations, store, id)}/${Date.now()}-${name}`,
      content_type,
    );
    await this.prisma.invoices.update({
      where: { id },
      data: { supplier_attachment_key: key },
    });
    // El anterior se borra solo cuando el nuevo ya quedó guardado, y nunca si la
    // DIAN ya aceptó el documento: es parte de su respaldo.
    const previous = document.supplier_attachment_key;
    if (previous && document.status === 'accepted') {
      this.logger.log(
        `Support document #${id}: attachment replaced after acceptance; previous kept at ${previous}`,
      );
    } else if (previous && previous !== key) {
      await this.s3.deleteFile(previous).catch((error: Error) =>
        this.logger.warn(
          `Previous attachment of support document #${id} not deleted: ${error?.message}`,
        ),
      );
    }
    return { has_attachment: true };
  }

  /** Enlace temporal al soporte del proveedor. */
  async getAttachment(id: number): Promise<{ url: string }> {
    const { supplier_attachment_key } = await this.findDocument(id);
    if (!supplier_attachment_key) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'Este documento no tiene el soporte del proveedor adjunto.',
      );
    }
    return { url: await this.s3.getPresignedUrl(supplier_attachment_key) };
  }

  /** Declaraciones cerradas que una nota de ajuste ya no recalcula. */
  async closedDeclarations(id: number) {
    const document = await this.findDocument(id);
    if (!document.accounting_entity_id) return [];
    return findClosedDeclarationsOfInvoice(
      this.prisma.withoutScope() as never,
      {
        id,
        organization_id: document.organization_id,
        accounting_entity_id: document.accounting_entity_id,
      },
    );
  }

  /** Con el alcance de la tienda: el documento de otra tienda no existe. */
  private async findDocument(id: number) {
    const document = await this.prisma.invoices.findFirst({
      where: {
        id,
        invoice_type: {
          in: ['support_document', 'support_adjustment_note', 'purchase_invoice'],
        },
      },
      select: {
        id: true,
        status: true,
        supplier_id: true,
        organization_id: true,
        accounting_entity_id: true,
        supplier_attachment_key: true,
        store: {
          select: {
            id: true,
            slug: true,
            organizations: { select: { id: true, slug: true } },
          },
        },
      },
    });
    if (!document) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'El documento soporte no existe.',
      );
    }
    return document;
  }
}
