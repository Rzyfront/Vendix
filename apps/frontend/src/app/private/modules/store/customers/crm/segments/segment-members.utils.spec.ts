import { frozenSegmentName, identifiersFromRows, rowsFromText } from './segment-members.utils';

describe('segment-members.utils', () => {
  it('with identifier headers reads only those columns', () => {
    const rows = [
      ['Nombre', 'Dirección', 'Correo electrónico', 'Cédula', 'Total'],
      ['Ana Gil', 'Calle 45 #12-34', 'ana@shop.co', 123456789012, '150000'],
      ['Luis', 'Cra 7 # 80-12', '', '1020304050', '98000'],
    ];
    expect(identifiersFromRows(rows)).toEqual(['ana@shop.co', '123456789012', '1020304050']);
  });

  it('without headers reads emails, documents and phones and skips names', () => {
    const rows = [
      ['Nombre', 'Apellido', 'Ciudad'],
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
