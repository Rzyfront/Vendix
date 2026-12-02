import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { ActivatedRoute } from '@angular/router';

import { BookingPageViewComponent } from '../../../../../public/booking-page/booking-page-view.component';
import { BookingPageHomeViewComponent } from '../../../../../public/booking-page/booking-page-home-view.component';
import { ProductPageViewComponent } from '../../../../../public/product-page/product-page-view.component';
import { ServicePageHomeViewComponent } from '../../../../../public/service-page/service-page-home-view.component';
import { ServicePageViewComponent } from '../../../../../public/service-page/service-page-view.component';
import { StoreHomeViewComponent } from '../../../../../public/store-home/store-home-view.component';
import { BUILDER_PREVIEW_CHANNEL, readFrameMessage } from '../builder/builder-preview';
import type { PageAppKind } from '../templates';
import type { AppPagePreviewPayload } from './page-builder.types';
import { BookingContext, BookingSettings, bookingPreview } from './booking/booking-builder';
import { ProductPageContext, ProductPageSettings, productPagePreview } from './product-page/product-page-builder';
import { ProductPagePreviewBodyComponent } from './product-page/product-page-preview-body.component';
import { ServicePageContext, ServicePageSettings, servicePagePreview } from './service-page/service-page-builder';
import { StoreHomeContext, StoreHomeSettings, storeHomePreview } from './store-home/store-home-builder';

/** Outline de la sección seleccionada y resalte breve del bloque tocado por Vex. */
const SELECTED_STYLE = `[data-preview-selected="true"]{outline:2px solid var(--color-primary,#2563eb);outline-offset:-2px;}
[data-preview-highlighted="true"]{outline:3px solid var(--color-primary,#2563eb);outline-offset:-3px;box-shadow:inset 0 0 0 9999px rgba(37,99,235,0.08);transition:outline-color 250ms ease,box-shadow 250ms ease;}
@media (prefers-reduced-motion: reduce){[data-preview-highlighted="true"]{transition:none;}}
[data-block-id]{cursor:pointer;}`;

/**
 * F6-B — `/admin/apps/page-preview/:kind`, loaded only inside the app page
 * builder's preview iframe. It renders the app's public page with the SAME
 * components the published page uses, from the draft and the real store data
 * the editor posts. It fetches nothing. Links never navigate here; a click on
 * a section (`data-block-id`) selects it in the editor.
 */
