import {
  burnInvoiceNumber,
  canReleaseDocumentNumber,
  classifyDiscardedNumber,
  DIAN_STATUS_CODE_NOT_FOUND,
  dianVerdictFromStatus,
  releaseDiscardedDocumentNumber,
  releaseInvoiceNumber,
  reserveInvoiceNumber,
} from './invoice-number-recycle.util';
import { FakeDb, type Row } from './numbering-fake-db.testing';

/**
 * R5 + precisiones de Rafael (10-dic) + P7: cuándo un número vuelve a la
 * bolsa, cuándo queda en revisión manual y cuándo queda quemado.
 */

const NEVER_SENT = {
  status: 'validated',
  transmission_status: null,
  send_status: 'pending',
  dian_status: 'not_applicable',
};
const REJECTED = {
  status: 'rejected',
  transmission_status: 'rejected',
  send_status: 'sent_error',
  dian_status: 'rejected',
};

const resolution: Row = {
  id: 9,
  organization_id: 1,
  accounting_entity_id: 77,
  prefix: 'FE',
  range_from: 1,
  range_to: 100,
  current_number: 20,
};

const doc = (over: Row = {}): any => ({
  id: 50,
  organization_id: 1,
  accounting_entity_id: 77,
  store_id: 5,
  resolution_id: 9,
  invoice_number: 'FE12',
  invoice_type: 'sales_invoice',
  ...NEVER_SENT,
  ...over,
});

const seed = (extra: Record<string, Row[]> = {}) =>
  new FakeDb({ invoice_resolutions: [resolution], ...extra });

describe('classifyDiscardedNumber', () => {
  it('nunca salió hacia la DIAN (fila y ledger): vuelve a la bolsa', () => {
    expect(
      classifyDiscardedNumber(doc(), 'cancelled_before_send', {
        ledger_statuses: ['queued'],
      }),
    ).toBe('available');
  });

  it('aceptado por la DIAN (fila, ledger o GetStatus): nunca', () => {
    expect(classifyDiscardedNumber(doc({ dian_status: 'accepted' }), 'cancelled_before_send')).toBe('never');
    expect(
      classifyDiscardedNumber(doc(), 'cancelled_before_send', { ledger_statuses: ['accepted'] }),
    ).toBe('never');
    expect(
      classifyDiscardedNumber(doc({ ...REJECTED }), 'dian_rejected_voided', { dian_verdict: 'accepted' }),
    ).toBe('never');
  });

  it('timeout: la factura sigue validated pero el ledger quedó submitted/error → en revisión, no se libera', () => {
    for (const ledger of ['submitted', 'error', 'retrying', 'contingency']) {
      expect(
        classifyDiscardedNumber(doc(), 'cancelled_before_send', { ledger_statuses: [ledger] }),
      ).toBe('pending_review');
    }
  });

  it('salió sin certeza y GetStatus tampoco la da (unknown) → en revisión', () => {
    expect(
      classifyDiscardedNumber(doc({ send_status: 'sent_error', transmission_status: 'error' }), 'cancelled_before_send', {
        dian_verdict: 'unknown',
      }),
    ).toBe('pending_review');
  });

  it('ledger con error (sin respuesta) aunque GetStatus diga 99 → en revisión: la última fila manda', () => {
    expect(
      classifyDiscardedNumber(doc(), 'cancelled_before_send', {
        ledger_statuses: ['error'],
        dian_verdict: 'rejected',
      }),
    ).toBe('pending_review');
  });

  it('rechazo DEFINITIVO (última fila del ledger rejected + GetStatus 99) que se descarta del todo → vuelve a la bolsa', () => {
    expect(
      classifyDiscardedNumber(doc({ ...REJECTED }), 'dian_rejected_voided', {
        ledger_statuses: ['rejected'],
        dian_verdict: 'rejected',
      }),
    ).toBe('available');
  });

  it('r2·1b · la fila de invoices sola nunca decide: rejected/rejected sin ledger ni GetStatus → en revisión', () => {
    expect(classifyDiscardedNumber(doc({ ...REJECTED }), 'dian_rejected_voided')).toBe('pending_review');
    expect(
      classifyDiscardedNumber(doc({ ...REJECTED }), 'dian_rejected_voided', { ledger_statuses: ['rejected'] }),
    ).toBe('pending_review');
  });

  it('r2·1b · rechazado que se corrigió y se reenvió con timeout (ledger rejected → error) → en revisión', () => {
    for (const later of ['submitted', 'error', 'retrying', 'contingency']) {
      expect(
        classifyDiscardedNumber(doc({ ...REJECTED }), 'dian_rejected_voided', {
          ledger_statuses: ['rejected', later],
          dian_verdict: 'rejected',
        }),
      ).toBe('pending_review');
    }
  });

  it('el fallo interno al crear el documento siempre libera (no hay documento)', () => {
    expect(classifyDiscardedNumber(null, 'document_creation_failed')).toBe('available');
    expect(canReleaseDocumentNumber(null, 'draft_deleted')).toBe(false);
  });
});

