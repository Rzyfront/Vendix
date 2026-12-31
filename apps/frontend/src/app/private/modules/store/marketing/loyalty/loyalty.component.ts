import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import {
  ButtonComponent,
  DialogService,
  ModalComponent,
  StickyHeaderComponent,
  ToastService,
  type StickyHeaderActionButton,
  type StickyHeaderBadgeColor,
  type StickyHeaderTab,
} from '../../../../../shared/components';
import { UNSAVED_CHANGES_DIALOG } from '../../../../../shared/components/dialog/dialog.service';
import { warnOnUnload } from '../../settings/templates/shared/unsaved-changes.guard';
import { LoyaltyCardsComponent } from './components/loyalty-cards.component';
import { LoyaltyConfigureComponent } from './components/loyalty-configure.component';
import { LoyaltyResultsComponent } from './components/loyalty-results.component';
import { LoyaltyEditorStore } from './services/loyalty-editor.store';

/** QUI-1492 · Marketing › Fidelidad. */
@Component({
  selector: 'app-loyalty',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ButtonComponent,
    LoyaltyCardsComponent,
    LoyaltyConfigureComponent,
    LoyaltyResultsComponent,
    ModalComponent,
    StickyHeaderComponent,
  ],
  providers: [LoyaltyEditorStore],
  host: { class: 'block' },
  template: `
    <app-sticky-header
      title="Fidelidad"
      subtitle="Tarjeta de sellos para que tus clientes vuelvan"
      icon="award"
      [badgeText]="badge().text"
      [badgeColor]="badge().color"
      [tabs]="tabs()"
      [activeTab]="tab()"
      [actions]="actions()"
      (tabChanged)="picked.set($event)"
      (actionClicked)="run($event)"
    />
    <div class="p-4 md:p-6">
      @if (editor.error() && !ready()) {
        <div
          class="flex flex-wrap items-center gap-3 rounded-2xl border border-border bg-surface p-4"
          role="alert"
        >
          <p class="min-w-0 flex-1 text-sm text-text-primary">{{ editor.error() }}</p>
          <app-button variant="outline" size="sm" (clicked)="editor.load()">Reintentar</app-button>
        </div>
      } @else if (!ready()) {
        <p class="text-sm text-text-secondary" role="status">Cargando…</p>
      } @else if (editor.store(); as store) {
        @if (tab() === 'configure') {
          <app-loyalty-configure />
        } @else if (tab() === 'results') {
          <app-loyalty-results [timezone]="store.timezone" />
        } @else {
          <app-loyalty-cards [timezone]="store.timezone" [hasPast]="editor.hasPastCards()" />
        }
      }
    </div>

    <app-modal [(isOpen)]="activating" title="Activar la tarjeta" size="sm">
      <div class="space-y-4">
        <div class="rounded-xl bg-primary/5 p-3" data-testid="loyalty-activate-cost">
          <p class="text-sm font-semibold text-text-primary">{{ cost() }}</p>
          @if (editor.estimateNote(); as note) {
            <p class="mt-1 text-xs text-text-secondary">{{ note }}</p>
          }
        </div>
        <p class="text-sm text-text-secondary">
          Desde ahora tus clientes pueden sacar su tarjeta y sumar sellos.
        </p>
        <label class="flex min-h-11 cursor-pointer items-start gap-3 text-sm text-text-primary">
          <input
            type="checkbox"
            class="mt-0.5 h-5 w-5 shrink-0 accent-primary"
            [checked]="brand()"
            (change)="brand.set(!brand())"
          />
          La marca y el logo son míos o tengo permiso para usarlos.
        </label>
      </div>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" (clicked)="activating.set(false)">Cancelar</app-button>
        <app-button [disabled]="!canActivate()" [loading]="editor.busy()" (clicked)="activate()">
          Activar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class LoyaltyComponent {
  protected readonly editor = inject(LoyaltyEditorStore);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly auth = inject(AuthFacade);

  protected readonly picked = signal('configure');
  readonly activating = signal(false);
  readonly brand = signal(false);

  protected readonly ready = computed(() => !!this.editor.overview() && !!this.editor.settings());

  /**
   * Without the permission to configure, that tab is not there. The results have costs and
   * what each cashier did, so they ask for the one of who supervises.
   */
  readonly tabs = computed<StickyHeaderTab[]>(() => [
    ...(this.editor.canManage()
      ? [{ id: 'configure', label: 'Configurar', icon: 'settings' }]
      : []),
    { id: 'cards', label: 'Clientes', icon: 'users' },
    ...(this.auth.hasPermission('store:loyalty:adjust')
      ? [{ id: 'results', label: 'Resultados', icon: 'bar-chart' }]
      : []),
  ]);
  readonly tab = computed(() => {
    const tabs = this.tabs();
    return tabs.some(({ id }) => id === this.picked()) ? this.picked() : tabs[0].id;
  });

  readonly badge = computed<{ text: string; color: StickyHeaderBadgeColor }>(() => {
    if (!this.ready()) return { text: '', color: 'gray' };
    switch (this.editor.program()?.status) {
      case undefined:
        return { text: 'Sin activar', color: 'gray' };
      case 'draft':
        return { text: 'Borrador', color: 'gray' };
      case 'paused':
        return { text: 'En pausa', color: 'yellow' };
      default:
        return this.editor.settings()?.enabled
          ? { text: 'Activa', color: 'green' }
          : { text: 'Apagada aquí', color: 'gray' };
    }
  });

  readonly actions = computed<StickyHeaderActionButton[]>(() => {
    if (!this.ready() || this.tab() !== 'configure' || !this.editor.editable()) return [];
    const [busy, dirty, draft] = [this.editor.busy(), this.editor.dirty(), this.editor.isDraft()];
    const discard: StickyHeaderActionButton = {
      id: 'discard',
      label: 'Descartar',
      variant: 'ghost',
      disabled: busy,
      visible: dirty,
    };
    return draft
      ? [
          discard,
          {
            id: 'save',
            label: 'Guardar borrador',
            variant: 'outline',
            icon: 'save',
            disabled: busy || (!dirty && !!this.editor.program()),
          },
          { id: 'activate', label: 'Activar', variant: 'primary', icon: 'check', disabled: busy },
        ]
      : [
          discard,
          {
            id: 'save',
            label: 'Guardar cambios',
            variant: 'primary',
            icon: 'save',
            loading: busy,
            disabled: !dirty,
          },
        ];
  });

  /** The cost is always said before activating, also when it is not known. */
  readonly cost = computed(() => {
    if (this.editor.estimate() === undefined) return 'Calculando el costo…';
    return this.editor.estimateText() ?? 'No se pudo calcular cuánto cuesta cada premio.';
  });
  readonly canActivate = computed(
    () => this.brand() && this.editor.estimate() !== undefined && !this.editor.pending(),
  );

  private readonly unsaved = computed(() => this.editor.editable() && this.editor.dirty());

  constructor() {
    warnOnUnload(this.unsaved);
    this.editor.load();
  }

  run(action: string): void {
    if (action === 'save') void this.editor.save();
    if (action === 'discard') this.editor.fill();
    if (action === 'activate') this.askToActivate();
  }

  /** The route asks before leaving: what was written lives in this screen. */
  canLeave(): boolean | Promise<boolean> {
    if (!this.unsaved()) return true;
    return this.dialog.confirm(
      {
        title: 'Salir sin guardar',
        message: 'Hay cambios sin guardar en la tarjeta. Si sales, se perderán.',
        confirmText: 'Salir sin guardar',
        cancelText: 'Seguir editando',
        confirmVariant: 'danger',
      },
      UNSAVED_CHANGES_DIALOG,
    );
  }

  async activate(): Promise<void> {
    if (!this.canActivate()) return;
    if (await this.editor.activate(true)) this.activating.set(false);
  }

  private askToActivate(): void {
    const pending = this.editor.pending();
    if (pending) {
      this.toast.warning(pending);
      return;
    }
    this.brand.set(false);
    this.activating.set(true);
  }
}
