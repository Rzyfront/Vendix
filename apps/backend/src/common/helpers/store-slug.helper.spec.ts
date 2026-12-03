import { ErrorCodes } from '../errors';
import {
  assertStoreSlugAvailable,
  checkStoreSlugAvailability,
  isStoreSlugUniqueViolation,
} from './store-slug.helper';
import { withoutStoreFolderSlugs } from './s3-path.helper';

/**
 * QUI-1003 — validación compartida del slug al editar una tienda (desde la
 * organización y desde Configuración → General de la tienda).
 */
describe('checkStoreSlugAvailability (QUI-1003 r2)', () => {
  it('sin store_id (crear) no excluye ninguna tienda', async () => {
    const stores = { findFirst: jest.fn().mockResolvedValue(null) };

    await expect(
      checkStoreSlugAvailability(stores, { organization_id: 3, slug: 'nueva' }),
    ).resolves.toEqual({ available: true });
    expect(stores.findFirst).toHaveBeenCalledWith({
      where: { organization_id: 3, slug: 'nueva' },
      select: { id: true },
    });
  });

  it('ocupado → reason taken; formato inválido → reason invalid', async () => {
    const taken = { findFirst: jest.fn().mockResolvedValue({ id: 9 }) };
    await expect(
      checkStoreSlugAvailability(taken, {
        organization_id: 3,
        store_id: 7,
        slug: 'sur',
      }),
    ).resolves.toEqual({ available: false, reason: 'taken' });

    const unused = { findFirst: jest.fn() };
    await expect(
      checkStoreSlugAvailability(unused, { organization_id: 3, slug: 'Sur' }),
    ).resolves.toEqual({ available: false, reason: 'invalid' });
    expect(unused.findFirst).not.toHaveBeenCalled();
  });
});

describe('assertStoreSlugAvailable (QUI-1003)', () => {
  const params = { organization_id: 3, store_id: 7 };

  it('devuelve el slug recortado si nadie más lo usa en la organización', async () => {
    const stores = { findFirst: jest.fn().mockResolvedValue(null) };

    await expect(
      assertStoreSlugAvailable(stores, { ...params, slug: ' tienda-norte ' }),
    ).resolves.toBe('tienda-norte');

    expect(stores.findFirst).toHaveBeenCalledWith({
      where: { organization_id: 3, slug: 'tienda-norte', id: { not: 7 } },
      select: { id: true },
    });
  });

  it('rechaza un slug que ya usa otra tienda de la organización', async () => {
    const stores = { findFirst: jest.fn().mockResolvedValue({ id: 9 }) };

    await expect(
      assertStoreSlugAvailable(stores, { ...params, slug: 'tienda-sur' }),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.STORE_SLUG_TAKEN.code,
      status: 409,
    });
  });

  it.each([
    'Tienda Norte',
    'tienda_norte',
    '-tienda',
    'tienda-',
    'tienda--norte',
    'tiénda',
    'a',
    '',
  ])('rechaza el formato inválido %p sin consultar la base', async (slug) => {
    const stores = { findFirst: jest.fn() };

    await expect(
      assertStoreSlugAvailable(stores, { ...params, slug }),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.STORE_SLUG_INVALID.code,
      status: 400,
    });
    expect(stores.findFirst).not.toHaveBeenCalled();
  });
});

describe('isStoreSlugUniqueViolation (QUI-1003)', () => {
  it('reconoce el P2002 del slug, también sin meta.target (adaptador pg)', () => {
    expect(
      isStoreSlugUniqueViolation({
        code: 'P2002',
        meta: { target: ['organization_id', 'slug'] },
      }),
    ).toBe(true);
    expect(isStoreSlugUniqueViolation({ code: 'P2002' })).toBe(true);
  });

  it('deja pasar otros errores y los P2002 de otras columnas', () => {
    expect(
      isStoreSlugUniqueViolation({
        code: 'P2002',
        meta: { target: ['store_code'] },
      }),
    ).toBe(false);
    expect(isStoreSlugUniqueViolation({ code: 'P2025' })).toBe(false);
    expect(isStoreSlugUniqueViolation(new Error('boom'))).toBe(false);
  });
});

describe('withoutStoreFolderSlugs (QUI-1003)', () => {
  it('compara la carpeta de la tienda por ids: el slug viejo y el nuevo coinciden', () => {
    const oldKey =
      'organizations/acme-3/stores/tienda-vieja-7/data-collection/doc.pdf';
    const newPrefix =
      'organizations/acme-3/stores/tienda-nueva-7/data-collection/';

    expect(withoutStoreFolderSlugs(oldKey)).toBe(
      'organizations/3/stores/7/data-collection/doc.pdf',
    );
    expect(
      withoutStoreFolderSlugs(oldKey).startsWith(
        withoutStoreFolderSlugs(newPrefix),
      ),
    ).toBe(true);
  });

  it('no confunde tiendas cuyo slug termina en número', () => {
    // Tienda 3 con slug "local-1" frente a la tienda 13.
    expect(
      withoutStoreFolderSlugs('organizations/acme-3/stores/local-1-3/x.pdf'),
    ).toBe('organizations/3/stores/3/x.pdf');
    expect(
      withoutStoreFolderSlugs('organizations/acme-3/stores/local-13/x.pdf'),
    ).toBe('organizations/3/stores/13/x.pdf');
  });

  it('deja intacta una clave que no es de una tienda', () => {
    expect(withoutStoreFolderSlugs('ai-scans/3/store-7/a.png')).toBe(
      'ai-scans/3/store-7/a.png',
    );
  });
});
