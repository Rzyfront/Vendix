import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable, forkJoin, of } from 'rxjs';
import { catchError, map, switchMap } from 'rxjs/operators';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { PlanPaywallService } from '../../../../../core/services/plan-paywall.service';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  StickyHeaderActionButton,
  StickyHeaderBadgeColor,
  StickyHeaderComponent,
  StickyHeaderTab,
} from '../../../../../shared/components/sticky-header/sticky-header.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import {
  arrangeBlocks,
  blockDef,
  duplicateBlock,
  insertBlock,
  moveBlock,
  removeBlock,
  setBlockProp,
  toggleBlockHidden,
} from '../builder/builder-blocks';
import type { AppPageProductItem } from '../../../../../public/app-page/app-page-products.util';
import { BuilderInspectorComponent, BuilderPropChange } from '../builder/builder-inspector.component';
import { BuilderOutlineComponent } from '../builder/builder-outline.component';
import {
  BuilderPanelsState,
  INITIAL_BUILDER_PANELS,
  contentGridColumns,
  panelsOnDesignChat,
  panelsOnInspectorToggle,
  panelsOnOutlineToggle,
} from '../builder/builder-layout';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { BuilderPreviewPaneComponent } from '../builder/builder-preview-pane.component';
import type { BuilderBlock, BuilderDevice } from '../builder/builder.types';
import type { AppStatus, ProductPageCustomDomain, StoreAppDetail } from '../interfaces/store-app.interface';
import { LandingSeoPanelComponent } from '../landing-builder/landing-seo-panel.component';
import { StoreAppsService } from '../services/store-apps.service';
import {
  AppPageBrand,
  AppPageDocument,
  AppPageSeo,
  AppPageTheme,
  AppPageVariant,
  applyVariant,
  effectiveMode,
} from '../templates';
import { APPS_ROUTE } from '../utils/app-routes.util';
import { AppPageGeneralPanelComponent } from './app-page-general-panel.component';
import { AppPageStyleBrandKey, AppPageStylePanelComponent } from './app-page-style-panel.component';
import { AppMediaPickerComponent } from '../components/app-media-picker/app-media-picker.component';
import type { AppMediaItem } from '../services/app-media.service';
import { supportsVexDesignChat } from '../services/vex-design-chat.service';
import { blocksToPage, emptyPage, pageToBlocks } from './page-builder-document';
import { AppPageBuilderAdapter, AppPagePreviewPayload, appPagePreviewFrameSrc } from './page-builder.types';
import {
  VexDesignApplyEvent,
  VexDesignChatPanelComponent,
  VexDesignDiscardEvent,
} from './vex-design-chat-panel.component';

export type AppPageBuilderTab = 'general' | 'content' | 'style' | 'seo' | 'preview';

const TABS: StickyHeaderTab[] = [
  { id: 'general', label: 'General', icon: 'settings' },
  { id: 'content', label: 'Contenido', icon: 'layout-list' },
  { id: 'style', label: 'Estilo', icon: 'paintbrush' },
  { id: 'seo', label: 'SEO', icon: 'search' },
  { id: 'preview', label: 'Vista previa', icon: 'eye' },
];

const STATUS_BADGE: Record<AppStatus, { label: string; color: StickyHeaderBadgeColor }> = {
  published: { label: 'Publicada', color: 'green' },
  draft: { label: 'Borrador', color: 'yellow' },
  disabled: { label: 'Apagada', color: 'gray' },
  not_installed: { label: 'No instalada', color: 'gray' },
};

const HTTPS = /^https:\/\//i;

/** Stable text of a value, to compare a draft against what the server holds. */
function snapshot(value: unknown): string {
  return JSON.stringify(value ?? null);
}

/**
 * F6-B — the configuration view of an app page (store home, product page,
 * service page, booking), same pattern as the landing builder (F6-A): one
 * sticky header with the app, its status, its address, the only Save /
 * Publish / Unpublish actions and the tabs General · Contenido · Estilo ·
 * SEO · Vista previa.
 *
 * The page (`config.page`) and the app's own settings are edited locally;
 * the preview renders that draft with the public page components. App pages
 * have no separate draft: once published, saving changes the live page, so
 * the header then offers only «Publicar cambios».
 *
 * Each app plugs in through its adapter (`page-builder/<app>/`) and projects
 * its own General settings, reading and writing `settings` of this view.
 */
