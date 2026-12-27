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
import type { DianDocumentKind } from '../../utils/dian-file-naming.util';

export interface DianTestSetRunOptions {
  smoke?: boolean;
  validate_only?: boolean;
  validate_kind?: DianDocumentKind;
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
      'resolution_number' | 'prefix' | 'range_from' | 'range_to'
    >,
  ): boolean;
  run(run: DianTestSetRun, tools: DianTestSetTools): Promise<unknown>;
}
