import { isUsableTranscript, readingWindow, soundsLikeEcho } from './vex-live.util';

describe('texto oído en vivo (QUI-1540)', () => {
  const answer = 'Hoy vendiste **$ 450.000** en 12 órdenes. ¿Quieres ver las ventas de ayer?';

  it('reconoce la propia voz de Vex y no lo que dice la persona', () => {
    expect(soundsLikeEcho('en 12 órdenes, ¿quieres ver las ventas de ayer?', answer)).toBeTrue();
    expect(soundsLikeEcho('Sí, y también las de la semana pasada', answer)).toBeFalse();
    // Repetir un pedazo corto es una respuesta válida.
    expect(soundsLikeEcho('las ventas de ayer', answer)).toBeFalse();
  });

  it('un pedazo corto es eco solo si copia lo que Vex leía en ese momento', () => {
    const reading = 'El producto más vendido fue la hamburguesa doble';
    for (const text of ['El producto más', 'más vendido fue la', 'la hamburguesa doble', 'ducto más vend'])
      expect(soundsLikeEcho(text, reading, reading)).withContext(text).toBeTrue();
    for (const text of ['Sí', 'No', 'hamburguesa', 'la doble', 'no, el producto', 'las ventas de ayer'])
      expect(soundsLikeEcho(text, reading, reading)).withContext(text).toBeFalse();
  });

  it('calcula qué parte de la respuesta estaba sonando', () => {
    const long = Array.from({ length: 200 }, (_, i) => `palabra${i}`).join(' ');
    const at = (heard_ms: number) =>
      readingWindow({ text: null, before: '', heard_ms, rate: 1 }, `**${long}**`);
    expect(at(0).trim()).toMatch(/^palabra0 /);
    expect(at(0)).not.toContain('palabra5 ');
    // A los 10 s, entre 7 y 20 letras por segundo: ni el comienzo ni el final.
    expect(at(10_000)).not.toContain('palabra0 ');
    expect(at(10_000)).toContain('palabra15 ');
    expect(at(10_000)).not.toContain('palabra100 ');
    expect(at(600_000)).toContain('palabra199');
    // La voz del dispositivo dice su frase; el final de la anterior también cuenta.
    const device = { text: 'Falta cobrar uno.', before: 'Vendiste diez pedidos.', rate: 1 };
    expect(readingWindow({ ...device, heard_ms: 300 }, 'otra cosa')).toContain('diez pedidos. Falta');
    expect(readingWindow({ ...device, heard_ms: 4000 }, 'otra cosa')).not.toContain('pedidos');
  });

  it('descarta lo vacío y lo que se inventa con ruido', () => {
    for (const text of ['', ' ... ', 'Subtítulos realizados por la comunidad de Amara.org', '[Música]'])
      expect(isUsableTranscript(text)).withContext(text).toBeFalse();
    for (const text of ['Sí', '12', 'Gracias', '¿Cuánta música vendí?'])
      expect(isUsableTranscript(text)).withContext(text).toBeTrue();
  });
});
