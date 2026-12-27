import type { dian_configurations, invoice_resolutions } from '@prisma/client';
import type { S3Service } from '../../../../../common/services/s3.service';
import type { TechnicalKeyVaultService } from '../../../../../common/services/technical-key-vault.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type {
  DianConfigurationType,
  FiscalDocumentType,
} from '../../fiscal-document-requirements';
import type { DianResponseParserService } from '../../providers/dian-direct/dian-response-parser.service';
import type { DianSoapClient } from '../../providers/dian-direct/dian-soap.client';
import type { DianXmlSignerService } from '../../providers/dian-direct/dian-xml-signer.service';
import type { WsSecurityCredentials } from '../../providers/dian-direct/dian-soap.client';
import type { DianDocumentKind } from '../../utils/dian-file-naming.util';
import type {
  TestSetDocumentRef,
  TestSetZipAggregate,
  TestSetZipVerdict,
} from '../test-set-zip-aggregate.util';
import type { TestSetPollAttempt } from '../dian-test.service';
import type { SupportTestSetComposition } from './support-test-set.composition';

export interface DianTestSetRunOptions {
  smoke?: boolean;
  validate_only?: boolean;
  validate_kind?: DianDocumentKind;
  /** Cantidades del set de documento soporte, escritas desde el portal. */
  support_composition?: Partial<SupportTestSetComposition>;
}

/**
 * Lo que recibe un ejecutor. Llega DESPUÉS de las guardas comunes (tipo de
 * configuración, numeración de pruebas, ambiente, lote pendiente, set cerrado,
 * documentos ya emitidos) y ANTES de reservar numeración: reservar el bloque y
 * escribir el resultado son responsabilidad de cada ejecutor.
 */
export interface DianTestSetRun {
  config: dian_configurations;
  resolution: invoice_resolutions;
  options: DianTestSetRunOptions;
  software_pin: string;
  cert_password: string | null;
  started_at: number;
}

/** Servicios compartidos: evita tocar los módulos por cada tipo de set nuevo. */
export interface DianTestSetTools {
  prisma: StorePrismaService;
  soap_client: DianSoapClient;
  response_parser: DianResponseParserService;
  s3_service: S3Service;
  xml_signer: DianXmlSignerService;
  technical_key_vault: TechnicalKeyVaultService;
  /** Set de facturas y notas, tal como existía. Solo lo usa su ejecutor. */
  runInvoiceTestSet(run: DianTestSetRun): Promise<unknown>;
  /** Estructura y totales del XML sin firmar; lanza si la DIAN lo rechazaría. */
  assertSendable(xml: string): void;
  buildZip(files: { name: string; content: string }[]): string;
  /** Reglas de rechazo que vienen dentro de la respuesta cruda de la DIAN. */
  decodeRejection(
    raw_response: string | undefined,
  ): Partial<
    Pick<TestSetZipVerdict, 'raw_response' | 'rejection_rules' | 'document_key'>
  >;
  /** Espera a que la DIAN registre los documentos que las notas referencian. */
  waitForRegistered(
    zip_keys: string[],
    ws_credentials: WsSecurityCredentials | undefined,
    poll_history: TestSetPollAttempt[],
    evidence: {
      dian_configuration_id: number;
      documents_by_zip_key: Record<string, TestSetDocumentRef>;
    },
  ): Promise<{
    ready: boolean;
    reason: string;
    polls: number;
    verdicts: Record<string, TestSetZipVerdict>;
  }>;
  createAuditLog(
    dian_configuration_id: number,
    data: {
      action: string;
      status: string;
      error_message?: string | null;
      duration_ms?: number;
      document_type?: string | null;
      document_number?: string | null;
      cufe?: string | null;
      request_xml?: string | null;
      response_xml?: string | null;
    },
  ): Promise<void>;
  /** Historial de activación: la DIAN acaba de aprobar el set. */
  recordTestSetPassed(): void;
}

/**
 * Un set de pruebas por tipo de configuración DIAN.
 *
 * Para conectar un tipo nuevo: crear `<tipo>-test-set.executor.ts` en esta
 * carpeta, registrarlo en `DIAN_TEST_SET_EXECUTORS` y agregar su regla en el
 * frontend (`dian-test-set-rules.ts`). El set de facturas no se toca.
 */
export interface DianTestSetExecutor {
  readonly configuration_type: DianConfigurationType;
  /** Único tipo de documento cuya numeración sirve para este set. */
  readonly numbering_document_type: FiscalDocumentType;
  /** `true` solo si TODO el rango es de pruebas; ante la duda, `false`. */
  isTestNumbering(
    resolution: Pick<
      invoice_resolutions,
      | 'resolution_number'
      | 'prefix'
      | 'range_from'
      | 'range_to'
      | 'is_test_numbering'
    >,
  ): boolean;
  /** Opciones que este set no admite; corre al encolar y en el worker. */
  assertOptions?(options: DianTestSetRunOptions): void;
  /** Datos de la configuración que harían inútil el envío. */
  assertConfig?(
    prisma: StorePrismaService,
    config: dian_configurations,
    options: DianTestSetRunOptions,
  ): Promise<void>;
  /** Criterio propio de aprobación. Sin él, el de facturación. */
  aggregate?(
    result: Record<string, any>,
    zip_keys: string[],
    verdicts: Record<string, TestSetZipVerdict>,
  ): TestSetZipAggregate;
  /** Corta el envío de notas retenidas que la DIAN rechazaría. */
  assertHeldNotesReady?(config: dian_configurations): void;
  /** Corta el descarte de un set que ya no se puede repetir. */
  assertCanDiscard?(config: dian_configurations): void;
  /** Si el proceso muere con envíos guardados, se siguen consultando. */
  readonly keepsBatchOnFailure?: boolean;
  /** De las notas retenidas, las que todavía sirven. Sin él, todas. */
  sendableHeldNotes?(result: Record<string, any>): { name: string }[];
  run(run: DianTestSetRun, tools: DianTestSetTools): Promise<unknown>;
}
