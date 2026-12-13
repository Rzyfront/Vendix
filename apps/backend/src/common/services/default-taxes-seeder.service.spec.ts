import { DefaultTaxesSeederService } from './default-taxes-seeder.service';

/**
 * FQ5 (RQ5.9): «Cargar impuestos base» respects the RUT responsibilities
 * (box 53) of the fiscal entity. IVA only to VAT-responsible (O-48), INC only
 * to INC-responsible (O-33), ICA only for the entity's own municipality, and
 * withholdings are never created as product taxes.
 */
describe('DefaultTaxesSeederService (FQ5 · RQ5.9)', () => {
  let prisma: any;
  let created: string[];
  let service: DefaultTaxesSeederService;

  function setup(opts: {
    responsibilities?: string[];
    municipality?: string | null;
    icaRate?: { municipality_name: string; rate_per_mil: number } | null;
  }) {
    created = [];
    prisma = {
      withoutScope: () => prisma,
      store_settings: {
        findUnique: jest.fn().mockResolvedValue({
          settings: {
            general: { name: 'Tienda' },
            fiscal_data: { tax_responsibilities: opts.responsibilities ?? [] },
          },
        }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      organization_settings: { findUnique: jest.fn().mockResolvedValue(null) },
      addresses: {
        findFirst: jest.fn().mockResolvedValue(
          opts.municipality ? { municipality_code: opts.municipality } : null,
        ),
      },
      ica_municipal_rates: {
        findFirst: jest.fn().mockResolvedValue(opts.icaRate ?? null),
      },
      stores: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      tax_categories: {
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
        create: jest.fn().mockImplementation(async ({ data }) => {
          created.push(data.name);
          return { id: created.length };
        }),
      },
      tax_rates: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
        create: jest.fn().mockResolvedValue({}),
      },
    };
    service = new DefaultTaxesSeederService(prisma);
  }

  const run = () => service.seed({ scope: 'STORE', store_id: 1, organization_id: 10 });

  it('no responsable de IVA (O-49): no crea IVA', async () => {
    setup({ responsibilities: ['O-49'], municipality: '05001' });
    await run();
    expect(created.some((n) => n.startsWith('IVA'))).toBe(false);
  });

  it('responsable de IVA (O-48): crea IVA 19, 5 y 0 pero no INC', async () => {
    setup({ responsibilities: ['O-48'], municipality: '05001' });
    await run();
    expect(created).toEqual(['IVA 19%', 'IVA 5%', 'IVA 0%']);
  });

  it('restaurante responsable de INC (O-33) sin O-48: solo Impoconsumo', async () => {
    setup({ responsibilities: ['O-33'], municipality: '05001' });
    await run();
    expect(created).toEqual(['Impoconsumo 8%']);
  });

  it('nunca crea «ICA Bogotá» en otra ciudad; usa la tarifa del municipio propio si existe', async () => {
    setup({
      responsibilities: ['O-48'],
      municipality: '05001',
      icaRate: { municipality_name: 'Medellín', rate_per_mil: 7 },
    });
    await run();
    expect(created).not.toContain('ICA Bogotá');
    expect(created).toContain('ICA Medellín');
    expect(prisma.ica_municipal_rates.findFirst.mock.calls[0][0].where).toMatchObject({
      municipality_code: '05001',
    });
  });

  it('tienda de Bogotá (11001) recibe «ICA Bogotá»', async () => {
    setup({ responsibilities: ['O-48'], municipality: '11001' });
    await run();
    expect(created).toContain('ICA Bogotá');
  });

  it('sin municipio no crea ICA', async () => {
    setup({ responsibilities: ['O-48'], municipality: null });
    await run();
    expect(created.some((n) => n.startsWith('ICA'))).toBe(false);
  });

  it('sin responsabilidades declaradas (indeterminado) falla cerrado: no crea IVA ni INC', async () => {
    setup({ responsibilities: [], municipality: null });
    const result = await run();
    // Sin responsabilidades declaradas no se crea IVA, INC ni ICA.
    expect(created).toEqual([]);
    expect(result.categories_processed).toBe(0);
  });

  describe('H1 (impuestos-venta): entidad sin impuestos de venta aplicables', () => {
    it('O-49 sin INC y sin tarifa ICA: 0 categorías y deja la marca «sin impuestos de venta» sin pisar otras claves', async () => {
      setup({ responsibilities: ['O-49'], municipality: '05001', icaRate: null });
      const result = await run();

      expect(created).toEqual([]);
      expect(result.categories_processed).toBe(0);
      expect(prisma.store_settings.upsert).toHaveBeenCalledTimes(1);
      const arg = prisma.store_settings.upsert.mock.calls[0][0];
      expect(arg.where).toEqual({ store_id: 1 });
      expect(arg.update.settings).toMatchObject({
        general: { name: 'Tienda' },
        fiscal_data: { tax_responsibilities: ['O-49'] },
        sales_taxes: {
          no_sales_taxes_confirmed_at: expect.any(String),
          skipped: ['IVA 19%', 'IVA 5%', 'IVA 0%', 'Impoconsumo 8%', 'ICA'],
        },
      });
      expect(
        Number.isNaN(Date.parse(arg.update.settings.sales_taxes.no_sales_taxes_confirmed_at)),
      ).toBe(false);
    });

    it('con plantillas aplicables no escribe la marca', async () => {
      setup({ responsibilities: ['O-48'], municipality: '05001' });
      await run();
      expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
    });

    it('sin responsabilidades declaradas (indeterminado) no escribe la marca', async () => {
      setup({ responsibilities: [], municipality: null });
      await run();
      expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
    });
  });

  describe('A4 (impuestos-venta): sin retención como impuesto de venta', () => {
    it('nunca siembra «Retención en la Fuente 2.5%» ni ninguna categoría de tipo retención', async () => {
      setup({ responsibilities: ['O-48', 'O-33'], municipality: '11001' });
      await run();
      const types = prisma.tax_categories.create.mock.calls.map(
        ([arg]: [{ data: { tax_type: string } }]) => arg.data.tax_type,
      );
      expect(created).not.toContain('Retención en la Fuente 2.5%');
      expect(types.some((t: string) => ['withholding', 'reteiva', 'reteica'].includes(t))).toBe(false);
      expect(created).toEqual(['IVA 19%', 'IVA 5%', 'IVA 0%', 'Impoconsumo 8%', 'ICA Bogotá']);
    });

    it('una tienda que solo tiene la retención legada cuenta como vacía: el conteo ignora los tipos de retención', async () => {
      setup({ responsibilities: ['O-48'], municipality: '05001' });
      await run();
      expect(prisma.tax_categories.count).toHaveBeenCalledWith({
        where: {
          store_id: 1,
          AND: [
            {
              OR: [
                { tax_type: null },
                { tax_type: { notIn: ['withholding', 'reteiva', 'reteica'] } },
              ],
            },
          ],
        },
      });
    });

    it.each([false, true])(
      'tienda con la retención legada (force=%s): la fila legada no recibe update ni delete',
      async (force) => {
        setup({ responsibilities: ['O-48'], municipality: '05001' });
        const LEGACY = { id: 99, name: 'Retención en la Fuente 2.5%' };
        prisma.tax_categories.delete = jest.fn();
        prisma.tax_categories.deleteMany = jest.fn();
        prisma.tax_categories.findFirst.mockImplementation(
          async ({ where }: { where: { name: string } }) =>
            where.name === LEGACY.name ? { id: LEGACY.id } : null,
        );
        // Sales-tax count ignores the legacy row, so it does not block the seed.
        prisma.tax_categories.count.mockResolvedValue(0);
        await service.seed({ scope: 'STORE', store_id: 1, organization_id: 10, force });
        const updatedIds = prisma.tax_categories.update.mock.calls.map(
          ([arg]: [{ where: { id: number } }]) => arg.where.id,
        );
        expect(updatedIds).not.toContain(LEGACY.id);
        expect(prisma.tax_categories.delete).not.toHaveBeenCalled();
        expect(prisma.tax_categories.deleteMany).not.toHaveBeenCalled();
        expect(created).not.toContain(LEGACY.name);
      },
    );
  });
});
