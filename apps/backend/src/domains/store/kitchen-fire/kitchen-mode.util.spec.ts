import {
  kitchenPanelSettings,
  normalizeHybridPrintTrigger,
  normalizeKitchenMode,
  resolveHybridPrintPolicyFrom,
  resolveKitchenMode,
  shouldAutoPrintTicket,
  usesKdsBoard,
} from './kitchen-mode.util';

describe('normalizeKitchenMode', () => {
  it.each([undefined, null, 'foo', 'virtual', '', 'PHYSICAL', 'HYBRID', 1, true])(
    '%p => virtual',
    (raw) => {
      expect(normalizeKitchenMode(raw)).toBe('virtual');
    },
  );

  it("'physical' => physical", () => {
    expect(normalizeKitchenMode('physical')).toBe('physical');
  });

  it("'hybrid' => hybrid (QUI-1301)", () => {
    expect(normalizeKitchenMode('hybrid')).toBe('hybrid');
  });
});

describe('usesKdsBoard (QUI-1301)', () => {
  it('virtual e híbrido usan el tablero; físico no', () => {
    expect(usesKdsBoard('virtual')).toBe(true);
    expect(usesKdsBoard('hybrid')).toBe(true);
    expect(usesKdsBoard('physical')).toBe(false);
  });
});

describe('resolveKitchenMode', () => {
  const clientWith = (row: any) => ({
    store_settings: { findFirst: jest.fn().mockResolvedValue(row) },
  });

  it('physical solo si el setting es exactamente physical', async () => {
    const c = clientWith({ settings: { restaurant: { kitchen_mode: 'physical' } } });
    await expect(resolveKitchenMode(c, 1)).resolves.toBe('physical');
    expect(c.store_settings.findFirst).toHaveBeenCalledWith({
      where: { store_id: 1 },
      select: { settings: true },
    });
  });

  it('hybrid si el setting es exactamente hybrid', async () => {
    const c = clientWith({ settings: { restaurant: { kitchen_mode: 'hybrid' } } });
    await expect(resolveKitchenMode(c, 1)).resolves.toBe('hybrid');
  });

  it('fila ausente o sin restaurant => virtual', async () => {
    await expect(resolveKitchenMode(clientWith(null), 1)).resolves.toBe('virtual');
    await expect(resolveKitchenMode(clientWith({ settings: {} }), 1)).resolves.toBe('virtual');
  });
});

describe('política de impresión híbrida (QUI-1301)', () => {
  it('disparador ausente o basura => manual', () => {
    expect(normalizeHybridPrintTrigger(undefined)).toBe('manual');
    expect(normalizeHybridPrintTrigger('always')).toBe('manual');
    expect(normalizeHybridPrintTrigger('on_fire')).toBe('on_fire');
    expect(normalizeHybridPrintTrigger('on_preparation')).toBe('on_preparation');
  });

  it('solo está activa en híbrido; tiendas existentes quedan apagadas', () => {
    expect(resolveHybridPrintPolicyFrom(undefined).enabled).toBe(false);
    expect(
      resolveHybridPrintPolicyFrom({
        kitchen_mode: 'virtual',
        hybrid_printing: { print_trigger: 'on_fire' },
      }).enabled,
    ).toBe(false);
    expect(resolveHybridPrintPolicyFrom({ kitchen_mode: 'physical' }).enabled).toBe(false);
    const p = resolveHybridPrintPolicyFrom({ kitchen_mode: 'hybrid' });
    expect(p).toEqual(
      expect.objectContaining({ enabled: true, trigger: 'manual' }),
    );
    expect(p.screenOnlyKdsIds.size).toBe(0);
  });

  it('por estación: las de «solo pantalla» nunca imprimen solas', () => {
    const p = resolveHybridPrintPolicyFrom({
      kitchen_mode: 'hybrid',
      hybrid_printing: { print_trigger: 'on_fire', screen_only_kds_ids: [3, 'x', 4.5] },
    });
    expect([...p.screenOnlyKdsIds]).toEqual([3]);
    expect(shouldAutoPrintTicket(p, 'on_fire', 2)).toBe(true);
    expect(shouldAutoPrintTicket(p, 'on_fire', 3)).toBe(false);
    // Solo el evento configurado.
    expect(shouldAutoPrintTicket(p, 'on_preparation', 2)).toBe(false);
  });
});

describe('kitchenPanelSettings (QUI-1484)', () => {
  it('normaliza lo que falta y solo lleva los ajustes de cocina', () => {
    expect(kitchenPanelSettings({ restaurant: { kitchen_mode: 'physical', auto_delivery: true } })).toEqual({
      kitchen_mode: 'physical',
      tables_auto_fire_on_add: false,
      kitchen_auto_fire: { enabled: false },
    });
  });

  it.each([null, {}, { general: {} }])('sin ajustes de restaurante no dice nada (%j)', (settings) => {
    expect(kitchenPanelSettings(settings)).toBeNull();
  });
});
