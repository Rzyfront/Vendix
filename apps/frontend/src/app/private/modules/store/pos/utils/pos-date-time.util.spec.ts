import { POS_DATE_TIME_FORMAT, formatPosDateTime } from './pos-date-time.util';

// QUI-1070: fecha/hora de la venta (modal y tiquete de despacho) con el
// formato del tiquete impreso y la zona horaria de la tienda.
describe('formatPosDateTime (QUI-1070)', () => {
  const normalize = (text: string) => text.replace(/[  ]/g, ' ');
  const afternoonSale = '2026-11-27T19:11:48Z';

  it('muestra la hora de la tarde con p. m. y sin segundos', () => {
    const date = normalize(formatPosDateTime(afternoonSale, 'America/Bogota'));
    expect(date).toContain('27/11/26');
    expect(date).toContain('2:11');
    expect(date).toContain('p. m.');
    expect(date).not.toContain(':48');
  });

  it('usa la zona horaria de la tienda', () => {
    const date = normalize(formatPosDateTime(afternoonSale, 'Europe/Madrid'));
    expect(date).toContain('8:11');
    expect(date).toContain('p. m.');
  });

  it('sin zona de la tienda usa America/Bogota', () => {
    expect(formatPosDateTime(afternoonSale, null)).toBe(
      formatPosDateTime(afternoonSale, 'America/Bogota'),
    );
  });

  it('coincide con el formato del tiquete impreso', () => {
    const expected = new Intl.DateTimeFormat('es-CO', {
      timeZone: 'America/Bogota',
      ...POS_DATE_TIME_FORMAT,
    }).format(new Date(afternoonSale));
    expect(formatPosDateTime(afternoonSale, 'America/Bogota')).toBe(expected);
  });
});