@Component({
  selector: 'app-app-page-preview-frame',
  standalone: true,
  imports: [StoreHomeViewComponent, ProductPageViewComponent, ProductPagePreviewBodyComponent, ServicePageViewComponent, ServicePageHomeViewComponent, BookingPageHomeViewComponent, BookingPageViewComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (payload(); as p) {
      @switch (p.kind) {
        @case ('store_home') {
          <app-store-home-view [home]="storeHome()" [fallback]="fallback()" [blockIds]="true" />
        }
        @case ('product_page') {
          @if (productPage(); as view) {
            <app-product-page-view
              [page]="view.page"
              [storeName]="view.storeName || 'Tienda'"
              [storeLogo]="view.storeLogoUrl"
              [autoProductIds]="view.autoProductIds"
              [previewProducts]="view.catalogProducts"
              [blockIds]="true"
            >
              <app-product-page-preview-body [preview]="view" />
            </app-product-page-view>
          }
        }
        @case ('service_page') {
          @if (servicePage(); as view) {
            <app-service-page-view [page]="view.page" [storeName]="view.storeName || 'Tienda'" [storeLogo]="view.storeLogoUrl">
              <app-service-page-home-view
                [services]="view.services"
                [featuredIds]="view.featuredIds"
                [productIds]="view.productIds"
                [page]="view.page"
                [storeName]="view.storeName"
                [previewProducts]="view.products"
                [previewCatalogProducts]="view.catalogProducts"
                [blockIds]="true"
              />
            </app-service-page-view>
          }
        }
        @case ('booking') {
          @if (booking(); as view) {
            <app-booking-page-view [page]="view.page" [storeName]="view.storeName || 'Hotel'" [storeLogo]="view.storeLogoUrl">
              <app-booking-page-home-view
                [productIds]="view.productIds"
                [page]="view.page"
                [storeName]="view.storeName"
                [previewRooms]="view.rooms"
                [previewProducts]="view.products"
                [stayFacts]="view.stayFacts"
                [blockIds]="true"
              />
            </app-booking-page-view>
          }
        }
      }
    }
  `,
})
export class AppPagePreviewFrameComponent {
  private readonly doc = inject(DOCUMENT);
  private readonly view = this.doc.defaultView;
  /** The editor window; `null` when the route is opened outside the iframe. */
  private readonly parent = this.view && this.view.parent !== this.view ? this.view.parent : null;
  private readonly origin = this.view?.location.origin ?? '';

  /** Route param: the app this frame paints (messages of another app are ignored). */
  readonly kind = (inject(ActivatedRoute).snapshot.paramMap.get('kind') ?? null) as PageAppKind | null;
  readonly payload = signal<AppPagePreviewPayload | null>(null);
  readonly selectedBlockId = signal<string | null>(null);
  readonly highlightedBlockId = signal<string | null>(null);

  readonly fallback = computed(() => {
    const p = this.payload();
    return { name: p?.storeName || null, slug: null, logoUrl: p?.storeLogoUrl ?? null, primaryColor: null };
  });
  readonly storeHome = computed(() => {
    const p = this.payload();
    return p?.kind === 'store_home'
      ? storeHomePreview(p as AppPagePreviewPayload<StoreHomeSettings | null, StoreHomeContext | null>)
      : null;
  });

  readonly productPage = computed(() => {
    const p = this.payload();
    return p?.kind === 'product_page'
      ? productPagePreview(p as AppPagePreviewPayload<ProductPageSettings | null, ProductPageContext | null>)
      : null;
  });

  readonly servicePage = computed(() => {
    const p = this.payload();
    return p?.kind === 'service_page'
      ? servicePagePreview(p as AppPagePreviewPayload<ServicePageSettings | null, ServicePageContext | null>)
      : null;
  });

  readonly booking = computed(() => {
    const p = this.payload();
    return p?.kind === 'booking'
      ? bookingPreview(p as AppPagePreviewPayload<BookingSettings | null, BookingContext | null>)
      : null;
  });

  constructor() {
    const destroyRef = inject(DestroyRef);
    const view = this.view;

    const style = this.doc.createElement('style');
    style.textContent = SELECTED_STYLE;
    this.doc.head.appendChild(style);
    // La portada a pantalla completa usa la altura del panel, no la de la
    // ventana: dentro del iframe `100svh` empujaría el resto de la página.
    this.doc.documentElement.style.setProperty('--ap-hero-min-h', '620px');

    const onMessage = (event: MessageEvent) => {
      const message = readFrameMessage<AppPagePreviewPayload>(event, this.origin, this.parent);
      if (!message) return;
      if (this.kind && message.payload?.kind !== this.kind) return;
      this.payload.set(message.payload);
      this.selectedBlockId.set(message.selectedBlockId);
      this.highlightedBlockId.set(message.payload?.highlightedBlockId ?? null);
    };
    // The preview is a picture of the page: links and buttons never leave it;
    // a click on a section selects it in the editor.
    // QUI-1091: the page's own handlers (router links, cart, login, booking)
    // never run here, so the preview behaves as an anonymous visitor and the
    // admin's session never reaches a public flow.
    const onClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      event.preventDefault();
      event.stopPropagation();
      const section = target?.closest?.('[data-block-id]');
      const id = section?.getAttribute('data-block-id');
      if (id) this.select(id);
    };
    const block = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.key === ' ') block(event);
    };
    view?.addEventListener('message', onMessage);
    this.doc.addEventListener('click', onClick, true);
    this.doc.addEventListener('auxclick', block, true);
    this.doc.addEventListener('submit', block, true);
    this.doc.addEventListener('keydown', onKeydown, true);
    destroyRef.onDestroy(() => {
      view?.removeEventListener('message', onMessage);
      this.doc.removeEventListener('click', onClick, true);
      this.doc.removeEventListener('auxclick', block, true);
      this.doc.removeEventListener('submit', block, true);
      this.doc.removeEventListener('keydown', onKeydown, true);
      this.doc.documentElement.style.removeProperty('--ap-hero-min-h');
      style.remove();
    });

    this.parent?.postMessage({ channel: BUILDER_PREVIEW_CHANNEL, type: 'ready' }, this.origin);

    // Mark the section selected in the editor (again after each render) and
    // bring it into view only when the selection changes.
    let scrolledTo: string | null = null;
    effect(() => {
      const id = this.selectedBlockId();
      this.payload();
      untracked(() =>
        queueMicrotask(() => {
          this.doc.querySelectorAll('[data-preview-selected]').forEach((el) => el.removeAttribute('data-preview-selected'));
          if (!id) return;
          const el = this.doc.querySelector(`[data-block-id="${CSS.escape(id)}"]`);
          el?.setAttribute('data-preview-selected', 'true');
          if (el && scrolledTo !== id) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          scrolledTo = id;
        }),
      );
    });

    // Resalta un instante el bloque tocado desde el chat de diseño con Vex.
    effect(() => {
      const highlightId = this.highlightedBlockId();
      this.payload();
      untracked(() =>
        queueMicrotask(() => {
          this.doc.querySelectorAll('[data-preview-highlighted]').forEach((el) => el.removeAttribute('data-preview-highlighted'));
          if (!highlightId) return;
          const el = this.doc.querySelector(`[data-block-id="${CSS.escape(highlightId)}"]`);
          el?.setAttribute('data-preview-highlighted', 'true');
          el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }),
      );
    });
  }

  select(blockId: string): void {
    this.selectedBlockId.set(blockId);
    this.parent?.postMessage({ channel: BUILDER_PREVIEW_CHANNEL, type: 'select', blockId }, this.origin);
  }
}