@Component({
  selector: 'app-app-page-builder-page',
  standalone: true,
  imports: [
    StickyHeaderComponent,
    BuilderOutlineComponent,
    BuilderInspectorComponent,
    BuilderPreviewPaneComponent,
    AppPageGeneralPanelComponent,
    AppPageStylePanelComponent,
    LandingSeoPanelComponent,
    AppMediaPickerComponent,
    VexDesignChatPanelComponent,
    IconComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown)': 'onKeydown($event)',
    '(window:beforeunload)': 'onBeforeUnload($event)',
  },
  template: `
    <div class="w-full" [attr.data-app-view]="adapter().kind" data-testid="app-page-builder">
      <app-sticky-header
        [title]="title()"
        [subtitle]="subtitle()"
        [icon]="adapter().icon"
        [showBackButton]="true"
        [backRoute]="catalogRoute"
        [badgeText]="badge()?.label ?? ''"
        [badgeColor]="badge()?.color ?? 'gray'"
        [actions]="actions()"
        [tabs]="tabs"
        [activeTab]="tab()"
        tabsAriaLabel="Secciones de la app"
        (actionClicked)="onAction($event)"
        (tabChanged)="setTab($event)"
      />

      @if (loading() && !loaded()) {
        <p class="px-6 py-10 text-center text-sm text-[var(--color-text-secondary)]">Cargando…</p>
      } @else if (loadError()) {
        <div class="mx-auto max-w-lg px-6 py-10 text-center" role="alert">
          <p class="text-sm text-[var(--color-text-primary)]">{{ loadError() }}</p>
          <button type="button" class="mt-3 text-sm font-semibold text-[var(--color-primary)]" (click)="load()">Reintentar</button>
        </div>
      } @else if (detail() && !detail()!.applies_to_store_industries) {
        <p class="px-6 py-10 text-center text-sm text-[var(--color-text-secondary)]">Esta app no aplica a la industria de tu tienda.</p>
      } @else {
        @if (isOff() && tab() !== 'general') {
          <div class="mx-3 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm md:mx-6" data-testid="app-page-off-banner">
            <span>La app está apagada: puedes editarla, pero para publicarla primero enciéndela.</span>
            <button type="button" class="font-semibold text-[var(--color-primary)]" (click)="setTab('general')">Ir a General</button>
          </div>
        }

        <!-- Contenido y Vista previa comparten la misma vista previa (un solo iframe) y mantienen montado el panel de Vex al cambiar de pestaña u ocultarlo -->
        <div
          [class]="tab() === 'content' || tab() === 'preview' ? 'grid gap-3 p-3 md:px-6 ' + contentGridClass() : 'hidden'"
          [attr.aria-hidden]="tab() !== 'content' && tab() !== 'preview' ? 'true' : null"
        >
          @if (tab() === 'content') {
            @if (panels().outlineCollapsed) {
              <button type="button" [class]="railClass" (click)="toggleOutline()"
                      aria-label="Mostrar el panel de secciones" aria-expanded="false" data-testid="builder-outline-rail">
                <app-icon name="panel-left-open" [size]="16" />
                <span class="text-xs font-semibold lg:[writing-mode:vertical-rl]">Secciones</span>
              </button>
            } @else {
            <aside class="relative min-h-0 overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] lg:h-full">
              <app-builder-outline
                [collapsible]="true"
                (collapse)="toggleOutline()"
                [catalog]="adapter().catalog"
                [mode]="mode()"
                [blocks]="blocks()"
                [selectedId]="selectedId()"
                (select)="selectedId.set($event)"
                (add)="addBlock($event)"
                (move)="move($event.from, $event.to)"
                (duplicate)="duplicate($event)"
                (toggleHidden)="toggleHidden($event)"
                (remove)="remove($event)"
              />
            </aside>
            }
            @if (panels().inspectorCollapsed) {
              <button type="button" [class]="railClass" (click)="toggleInspector()"
                      aria-label="Mostrar el inspector de la sección" aria-expanded="false" data-testid="builder-inspector-rail">
                <app-icon name="panel-right-open" [size]="16" />
                <span class="text-xs font-semibold lg:[writing-mode:vertical-rl]">{{ selectedBlock() ? 'Editar sección' : 'Inspector' }}</span>
              </button>
            } @else {
            <section class="relative min-h-0 overflow-y-auto rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] lg:h-full" aria-label="Campos de la sección">
              <button type="button" [class]="collapseClass" (click)="toggleInspector()"
                      aria-label="Ocultar el inspector" aria-expanded="true" title="Ocultar inspector" data-testid="builder-inspector-collapse">
                <app-icon name="panel-right-close" [size]="15" />
              </button>
              <app-builder-inspector
                [catalog]="adapter().catalog"
                [block]="selectedBlock()"
                [appKind]="adapter().kind"
                (propChange)="setProp($event)"
                (productsResolved)="onProductsResolved($event)"
              />
            </section>
            }
          }
          <section class="min-h-[32rem] overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-background)] lg:h-full"
                   [class.hidden]="tab() === 'content'"
                   [class.lg:block]="tab() === 'content'"
                   aria-label="Vista previa">
            <app-builder-preview-pane
              [frameSrc]="frameSrc()"
              [payload]="previewPayload()"
              [selectedBlockId]="selectedId()"
              [(device)]="device"
              (blockSelect)="onPreviewSelect($event)"
            />
          </section>
          @if (canUseDesignChat() && designChatMounted() && designChatKind(); as chatKind) {
            <div
              [class]="designChatOpen() ? 'min-h-[28rem] lg:h-full lg:min-h-0' : 'hidden'"
              [attr.aria-hidden]="!designChatVisible() ? 'true' : null"
            >
              <app-vex-design-chat-panel
                [kind]="chatKind"
                [draft]="page()"
                [open]="designChatVisible()"
                (close)="closeDesignChat()"
                (applyDraft)="onDesignChatApply($event)"
                (discardDraft)="onDesignChatDiscard($event)"
              />
            </div>
          }
        </div>

        <div class="mx-auto max-w-3xl p-3 md:px-6 md:py-4" [class.hidden]="tab() !== 'general'">
          <app-app-page-general-panel
            [kind]="adapter().kind"
            [detail]="detail()"
            [busy]="busy()"
            [domains]="domains()"
            [addressHint]="adapter().addressHint"
            [warnings]="warnings()"
            [(customDomainId)]="customDomainId"
            (power)="switchApp($event)"
            (applyTemplate)="applyTemplate($event)"
          >
            <ng-content />
          </app-app-page-general-panel>
        </div>

        @if (tab() === 'style') {
          <div class="mx-auto max-w-3xl p-3 md:px-6 md:py-4">
            <div class="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
              <app-app-page-style-panel [kind]="adapter().kind" [theme]="theme()" [brand]="brand()"
                                        (themeChange)="setTheme($event)" (brandChange)="setBrand($event.key, $event.value)"
                                        (mediaRequested)="mediaField.set($event)" />
            </div>
          </div>
        }

        @if (tab() === 'seo') {
          <div class="mx-auto max-w-3xl p-3 md:px-6 md:py-4">
            <div class="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
              <app-landing-seo-panel [seo]="seo()" [storeName]="storeName()" [host]="host()" (seoChange)="setSeo($event)" />
            </div>
          </div>
        }
      }

      <app-app-media-picker
        [open]="mediaField() !== null || galleryOpen()"
        [appKind]="adapter().kind"
        (close)="closeMediaPicker()"
        (picked)="onMediaPicked($event)"
      />
    </div>
  `,
})
export class AppPageBuilderPageComponent<S = unknown, C = unknown> implements OnInit {
  private readonly appsService = inject(StoreAppsService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);
  private readonly planPaywall = inject(PlanPaywallService);
  private readonly destroyRef = inject(DestroyRef);

