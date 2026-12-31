import { isUsableTranscript, soundsLikeEcho } from './vex-live.util';

describe('texto oído en vivo (QUI-1540)', () => {
  const answer = 'Hoy vendiste **$ 450.000** en 12 órdenes. ¿Quieres ver las ventas de ayer?';

  it('reconoce la propia voz de Vex y no lo que dice la persona', () => {
    expect(soundsLikeEcho('en 12 órdenes, ¿quieres ver las ventas de ayer?', answer)).toBeTrue();
    expect(soundsLikeEcho('Sí, y también las de la semana pasada', answer)).toBeFalse();
    // Repetir un pedazo corto es una respuesta válida.
    expect(soundsLikeEcho('las ventas de ayer', answer)).toBeFalse();
  });

  it('descarta lo vacío y lo que se inventa con ruido', () => {
    for (const text of ['', ' ... ', 'Subtítulos realizados por la comunidad de Amara.org', '[Música]'])
      expect(isUsableTranscript(text)).withContext(text).toBeFalse();
    for (const text of ['Sí', '12', 'Gracias', '¿Cuánta música vendí?'])
      expect(isUsableTranscript(text)).withContext(text).toBeTrue();
  });
});
