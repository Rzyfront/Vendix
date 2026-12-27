import { Prisma } from '@prisma/client';
import { OptionPricingService, resolveOptionSelection } from './option-pricing.service';
import { ProductOptionsService } from './product-options.service';

type Group = Parameters<typeof resolveOptionSelection>[0][number];

function option(id: number, name: string, price: number, quantity = 1): Group['options'][number] {
  return {
    id,
    name,
    price_delta: new Prisma.Decimal(price),
    component_type: 'ingredient',
    component_product_id: 100 + id,
    component_variant_id: null,
    quantity: new Prisma.Decimal(quantity),
    uom: 'g',
  };
}

const frutas: Group = {
  id: 1,
  name: 'Frutas',
  min_select: 0,
  max_select: 2,
  is_required: false,
  scope: 'per_unit',
  options: [option(11, 'Fresas', 5000, 80), option(12, 'Durazno', 4000, 60), option(13, 'Mora', 3000, 50)],
};
const cubierta: Group = {
  id: 2,
  name: 'Cubierta',
  min_select: 1,
  max_select: 1,
  is_required: true,
  scope: 'per_unit',
  options: [option(21, 'Chantilly', 0, 150), option(22, 'Ganache', 6000, 150)],
};
const velas: Group = {
  id: 3,
  name: 'Velas',
  min_select: 0,
  max_select: 1,
  is_required: false,
  scope: 'per_line',
  options: [option(31, 'Vela número', 3000)],
};

describe('resolveOptionSelection', () => {
  it('suma el delta por unidad y congela el snapshot (Fresas + Ganache = +11.000)', () => {
    const result = resolveOptionSelection([frutas, cubierta], [11, 22], 1);
    expect(result.unit_price_delta.toFixed(2)).toBe('11000.00');
    expect(result.snapshots).toEqual([
      expect.objectContaining({ option_id: 11, group_name: 'Frutas', option_name: 'Fresas', scope: 'per_unit' }),
      expect.objectContaining({ option_id: 22, group_name: 'Cubierta', option_name: 'Ganache' }),
    ]);
    expect(result.snapshots[0].quantity.toNumber()).toBe(80);
  });

  it('rechaza un grupo obligatorio sin elegir con el mensaje del selector', () => {
    expect(() => resolveOptionSelection([frutas, cubierta], [11], 1)).toThrow('Elige 1 opción en Cubierta');
  });

  it('rechaza pasar el máximo del grupo', () => {
    expect(() => resolveOptionSelection([frutas, cubierta], [11, 12, 13, 21], 1)).toThrow(
      'Puedes elegir máximo 2 en Frutas',
    );
  });

  it('rechaza ids ajenos al producto y repetidos', () => {
    expect(() => resolveOptionSelection([cubierta], [21, 999], 1)).toThrow(
      'Una de las adiciones elegidas no está disponible para este producto.',
    );
    expect(() => resolveOptionSelection([cubierta], [21, 21], 1)).toThrow('Una adición está repetida.');
  });

  it('per_line reparte su precio en el unitario; per_unit no depende de la cantidad', () => {
    const result = resolveOptionSelection([cubierta, velas], [22, 31], 2);
    // 6000 por unidad + 3000 / 2 unidades.
    expect(result.unit_price_delta.toFixed(2)).toBe('7500.00');
    expect(result.snapshots.find((s) => s.option_id === 31)?.scope).toBe('per_line');
  });

  it('per_line que no divide exacto redondea al centavo hacia arriba: la línea nunca cobra menos', () => {
    const torta: Group = { ...velas, options: [option(31, 'Topper', 10000)] };
    const result = resolveOptionSelection([torta], [31], 3);
    // 10000 / 3 = 3333.33… → 3333.34; × 3 = 10000.02, nunca 9999.99.
    expect(result.unit_price_delta.toFixed(2)).toBe('3333.34');
    expect(result.unit_price_delta.mul(3).gte(10000)).toBe(true);
  });

  it('el delta sale del servidor: el precio de la opción en base manda, no el cliente', () => {
    const caro: Group = { ...cubierta, options: [option(22, 'Ganache', 9000, 150)] };
    expect(resolveOptionSelection([caro], [22], 1).unit_price_delta.toFixed(2)).toBe('9000.00');
  });
});

