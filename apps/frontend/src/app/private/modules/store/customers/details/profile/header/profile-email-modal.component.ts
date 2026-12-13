import { Component, computed, effect, inject, model, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  SpinnerComponent,
  ToastService,
} from '../../../../../../../shared/components';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { templatesUrl } from '../../../../../../../shared/constants/templates-module.constant';
import { CrmService } from '../../../crm/shared/crm.service';
import { CrmSegmentsService } from '../../../crm/shared/crm-segments.service';
import type { CampaignEmailTemplate } from '../../../crm/shared/crm-segments.interface';
import { CustomerProfileStore } from '../customer-profile.store';

/**
 * Quick action «Correo» of the customer profile (QUI-1219 S2): picks a
 * template of the email library and sends it to the customer's email. The
 * send lands in «Correos enviados», the inbox and the timeline.
 */
@Component({
  selector: 'app-customer-profile-email-modal',
  standalone: true,
  imports: [
    RouterLink,
    ButtonComponent,
    IconComponent,
    ModalComponent,
    SpinnerComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Enviar correo"
      subtitle="Elige una plantilla de tu biblioteca de correos."
      size="md"
    >
      <div class="flex flex-col gap-4">
        <div class="flex flex-col gap-1 text-sm">
          <p class="text-text-secondary">
            Para: <strong class="text-text-primary" data-testid="recipient">{{ recipient() || 'Sin correo' }}</strong>
          </p>
          @if (emailOptedOut()) {
            <p class="flex items-start gap-2 text-warning" role="status" data-testid="opted-out">
              <app-icon name="alert-triangle" [size]="14"></app-icon>
              Este cliente canceló su consentimiento de correo. Envíalo solo si es un mensaje que no sea comercial.
            </p>
          }
        </div>

        @if (loading()) {
          <div class="flex justify-center py-4" role="status" aria-label="Cargando plantillas">
            <app-spinner size="sm"></app-spinner>
          </div>
        } @else if (loadError(); as message) {
          <p class="text-sm text-error" role="alert">{{ message }}</p>
        } @else if (!templates().length) {
          <div class="flex flex-col items-start gap-2 rounded-xl border border-border p-4" data-testid="no-templates">
            <p class="text-sm text-text-secondary">Aún no tienes plantillas de correo activas.</p>
            <a class="text-sm font-semibold text-primary hover:underline" [routerLink]="templatesRoute">
              Crear una plantilla
            </a>
          </div>
        } @else {
          <ul class="flex max-h-64 flex-col gap-2 overflow-y-auto" role="radiogroup" aria-label="Plantillas de correo">
            @for (template of templates(); track template.id) {
              <li>
                <button
                  type="button"
                  role="radio"
                  class="flex w-full flex-col items-start gap-0.5 rounded-xl border px-3 py-2 text-left"
                  [class]="selectedId() === template.id ? 'border-primary/25 bg-primary/10' : 'border-border hover:bg-primary/5'"
                  [attr.aria-checked]="selectedId() === template.id"
                  (click)="select(template)"
                >
                  <span class="text-sm font-semibold text-text-primary">{{ template.name }}</span>
                  <span class="text-xs text-text-secondary">{{ template.subject }}</span>
                </button>
              </li>
            }
          </ul>
          <a class="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline" [routerLink]="templatesRoute">
            <app-icon name="external-link" [size]="12"></app-icon>
            Gestionar plantillas
          </a>
        }
      </div>

      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <app-button
          variant="primary"
          size="md"
          [disabled]="!canSend()"
          [loading]="sending()"
          (clicked)="send()"
        >
          Enviar correo
        </app-button>
      </div>
    </app-modal>
  `,
})
export class CustomerProfileEmailModalComponent {
  protected readonly store = inject(CustomerProfileStore);
  private readonly crm = inject(CrmService);
  private readonly segments = inject(CrmSegmentsService);
  private readonly toast = inject(ToastService);

  readonly isOpen = model(false);

  protected readonly templatesRoute = templatesUrl('email');
  protected readonly templates = signal<CampaignEmailTemplate[]>([]);
  protected readonly loading = signal(false);
  protected readonly loadError = signal<string | null>(null);
  protected readonly selectedId = signal<number | null>(null);
  protected readonly sending = signal(false);

  protected readonly recipient = computed(() => this.store.customer()?.email ?? '');
  protected readonly emailOptedOut = computed(
    () => this.store.profile()?.consents.email === 'opted_out',
  );
  protected readonly canSend = computed(
    () => !!this.recipient() && this.selectedId() !== null && !this.sending(),
  );

  constructor() {
    effect(() => {
      if (this.isOpen()) untracked(() => void this.load());
    });
  }

  protected select(template: CampaignEmailTemplate): void {
    this.selectedId.set(template.id);
  }

  protected async load(): Promise<void> {
    this.selectedId.set(null);
    this.loading.set(true);
    this.loadError.set(null);
    try {
      this.templates.set(await firstValueFrom(this.segments.emailTemplates()));
    } catch (error) {
      this.loadError.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
  }

  protected async send(): Promise<void> {
    const customerId = this.store.customerId();
    const templateId = this.selectedId();
    if (!customerId || templateId === null || this.sending()) return;
    this.sending.set(true);
    try {
      const result = await firstValueFrom(
        this.crm.sendTemplateEmail(customerId, { email_template_id: templateId }),
      );
      this.toast.success(`Correo enviado a ${result.sent_to}`);
      this.store.afterInteraction();
      this.isOpen.set(false);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.sending.set(false);
    }
  }
}
