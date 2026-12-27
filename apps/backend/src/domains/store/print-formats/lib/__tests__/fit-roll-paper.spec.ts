import { fitRollPaper } from '../fit-roll-paper';
import { resolvePrintGeometry } from '../print-geometry';

/** Vendix Print: una plantilla de 80 mm en la impresora de 58 mm de la barra. */
const definition = (paper: Record<string, unknown>) =>
  ({ paper: { margin_mm: 2, copies: 2, ...paper }, sections: [] }) as any;
const roll80 = definition({ format: 'thermal_80', width_mm: 80, is_roll: true, printable_width_mm: 72 });

describe('fitRollPaper', () => {
  it('achica la de 80 mm a 58 mm y conserva lo demás', () => {
    const { paper } = fitRollPaper(roll80, 58);
    expect(paper).toMatchObject({ format: 'thermal_58', width_mm: 58, is_roll: true, copies: 2 });
    expect(resolvePrintGeometry(paper)).toMatchObject({ paper_width_mm: 58, printable_width_mm: 48 });
    expect(roll80.paper.format).toBe('thermal_80');
  });

  it.each([
    ['sin ancho de impresora: lo de hoy', roll80, undefined],
    ['mismo ancho', roll80, 80],
    ['ancho que no es un rollo conocido', roll80, 76],
    ['nunca ensancha', definition({ format: 'thermal_58', width_mm: 58, is_roll: true }), 80],
    ['una hoja carta no se toca', definition({ format: 'letter', width_mm: 215.9, is_roll: false }), 58],
  ])('%s', (_name, input, width) => {
    expect(fitRollPaper(input, width)).toBe(input);
  });
});
