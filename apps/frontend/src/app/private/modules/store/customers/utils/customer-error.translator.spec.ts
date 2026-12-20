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

  it('cliente de otra tienda: completa con el correo que se escribió (QUI-1281)', () => {
    const error = conflict('email', { id: 7, in_store: false });
    Object.assign(error.error.details, { value: 'ana@test.co' });
    expect(extractDocumentConflict(error)).toEqual({
      id: 7,
      in_store: false,
      email: 'ana@test.co',
      matched_by: ['email'],
      other_matches: [],
    });
  });

  it('sin ficha en la respuesta no abre el diálogo (QUI-1281)', () => {
    expect(extractDocumentConflict(conflict('email'))).toBeNull();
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

describe('translateCustomerError — conflictos SYS_CONFLICT_001 (QUI-1267)', () => {
  it('conflicto por correo con details.kind=email habla del correo y no del documento', () => {
    const message = translateCustomerError({
      status: 409,
      error: {
        error_code: 'SYS_CONFLICT_001',
        message: 'Ya existe un cliente con este correo en la organización',
        details: { kind: 'email', value: 'duplicado@ejemplo.com' },
      },
    });
    expect(message).toContain('correo');
    expect(message).not.toContain('documento');
  });

  it('conflicto por correo sin details se reconoce por el mensaje del backend', () => {
    const message = translateCustomerError({
      status: 409,
      error: {
        error_code: 'SYS_CONFLICT_001',
        message: 'Ya existe un cliente con este correo en la organización',
      },
    });
    expect(message).toContain('correo');
    expect(message).not.toContain('documento');
  });

  it('conflicto por documento con existing_customer muestra qué cliente lo tiene (natural)', () => {
    const message = translateCustomerError({
      status: 409,
      error: {
        error_code: 'SYS_CONFLICT_001',
        message: 'Ya existe un cliente con este documento en la organización',
        details: {
          kind: 'document',
          existing_customer: {
            id: 42,
            first_name: 'Ana',
            last_name: 'Pérez',
            in_store: true,
          },
        },
      },
    });
    expect(message).toBe('Ya existe un cliente con este documento (Ana Pérez).');
  });

  it('conflicto por documento con existing_customer muestra la razón social (jurídica)', () => {
    const message = translateCustomerError({
      status: 409,
      error: {
        error_code: 'SYS_CONFLICT_001',
        message: 'Ya existe un cliente con este documento en la organización',
        details: {
          kind: 'document',
          existing_customer: {
            id: 43,
            legal_name: 'Ferretería El Norte S.A.S.',
            in_store: true,
          },
        },
      },
    });
    expect(message).toBe(
      'Ya existe un cliente con este documento (Ferretería El Norte S.A.S.).',
    );
  });

  for (const kind of ['document', 'email']) {
    for (const inStore of [false, undefined]) {
      it(`conflicto por ${kind} con in_store=${inStore} no nombra al dueño`, () => {
        const message = translateCustomerError({
          status: 409,
          error: {
            error_code: 'SYS_CONFLICT_001',
            message:
              kind === 'document'
                ? 'Ya existe un cliente con este documento en la organización'
                : 'Ya existe un cliente con ese correo; selecciónalo.',
            details: {
              kind,
              existing_customer: {
                id: 44,
                first_name: 'Ana',
                last_name: 'Pérez',
                ...(inStore === undefined ? {} : { in_store: inStore }),
              },
            },
          },
        });
        expect(message).toContain(kind === 'document' ? 'documento' : 'correo');
        expect(message).not.toContain('Ana');
        expect(message).not.toContain('Pérez');
      });
    }
  }

  it('conflicto por documento sin existing_customer conserva el mensaje legible del backend', () => {
    const message = translateCustomerError({
      status: 409,
      error: {
        error_code: 'SYS_CONFLICT_001',
        message: 'Ya existe un cliente con este documento: Carlos Ruiz',
        details: { kind: 'document' },
      },
    });
    expect(message).toBe('Ya existe un cliente con este documento: Carlos Ruiz');
  });

  it('conflicto 409 genérico sin details ni pista no miente diciendo que es el documento', () => {
    const message = translateCustomerError({
      status: 409,
      error: {
        error_code: 'SYS_CONFLICT_001',
        message: 'Resource conflict',
      },
    });
    expect(message).not.toContain('documento');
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

  it('correo de un cliente de otra tienda: conserva la instrucción del servidor y no nombra a nadie', () => {
    const message =
      'Ese correo ya es de un cliente de otra tienda de la organización; usa otro correo.';
    expect(
      translateCustomerError({
        status: 409,
        error: {
          error_code: 'SYS_CONFLICT_001',
          message,
          details: { kind: 'email', value: 'ana@test.co' },
        },
      }),
    ).toBe(message);
  });
});
