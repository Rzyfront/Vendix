import { toGuestContactColumns, toGuestDocumentColumns } from './guest-contact.util';

describe('toGuestContactColumns', () => {
  it('joins first and last name, strips phone spaces and normalizes the email', () => {
    expect(
      toGuestContactColumns({
        first_name: ' Ana ',
        last_name: 'Pérez',
        phone: '300 123 4567',
        email: ' Ana@Example.com ',
      }),
    ).toEqual({
      contact_name: 'Ana Pérez',
      contact_phone: '3001234567',
      contact_email: 'ana@example.com',
    });
  });

  it('accepts a single name field (guest booking form)', () => {
    expect(toGuestContactColumns({ name: 'Ana  María', phone: '311' })).toEqual({
      contact_name: 'Ana María',
      contact_phone: '311',
      contact_email: null,
    });
  });

  it('returns null when nothing was typed', () => {
    expect(toGuestContactColumns(null)).toBeNull();
    expect(toGuestContactColumns({ first_name: ' ', phone: '' })).toBeNull();
  });

  it('cuts values to the column limits', () => {
    const result = toGuestContactColumns({ name: 'a'.repeat(300), phone: '1'.repeat(60) });
    expect(result?.contact_name).toHaveLength(200);
    expect(result?.contact_phone).toHaveLength(40);
  });
});

describe('toGuestDocumentColumns', () => {
  it('keeps the typed type and number without separators', () => {
    expect(
      toGuestDocumentColumns({ document_type: ' cc ', document_number: '1.020.304-050 ' }),
    ).toEqual({ contact_document_type: 'CC', contact_document_number: '1020304050' });
  });

  it('drops the verification digit of a NIT typed with a hyphen', () => {
    expect(
      toGuestDocumentColumns({ document_type: 'NIT', document_number: '900.123.456-8' }),
    ).toEqual({ contact_document_type: 'NIT', contact_document_number: '900123456' });
  });

  it('keeps the number when no type was typed', () => {
    expect(toGuestDocumentColumns({ document_number: '1020304050' })).toEqual({
      contact_document_type: null,
      contact_document_number: '1020304050',
    });
  });

  it('returns null without a document number', () => {
    expect(toGuestDocumentColumns(null)).toBeNull();
    expect(toGuestDocumentColumns({ document_type: 'CC', document_number: ' - ' })).toBeNull();
  });
});
