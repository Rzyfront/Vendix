import { readBackLine, withUnconfirmedNotice } from './applied-output';

const line = (output: object) => readBackLine(JSON.stringify(output));

describe('readBackLine: lo que Vex sabe de una escritura ya aplicada', () => {
  it('releído: cuenta lo guardado', () => {
    expect(line({ verificado: true, quedo: { precio: 777 } })).toBe(
      'guardado: {"precio":777}',
    );
  });

  it('sin poder releer: sin confirmar, con la nota', () => {
    expect(line({ verificado: false, nota: 'No lo repitas.' })).toBe(
      'sin confirmar. No lo repitas.',
    );
  });

  // Las listas responden `quedo` con lo pedido cuando la relectura falla.
  it('lista sin poder releer: nunca da por guardado el nombre pedido', () => {
    const answer = line({
      verificado: false,
      revisar:
        'Se guardó, pero no pude volver a leerlo. No lo repitas: compruébalo con list_tables.',
      quedo: [{ id: 5, nombre: 'Mesa 20' }],
    });
    expect(answer).toMatch(/^sin confirmar\. Se guardó, pero no pude volver a leerlo/);
    expect(answer).not.toContain('guardado:');
    expect(answer).not.toContain('Mesa 20');
  });

  it('lista que quedó distinta: conserva qué revisar', () => {
    expect(
      line({
        verificado: false,
        revisar: 'Quedó distinto de lo pedido: Mesa 20.',
        quedo: [{ id: 5, nombre: 'Mesa 2' }],
      }),
    ).toBe('sin confirmar. Quedó distinto de lo pedido: Mesa 20.');
  });

  it('sin relectura no inventa una línea', () => {
    expect(line({ summary: 'Listo' })).toBeUndefined();
  });

  it('el resumen de una lista ya trae su aviso: no se le suma otro', () => {
    const output = JSON.stringify({ verificado: false, revisar: 'x' });
    expect(withUnconfirmedNotice(output, 'Se creó 1.', 300)).toBe('Se creó 1.');
  });
});