  readonly adapter = input.required<AppPageBuilderAdapter<S, C>>();

  readonly catalogRoute = APPS_ROUTE;
  readonly tabs = TABS;

  readonly tab = signal<AppPageBuilderTab>('content');
  readonly loading = signal(false);
  readonly loaded = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly busy = signal(false);

  readonly detail = signal<StoreAppDetail | null>(null);
  /** The store's own domains; `null` when the app has a fixed address. */
  readonly domains = signal<ProductPageCustomDomain[] | null>(null);
  readonly context = signal<C | null>(null);

  /** Everything of the page but its cover and blocks (mode, sales, brand, theme, SEO…). */
  readonly base = signal<AppPageDocument>(emptyPage());
  /** The cover (virtual block) and the blocks, as the builder edits them. */
  readonly blocks = signal<BuilderBlock[]>(pageToBlocks(emptyPage()));
  private readonly savedPage = signal(snapshot(null));
  /** The app's own settings (General); the app's panel reads and writes it. */
  readonly settings = signal<S | null>(null);
  private readonly savedSettings = signal(snapshot(null));
  readonly customDomainId = signal<number | null>(null);

  readonly selectedId = signal<string | null>(null);
  readonly highlightedBlockId = signal<string | null>(null);
  readonly designChatOpen = signal(false);
  /** Se activa la primera vez que se abre el panel y se mantiene montado oculto para preservar historial y conversación. */
  readonly designChatMounted = signal(false);
  readonly device = signal<BuilderDevice>('mobile');
  /** QUI-1091: sections panel and inspector collapse on their own (see `builder-layout.ts`). */
  readonly panels = signal<BuilderPanelsState>(INITIAL_BUILDER_PANELS);
  /** QUI-1091: the store gallery opened from the top bar (browse and upload, no field waiting). */
  readonly galleryOpen = signal(false);
  readonly railClass =
    'flex w-full items-center justify-center gap-2 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-[var(--color-text-secondary)] transition-colors hover:border-[var(--color-primary)] hover:text-[var(--color-primary)] lg:h-full lg:w-auto lg:flex-col lg:justify-start lg:px-0 lg:py-3';
  readonly collapseClass =
    'absolute right-2 top-2 z-10 inline-flex rounded-md p-1 text-[var(--color-text-secondary)] hover:bg-[var(--color-background)] hover:text-[var(--color-text-primary)]';
  private highlightTimer: ReturnType<typeof setTimeout> | null = null;
  /** Caché local de productos resueltos por `app-product-selector` para refrescar la vista previa en vivo. */
  readonly resolvedCatalogProducts = signal<ReadonlyMap<number, AppPageProductItem>>(new Map());

