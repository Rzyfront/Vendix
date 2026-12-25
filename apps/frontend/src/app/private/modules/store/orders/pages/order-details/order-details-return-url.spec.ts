import { isInternalReturnUrl } from './order-details-page.component';

/** QUI-1288 — «Volver» de la orden regresa a la sesión de caja de donde vino. */
describe('isInternalReturnUrl', () => {
  it('acepta rutas internas con su query (la sesión a reabrir)', () => {
    expect(isInternalReturnUrl('/admin/cash-registers?cash_session=7')).toBeTrue();
    expect(isInternalReturnUrl('/pos?cash_session=7')).toBeTrue();
  });

  it('rechaza otros hosts, esquemas y vacíos', () => {
    expect(isInternalReturnUrl('//evil.example/x')).toBeFalse();
    expect(isInternalReturnUrl('https://evil.example')).toBeFalse();
    expect(isInternalReturnUrl('/\\evil.example')).toBeFalse();
    expect(isInternalReturnUrl('/javascript:alert(1)')).toBeFalse();
    expect(isInternalReturnUrl('')).toBeFalse();
    expect(isInternalReturnUrl(null)).toBeFalse();
  });
});
