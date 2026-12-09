import {
  Component,
  effect,
  inject,
  model,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  EmptyStateComponent,
  IconComponent,
  ModalComponent,
  SettingToggleComponent,
  ToastService,
} from '../../../../../../../shared/components';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { StoreSettingsService } from '../../../../settings/general/services/store-settings.service';

/**
 * Email channel settings of the inbox (QUI-1198, plan S9/D45): customers'
 * replies to the store's emails land in the inbox instead of the store's
 * mailbox. Off by default; turning it on is the store's decision.
 */
@Component({
  selector: 'app-crm-email-channel-settings-modal',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    EmptyStateComponent,
    IconComponent,
    ModalComponent,
    SettingToggleComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Correo en la Bandeja"
      subtitle="Decide a dónde llegan las respuestas de tus clientes."
      size="sm"
    >
      @if (error()) {
        <app-empty-state
          size="sm"
          icon="alert-triangle"
          iconColor="error"
          title="No pudimos cargar el ajuste"
          [description]="error() ?? ''"
          [showActionButton]="false"
          [showRefreshButton]="true"
          (refreshClick)="load()"
        ></app-empty-state>
      } @else if (loading()) {
        <div
          class="flex items-center justify-center gap-2 py-6 text-sm text-text-secondary"
          role="status"
        >
          <app-icon name="loader-2" [size]="16" [spin]="true"></app-icon>
          Cargando…
        </div>
      } @else {
        <app-setting-toggle
          label="Recibir respuestas en la Bandeja"
          description="Las respuestas de tus clientes llegarán a la Bandeja en lugar de tu correo."
          [ngModel]="draft()"
          (ngModelChange)="draft.set($event)"
        ></app-setting-toggle>
        <p class="mt-3 flex items-start gap-1 text-xs text-text-secondary">
          <app-icon name="circle-alert" [size]="12" class="mt-0.5 shrink-0"></app-icon>
          <span data-testid="email-replies-scope">
            Aplica a los correos que la tienda envíe a sus clientes a partir del próximo
            minuto; las copias a tu equipo siguen respondiéndose a tu correo. Mientras esté
            apagado, las respuestas siguen llegando a tu correo como hasta hoy.
          </span>
        </p>
      }

      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          size="md"
          [disabled]="loading() || error() !== null || draft() === saved()"
          [loading]="saving()"
          (clicked)="save()"
        >
          Guardar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class EmailChannelSettingsModalComponent {
  private readonly settings = inject(StoreSettingsService);
  private readonly toast = inject(ToastService);

  readonly isOpen = model(false);

  protected readonly saved = signal(false);
  protected readonly draft = signal(false);
  protected readonly loading = signal(false);
  protected readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);
  /** r6 H11: a late answer of a previous opening never overwrites a newer one. */
  private loadSeq = 0;

  constructor() {
    effect(() => {
      if (this.isOpen()) untracked(() => void this.load());
    });
  }

  protected async load(): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading.set(true);
    this.error.set(null);
    try {
      const response = await firstValueFrom(
        this.settings.getSettings({ forceRefresh: true }),
      );
      if (seq !== this.loadSeq) return;
      const enabled = response.data?.crm?.email_replies_to_inbox === true;
      this.saved.set(enabled);
      this.draft.set(enabled);
    } catch (error) {
      if (seq !== this.loadSeq) return;
      this.error.set(parseApiError(error).userMessage);
    } finally {
      if (seq === this.loadSeq) this.loading.set(false);
    }
  }

  protected async save(): Promise<void> {
    if (this.saving()) return;
    this.saving.set(true);
    try {
      // The `crm` section only holds this flag, so it is written whole.
      // `saveSettingsNow` also publishes the saved settings to the store
      // (`updateStoreSettingsSuccess`), so StoreSettingsFacade is already fresh.
      const response = await firstValueFrom(
        this.settings.saveSettingsNow({
          crm: { email_replies_to_inbox: this.draft() },
        }),
      );
      const enabled = response.data?.crm?.email_replies_to_inbox === true;
      this.saved.set(enabled);
      this.draft.set(enabled);
      this.toast.success(
        enabled
          ? 'Las respuestas por correo llegarán a la Bandeja'
          : 'Las respuestas por correo llegarán a tu correo',
      );
      this.isOpen.set(false);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }
}
