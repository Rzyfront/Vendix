import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { VENDIX_BRAND_COLORS } from '../constants/vendix-brand-colors';
import { BrandingGeneratorHelper } from './branding-generator.helper';

describe('BrandingGeneratorHelper · colores por defecto', () => {
  const helper = new BrandingGeneratorHelper();
  const neutrals = {
    background_color: '#F7F9FC',
    surface_color: '#FFFFFF',
    text_color: '#182334',
    text_secondary_color: '#4A5A70',
    text_muted_color: '#A8B4C5',
    border_color: '#DCE4EE',
  };

  it('un dominio sin marca nace con la paleta de Vendix', () => {
    expect(helper.getDefaultBranding()).toMatchObject({
      primary_color: '#29EC71',
      secondary_color: '#092D20',
      accent_color: '#97FFC6',
      ...neutrals,
    });
  });

  it('sin colores elegidos, el secundario es el verde ejecutivo y no repite el principal', () => {
    const branding = helper.generateBranding({
      name: 'Tienda',
      primaryColor: undefined as unknown as string,
      secondaryColor: undefined as unknown as string,
    });
    expect(branding).toMatchObject({
      primary_color: '#29EC71',
      secondary_color: '#092D20',
      ...neutrals,
    });
  });

  it('respeta los colores que la tienda eligió', () => {
    const branding = helper.generateBranding({
      name: 'Tienda',
      primaryColor: '#aa0000',
      secondaryColor: '#001122',
      accentColor: '#F59E0B',
    });
    expect(branding).toMatchObject({
      primary_color: '#AA0000',
      secondary_color: '#001122',
      accent_color: '#F59E0B',
    });
  });

  it('la copia de la web tiene los mismos colores', () => {
    const path = join(
      __dirname,
      '../../../../frontend/src/app/core/constants/vendix-brand-colors.ts',
    );
    expect(existsSync(path)).toBe(true);
    const web = Object.fromEntries(
      [...readFileSync(path, 'utf8').matchAll(/^ {2}(\w+): '(#[0-9A-F]{6})',$/gm)].map(
        ([, key, color]) => [key, color],
      ),
    );
    expect(web).toEqual(VENDIX_BRAND_COLORS);
  });
});
