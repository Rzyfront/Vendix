/** QUI-1451 · Contrato de `{rail}/establishments` y `store/invoicing/establishment`. */
export type FiscalDocumentAxis = 'invoicing' | 'support_document' | 'payroll';
/** Documentos que se numeran por tienda. La nómina numera sola. */
export type NumberedAxis = Exclude<FiscalDocumentAxis, 'payroll'>;

export type FiscalDocumentNextStep =
  | 'start'
  | 'upload_certificate'
  | 'renew_certificate'
  | 'run_tests'
  | 'finish_tests'
  | 'go_live'
  | 'review';

export interface FiscalDocumentStatus {
  axis: FiscalDocumentAxis;
  /** Configuración de la organización para ese documento, si ya existe. */
  config_id: number | null;
  status: 'not_configured' | 'testing' | 'enabled' | 'attention';
  /** `null` = no falta nada. */
  next_step: FiscalDocumentNextStep | null;
}

export interface EstablishmentNumbering {
  prefix: string | null;
  resolution_number: string | null;
  range_from: number;
  range_to: number;
  next_number: number;
  valid_to: string;
  /** Tiendas con las que ya se compartía esta numeración. */
  shared_with: string[];
}

export interface EstablishmentDocument {
  axis: NumberedAxis;
  document_type: 'sales_invoice' | 'support_document';
  /**
   * `unassigned`: la organización tiene una numeración sin tienda que hay que
   * asignar antes de que alguien la use.
   */
  state:
    | 'ready'
    | 'missing'
    | 'unassigned'
    | 'expired'
    | 'exhausted'
    | 'test'
    | 'invalid_key';
  /**
   * Documento habilitado en la organización, numeración utilizable Y las mismas
   * compuertas de la emisión (plan de la tienda, área fiscal, pendientes).
   */
  can_issue: boolean;
  /** Lo que respondería la emisión hoy, aparte de la numeración; `null` = nada. */
  blocked_reason: string | null;
  /**
   * Numeración que ya existe y se corrige editándola: la que está sin tienda o
   * la que tiene mal la clave técnica. `null` = hace falta una nueva.
   */
  fix_resolution_id: number | null;
  numbering: EstablishmentNumbering | null;
}

export interface FiscalEstablishment {
  store_id: number;
  store_name: string;
  /**
   * Dirección que saldrá en la factura. `null` = incompleta: sale la de la
   * organización.
   */
  address: string | null;
  /** Ciudad escrita que no reconocemos; `null` = reconocida o sin escribir. */
  unrecognized_city: string | null;
  documents: EstablishmentDocument[];
}

export interface FiscalEstablishmentsResponse {
  fiscal_scope: 'STORE' | 'ORGANIZATION';
  documents: FiscalDocumentStatus[];
  establishments: FiscalEstablishment[];
}

export interface StoreEstablishmentResponse {
  managed_by_organization: boolean;
  documents: FiscalDocumentStatus[];
  establishment: FiscalEstablishment | null;
}
