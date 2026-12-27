import { Injectable, Logger } from '@nestjs/common';
import { dian_configurations } from '@prisma/client';
import * as zlib from 'zlib';
import {
  PayrollDianStatus,
  PayrollItemResult,
  PayrollProviderAdapter,
  PayrollProviderItem,
  PayrollProviderResponse,
  PayrollStatusResponse,
} from '../payroll-provider.interface';
import { DianSecretEnvelopeService } from '../../../../../common/services/dian-secret-envelope.service';
import { EncryptionService } from '../../../../../common/services/encryption.service';
import { S3Service } from '../../../../../common/services/s3.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { FiscalProductionReadinessService } from '../../../../store/invoicing/providers/fiscal-production-readiness.service';
import {
  DianSoapClient,
  DianSoapResult,
  WsSecurityCredentials,
} from '../../../../store/invoicing/providers/dian-direct/dian-soap.client';
import { DianResponseParserService } from '../../../../store/invoicing/providers/dian-direct/dian-response-parser.service';
import { DianXmlSignerService } from '../../../../store/invoicing/providers/dian-direct/dian-xml-signer.service';
import { DianConfigDecrypted } from '../../../../store/invoicing/providers/dian-direct/interfaces/dian-config.interface';
import {
  DEFAULT_STORE_TIMEZONE,
  dateOnlyString,
  localDateString,
} from '../../../../../common/utils/store-timezone.util';
import type { NominaSoftwareConfig } from './xml/nomina-document-body';
import { NominaIndividualBuilder } from './xml/nomina-individual.builder';
import { NominaAdjustmentBuilder } from './xml/nomina-adjustment.builder';
import {
  NominaDocumentData,
  NominaEmpleadorData,
  NominaTrabajadorData,
  NominaDevengadosData,
  NominaDeduccionesData,
  NominaPagoData,
} from './interfaces/nomina-data.interface';
import { readDocumentVerdict } from '../../dian-test-set/payroll-test-set-plan';
import { buildNominaFileName } from './nomina-file-naming';
import { sumNominaDeductions, sumNominaEarnings } from './nomina-totals';
import { resolveTenantFiscalIdentity } from '@common/helpers/fiscal-identity.helper';
import {
  CONTRACT_TYPE_MAP,
  DOCUMENT_TYPE_MAP,
  WORKER_TYPE_MAP,
  PAYMENT_METHOD_MAP,
  PAYROLL_PERIOD_MAP,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_LANGUAGE,
  REAL_ADJUSTMENT_PREFIX,
  REAL_PAYROLL_PREFIX,
} from './constants/nomina-codes';

/** Result of sending one payroll document, or its adjustment note. */
export interface PayrollDocumentResult {
  success: boolean;
  dian_status: PayrollDianStatus;
  tracking_id: string;
  cune?: string;
  xml?: string;
  message?: string;
  /** Number and date the DIAN knows this document by. */
  document_number?: string;
  generation_date?: string;
  /** Type of the accepted note, which may be one sent before. */
  adjustment_type?: '1' | '2';
}

/** Audit status of a document that went out and has no verdict yet. */
const AUDIT_UNCONFIRMED = 'pending';

/** The DIAN does not know the document that was asked for. */
const NOT_FOUND_CODE = '66';

/** An earlier transmission, read back from its audit log. */
interface EarlierAttempt {
  audit_id: number;
  cune: string;
  document_number: string;
  generation_date: string;
  adjustment_type?: '1' | '2';
  xml?: string;
}

const toEarlierAttempt = (row: {
  id: number;
  cufe: string | null;
  document_number: string | null;
  request_xml: string | null;
}): EarlierAttempt | null => {
  // `FechaGen="…"`, never the `FechaGenPred` of the document a note cites.
  const generation_date = row.request_xml?.match(/\bFechaGen="([^"]+)"/)?.[1];
  if (!row.cufe || !row.document_number || !generation_date) return null;
  const note_type = row.request_xml?.match(/<TipoNota>([12])<\/TipoNota>/)?.[1];
  return {
    audit_id: row.id,
    cune: row.cufe,
    document_number: row.document_number,
    generation_date,
    adjustment_type: note_type as '1' | '2' | undefined,
    xml: row.request_xml ?? undefined,
  };
};

const isAttempt = (attempt: EarlierAttempt | null): attempt is EarlierAttempt =>
  attempt !== null;

/** Above this, in pesos, the difference is not rounding. */
const NET_PAY_TOLERANCE = 1;

/** The payroll document an adjustment note replaces or deletes. */
export interface PayrollPredecessor {
  cune: string;
  document_number: string;
  generation_date: string;
  /** "1" = replace, "2" = delete */
  adjustment_type: '1' | '2';
}

/** A payroll document of the DIAN test set, always fictional. */
export interface PayrollTestDocument {
  prefix: string;
  consecutive: string;
  data: Pick<
    NominaDocumentData,
    'worker' | 'payment' | 'earnings' | 'deductions' | 'payroll_period' | 'notes'
  > & { settlement_start: string; settlement_end: string };
  predecessor?: PayrollPredecessor;
}

/** Signs and sends test-set documents with one payroll configuration. */
export interface PayrollTestSession {
  /** Where the employer is: the fictional employee works there. */
  location: { department: string; city: string; address: string };
  prepare(document: PayrollTestDocument): Promise<PreparedPayrollDocument>;
  send(prepared: PreparedPayrollDocument): Promise<DianSoapResult>;
  getStatus(zip_key: string): Promise<DianSoapResult>;
}

/** A document already built, signed and compressed, ready to transmit. */
export interface PreparedPayrollDocument {
  document_number: string;
  generation_date: string;
  cune: string;
  signed_xml: string;
  zip_name: string;
  zip_base64: string;
}

/**
 * DIAN DSPNE (Documento Soporte de Pago de Nomina Electronica) provider.
 *
 * Sends electronic payroll documents to DIAN using the existing
 * SOAP client and XML signer from the invoicing module.
 *
 * Flow per employee:
 * 1. Load DIAN config (configuration_type = 'payroll')
 * 2. Map employee data to NominaIndividual XML structure
 * 3. Build XML with NominaIndividualBuilder
 * 4. Sign XML with .p12 certificate
 * 5. ZIP + base64 encode
 * 6. Send via SOAP (SendNominaSync)
 * 7. Parse response and log result
 */
