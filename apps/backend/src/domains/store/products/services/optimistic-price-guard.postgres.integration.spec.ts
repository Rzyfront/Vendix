import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { assertOptimisticPriceGuard } from './optimistic-price-guard';

/**
 * Review #1482 r8 P3-4 — guardia optimista de los ajustes masivos de precio
 * (QUI-754) contra Postgres real.
 *
 * Como administrador de la tienda en Productos → Edición masiva, quiero que un
 * «Subir 10 %» no pise un precio que otra persona cambió mientras se aplicaba,
 * para no guardar «precio viejo + ajuste».
 *
 * Los specs unitarios mockean `updateMany`; aquí se comprueba que la
 * comparación `WHERE base_price = <Decimal leído> AND sale_price IS NULL`
 * sobre columnas `Decimal(12,2)` es exacta: pasa sin cambio concurrente y da
 * 409 con él. Los valores esperados se arman igual que la edición masiva:
 * `row[field] ?? null` sobre la fila leída con Prisma.
 *
 * Corre SOLO con `VENDIX_DESTRUCTIVE_E2E=1` contra una base desechable (job
 * «Backend Workflows Postgres» de CI).
 */
describeDestructiveE2E('guardia optimista de precios contra Postgres real', () => {
  jest.setTimeout(60_000);

  const prisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let organizationId: number;
  let storeId: number;

  const GUARDED = ['base_price', 'sale_price', 'is_on_sale'] as const;

  async function createProduct(label: string) {
    const product = await db.products.create({
      data: {
        store_id: storeId,
        name: `Guardia ${label} ${run}`,
        slug: `guardia-${label}-${run}`,
        base_price: new Prisma.Decimal('1000.10'),
        cost_price: new Prisma.Decimal('600.00'),
      },
      select: { id: true },
    });
    return product.id;
  }

  /** Igual que la edición masiva: lee la fila y arma `field → valor ?? null`. */
  async function readExpected(id: number) {
    const row = await db.products.findFirst({
      where: { id, store_id: storeId },
      select: { base_price: true, sale_price: true, is_on_sale: true },
    });
    return Object.fromEntries(
      GUARDED.map((field) => [
        field,
        (row as Record<string, unknown>)[field] ?? null,
      ]),
    ) as Record<string, Prisma.Decimal | number | string | null>;
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    const org = await db.organizations.create({
      data: {
        name: `Guardia org ${run}`,
        slug: `guardia-org-${run}`,
        email: `guardia-${run}@example.com`,
        tax_id: `GUARD${run}`.slice(0, 50),
        state: 'active',
      },
      select: { id: true },
    });
    organizationId = org.id;
    const store = await db.stores.create({
      data: {
        name: `Guardia tienda ${run}`,
        slug: `guardia-store-${run}`,
        organization_id: organizationId,
        industries: ['administration'],
      },
      select: { id: true },
    });
    storeId = store.id;
  });

  // Base desechable y nombres únicos por corrida: como el resto de specs
  // contra Postgres, no se borra nada al terminar.
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('sin cambio concurrente la guardia pasa (Decimal igual y sale_price IS NULL)', async () => {
    const id = await createProduct('ok');
    const expected = await readExpected(id);
    expect(expected.sale_price).toBeNull();

    await expect(
      db.$transaction((tx) =>
        assertOptimisticPriceGuard(tx, id, storeId, expected),
      ),
    ).resolves.toBeUndefined();
  });

  it('si otro cambia el precio base entre la lectura y la escritura ⇒ 409', async () => {
    const id = await createProduct('base');
    const expected = await readExpected(id);

    await db.products.update({
      where: { id },
      data: { base_price: new Prisma.Decimal('1000.20') },
    });

    const error = await db
      .$transaction((tx) => assertOptimisticPriceGuard(tx, id, storeId, expected))
      .catch((e) => e);
    expect(error.getStatus()).toBe(409);
  });

  it('si otro activa una oferta (sale_price deja de ser NULL) ⇒ 409', async () => {
    const id = await createProduct('sale');
    const expected = await readExpected(id);

    await db.products.update({
      where: { id },
      data: { sale_price: new Prisma.Decimal('900.00'), is_on_sale: true },
    });

    const error = await db
      .$transaction((tx) => assertOptimisticPriceGuard(tx, id, storeId, expected))
      .catch((e) => e);
    expect(error.getStatus()).toBe(409);
  });

  it('el producto de otra tienda no pasa la guardia aunque los valores coincidan', async () => {
    const id = await createProduct('scope');
    const expected = await readExpected(id);

    const error = await db
      .$transaction((tx) =>
        assertOptimisticPriceGuard(tx, id, storeId + 1_000_000, expected),
      )
      .catch((e) => e);
    expect(error.getStatus()).toBe(409);
  });
});