describe('dianVerdictFromStatus (r2·1a, lista blanca por código)', () => {
  const rejected99 = {
    status: 'rejected',
    provider_data: { dian_status_code: '99', dian_errors: ['FAD06: valor del CUFE'] },
  };

  it('solo el 99 con errores de validación es rechazo definitivo', () => {
    expect(dianVerdictFromStatus(rejected99)).toBe('rejected');
    expect(
      dianVerdictFromStatus({
        status: 'rejected',
        provider_data: { dian_status_code: '99', rule_messages: [{ code: 'FAJ43', severity: 'rechazo', text: 'x' }] },
      }),
    ).toBe('rejected');
  });

  it('99 sin errores, 98 «en proceso», 66 «no encontrado», otro código o sin código → unknown', () => {
    expect(dianVerdictFromStatus({ status: 'rejected', provider_data: { dian_status_code: '99' } })).toBe('unknown');
    expect(dianVerdictFromStatus({ status: 'rejected', provider_data: { dian_status_code: '98' } })).toBe('unknown');
    expect(
      dianVerdictFromStatus({ status: 'rejected', provider_data: { dian_status_code: DIAN_STATUS_CODE_NOT_FOUND } }),
    ).toBe('unknown');
    expect(dianVerdictFromStatus({ status: 'rejected', provider_data: { dian_status_code: '90' } })).toBe('unknown');
    expect(dianVerdictFromStatus({ status: 'rejected', provider_data: {} })).toBe('unknown');
    expect(dianVerdictFromStatus({ status: 'rejected' })).toBe('unknown');
  });

  it('timeout, parseo ilegible o sin respuesta → unknown; 00 o accepted → accepted', () => {
    expect(dianVerdictFromStatus({ ...rejected99, provider_data: { ...rejected99.provider_data, timed_out: true } })).toBe(
      'unknown',
    );
    expect(dianVerdictFromStatus({ status: 'rejected', provider_data: { dian_status_code: 'PARSE_ERROR' } })).toBe(
      'unknown',
    );
    expect(dianVerdictFromStatus(null)).toBe('unknown');
    expect(dianVerdictFromStatus({ status: 'accepted' })).toBe('accepted');
    expect(dianVerdictFromStatus({ status: 'rejected', provider_data: { dian_status_code: '00' } })).toBe('accepted');
  });
});

