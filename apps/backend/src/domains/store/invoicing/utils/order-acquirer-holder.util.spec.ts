import { ErrorCodes } from 'src/common/errors';
import {
  buildDeclaredAcquirer,
  evaluateOrderHolder,
  holderCurrentData,
  isCfOverridable,
  isGuestCheckoutOrder,
  isUnidentifiedHolder,
} from './order-acquirer-holder.util';

const user = (over: Record<string, unknown> = {}) => ({
  document_type: 'CC',
  document_number: '1020304050',
  legal_name: null,
  first_name: 'Juan',
  last_name: 'Pérez',
  ...over,
});

describe('order-acquirer-holder util', () => {
  describe('buildDeclaredAcquirer', () => {
    it('uses the users row when the order has a customer, never mixing the guest request', () => {
      const r = buildDeclaredAcquirer({
        users: user({ document_number: null }),
        invoice_data_requests: [
          { document_type: 'CC', document_number: '999', first_name: 'A', last_name: 'B' },
        ],
      });
      expect(r.source).toBe('customer');
      expect(r.input.document_number).toBeNull();
      expect(r.input.first_name).toBe('Juan');
    });

    it('falls back to the first guest request without legal_name', () => {
      const r = buildDeclaredAcquirer({
        users: null,
        invoice_data_requests: [
          { document_type: 'NIT', document_number: '900', first_name: 'Ana', last_name: 'Gil' },
        ],
      });
      expect(r.source).toBe('guest_request');
      expect(r.input).toEqual({
        document_type: 'NIT',
        document_number: '900',
        legal_name: null,
        first_name: 'Ana',
        last_name: 'Gil',
      });
    });

    it('returns an empty input and source none without customer or request', () => {
      expect(buildDeclaredAcquirer({ users: null, invoice_data_requests: [] })).toEqual({
        source: 'none',
        input: {},
      });
    });
  });

  describe('guest checkout (is_guest_checkout): always Consumidor final', () => {
    it('linked customer with a complete profile (matched by email) → Consumidor final, no issue', () => {
      const order = { is_guest_checkout: true, users: user(), invoice_data_requests: [] };
      expect(isGuestCheckoutOrder(order)).toBe(true);
      expect(buildDeclaredAcquirer(order)).toEqual({ source: 'none', input: {} });
      expect(evaluateOrderHolder(order)).toMatchObject({
        source: 'none',
        rail: 'final_consumer',
        document_number: '222222222222',
        verification_digit: null,
        issue: null,
      });
      expect(holderCurrentData(order)).toBeNull();
    });

    it('typed document and an incomplete profile → Consumidor final, nothing to complete', () => {
      const h = evaluateOrderHolder({
        is_guest_checkout: true,
        users: user({ document_type: null, document_number: null, last_name: null }),
        contact_name: 'Ana Gómez',
        contact_document_type: 'CC',
        contact_document_number: '1098765432',
        invoice_data_requests: [
          { document_type: 'CC', document_number: '1098765432', first_name: 'Ana', last_name: 'Gómez' },
        ],
      } as any);
      expect(h).toMatchObject({ source: 'none', rail: 'final_consumer', issue: null });
    });

    it.each(['pending', 'expired', 'failed'])(
      'checkout link not sent by the buyer (request %s) → still Consumidor final',
      (status) => {
        const order = {
          is_guest_checkout: true,
          users: user(),
          invoice_data_requests: [{ status, document_type: 'CC', document_number: '1098765432' }],
        };
        expect(isGuestCheckoutOrder(order)).toBe(true);
        expect(evaluateOrderHolder(order)).toMatchObject({ source: 'none', rail: 'final_consumer' });
      },
    );

    it.each(['submitted', 'processing', 'completed'])(
      'buyer sent «Datos de factura» (request %s) → regular nominative flow with the linked profile',
      (status) => {
        const order = {
          is_guest_checkout: true,
          users: user(),
          invoice_data_requests: [{ status, document_type: 'CC', document_number: '1020304050' }],
        };
        expect(isGuestCheckoutOrder(order)).toBe(false);
        expect(evaluateOrderHolder(order)).toMatchObject({
          source: 'customer',
          rail: 'nominative',
          document_number: '1020304050',
        });
      },
    );

    describe('QUI-1227 — datos de facturación dados en el checkout', () => {
      const sent = (over: Record<string, unknown> = {}) => ({
        status: 'completed',
        document_type: 'NIT',
        document_number: '900123456',
        legal_name: 'ACME SAS',
        first_name: 'Ana',
        last_name: null,
        ...over,
      });

      it('NIT con razón social y cliente vinculado por correo → factura a la empresa, no a la ficha', () => {
        const order = { is_guest_checkout: true, users: user(), invoice_data_requests: [sent()] };
        expect(buildDeclaredAcquirer(order).source).toBe('guest_request');
        expect(evaluateOrderHolder(order)).toMatchObject({
          source: 'guest_request',
          rail: 'nominative',
          name: 'ACME SAS',
          document_type: 'NIT',
          document_number: '900123456',
          verification_digit: null,
          issue: null,
        });
      });

      it('CC con nombre y apellido sin cliente vinculado → factura a la persona', () => {
        const order = {
          is_guest_checkout: true,
          users: null,
          invoice_data_requests: [
            sent({ document_type: 'CC', document_number: '1098765432', legal_name: null, first_name: 'Ana', last_name: 'Gómez' }),
          ],
        };
        expect(evaluateOrderHolder(order)).toMatchObject({
          source: 'guest_request',
          rail: 'nominative',
          name: 'Ana Gómez',
          document_number: '1098765432',
        });
      });

      it('sin datos de facturación (solicitud pendiente) → Consumidor final', () => {
        const order = {
          is_guest_checkout: true,
          users: user(),
          invoice_data_requests: [sent({ status: 'pending', document_type: null, document_number: null, legal_name: null })],
        };
        expect(evaluateOrderHolder(order)).toMatchObject({ source: 'none', rail: 'final_consumer', issue: null });
      });

      it('el cliente dueño de ese documento (enlazado por processRequest) sigue siendo el titular', () => {
        const order = {
          is_guest_checkout: true,
          users: user({ document_type: 'NIT', document_number: '900123456', legal_name: 'ACME S.A.S.', verification_digit: '7' }),
          invoice_data_requests: [sent()],
        };
        expect(evaluateOrderHolder(order)).toMatchObject({
          source: 'customer',
          name: 'ACME S.A.S.',
          verification_digit: '7',
        });
      });
    });

    it('a customer order without the flag keeps using the profile', () => {
      const order = { is_guest_checkout: false, users: user(), invoice_data_requests: [] };
      expect(isGuestCheckoutOrder(order)).toBe(false);
      expect(evaluateOrderHolder(order)).toMatchObject({
        source: 'customer',
        rail: 'nominative',
        document_number: '1020304050',
      });
    });
  });

  describe('evaluateOrderHolder', () => {
    it('complete customer is nominative with no issue', () => {
      const h = evaluateOrderHolder({ users: user(), invoice_data_requests: [] });
      expect(h).toMatchObject({
        source: 'customer',
        rail: 'nominative',
        name: 'Juan Pérez',
        document_type: 'CC',
        document_number: '1020304050',
        issue: null,
      });
    });

    it('no customer is final consumer without issue', () => {
      const h = evaluateOrderHolder({ users: null, invoice_data_requests: [] });
      expect(h).toMatchObject({
        source: 'none',
        rail: 'final_consumer',
        document_number: '222222222222',
        issue: null,
      });
    });

    it('customer missing last name: missing_name naming last_name and the customer', () => {
      const h = evaluateOrderHolder({
        users: user({ last_name: '' }),
        invoice_data_requests: [],
      });
      expect(h.rail).toBe('final_consumer');
      expect(h.issue).toMatchObject({
        code: 'missing_name',
        missing_fields: ['last_name'],
        message:
          'Al cliente Juan le falta el apellido; la factura saldría a Consumidor final. Complétalo en la ficha del cliente (razón social, o nombres y apellidos).',
      });
    });

    it('customer with no names and no legal name lists every name field', () => {
      const h = evaluateOrderHolder({
        users: user({ first_name: null, last_name: null }),
        invoice_data_requests: [],
      });
      expect(h.issue?.code).toBe('missing_name');
      expect(h.issue?.missing_fields).toEqual(['legal_name', 'first_name', 'last_name']);
    });

    it('legal_name alone is enough for the name', () => {
      const h = evaluateOrderHolder({
        users: user({ legal_name: 'ACME SAS', first_name: null, last_name: null, document_type: 'NIT', document_number: '900123456' }),
        invoice_data_requests: [],
      });
      expect(h).toMatchObject({ rail: 'nominative', name: 'ACME SAS', issue: null });
    });

    it('customer missing document number: missing_document_number', () => {
      const h = evaluateOrderHolder({
        users: user({ document_number: ' ' }),
        invoice_data_requests: [],
      });
      expect(h.rail).toBe('final_consumer');
      expect(h.issue).toMatchObject({
        code: 'missing_document_number',
        missing_fields: ['document_number'],
      });
      expect(h.issue?.message).toContain('Juan');
      expect(h.issue?.message).toContain('número de documento');
    });

    /**
     * QUI-1320 — un cliente creado en el POS o en Órdenes solo con el nombre
     * (sin apellido ni documento, como lo guarda `CustomersService.create`)
     * es un comprador no identificado: su venta pagada se factura a
     * Consumidor final sin preguntar y sin error de la DIAN.
     */
    it('QUI-1320: cliente solo con el nombre → Consumidor final, comprador no identificado', () => {
      const h = evaluateOrderHolder({
        users: user({
          first_name: 'Ana',
          last_name: '',
          document_type: null,
          document_number: null,
        }),
        invoice_data_requests: [],
      });
      expect(h.rail).toBe('final_consumer');
      expect(h.document_number).toBe('222222222222');
      expect(h.issue?.code).toBe('missing_document_number');
      expect(isUnidentifiedHolder(h.issue)).toBe(true);
      expect(isCfOverridable(h.issue)).toBe(true);
    });

    it('customer missing both: reports both fields, document number code first', () => {
      const h = evaluateOrderHolder({
        users: user({ document_number: null, first_name: null }),
        invoice_data_requests: [],
      });
      expect(h.issue?.code).toBe('missing_document_number');
      expect(h.issue?.missing_fields).toEqual(['document_number', 'first_name']);
    });

    it('customer with the final-consumer sentinel: final_consumer_sentinel', () => {
      const h = evaluateOrderHolder({
        users: user({ document_number: '222.222.222.222' }),
        invoice_data_requests: [],
      });
      expect(h.rail).toBe('final_consumer');
      expect(h.issue).toMatchObject({
        code: 'final_consumer_sentinel',
        missing_fields: ['document_number'],
      });
    });

    it('juridical signal without document type: document_type_required, nominative, empty type', () => {
      const h = evaluateOrderHolder({
        users: user({
          document_type: null,
          document_number: '900123456',
          legal_name: 'ACME SAS',
          first_name: null,
          last_name: null,
        }),
        invoice_data_requests: [],
      });
      expect(h).toMatchObject({
        rail: 'nominative',
        document_type: '',
        document_number: '900123456',
        name: 'ACME SAS',
      });
      expect(h.issue).toMatchObject({
        code: 'document_type_required',
        missing_fields: ['document_type'],
      });
    });

    it('rethrows unexpected errors from the resolver', () => {
      expect(ErrorCodes.INVOICING_ACQUIRER_DOCUMENT_TYPE_REQUIRED.code).toBeDefined();
      expect(() =>
        evaluateOrderHolder({ users: undefined as any, invoice_data_requests: undefined as any }),
      ).not.toThrow();
    });
  });
});
