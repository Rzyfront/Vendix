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
    /** Overrides the whole fiscal_data (e.g. to test `tax_regime`). */
    fiscalData?: Record<string, unknown>;
  }) {
    created = [];
    prisma = {
      withoutScope: () => prisma,
      store_settings: {
        findUnique: jest.fn().mockResolvedValue({
          settings: {
            general: { name: 'Tienda' },
            fiscal_data: opts.fiscalData ?? {
              tax_responsibilities: opts.responsibilities ?? [],
            },
          },
        }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      organization_settings: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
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

  // C3 (Parte C): ICA is not a sales tax, so it is never seeded.
  it('C3: no siembra ICA con tarifa municipal propia (ni Medellín ni Bogotá)', async () => {
    setup({
      responsibilities: ['O-48'],
      municipality: '05001',
      icaRate: { municipality_name: 'Medellín', rate_per_mil: 7 },
    });
    await run();
    expect(created).not.toContain('ICA Medellín');
    expect(created.some((n) => n.startsWith('ICA'))).toBe(false);
    expect(
      prisma.tax_categories.create.mock.calls.some(
        ([arg]: [{ data: { tax_type: string } }]) => arg.data.tax_type === 'ica',
      ),
    ).toBe(false);
  });

  it('C3: tienda de Bogotá (11001) ya no recibe «ICA Bogotá»', async () => {
    setup({ responsibilities: ['O-48'], municipality: '11001' });
    await run();
    expect(created).not.toContain('ICA Bogotá');
    expect(created).toEqual(['IVA 19%', 'IVA 5%', 'IVA 0%']);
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
    /** The single atomic statement that writes the marker (H6). */
    const markerSql = (): { sql: string; values: unknown[] } =>
      prisma.$executeRaw.mock.calls[0][0];

    it('O-49 sin INC y sin tarifa ICA: 0 categorías y deja la marca «sin impuestos de venta»', async () => {
      setup({ responsibilities: ['O-49'], municipality: '05001', icaRate: null });
      const result = await run();

      expect(created).toEqual([]);
      expect(result.categories_processed).toBe(0);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      const { sql, values } = markerSql();
      expect(sql).toContain('INSERT INTO store_settings');
      expect(sql).toContain('ON CONFLICT (store_id) DO UPDATE');
      expect(values[0]).toBe(1);
      const section = JSON.parse(values[2] as string);
      expect(section).toEqual({
        no_sales_taxes_confirmed_at: expect.any(String),
        skipped: ['IVA 19%', 'IVA 5%', 'IVA 0%', 'Impoconsumo 8%'],
      });
      expect(Number.isNaN(Date.parse(section.no_sales_taxes_confirmed_at))).toBe(false);
    });

    it('H6: la marca se escribe atómicamente sobre la clave sales_taxes, sin reescribir las demás claves', async () => {
      setup({ responsibilities: ['O-49'], municipality: '05001', icaRate: null });
      await run();

      // No read-modify-write of the whole settings JSON.
      expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
      const { sql, values } = markerSql();
      // The existing row only gets its `sales_taxes` path replaced.
      expect(sql).toMatch(/SET\s+settings\s*=\s*jsonb_set\(/);
      expect(sql).toContain("'{sales_taxes}'");
      // No bound value carries other settings keys into the UPDATE branch.
      const updatePayload = values[2] as string;
      expect(updatePayload).not.toContain('fiscal_data');
      expect(updatePayload).not.toContain('general');
      // The INSERT branch (row missing) starts from the store defaults.
      const insertPayload = JSON.parse(values[1] as string);
      expect(insertPayload.sales_taxes).toEqual(JSON.parse(updatePayload));
      expect(Object.keys(insertPayload).length).toBeGreaterThan(1);
    });

    it('organización O-49: la marca va a organization_settings con la misma sentencia atómica', async () => {
      setup({ responsibilities: [], municipality: null });
      prisma.store_settings.findUnique.mockResolvedValue(null);
      prisma.organization_settings.findUnique.mockResolvedValue({
        settings: { fiscal_data: { tax_responsibilities: ['O-49'] } },
      });
      await service.seed({ scope: 'ORGANIZATION', organization_id: 10 });

      expect(prisma.organization_settings.upsert).not.toHaveBeenCalled();
      const { sql, values } = markerSql();
      expect(sql).toContain('INSERT INTO organization_settings');
      expect(sql).toContain('ON CONFLICT (organization_id) DO UPDATE');
      expect(sql).toContain("'{sales_taxes}'");
      expect(values[0]).toBe(10);
    });

    it('con plantillas aplicables no escribe la marca', async () => {
      setup({ responsibilities: ['O-48'], municipality: '05001' });
      await run();
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it('sin responsabilidades declaradas (indeterminado) no escribe la marca', async () => {
      setup({ responsibilities: [], municipality: null });
      await run();
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it('régimen SIMPLIFICADO con casilla 53 vacía (INC indeterminado) y sin ICA: no escribe la marca', async () => {
      setup({
        fiscalData: { tax_regime: 'SIMPLIFICADO', tax_responsibilities: [] },
        municipality: null,
      });
      const result = await run();
      expect(created).toEqual([]);
      expect(result.categories_processed).toBe(0);
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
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
      expect(created).toEqual(['IVA 19%', 'IVA 5%', 'IVA 0%', 'Impoconsumo 8%']);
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
                { tax_type: { notIn: ['withholding', 'reteiva', 'reteica', 'ica'] } },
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

    it('H2: una retención legada llamada como una plantilla («IVA 19%») queda intacta y la plantilla se salta', async () => {
      setup({ responsibilities: ['O-48'], municipality: '05001' });
      const LEGACY = { id: 77, name: 'IVA 19%', tax_type: 'withholding' };
      const isSalesFilter = (where: { AND?: unknown[] }) =>
        Array.isArray(where.AND) && where.AND.length > 0;
      prisma.tax_categories.findFirst.mockImplementation(
        async ({ where }: { where: { name: string; AND?: unknown[] } }) => {
          if (where.name !== LEGACY.name) return null;
          // The DB row is a withholding: the sales-tax filter excludes it.
          return isSalesFilter(where) ? null : { id: LEGACY.id };
        },
      );
      const result = await service.seed({
        scope: 'STORE',
        store_id: 1,
        organization_id: 10,
        force: true,
      });

      const templateLookup = prisma.tax_categories.findFirst.mock.calls.find(
        ([arg]: [{ where: { name: string; AND?: unknown[] } }]) =>
          arg.where.name === LEGACY.name && isSalesFilter(arg.where),
      );
      expect(templateLookup[0].where.AND).toEqual([
        {
          OR: [
            { tax_type: null },
            { tax_type: { notIn: ['withholding', 'reteiva', 'reteica', 'ica'] } },
          ],
        },
      ]);
      const updatedIds = prisma.tax_categories.update.mock.calls.map(
        ([arg]: [{ where: { id: number } }]) => arg.where.id,
      );
      expect(updatedIds).not.toContain(LEGACY.id);
      expect(prisma.tax_categories.update).not.toHaveBeenCalled();
      expect(created).toEqual(['IVA 5%', 'IVA 0%']);
      expect(prisma.tax_rates.create).toHaveBeenCalledTimes(2);
      expect(result.skipped).toContain('IVA 19%');
      expect(result.categories_processed).toBe(2);
    });
  });
});
