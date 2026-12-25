import {
  buildDianNitChangedWarning,
  pickIdentityCiiu,
  pickIdentityNit,
  readOwnerIdentityNit,
  resolveCiiu,
  resolveIdentityNit,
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

  /**
   * r1 H6 — la tienda de prod «con dos CIIU»: el JSON dice A, la columna B y el
   * legado de ICA C. Una sola regla: gana A; sin JSON, B; sin columna, C.
   */
  describe('resolveCiiu (caso «dos CIIU»)', () => {
    const A = '4711';
    const B = '4719';
    const C = '5611';

    it('JSON ciiu gana a la columna y al legado de ICA', () => {
      expect(resolveCiiu({ fiscal_data: { ciiu: A }, ciiu_code: B, ica_ciiu_code: C })).toBe(A);
      expect(resolveCiiu({ fiscal_data: { ciiu_code: A }, ciiu_code: B, ica_ciiu_code: C })).toBe(A);
    });

    it('solo columna → B; solo legado → C; nada → null', () => {
      expect(resolveCiiu({ fiscal_data: {}, ciiu_code: B, ica_ciiu_code: C })).toBe(B);
      expect(resolveCiiu({ fiscal_data: null, ciiu_code: null, ica_ciiu_code: ` ${C} ` })).toBe(C);
      expect(resolveCiiu({ fiscal_data: null, ica_ciiu_code: 5611 })).toBeNull();
      expect(resolveCiiu(null, undefined)).toBeNull();
    });

    it('la tienda va antes que su organización; la organización solo es respaldo', () => {
      expect(resolveCiiu({ ciiu_code: B }, { fiscal_data: { ciiu: A } })).toBe(B);
      expect(resolveCiiu({ fiscal_data: {} }, { fiscal_data: { ciiu: A }, ciiu_code: B })).toBe(A);
      expect(resolveCiiu({}, { ciiu_code: B })).toBe(B);
    });

    it('el XML (resolvedor del emisor) usa la misma regla con columna y legado', () => {
      const base = { nit: '900123456' };
      const xml = (src: Record<string, unknown>) =>
        tryResolveTenantFiscalIdentity({ ...base, ...src }).identity.ciiu_code;
      expect(xml({ fiscal_data: { ciiu: A }, ciiu_code: B, ica_ciiu_code: C })).toBe(A);
      expect(xml({ fiscal_data: {}, ciiu_code: B, ica_ciiu_code: C })).toBe(B);
      expect(xml({ fiscal_data: {}, ica_ciiu_code: C })).toBe(C);
      expect(xml({ fiscal_data: {} })).toBe('');
    });
  });

  describe('resolveIdentityNit', () => {
    it('par del JSON (nit > tax_id) gana a la columna; la columna es respaldo', () => {
      expect(resolveIdentityNit({ nit: '900123456', tax_id: '111' }, '555')).toBe('900123456');
      expect(resolveIdentityNit({ tax_id: '111' }, '555')).toBe('111');
      expect(resolveIdentityNit({}, ' 555 ')).toBe('555');
      expect(resolveIdentityNit(null, null)).toBeUndefined();
    });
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

    it('r5 H12: un documento que no es NIT (CC/CE) no lleva DV, solo el NIT mantiene el módulo 11', async () => {
      const cc = {
        tax_id: null,
        nit_type: 'CC',
        store_settings: { settings: { fiscal_data: { nit: '1020304050' } } },
      };
      expect(await readOwnerIdentityNit(storeDb(cc), { organization_id: 1, store_id: 2 })).toEqual({
        nit: '1020304050',
        nit_dv: '',
        nit_type: 'CC',
      });
      const nit = { ...cc, nit_type: 'NIT', store_settings: { settings: { fiscal_data: { nit: '900123456' } } } };
      expect((await readOwnerIdentityNit(storeDb(nit), { organization_id: 1, store_id: 2 })).nit_dv).toBe('8');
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
