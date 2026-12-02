import { BLOCK_APPEARANCE_FIELDS } from '../templates/app-page.types';
import { LANDING_BUILDER_CATALOG } from './landing-builder.catalog';

const def = (type: string) => LANDING_BUILDER_CATALOG.blocks.find((b) => b.type === type)!;
const keys = (type: string) => def(type).fields.map((f) => f.key);
const APPEARANCE_KEYS = BLOCK_APPEARANCE_FIELDS.map((f) => f.key);

/** Field keys each section had before QUI-1091 S4: they must stay, in order, as a prefix. */
const LEGACY_KEYS: Record<string, string[]> = {
  hero: ['badge', 'title', 'subtitle', 'cta_label', 'secondary_cta_label'],
  about: ['title', 'body'],
  features: ['title', 'items'],
  store_gallery: ['title', 'subtitle', 'images'],
  testimonials: ['title', 'subtitle', 'items'],
  faq: ['title', 'subtitle', 'items'],
  location_hours: ['title', 'address', 'hours', 'phone', 'maps_url'],
  products_grid: ['title', 'subtitle'],
  promo_banner: ['badge', 'title', 'subtitle', 'cta_label'],
  contact: ['title', 'description'],
  footer_cta: ['title', 'subtitle', 'cta_label'],
};

describe('LANDING_BUILDER_CATALOG display options (QUI-1091 S4)', () => {
  it('keeps every existing field key and order, only appending', () => {
    for (const [type, legacy] of Object.entries(LEGACY_KEYS)) {
      expect(keys(type).slice(0, legacy.length)).withContext(type).toEqual(legacy);
    }
  });

  it('every landing section gets the shared appearance fields', () => {
    for (const block of LANDING_BUILDER_CATALOG.blocks) {
      const appearance = block.fields.filter((f) => 'group' in f && f.group === 'appearance').map((f) => f.key);
      for (const key of APPEARANCE_KEYS) expect(appearance).withContext(block.type).toContain(key);
    }
  });

  it('hero gets image_url, a carousel of images (max 6) and a variant', () => {
    const fields = def('hero').fields;
    expect(fields.find((f) => f.key === 'image_url')?.kind).toBe('media');
    const images = fields.find((f) => f.key === 'images');
    expect(images?.kind).toBe('list');
    expect(images && 'max' in images ? images.max : 0).toBe(6);
    const variant = fields.find((f) => f.key === 'variant');
    expect(variant && 'options' in variant ? variant.options.map((o) => o.value) : []).toEqual([
      'centered',
      'image_right',
      'background',
    ]);
  });

  it('store_gallery gets a grid/carousel/mosaic variant', () => {
    const variant = def('store_gallery').fields.find((f) => f.key === 'variant');
    expect(variant && 'options' in variant ? variant.options.map((o) => o.value) : []).toEqual([
      'grid',
      'carousel',
      'mosaic',
    ]);
  });

  it('contact is a single, movable, removable, hideable section with only title, description and appearance', () => {
    const contact = def('contact');
    expect(contact.single).toBeTrue();
    expect(contact.pinned).toBeUndefined();
    expect(contact.virtual).toBeUndefined();
    expect(contact.removable).not.toBe(false);
    expect(keys('contact')).toEqual(['title', 'description', ...APPEARANCE_KEYS]);
  });
});
