import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { DropdownComponent } from '../../../../../../shared/components/dropdown/dropdown.component';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import {
  StickyHeaderComponent,
  type StickyHeaderActionButton,
  type StickyHeaderBadgeColor,
} from '../../../../../../shared/components/sticky-header/sticky-header.component';
import type { TemplateCardAction } from './template-card.component';
import type { TemplateVariableIssue } from './template-variables.model';
import { isPhoneWidth } from './templates-ui';

/** A side panel the editor can open next to the preview (Variables, Diseñar con Vex). */
export interface TemplateEditorSidePanel {
  id: string;
  label: string;
  icon: string;
}

export interface TemplateEditorStatus {
  text: string;
  color: StickyHeaderBadgeColor;
}

export type TemplateEditorMobileView = 'edit' | 'preview';

export const TEMPLATE_EDITOR_SAVE_ACTION = 'save';

/**
 * QUI-1199 · Why Guardar (and every action that saves first) waits while
 * a Vex proposal is on screen: saving it would skip «Aplicar o Descartar».
 */
export const VEX_PROPOSAL_PENDING_REASON = 'Aplica o descarta la propuesta de Vex primero.';

/**
 * QUI-1199 (S6) · Frame shared by the print, email and WhatsApp editors:
 *
 * - one `app-sticky-header` with title, state («Sin guardar» wins), the
 *   editor's own buttons, Guardar and a «Más» menu (Historial, Restaurar de
 *   fábrica, Duplicar…); the state stays visible on a phone too;
 * - edit column (`[templateEditorMain]`) and preview (`[templateEditorPreview]`)
 *   side by side from 1024 px; on a phone, «Editar / Vista previa» tabs. With
 *   `singlePane` (QUI-1222, the email editor) the switch shows at every width
 *   and the edit column takes the whole work area: never both at once. That
 *   switch, the page toolbar and the side panel buttons are a second row of
 *   the sticky header, so they stay in view while scrolling;
 * - an optional side panel (`[templateEditorSide]`), switched with the
 *   buttons of `sidePanels`: third column from 1280 px, a drawer over the
 *   preview between 1024 and 1280 px, full width on a phone;
 * - a visible notice with the invalid variables above the edit column, with
 *   «Ver variables» opening the Variables panel (Guardar alone is not enough:
 *   its tooltip never shows on touch);
 * - on a phone, a pending Vex proposal switches to Vista previa so the person
 *   sees it (and its Aplicar / Descartar) before deciding;
 * - loading skeleton and error with «Reintentar» in place of the body.
 *
 * Presentational: the page owns the data, the save and what each action does.
 */
