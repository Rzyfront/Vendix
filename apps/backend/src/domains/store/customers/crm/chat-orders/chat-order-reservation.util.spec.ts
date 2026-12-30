import {
  endTimeOf,
  namedDay,
  realDate,
  saysDate,
  saysPeople,
  saysTime,
} from './chat-order-reservation.util';

// 2026-12-25 is a Friday.
describe('QUI-1516 · datos de la reserva', () => {
  it.each([
    ['para el viernes', '2026-12-25', true],
    ['para el viernes', '2026-12-24', false],
    ['el jueves no puedo, mejor el viernes', '2026-12-25', true],
    ['el 25 de diciembre', '2026-12-25', true],
    ['el 25 de diciembre', '2026-12-26', false],
    ['25/12', '2026-12-25', true],
    ['para mañana', '2026-12-24', true],
    ['esta noche', '2026-12-23', true],
    ['el 25', '2026-12-25', true],
    ['Buenos días, una mesa para 4', '2026-12-25', false],
    ['a las 8 de la mañana', '2026-12-25', false],
    ['para el viernes, no, mejor el 2 de enero', '2027-01-02', true],
    ['el viernes 26 de diciembre', '2026-12-26', false],
    ['25 dic', '2026-12-25', true],
    ['25 o 26 de diciembre', '2026-12-25', true],
    ['el 25 de diciembre', '2027-01-25', false],
    ['calle 5 #3-25', '2026-12-25', false],
    ['el viernes de la otra semana', '2026-12-31', false],
  ])('«%s» dice %s: %s', (text, date, expected) => {
    expect(saysDate(text, date)).toBe(expected);
  });

  it.each([
    ['para hoy', '2026-12-23', true],
    ['para hoy', '2026-12-24', false],
    ['para mañana en la noche', '2026-12-24', true],
    ['para mañana', '2026-12-26', false],
    ['pasado mañana', '2026-12-25', true],
    ['pasado mañana', '2026-12-24', false],
    ['esta mañana', '2026-12-23', true],
    ['en 8 días', '2026-12-31', true],
  ])('enviado el 23, «%s» dice %s: %s', (text, date, expected) => {
    expect(saysDate(text, date, '2026-12-23')).toBe(expected);
  });

  it.each([
    ['a las 8:00 p. m.', '20:00', true],
    ['a las ocho', '20:00', true],
    ['a las 20', '20:00', true],
    ['al mediodía', '12:00', true],
    ['un cuarto para las ocho', '19:45', true],
    ['a las 8', '21:00', false],
    ['una mesa', '20:00', false],
  ])('«%s» dice las %s: %s', (text, time, expected) => {
    expect(saysTime(text, time)).toBe(expected);
  });

  it('las personas: escritas, sumadas o ninguna', () => {
    expect(saysPeople('para 4 personas', 4)).toBe(true);
    expect(saysPeople('somos cuatro', 4)).toBe(true);
    expect(saysPeople('2 adultos y 3 niños', 5)).toBe(true);
    expect(saysPeople('para 4 personas', 6)).toBe(false);
  });

  it('solo fechas que existen, con su día de la semana', () => {
    expect(realDate('2026-12-25')).toBe('2026-12-25');
    expect(realDate('2026-02-30')).toBeNull();
    expect(realDate('viernes')).toBeNull();
    expect(namedDay('2026-12-25')).toBe('viernes 2026-12-25');
  });

  it('el fin es el inicio más la duración, también pasada la medianoche', () => {
    expect(endTimeOf('20:00', 90)).toBe('21:30');
    expect(endTimeOf('23:30', 60)).toBe('00:30');
  });
});
