import {
  DSPNE_ADJUSTMENT_VERSION,
  NOMINA_ADJUSTMENT_NAMESPACE,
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
 * Builds NominaIndividualDeAjuste (TipoXML 103) documents.
 *
 * `TipoNota` 1 goes inside `Reemplazar` and restates the whole payment;
 * `TipoNota` 2 goes inside `Eliminar`, which carries neither worker, period
 * nor amounts (its CUNE uses 0.00 and worker document 0, numeral 8.1.1.4).
 */
export class NominaAdjustmentBuilder {
  /** Builds the XML and computes its CUNE. */
  static build(
    data: NominaDocumentData,
    config: NominaSoftwareConfig,
    predecessor: {
      /** CUNE of the original document being adjusted */
      cune: string;
      /** Document number of the original (e.g., "NEVS1") */
      document_number: string;
      /** Generation date of the original (YYYY-MM-DD) */
      generation_date: string;
      /** "1" = replace, "2" = delete */
      adjustment_type: '1' | '2';
    },
  ): { xml: string; cune: string } {
    const deletion = predecessor.adjustment_type === '2';
    const issue_date = data.period.generation_date;
    const issue_time = localTimeString(new Date(), DEFAULT_STORE_TIMEZONE);
    const document_number = `${data.prefix}${data.consecutive}`;

    const cune = CuneCalculator.generate({
      document_number,
      issue_date,
      issue_time,
      total_earnings: deletion ? 0 : data.total_earnings,
      total_deductions: deletion ? 0 : data.total_deductions,
      total_amount: deletion ? 0 : data.net_amount,
      issuer_nit: data.employer.nit,
      employee_document: deletion ? '0' : data.worker.document_number,
      document_type: TIPO_XML.NOMINA_INDIVIDUAL_AJUSTE,
      software_pin: config.software_pin,
      environment: config.environment,
    });

    const { doc, root } = createNominaRoot(
      NOMINA_ADJUSTMENT_NAMESPACE,
      'NominaIndividualDeAjuste',
    );
    root.ele('TipoNota').txt(predecessor.adjustment_type);

    const body = root.ele(deletion ? 'Eliminar' : 'Reemplazar');
    body
      .ele(deletion ? 'EliminandoPredecesor' : 'ReemplazandoPredecesor')
      .att({
        NumeroPred: predecessor.document_number,
        CUNEPred: predecessor.cune,
        FechaGenPred: predecessor.generation_date,
      });

    if (!deletion) appendPeriodo(body, data);
    appendIdentification(
      body,
      data,
      {
        config,
        version: DSPNE_ADJUSTMENT_VERSION,
        document_type: TIPO_XML.NOMINA_INDIVIDUAL_AJUSTE,
        document_number,
        issue_date,
        issue_time,
        cune,
        software_sc: CuneCalculator.generateSoftwareSecurityCode(
          config.software_id,
          config.software_pin,
          document_number,
        ),
      },
      deletion,
    );
    if (!deletion) appendPayment(body, data);

    return { xml: doc.end({ prettyPrint: true }), cune };
  }
}