@Injectable()
export class DianPayrollProvider implements PayrollProviderAdapter {
  private readonly logger = new Logger(DianPayrollProvider.name);
  /** Pure parser, without dependencies: same reading of rule 90 as invoices. */
  private readonly response_parser = new DianResponseParserService();

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly encryption: EncryptionService,
    private readonly s3_service: S3Service,
    private readonly soap_client: DianSoapClient,
    private readonly xml_signer: DianXmlSignerService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly readiness: FiscalProductionReadinessService,
    private readonly secret_envelope: DianSecretEnvelopeService,
  ) {}

  async sendPayroll(payroll_data: {
    payroll_run_id: number;
    payroll_number: string;
    period_start: Date;
    period_end: Date;
    frequency?: string;
    items: PayrollProviderItem[];
    on_result?: (result: PayrollItemResult) => Promise<void>;
  }): Promise<PayrollProviderResponse> {
    const start_time = Date.now();
    const config = await this.loadPayrollConfig();

    try {
      // Load employer data from the fiscal accounting entity.
      const employer = await this.loadEmployerData(config);

      // Download certificate once for all items
      const cert_buffer = await this.downloadCertificate(config);

      const results: PayrollItemResult[] = [];

      let first_tracking_id = '';
      let first_cune = '';
      let first_xml = '';

      // Each employee generates a separate DSPNE document
      for (let i = 0; i < payroll_data.items.length; i++) {
        const item = payroll_data.items[i];

        try {
          const result = await this.processEmployeePayroll(
            item,
            payroll_data,
            config,
            employer,
            cert_buffer,
          );

          results.push({
            employee_document: item.document_number,
            success: result.success,
            dian_status: result.dian_status,
            cune: result.cune,
            message: result.message,
            // An adjustment note must name both to reference this document.
            document_number: result.document_number,
            generation_date: result.generation_date,
          });

          if (!first_tracking_id) {
            first_tracking_id = result.tracking_id;
            first_cune = result.cune || '';
            first_xml = result.xml || '';
          }
        } catch (error) {
          this.logger.error(
            `Failed to process payroll for employee ${item.document_number}: ${error.message}`,
          );
          results.push({
            employee_document: item.document_number,
            success: false,
            dian_status: 'error',
            message: error.message,
          });
        }
        await payroll_data.on_result?.(results[results.length - 1]);
      }

      const all_success = results.every((r) => r.success);
      const success_count = results.filter((r) => r.success).length;
      const pending_count = results.filter(
        (r) => r.dian_status === 'pending',
      ).length;

      return {
        success: all_success,
        tracking_id: first_tracking_id,
        cune: first_cune,
        xml_document: first_xml,
        message: all_success
          ? `Nomina enviada exitosamente: ${success_count}/${results.length} documentos aceptados`
          : `Nomina con errores: ${success_count}/${results.length} documentos aceptados` +
            (pending_count ? `, ${pending_count} sin confirmar` : ''),
        raw_response: {
          results,
          duration_ms: Date.now() - start_time,
        },
      };
    } catch (error) {
      this.logger.error(`Failed to send payroll to DIAN: ${error.message}`);
      throw error;
    }
  }

  async checkStatus(tracking_id: string): Promise<PayrollStatusResponse> {
    const config = await this.loadPayrollConfig();

    const ws_credentials = await this.loadWsCredentials(config);

    const dian_response = await this.soap_client.getStatus(
      tracking_id,
      config.environment,
      ws_credentials,
    );

    // No answer, a service fault or «in process» is not a rejection.
    const verdict = readDocumentVerdict(dian_response);

    return {
      tracking_id,
      status: verdict?.status ?? 'pending',
      message:
        verdict?.status === 'rejected'
          ? verdict.messages.join('; ')
          : dian_response.status_message,
      raw_response: {
        status_code: dian_response.status_code,
        raw: dian_response.raw_response,
      },
    };
  }

  /**
   * Sends a DSPNE Nota de Ajuste (tipo 103) to DIAN.
   * References the CUNE of the original payroll document being adjusted.
   *
   * @param adjustment_type "1" = replace, "2" = delete
   */
  async sendAdjustment(
    item: PayrollProviderItem,
    payroll_data: {
      payroll_run_id: number;
      payroll_number: string;
      period_start: Date;
      period_end: Date;
      frequency?: string;
    },
    predecessor: PayrollPredecessor,
  ): Promise<PayrollDocumentResult> {
    const config = await this.loadPayrollConfig();
    const employer = await this.loadEmployerData(config);
    const cert_buffer = await this.downloadCertificate(config);

    // Every note has a new number, so the DIAN would take a repeated one as
    // another note: the ones without an answer are settled first.
    const earlier = await this.settleEarlier(
      await this.findEarlierNotes(config.id, item.payroll_item_id, predecessor),
      config,
      await this.loadWsCredentials(config),
    );
    if (earlier.accepted) {
      return this.acceptedResult(
        earlier.accepted,
        `La nota ${earlier.accepted.document_number}, enviada antes, sí quedó aceptada por la DIAN. No se envió otra.`,
      );
    }
    if (earlier.unanswered) {
      return {
        success: false,
        dian_status: 'pending',
        tracking_id: '',
        message:
          'La DIAN todavía no confirma la nota que enviaste antes. No se envió otra para no repetirla; vuelve a intentarlo en unos minutos.',
      };
    }

    const nomina_data = this.buildItemDocument(item, payroll_data, employer, {
      prefix: REAL_ADJUSTMENT_PREFIX,
      consecutive: await this.nextAdjustmentConsecutive(item.payroll_item_id),
    });
    // A deletion states no amounts.
    if (predecessor.adjustment_type !== '2') {
      this.assertSameNetPay(item, nomina_data);
    }
    return this.signAndSend(nomina_data, config, cert_buffer, predecessor);
  }

  /**
   * Emits one NominaIndividual that arrives already liquidated (public API,
   * `/api/v1/payroll-documents`): no calculation here, the partner's
   * earnings and deductions go into the XML as they are. Same engine as the
   * ERP run: payroll DIAN configuration of the fiscal entity, employer from
   * that entity, `signAndSend` (build, sign, SendNominaSync, audit log).
   *
   * A DIAN rejection resolves with `success: false`, and so does a document
   * without a verdict (`dian_status` tells them apart); a missing
   * configuration or certificate throws.
   */
  async sendLiquidatedDocument(input: {
    prefix: string;
    consecutive: string;
    period_start: Date;
    period_end: Date;
    /** DIAN PeriodoNomina code (1..6). */
    payroll_period: string;
    worker: NominaTrabajadorData;
    payment: NominaPagoData;
    earnings: NominaDevengadosData;
    deductions: NominaDeduccionesData;
  }): Promise<PayrollDocumentResult> {
    const config = await this.loadPayrollConfig();
    const employer = await this.loadEmployerData(config);
    const cert_buffer = await this.downloadCertificate(config);

    const nomina_data = this.composeDocument(
      {
        worker: input.worker,
        payment: input.payment,
        earnings: input.earnings,
        deductions: input.deductions,
        payroll_period: input.payroll_period,
        settlement_start: this.civilDate(input.period_start),
        settlement_end: this.civilDate(input.period_end),
      },
      employer,
      { prefix: input.prefix, consecutive: input.consecutive },
    );
    return this.signAndSend(nomina_data, config, cert_buffer);
  }

  // ─── Private Helpers ───────────────────────────────────────

  /**
   * Processes a single employee's payroll document.
   * Builds XML, signs it, compresses, and sends to DIAN.
   */
  private async processEmployeePayroll(
    item: PayrollProviderItem,
    payroll_data: {
      payroll_run_id: number;
      payroll_number: string;
      period_start: Date;
      period_end: Date;
      frequency?: string;
    },
    config: DianConfigDecrypted,
    employer: NominaEmpleadorData,
    cert_buffer: Buffer | null,
  ): Promise<PayrollDocumentResult> {
    // The number comes from the payroll item itself: it is unique, it never
    // moves, and resending a rejected document keeps it.
    const nomina_data = this.buildItemDocument(item, payroll_data, employer, {
      prefix: REAL_PAYROLL_PREFIX,
      consecutive: String(item.payroll_item_id),
    });
    this.assertSameNetPay(item, nomina_data);
    return this.signAndSend(nomina_data, config, cert_buffer);
  }

  /** The DIAN must be told exactly what the employee was paid. */
  private assertSameNetPay(
    item: PayrollProviderItem,
    document: NominaDocumentData,
  ): void {
    if (Math.abs(document.net_amount - item.net_pay) <= NET_PAY_TOLERANCE) {
      return;
    }
    throw new VendixHttpException(
      ErrorCodes.PAYROLL_STATUS_001,
      `El pago de ${item.first_name} ${item.last_name} no se envió: el documento para la DIAN daría un neto de ${document.net_amount.toFixed(2)} y en la nómina se pagan ${item.net_pay.toFixed(2)}. Revisa sus deducciones.`,
    );
  }

  /** Maps one payroll item to the document the DIAN receives. */
  private buildItemDocument(
    item: PayrollProviderItem,
    payroll_data: {
      period_start: Date;
      period_end: Date;
      frequency?: string;
    },
    employer: NominaEmpleadorData,
    numbering: { prefix: string; consecutive: string },
  ): NominaDocumentData {
    const worker = this.mapWorkerData(item, employer);
    const settlement_end = this.civilDate(payroll_data.period_end);
    return this.composeDocument(
      {
        worker,
        payment: this.mapPayment(item),
        earnings: this.mapEarnings(item),
        deductions: this.mapDeductions(item),
        payroll_period: PAYROLL_PERIOD_MAP[payroll_data.frequency ?? 'monthly'] ?? '5',
        settlement_start: this.civilDate(payroll_data.period_start),
        settlement_end,
      },
      employer,
      numbering,
    );
  }

  /** Totals, worked time and place of generation: same for every document. */
  private composeDocument(
    data: PayrollTestDocument['data'],
    employer: NominaEmpleadorData,
    numbering: { prefix: string; consecutive: string },
  ): NominaDocumentData {
    const { settlement_start, settlement_end, ...payment_data } = data;
    const total_earnings = this.sumEarnings(data.earnings);
    const total_deductions = this.sumDeductions(data.deductions);
    return {
      ...numbering,
      ...payment_data,
      period: {
        hire_date: data.worker.hire_date,
        settlement_start,
        settlement_end,
        worked_time: this.calculateWorkedTime(
          data.worker.hire_date,
          settlement_end,
          data.worker.termination_date,
        ),
        generation_date: this.formatDate(new Date()),
      },
      location: {
        country: DEFAULT_COUNTRY_CODE,
        department: employer.department,
        city: employer.city,
        language: DEFAULT_LANGUAGE,
      },
      employer,
      total_earnings,
      total_deductions,
      net_amount: total_earnings - total_deductions,
    };
  }

  /**
   * Own consecutive of the adjustment notes: the payroll item plus a two-digit
   * sequence, because one payment can be adjusted more than once and the DIAN
   * accepts each number a single time.
   */
  private async nextAdjustmentConsecutive(
    payroll_item_id: number,
  ): Promise<string> {
    const base = `${REAL_ADJUSTMENT_PREFIX}${payroll_item_id}`;
    const sent = await this.prisma.dian_audit_logs.findMany({
      where: {
        action: 'send_payroll_adjustment',
        document_number: { startsWith: base },
      },
      select: { document_number: true },
    });
    const last = sent.reduce((max, { document_number }) => {
      const sequence = document_number?.slice(base.length) ?? '';
      return /^\d{2}$/.test(sequence) ? Math.max(max, Number(sequence)) : max;
    }, 0);
    if (last >= 99) {
      throw new Error(
        'Este pago ya tiene 99 notas de ajuste; no se pueden enviar más.',
      );
    }
    return `${payroll_item_id}${String(last + 1).padStart(2, '0')}`;
  }

  private async downloadCertificate(
    config: DianConfigDecrypted,
  ): Promise<Buffer | null> {
    return config.certificate_s3_key
      ? this.s3_service.downloadImage(config.certificate_s3_key)
      : null;
  }

  /**
   * Builds, signs and compresses one document: `NominaIndividual` (102), or
   * its adjustment note (103) when there is a predecessor. Sends nothing.
   */
  private async prepareDocument(
    data: NominaDocumentData,
    config: DianConfigDecrypted,
    cert_buffer: Buffer | null,
    predecessor?: PayrollPredecessor,
  ): Promise<PreparedPayrollDocument> {
    const software: NominaSoftwareConfig = {
      software_id: config.software_id,
      software_pin: config.software_pin,
      nit: config.nit,
      nit_dv: config.nit_dv || '0',
      environment: config.environment === 'production' ? '1' : '2',
    };
    const { xml, cune } = predecessor
      ? NominaAdjustmentBuilder.build(data, software, predecessor)
      : NominaIndividualBuilder.build(data, software);

    let signed_xml = xml;
    if (
      cert_buffer &&
      (config.certificate_password || config.certificate_kms_key_id)
    ) {
      signed_xml = await this.xml_signer.sign(
        xml,
        cert_buffer,
        config.certificate_password ?? '',
        config.certificate_kms_key_id,
      );
    } else if (config.environment === 'production') {
      throw new Error(
        'A valid certificate is required to sign DIAN production payroll documents.',
      );
    } else {
      this.logger.warn('No certificate configured — unsigned DSPNE XML');
    }

    const name_parts = {
      nit: config.nit,
      issue_date: data.period.generation_date,
      consecutive: data.consecutive,
    };
    return {
      document_number: `${data.prefix}${data.consecutive}`,
      generation_date: data.period.generation_date,
      cune,
      signed_xml,
      zip_name: buildNominaFileName('z', name_parts),
      zip_base64: this.compressToZipBase64(
        signed_xml,
        buildNominaFileName(predecessor ? 'niae' : 'nie', name_parts),
      ),
    };
  }

  /**
   * Prepares one real document, sends it through SendNominaSync and writes its
   * audit log. Shared by the ERP run, its adjustment notes and the public API.
   *
   * Without a verdict there is no rejection: the document stays `pending`. A
   * payroll keeps its number, so before sending it again the DIAN is asked for
   * the attempts that got no answer, and rule 90 («procesado anteriormente»)
   * leads to the one it already has.
   */
  private async signAndSend(
    nomina_data: NominaDocumentData,
    config: DianConfigDecrypted,
    cert_buffer: Buffer | null,
    predecessor?: PayrollPredecessor,
  ): Promise<PayrollDocumentResult> {
    const credentials = await this.loadWsCredentials(config);
    const attempts = predecessor
      ? []
      : await this.findEarlierAttempts(
          config.id,
          `${nomina_data.prefix}${nomina_data.consecutive}`,
        );
    const earlier = await this.settleEarlier(attempts, config, credentials);
    if (earlier.accepted) return this.acceptedResult(earlier.accepted);
    if (earlier.unreachable) {
      const [last] = attempts;
      return {
        success: false,
        dian_status: 'pending',
        tracking_id: last.cune,
        cune: last.cune,
        xml: last.xml,
        document_number: last.document_number,
        generation_date: last.generation_date,
        message:
          'La DIAN no responde y falta confirmar el envío anterior. No se envió de nuevo; vuelve a intentarlo en unos minutos.',
      };
    }

    const prepared = await this.prepareDocument(
      nomina_data,
      config,
      cert_buffer,
      predecessor,
    );
    const { document_number, generation_date, cune, signed_xml } = prepared;
    const kind = predecessor ? 'Nota de ajuste' : 'Documento';

    // Written before sending: if the answer, or this process, is lost, the
    // CUNE to ask the DIAN for is already saved.
    const { id: audit_id } = await this.prisma.dian_audit_logs.create({
      data: {
        dian_configuration_id: config.id,
        action: predecessor ? 'send_payroll_adjustment' : 'send_payroll',
        document_type: predecessor
          ? 'nomina_individual_ajuste'
          : 'nomina_individual',
        document_number,
        request_xml: signed_xml,
        status: AUDIT_UNCONFIRMED,
        cufe: cune,
      },
    });
    const current: EarlierAttempt = {
      audit_id,
      cune,
      document_number,
      generation_date,
      adjustment_type: predecessor?.adjustment_type,
      xml: signed_xml,
    };

    const response = await this.soap_client.sendNominaSync(
      prepared.zip_base64,
      config.environment,
      credentials,
    );
    const verdict = readDocumentVerdict(response);
    const already_processed =
      verdict?.status === 'rejected' &&
      this.response_parser.parseApplicationResponse(response.raw_response)
        .already_processed;
    const reason = verdict?.messages.join('; ') || response.status_message;

    await this.updateAuditLog(audit_id, {
      status:
        verdict?.status === 'accepted'
          ? 'success'
          : verdict?.status === 'rejected' && !already_processed
            ? 'error'
            : AUDIT_UNCONFIRMED,
      response_xml: response.raw_response,
      error_message: verdict?.status === 'accepted' ? null : reason,
      duration_ms: response.duration_ms,
    });

    if (verdict?.status === 'accepted') return this.acceptedResult(current);

    const result = { success: false, xml: signed_xml, document_number, generation_date };
    // While an earlier send may have been accepted, this one rejects nothing.
    if (verdict && !already_processed && !earlier.unanswered) {
      return {
        ...result,
        dian_status: 'rejected',
        tracking_id: cune,
        cune,
        message: `${kind} rechazad${predecessor ? 'a' : 'o'}: ${reason}`,
      };
    }
    // The service refused the call (certificate, credentials): it did not get in.
    if (response.is_soap_fault) {
      return {
        ...result,
        dian_status: 'error',
        tracking_id: '',
        message: `La DIAN no recibió el documento: ${reason}`,
      };
    }

    const settled = await this.settleEarlier(
      [current, ...attempts],
      config,
      credentials,
    );
    if (settled.accepted) return this.acceptedResult(settled.accepted);
    // The number is taken and none of our documents has it: it is another's.
    if (already_processed && !settled.unanswered) {
      await this.updateAuditLog(audit_id, { status: 'error' });
      return {
        ...result,
        dian_status: 'rejected',
        tracking_id: cune,
        cune,
        message: `${kind} rechazad${predecessor ? 'a' : 'o'}: la DIAN ya tiene otro documento con el número ${document_number}.`,
      };
    }
    return {
      ...result,
      dian_status: 'pending',
      tracking_id: cune,
      cune,
      message:
        'La DIAN no confirmó si recibió el documento. Vuelve a enviarlo en unos minutos: primero se consulta y, si ya lo aceptó, no se repite.',
    };
  }

  private acceptedResult(
    document: EarlierAttempt,
    message = document.adjustment_type
      ? 'Nota de ajuste de nomina aceptada por la DIAN'
      : 'Documento de nomina aceptado por la DIAN',
  ): PayrollDocumentResult {
    return {
      success: true,
      dian_status: 'accepted',
      tracking_id: document.cune,
      cune: document.cune,
      xml: document.xml,
      document_number: document.document_number,
      generation_date: document.generation_date,
      adjustment_type: document.adjustment_type,
      message,
    };
  }

  /**
   * Asks the DIAN for each attempt until it finds the accepted one.
   * `unanswered`: at least one has no verdict and the DIAN did not say it does
   * not know it. `unreachable`: the DIAN could not be asked at all.
   */
  private async settleEarlier(
    attempts: EarlierAttempt[],
    config: DianConfigDecrypted,
    credentials: WsSecurityCredentials | undefined,
  ): Promise<{
    accepted?: EarlierAttempt;
    unanswered: boolean;
    unreachable: boolean;
  }> {
    let unanswered = false;
    for (const attempt of attempts) {
      const response = await this.soap_client.getStatus(
        attempt.cune,
        config.environment,
        credentials,
      );
      // It will not answer for the others either.
      if (response.failure_class) return { unanswered: true, unreachable: true };
      const verdict = readDocumentVerdict(response);
      if (verdict?.status === 'accepted') {
        await this.updateAuditLog(attempt.audit_id, {
          status: 'success',
          error_message: null,
        });
        return { accepted: attempt, unanswered: false, unreachable: false };
      }
      if (!verdict && response.status_code !== NOT_FOUND_CODE) unanswered = true;
    }
    return { unanswered, unreachable: false };
  }

  /** Attempts of one payroll number that may be in force, newest first. */
  private async findEarlierAttempts(
    dian_configuration_id: number,
    document_number: string,
  ): Promise<EarlierAttempt[]> {
    const rows = await this.prisma.dian_audit_logs.findMany({
      where: {
        dian_configuration_id,
        action: 'send_payroll',
        document_number,
        status: { in: [AUDIT_UNCONFIRMED, 'success'] },
      },
      orderBy: { id: 'desc' },
    });
    return rows.map(toEarlierAttempt).filter(isAttempt);
  }

  /** Notes of one payment sent after the document in force, newest first. */
  private async findEarlierNotes(
    dian_configuration_id: number,
    payroll_item_id: number,
    predecessor: PayrollPredecessor,
  ): Promise<EarlierAttempt[]> {
    const base = `${REAL_ADJUSTMENT_PREFIX}${payroll_item_id}`;
    const rows = await this.prisma.dian_audit_logs.findMany({
      where: {
        dian_configuration_id,
        action: 'send_payroll_adjustment',
        document_number: { startsWith: base },
        status: { in: [AUDIT_UNCONFIRMED, 'success'] },
      },
      orderBy: { id: 'desc' },
    });
    const own = rows.filter((row) =>
      /^\d{2}$/.test(row.document_number?.slice(base.length) ?? ''),
    );
    const in_force = own.findIndex((row) => row.cufe === predecessor.cune);
    return (in_force < 0 ? own : own.slice(0, in_force))
      .map(toEarlierAttempt)
      .filter(isAttempt);
  }

  /**
   * Session for the DIAN test set of ONE payroll configuration, already
   * authorized and read by the caller. Same employer, certificate and XML as a
   * real payroll, but always in the test environment and through
   * SendTestSetAsync: it touches no payroll run, payment or real consecutive.
   */
  async openTestSession(row: dian_configurations): Promise<PayrollTestSession> {
    const config: DianConfigDecrypted = {
      ...(await this.decryptConfig(row)),
      environment: 'test',
    };
    const test_set_id = config.test_set_id;
    const employer = await this.loadEmployerData(config);
    if (employer.nit.replace(/\D/g, '') !== config.nit.replace(/\D/g, '')) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_TEST_SET_009,
        'El NIT de tus datos fiscales no es el mismo de esta configuración. Corrígelo antes de enviar el set de pruebas.',
        { dian_configuration_id: config.id },
      );
    }
    const cert_buffer = await this.downloadCertificate(config);
    const credentials = await this.loadWsCredentials(config);
    if (!test_set_id || !cert_buffer || !credentials) {
      throw new Error(
        'La configuración de nómina no tiene set de pruebas o certificado.',
      );
    }

    return {
      location: {
        department: employer.department,
        city: employer.city,
        address: employer.address,
      },
      prepare: ({ prefix, consecutive, data, predecessor }) =>
        this.prepareDocument(
          this.composeDocument(data, employer, { prefix, consecutive }),
          config,
          cert_buffer,
          predecessor,
        ),
      send: async (prepared) => {
        const response = await this.soap_client.sendTestSetAsync(
          prepared.zip_base64,
          prepared.zip_name,
          test_set_id,
          'test',
          credentials,
        );
        await this.createAuditLog(config.id, {
          action: 'send_payroll_test_set',
          document_type: 'nomina_test_set',
          document_number: prepared.document_number,
          request_xml: prepared.signed_xml,
          response_xml: response.raw_response,
          status: response.zip_key ? 'success' : 'error',
          error_message: response.zip_key ? null : response.status_message,
          cufe: prepared.cune,
          duration_ms: response.duration_ms,
        });
        return response;
      },
      getStatus: (zip_key) =>
        this.soap_client.getStatusZip(zip_key, 'test', credentials),
    };
  }

  /**
   * Loads and decrypts the DIAN configuration for payroll.
   */
  private async loadPayrollConfig(): Promise<DianConfigDecrypted> {
    const context = RequestContextService.getContext();
    if (!context?.organization_id) {
      throw new Error('Organization context required for DIAN payroll operations');
    }
    const accounting_entity =
      await this.fiscalScope.resolveAccountingEntityForFiscal({
        organization_id: context.organization_id,
        store_id: context.store_id ?? null,
      });

    await this.readiness.resolveOwnSoftwareConfig({
      organization_id: context.organization_id,
      store_id: context.store_id ?? null,
      accounting_entity_id: accounting_entity.id,
      configuration_type: 'payroll',
      document_type: 'payroll',
    });

    const config = await this.prisma.dian_configurations.findFirst({
      where: {
        accounting_entity_id: accounting_entity.id,
        configuration_type: 'payroll',
        operation_mode: 'own_software',
        enablement_status: { in: ['testing', 'test_set_passed', 'enabled'] },
        ...(process.env.NODE_ENV === 'production' && {
          environment: 'production',
        }),
      },
      orderBy: [{ is_default: 'desc' }, { created_at: 'desc' }],
      // QUI-1439: registros completos del set de pruebas; aquí no se usan.
      omit: { enablement_evidence: true, last_test_result: true },
    });

    if (!config) {
      throw new Error(
        `No active DIAN payroll configuration for fiscal entity ${accounting_entity.id}`,
      );
    }

    return this.decryptConfig(config);
  }

  private async decryptConfig(
    config: dian_configurations,
  ): Promise<DianConfigDecrypted> {
    const software_pin = this.encryption.decrypt(config.software_pin_encrypted);
    const certificate_password = config.certificate_password_encrypted
      ? this.encryption.decrypt(config.certificate_password_encrypted)
      : null;

    // Opportunistic hardening at the only point that holds the plaintext. Never
    // throws, so a payroll transmission cannot fail because of it.
    await this.secret_envelope.upgradeInPlace(
      config.id,
      config,
      { software_pin, certificate_password },
    );

    return {
      id: config.id,
      organization_id: config.organization_id,
      store_id: config.store_id,
      accounting_entity_id: config.accounting_entity_id,
      nit: config.nit,
      nit_dv: config.nit_dv,
      software_id: config.software_id,
      software_pin,
      certificate_s3_key: config.certificate_s3_key,
      certificate_password,
      certificate_kms_key_id: config.certificate_kms_key_id,
      certificate_expiry: config.certificate_expiry,
      environment: config.environment as 'test' | 'production',
      enablement_status: config.enablement_status,
      test_set_id: config.test_set_id,
      operation_mode: config.operation_mode,
    };
  }

  /**
   * Loads employer data from the fiscal accounting entity.
   */
  private async loadEmployerData(
    config: DianConfigDecrypted,
  ): Promise<NominaEmpleadorData> {
    if (!config.accounting_entity_id) {
      throw new Error(
        'DIAN payroll configuration is missing fiscal accounting entity.',
      );
    }

    const entity = await this.prisma.withoutScope().accounting_entities.findFirst({
      where: {
        id: config.accounting_entity_id,
        organization_id: config.organization_id,
        is_active: true,
      },
      include: {
        organization: {
          include: {
            addresses: {
              orderBy: [{ is_primary: 'desc' }, { id: 'asc' }],
              take: 1,
            },
            organization_settings: true,
          },
        },
        store: {
          include: {
            addresses: {
              orderBy: [{ is_primary: 'desc' }, { id: 'asc' }],
              take: 1,
            },
            store_settings: true,
          },
        },
      },
    });

    if (!entity) {
      throw new Error(
        `Fiscal accounting entity ${config.accounting_entity_id} not found`,
      );
    }

    const organization = entity.organization;
    const store = entity.store;
    const address =
      entity.fiscal_scope === 'STORE'
        ? store?.addresses?.[0]
        : organization.addresses?.[0];

    const settings =
      entity.fiscal_scope === 'STORE'
        ? store?.store_settings?.settings
        : organization?.organization_settings?.settings;
    const fiscalData = (settings as any)?.fiscal_data ?? {};

    // Fuente única de la verdad fiscal: el resolvedor decide precedencias entre
    // `fiscal_data`, columnas y `dian_configurations`. Esta misma cascada la
    // usa `dian-direct` (emisión de facturas) y `dian-test` (set de pruebas),
    // así que habilitación, facturación y nómina no pueden divergir sobre el
    // mismo NIT. Antes esta función duplicaba la cascada con tres defectos
    // conocidos que el plan cierra: `dv` leído crudo de la columna, `department`
    // cayendo a `municipality_code.slice(0,2)` (código numérico en
    // `cbc:CountrySubentity`) y `legal_name` ignorando `fiscal_data.legal_name`.
    const identity = resolveTenantFiscalIdentity({
      nit: config.nit,
      fiscal_data: fiscalData,
      entity: { legal_name: entity.legal_name, name: entity.name },
      organization: organization
        ? {
            legal_name: organization.legal_name,
            name: organization.name,
            email: organization.email,
            phone: organization.phone,
            document_type: organization.document_type,
            person_type: organization.person_type,
          }
        : null,
      address: address
        ? {
            address_line1: address.address_line1,
            city: address.city,
            state_province: address.state_province,
            municipality_code: address.municipality_code,
            postal_code: address.postal_code,
            phone_number: address.phone_number,
          }
        : null,
      email: organization.email,
    });

    return {
      nit: identity.nit,
      // Derivado por módulo 11 — NUNCA leído de la columna `dian_configurations`.
      dv: identity.nit_dv,
      country: identity.country || DEFAULT_COUNTRY_CODE,
      // El DSPNE pide el código numérico del departamento (no el nombre). Lo
      // derivamos del municipio como antes, pero ya no se confunde con el
      // `cbc:CountrySubentity` del XML de facturas porque aquí va al campo
      // numérico correcto del documento electrónico de nómina.
      department: identity.municipality_code.slice(0, 2),
      city: identity.municipality_code,
      address: identity.fiscal_address,
      legal_name: identity.legal_name,
    };
  }

  /**
   * Extracts WS-Security credentials from the store's .p12 certificate.
   */
  private async loadWsCredentials(
    config: DianConfigDecrypted,
  ): Promise<WsSecurityCredentials | undefined> {
    if (
      !config.certificate_s3_key ||
      (!config.certificate_password && !config.certificate_kms_key_id)
    ) {
      return undefined;
    }
    const p12_buffer = await this.s3_service.downloadImage(
      config.certificate_s3_key,
    );
    return this.xml_signer.buildWsCredentials(
      p12_buffer,
      config.certificate_password || '',
      config.certificate_kms_key_id,
    );
  }

  /**
   * Maps a payroll item's employee data to NominaTrabajadorData.
   */
  private mapWorkerData(
    item: PayrollProviderItem,
    employer: NominaEmpleadorData,
  ): NominaTrabajadorData {
    const earnings = item.earnings || {};

    // Split last_name into first and second parts
    const last_name_parts = item.last_name.split(' ');
    const first_last_name = last_name_parts[0] || item.last_name;
    const second_last_name =
      last_name_parts.length > 1
        ? last_name_parts.slice(1).join(' ')
        : undefined;

    // Split first_name to extract other_names
    const first_name_parts = item.first_name.split(' ');
    const first_name = first_name_parts[0] || item.first_name;
    const other_names =
      first_name_parts.length > 1
        ? first_name_parts.slice(1).join(' ')
        : undefined;

    return {
      worker_type: WORKER_TYPE_MAP[earnings.worker_type || 'employee'] || '01',
      sub_type: earnings.sub_worker_type || '00',
      high_risk_pension: earnings.high_risk_pension || false,
      document_type:
        DOCUMENT_TYPE_MAP[item.document_type] || DOCUMENT_TYPE_MAP.CC,
      document_number: item.document_number,
      first_name,
      last_name: first_last_name,
      second_last_name,
      other_names,
      work_country: earnings.work_country || DEFAULT_COUNTRY_CODE,
      work_department: earnings.work_department || employer.department,
      work_city: earnings.work_city || employer.city,
      work_address: earnings.work_address || employer.address,
      integral_salary: earnings.integral_salary ?? item.salary_type === 'integral',
      contract_type:
        CONTRACT_TYPE_MAP[
          earnings.contract_type || item.contract_type || 'indefinite'
        ] || '2',
      salary: item.base_salary,
      employee_code: item.employee_code,
      hire_date: this.civilDate(
        earnings.hire_date || item.hire_date || new Date(),
      ),
      termination_date:
        earnings.termination_date || item.termination_date
          ? this.civilDate(earnings.termination_date || item.termination_date)
          : undefined,
    };
  }

  /**
   * Maps a payroll item's earnings JSON to NominaDevengadosData.
   */
  private mapEarnings(item: {
    worked_days: number;
    base_salary: number;
    earnings: Record<string, any>;
  }): NominaDevengadosData {
    const earnings = item.earnings || {};

    const result: NominaDevengadosData = {
      worked_days: item.worked_days,
      base_salary:
        earnings.worked_salary != null
          ? Number(earnings.worked_salary)
          : (item.base_salary / 30) * item.worked_days,
      transport_subsidy: earnings.transport_subsidy
        ? Number(earnings.transport_subsidy)
        : undefined,
    };

    // Overtime
    if (earnings.overtime && Array.isArray(earnings.overtime)) {
      result.overtime = earnings.overtime.map((ot: any) => ({
        type: ot.type || 'HED',
        hours: Number(ot.hours || 0),
        percentage: Number(ot.percentage || 25),
        amount: Number(ot.amount || 0),
      }));
    }

    // Commissions
    if (earnings.commissions != null) {
      result.commissions = Number(earnings.commissions);
    }

    // Primas
    if (earnings.primas) {
      result.primas = {
        quantity: Number(earnings.primas.quantity || 0),
        payment: Number(earnings.primas.payment || 0),
        non_taxable_payment: earnings.primas.non_taxable_payment
          ? Number(earnings.primas.non_taxable_payment)
          : undefined,
      };
    }

    // Cesantias
    if (earnings.cesantias) {
      result.cesantias = {
        payment: Number(earnings.cesantias.payment || 0),
        percentage: Number(earnings.cesantias.percentage || 8.33),
        interest_payment: Number(earnings.cesantias.interest_payment || 0),
      };
    }

    // Vacaciones
    if (earnings.vacations && Array.isArray(earnings.vacations)) {
      result.vacations = earnings.vacations.map((v: any) => ({
        start_date: v.start_date,
        end_date: v.end_date,
        quantity: Number(v.quantity || 0),
        payment: Number(v.payment || 0),
      }));
    }

    // Bonificaciones
    if (earnings.bonuses && Array.isArray(earnings.bonuses)) {
      result.bonuses = earnings.bonuses.map((b: any) => ({
        taxable: Number(b.taxable || 0),
        non_taxable: Number(b.non_taxable || 0),
      }));
    }

    // Incapacidades
    if (earnings.disabilities && Array.isArray(earnings.disabilities)) {
      result.disabilities = earnings.disabilities.map((d: any) => ({
        start_date: d.start_date,
        end_date: d.end_date,
        quantity: Number(d.quantity || 0),
        type: Number(d.type || 1),
        payment: Number(d.payment || 0),
      }));
    }

    // Licencias
    if (earnings.licenses && Array.isArray(earnings.licenses)) {
      result.licenses = earnings.licenses.map((l: any) => ({
        start_date: l.start_date,
        end_date: l.end_date,
        quantity: Number(l.quantity || 0),
        type: l.type || 'remunerada',
        payment: Number(l.payment || 0),
      }));
    }

    return result;
  }

  /**
   * Maps a payroll item's deductions JSON to NominaDeduccionesData.
   */
  private mapDeductions(item: {
    deductions: Record<string, any>;
  }): NominaDeduccionesData {
    const deductions = item.deductions || {};

    return {
      health_pct: Number(deductions.health_pct || 4),
      // The calculation service persists `health`/`pension`; some legacy
      // items used `health_amount`/`pension_amount`. Read both so the DSPNE
      // XML never emits $0 for a real deduction.
      health_amount: Number(deductions.health_amount ?? deductions.health ?? 0),
      pension_pct: Number(deductions.pension_pct || 4),
      pension_amount: Number(
        deductions.pension_amount ?? deductions.pension ?? 0,
      ),
      solidarity_fund_pct: deductions.solidarity_fund_pct
        ? Number(deductions.solidarity_fund_pct)
        : undefined,
      solidarity_fund_amount: deductions.solidarity_fund_amount
        ? Number(deductions.solidarity_fund_amount)
        : undefined,
      subsistence_fund_pct: deductions.subsistence_fund_pct
        ? Number(deductions.subsistence_fund_pct)
        : undefined,
      subsistence_fund_amount: deductions.subsistence_fund_amount
        ? Number(deductions.subsistence_fund_amount)
        : undefined,
      retention: deductions.retention
        ? Number(deductions.retention)
        : undefined,
      advances: deductions.advance_deduction
        ? Number(deductions.advance_deduction)
        : undefined,
      other_deductions: deductions.other_deductions || undefined,
    };
  }

  /**
   * Maps payment method from item's earnings or uses defaults.
   */
  private mapPayment(item: { earnings: Record<string, any> }): NominaPagoData {
    const earnings = item.earnings || {};

    return {
      form: earnings.payment_form || '1', // 1 = contado
      method:
        PAYMENT_METHOD_MAP[earnings.payment_method || 'bank_transfer'] || '47',
      payment_dates: [this.formatDate(new Date())],
    };
  }

  /** DevengadosTotal: same sum the API validates (`nomina-totals.ts`). */
  private sumEarnings(earnings: NominaDevengadosData): number {
    return sumNominaEarnings(earnings);
  }

  /** DeduccionesTotal: same sum the API validates (`nomina-totals.ts`). */
  private sumDeductions(deductions: NominaDeduccionesData): number {
    return sumNominaDeductions(deductions);
  }

  /**
   * Compresses XML to ZIP and encodes as base64.
   * Reuses the minimal ZIP structure pattern from DianDirectProvider.
   */
  private compressToZipBase64(xml_content: string, filename: string): string {
    const xml_buffer = Buffer.from(xml_content, 'utf-8');
    const compressed = zlib.deflateRawSync(xml_buffer);
    const zip = this.buildMinimalZip(filename, xml_buffer, compressed);
    return zip.toString('base64');
  }

  /**
   * Builds a minimal valid ZIP file with a single entry.
   */
  private buildMinimalZip(
    filename: string,
    uncompressed: Buffer,
    compressed: Buffer,
  ): Buffer {
    const filename_buffer = Buffer.from(filename, 'utf-8');
    const crc = this.crc32(uncompressed);

    // Local file header
    const local_header = Buffer.alloc(30 + filename_buffer.length);
    local_header.writeUInt32LE(0x04034b50, 0); // signature
    local_header.writeUInt16LE(20, 4); // version needed
    local_header.writeUInt16LE(0, 6); // flags
    local_header.writeUInt16LE(8, 8); // compression: deflate
    local_header.writeUInt16LE(0, 10); // mod time
    local_header.writeUInt16LE(0, 12); // mod date
    local_header.writeUInt32LE(crc, 14); // crc32
    local_header.writeUInt32LE(compressed.length, 18); // compressed size
    local_header.writeUInt32LE(uncompressed.length, 22); // uncompressed size
    local_header.writeUInt16LE(filename_buffer.length, 26); // name length
    local_header.writeUInt16LE(0, 28); // extra length
    filename_buffer.copy(local_header, 30);

    // Central directory
    const central = Buffer.alloc(46 + filename_buffer.length);
    central.writeUInt32LE(0x02014b50, 0); // signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8); // flags
    central.writeUInt16LE(8, 10); // compression
    central.writeUInt16LE(0, 12); // mod time
    central.writeUInt16LE(0, 14); // mod date
    central.writeUInt32LE(crc, 16); // crc32
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(uncompressed.length, 24);
    central.writeUInt16LE(filename_buffer.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(0, 42); // offset
    filename_buffer.copy(central, 46);

    const data_offset = local_header.length + compressed.length;

    // End of central directory
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); // signature
    eocd.writeUInt16LE(0, 4); // disk
    eocd.writeUInt16LE(0, 6); // disk with central
    eocd.writeUInt16LE(1, 8); // entries on disk
    eocd.writeUInt16LE(1, 10); // total entries
    eocd.writeUInt32LE(central.length, 12); // central size
    eocd.writeUInt32LE(data_offset, 16); // central offset
    eocd.writeUInt16LE(0, 20); // comment length

    return Buffer.concat([local_header, compressed, central, eocd]);
  }

  /**
   * CRC-32 implementation for ZIP.
   */
  private crc32(buffer: Buffer): number {
    let crc = 0xffffffff;
    for (const byte of buffer) {
      crc ^= byte;
      for (let j = 0; j < 8; j++) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  /**
   * Formats a Date as the Colombian fiscal day (YYYY-MM-DD). Reading the UTC
   * date instead would report tomorrow for anything emitted between 00:00 and
   * 05:00 local, shifting period boundaries and the CUNE input. DIAN only
   * accepts Colombian emitters, so the fiscal day is always Bogotá's.
   */
  private formatDate(date: Date): string {
    return localDateString(date, DEFAULT_STORE_TIMEZONE);
  }

  /**
   * `YYYY-MM-DD` of a stored value. Hire dates and periods are saved as
   * midnight UTC, which is a calendar day: read in Bogotá it would be the day
   * before.
   */
  private civilDate(value: Date | string): string {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return value;
    }
    const date = new Date(value);
    return date.getTime() % 86_400_000 === 0
      ? dateOnlyString(date)
      : this.formatDate(date);
  }

  /**
   * `TiempoLaborado` (NIE008): days worked since the hire date up to the end of
   * the settled period, both included, on the 360/30 basis of the annex.
   */
  private calculateWorkedTime(
    hire_date: string,
    settlement_end: string,
    termination_date?: string,
  ): string {
    const end =
      termination_date && termination_date < settlement_end
        ? termination_date
        : settlement_end;
    const commercial = (date: string) => {
      const [year, month, day] = date.split('-').map(Number);
      const last_of_month = new Date(Date.UTC(year, month, 0)).getUTCDate();
      return year * 360 + month * 30 + (day === last_of_month ? 30 : day);
    };
    // Someone hired on the last day of the month has worked one day.
    const start = commercial(hire_date);
    return String(Math.max(1, commercial(end) - start + 1));
  }

  /** Never throws: the answer of the DIAN matters more than its log. */
  private async updateAuditLog(
    id: number,
    data: {
      status: string;
      response_xml?: string;
      error_message?: string | null;
      duration_ms?: number;
    },
  ): Promise<void> {
    try {
      await this.prisma.dian_audit_logs.update({ where: { id }, data });
    } catch (error) {
      this.logger.error(
        `Failed to update DIAN payroll audit log #${id}: ${error.message}`,
      );
    }
  }

  /**
   * Creates an audit log entry for a DIAN payroll operation.
   */
  private async createAuditLog(
    dian_configuration_id: number,
    data: {
      action: string;
      document_type?: string;
      document_number?: string;
      request_xml?: string;
      response_xml?: string;
      status: string;
      error_message?: string | null;
      cufe?: string;
      duration_ms?: number;
    },
  ): Promise<void> {
    try {
      await this.prisma.dian_audit_logs.create({
        data: {
          dian_configuration_id,
          ...data,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create DIAN payroll audit log: ${error.message}`,
      );
    }
  }
}
