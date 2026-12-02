import { Observable, forkJoin, of } from 'rxjs';
import { catchError, map } from 'rxjs/operators';

import type { BookingPreviewRoom } from '../../../../../../public/booking-page/booking-page-home-view.component';
import type { AppStayFacts } from '../../../../../../public/app-page/app-page-stay';
import type { Product } from '../../../products/interfaces/product.interface';
import type { ProductsService } from '../../../products/services/products.service';
import type { BuilderCategory } from '../../builder/builder.types';
import type { BookingPageConfig, StoreAppDetail } from '../../interfaces/store-app.interface';
import type { StoreAppsService } from '../../services/store-apps.service';
import type { AppPageDocument } from '../../templates';
import { PageBlockMeta, emptyPage, pageBuilderCatalog, storedPage } from '../page-builder-document';
import type { AppPageBuilderAdapter, AppPagePreviewPayload, AppPageWarning } from '../page-builder.types';

/** Same limit as the backend (`MAX_BOOKING_PRODUCTS`). */
export const MAX_BOOKING_PRODUCTS = 8;

/** A product the owner picked for «Para tu estadía». */
export interface PickedItem {
  id: number;
  name: string;
}

/** What General edits of the booking page besides the page: the «Para tu estadía» products. */
export interface BookingSettings {
  products: PickedItem[];
}

/** Data the page paints (`GET /store/apps/booking/preview-context`). */
export interface BookingContext {
  room_types: BookingPreviewRoom[];
  products: { id: number; slug: string; name: string; image_url: string | null }[];
  /** S9 — false when guests could not pay a booking (no online payment yet). */
  online_payment_ready?: boolean;
  /** S11 — the hotel's real rules; they fill the empty policy texts, like the public page. */
  policy_defaults?: BookingPolicyDefaults;
  /** Datos reales de la estadía (`stay_detail` y `visible_when`), los mismos que recibe la página pública. */
  stay_facts?: AppStayFacts;
}

export interface BookingPolicyDefaults {
  check_in?: string | null;
  check_out?: string | null;
  cancellation?: string | null;
}

const POLICY_KEYS = ['check_in', 'check_out', 'cancellation'] as const;
const isBlank = (value: unknown) => typeof value !== 'string' || value.trim() === '';

/**
 * Same rule as the public page (backend `fillPolicies`): an enabled policies
 * section gets the hotel's real texts where the owner left them empty.
 */
export function fillPolicyDefaults(page: AppPageDocument, defaults?: BookingPolicyDefaults): AppPageDocument {
  if (!defaults) return page;
  let changed = false;
  const blocks = page.blocks.map((block) => {
    if (block.type !== 'policies' || !block.enabled) return block;
    const props: Record<string, unknown> = { ...block.props };
    for (const key of POLICY_KEYS) {
      const value = defaults[key];
      if (isBlank(props[key]) && value) {
        props[key] = value;
        changed = true;
      }
    }
    return { ...block, props };
  });
  return changed ? { ...page, blocks } : page;
}

export const MISSING_ONLINE_PAYMENT_WARNING: AppPageWarning = {
  id: 'online-payment',
  text: 'Falta activar el pago en línea: los huéspedes no podrán completar reservas.',
  link: { label: 'Configurar medios de pago', route: '/admin/settings/payments' },
};

export const EMPTY_BOOKING_CONTEXT: BookingContext = { room_types: [], products: [] };

const CATEGORIES: readonly BuilderCategory[] = [
  { id: 'stay', label: 'Estadía' },
  { id: 'trust', label: 'Confianza' },
  { id: 'sales', label: 'Venta' },
];

/**
 * The booking page draws, in this order: the cover, «Buscador y habitaciones»
 * (the PMS engine), «Check-in en línea», the owner's blocks and «Para tu
 * estadía». The three sections are shown by the public page whenever the block
 * is absent (only a hidden block turns them off), so they are pinned to their
 * place and cannot be removed, only hidden. The products block only makes sense
 * when the page sells.
 */
