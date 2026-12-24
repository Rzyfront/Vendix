import {
  resolveSliderProfileLogo,
  resolveStorefrontLogoSizes,
  resolveStorefrontLogoUrl,
} from './slider-profile-logo.util';

describe('slider-profile-logo.util (QUI-1310)', () => {
  describe('resolveSliderProfileLogo', () => {
    it('apagado por defecto: sin configuración o sin enabled=true no hay logo', () => {
      expect(resolveSliderProfileLogo(undefined, 'logo.png')).toBeNull();
      expect(resolveSliderProfileLogo({}, 'logo.png')).toBeNull();
      expect(resolveSliderProfileLogo({ enabled: false }, 'logo.png')).toBeNull();
      expect(resolveSliderProfileLogo({ enabled: 'true' }, 'logo.png')).toBeNull();
    });

    it('activo sin logo de la tienda: no pinta nada', () => {
      expect(resolveSliderProfileLogo({ enabled: true }, null)).toBeNull();
      expect(resolveSliderProfileLogo({ enabled: true }, '')).toBeNull();
    });

    it('activo: circular a la izquierda por defecto', () => {
      expect(resolveSliderProfileLogo({ enabled: true }, 'logo.png')).toEqual({
        url: 'logo.png',
        shape: 'circle',
        position: 'left',
      });
    });

    it('respeta semicuadrado y derecha; valores desconocidos caen al defecto', () => {
      expect(
        resolveSliderProfileLogo({ enabled: true, shape: 'rounded', position: 'right' }, 'l.png'),
      ).toEqual({ url: 'l.png', shape: 'rounded', position: 'right' });
      expect(
        resolveSliderProfileLogo({ enabled: true, shape: 'star', position: 'top' }, 'l.png'),
      ).toEqual({ url: 'l.png', shape: 'circle', position: 'left' });
    });
  });

  it('los tamaños livianos son siempre los del logo elegido', () => {
    const sizes = { base: 'https://img.invalid/img/a/', widths: [160], width: 160, height: 80 };
    const config = {
      store_logo_url: 'tienda.png',
      customConfig: { ecommerce: { inicio: { logo_url: 'inicio.png', logo_url_sizes: sizes } } },
    };
    expect(resolveStorefrontLogoSizes('tienda.png', config)).toBeNull();
    expect(resolveStorefrontLogoSizes('inicio.png', config)).toBe(sizes);
    expect(resolveSliderProfileLogo({ enabled: true }, 'inicio.png', sizes)?.sizes).toBe(sizes);
  });

  describe('resolveStorefrontLogoUrl', () => {
    it('usa la misma cascada que el encabezado: logo de la tienda primero', () => {
      expect(
        resolveStorefrontLogoUrl(
          {
            store_logo_url: 'tienda.png',
            customConfig: { ecommerce: { inicio: { logo_url: 'inicio.png' } } },
          },
          { logo_url: 'tenant.png' },
        ),
      ).toBe('tienda.png');
      expect(
        resolveStorefrontLogoUrl(
          { customConfig: { ecommerce: { inicio: { logo_url: 'inicio.png' } } } },
          null,
        ),
      ).toBe('inicio.png');
      expect(
        resolveStorefrontLogoUrl({ customConfig: { branding: { logo: { url: 'b.png' } } } }, null),
      ).toBe('b.png');
      expect(resolveStorefrontLogoUrl({}, { logo: { url: 't.png' } })).toBe('t.png');
    });

    it('sin logo de la tienda devuelve null (nunca el logo de Vendix)', () => {
      expect(resolveStorefrontLogoUrl({ store_logo_url: '  ' }, null)).toBeNull();
      expect(resolveStorefrontLogoUrl(null, null)).toBeNull();
    });
  });
});
