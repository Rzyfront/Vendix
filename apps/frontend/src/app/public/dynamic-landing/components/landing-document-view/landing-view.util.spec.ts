import type { CrmBlock } from '../../blocks/landing-blocks.types';
import { sectionAppearance } from './landing-view.util';

const block = (props: Record<string, unknown>): CrmBlock => ({ id: 'b', type: 'about', props });

describe('sectionAppearance (QUI-1091 S2/S4)', () => {
  it('returns null when no appearance prop is set (legacy sections)', () => {
    expect(sectionAppearance(block({}))).toBeNull();
    expect(sectionAppearance(block({ title: 'Hola', body: 'x' }))).toBeNull();
  });

  it('ignores invalid values', () => {
    expect(
      sectionAppearance(block({ background_color: 'red', background_image_url: 'javascript:alert(1)', spacing: 'huge', align: 'justify', overlay_opacity: 'a' })),
    ).toBeNull();
  });

  it('applies a safe background color', () => {
    const a = sectionAppearance(block({ background_color: '#112233' }))!;
    expect(a.style['background-color']).toBe('#112233');
    expect(a.classes).toContain('crm-landing-section--bg');
  });

  it('applies a background image with its overlay and a dark tone', () => {
    const a = sectionAppearance(block({ background_image_url: 'https://cdn.example.com/a.jpg', overlay_opacity: 55 }))!;
    expect(a.style['background-image']).toContain('url("https://cdn.example.com/a.jpg")');
    expect(a.style['--crm-section-overlay']).toBe('rgba(0, 0, 0, 0.55)');
    expect(a.classes).toContain('crm-landing-section--on-image');
  });

  it('defaults the overlay to 40 % when the image has none', () => {
    const a = sectionAppearance(block({ background_image_url: 'https://cdn.example.com/a.jpg' }))!;
    expect(a.style['--crm-section-overlay']).toBe('rgba(0, 0, 0, 0.4)');
  });

  it('maps spacing and align to classes', () => {
    const a = sectionAppearance(block({ spacing: 'spacious', align: 'center' }))!;
    expect(a.classes).toEqual(['crm-landing-section--spacing-spacious', 'crm-landing-section--align-center']);
    expect(a.style).toEqual({});
  });
});
