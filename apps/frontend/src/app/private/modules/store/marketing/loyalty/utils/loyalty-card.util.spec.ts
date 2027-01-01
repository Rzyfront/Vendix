import { MIN_CONTRAST, contrast, debtText, progressText, readableOn } from './loyalty-card.util';

describe('Tarjeta de fidelidad · colores y avance (QUI-1492)', () => {
  it('propone el color más cercano que sí se lee', () => {
    for (const background of ['#FFFFFF', '#000000', '#777777', '#A5301E', '#F5B83D', '#1F2937']) {
      for (const color of ['#FFFFFF', '#000000', '#888888', '#A5301E', '#F5B83D']) {
        const proposal = readableOn(color, background);
        expect(contrast(proposal, background)).withContext(`${color} sobre ${background}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
        if (contrast(color, background) >= MIN_CONTRAST) expect(proposal).toBe(color);
      }
    }
  });

  it('la propuesta cambia lo menos posible, no salta a blanco o negro', () => {
    const proposal = readableOn('#D06050', '#A5301E');
    expect(proposal).not.toBe('#FFFFFF');
    expect(contrast(proposal, '#A5301E')).toBeLessThan(5.5);
  });

  it('un color a medio escribir no se lee ni rompe la pantalla', () => {
    expect(contrast('#FFF', '#000000')).toBe(0);
    expect(readableOn('#12', '#000000')).toBe('#12');
  });

  it('una tarjeta en contra muestra 0 y dice cuánto debe', () => {
    expect(progressText(-1, 8)).toBe('0 de 8');
    expect(debtText(-1)).toBe('Debe 1 sello por una devolución');
    expect(debtText(-2)).toBe('Debe 2 sellos por devoluciones');
    expect(debtText(0)).toBeNull();
  });
});
