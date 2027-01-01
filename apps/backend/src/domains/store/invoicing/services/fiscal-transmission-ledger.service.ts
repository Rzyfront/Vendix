import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { ProviderResponse } from '../providers/invoice-provider.interface';

type FiscalDocumentType =
  | 'sales_invoice'
  | 'credit_note'
  | 'debit_note'
  | 'support_document'
  | 'support_adjustment_note';

const TRANSMISSION_ERROR = 'FISCAL_TRANSMISSION_ERROR';
const SUBMISSION_CLAIM_STALE_MS = 3 * 60_000;

@Injectable()
export class FiscalTransmissionLedgerService {
  constructor(private readonly prisma: StorePrismaService) {}

  async ensureInvoiceTransmission(params: {
    invoice: any;
    provider_data: unknown;
    dian_configuration_id?: number | null;
    user_id?: number | null;
    /** Documento rechazado que se corrigió: reenvía contenido nuevo con su número. */
    allow_corrected_payload?: boolean;
    /** Lo mismo, solo si el intento anterior falló sin dejar llave fiscal. */
    allow_corrected_unsent?: boolean;
  }) {
    const document_type = this.invoiceDocumentType(params.invoice.invoice_type);
    const accounting_entity_id = params.invoice.accounting_entity_id;
    if (!accounting_entity_id) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_CONFIG_INCOMPLETE,
        'Invoice has no fiscal accounting entity.',
        { invoice_id: params.invoice.id },
      );
    }

    const idempotency_key = this.invoiceIdempotencyKey(params.invoice);
    // `hashablePayload` saca `contingency_type` ANTES de hashear: ver su
    // docblock. El resto del payload sí viaja crudo — es lo que de verdad
    // protege contra un reintento que cambió importes o líneas por debajo.
    const request_hash = this.hash(this.hashablePayload(params.provider_data));
    const client = this.prisma.withoutScope();
    const existing = await client.fiscal_transmissions.findFirst({
      where: {
        accounting_entity_id,
        document_type,
        idempotency_key,
      },
    });

    if (existing) {
      const corrected =
        (params.allow_corrected_payload === true &&
          ['rejected', 'error'].includes(existing.transmission_status)) ||
        (params.allow_corrected_unsent === true &&
          this.failedWithoutKey(params.invoice, existing));
      if (
        existing.request_hash &&
        existing.request_hash !== request_hash &&
        !corrected
      ) {
        throw new VendixHttpException(
          ErrorCodes.FISCAL_IDEMPOTENCY_CONFLICT,
          'The fiscal retry payload does not match the original transmission.',
          {
            invoice_id: params.invoice.id,
            fiscal_transmission_id: existing.id,
          },
        );
      }

      if (['accepted', 'cancelled'].includes(existing.transmission_status)) {
        throw new VendixHttpException(
          ErrorCodes.FISCAL_IDEMPOTENCY_CONFLICT,
          'The fiscal transmission is already in a terminal state and cannot be resubmitted.',
          {
            invoice_id: params.invoice.id,
            fiscal_transmission_id: existing.id,
            transmission_status: existing.transmission_status,
          },
        );
      }

      // Una fila `submitted` esta en vuelo hacia la DIAN: NO se reinicia a
      // `queued` (eso permitia a un segundo llamador colarse). La reserva la
      // decide `claimSubmission` de forma atomica.
      if (existing.transmission_status === 'submitted') {
        return existing;
      }

      return client.fiscal_transmissions.update({
        where: { id: existing.id },
        data: {
          ...(corrected ? { request_hash } : {}),
          transmission_status:
            existing.transmission_status === 'error' ? 'retrying' : 'queued',
          retry_count:
            existing.transmission_status === 'error'
              ? { increment: 1 }
              : existing.retry_count,
          last_retry_at:
            existing.transmission_status === 'error' ? new Date() : undefined,
          updated_at: new Date(),
        },
      });
    }

    return client.fiscal_transmissions.create({
      data: {
        organization_id: params.invoice.organization_id,
        store_id: params.invoice.store_id,
        accounting_entity_id,
        dian_configuration_id: params.dian_configuration_id ?? null,
        document_type,
        source_type: 'invoice',
        source_id: params.invoice.id,
        document_number: params.invoice.invoice_number,
        idempotency_key,
        request_hash,
        transmission_status: 'queued',
        dian_status: 'pending',
        accounting_status: 'blocked',
        created_by_user_id: params.user_id ?? null,
      },
    });
  }

  /**
   * El intento falló al prepararlo (certificado, firma): no hay llave ni
   * respuesta de la DIAN por la que preguntar, así que su contenido se puede
   * corregir. Un envío sin respuesta sí guarda su llave y no entra aquí.
   */
  failedWithoutKey(
    invoice: { cufe?: string | null },
    transmission: {
      transmission_status: string;
      error_code?: string | null;
      cuds?: string | null;
      tracking_id?: string | null;
    },
  ): boolean {
    return (
      transmission.transmission_status === 'error' &&
      transmission.error_code === TRANSMISSION_ERROR &&
      !transmission.cuds &&
      !transmission.tracking_id &&
      !invoice.cufe
    );
  }

  async findAcceptedInvoiceTransmission(invoice: any) {
    if (!invoice.accounting_entity_id) return null;
    return this.prisma.withoutScope().fiscal_transmissions.findFirst({
      where: {
        organization_id: invoice.organization_id,
        accounting_entity_id: invoice.accounting_entity_id,
        source_type: 'invoice',
        source_id: invoice.id,
        document_type: this.invoiceDocumentType(invoice.invoice_type),
        transmission_status: 'accepted',
        dian_status: 'accepted',
      },
      orderBy: { accepted_at: 'desc' },
    });
  }

  /**
   * Reserva atomica de la transmision. Un unico llamador gana el `updateMany`;
   * los demas reciben FISCAL_SEND_IN_PROGRESS. Una reserva `submitted` mas vieja
   * que SUBMISSION_CLAIM_STALE_MS se considera abandonada y puede reclamarse.
   */
  async claimSubmission(transmission_id: number): Promise<void> {
    const client = this.prisma.withoutScope();
    const result = await client.fiscal_transmissions.updateMany({
      where: {
        id: transmission_id,
        OR: [
          {
            transmission_status: {
              in: [
                'queued',
                'retrying',
                'error',
                'rejected',
                'draft',
                'signing',
                'signed',
              ],
            },
          },
          {
            transmission_status: 'submitted',
            sent_at: { lt: new Date(Date.now() - SUBMISSION_CLAIM_STALE_MS) },
          },
        ],
      },
      data: {
        transmission_status: 'submitted',
        sent_at: new Date(),
        updated_at: new Date(),
      },
    });

    if (result.count === 1) return;

    const current = await client.fiscal_transmissions.findFirst({
      where: { id: transmission_id },
      select: { transmission_status: true },
    });
    if (
      current &&
      ['accepted', 'cancelled'].includes(current.transmission_status)
    ) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_IDEMPOTENCY_CONFLICT,
        'The fiscal transmission cannot be submitted from its current terminal state.',
        {
          fiscal_transmission_id: transmission_id,
          transmission_status: current.transmission_status,
        },
      );
    }
    throw new VendixHttpException(
      ErrorCodes.FISCAL_SEND_IN_PROGRESS,
      undefined,
      { fiscal_transmission_id: transmission_id },
    );
  }

  /** @deprecated usar claimSubmission. */
  async markSubmitted(transmission_id: number): Promise<void> {
    return this.claimSubmission(transmission_id);
  }

  /** La DIAN recibió el documento y aún no da resultado: sigue en curso. */
  async markInProcess(
    transmission_id: number,
    response: ProviderResponse,
  ): Promise<void> {
    await this.prisma.withoutScope().fiscal_transmissions.update({
      where: { id: transmission_id },
      data: {
        dian_status: 'pending',
        tracking_id: response.tracking_id,
        cufe: response.cufe,
        cude: response.cude,
        cuds: response.cuds,
        cune: response.cune,
        qr_code: response.qr_code,
        xml_document: response.xml_document,
        provider_response: this.providerEvidence(response),
        updated_at: new Date(),
      },
    });
  }

  /**
   * Un único llamador puede aplicar el resultado de un documento en proceso:
   * dos consultas a la vez no contabilizan la compra dos veces. Guarda la llave
   * aceptada para poder terminar si el proceso se corta enseguida.
   */
  async claimAcceptance(
    transmission_id: number,
    accepted: { cuds: string; tracking_id: string },
  ): Promise<boolean> {
    const result = await this.prisma
      .withoutScope()
      .fiscal_transmissions.updateMany({
        where: {
          id: transmission_id,
          transmission_status: { notIn: ['accepted', 'cancelled'] },
        },
        data: {
          ...accepted,
          transmission_status: 'accepted',
          dian_status: 'accepted',
          accepted_at: new Date(),
          updated_at: new Date(),
        },
      });
    return result.count === 1;
  }

  /** Suelta una reserva que no llegó a transmitirse. */
  async releaseSubmission(transmission_id: number): Promise<void> {
    await this.prisma.withoutScope().fiscal_transmissions.updateMany({
      where: { id: transmission_id, transmission_status: 'submitted' },
      data: { transmission_status: 'rejected', updated_at: new Date() },
    });
  }

  /**
   * La DIAN no respondió: pudo haber aceptado el documento. Guarda la llave y el
   * XML de ESTE intento para preguntarle por él antes de cambiar nada.
   */
  async markUnanswered(
    transmission_id: number,
    error: unknown,
    response: ProviderResponse,
  ): Promise<void> {
    await this.markError(transmission_id, error);
    await this.prisma.withoutScope().fiscal_transmissions.updateMany({
      where: { id: transmission_id, transmission_status: 'error' },
      data: {
        tracking_id: response.tracking_id,
        cuds: response.cuds,
        qr_code: response.qr_code,
        xml_document: response.xml_document,
        provider_response: this.providerEvidence(response),
      },
    });
  }

  async findInvoiceTransmission(invoice: { id: number; organization_id: number }) {
    return this.prisma.withoutScope().fiscal_transmissions.findFirst({
      where: {
        organization_id: invoice.organization_id,
        source_type: 'invoice',
        source_id: invoice.id,
      },
      orderBy: { id: 'desc' },
    });
  }

  async markAccepted(
    transmission_id: number,
    response: ProviderResponse,
  ): Promise<void> {
    const updated = await this.prisma.withoutScope().fiscal_transmissions.update({
      where: { id: transmission_id },
      data: {
        transmission_status: 'accepted',
        dian_status: 'accepted',
        accounting_status: 'provisional',
        tracking_id: response.tracking_id,
        cufe: response.cufe,
        cude: response.cude,
        cuds: response.cuds,
        cune: response.cune,
        qr_code: response.qr_code,
        xml_document: response.xml_document,
        pdf_url: response.pdf_url,
        xml_hash: response.xml_document
          ? this.hash(response.xml_document)
          : undefined,
        provider_response: this.providerEvidence(response),
        accepted_at: new Date(),
        updated_at: new Date(),
      },
    });
    await this.createEvidence(updated, response);
  }

  async markRejected(
    transmission_id: number,
    response: ProviderResponse,
  ): Promise<void> {
    await this.prisma.withoutScope().fiscal_transmissions.update({
      where: { id: transmission_id },
      data: {
        transmission_status: 'rejected',
        dian_status: 'rejected',
        accounting_status: 'blocked',
        tracking_id: response.tracking_id,
        cufe: response.cufe,
        cude: response.cude,
        cuds: response.cuds,
        cune: response.cune,
        qr_code: response.qr_code,
        xml_document: response.xml_document,
        pdf_url: response.pdf_url,
        provider_response: this.providerEvidence(response),
        error_message: response.message,
        rejected_at: new Date(),
        updated_at: new Date(),
      },
    });
  }

  async markError(
    transmission_id: number,
    error: unknown,
    error_code = TRANSMISSION_ERROR,
  ): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    await this.prisma.withoutScope().fiscal_transmissions.updateMany({
      where: {
        id: transmission_id,
        transmission_status: { notIn: ['accepted', 'cancelled'] },
      },
      data: {
        transmission_status: 'error',
        dian_status: 'error',
        accounting_status: 'blocked',
        error_code,
        error_message: message,
        updated_at: new Date(),
      },
    });
  }

  private async createEvidence(transmission: any, response: ProviderResponse) {
    const data: any[] = [];
    if (response.xml_document) {
      data.push(this.evidence(transmission, 'xml_signed', response.xml_document));
    }
    if (response.pdf_url) {
      data.push(this.evidence(transmission, 'pdf', response.pdf_url));
    }
    if (response.qr_code) {
      data.push(this.evidence(transmission, 'qr', response.qr_code));
    }
    data.push(this.evidence(transmission, 'dian_response', response));

    await this.prisma.withoutScope().fiscal_evidences.createMany({
      data,
      skipDuplicates: true,
    });
  }

  private evidence(transmission: any, evidence_type: string, value: unknown) {
    return {
      organization_id: transmission.organization_id,
      store_id: transmission.store_id,
      accounting_entity_id: transmission.accounting_entity_id,
      fiscal_transmission_id: transmission.id,
      evidence_type,
      content_hash: this.hash(value),
      metadata: typeof value === 'string' ? { value } : (value as any),
      created_by_user_id: transmission.created_by_user_id,
    };
  }

  private invoiceDocumentType(invoice_type: string): FiscalDocumentType {
    if (invoice_type === 'purchase_invoice') return 'support_document';
    if (invoice_type === 'export_invoice') return 'sales_invoice';
    return invoice_type as FiscalDocumentType;
  }

  private invoiceIdempotencyKey(invoice: any): string {
    return `invoice:${invoice.id}:${invoice.invoice_type}:${invoice.invoice_number}`;
  }

  private providerEvidence(response: ProviderResponse) {
    return {
      success: response.success,
      tracking_id: response.tracking_id,
      cufe: response.cufe ?? null,
      cude: response.cude ?? null,
      cuds: response.cuds ?? null,
      cune: response.cune ?? null,
      qr_code: response.qr_code ?? null,
      xml_document: response.xml_document ?? null,
      pdf_url: response.pdf_url ?? null,
      message: response.message ?? null,
      provider_data: response.provider_data ?? null,
    };
  }

  private hash(value: unknown): string {
    const payload =
      typeof value === 'string' ? value : JSON.stringify(value ?? null);
    return createHash('sha256').update(payload).digest('hex');
  }

  /**
   * Lo que SÍ debe permanecer estable entre intentos de la MISMA factura, para
   * que la comparación de hash siga cazando lo que tiene que cazar —un
   * `provider_data` que cambió de verdad (importes, líneas, adquiriente) entre
   * un intento y el siguiente— sin cazar también un reintento LEGÍTIMO.
   *
   * `contingency_type` es el único campo de `provider_data` que
   * `InvoiceFlowService.send()` llena a partir de `invoice.contingency_type`,
   * y ese campo pasa de `undefined` a `'04'` DESPUÉS del primer intento —lo
   * pone `handleContingency` cuando la DIAN no respondió—. El reintento que
   * declara Tipo 04 (Anexo Técnico 1.9 §12.2) es EXACTAMENTE lo que se espera
   * que pase distinto la segunda vez, no evidencia de que el documento cambió
   * bajo cuerda. Sin esta exclusión, `ensureInvoiceTransmission` comparaba el
   * hash del primer intento (sin `contingency_type`) contra el del reintento
   * (con `'04'`) y lanzaba `FISCAL_IDEMPOTENCY_CONFLICT` sobre un reintento que
   * la propia DIAN exige — la guarda de fraude bloqueando el único camino legal
   * para salir de la contingencia.
   */
  private hashablePayload(value: unknown): unknown {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return value;
    }
    const { contingency_type, ...stable } = value as Record<string, unknown>;
    return stable;
  }
}