  // ── Derived state ──────────────────────────────────────────────────────
  readonly designChatKind = computed(() => {
    const kind = this.adapter().kind;
    return supportsVexDesignChat(kind) ? kind : null;
  });
  /** El chat de diseño con Vex solo se muestra con permiso de edición (QUI-1091: también en Tienda en línea). */
  readonly canUseDesignChat = computed(() => {
    if (!this.designChatKind()) return false;
    return this.auth.hasPermission?.('store:apps:manage') === true;
  });
  /** Indica si el panel de Vex está realmente visible en la pestaña actual. */
  readonly designChatVisible = computed(
    () =>
      this.canUseDesignChat() &&
      this.designChatOpen() &&
      (this.tab() === 'content' || this.tab() === 'preview'),
  );
  readonly contentGridClass = computed(() => {
    const chatVisible = this.designChatVisible();
    if (this.tab() === 'content') {
      const panels = this.panels();
      return 'lg:h-[calc(100dvh-10.5rem)] ' + contentGridColumns(panels.outlineCollapsed, panels.inspectorCollapsed, chatVisible);
    }
    return chatVisible
      ? 'h-[calc(100dvh-10.5rem)] grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]'
      : 'h-[calc(100dvh-10.5rem)] grid-cols-1';
  });
  readonly frameSrc = computed(() => appPagePreviewFrameSrc(this.adapter().kind));
  /** The page as it would be saved. */
  readonly page = computed(() => blocksToPage(this.adapter().kind, this.adapter().catalog, this.base(), this.blocks()));
  readonly mode = computed(() => effectiveMode(this.adapter().kind, this.page()));
  readonly selectedBlock = computed(() => this.blocks().find((b) => b.id === this.selectedId()) ?? null);
  readonly theme = computed<AppPageTheme>(() => this.base().theme ?? {});
  readonly brand = computed<AppPageBrand>(() => this.base().brand ?? {});
  readonly seo = computed<AppPageSeo>(() => this.base().seo ?? {});

