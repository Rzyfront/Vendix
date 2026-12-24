import {
  customerDocumentRequirement,
  customerDocumentHint,
  electronicInvoiceWarning,
  missingElectronicInvoiceData,
} from './customer-document-requirement.util';

/**
 * cod-auto-invoicing S4 — the POS «Nuevo cliente» form never makes the
 * document mandatory by itself: a customer can be saved with no document and
 * the sale goes out as Consumidor final. The only rule left is the pair: a
 * number needs its type and a type needs its number.
 */
describe('customerDocumentRequirement', () => {
  it('requires nothing when both fields are empty', () => {
    expect(customerDocumentRequirement('', '')).toEqual({
      typeRequired: false,
      numberRequired: false,
    });
    expect(customerDocumentRequirement(null, '   ')).toEqual({
      typeRequired: false,
      numberRequired: false,
    });
  });

  it('asks for the type when only the number was typed', () => {
    expect(customerDocumentRequirement('', '1020304050')).toEqual({
      typeRequired: true,
      numberRequired: false,
    });
  });

  it('asks for the number when only the type was picked', () => {
    expect(customerDocumentRequirement('CC', '')).toEqual({
      typeRequired: false,
      numberRequired: true,
    });
  });
});

describe('customerDocumentHint', () => {
  it('says nothing when automatic invoicing is off', () => {
    expect(customerDocumentHint(false)).toBeNull();
  });

  it('explains the Consumidor final fallback when automatic invoicing is on', () => {
    expect(customerDocumentHint(true)).toBe(
      'Opcional. Sin documento, la factura electrónica saldrá a Consumidor final.',
    );
  });
});

/**
 * QUI-1320 — a customer can be created with only the name. When it is meant
 * for an electronic invoice and data are missing, the cashier sees what is
 * missing and that the invoice goes out as Consumidor final (CF).
 */
describe('missingElectronicInvoiceData', () => {
  it('a natural person with only the name lacks the document and the last name', () => {
    expect(missingElectronicInvoiceData({ firstName: 'Ana' })).toEqual([
      'el número de documento',
      'el apellido',
    ]);
  });

  it('nothing is missing with document type, number, name and last name', () => {
    expect(
      missingElectronicInvoiceData({
        personType: 'NATURAL',
        firstName: 'Ana',
        lastName: 'Pérez',
        documentType: 'CC',
        documentNumber: '1020304050',
      }),
    ).toEqual([]);
  });

  it('a number without its type still lacks the type', () => {
    expect(
      missingElectronicInvoiceData({
        firstName: 'Ana',
        lastName: 'Pérez',
        documentNumber: '1020304050',
      }),
    ).toEqual(['el tipo de documento']);
  });

  it('the Consumidor final document does not count as a document', () => {
    expect(
      missingElectronicInvoiceData({
        firstName: 'Ana',
        lastName: 'Pérez',
        documentType: 'CC',
        documentNumber: '222222222222',
      }),
    ).toEqual(['el número de documento']);
  });

  it('a legal person needs the razón social, not first and last name', () => {
    expect(
      missingElectronicInvoiceData({
        personType: 'JURIDICA',
        documentType: 'NIT',
        documentNumber: '900123456',
      }),
    ).toEqual(['la razón social']);
  });
});

describe('electronicInvoiceWarning', () => {
  it('says nothing when the data are complete', () => {
    expect(
      electronicInvoiceWarning({
        firstName: 'Ana',
        lastName: 'Pérez',
        documentType: 'CC',
        documentNumber: '1020304050',
      }),
    ).toBeNull();
  });

  it('names what is missing and that the sale goes out as Consumidor final (CF)', () => {
    expect(electronicInvoiceWarning({ firstName: 'Ana' })).toBe(
      'Para la factura electrónica faltan el número de documento y el apellido. Sin esos datos, la venta se emite a Consumidor final (CF).',
    );
  });

  it('uses the singular with one missing field', () => {
    expect(
      electronicInvoiceWarning({
        firstName: 'Ana',
        documentType: 'CC',
        documentNumber: '1020304050',
      }),
    ).toBe(
      'Para la factura electrónica falta el apellido. Sin ese dato, la venta se emite a Consumidor final (CF).',
    );
  });
});