const META: Record<string, PageBlockMeta> = {
  search: {
    category: 'stay',
    pinned: 'start',
    removable: false,
    liveData: 'Tus habitaciones reales con su tarifa y disponibilidad (Hotelería).',
  },
  checkin_info: { category: 'stay', pinned: 'start', removable: false },
  stay_detail: {
    category: 'stay',
    liveData: 'Horarios, capacidad, cancelación y anticipo salen de tu hotel (Hotelería); tú eliges qué mostrar.',
  },
  highlights: { category: 'stay' },
  amenities: { category: 'stay' },
  policies: { category: 'trust' },
  location: { category: 'stay' },
  gallery: { category: 'trust' },
  video: { category: 'trust' },
  testimonials: { category: 'trust' },
  faq: { category: 'trust' },
  products: {
    category: 'sales',
    pinned: 'end',
    removable: false,
    modes: ['sales', 'both'],
    liveData: 'Los productos que elegiste en General.',
  },
};

export const BOOKING_BUILDER_CATALOG = pageBuilderCatalog('booking', CATEGORIES, META);

/** The booking page as the public home draws it with this draft. */
export interface BookingPreview {
  page: AppPageDocument;
  storeName: string;
  storeLogoUrl: string | null;
  rooms: BookingPreviewRoom[];
  productIds: number[];
  products: { id: number; name: string; image_url: string | null }[];
  stayFacts: AppStayFacts | null;
}

/**
 * The booking page the public layout would draw with this draft: the real room
 * types (the PMS engine itself is not called) and the «Para tu estadía»
 * products of General with the photos the server knows.
 */
export function bookingPreview(payload: AppPagePreviewPayload<BookingSettings | null, BookingContext | null>): BookingPreview {
  const context = payload.context ?? EMPTY_BOOKING_CONTEXT;
  const products = (payload.settings?.products ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    image_url: context.products.find((k) => k.id === p.id)?.image_url ?? null,
  }));
  return {
    page: fillPolicyDefaults(payload.page, context.policy_defaults),
    storeName: payload.storeName,
    storeLogoUrl: payload.storeLogoUrl,
    rooms: context.room_types,
    productIds: products.map((p) => p.id),
    products,
    stayFacts: context.stay_facts ?? null,
  };
}

export function bookingBuilderAdapter(
  apps: StoreAppsService,
  products: ProductsService,
): AppPageBuilderAdapter<BookingSettings, BookingContext> {
  return {
    kind: 'booking',
    icon: 'bed-double',
    noun: 'la página de reservas',
    publishedToast: 'Página de reservas publicada',
    catalog: BOOKING_BUILDER_CATALOG,
    addressHint: 'Dirección de Vendix creada a partir de la tienda (por ejemplo tuhotel-booking.vendix.online).',
    emptyContext: EMPTY_BOOKING_CONTEXT,
    // Without a saved page the public page draws search, check-in note and products (mode «both»): so does an empty one.
    initialPage: (detail: StoreAppDetail) => storedPage(detail.config) ?? emptyPage(),
    settings$: (detail: StoreAppDetail) => resolveSettings(products, (detail.config ?? {}) as Partial<BookingPageConfig>),
    saveSettings$: (settings) => apps.saveBookingConfig({ product_ids: settings.products.map((p) => p.id) }),
    context$: () => apps.bookingPreviewContext().pipe(map((res) => res.data ?? EMPTY_BOOKING_CONTEXT)),
    domains$: () => apps.bookingCustomDomains().pipe(map((res) => res.data ?? [])),
    warnings: (context) => (context?.online_payment_ready === false ? [MISSING_ONLINE_PAYMENT_WARNING] : []),
    // The server refuses to publish a store with no active room type (STORE_APPS_009); it says so itself.
    publishBlocker: () => null,
    publish$: (customDomainId) => apps.publishBooking(customDomainId),
    unpublish$: () => apps.unpublishBooking(),
  };
}

/** The stored ids as names (a product that cannot be read is left out). */
function resolveSettings(products: ProductsService, config: Partial<BookingPageConfig>): Observable<BookingSettings> {
  const ids = Array.isArray(config.product_ids) ? config.product_ids : [];
  if (!ids.length) return of({ products: [] });
  return forkJoin(ids.map((id) => products.getProductById(id).pipe(catchError(() => of(null))))).pipe(
    map((rows) => {
      const byId = new Map(rows.filter((p): p is Product => !!p).map((p) => [p.id, { id: p.id, name: p.name } as PickedItem]));
      return { products: ids.map((id) => byId.get(id)).filter((p): p is PickedItem => !!p) };
    }),
  );
}