  readonly pageDirty = computed(() => snapshot(this.page()) !== this.savedPage());
  readonly settingsDirty = computed(() => snapshot(this.settings()) !== this.savedSettings());
  readonly dirty = computed(() => this.pageDirty() || this.settingsDirty());

  /** The domain the app serves now (the radio it starts on). */
  private readonly currentDomainId = computed(() => {
    const id = this.detail()?.domain?.id;
    return (this.domains() ?? []).some((d) => d.id === id) ? (id as number) : null;
  });
  readonly domainChanged = computed(() => this.domains() !== null && this.customDomainId() !== this.currentDomainId());
  readonly isOff = computed(() => {
    const status = this.detail()?.status;
    return status === 'not_installed' || status === 'disabled';
  });
  readonly isPublished = computed(() => this.detail()?.status === 'published');

  readonly storeName = computed(() => this.auth.userStoreName() ?? '');
  readonly host = computed(() => {
    const app = this.detail();
    if (!app) return null;
    if (app.domain?.hostname) return app.domain.hostname;
    return app.public_url ? app.public_url.replace(/^https?:\/\//, '').replace(/\/$/, '') : null;
  });

  readonly title = computed(() => this.detail()?.name ?? '');
  readonly subtitle = computed(() => {
    const where = this.detail()?.public_url ?? this.detail()?.domain?.hostname ?? 'Sin dirección';
    if (this.isPublished() && (this.dirty() || this.domainChanged())) return `${where} · Cambios sin publicar`;
    if (this.dirty()) return `${where} · Cambios sin guardar`;
    return where;
  });
  readonly badge = computed(() => {
    const status = this.detail()?.status;
    return status ? STATUS_BADGE[status] : null;
  });

  /** Why publishing is not possible now, or `null`. Shown as the button title. */
  readonly publishBlocker = computed(() => {
    if (this.isOff()) return 'Enciende la app en General para publicarla.';
    const settings = this.settings();
    return settings === null ? null : this.adapter().publishBlocker(settings, this.page());
  });

  readonly actions = computed<StickyHeaderActionButton[]>(() => {
    const busy = this.busy();
    const actions: StickyHeaderActionButton[] = [
      { id: 'gallery', label: 'Galería', variant: 'outline', icon: 'images', title: 'Abrir la galería de fotos de la tienda' },
    ];
    if (this.canUseDesignChat()) {
      actions.push({
        id: 'design-chat',
        label: this.designChatVisible() ? 'Ocultar Vex' : 'Diseñar con Vex',
        variant: 'outline',
        icon: 'sparkles',
        title: 'Abrir o cerrar el chat de diseño con Vex',
      });
    }
    const published = this.isPublished();
    // A published page has no separate draft: saving changes it live.
    if (this.dirty() && !published) {
      actions.push({ id: 'save', label: 'Guardar', variant: 'outline', icon: 'save', disabled: busy, title: 'Guardar (Ctrl/Cmd + S)' });
    }
    if (published) {
      actions.push({ id: 'unpublish', label: 'Despublicar', variant: 'outline', icon: 'eye-off', disabled: busy });
    }
    if (!published || this.dirty() || this.domainChanged()) {
      const blocker = this.publishBlocker();
      actions.push({
        id: 'publish',
        label: published ? 'Publicar cambios' : 'Publicar',
        variant: 'primary',
        icon: 'globe',
        loading: busy,
        disabled: busy || !!blocker,
        title: blocker ?? (published ? 'Publicar cambios (Ctrl/Cmd + S)' : undefined),
      });
    }
    return actions;
  });

  readonly warnings = computed(() => this.adapter().warnings?.(this.context()) ?? []);

  readonly previewPayload = computed<AppPagePreviewPayload<S | null, C | null>>(() => {
    const logo = this.auth.userStore()?.logo_url;
    const catalogProducts = Array.from(this.resolvedCatalogProducts().values());
    const highlighted = this.highlightedBlockId();
    return {
      kind: this.adapter().kind,
      page: this.page(),
      settings: this.settings(),
      context: this.context(),
      storeName: this.storeName(),
      storeLogoUrl: typeof logo === 'string' && HTTPS.test(logo) ? logo : null,
      ...(catalogProducts.length > 0 ? { catalogProducts } : {}),
      ...(highlighted ? { highlightedBlockId: highlighted } : {}),
    };
  });

  ngOnInit(): void {
    this.destroyRef.onDestroy(() => {
      if (this.highlightTimer) clearTimeout(this.highlightTimer);
    });
    this.load();
  }

  // ── Navigation and shortcuts ──────────────────────────────────────────
  setTab(id: string): void {
    if (TABS.some((t) => t.id === id)) this.tab.set(id as AppPageBuilderTab);
  }

  onPreviewSelect(blockId: string): void {
    this.selectedId.set(blockId);
    if (this.tab() === 'preview') this.tab.set('content');
  }

  onKeydown(event: KeyboardEvent): void {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (this.dirty() && !this.busy()) this.save();
      return;
    }
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') || this.tab() !== 'content') return;
    const target = event.target;
    if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const index = this.blocks().findIndex((b) => b.id === this.selectedId());
    if (index < 0) return;
    event.preventDefault();
    this.move(index, event.key === 'ArrowUp' ? index - 1 : index + 1);
  }