describe('releaseInvoiceNumber', () => {
  const input = {
    organization_id: 1,
    accounting_entity_id: 77,
    store_id: 5,
    resolution_id: 9,
    document_type: 'sales_invoice',
    invoice_number: 'FE12',
    reason: 'cancelled_before_send' as const,
  };

  it('registra número, motivo, documento original, quién y cuándo', async () => {
    const db = seed();
    const id = await releaseInvoiceNumber(db.tx(), {
      ...input,
      source_document_id: 50,
      released_by_user_id: 33,
    });
    expect(id).not.toBeNull();
    expect(db.rows('invoice_number_recycles')[0]).toMatchObject({
      prefix: 'FE',
      number: 12,
      reason: 'cancelled_before_send',
      status: 'available',
      source_document_id: 50,
      released_by: 'user',
      released_by_user_id: 33,
    });
    expect(db.rows('invoice_number_recycles')[0].released_at ?? 'default').toBeDefined();
  });

  it('sin usuario lo liberó el sistema', async () => {
    const db = seed();
    await releaseInvoiceNumber(db.tx(), input);
    expect(db.rows('invoice_number_recycles')[0].released_by).toBe('system');
  });

  it('P7 · otro documento del MISMO emisor (otra tienda) con ese número: no se libera', async () => {
    const db = seed({
      invoices: [{ id: 70, organization_id: 1, accounting_entity_id: 77, store_id: 12, invoice_number: 'FE12' }],
    });
    await expect(releaseInvoiceNumber(db.tx(), input)).resolves.toBeNull();
    expect(db.rows('invoice_number_recycles')).toHaveLength(0);
  });

  it('otro EMISOR de la organización (otro NIT) con FE12: no bloquea, se libera (numeración independiente)', async () => {
    const db = seed({
      invoices: [{ id: 70, organization_id: 1, accounting_entity_id: 999, invoice_number: 'FE12' }],
    });
    await expect(releaseInvoiceNumber(db.tx(), input)).resolves.not.toBeNull();
    expect(db.rows('invoice_number_recycles')).toHaveLength(1);
  });

  it('P7 · número quemado en otra resolución con el mismo prefijo: no se libera', async () => {
    const db = seed({
      invoice_number_recycles: [
        { id: 1, organization_id: 1, accounting_entity_id: 77, resolution_id: 99, prefix: 'FE', number: 12, status: 'burned', reused_at: null },
      ],
    });
    await expect(releaseInvoiceNumber(db.tx(), input)).resolves.toBeNull();
  });

  it('fuera de lo asignado (por encima del cursor): no se libera', async () => {
    const db = seed();
    await expect(
      releaseInvoiceNumber(db.tx(), { ...input, invoice_number: 'FE21' }),
    ).resolves.toBeNull();
  });
});

describe('releaseDiscardedDocumentNumber', () => {
  it('nunca enviado y descartado: se libera y se le quita el número al documento', async () => {
    const db = seed({ invoices: [doc()] });
    const id = await releaseDiscardedDocumentNumber(db.tx(), doc(), 'cancelled_before_send', {
      document_survives: true,
      released_by_user_id: 4,
    });
    expect(id).not.toBeNull();
    expect(db.row('invoices', 50).invoice_number).toBeNull();
    expect(db.rows('invoice_number_recycles')[0]).toMatchObject({ status: 'available', released_by_user_id: 4 });
  });

  it('estado dudoso: queda pending_review, el documento CONSERVA su número y no se reutiliza', async () => {
    const db = seed({ invoices: [doc()] });
    await releaseDiscardedDocumentNumber(db.tx(), doc(), 'cancelled_before_send', {
      document_survives: true,
      evidence: { ledger_statuses: ['submitted'], dian_verdict: 'unknown' },
    });
    expect(db.row('invoices', 50).invoice_number).toBe('FE12');
    expect(db.rows('invoice_number_recycles')[0]).toMatchObject({
      status: 'pending_review',
      reason: 'discarded_dian_unknown',
      note: 'dian_verdict=unknown',
    });
  });

  it('aceptado por la DIAN: nunca se registra ni se toca el documento', async () => {
    const db = seed({ invoices: [doc({ status: 'accepted', dian_status: 'accepted' })] });
    await expect(
      releaseDiscardedDocumentNumber(db.tx(), doc({ status: 'accepted', dian_status: 'accepted' }), 'dian_rejected_voided', {
        document_survives: true,
      }),
    ).resolves.toBeNull();
    expect(db.rows('invoice_number_recycles')).toHaveLength(0);
    expect(db.row('invoices', 50).invoice_number).toBe('FE12');
  });

  it('rechazado: conserva su número mientras se corrige; solo al anularlo (void) vuelve a la bolsa', async () => {
    // El reenvío (`send()` de un rechazado) nunca llama a esta función ni pide
    // número nuevo; solo `void()` (descartarlo del todo) la usa.
    const db = seed({ invoices: [doc({ ...REJECTED })] });
    expect(db.row('invoices', 50).invoice_number).toBe('FE12');
    await releaseDiscardedDocumentNumber(db.tx(), doc({ ...REJECTED }), 'dian_rejected_voided', {
      document_survives: true,
      evidence: { ledger_statuses: ['rejected'], dian_verdict: 'rejected' },
    });
    expect(db.rows('invoice_number_recycles')[0].status).toBe('available');
  });
});

