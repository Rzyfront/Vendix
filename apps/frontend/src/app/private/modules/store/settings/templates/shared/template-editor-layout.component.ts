import { ChangeDetectionStrategy, Component, computed, input, model, output } from '@angular/core';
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
 * QUI-1199 (S6) · Frame shared by the print, email and WhatsApp editors:
 *
 * - one `app-sticky-header` with title, state («Sin guardar» wins), the
 *   editor's own buttons, Guardar and a «Más» menu (Historial, Restaurar de
 *   fábrica, Duplicar…);
 * - edit column (`[templateEditorMain]`) and preview (`[templateEditorPreview]`)
 *   side by side from 1024 px; on a phone, «Editar / Vista previa» tabs;
 * - an optional side panel (`[templateEditorSide]`), switched with the
 *   buttons of `sidePanels`: third column on desktop, full width on a phone;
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
                  (click)="actionClicked.emit(action.id); menu.close()"
                >
                  <app-icon [name]="action.icon" [size]="15" />
                  {{ action.label }}
                </button>
              }
            </app-dropdown>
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
            title="No pudimos abrir la plantilla"
            [description]="error()"
            [showActionButton]="false"
            (retry)="retry.emit()"
          />
        </div>
      } @else {
        <div class="flex flex-col gap-3 p-2 md:p-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <div class="flex rounded-xl border border-border p-0.5 lg:hidden" role="group" aria-label="Vista del editor">
                <app-button
                  size="sm"
                  [variant]="mobileView() === 'edit' && !sidePanel() ? 'primary' : 'ghost'"
                  [ariaPressed]="mobileView() === 'edit' && !sidePanel()"
                  data-testid="template-editor-view-edit"
                  (clicked)="showMobile('edit')"
                >
                  <app-icon slot="icon" name="pencil" [size]="14" />
                  Editar
                </app-button>
                <app-button
                  size="sm"
                  [variant]="mobileView() === 'preview' && !sidePanel() ? 'primary' : 'ghost'"
                  [ariaPressed]="mobileView() === 'preview' && !sidePanel()"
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

          <div class="grid grid-cols-1 items-start gap-3 md:gap-4" [class]="gridClass()">
            <section [class]="mainClass()" aria-label="Edición" data-testid="template-editor-main">
              <ng-content select="[templateEditorMain]" />
            </section>
            <section [class]="previewClass()" aria-label="Vista previa" data-testid="template-editor-preview">
              <ng-content select="[templateEditorPreview]" />
            </section>
            @if (activeSidePanel() || keepSideMounted()) {
              <aside
                class="min-h-0 flex-col gap-2 rounded-2xl border border-border bg-surface p-3 lg:sticky lg:top-24 lg:max-h-[calc(100vh-8rem)]"
                [class.flex]="!!activeSidePanel()"
                [class.hidden]="!activeSidePanel()"
                [attr.aria-label]="activeSidePanel()?.label ?? null"
                [attr.aria-hidden]="activeSidePanel() ? null : 'true'"
                data-testid="template-editor-side"
              >
                <div class="flex items-center justify-end">
                  <app-button
                    size="sm"
                    variant="ghost"
                    [ariaLabel]="'Cerrar ' + (activeSidePanel()?.label ?? 'panel')"
                    data-testid="template-editor-side-close"
                    (clicked)="sidePanel.set(null)"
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
  /** False with invalid variables, while checking them or without permission. */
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

  /** Open side panel id, or null. */
  readonly sidePanel = model<string | null>(null);
  readonly mobileView = model<TemplateEditorMobileView>('edit');

  readonly save = output<void>();
  /** Id of an editor button or a «Más» item. */
  readonly actionClicked = output<string>();
  readonly retry = output<void>();

  protected readonly badge = computed<TemplateEditorStatus>(() => {
    if (this.dirty()) return { text: 'Sin guardar', color: 'yellow' };
    return this.status() ?? { text: '', color: 'gray' };
  });

  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    const blocked = !this.canSave() || this.loading() || !!this.error();
    const reason = this.saveBlockedReason() || (!this.dirty() ? 'No hay cambios por guardar.' : '');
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

  protected readonly gridClass = computed(() =>
    this.activeSidePanel()
      ? 'lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_320px]'
      : 'lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]',
  );

  /** On a phone only one pane shows: the open side panel, or the chosen tab. */
  protected readonly mainClass = computed(() =>
    this.mobileView() === 'edit' && !this.activeSidePanel() ? 'block min-w-0' : 'hidden min-w-0 lg:block',
  );

  protected readonly previewClass = computed(() =>
    this.mobileView() === 'preview' && !this.activeSidePanel()
      ? 'block min-w-0 lg:sticky lg:top-24'
      : 'hidden min-w-0 lg:sticky lg:top-24 lg:block',
  );

  protected onHeaderAction(id: string): void {
    if (id === TEMPLATE_EDITOR_SAVE_ACTION) this.save.emit();
    else this.actionClicked.emit(id);
  }

  protected showMobile(view: TemplateEditorMobileView): void {
    this.sidePanel.set(null);
    this.mobileView.set(view);
  }

  protected toggleSidePanel(id: string): void {
    this.sidePanel.set(this.sidePanel() === id ? null : id);
  }
}