  onBeforeUnload(event: BeforeUnloadEvent): void {
    if (this.dirty()) event.preventDefault();
  }

  // ── Page edits (pure engine operations) ───────────────────────────────
  /** Sets the blocks in the order the public page draws them (cover and pinned sections fixed). */
  private setBlocks(blocks: BuilderBlock[]): void {
    this.blocks.set(arrangeBlocks(this.adapter().catalog, blocks));
  }

  addBlock(type: string): void {
    const selected = this.blocks().findIndex((b) => b.id === this.selectedId());
    const defaults = blockDef(this.adapter().catalog, type)?.defaultProps;
    const { blocks, block } = insertBlock(this.blocks(), type, selected < 0 ? undefined : selected + 1, defaults);
    this.setBlocks(blocks);
    this.selectedId.set(block.id);
  }

  move(from: number, to: number): void {
    this.setBlocks(moveBlock(this.blocks(), from, to));
  }

  duplicate(id: string): void {
    const result = duplicateBlock(this.blocks(), id);
    if (!result) return;
    this.setBlocks(result.blocks);
    this.selectedId.set(result.block.id);
  }

  toggleHidden(id: string): void {
    this.setBlocks(toggleBlockHidden(this.blocks(), id));
  }

  remove(id: string): void {
    const index = this.blocks().findIndex((b) => b.id === id);
    const next = removeBlock(this.blocks(), id);
    this.setBlocks(next);
    if (this.selectedId() === id) this.selectedId.set(next[Math.min(index, next.length - 1)]?.id ?? null);
  }

  setProp(change: BuilderPropChange): void {
    this.setBlocks(setBlockProp(this.blocks(), change.blockId, change.key, change.value));
  }

  onProductsResolved(items: AppPageProductItem[]): void {
    if (items.length === 0) return;
    const next = new Map(this.resolvedCatalogProducts());
    for (const item of items) next.set(item.id, item);
    this.resolvedCatalogProducts.set(next);
  }

  setTheme(theme: AppPageTheme): void {
    this.base.update((page) => {
      const { theme: _previous, ...rest } = page;
      return Object.keys(theme).length ? { ...rest, theme } : rest;
    });
  }

  /** Campo de imagen esperando una foto de la galería (null = cerrada). */
  readonly mediaField = signal<'logo_url' | 'cover_url' | null>(null);

  /** La galería devuelve la URL firmada del archivo ya guardado en la tienda. */
  onMediaPicked(item: AppMediaItem): void {
    const field = this.mediaField();
    if (field && item.url) this.setBrand(field, item.url);
    else if (!field) this.toast.info('La foto ya está en la galería: úsala desde cualquier campo de imagen o pídesela a Vex.');
    this.closeMediaPicker();
  }

  closeMediaPicker(): void {
    this.mediaField.set(null);
    this.galleryOpen.set(false);
  }

  setBrand(key: AppPageStyleBrandKey, value: string | boolean | undefined): void {
    this.base.update((page) => {
      const brand: Record<string, unknown> = { ...(page.brand ?? {}) };
      if (value === undefined) delete brand[key];
      else brand[key] = value;
      // The floating button needs a number: without it the flag goes too.
      if (!brand['whatsapp_number']) delete brand['whatsapp_floating'];
      const { brand: _previous, ...rest } = page;
      return Object.keys(brand).length ? { ...rest, brand: brand as AppPageBrand } : rest;
    });
  }

