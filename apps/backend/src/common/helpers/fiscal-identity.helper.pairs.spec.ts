import {
  buildDianNitChangedWarning,
  pickIdentityCiiu,
  pickIdentityNit,
  readOwnerIdentityNit,
  tryResolveTenantFiscalIdentity,
} from './fiscal-identity.helper';

/**
 * C7d (Parte C): UNA fuente de lectura para los pares nit/tax_id y
 * ciiu/ciiu_code/settings.ica.ciiu_code. La clave principal gana; la secundaria
 * es respaldo. Sin migración: los 2 NIT viejos y el doble CIIU de prod se
 * resuelven al leer.
 */
describe('pares de la identidad fiscal (C7d)', () => {
  describe('pickIdentityNit', () => {
    it('nit gana sobre tax_id; tax_id es respaldo; vacío si no hay', () => {
      expect(pickIdentityNit({ nit: '900123456', tax_id: '111111111' })).toBe('900123456');
      expect(pickIdentityNit({ nit: '  ', tax_id: '111111111' })).toBe('111111111');
      expect(pickIdentityNit({})).toBeUndefined();
      expect(pickIdentityNit(null)).toBeUndefined();
    });
  });

  describe('pickIdentityCiiu', () => {
    it('ciiu gana sobre ciiu_code y este sobre los respaldos (p. ej. settings.ica.ciiu_code)', () => {
      expect(pickIdentityCiiu({ ciiu: '4711', ciiu_code: '4719' }, '9999')).toBe('4711');
      expect(pickIdentityCiiu({ ciiu_code: '4719' }, '9999')).toBe('4719');
      expect(pickIdentityCiiu({}, null, ' 9999 ')).toBe('9999');
      expect(pickIdentityCiiu(null)).toBe('');
    });
  });

  it('el resolvedor del emisor usa los mismos pickers (no divergen del XML)', () => {
    const { identity } = tryResolveTenantFiscalIdentity({
      nit: '',
      fiscal_data: { nit: '900123456', tax_id: '111111111', ciiu: '4711', ciiu_code: '4719' },
    });
    expect(identity.nit).toBe('900123456');
    expect(identity.ciiu_code).toBe('4711');
  });

  describe('readOwnerIdentityNit', () => {
    const storeDb = (row: any) => ({ stores: { findFirst: jest.fn().mockResolvedValue(row) } });
    const orgDb = (row: any) => ({ organizations: { findUnique: jest.fn().mockResolvedValue(row) } });

    it('tienda: JSON nit > tax_id > columna; el DV se deriva y el tipo cae a NIT', async () => {
      const row = {
        tax_id: '555555555',
        nit_type: null,
        store_settings: { settings: { fiscal_data: { nit: '900123456', tax_id: '111111111' } } },
      };
      expect(await readOwnerIdentityNit(storeDb(row), { organization_id: 1, store_id: 2 })).toEqual({
        nit: '900123456',
        nit_dv: '8',
        nit_type: 'NIT',
      });
      const fallback = { ...row, store_settings: null };
      expect((await readOwnerIdentityNit(storeDb(fallback), { organization_id: 1, store_id: 2 })).nit).toBe('555555555');
    });

    it('organización: lee la columna cuando no hay fiscal_data; sin NIT devuelve vacío', async () => {
      expect(
        (await readOwnerIdentityNit(orgDb({ tax_id: '900123456-8', organization_settings: null }), { organization_id: 1, store_id: null })).nit,
      ).toBe('900123456');
      expect(
        await readOwnerIdentityNit(orgDb(null), { organization_id: 1, store_id: null }),
      ).toMatchObject({ nit: '', nit_dv: '' });
    });
  });

  describe('buildDianNitChangedWarning', () => {
    const db = (active: boolean) => ({ dian_configurations: { findFirst: jest.fn().mockResolvedValue(active ? { id: 1 } : null) } });
    const owner = { organization_id: 1, store_id: 2 };

    it('avisa solo con NIT anterior y nuevo distintos y DIAN activa', async () => {
      expect(await buildDianNitChangedWarning(db(true), owner, '900123456', '811999888')).toEqual({
        code: 'DIAN_NIT_CHANGED_WITH_ACTIVE_DIAN',
        message: expect.stringContaining('certificado y la habilitación DIAN son del NIT anterior'),
      });
      expect(await buildDianNitChangedWarning(db(false), owner, '900123456', '811999888')).toBeNull();
      expect(await buildDianNitChangedWarning(db(true), owner, '900123456', '900.123.456-8')).toBeNull();
      expect(await buildDianNitChangedWarning(db(true), owner, null, '811999888')).toBeNull();
      expect(await buildDianNitChangedWarning(db(true), owner, '900123456', undefined)).toBeNull();
    });
  });
});
