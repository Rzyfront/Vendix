import { APP_KINDS } from '../apps.catalog';
import {
  CRM_BLOCK_TYPES,
  CRM_LANDING_SCHEMA_VERSION,
  validateCrmLandingDocument,
} from '../../crm/crm-blocks.contract';
import {
  APP_PAGE_BLOCKS,
  MAX_APP_PAGE_BLOCKS,
  PAGE_APP_KINDS,
  SINGLE_APP_PAGE_BLOCKS,
} from './app-page.contract';
import {
  APP_SECTION_REGISTRY,
  LANDING_MAX_SECTIONS,
  appSections,
  isSectionAllowed,
} from './app-sections.registry';

describe('app-sections.registry (QUI-1091)', () => {
  it('has one entry per app kind of the catalog', () => {
    expect(Object.keys(APP_SECTION_REGISTRY).sort()).toEqual(
      [...APP_KINDS].sort(),
    );
  });

  it.each(PAGE_APP_KINDS)(
    '%s equals the page contract lists plus the virtual hero',
    (kind) => {
      const entry = appSections(kind);
      expect(entry.enabled).toBe(true);
      expect(entry.editor).toBe('page');
      expect(entry.document).toBe('app_page');
      expect(entry.sections).toEqual(['hero', ...Object.keys(APP_PAGE_BLOCKS[kind])]);
      expect(entry.singleSections).toEqual(SINGLE_APP_PAGE_BLOCKS[kind]);
      expect(entry.maxSections).toBe(MAX_APP_PAGE_BLOCKS);
    },
  );

  it('landing equals the CRM landing contract and its two single sections', () => {
    const entry = appSections('landing');
    expect(entry.enabled).toBe(true);
    expect(entry.editor).toBe('landing');
    expect(entry.document).toBe('crm_landing');
    expect(entry.sections).toEqual([...CRM_BLOCK_TYPES]);
    expect([...entry.singleSections].sort()).toEqual(['contact', 'hero']);
    expect(entry.maxSections).toBe(LANDING_MAX_SECTIONS);
  });

  it('keeps LANDING_MAX_SECTIONS in step with validateCrmLandingDocument', () => {
    const doc = (count: number) => ({
      schema_version: CRM_LANDING_SCHEMA_VERSION,
      blocks: Array.from({ length: count }, (_, i) => ({
        id: `b${i}`,
        type: 'about',
        props: {},
      })),
    });
    expect(validateCrmLandingDocument(doc(LANDING_MAX_SECTIONS)).valid).toBe(true);
    expect(validateCrmLandingDocument(doc(LANDING_MAX_SECTIONS + 1)).valid).toBe(false);
  });

  it('ecommerce is registered but switched off', () => {
    expect(appSections('ecommerce')).toEqual({
      enabled: false,
      editor: null,
      document: null,
      sections: [],
      singleSections: [],
      maxSections: 0,
    });
    expect(isSectionAllowed('ecommerce', 'hero')).toBe(false);
  });

  it('shares only the exact section names the contracts really share', () => {
    const landing = new Set(appSections('landing').sections);
    const shared = (kind: string) =>
      appSections(kind).sections.filter((type) => landing.has(type)).sort();
    // `hero` is the virtual page hero / the landing hero; `testimonials` and
    // `faq` exist in both catalogs with their own fields.
    expect(shared('product_page')).toEqual(['faq', 'hero', 'testimonials']);
    expect(shared('service_page')).toEqual(['faq', 'hero', 'testimonials']);
    expect(shared('booking')).toEqual(['faq', 'hero', 'testimonials']);
    // `contact` of the store home is its contact-details card, NOT the lead form.
    expect(shared('store_home')).toEqual(['contact', 'hero']);
  });

  it('landing-only types are never offered by the product, service or booking apps', () => {
    const landingOnly = [
      'promo_banner',
      'location_hours',
      'products_grid',
      'store_gallery',
      'about',
      'features',
      'footer_cta',
      'contact',
    ];
    for (const kind of ['product_page', 'service_page', 'booking']) {
      for (const type of landingOnly) {
        expect(isSectionAllowed(kind, type)).toBe(false);
      }
    }
  });

  it('page-only types are never offered by the landing', () => {
    for (const type of ['complements', 'services', 'search', 'stay_detail', 'highlights', 'gallery']) {
      expect(isSectionAllowed('landing', type)).toBe(false);
    }
    expect(isSectionAllowed('landing', 'contact')).toBe(true);
  });

  it('an unknown kind reads as a disabled app', () => {
    expect(appSections('nope').enabled).toBe(false);
    expect(isSectionAllowed('nope', 'hero')).toBe(false);
  });
});