  setSeo(seo: AppPageSeo): void {
    this.base.update((page) => {
      const { seo: _previous, ...rest } = page;
      return Object.keys(seo).length ? { ...rest, seo } : rest;
    });
  }

  /** A ready-made template replaces cover, sections and style; mode, brand and SEO stay. */
  applyTemplate(variant: AppPageVariant): void {
    this.setPage(applyVariant(this.page(), variant));
    this.toast.success(`Plantilla «${variant.name}» aplicada. Revísala y publica cuando quieras.`);
  }

  private setPage(page: AppPageDocument): void {
    const { hero: _hero, blocks: _blocks, ...base } = page;
    this.base.set({ ...base, blocks: [] });
    this.setBlocks(pageToBlocks(page));
    if (!this.blocks().some((b) => b.id === this.selectedId())) this.selectedId.set(this.blocks()[0]?.id ?? null);
  }

  // ── Header actions ─────────────────────────────────────────────────────
  onAction(id: string): void {
    if (id === 'gallery') this.galleryOpen.set(true);
    else if (id === 'design-chat') this.toggleDesignChat();
    else if (id === 'save') this.save();
    else if (id === 'publish') this.publish();
    else if (id === 'unpublish') this.unpublish();
  }

  toggleDesignChat(): void {
    if (!this.canUseDesignChat()) return;
    if (this.designChatVisible()) {
      this.designChatOpen.set(false);
      this.panels.update((p) => panelsOnDesignChat(p, false));
      return;
    }
    // QUI-1092: the button is visible on every plan; designing with Vex needs
    // the plan switch `vex_editor_enabled` (the backend checks it too).
    if (!this.planPaywall.requireFeature('vex_editor')) return;
    this.designChatMounted.set(true);
    this.designChatOpen.set(true);
    this.panels.update((p) => panelsOnDesignChat(p, true));
    if (this.tab() !== 'content' && this.tab() !== 'preview') {
      this.tab.set('content');
    }
  }

  /** Vex's own «close» behaves as the header toggle (restores the inspector). */
  closeDesignChat(): void {
    this.designChatOpen.set(false);
    this.panels.update((p) => panelsOnDesignChat(p, false));
  }

  toggleOutline(): void {
    this.panels.update(panelsOnOutlineToggle);
  }

  toggleInspector(): void {
    this.panels.update((p) => panelsOnInspectorToggle(p, this.designChatVisible()));
  }

  /** Aplica el borrador generado por Vex sin guardar ni publicar, refresca el preview y resalta el bloque tocado. */
  onDesignChatApply(event: VexDesignApplyEvent): void {
    this.setPage(event.document);
    if (event.touchedBlockId) {
      if (this.blocks().some((b) => b.id === event.touchedBlockId)) {
        this.selectedId.set(event.touchedBlockId);
      }
      this.flashHighlightedBlock(event.touchedBlockId);
    }
    this.toast.success(`Cambio aplicado al borrador: ${event.summary}`);
  }

  /** Revierte el borrador al documento previo y refresca la vista previa. */
  onDesignChatDiscard(event: VexDesignDiscardEvent): void {
    this.setPage(event.document);
    if (event.touchedBlockId) {
      this.flashHighlightedBlock(event.touchedBlockId);
    }
    this.toast.info('Cambio descartado en el borrador.');
  }

  private flashHighlightedBlock(blockId: string): void {
    if (this.highlightTimer) clearTimeout(this.highlightTimer);
    this.highlightedBlockId.set(blockId);
    this.highlightTimer = setTimeout(() => {
      this.highlightedBlockId.set(null);
      this.highlightTimer = null;
    }, 1800);
  }

  /** Saves the page and the settings that changed. Returns the chain so publish can continue it. */
  private save$(): Observable<void> {
    const adapter = this.adapter();
    const page = this.page();
    const page$ = this.pageDirty()
      ? this.appsService.savePage(adapter.kind, page).pipe(map(() => this.savedPage.set(snapshot(page))))
      : of(undefined);
    const settings = this.settings();
    const settings$ =
      this.settingsDirty() && settings !== null
        ? adapter.saveSettings$(settings).pipe(map(() => this.savedSettings.set(snapshot(settings))))
        : of(undefined);
    return page$.pipe(switchMap(() => settings$));
  }

