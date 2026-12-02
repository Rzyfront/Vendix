// The backend contract is pure TypeScript with no imports: checking the
// templates against it here means a template can never ship a page the save
// endpoint (`PATCH /store/apps/<app>/page`) would reject.
import {
  APP_PAGE_BLOCKS,
  validateAppPage,
} from '../../../../../../../../backend/src/domains/store/apps/shared/app-page.contract';
import {
  MIN_TEXT_CONTRAST,
  contrastChecks,
  contrastRatio,
  mixColors,
} from '../../../../../public/app-page/app-page-theme';
import { APP_PAGE_TEMPLATES, APP_PAGE_VARIANTS, PAGE_APP_KINDS, applyVariant } from './index';
import { blocksToPage, pageToBlocks } from '../page-builder/page-builder-document';
import { PRODUCT_PAGE_BUILDER_CATALOG } from '../page-builder/product-page/product-page-builder';
import { SERVICE_PAGE_BUILDER_CATALOG } from '../page-builder/service-page/service-page-builder';
import { BOOKING_BUILDER_CATALOG } from '../page-builder/booking/booking-builder';

describe('Apps F2 · app page templates', () => {
  for (const kind of PAGE_APP_KINDS) {
    it(`the ${kind} base page saves as it is`, () => {
      const result = validateAppPage(kind, APP_PAGE_TEMPLATES[kind].page);
      expect(result.errors).toEqual([]);
      expect(result.valid).toBeTrue();
    });

    it(`the ${kind} editor offers exactly its own blocks`, () => {
      const editorTypes = APP_PAGE_TEMPLATES[kind].blocks.map((block) => block.type).sort();
      expect(editorTypes).toEqual(Object.keys(APP_PAGE_BLOCKS[kind]).sort());
    });
  }

  it('the booking templates ship no invented reviews, breakfast promises or fixed policy texts', () => {
    const pages = APP_PAGE_VARIANTS.booking.map((variant) => variant.page);
    for (const page of pages) {
      const json = JSON.stringify(page).toLowerCase();
      expect(json).not.toContain('desayuno');
      expect(json).not.toContain('rating_summary');
      for (const block of page.blocks) {
        if (block.type === 'testimonials') expect(block.enabled).toBeFalse();
        if (block.type === 'policies') {
          expect(block.props['check_in']).toBeFalsy();
          expect(block.props['check_out']).toBeFalsy();
          expect(block.props['cancellation']).toBeFalsy();
        }
      }
    }
  });

  it('the video block is in the product, service and booking catalogs, never in store_home', () => {
    for (const kind of ['product_page', 'service_page', 'booking'] as const) {
      const def = APP_PAGE_TEMPLATES[kind].blocks.find((b) => b.type === 'video');
      expect(def?.label).toBe('Video');
      expect(def?.fields.map((f) => f.key)).toEqual(['title', 'subtitle', 'video_url']);
      expect(Object.keys(APP_PAGE_BLOCKS[kind])).toContain('video');
    }
    expect(Object.keys(APP_PAGE_BLOCKS['store_home'])).not.toContain('video');
    expect(APP_PAGE_TEMPLATES['store_home'].blocks.some((b) => b.type === 'video')).toBeFalse();
    for (const catalog of [PRODUCT_PAGE_BUILDER_CATALOG, SERVICE_PAGE_BUILDER_CATALOG, BOOKING_BUILDER_CATALOG]) {
      expect(catalog.blocks.some((b) => b.type === 'video')).toBeTrue();
    }
  });

  it('testimonials items accept an optional link_url and an old document without it still saves', () => {
    const items = APP_PAGE_TEMPLATES['product_page'].blocks.find((b) => b.type === 'testimonials')?.fields.find((f) => f.key === 'items');
    expect(items?.kind === 'list' && items.item.some((f) => f.key === 'link_url' && f.kind === 'url')).toBeTrue();
    const doc = (extra: object) => ({
      schema_version: 1 as const,
      mode: 'sales' as const,
      hero: { title: 'P' },
      blocks: [{ id: 'testimonials', type: 'testimonials', enabled: true, props: { items: [{ name: 'Ana', quote: 'Bien', ...extra }] } }],
    });
    expect(validateAppPage('product_page', doc({})).errors).toEqual([]);
    expect(validateAppPage('product_page', doc({ link_url: 'https://instagram.com/p/x' })).errors).toEqual([]);
  });

  it('no app starts as a copy of another one', () => {
    const signatures = PAGE_APP_KINDS.map((kind) =>
      APP_PAGE_TEMPLATES[kind].page.blocks.map((block) => block.type).join(','),
    );
    expect(new Set(signatures).size).toBe(PAGE_APP_KINDS.length);
  });

  it('no app page offers a landing block', () => {
    const landingBlocks = ['hero', 'features', 'products_grid', 'store_gallery', 'promo_banner', 'about', 'contact_form', 'footer_cta'];
    for (const kind of PAGE_APP_KINDS) {
      const types = APP_PAGE_TEMPLATES[kind].blocks.map((block) => block.type);
      expect(types.filter((type) => landingBlocks.includes(type))).toEqual([]);
    }
  });

  describe('Apps F3 · template variants', () => {
    const expectedNames: Record<string, string[]> = {
      product_page: ['Base', 'Boutique', 'Clínico/limpio'],
      service_page: ['Base', 'Belleza cálida', 'Profesional sobrio'],
      booking: ['Base', 'Minimalista', 'Cálido/acogedor'],
      store_home: ['Base', 'Editorial', 'Compacta'],
    };

    for (const kind of PAGE_APP_KINDS) {
      const variants = APP_PAGE_VARIANTS[kind];

      it(`${kind} offers the base and its two variants`, () => {
        expect(variants.map((v) => v.name)).toEqual(expectedNames[kind]);
        expect(variants[0].page).toBe(APP_PAGE_TEMPLATES[kind].page);
        expect(variants[0].page.theme).toBeUndefined();
      });

      for (const variant of variants.slice(1)) {
        it(`${kind} · ${variant.name} saves as it is and only uses its app's blocks`, () => {
          const result = validateAppPage(kind, variant.page);
          expect(result.errors).toEqual([]);
          const catalog = Object.keys(APP_PAGE_BLOCKS[kind]);
          expect(variant.page.blocks.every((b) => catalog.includes(b.type))).toBeTrue();
        });

        it(`${kind} · ${variant.name} changes the order of the base and brings its own style`, () => {
          // Only the app's own blocks follow `blocks[]` on the public page;
          // the existing sections (product, services, rooms, apps) keep their place.
          const existing = new Set(APP_PAGE_TEMPLATES[kind].blocks.filter((b) => b.existing).map((b) => b.type));
          const order = (blocks: { type: string; enabled: boolean }[]) =>
            blocks.filter((b) => b.enabled && !existing.has(b.type)).map((b) => b.type).join(',');
          expect(order(variant.page.blocks)).not.toBe(order(APP_PAGE_TEMPLATES[kind].page.blocks));
          expect(Object.keys(variant.page.theme ?? {}).length).toBe(12);
        });

        it(`${kind} · ${variant.name} keeps every text readable (WCAG AA 4.5:1)`, () => {
          const checks = contrastChecks(variant.page.theme);
          expect(checks.length).toBeGreaterThanOrEqual(4);
          for (const check of checks) {
            expect(check.ratio).withContext(check.label).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
          }
          // The rating badge paints the accent on a 10 % tint of itself.
          const theme = variant.page.theme!;
          const badge = mixColors(theme.accent_color!, theme.surface_color!, 0.1);
          expect(contrastRatio(theme.accent_color!, badge)).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
        });
      }
    }

    it('using a template replaces hero, sections and style but keeps mode, sales, brand and SEO', () => {
      const current = {
        schema_version: 1 as const,
        mode: 'info' as const,
        sales: { product_mode: 'catalog' as const, show_cart: false },
        brand: { logo_url: 'https://cdn.x.co/logo.png' },
        seo: { title: 'Mi tienda' },
        hero: { title: 'Lo mío' },
        theme: { density: 'compact' as const },
        blocks: [{ id: 'faq', type: 'faq', enabled: true, props: {} }],
      };
      const boutique = APP_PAGE_VARIANTS.product_page[1];
      const next = applyVariant(current, boutique);
      expect(next.mode).toBe('info');
      expect(next.sales).toEqual(current.sales);
      expect(next.brand).toEqual(current.brand);
      expect(next.seo).toEqual(current.seo);
      expect(next.hero).toEqual(boutique.page.hero);
      expect(next.theme).toEqual(boutique.page.theme);
      expect(next.blocks).toEqual(boutique.page.blocks);
      expect(next.blocks).not.toBe(boutique.page.blocks);

      const base = applyVariant(next, APP_PAGE_VARIANTS.product_page[0]);
      expect(base.theme).toBeUndefined();
      expect(base.mode).toBe('info');
    });

    it('un documento sin los tokens nuevos conserva exactamente su contenido tras validar y pasar por el builder', () => {
      const legacy = {
        schema_version: 1 as const,
        mode: 'sales' as const,
        hero: { title: 'Producto clásico', subtitle: 'Sin variantes nuevas' },
        blocks: [
          {
            id: 'benefits',
            type: 'benefits',
            enabled: true,
            props: { title: 'Ventajas', items: [{ title: 'Rápido', text: 'En el día' }] },
          },
          {
            id: 'gallery',
            type: 'gallery',
            enabled: true,
            props: { title: 'Fotos', image_urls: ['https://cdn.x.co/1.jpg'] },
          },
        ],
      };

      const validated = validateAppPage('product_page', legacy);
      expect(validated.valid).toBeTrue();
      expect(validated.value?.hero).toEqual(legacy.hero);
      expect(validated.value?.blocks).toEqual(legacy.blocks);

      const roundTripped = blocksToPage(
        'product_page',
        PRODUCT_PAGE_BUILDER_CATALOG,
        { schema_version: 1, mode: 'sales', blocks: [] },
        pageToBlocks(legacy),
      );
      expect(roundTripped).toEqual(legacy);
    });

    it('un bloque products con selección manual, show_variants y layout pasa contrato y round-trip en el builder', () => {
      const doc = {
        schema_version: 1 as const,
        mode: 'sales' as const,
        blocks: [
          {
            id: 'products',
            type: 'products',
            enabled: true,
            props: {
              title: 'Recomendados',
              selection: 'manual',
              product_ids: [9, 3, 5],
              show_variants: true,
              layout: 'carousel',
            },
          },
        ],
      };
      const validated = validateAppPage('product_page', doc);
      expect(validated.valid).toBeTrue();
      expect(validated.errors).toEqual([]);

      const roundTripped = blocksToPage(
        'product_page',
        PRODUCT_PAGE_BUILDER_CATALOG,
        { schema_version: 1, mode: 'sales', blocks: [] },
        pageToBlocks(doc),
      );
      expect(roundTripped).toEqual(doc);
    });
  });
  describe('apps-booking-detail', () => {
    it('servicios manuales y condiciones por bloque pasan el contrato y el round-trip del constructor', () => {
      const doc = {
        schema_version: 1 as const,
        mode: 'both' as const,
        blocks: [
          {
            id: 'services',
            type: 'services',
            enabled: true,
            props: { selection: 'manual', service_ids: [8, 2], show_duration: true, show_price: false },
          },
          {
            id: 'gallery',
            type: 'gallery',
            enabled: true,
            props: { title: 'Fotos', visible_when: { has_photos: true, sells: false } },
          },
        ],
      };
      expect(validateAppPage('service_page', doc).errors).toEqual([]);
      const roundTripped = blocksToPage(
        'service_page',
        SERVICE_PAGE_BUILDER_CATALOG,
        { schema_version: 1, mode: 'both', blocks: [] },
        pageToBlocks(doc),
      );
      expect(roundTripped).toEqual(doc);
    });

    it('stay_detail pasa el contrato y el round-trip; un visible_when vacío se quita al guardar', () => {
      const doc = {
        schema_version: 1 as const,
        blocks: [
          {
            id: 'stay',
            type: 'stay_detail',
            enabled: true,
            props: { title: 'Tu estadía', inclusions: ['Wifi'], show_deposit: true, layout: 'list' },
          },
        ],
      };
      expect(validateAppPage('booking', doc).errors).toEqual([]);
      const blocks = pageToBlocks(doc);
      blocks[1].props['visible_when'] = {};
      const saved = blocksToPage('booking', BOOKING_BUILDER_CATALOG, { schema_version: 1, blocks: [] }, blocks);
      expect(saved).toEqual(doc);
      expect(validateAppPage('booking', saved).valid).toBeTrue();
    });
  });
});
