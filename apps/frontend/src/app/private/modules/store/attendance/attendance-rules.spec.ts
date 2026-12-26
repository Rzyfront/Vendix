import {
  clock,
  day,
  delay,
  distanceText,
  duration,
  judge,
  longDay,
  resultText,
} from './attendance-format';
import { gpsHelp } from './attendance-gps-help';

describe('Asistencia · textos y rango (QUI-1375)', () => {
  const place = { latitude: 4.6, longitude: -74.08, radius_m: 100, max_accuracy_m: 100 };
  /** Metros al norte del punto. */
  const at = (meters: number, accuracy_m: number) => ({ lat: 4.6 + meters / 111_195, lng: -74.08, accuracy_m });

  it('juzga la posición como el servidor', () => {
    expect(judge(at(35, 10), place).verdict).toBe('in_range');
    expect(Math.round(judge(at(35, 10), place).distance_m)).toBe(35);
    expect(judge(at(150, 10), place).verdict).toBe('out_of_range');
    expect(judge(at(150, 60), place).verdict).toBe('low_accuracy');
    expect(judge(at(400, 60), place).verdict).toBe('out_of_range');
    expect(judge(at(0, 101), place).verdict).toBe('low_accuracy');
  });

  it('escribe horas, días y distancias', () => {
    expect(clock('2027-05-03T13:05:00Z', 'America/Bogota')).toMatch(/^8:05/);
    expect(clock(null, 'America/Bogota')).toBe('');
    expect(duration(485)).toBe('8:05');
    expect(duration(0)).toBe('0:00');
    expect(duration(null)).toBe('');
    expect(day('2027-05-03')).toBe('03/05/2027');
    expect(longDay('2027-05-03')).toContain('lunes');
    expect(distanceText(35.4)).toBe('35 m');
    expect(distanceText(1_200)).toBe('1,2 km');
  });

  it('lee el retraso largo en horas y nunca «A tiempo» si no se calificó', () => {
    expect([11, 59, 60, 330, 334].map(delay)).toEqual([
      '11 min',
      '59 min',
      '1 h',
      '5 h 30 min',
      '5 h 34 min',
    ]);
    expect(resultText({ status: 'late', late_minutes: 334 })).toBe('5 h 34 min tarde');
    expect(resultText({ status: 'on_time', late_minutes: 0 })).toBe('A tiempo');
    expect(resultText({ status: 'unscored', late_minutes: 0 })).toBe('Sin evaluar');
  });

  it('da los pasos de cada equipo y navegador', () => {
    const steps = (userAgent: string, maxTouchPoints = 0, installed = false) => {
      const help = gpsHelp({ userAgent, maxTouchPoints }, installed);
      return { phone: help.phone, text: [...help.device, ...help.browser].join(' ') };
    };
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1';
    const android = 'Mozilla/5.0 (Linux; Android 15) Chrome/130 Mobile Safari/537.36';
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
    const windows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130';

    expect(steps(iphone).text).toContain('Sitios web de Safari');
    expect(steps(`${iphone} CriOS/130`).text).toContain('Chrome');
    expect(steps(android).phone).toBeTrue();
    expect(steps(android, 5, true).text).toContain('ícono de Vendix');
    expect(steps(`${mac} Version/18 Safari/605`, 5).phone).withContext('iPad').toBeTrue();
    expect(steps(`${mac} Version/18 Safari/605`)).toEqual(
      jasmine.objectContaining({ phone: false, text: jasmine.stringContaining('menú Safari') }),
    );
    expect(steps(windows).text).toContain('Configuración › Privacidad y seguridad › Ubicación');
  });
});
