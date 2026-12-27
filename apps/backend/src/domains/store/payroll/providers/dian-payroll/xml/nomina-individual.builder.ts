import {
  DSPNE_VERSION,
  NOMINA_NAMESPACE,
  TIPO_XML,
} from '../constants/nomina-codes';
import { CuneCalculator } from '../cune-calculator';
import { NominaDocumentData } from '../interfaces/nomina-data.interface';
import {
  DEFAULT_STORE_TIMEZONE,
  localTimeString,
} from '../../../../../../common/utils/store-timezone.util';
import {
  appendIdentification,
  appendPayment,
  appendPeriodo,
  createNominaRoot,
  NominaSoftwareConfig,
} from './nomina-document-body';

/**
 * Builds NominaIndividual (TipoXML 102) documents. The structure lives in
 * `nomina-document-body.ts`, shared with the adjustment note.
 */
export class NominaIndividualBuilder {
  /** Builds the XML and computes its CUNE. */
  static build(
    data: NominaDocumentData,
    config: NominaSoftwareConfig,
  ): { xml: string; cune: string } {
    const issue_date = data.period.generation_date;
    // Feeds HorNE and therefore the CUNE: `HH:mm:ss-05:00`, Colombia time.
    const issue_time = localTimeString(new Date(), DEFAULT_STORE_TIMEZONE);
    const document_number = `${data.prefix}${data.consecutive}`;

    const cune = CuneCalculator.generate({
      document_number,
      issue_date,
      issue_time,
      total_earnings: data.total_earnings,
      total_deductions: data.total_deductions,
      total_amount: data.net_amount,
      issuer_nit: data.employer.nit,
      employee_document: data.worker.document_number,
      document_type: TIPO_XML.NOMINA_INDIVIDUAL,
      software_pin: config.software_pin,
      environment: config.environment,
    });

    const { doc, root } = createNominaRoot(
      NOMINA_NAMESPACE,
      'NominaIndividual',
    );
    appendPeriodo(root, data);
    appendIdentification(root, data, {
      config,
      version: DSPNE_VERSION,
      document_type: TIPO_XML.NOMINA_INDIVIDUAL,
      document_number,
      issue_date,
      issue_time,
      cune,
      software_sc: CuneCalculator.generateSoftwareSecurityCode(
        config.software_id,
        config.software_pin,
        document_number,
      ),
    });
    appendPayment(root, data);

    return { xml: doc.end({ prettyPrint: true }), cune };
  }
}
