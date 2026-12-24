import { catalogPayload } from './quick-filters-payload.util';

describe('catalogPayload — filtros rápidos solo si cambian (QUI-1292)', () => {
  it('apagado y sin cambios: no viaja, el resto sí', () => {
    expect(catalogPayload({ products_per_page: 12, enable_quick_filters: false }, false)).toEqual({
      products_per_page: 12,
    });
  });

  it('al encenderlo: viaja', () => {
    expect(catalogPayload({ enable_quick_filters: true }, false)).toEqual({ enable_quick_filters: true });
  });

  it('al apagarlo: viaja en false', () => {
    expect(catalogPayload({ enable_quick_filters: false }, true)).toEqual({ enable_quick_filters: false });
  });

  it('guardado encendido y sin cambios: viaja, para que otro ajuste no lo apague', () => {
    expect(catalogPayload({ enable_quick_filters: true }, true)).toEqual({ enable_quick_filters: true });
  });

  it('sin catálogo: no inventa nada', () => {
    expect(catalogPayload(undefined, false)).toBeUndefined();
  });
});
