import { canonicalPartyDocument, nitDvIssues, withCanonicalDocument, type PartyDocumentFields } from './import-party-document';

/**
 * Como dueño que sube sus clientes con una columna «NIT» y sin tipo de
 * documento, quiero que mis empresas queden con su NIT, para facturarles bien.
 */
const FIELDS: PartyDocumentFields = { type: 'document_type', number: 'document_number', dv: 'verification_digit', personType: 'person_type', legalName: 'legal_name' };
const document = (data: Record<string, unknown>) => {
  const { type, number, dv } = canonicalPartyDocument(data, FIELDS, 'by_person_type');
  return [type, number, dv];
};
const row = (data: Record<string, unknown>) => ({ id: 1, data }) as never;

describe('documento de un cliente sin tipo', () => {
  it.each([
    ['900123456-8', 'NIT', '900123456', '8'],
    ['900.123.456 - 8', 'NIT', '900123456', '8'],
    ['900123457', 'NIT', '900123457', null],
    ['9001234568', 'NIT', '900123456', '8'],
    ['52100104', 'CC', '52100104', null],
    ['1020304050', 'CC', '1020304050', null],
    ['1001-2', 'CC', '10012', null],
  ])('%s es %s %s', (number, ...expected) => {
    expect(document({ document_number: number })).toEqual(expected);
  });

  it('el tipo que trae el archivo manda', () => {
    expect(document({ document_type: 'CE', document_number: '900123457' })).toEqual(['CE', '900123457', null]);
    expect(document({ person_type: 'Persona natural', document_number: '900123457' })).toEqual(['CC', '900123457', null]);
  });

  it('un dígito de verificación que no es se avisa, no se pega al número', () => {
    expect(nitDvIssues(row({ document_number: '900123456-7' }), FIELDS, 'by_person_type').map((i) => [i.code, i.suggestion])).toEqual([['nit_dv_mismatch', '8']]);
  });

  it('una empresa toma el nombre de la fila como razón social; una persona con NIT conserva el suyo', () => {
    expect(withCanonicalDocument(row({ document_number: '900123456-8', first_name: 'Ferretería Andina SAS' }), FIELDS, 'by_person_type').data).toMatchObject({
      document_type: 'NIT', person_type: 'JURIDICA', legal_name: 'Ferretería Andina SAS',
    });
    const person = withCanonicalDocument(row({ document_number: '79456123-2', first_name: 'Pedro' }), FIELDS, 'by_person_type').data;
    expect(person).toMatchObject({ document_type: 'NIT', document_number: '79456123', person_type: 'NATURAL' });
    expect(person).not.toHaveProperty('legal_name');
  });
});