@Component({
  selector: 'app-template-editor-layout',
  standalone: true,
  imports: [ButtonComponent, DropdownComponent, EmptyStateComponent, IconComponent, StickyHeaderComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex min-h-full flex-col" data-testid="template-editor-layout">
      <app-sticky-header
        [title]="title()"
        [subtitle]="subtitle()"
        [icon]="icon()"
        [showBackButton]="true"
        [backRoute]="backRoute()"
        [badgeText]="badge().text"
        [badgeColor]="badge().color"
        [badgeOnMobile]="true"
        [actions]="headerActions()"
        (actionClicked)="onHeaderAction($event)"
      >
        @if (menuActions().length) {
          <div actions-extra>
            <app-dropdown #menu align="right">
              <span dropdown-trigger class="inline-flex items-center gap-1" data-testid="template-editor-menu">
                <app-icon name="more-horizontal" [size]="16" />
                <span class="hidden text-sm md:inline">Más</span>
                <span class="sr-only md:hidden">Más acciones</span>
              </span>
              @for (action of menuActions(); track action.id) {
                <button
                  dropdown-item
                  type="button"
                  role="menuitem"
                  class="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-surface-secondary"
                  [class.text-error]="action.danger"
                  [class.text-text-primary]="!action.danger"
                  [attr.data-testid]="'template-editor-action-' + action.id"
                  (click)="actionClicked.emit(action.id); menu.close(true)"
                >
                  <app-icon [name]="action.icon" [size]="15" />
                  {{ action.label }}
                </button>
              }
            </app-dropdown>
          </div>
        }
        @if (!loading() && !error()) {
          <div
            header-below
            class="flex max-w-[1600px] mx-auto flex-wrap items-center justify-between gap-2 border-t border-border px-2 py-1.5 md:px-6"
            data-testid="template-editor-toolbar"
          >
            <div class="flex flex-wrap items-center gap-2">
              <div
                class="flex rounded-xl border border-border p-0.5"
                [class.lg:hidden]="!singlePane()"
                role="group"
                aria-label="Vista del editor"
              >
                <app-button
                  size="sm"
                  [variant]="viewActive('edit') ? 'primary' : 'ghost'"
                  [ariaPressed]="viewActive('edit')"
                  data-testid="template-editor-view-edit"
                  (clicked)="showMobile('edit')"
                >
                  <app-icon slot="icon" name="pencil" [size]="14" />
                  Editar
                </app-button>
                <app-button
                  size="sm"
                  [variant]="viewActive('preview') ? 'primary' : 'ghost'"
                  [ariaPressed]="viewActive('preview')"
                  data-testid="template-editor-view-preview"
                  (clicked)="showMobile('preview')"
                >
                  <app-icon slot="icon" name="eye" [size]="14" />
                  Vista previa
                </app-button>
              </div>
              <ng-content select="[templateEditorToolbar]" />
            </div>
            @if (sidePanels().length) {
              <div class="flex flex-wrap items-center gap-1" role="group" aria-label="Paneles laterales">
                @for (panel of sidePanels(); track panel.id) {
                  <app-button
                    size="sm"
                    [variant]="sidePanel() === panel.id ? 'primary' : 'outline'"
                    [ariaPressed]="sidePanel() === panel.id"
                    [attr.data-testid]="'template-editor-panel-' + panel.id"
                    (clicked)="toggleSidePanel(panel.id)"
                  >
                    <app-icon slot="icon" [name]="panel.icon" [size]="14" />
                    {{ panel.label }}
                  </app-button>
                }
              </div>
            }
          </div>
        }
      </app-sticky-header>

      @if (loading()) {
        <div class="grid gap-3 p-2 md:p-4 lg:grid-cols-2" role="status" aria-label="Cargando el editor">
          <div class="h-[60vh] animate-pulse rounded-2xl bg-surface-secondary"></div>
          <div class="hidden h-[60vh] animate-pulse rounded-2xl bg-surface-secondary lg:block"></div>
        </div>
      } @else if (error()) {
        <div class="p-2 md:p-4">
          <app-empty-state
            mode="error"
            icon="alert-triangle"
            [title]="errorTitle()"
            [description]="error()"
            [showActionButton]="false"
            (retry)="retry.emit()"
          />
        </div>
      } @else {
        <div class="flex flex-col gap-3 p-2 md:p-4">
          <div class="grid grid-cols-1 items-start gap-3 md:gap-4" [class]="gridClass()">
            <section [class]="mainClass()" aria-label="Edición" data-testid="template-editor-main">
              @if (variableCheckUnavailable() && !blockingIssues().length) {
                <div
                  class="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-text-primary"
                  role="status"
                  data-testid="template-editor-variable-check-unavailable"
                >
                  <app-icon name="alert-triangle" [size]="16" class="shrink-0 text-warning" />
                  <p class="min-w-0 flex-1">
                    <span class="font-medium">No pudimos revisar las variables.</span>
                    Al guardar se revisan de nuevo.
                  </p>
                  <app-button
                    size="sm"
                    variant="outline"
                    data-testid="template-editor-variable-check-retry"
                    (clicked)="retryVariableCheck.emit()"
                  >
                    <app-icon slot="icon" name="refresh-cw" [size]="14" />
                    Reintentar
                  </app-button>
                </div>
              }
              @if (blockingIssues().length; as count) {
                <div
                  class="mb-3 flex flex-wrap items-start gap-2 rounded-xl border border-error/25 bg-error/5 px-3 py-2 text-sm text-text-primary"
                  role="alert"
                  data-testid="template-editor-variable-issues"
                >
                  <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-error" />
                  <div class="min-w-0 flex-1">
                    <p class="font-medium">
                      {{ count === 1 ? 'Hay 1 variable que no existe.' : 'Hay ' + count + ' variables que no existen.' }}
                      Corrígelas para poder guardar.
                    </p>
                    <ul class="mt-1 flex flex-wrap gap-1" aria-label="Variables que no existen">
                      @for (key of blockingKeys(); track key) {
                        <li class="rounded-md bg-surface px-1.5 py-0.5 font-mono text-xs text-error">{{ key }}</li>
                      }
                    </ul>
                  </div>
                  @if (hasVariablesPanel()) {
                    <app-button
                      size="sm"
                      variant="outline"
                      data-testid="template-editor-variable-issues-open"
                      (clicked)="requestSidePanel(variablesPanelId())"
                    >
                      <app-icon slot="icon" name="tags" [size]="14" />
                      Ver variables
                    </app-button>
                  }
                </div>
              }
              @if (legacyIssues().length; as count) {
                <div
                  class="mb-3 flex flex-wrap items-start gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-text-primary"
                  role="status"
                  data-testid="template-editor-variable-legacy"
                >
                  <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" />
                  <div class="min-w-0 flex-1">
                    <p class="font-medium">
                      {{ count === 1 ? 'Hay 1 variable heredada que ya no existe.' : 'Hay ' + count + ' variables heredadas que ya no existen.' }}
                      No impiden guardar; corrígelas cuando puedas.
                    </p>
                    <ul class="mt-1 flex flex-wrap gap-1" aria-label="Variables heredadas que ya no existen">
                      @for (key of legacyKeys(); track key) {
                        <li class="rounded-md bg-surface px-1.5 py-0.5 font-mono text-xs text-text-secondary">{{ key }}</li>
                      }
                    </ul>
                  </div>
                  @if (hasVariablesPanel()) {
                    <app-button
                      size="sm"
                      variant="outline"
                      data-testid="template-editor-variable-legacy-open"
                      (clicked)="requestSidePanel(variablesPanelId())"
                    >
                      <app-icon slot="icon" name="tags" [size]="14" />
                      Ver variables
                    </app-button>
                  }
                </div>
              }
              <ng-content select="[templateEditorMain]" />
            </section>
            <section [class]="previewClass()" aria-label="Vista previa" data-testid="template-editor-preview">
              <ng-content select="[templateEditorPreview]" />
            </section>
            @if (activeSidePanel() || keepSideMounted()) {
              <aside
                #side
                class="min-h-0 flex-col gap-2 rounded-2xl border border-border bg-surface p-3 focus-visible:outline-none"
                [class]="sideClass()"
                [class.flex]="!!activeSidePanel()"
                [class.hidden]="!activeSidePanel()"
                [attr.role]="floating() && activeSidePanel() ? 'dialog' : null"
                [attr.aria-modal]="floating() && activeSidePanel() ? 'true' : null"
                [attr.tabindex]="floating() && activeSidePanel() ? -1 : null"
                [attr.aria-label]="activeSidePanel()?.label ?? null"
                [attr.aria-hidden]="activeSidePanel() ? null : 'true'"
                data-testid="template-editor-side"
                (keydown)="onSideKeydown($event)"
              >
                <div class="flex items-center justify-end">
                  <app-button
                    size="sm"
                    variant="ghost"
                    [ariaLabel]="'Cerrar ' + (activeSidePanel()?.label ?? 'panel')"
                    data-testid="template-editor-side-close"
                    (clicked)="requestSidePanel(null)"
                  >
                    <app-icon slot="icon" name="x" [size]="14" />
                  </app-button>
                </div>
                <div class="min-h-0 flex-1 overflow-y-auto">
                  <ng-content select="[templateEditorSide]" />
                </div>
              </aside>
            }
          </div>
        </div>
      }
    </div>
  `,
})
export class TemplateEditorLayoutComponent {
  readonly title = input.required<string>();
  readonly subtitle = input('');
  readonly icon = input('file-text');
  readonly backRoute = input.required<string>();
  /** State of the template (Activa, Aprobada…); «Sin guardar» replaces it while dirty. */
  readonly status = input<TemplateEditorStatus | null>(null);
  readonly dirty = input(false);
  readonly saving = input(false);
  /** False with invalid variables or without permission. */
  readonly canSave = input(true);
  /** Why Guardar is disabled; shown as its tooltip. */
  readonly saveBlockedReason = input('');
  readonly loading = input(false);
  readonly error = input<string | null>(null);
  /** Buttons before Guardar (Prueba de impresión, Enviar prueba…). */
  readonly actions = input<StickyHeaderActionButton[]>([]);
  /** «Más» menu: Historial, Restaurar de fábrica, Duplicar… */
  readonly menuActions = input<TemplateCardAction[]>([]);
  readonly sidePanels = input<TemplateEditorSidePanel[]>([]);
  /**
   * Keep the side slot in the page while every panel is closed (hidden), so a
   * panel with state (the Vex chat) survives closing it or switching to
   * Vista previa on a phone.
   */
  readonly keepSideMounted = input(false);
  /** Invalid variables reported by the validator the save uses (S7, B9). */
  readonly variableIssues = input<TemplateVariableIssue[]>([]);
  /**
   * The variable check could not answer (network, 5xx, timeout): the editor
   * says so with «Reintentar» instead of looking as if everything were valid.
   */
  readonly variableCheckUnavailable = input(false);
  /** Side panel that lists the variables; «Ver variables» opens it. */
  readonly variablesPanelId = input('variables');
  /** True while Vex has a proposal waiting for Aplicar / Descartar: Guardar waits. */
  readonly vexProposalPending = input(false);
  /**
   * QUI-1222 S1 · One pane at every width: the «Editar / Vista previa» switch
   * is always visible and the chosen pane takes the whole work area. Each
   * pane keeps its own scroll: back on «Editar» the page is where it was.
   */
  readonly singlePane = input(false);
  /** QUI-1503 · False when the page saves by itself: no Guardar button. */
  readonly showSave = input(true);
  readonly errorTitle = input('No pudimos abrir la plantilla');
  /**
   * QUI-1503 · Dock the side panel from 1024 px (single pane only) instead of
   * floating it until 1280 px: things dragged out of it need the pane in view.
   */
  readonly dockSide = input(false);

  /**
   * Open side panel id, or null. Controlled by the page: the layout
   * never writes it, it asks through `sidePanelChange` and the page decides
   * (a paywalled «Diseñar con Vex» stays closed instead of leaving an empty
   * panel behind the plan notice).
   */
  readonly sidePanel = input<string | null>(null);
  readonly sidePanelChange = output<string | null>();
  readonly mobileView = model<TemplateEditorMobileView>('edit');

  readonly save = output<void>();
  /** Id of an editor button or a «Más» item. */
  readonly actionClicked = output<string>();
  readonly retry = output<void>();
  /** «Reintentar» of the unavailable variable check. */
  readonly retryVariableCheck = output<void>();

  /** True between 1024 and 1279 px, where the side panel floats over the preview. */
  protected readonly floating = computed(() => this.midWidth() && !this.dockSide());
  private readonly midWidth = signal(false);
  protected readonly sideClass = computed(() =>
    this.dockSide()
      ? 'lg:sticky lg:top-24 lg:max-h-[calc(100vh-8rem)]'
      : 'lg:max-xl:fixed lg:max-xl:bottom-4 lg:max-xl:right-4 lg:max-xl:top-24 lg:max-xl:z-30 lg:max-xl:w-[min(380px,calc(100vw-2rem))] lg:max-xl:shadow-lg xl:sticky xl:top-24 xl:max-h-[calc(100vh-8rem)]',
  );

  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly side = viewChild<ElementRef<HTMLElement>>('side');
  /** Element that had focus when the floating panel opened; focus returns there on close. */
  private opener: HTMLElement | null = null;
  private sideWasOpen = false;

  constructor() {
    this.watchFloating();

    // A floating panel behaves as a modal dialog: focus moves in on open and
    // comes back to the opener on close. Docked panels keep their behavior.
    effect(() => {
      const open = !!this.activeSidePanel();
      untracked(() => {
        if (open && !this.sideWasOpen) {
          if (this.floating()) {
            this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            afterNextRender(() => this.side()?.nativeElement.focus(), { injector: this.injector });
          } else {
            this.opener = null;
          }
        } else if (!open && this.sideWasOpen) {
          const opener = this.opener;
          this.opener = null;
          if (opener?.isConnected) opener.focus();
        }
        this.sideWasOpen = open;
      });
    });

    // On a phone the side panel hides the preview: show the proposal there.
    // In a single pane the proposal is only seen in Vista previa, at every width.
    effect(() => {
      if (!this.vexProposalPending()) return;
      untracked(() => {
        if (isPhoneWidth()) {
          this.requestSidePanel(null);
          this.mobileView.set('preview');
        } else if (this.singlePane()) {
          this.showPane('preview');
        }
      });
    });
  }

  /** New invalid variables: they block Guardar (red alert). */
  protected readonly blockingIssues = computed(() => this.variableIssues().filter((issue) => !issue.legacy));
  protected readonly blockingKeys = computed(() => uniqueKeys(this.blockingIssues()));

  /** Variables the saved template already had: they never block, so they get a calm note. */
  protected readonly legacyIssues = computed(() => this.variableIssues().filter((issue) => issue.legacy));
  protected readonly legacyKeys = computed(() => uniqueKeys(this.legacyIssues()));

  protected readonly hasVariablesPanel = computed(() =>
    this.sidePanels().some((panel) => panel.id === this.variablesPanelId()),
  );

  protected readonly badge = computed<TemplateEditorStatus>(() => {
    if (this.dirty()) return { text: 'Sin guardar', color: 'yellow' };
    return this.status() ?? { text: '', color: 'gray' };
  });

  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    const pending = this.vexProposalPending();
    if (!this.showSave()) return this.actions();
    const blocked = pending || !this.canSave() || this.loading() || !!this.error();
    const reason = pending
      ? VEX_PROPOSAL_PENDING_REASON
      : this.saveBlockedReason() || (!this.dirty() ? 'No hay cambios por guardar.' : '');
    return [
      ...this.actions(),
      {
        id: TEMPLATE_EDITOR_SAVE_ACTION,
        label: 'Guardar',
        variant: 'primary',
        icon: 'save',
        loading: this.saving(),
        disabled: blocked || this.saving() || !this.dirty(),
        title: blocked || !this.dirty() ? reason : '',
      },
    ];
  });

  protected readonly activeSidePanel = computed(
    () => this.sidePanels().find((panel) => panel.id === this.sidePanel()) ?? null,
  );

  /** The side panel takes a third column only from 1280 px; below, it floats. */
  protected readonly gridClass = computed(() => {
    if (this.singlePane()) {
      if (this.activeSidePanel() && this.dockSide()) {
        return 'lg:grid-cols-[minmax(0,1fr)_320px] xl:grid-cols-[minmax(0,1fr)_340px]';
      }
      return this.activeSidePanel() ? 'xl:grid-cols-[minmax(0,1fr)_340px]' : '';
    }
    return this.activeSidePanel()
      ? 'lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_340px]'
      : 'lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]';
  });

  /** On a phone only one pane shows: the open side panel, or the chosen tab. */
  protected readonly mainClass = computed(() => {
    if (this.singlePane()) {
      // From 1024 px the side panel sits beside (or floats over) the pane, so the pane stays.
      if (this.mobileView() !== 'edit') return 'hidden min-w-0';
      return this.activeSidePanel() ? 'hidden min-w-0 lg:block' : 'block min-w-0';
    }
    return this.mobileView() === 'edit' && !this.activeSidePanel() ? 'block min-w-0' : 'hidden min-w-0 lg:block';
  });

  protected readonly previewClass = computed(() => {
    if (this.singlePane()) {
      if (this.mobileView() !== 'preview') return 'hidden min-w-0';
      return this.activeSidePanel() ? 'hidden min-w-0 lg:block' : 'block min-w-0';
    }
    return this.mobileView() === 'preview' && !this.activeSidePanel()
      ? 'block min-w-0 lg:sticky lg:top-24'
      : 'hidden min-w-0 lg:sticky lg:top-24 lg:block';
  });

  /** Scroll of each pane in single-pane mode, put back when the person returns to it (S4). */
  private readonly paneScroll: Partial<Record<TemplateEditorMobileView, number>> = {};
  private readonly hostRef = inject<ElementRef<HTMLElement>>(ElementRef);

  /** Escape closes a floating panel; Tab stays inside it (it is modal while floating). */
  protected onSideKeydown(event: KeyboardEvent): void {
    if (!this.floating() || !this.activeSidePanel()) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.requestSidePanel(null);
      return;
    }
    if (event.key !== 'Tab') return;
    const container = this.side()?.nativeElement;
    if (!container) return;
    const focusable = Array.from(
      container.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((el) => el.getClientRects().length > 0);
    if (!focusable.length) {
      event.preventDefault();
      container.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === container)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  private watchFloating(): void {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const query = window.matchMedia('(min-width: 1024px) and (max-width: 1279.98px)');
    this.midWidth.set(!!query?.matches);
    if (!query?.addEventListener) return;
    const onChange = (event: MediaQueryListEvent) => this.midWidth.set(event.matches);
    query.addEventListener('change', onChange);
    this.destroyRef.onDestroy(() => query.removeEventListener('change', onChange));
  }

  protected onHeaderAction(id: string): void {
    if (id !== TEMPLATE_EDITOR_SAVE_ACTION) this.actionClicked.emit(id);
    else if (!this.vexProposalPending()) this.save.emit();
  }

  /**
   * The pressed button of «Editar / Vista previa». On a phone a side panel
   * takes the screen, so neither is; with a single pane on a computer the
   * panel sits next to it and the pane still shows (r1 H4).
   */
  protected viewActive(view: TemplateEditorMobileView): boolean {
    if (this.mobileView() !== view) return false;
    return !this.sidePanel() || (this.singlePane() && !isPhoneWidth());
  }

  protected showMobile(view: TemplateEditorMobileView): void {
    if (this.singlePane() && !isPhoneWidth()) {
      // On a computer the side panel (Vex, Variables) stays open next to the pane.
      this.showPane(view);
      return;
    }
    this.requestSidePanel(null);
    if (this.singlePane()) this.showPane(view);
    else this.mobileView.set(view);
  }

  /**
   * Switches the single pane keeping the scroll of each one (QUI-1222 S4);
   * a pane shown for the first time starts at the top (r1 H7).
   */
  private showPane(view: TemplateEditorMobileView): void {
    const current = this.mobileView();
    if (current === view) return;
    const scroller = scrollParent(this.hostRef.nativeElement);
    if (scroller) this.paneScroll[current] = scroller.scrollTop;
    this.mobileView.set(view);
    const top = this.paneScroll[view] ?? 0;
    if (scroller) afterNextRender(() => (scroller.scrollTop = top), { injector: this.injector });
  }

  protected toggleSidePanel(id: string): void {
    this.requestSidePanel(this.sidePanel() === id ? null : id);
  }

  /** Asks the page to open (or close, with null) a side panel; the page owns the state. */
  protected requestSidePanel(id: string | null): void {
    if (id !== this.sidePanel()) this.sidePanelChange.emit(id);
  }
}

function uniqueKeys(issues: readonly TemplateVariableIssue[]): string[] {
  return [...new Set(issues.map((issue) => issue.key))];
}

/** Nearest scrolling ancestor of the editor (the app shell scrolls, not always the window). */
function scrollParent(element: HTMLElement): HTMLElement | null {
  let current: HTMLElement | null = element.parentElement;
  while (current) {
    const overflow = getComputedStyle(current).overflowY;
    if ((overflow === 'auto' || overflow === 'scroll') && current.scrollHeight > current.clientHeight) return current;
    current = current.parentElement;
  }
  return typeof document !== 'undefined' ? (document.scrollingElement as HTMLElement | null) : null;
}

