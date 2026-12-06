import { frozenSegmentName, identifiersFromRows, rowsFromText } from './segment-members.utils';

describe('segment-members.utils', () => {
  it('reads emails, documents and phones and skips headers and names', () => {
    const rows = [
      ['Nombre', 'Correo', 'Celular'],
      ['Ana Gil', 'ana@shop.co', '+57 300 123 4567'],
      ['Luis', '', 1020304050],
      ['Ana Gil', 'ANA@shop.co', null],
    ];
    expect(identifiersFromRows(rows)).toEqual(['ana@shop.co', '+57 300 123 4567', '1020304050']);
  });

  it('splits plain text by lines, commas, semicolons and tabs', () => {
    expect(identifiersFromRows(rowsFromText('ana@shop.co;3001234567\r\nluis@shop.co\t12345\n\n'))).toEqual([
      'ana@shop.co',
      '3001234567',
      'luis@shop.co',
      '12345',
    ]);
  });

  it('names the frozen copy with the date and keeps it within 120 characters', () => {
    expect(frozenSegmentName('VIP', new Date(2026, 11, 6))).toBe('VIP · 06/12/2026');
    expect(frozenSegmentName('x'.repeat(130), new Date(2026, 0, 1)).length).toBe(120);
  });
});