describe('burnInvoiceNumber (P7b)', () => {
  it('registra el número como quemado, por el sistema, con la regla DIAN', async () => {
    const db = seed();
    await burnInvoiceNumber(db.tx(), {
      organization_id: 1,
      accounting_entity_id: 77,
      store_id: 5,
      resolution_id: 9,
      document_type: 'credit_note',
      invoice_number: 'FE12',
      source_document_id: 50,
      note: '90: Documento procesado anteriormente',
    });
    expect(db.rows('invoice_number_recycles')[0]).toMatchObject({
      number: 12,
      status: 'burned',
      reason: 'dian_duplicate_number',
      released_by: 'system',
      source_document_id: 50,
    });
  });

  it('si el número estaba disponible para reciclar, pasa a quemado (no se duplica el registro)', async () => {
    const db = seed({
      invoice_number_recycles: [
        { id: 1, organization_id: 1, resolution_id: 9, prefix: 'FE', number: 12, status: 'available', reused_at: null },
      ],
    });
    await burnInvoiceNumber(db.tx(), {
      organization_id: 1,
      accounting_entity_id: 77,
      store_id: 5,
      resolution_id: 9,
      document_type: 'sales_invoice',
      invoice_number: 'FE12',
    });
    expect(db.rows('invoice_number_recycles')).toHaveLength(1);
    expect(db.row('invoice_number_recycles', 1).status).toBe('burned');
  });
});

describe('reserveInvoiceNumber · garantía de número único por organización (revisión r2)', () => {
  const base = {
    organization_id: 94,
    accounting_entity_id: 108,
    store_id: 122,
    document_type: 'credit_note',
    prefix: 'NCVS',
    number: 7,
  };

  it('la primera resolución reserva el número', async () => {
    const db = new FakeDb();
    await expect(reserveInvoiceNumber(db.tx(), { ...base, resolution_id: 38 })).resolves.toBe(
      'reserved',
    );
    expect(db.rows('invoice_number_reservations')).toHaveLength(1);
  });

  it('otra resolución con el mismo prefijo y número choca en vez de repetirlo', async () => {
    const db = new FakeDb();
    await reserveInvoiceNumber(db.tx(), { ...base, resolution_id: 38 });
    await expect(reserveInvoiceNumber(db.tx(), { ...base, resolution_id: 44 })).resolves.toBe(
      'conflict',
    );
    expect(db.rows('invoice_number_reservations')).toHaveLength(1);
  });

  it('la misma resolución que ya lo tenía lo reconoce como propio (reciclado)', async () => {
    const db = new FakeDb();
    await reserveInvoiceNumber(db.tx(), { ...base, resolution_id: 38 });
    await expect(reserveInvoiceNumber(db.tx(), { ...base, resolution_id: 38 })).resolves.toBe(
      'own',
    );
  });

  it('un prefijo nulo se reserva como cadena vacía y también queda protegido', async () => {
    const db = new FakeDb();
    const sinPrefijo = { ...base, prefix: null, resolution_id: 38 };
    await expect(reserveInvoiceNumber(db.tx(), sinPrefijo)).resolves.toBe('reserved');
    await expect(
      reserveInvoiceNumber(db.tx(), { ...sinPrefijo, resolution_id: 44 }),
    ).resolves.toBe('conflict');
  });
});
