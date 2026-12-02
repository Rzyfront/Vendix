import { BOOKING_BUILDER_CATALOG } from '../page-builder/booking/booking-builder';
import { PRODUCT_PAGE_BUILDER_CATALOG } from '../page-builder/product-page/product-page-builder';
import { SERVICE_PAGE_BUILDER_CATALOG } from '../page-builder/service-page/service-page-builder';
import { STORE_HOME_BUILDER_CATALOG } from '../page-builder/store-home/store-home-builder';
import { LANDING_BUILDER_CATALOG } from '../landing-builder/landing-builder.catalog';
import { CRM_BLOCK_TYPES } from '../../../../../public/dynamic-landing/blocks/landing-blocks.types';
import type { AppKind } from '../interfaces/store-app.interface';
import type { BuilderCatalog } from './builder.types';
import { APP_SECTION_REGISTRY, appSections, editorFor, isSectionAllowed } from './app-sections.registry';

const CATALOGS: Record<string, BuilderCatalog> = {
  product_page: PRODUCT_PAGE_BUILDER_CATALOG,
  service_page: SERVICE_PAGE_BUILDER_CATALOG,
  booking: BOOKING_BUILDER_CATALOG,
  store_home: STORE_HOME_BUILDER_CATALOG,
  landing: LANDING_BUILDER_CATALOG,
};

const SINGLES: Record<string, string[]> = {
  product_page: ['hero', 'complements'],
  service_page: ['hero', 'services', 'products'],
  booking: ['hero', 'search', 'checkin_info', 'products'],
  store_home: ['hero', 'apps'],
  landing: ['hero', 'contact'],
};

describe('APP_SECTION_REGISTRY (QUI-1091 S1/S6)', () => {
  for (const kind of Object.keys(CATALOGS)) {
    describe(kind, () => {
      it('the builder catalog offers exactly the registry sections', () => {
        const catalogTypes = CATALOGS[kind].blocks.map((b) => b.type).sort();
        expect(catalogTypes).toEqual([...appSections(kind as AppKind)].sort());
      });

      it('single flags and max sections match the registry', () => {
        const entry = APP_SECTION_REGISTRY[kind as AppKind];
        const catalogSingles = CATALOGS[kind].blocks.filter((b) => b.single).map((b) => b.type).sort();
        expect(catalogSingles).toEqual([...entry.singleSections].sort());
        expect([...entry.singleSections].sort()).toEqual([...SINGLES[kind]].sort());
        expect(CATALOGS[kind].maxBlocks).toBe(entry.maxSections);
      });
    });
  }

  it('landing sections are the CRM block types and use the landing editor', () => {
    expect([...appSections('landing')].sort()).toEqual(([...CRM_BLOCK_TYPES] as string[]).sort());
    expect(editorFor('landing')).toBe('landing');
    expect(APP_SECTION_REGISTRY.landing.document).toBe('crm_landing');
    expect(APP_SECTION_REGISTRY.landing.maxSections).toBe(20);
  });

  it('page kinds use the page editor over an app_page document', () => {
    for (const kind of ['product_page', 'service_page', 'booking', 'store_home'] as AppKind[]) {
      expect(editorFor(kind)).toBe('page');
      expect(APP_SECTION_REGISTRY[kind].document).toBe('app_page');
      expect(APP_SECTION_REGISTRY[kind].enabled).toBeTrue();
    }
  });

  it('the landing contact form is not offered by the product, service or booking pages; page-only sections never in the landing', () => {
    for (const kind of ['product_page', 'service_page', 'booking'] as AppKind[]) {
      expect(isSectionAllowed(kind, 'contact')).toBeFalse();
    }
    // The store home already had its own `contact` info block (a page block, not the lead form).
    expect(isSectionAllowed('store_home', 'contact')).toBeTrue();
    expect(isSectionAllowed('landing', 'contact')).toBeTrue();
    for (const type of ['complements', 'services', 'search']) {
      expect(isSectionAllowed('landing', type)).toBeFalse();
    }
    expect(isSectionAllowed('product_page', 'complements')).toBeTrue();
  });

  it('ecommerce is registered but off', () => {
    expect(APP_SECTION_REGISTRY.ecommerce).toEqual({
      enabled: false,
      editor: null,
      document: null,
      sections: [],
      singleSections: [],
      maxSections: 0,
    });
    expect(editorFor('ecommerce')).toBeNull();
    expect(isSectionAllowed('ecommerce', 'hero')).toBeFalse();
  });

  it('an unknown kind has no sections and no editor', () => {
    expect(appSections(null)).toEqual([]);
    expect(editorFor('nope')).toBeNull();
  });
});
