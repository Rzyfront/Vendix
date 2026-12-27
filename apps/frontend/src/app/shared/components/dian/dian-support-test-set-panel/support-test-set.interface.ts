/** Espejo de `support-test-set.*` del backend. */
export interface SupportTestSetComposition {
  support_documents: number;
  adjustment_notes: number;
  min_support_documents: number;
  min_adjustment_notes: number;
}

export interface SupportTestNumberingDraft {
  resolution_number: string;
  prefix: string;
  range_from: number;
  range_to: number;
  valid_from: string;
  valid_to: string;
}

export interface SupportTestNumbering extends SupportTestNumberingDraft {
  id: number;
  available: number;
}

export type SupportTestSetRowStatus =
  | 'accepted'
  | 'rejected'
  | 'pending'
  | 'held'
  | 'not_received'
  | 'not_sent';

export interface SupportTestSetRow {
  number: string;
  kind: 'support_document' | 'support_adjustment_note';
  status: SupportTestSetRowStatus;
  messages: string[];
}

export interface SupportTestSetKindCounts {
  sent: number;
  accepted: number;
  rejected: number;
  pending: number;
  held: number;
  not_sent: number;
}

export interface SupportTestSet {
  defaults: SupportTestSetComposition;
  composition: SupportTestSetComposition;
  documents: SupportTestSetKindCounts;
  notes: SupportTestSetKindCounts;
  rows: SupportTestSetRow[];
  can_send_notes: boolean;
  /**
   * `minimum`: solo se alcanzó el mínimo escrito; la DIAN no lo confirmó.
   * `unconfirmed`: la DIAN dice que está aceptado, pero no aceptó nada de Vendix.
   */
  approval?: 'dian' | 'minimum' | 'unconfirmed' | null;
  test_numberings: SupportTestNumbering[];
}

/** `GET dian-config/:id/test-results` de una configuración de documento soporte. */
export interface SupportTestSetResults {
  enablement_status: string;
  environment: 'test' | 'production';
  test_set_id: string | null;
  last_result: {
    pending?: boolean;
    rejected?: boolean;
    abandoned?: boolean;
    zip_key?: string | null;
  } | null;
  support_set?: SupportTestSet;
}
