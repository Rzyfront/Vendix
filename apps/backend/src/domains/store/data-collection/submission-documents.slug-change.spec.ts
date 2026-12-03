import { isUnderPrefix } from './submission-documents.service';

/**
 * QUI-1003 — los adjuntos ya guardados conservan el slug con el que se
 * subieron. Tras cambiar el slug de la tienda, el prefijo se reconstruye con el
 * slug nuevo: la pertenencia se decide por ids para que sigan firmándose.
 */
describe('isUnderPrefix · cambio de slug (QUI-1003)', () => {
  const newPrefix =
    'organizations/acme-3/stores/tienda-nueva-7/data-collection/';

  it('un adjunto subido con el slug anterior sigue siendo de la tienda', () => {
    expect(
      isUnderPrefix(
        'organizations/acme-3/stores/tienda-vieja-7/data-collection/rut.pdf',
        newPrefix,
      ),
    ).toBe(true);
  });

  it('un adjunto de otra tienda sigue siendo ajeno', () => {
    expect(
      isUnderPrefix(
        'organizations/acme-3/stores/tienda-nueva-8/data-collection/rut.pdf',
        newPrefix,
      ),
    ).toBe(false);
    expect(
      isUnderPrefix(
        'organizations/otra-4/stores/tienda-nueva-7/data-collection/rut.pdf',
        newPrefix,
      ),
    ).toBe(false);
  });

  it('fuera de data-collection o con traversal sigue rechazado', () => {
    expect(
      isUnderPrefix(
        'organizations/acme-3/stores/tienda-vieja-7/products/a.png',
        newPrefix,
      ),
    ).toBe(false);
    expect(
      isUnderPrefix(
        'organizations/acme-3/stores/tienda-vieja-7/data-collection/../x',
        newPrefix,
      ),
    ).toBe(false);
  });
});