describe('OptionPricingService.resolve', () => {
  function build(enabled: boolean, groups: Group[], allowOnline = true) {
    const productOptions = {
      isEnabled: jest.fn().mockResolvedValue(enabled),
      isAllowedOnline: jest.fn().mockResolvedValue(allowOnline),
      applicableForProduct: jest.fn().mockResolvedValue(groups),
    } as unknown as ProductOptionsService;
    return new OptionPricingService(productOptions);
  }

  describe('QUI-1005: «Permitir adiciones en la tienda en línea»', () => {
    it('con el flag activo la tienda en línea vende adiciones igual que hoy', async () => {
      const result = await build(true, [frutas, cubierta], true).resolve(1, 5, [11, 22], 1, {
        channel: 'ecommerce',
      });
      expect(result.unit_price_delta.toFixed(2)).toBe('11000.00');
      expect(result.snapshots.map((x) => x.option_id)).toEqual([11, 22]);
    });

    it('con el flag apagado rechaza las adiciones que llegan por la tienda en línea (4xx claro)', async () => {
      const service = build(true, [frutas], false);
      const error = await service
        .resolve(1, 5, [11], 1, { channel: 'ecommerce' })
        .catch((e: unknown) => e);
      expect(error).toMatchObject({ errorCode: 'OPT_ONLINE_DISABLED' });
      expect((error as { getStatus: () => number }).getStatus()).toBe(400);
      await expect(
        service.resolve(1, 5, [11], 1, { channel: 'ecommerce' }),
      ).rejects.toMatchObject({ errorCode: 'OPT_ONLINE_DISABLED' });
    });

    it('con el flag apagado el producto se vende solo aunque tenga un grupo obligatorio', async () => {
      const result = await build(true, [cubierta], false).resolve(1, 5, [], 1, {
        channel: 'ecommerce',
      });
      expect(result.unit_price_delta.toNumber()).toBe(0);
      expect(result.snapshots).toEqual([]);
    });

    it('el POS no lee el flag: con el flag apagado sigue vendiendo adiciones', async () => {
      const productOptions = {
        isEnabled: jest.fn().mockResolvedValue(true),
        isAllowedOnline: jest.fn().mockResolvedValue(false),
        applicableForProduct: jest.fn().mockResolvedValue([frutas]),
      };
      const service = new OptionPricingService(productOptions as unknown as ProductOptionsService);
      const result = await service.resolve(1, 5, [11], 1);
      expect(result.snapshots.map((x) => x.option_id)).toEqual([11]);
      expect(productOptions.isAllowedOnline).not.toHaveBeenCalled();
    });
  });

  it('QUI-1396: con el mismo memo el ajuste de la tienda se lee una sola vez', async () => {
    const isEnabled = jest.fn().mockResolvedValue(true);
    const service = new OptionPricingService({
      isEnabled,
      isAllowedOnline: jest.fn().mockResolvedValue(true),
      applicableForProduct: jest.fn().mockResolvedValue([frutas]),
    } as unknown as ProductOptionsService);
    const memo = {};
    await service.resolve(1, 5, [11], 1, { memo });
    await service.resolve(1, 5, [12], 1, { memo });
    expect(isEnabled).toHaveBeenCalledTimes(1);
    await service.resolve(1, 5, [11], 1);
    expect(isEnabled).toHaveBeenCalledTimes(2);
  });

  it('sin ids y sin grupos deja la línea como hoy', async () => {
    const result = await build(true, []).resolve(1, 5, undefined, 1);
    expect(result.unit_price_delta.toNumber()).toBe(0);
    expect(result.snapshots).toEqual([]);
  });

  it('con el ajuste apagado ignora la línea sin ids y rechaza ids enviados', async () => {
    const service = build(false, [cubierta]);
    expect((await service.resolve(1, 5, undefined, 1)).snapshots).toEqual([]);
    await expect(service.resolve(1, 5, [21], 1)).rejects.toThrow();
  });

  it('QUI-1277: pizza de 45.000 con dos ingredientes de 5.000 queda en 55.000, y un tercero se rechaza', async () => {
    const ingredientes: Group = {
      ...frutas,
      name: 'Ingredientes',
      options: [option(11, 'Champiñones', 5000), option(12, 'Tocineta', 5000), option(13, 'Maíz', 5000)],
    };
    const service = build(true, [ingredientes]);
    const two = await service.resolve(1, 5, [11, 12], 1);
    expect(two.unit_price_delta.add(45000).toNumber()).toBe(55000);
    await expect(service.resolve(1, 5, [11, 12, 13], 1)).rejects.toThrow('Puedes elegir máximo 2 en Ingredientes');
    await expect(service.resolve(1, 5, [11, 12, 13], 1, { channel: 'ecommerce' })).rejects.toThrow(
      'Puedes elegir máximo 2 en Ingredientes',
    );
  });

  it('QUI-1277: el grupo obligatorio se exige igual en la tienda en línea', async () => {
    await expect(build(true, [cubierta]).resolve(1, 5, [], 1, { channel: 'ecommerce' })).rejects.toThrow(
      'Elige 1 opción en Cubierta',
    );
  });

  it('con grupo obligatorio y el campo vacío (cliente con selector) rechaza la venta', async () => {
    await expect(build(true, [cubierta]).resolve(1, 5, [], 1)).rejects.toThrow('Elige 1 opción en Cubierta');
  });

  it('sin el campo (app móvil, Vexi, escáner) el grupo obligatorio no bloquea: se vende sin adiciones', async () => {
    const service = build(true, [cubierta]);
    const result = await service.resolve(1, 5, undefined, 1);
    expect(result.unit_price_delta.toNumber()).toBe(0);
    expect(result.snapshots).toEqual([]);
  });

  it('QUI-1277 (despliegue): sin el campo la línea queda igual que con la lista vacía, sin adiciones ni recargo', async () => {
    // La caja y el QR ya no mandan `option_ids` vacío (un backend anterior lo
    // rechazaba): la ausencia tiene que valer lo mismo que «sin adiciones».
    for (const groups of [[], [frutas, velas]]) {
      for (const channel of [undefined, 'ecommerce' as const]) {
        const service = build(true, groups);
        const absent = await service.resolve(1, 5, undefined, 2, { channel });
        const empty = await service.resolve(1, 5, [], 2, { channel });
        expect(absent.unit_price_delta.toNumber()).toBe(0);
        expect(absent.snapshots).toEqual([]);
        expect(absent.unit_price_delta.toNumber()).toBe(empty.unit_price_delta.toNumber());
        expect(absent.snapshots).toEqual(empty.snapshots);
      }
    }
  });

  it('un pedido programado sin el campo sigue exigiendo el grupo obligatorio, como antes', async () => {
    await expect(build(true, [cubierta]).resolve(1, 5, undefined, 1, { scheduled: true })).rejects.toThrow(
      'Elige 1 opción en Cubierta',
    );
  });
});
