import {
  extractDocumentConflict,
  translateCustomerError,
} from './customer-error.translator';

describe('extractDocumentConflict', () => {
  const conflict = (kind: string, existing?: unknown) => ({
    status: 409,
    error: {
      error_code: 'SYS_CONFLICT_001',
      details: { kind, existing_customer: existing },
    },
  });

  it('devuelve el cliente existente en un conflicto por documento', () => {
    const existing = { id: 7, legal_name: 'ACME SAS', document_number: '900123' };
    expect(extractDocumentConflict(conflict('document', existing))).toEqual({
      ...existing,
      matched_by: ['document'],
      other_matches: [],
    });
  });

  it('también devuelve el cliente cuando coincide por correo (S8)', () => {
    expect(extractDocumentConflict(conflict('email', { id: 1 }))).toEqual({
      id: 1,
      matched_by: ['email'],
      other_matches: [],
    });
  });

  it('ignora otros errores', () => {
    expect(extractDocumentConflict({ status: 500, error: {} })).toBeNull();
    expect(extractDocumentConflict(null)).toBeNull();
  });
});

describe('translateCustomerError — caja requerida (QUI-893)', () => {
  it('un 409 por caja cerrada no se confunde con cliente duplicado', () => {
    const err = {
      status: 409,
      error: {
        error_code: 'CASH_SESSION_REQUIRED_001',
        message: 'Abre tu caja para registrar pagos.',
      },
    };
    expect(translateCustomerError(err, 'No se pudo recargar el saldo')).toBe(
      'Abre tu caja para registrar pagos.',
    );
  });
});

describe('translateCustomerError — usuario de WhatsApp repetido (QUI-1257)', () => {
  it('dice que el usuario está tomado, no que el documento existe', () => {
    const message = translateCustomerError({
      status: 409,
      error: { error_code: 'CUST_WHATSAPP_USER_001', message: 'x' },
    });
    expect(message).toBe('Ese usuario de WhatsApp ya lo tiene otro cliente o usuario de esta tienda.');
  });
});

describe('translateCustomerError — documento repetido en la tienda (QUI-1265)', () => {
  it('muestra el mensaje del backend, que dice qué cliente lo tiene', () => {
    const message = 'Ya existe un cliente con este documento en esta tienda: Ana Pérez';
    expect(
      translateCustomerError({
        status: 409,
        error: { error_code: 'SYS_CONFLICT_001', message, details: { kind: 'document' } },
      }),
    ).toBe(message);
  });

  it('un correo repetido se anuncia como correo, nunca como documento', () => {
    const translated = translateCustomerError({
      status: 409,
      error: {
        error_code: 'SYS_CONFLICT_001',
        message: 'Ya existe un cliente con este correo en la organización',
        details: { kind: 'email', value: 'ana@test.co' },
      },
    });
    expect(translated).toContain('correo');
    expect(translated).not.toContain('documento');
  });

  it('un conflicto que no dice cuál dato choca no culpa al documento', () => {
    const translated = translateCustomerError({
      status: 409,
      error: { error_code: 'SYS_CONFLICT_001', message: 'Resource conflict' },
    });
    expect(translated).toContain('Ya existe un cliente');
    expect(translated).not.toContain('documento');
  });
});
