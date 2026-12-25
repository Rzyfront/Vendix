import type { PosCustomer } from '../models/customer.model';
import {
  addressPayloadFrom,
  billingAddressFromSaved,
  buildQuickEditPayload,
  isSharedFinalConsumerCustomer,
  quickEditAddressErrorMessage,
  quickEditBillingAddressDto,
  quickEditErrorMessage,
  quickEditErrors,
  quickEditValueFrom,
} from './customer-quick-edit.util';

/** QUI-1255 — reglas del «Editar» del cliente en el checkout del POS. */
describe('customer-quick-edit.util (QUI-1255)', () => {
  const camila: PosCustomer = {
    id: 7,
    email: 'camila@test.co',
    first_name: 'Camila',
    last_name: 'Torres',
    phone: '3001112233',
    document_type: 'CC',
    document_number: '52123456',
    person_type: 'NATURAL',
    tax_regime: null,
    is_withholding_agent: false,
    created_at: new Date('2026-01-01'),
    updated_at: new Date('2026-01-01'),
  };

  describe('isSharedFinalConsumerCustomer', () => {
    it('el documento 222222222222 (con o sin separadores) es el registro compartido', () => {
      expect(isSharedFinalConsumerCustomer({ document_number: '222222222222' })).toBeTrue();
      expect(isSharedFinalConsumerCustomer({ document_number: '222.222.222.222' })).toBeTrue();
    });

    it('un cliente sin documento o con documento propio se puede editar', () => {
      expect(isSharedFinalConsumerCustomer({ document_number: undefined })).toBeFalse();
      expect(isSharedFinalConsumerCustomer({ document_number: '52123456' })).toBeFalse();
      expect(isSharedFinalConsumerCustomer(null)).toBeFalse();
    });
  });

  describe('buildQuickEditPayload', () => {
    it('sin cambios solo viajan nombre y apellido (update() los borraría si faltan)', () => {
      expect(buildQuickEditPayload(camila, quickEditValueFrom(camila))).toEqual({
        first_name: 'Camila',
        last_name: 'Torres',
      });
    });

    it('cambiar el teléfono envía el teléfono y nada del documento', () => {
      const value = { ...quickEditValueFrom(camila), phone: ' 3009998877 ' };
      expect(buildQuickEditPayload(camila, value)).toEqual({
        first_name: 'Camila',
        last_name: 'Torres',
        phone: '3009998877',
      });
    });

    it('un correo vacío no viaja; uno distinto sí', () => {
      expect(buildQuickEditPayload(camila, { ...quickEditValueFrom(camila), email: '' }).email).toBeUndefined();
      expect(
        buildQuickEditPayload(camila, { ...quickEditValueFrom(camila), email: 'CAMILA@test.co' }).email,
      ).toBeUndefined();
      expect(
        buildQuickEditPayload(camila, { ...quickEditValueFrom(camila), email: 'nueva@test.co' }).email,
      ).toBe('nueva@test.co');
    });

    it('tipo y número de documento viajan juntos aunque solo cambie el número', () => {
      const value = {
        ...quickEditValueFrom(camila),
        identity: { documentType: 'CC', documentNumber: '1020304050' },
      };
      expect(buildQuickEditPayload(camila, value)).toEqual(
        jasmine.objectContaining({ document_type: 'CC', document_number: '1020304050', verification_digit: null }),
      );
    });

    it('un NIT viaja sin el DV pegado y con su DV calculado', () => {
      const value = {
        ...quickEditValueFrom(camila),
        identity: { documentType: 'NIT', documentNumber: '900123456-1' },
      };
      const payload = buildQuickEditPayload(camila, value);
      expect(payload.document_type).toBe('NIT');
      expect(payload.document_number).toBe('900123456');
      expect(payload.verification_digit).toBe('8');
    });

    it('pasar a persona jurídica envía razón social y nombres vacíos', () => {
      const value = {
        ...quickEditValueFrom(camila),
        person_type: 'JURIDICA' as const,
        legal_name: ' Torres SAS ',
        identity: { documentType: 'NIT', documentNumber: '900123456' },
      };
      expect(buildQuickEditPayload(camila, value)).toEqual(
        jasmine.objectContaining({
          person_type: 'JURIDICA',
          legal_name: 'Torres SAS',
          first_name: '',
          last_name: '',
        }),
      );
    });

    it('agente de retención y régimen viajan solo si cambian', () => {
      const value = {
        ...quickEditValueFrom(camila),
        is_withholding_agent: true,
        tax_regime: 'COMUN' as const,
      };
      expect(buildQuickEditPayload(camila, value)).toEqual(
        jasmine.objectContaining({ is_withholding_agent: true, tax_regime: 'COMUN' }),
      );
    });

    it('una ficha sin tipo de persona, con razón social y sin nombre, se trata como jurídica', () => {
      const legacy: PosCustomer = { ...camila, person_type: null, first_name: '', last_name: '', legal_name: 'Acme SAS' };
      const value = quickEditValueFrom(legacy);
      expect(value.person_type).toBe('JURIDICA');
      expect(buildQuickEditPayload(legacy, value)).toEqual({ first_name: '', last_name: '' });
    });
  });

  describe('quickEditErrors (mismas reglas del módulo de Clientes)', () => {
    const base = quickEditValueFrom(camila);
    const withDoc = (documentType: string, documentNumber: string) =>
      quickEditErrors(camila, { ...base, identity: { documentType, documentNumber } }).document;

    it('la ficha sin cambios no tiene errores', () => {
      expect(quickEditErrors(camila, base)).toEqual({});
    });

    it('número sin tipo exige el tipo; tipo sin número exige el número', () => {
      expect(withDoc('', '52123456')).toContain('tipo de documento');
      expect(withDoc('CC', '')).toContain('número de documento');
    });

    it('vaciar el documento o el correo guardados se avisa (el servidor lo ignoraría)', () => {
      expect(withDoc('', '')).toContain('no se puede dejar vacío');
      expect(quickEditErrors(camila, { ...base, email: '' }).email).toContain('no se puede dejar vacío');
    });

    it('el número respeta el formato del catálogo DOCUMENT_TYPES', () => {
      expect(withDoc('CC', '12AB')).toContain('Número inválido');
      expect(withDoc('CC', '1020304050')).toBeUndefined();
    });

    it('PPT acepta números reales y el error dice el formato esperado (QUI-1268)', () => {
      expect(withDoc('PPT', '4829137')).toBeUndefined();
      expect(withDoc('PPT', '482913756')).toContain('solo números, de 1 a 8 dígitos');
    });

    it('no deja convertir al cliente en el «Consumidor final» compartido', () => {
      expect(withDoc('PEP', '222222222222')).toContain('Consumidor final');
    });

    it('persona jurídica exige razón social y NIT', () => {
      const juridica = { ...base, person_type: 'JURIDICA' as const };
      expect(Object.keys(quickEditErrors(camila, juridica)).sort()).toEqual(['document', 'legal_name']);
      expect(
        quickEditErrors(camila, {
          ...juridica,
          legal_name: 'Torres SAS',
          identity: { documentType: 'NIT', documentNumber: '900123456' },
        }),
      ).toEqual({});
    });

    it('correo y teléfono mal escritos se señalan', () => {
      const errors = quickEditErrors(camila, { ...base, email: 'camila@', phone: '300abc' });
      expect(errors.email).toBeDefined();
      expect(errors.phone).toBeDefined();
    });

    // Revisión r2 (H5): mismos mínimos que el formulario de Clientes.
    it('el teléfono no se puede vaciar y exige al menos 7 caracteres', () => {
      expect(quickEditErrors(camila, { ...base, phone: ' ' }).phone).toContain('no se puede dejar vacío');
      expect(quickEditErrors(camila, { ...base, phone: '300111' }).phone).toContain('al menos 7');
      expect(quickEditErrors(camila, { ...base, phone: '3001112' })).toEqual({});
    });

    it('persona natural: nombre y apellido de al menos 2 letras, y el apellido no se puede vaciar', () => {
      expect(quickEditErrors(camila, { ...base, first_name: 'C' }).first_name).toContain('al menos 2');
      expect(quickEditErrors(camila, { ...base, last_name: 'T' }).last_name).toContain('al menos 2');
      expect(quickEditErrors(camila, { ...base, last_name: '' }).last_name).toContain('Escribe el apellido');
      expect(quickEditErrors(camila, { ...base, first_name: 'Li', last_name: 'Wu' })).toEqual({});
    });

    it('pasar de jurídica a natural exige nombre y apellido', () => {
      const acme: PosCustomer = {
        ...camila, person_type: 'JURIDICA', first_name: '', last_name: '', legal_name: 'Acme SAS',
        document_type: 'NIT', document_number: '900123456',
      };
      const errors = quickEditErrors(acme, { ...quickEditValueFrom(acme), person_type: 'NATURAL' });
      expect(Object.keys(errors).sort()).toEqual(['first_name', 'last_name']);
    });

    it('una ficha antigua sin apellido ni teléfono no impide corregir el correo', () => {
      const legacy: PosCustomer = { ...camila, last_name: '', phone: undefined };
      expect(quickEditErrors(legacy, { ...quickEditValueFrom(legacy), email: 'nueva@test.co' })).toEqual({});
    });

    it('un documento antiguo fuera de formato no impide corregir el teléfono', () => {
      const legacy: PosCustomer = { ...camila, document_number: '123' };
      expect(quickEditErrors(legacy, { ...quickEditValueFrom(legacy), phone: '3009998877' })).toEqual({});
    });
  });

  describe('quickEditErrorMessage', () => {
    it('un conflicto muestra el mensaje exacto del servidor (correo o documento)', () => {
      expect(
        quickEditErrorMessage({
          status: 409,
          error: { error_code: 'SYS_CONFLICT_001', message: 'Ya existe un cliente con este correo en la organización' },
        }),
      ).toBe('Ya existe un cliente con este correo en la organización');
    });

    it('el «Consumidor final» compartido tiene su propio mensaje', () => {
      expect(
        quickEditErrorMessage({ status: 409, error: { error_code: 'CUST_GENERIC_READONLY_001', message: 'x' } }),
      ).toContain('Consumidor final');
    });
  });

  // Revisión r1 (H2): el fallo de la dirección tras guardar los datos dice la
  // causa real; un 403 no manda a «revisar la dirección».
  describe('quickEditAddressErrorMessage', () => {
    it('un 403 dice que faltan permisos y que los datos sí se guardaron', () => {
      const msg = quickEditAddressErrorMessage({
        status: 403,
        error: { statusCode: 403, error_code: 'AUTH_PERM_001', message: 'Insufficient permissions' },
      });
      expect(msg).toContain('Se guardaron los datos del cliente, pero no la dirección de facturación.');
      expect(msg).toContain('No tienes permisos para realizar esta acción.');
      expect(msg).not.toContain('Revisa la dirección');
    });

    it('sin causa conocida pide revisar la dirección', () => {
      expect(quickEditAddressErrorMessage(null)).toBe(
        'Se guardaron los datos del cliente, pero no la dirección de facturación. Revisa la dirección e intenta de nuevo.',
      );
    });
  });

  describe('dirección de facturación', () => {
    const typed = {
      address_line1: 'Calle 10 # 5-20',
      address_line2: null,
      city: 'Riohacha',
      state_province: 'La Guajira',
      country_code: 'CO',
      postal_code: null,
      phone_number: null,
      latitude: null,
      longitude: null,
      municipality_code: '44001',
    };

    it('una dirección nueva se crea como billing del cliente y NO como principal', () => {
      const dto = quickEditBillingAddressDto(typed, 7, true);
      expect(dto).toEqual({
        address_line_1: 'Calle 10 # 5-20',
        city: 'Riohacha',
        state: 'La Guajira',
        country: 'CO',
        municipality_code: '44001',
        type: 'billing',
        customer_id: 7,
      });
      expect(dto.is_primary).toBeUndefined();
    });

    it('editar una existente no cambia su tipo ni su dueño', () => {
      const dto = quickEditBillingAddressDto(typed, 7, false);
      expect(dto.type).toBeUndefined();
      expect(dto.customer_id).toBeUndefined();
    });

    // Revisión r1 (H7): borrar la segunda línea de una dirección existente
    // dejaba el valor viejo en la base porque el campo vacío no viajaba.
    it('editar una existente con la segunda línea borrada la envía vacía para limpiarla', () => {
      expect(quickEditBillingAddressDto(typed, 7, false).address_line_2).toBe('');
      expect(
        quickEditBillingAddressDto({ ...typed, address_line2: 'Apto 301' }, 7, false).address_line_2,
      ).toBe('Apto 301');
    });

    it('una nueva sin segunda línea no la envía', () => {
      expect(quickEditBillingAddressDto(typed, 7, true).address_line_2).toBeUndefined();
    });

    it('la fila guardada vuelve como billing_address del cliente de la venta', () => {
      const saved = billingAddressFromSaved({ id: 31, address_line1: 'Calle 10 # 5-20', city: 'Riohacha' }, typed);
      expect(saved).toEqual(
        jasmine.objectContaining({ id: 31, city: 'Riohacha', municipality_code: '44001', type: 'billing' }),
      );
      expect(addressPayloadFrom(saved)).toEqual(
        jasmine.objectContaining({ address_line1: 'Calle 10 # 5-20', municipality_code: '44001' }),
      );
    });
  });
});