  /** Not published: saves. Published: the change is live, so it is «Publicar cambios». */
  save(): void {
    if (this.isPublished()) {
      this.publish();
      return;
    }
    this.busy.set(true);
    this.save$()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.busy.set(false);
          this.toast.success('Cambios guardados');
        },
        error: (err) => this.fail(err, 'No se pudieron guardar los cambios.'),
      });
  }

  /** Save what changed → publish the app (only when it is not published yet or its domain changed). */
  publish(): void {
    const blocker = this.publishBlocker();
    if (blocker) {
      this.toast.error(blocker);
      return;
    }
    const adapter = this.adapter();
    const mustPublish = !this.isPublished() || this.domainChanged();
    this.busy.set(true);
    this.save$()
      .pipe(
        switchMap(() => (mustPublish ? adapter.publish$(this.customDomainId()) : of(null))),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: () => {
          this.busy.set(false);
          this.toast.success(mustPublish ? adapter.publishedToast : 'Cambios publicados');
          if (mustPublish) this.refreshApp();
        },
        error: (err) => this.fail(err, `No se pudo publicar ${adapter.noun}.`),
      });
  }

  unpublish(): void {
    const adapter = this.adapter();
    this.busy.set(true);
    adapter
      .unpublish$()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.busy.set(false);
          this.toast.success(`Despublicaste ${adapter.noun}`);
          this.refreshApp();
        },
        error: (err) => this.fail(err, `No se pudo despublicar ${adapter.noun}.`),
      });
  }

  switchApp(action: 'activate' | 'deactivate'): void {
    const kind = this.adapter().kind;
    this.busy.set(true);
    const app$ = action === 'activate' ? this.appsService.activate(kind) : this.appsService.deactivate(kind);
    app$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        this.busy.set(false);
        if (res?.data) this.setDetail(res.data);
        else this.refreshApp();
        this.toast.success(action === 'activate' ? 'App encendida' : 'App apagada');
      },
      error: (err) => this.fail(err, 'No se pudo completar la acción.'),
    });
  }

  // ── Loading ────────────────────────────────────────────────────────────
  load(): void {
    const adapter = this.adapter();
    this.loading.set(true);
    this.loadError.set(null);
    this.appsService
      .get(adapter.kind)
      .pipe(
        map((res) => res.data),
        switchMap((detail) =>
          forkJoin({
            settings: adapter.settings$(detail),
            context: adapter.context$().pipe(catchError(() => of(adapter.emptyContext))),
            domains: this.domains$(adapter),
          }).pipe(map((data) => ({ ...data, detail }))),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: ({ detail, settings, context, domains }) => {
          this.domains.set(domains);
          this.setDetail(detail);
          this.context.set(context);
          this.settings.set(settings);
          this.savedSettings.set(snapshot(settings));
          this.setPage(adapter.initialPage(detail));
          this.savedPage.set(snapshot(this.page()));
          this.loading.set(false);
          this.loaded.set(true);
          if (this.isOff()) this.tab.set('general');
        },
        error: (err) => {
          this.loading.set(false);
          this.loadError.set(parseApiError(err).userMessage ?? `No se pudo cargar ${adapter.noun}.`);
        },
      });
  }

  /** The store's domains the app may use (`null` = fixed address); a failed read offers none. */
  private domains$(adapter: AppPageBuilderAdapter<S, C>): Observable<ProductPageCustomDomain[] | null> {
    const domains$ = adapter.domains$();
    return domains$ ? domains$.pipe(catchError(() => of([]))) : of(null);
  }

  private setDetail(detail: StoreAppDetail): void {
    this.detail.set(detail);
    this.customDomainId.set(this.currentDomainId());
  }

  private refreshApp(): void {
    this.appsService
      .get(this.adapter().kind)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (res) => this.setDetail(res.data) });
  }

  private fail(err: unknown, fallback: string): void {
    this.busy.set(false);
    this.toast.error(parseApiError(err).userMessage ?? fallback);
  }
}
