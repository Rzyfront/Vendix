import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { PlatformOrgService } from '../../../../common/services/platform-org.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { WithholdingLine } from '../../../../common/interfaces/withholding-breakdown.interface';
import { DIAN_ID_TYPES } from '../../../store/invoicing/providers/dian-direct/constants/dian-document-types';
import { PlatformInvoicePdfService } from '../../subscriptions/fiscal/platform-invoice-pdf.service';
import { loadAdjustments } from './vendor-support-adjustment.records';
import { transmissionEnvironment } from './vendor-support-transmission-state';
import {
  VendorSupportItem,
  vendorSupportLines,
} from './vendor-support-document.rules';

/**
 * PDF del documento soporte aceptado. No necesita copia de los datos: un
 * documento aceptado ya no se puede editar. La resolución y la hora se leen del
 * XML firmado, que es lo que la DIAN validó.
 */
@Injectable()
export class VendorSupportPdfService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly platformOrgService: PlatformOrgService,
    private readonly platformPdf: PlatformInvoicePdfService,
  ) {}

  async render(id: number): Promise<{ buffer: Buffer; file_name: string }> {
    const { organization_id } =
      await this.platformOrgService.requirePlatformContext();
    const client = this.prisma.withoutScope();
    const doc = await client.vendor_support_documents.findFirst({
      where: { id, organization_id },
    });
    if (!doc) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'No se encontró el documento soporte.',
      );
    }
    const transmission = await client.fiscal_transmissions.findFirst({
      where: {
        organization_id,
        source_type: 'vendor_support_document',
        source_id: id,
        transmission_status: 'accepted',
      },
    });
    if (!transmission) {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        'El PDF se puede descargar cuando la DIAN acepta el documento soporte.',
      );
    }

    const xml = transmission.xml_document ?? '';
    const tag = (name: string) =>
      xml.match(new RegExp(`<${name}\\b[^>]*>([^<]*)</${name}>`))?.[1];
    const day = (value?: string | null) =>
      value?.slice(0, 10).split('-').reverse().join('/');
    const number = (value?: string) => (value ? Number(value) : undefined);

    const tax_rate = Number(doc.tax_rate ?? 0);
    const tax_amount = Number(doc.tax_amount ?? 0);
    const total = Number(doc.total);
    const subtotal = Number(doc.subtotal ?? total - tax_amount);
    const lines = Array.isArray(doc.items)
      ? vendorSupportLines(
          doc.items as unknown as VendorSupportItem[],
          tax_rate,
        ).map((line) => ({
          description: line.description,
          quantity: Number(line.quantity),
          unit_price: Number(line.unit_price),
          tax_amount: line.tax.toNumber(),
          total_amount: line.base.plus(line.tax).toNumber(),
        }))
      : [
          {
            description: doc.description ?? `Compra a ${doc.vendor_name}`,
            quantity: 1,
            unit_price: subtotal,
            tax_amount,
            total_amount: total,
          },
        ];
    const withholdings = (doc.withholdings ??
      []) as unknown as Array<WithholdingLine & { name?: string | null }>;
    const notes = [
      `Referencia de la compra: ${doc.invoice_number}`,
      doc.description,
      ...withholdings.map(
        (line) =>
          `Retención ${line.name ?? line.concept_code}: ${line.amount.toLocaleString('es-CO')}`,
      ),
    ].filter(Boolean);

    const buffer = await this.platformPdf.renderIssuedDocument({
      document_title:
        'DOCUMENTO SOPORTE EN ADQUISICIONES A NO OBLIGADOS A FACTURAR',
      counterparty_title: 'DATOS DEL PROVEEDOR',
      document_key_label: 'CUDS',
      validity_legend:
        transmissionEnvironment(transmission) === 'test'
          ? 'Documento de prueba (Sandbox DIAN), sin validez fiscal.'
          : 'Documento soporte validado por la DIAN.',
      invoice_type: 'support_document',
      invoice_number: transmission.document_number,
      issue_date: day(tag('cbc:IssueDate') ?? doc.issue_date.toISOString())!,
      issue_time: tag('cbc:IssueTime')?.slice(0, 8),
      due_date: day(doc.due_date?.toISOString()),
      resolution_number: tag('sts:InvoiceAuthorization'),
      resolution_prefix: tag('sts:Prefix'),
      resolution_range_from: number(tag('sts:From')),
      resolution_range_to: number(tag('sts:To')),
      resolution_valid_from: day(tag('cbc:StartDate')),
      resolution_valid_to: day(tag('cbc:EndDate')),
      ...this.vendorOf(doc),
      currency: doc.currency,
      notes: notes.join('\n'),
      items: lines.map((line) => ({
        ...line,
        discount_amount: 0,
        tax_label: tax_rate ? `IVA ${tax_rate}%` : null,
      })),
      taxes: tax_amount
        ? [
            {
              tax_name: 'IVA',
              tax_rate,
              taxable_amount: subtotal,
              tax_amount,
            },
          ]
        : [],
      money_decimals: 2,
      show_net_payable: true,
      subtotal_amount: subtotal,
      discount_amount: 0,
      tax_amount,
      withholding_amount: Number(doc.withholding_amount ?? 0),
      total_amount: total,
      payment_form: doc.payment_form ?? undefined,
      payment_method: doc.payment_means_code ?? undefined,
      cufe: transmission.cuds ?? undefined,
      qr_code: transmission.qr_code ?? undefined,
    });
    return { buffer, file_name: `${transmission.document_number}.pdf` };
  }

  /** QUI-1381: PDF de una nota de ajuste aceptada, con lo que se envió. */
  async renderAdjustment(
    id: number,
    note_id: number,
  ): Promise<{ buffer: Buffer; file_name: string }> {
    const { organization_id } =
      await this.platformOrgService.requirePlatformContext();
    const client = this.prisma.withoutScope();
    const doc = await client.vendor_support_documents.findFirst({
      where: { id, organization_id },
    });
    const note = (await loadAdjustments(client, organization_id, [id])).find(
      (own) => own.id === note_id,
    );
    if (!doc || !note) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'No se encontró la nota de ajuste.',
      );
    }
    const { row, snapshot } = note;
    if (row.transmission_status !== 'accepted') {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        'El PDF se puede descargar cuando la DIAN acepta la nota de ajuste.',
      );
    }
    const sent = snapshot.provider_data;
    const day = (value: string) => value.split('-').reverse().join('/');
    const [tax] = sent.taxes;
    const tax_rate = Number(tax?.tax_rate ?? 0);

    const buffer = await this.platformPdf.renderIssuedDocument({
      document_title: 'NOTA DE AJUSTE AL DOCUMENTO SOPORTE',
      counterparty_title: 'DATOS DEL PROVEEDOR',
      document_key_label: 'CUDS',
      validity_legend:
        transmissionEnvironment(row) === 'test'
          ? 'Documento de prueba (Sandbox DIAN), sin validez fiscal.'
          : 'Nota de ajuste validada por la DIAN.',
      invoice_type: 'support_adjustment_note',
      invoice_number: row.document_number,
      issue_date: day(sent.issue_date),
      issue_time: sent.issue_time?.slice(0, 8),
      ...this.vendorOf(doc),
      currency: doc.currency,
      notes: [
        `Documento soporte: ${sent.original_invoice_number} del ${day(sent.original_invoice_issue_date!)}`,
        `CUDS del documento soporte: ${sent.original_invoice_cufe}`,
        sent.notes,
        ...snapshot.withholdings
          .filter((line) => line.amount > 0)
          .map(
            (line) =>
              `Retención ${line.name ?? line.concept_code}: ${line.amount.toLocaleString('es-CO')}`,
          ),
      ].join('\n'),
      items: sent.items.map((line) => ({
        description: line.description,
        quantity: Number(line.quantity),
        unit_price: Number(line.unit_price),
        discount_amount: 0,
        tax_amount: Number(line.tax_amount),
        total_amount: Number(line.total_amount),
        tax_label: tax_rate ? `IVA ${tax_rate}%` : null,
      })),
      taxes: sent.taxes.map((line) => ({
        tax_name: line.tax_name,
        tax_rate,
        taxable_amount: Number(line.taxable_amount),
        tax_amount: Number(line.tax_amount),
      })),
      money_decimals: 2,
      show_net_payable: true,
      subtotal_amount: Number(snapshot.subtotal),
      discount_amount: 0,
      tax_amount: Number(snapshot.tax_amount),
      withholding_amount: Number(snapshot.withholding_amount),
      total_amount: Number(snapshot.total),
      cufe: row.cuds ?? undefined,
      qr_code: row.qr_code ?? undefined,
    });
    return { buffer, file_name: `${row.document_number}.pdf` };
  }

  private vendorOf(doc: Prisma.vendor_support_documentsGetPayload<object>) {
    return {
      customer_name: doc.vendor_name,
      customer_tax_id: doc.vendor_nit,
      customer_document_type: Object.entries(DIAN_ID_TYPES).find(
        ([, code]) => code === doc.vendor_document_type,
      )?.[0],
      customer_verification_digit: doc.vendor_nit_dv ?? undefined,
      customer_address:
        [
          doc.vendor_address,
          doc.vendor_city_name,
          doc.vendor_department_name,
          doc.vendor_country_code === 'CO' ? null : doc.vendor_country_code,
        ]
          .filter(Boolean)
          .join(', ') || undefined,
      customer_email: doc.vendor_email ?? undefined,
    };
  }
}
