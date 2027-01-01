import {
  explainSupportRule,
  supportRejectionReasons,
} from './support-document-rules.util';

describe('reglas del documento soporte en lenguaje claro (QUI-1549)', () => {
  it('explica las cuatro reglas del caso, con su código', () => {
    const reasons = supportRejectionReasons(
      'Documento soporte rechazado: Regla DSAZ13: No se está informando el Nombre del estándar.; Regla DSAD03: ProfileID no contiene el literal “DIAN 2.1: documento soporte”; Regla DSAJ08a: No fue informado el conjunto de elementos correctos; Regla DSAB12b: Valor final del rango',
    );
    expect(reasons.length).toBe(4);
    expect(reasons[0]).toContain('no tienes que corregir nada');
    expect(reasons[1]).toContain('(DSAD03)');
    expect(reasons[2]).toContain('código postal');
    expect(reasons[3]).toContain('El número final de la resolución');
    expect(reasons[3]).toContain('(DSAB12b)');
  });

  it('solo manda a editar la resolución en lo que se puede cambiar', () => {
    for (const code of ['DSAB10b', 'DSAB11b']) {
      expect(explainSupportRule(code)).toContain('crea la resolución correcta');
      expect(explainSupportRule(code)).not.toContain('Corrígela');
    }
    expect(explainSupportRule('DSAB05b')).toContain('Si no te deja cambiarlo');
    expect(explainSupportRule('DSAB12b')).toContain('Corrígela en Resoluciones');
  });

  it('deja el texto de la DIAN en lo que no conoce', () => {
    expect(supportRejectionReasons('Dirección inválida')).toEqual([
      'Dirección inválida',
    ]);
    expect(
      supportRejectionReasons('Regla DSAB12b: x; Regla DSXX99: otro motivo')[1],
    ).toBe('otro motivo (DSXX99)');
    expect(supportRejectionReasons(null)).toEqual([]);
  });

  it('cubre la nota de ajuste y no toca las reglas de la factura', () => {
    expect(explainSupportRule('NSAJ08a')).toContain('código postal');
    expect(explainSupportRule('FAB12b')).toBeNull();
    expect(explainSupportRule(undefined)).toBeNull();
  });
});
