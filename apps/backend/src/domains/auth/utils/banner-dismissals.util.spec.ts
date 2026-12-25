import {
  BANNER_DISMISSALS_MAX_ENTRIES,
  mergeBannerDismissals,
} from './banner-dismissals.util';

describe('mergeBannerDismissals (QUI-1286)', () => {
  const now = Date.parse('2026-12-17T12:00:00.000Z');

  it('guarda por tienda u organización: la misma decisión en otra tienda es otra llave', () => {
    const merged = mergeBannerDismissals(
      {},
      [
        { scope: 'store-1', banner_id: 'resolution-missing', type: 'forever', at: '2026-12-17T12:00:00.000Z' },
      ],
      now,
    );
    expect(merged['store-1:resolution-missing'].type).toBe('forever');
    expect(merged['store-2:resolution-missing']).toBeUndefined();
  });

  it('conserva lo anterior, descarta corruptos y posposiciones vencidas', () => {
    const merged = mergeBannerDismissals(
      {
        'store-1:a': { type: 'forever', at: '2026-01-01T00:00:00.000Z', version: 'v1' },
        'store-1:b': { type: 'snoozed', at: '2026-12-01T00:00:00.000Z', until: '2026-12-08T00:00:00.000Z' },
        'store-1:c': { type: 'snoozed', at: '2026-12-16T00:00:00.000Z', until: '2026-12-24T00:00:00.000Z' },
        'store-1:d': 'basura',
      },
      [
        {
          scope: 'org-9',
          banner_id: 'fiscal-obligation',
          type: 'snoozed',
          at: '2026-12-17T12:00:00.000Z',
          until: '2026-12-24T12:00:00.000Z',
          version: 'invoicing',
        },
      ],
      now,
    );
    expect(Object.keys(merged).sort()).toEqual([
      'org-9:fiscal-obligation',
      'store-1:a',
      'store-1:c',
    ]);
    expect(merged['store-1:a'].version).toBe('v1');
    expect(merged['org-9:fiscal-obligation'].until).toBe('2026-12-24T12:00:00.000Z');
  });

  it('una decisión nueva reemplaza la anterior del mismo banner', () => {
    const merged = mergeBannerDismissals(
      { 'store-1:a': { type: 'forever', at: '2026-01-01T00:00:00.000Z' } },
      [
        {
          scope: 'store-1',
          banner_id: 'a',
          type: 'snoozed',
          at: '2026-12-17T12:00:00.000Z',
          until: '2026-12-18T12:00:00.000Z',
        },
      ],
      now,
    );
    expect(merged['store-1:a'].type).toBe('snoozed');
  });

  it('aviso crítico (versión :critical): "para siempre" pasa a posponer 15 días', () => {
    const merged = mergeBannerDismissals(
      {},
      [
        {
          scope: 'store-1',
          banner_id: 'fiscal-obligation',
          type: 'forever',
          at: '2026-12-17T12:00:00.000Z',
          version: 'invoicing:critical',
        },
      ],
      now,
    );
    expect(merged['store-1:fiscal-obligation']).toEqual({
      type: 'snoozed',
      at: '2026-12-17T12:00:00.000Z',
      until: '2027-01-01T12:00:00.000Z',
      version: 'invoicing:critical',
    });
  });

  it('aviso crítico: una posposición de más de 15 días se recorta; una menor se respeta', () => {
    const merged = mergeBannerDismissals(
      {},
      [
        {
          scope: 'store-1',
          banner_id: 'fiscal-obligation',
          type: 'snoozed',
          at: '2026-12-17T12:00:00.000Z',
          until: '2099-01-01T00:00:00.000Z',
          version: 'invoicing:critical',
        },
        {
          scope: 'store-2',
          banner_id: 'fiscal-obligation',
          type: 'snoozed',
          at: '2026-12-17T12:00:00.000Z',
          until: '2026-12-24T12:00:00.000Z',
          version: 'invoicing:critical',
        },
        {
          scope: 'store-3',
          banner_id: 'fiscal-obligation',
          type: 'forever',
          at: '2026-12-17T12:00:00.000Z',
          version: 'suggestion',
        },
      ],
      now,
    );
    expect(merged['store-1:fiscal-obligation'].until).toBe('2027-01-01T12:00:00.000Z');
    expect(merged['store-2:fiscal-obligation'].until).toBe('2026-12-24T12:00:00.000Z');
    expect(merged['store-3:fiscal-obligation'].type).toBe('forever');
  });

  it('ignora un "posponer" sin fecha o ya vencido (no borra lo guardado)', () => {
    const merged = mergeBannerDismissals(
      { 'store-1:a': { type: 'forever', at: '2026-01-01T00:00:00.000Z' } },
      [{ scope: 'store-1', banner_id: 'a', type: 'snoozed', at: '2026-12-17T12:00:00.000Z' }],
      now,
    );
    expect(merged['store-1:a'].type).toBe('forever');
  });

  it(`conserva como máximo ${BANNER_DISMISSALS_MAX_ENTRIES} llaves, las más recientes`, () => {
    const current: Record<string, unknown> = {};
    for (let i = 0; i < BANNER_DISMISSALS_MAX_ENTRIES + 10; i++) {
      current[`store-${i}:a`] = {
        type: 'forever',
        at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
      };
    }
    const merged = mergeBannerDismissals(current, [], now);
    expect(Object.keys(merged)).toHaveLength(BANNER_DISMISSALS_MAX_ENTRIES);
    expect(merged['store-0:a']).toBeUndefined();
    expect(merged[`store-${BANNER_DISMISSALS_MAX_ENTRIES + 9}:a`]).toBeDefined();
  });

  it('tolera una configuración sin el mapa o con un tipo inesperado', () => {
    expect(mergeBannerDismissals(undefined, [], now)).toEqual({});
    expect(mergeBannerDismissals(['x'], [], now)).toEqual({});
  });
});
