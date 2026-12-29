import { Component, computed, input, model, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CampaignEstimate } from '../shared/crm-segments.interface';
import { CampaignSendWindowComponent } from './campaign-send-window.component';
import { estimateBlocker, formatUsd, SCHEDULED_TEMPLATE_NOTE } from './segments.utils';

/**
 * What the person confirms before a campaign goes out (QUI-1482): recipients,
 * who is left out and why, cost and what the first customer receives. The
 * same summary in the new campaign, the send of a prepared one, a draft and
 * the new date of a scheduled send.
 */
@Component({
  selector: 'app-crm-campaign-estimate',
  standalone: true,
  imports: [FormsModule, CampaignSendWindowComponent],
  template: `
    @let est = estimate();
    <div class="flex flex-col gap-3" data-testid="campaign-estimate">
      <div class="grid gap-3 sm:grid-cols-2">
        <div class="rounded-2xl border border-[var(--color-border)] p-3">
          <p class="text-xs text-[var(--color-text-secondary)]">Destinatarios</p>
          <p class="text-2xl font-semibold text-[var(--color-text-primary)]">{{ est.recipients }}</p>
          <p class="text-xs text-[var(--color-text-secondary)]">
            de {{ est.segment_total }}
            @if (est.excluded_not_retryable !== undefined) {
              {{ est.segment_total === 1 ? 'fallido' : 'fallidos' }}
            } @else {
              {{ est.segment_total === 1 ? 'cliente' : 'clientes' }}
            }
            @if (est.segments_overlap) {
              · {{ est.segments_overlap }} en más de un segmento: un solo mensaje
            }
          </p>
          @if (est.recipients_unknown_consent !== undefined) {
            <p class="mt-1 text-xs text-[var(--color-text-secondary)]" data-testid="campaign-unknown-consent">
              Sin permiso registrado: <strong>{{ est.recipients_unknown_consent }}</strong>
              @if (est.recipients_unknown_consent) {
                · también la {{ est.recipients_unknown_consent === 1 ? 'recibe' : 'reciben' }}
              }
            </p>
          }
        </div>
        <div class="rounded-2xl border border-[var(--color-border)] p-3">
          <p class="text-xs text-[var(--color-text-secondary)]">Costo estimado</p>
          <p class="text-2xl font-semibold text-[var(--color-text-primary)]">{{ usd(est.estimated_cost) }}</p>
          <p class="text-xs text-[var(--color-text-secondary)]">
            @if (est.channel === 'sms' && est.spend_remaining !== null) {
              Saldo del tope de SMS: {{ usd(est.spend_remaining) }}
            } @else if (est.channel === 'sms') {
              Sin tope de SMS definido
            } @else if (est.channel === 'whatsapp') {
              Cobro de Meta por mensaje (USD)
            } @else {
              Valor en dólares (USD)
            }
          </p>
        </div>
      </div>

      <ul class="flex flex-col gap-1 text-sm text-[var(--color-text-secondary)]" role="list" aria-label="No la reciben">
        <li>Se dieron de baja: <strong>{{ est.excluded_opted_out ?? 0 }}</strong></li>
        @if (est.excluded_unknown) {
          <li>Sin permiso registrado: <strong>{{ est.excluded_unknown }}</strong></li>
        }
        <li>Sin {{ est.channel === 'email' ? 'correo' : 'teléfono' }}: <strong>{{ est.excluded_no_address }}</strong></li>
        @if (est.excluded_duplicate) {
          <li>Con el mismo contacto que otro cliente: <strong>{{ est.excluded_duplicate }}</strong></li>
        }
        @if (est.excluded_not_retryable) {
          <li>Volverían a fallar por el mismo motivo: <strong>{{ est.excluded_not_retryable }}</strong></li>
        }
      </ul>

      @if (est.sample; as sample) {
        <div class="flex flex-col gap-1 rounded-2xl bg-[var(--color-surface-muted)] p-3 text-sm" data-testid="campaign-sample">
          <p class="text-xs text-[var(--color-text-secondary)]">
            Así le llega a {{ sample.customer_name || 'un destinatario' }}
          </p>
          @if (sample.subject) {
            <p class="break-words font-semibold text-[var(--color-text-primary)]">{{ sample.subject }}</p>
          }
          @if (emailTemplateName()) {
            <p class="text-[var(--color-text-primary)]">Plantilla {{ emailTemplateName() }}, con sus datos.</p>
          } @else if (sample.body) {
            <p class="whitespace-pre-line break-words text-[var(--color-text-primary)]">{{ sample.body }}</p>
          }
          @if (est.channel === 'whatsapp') {
            <p class="break-words text-[var(--color-text-primary)]">
              Plantilla {{ templateName() }}{{ sample.template_variables.length ? ' con: ' + sample.template_variables.join(' · ') : '' }}
            </p>
          }
          @if (est.channel === 'email') {
            <p class="text-xs text-[var(--color-text-secondary)]">El correo incluye el enlace para darse de baja.</p>
          }
        </div>
      }

      <app-crm-campaign-send-window
        [at]="sendAt()"
        (movedChange)="movedChange.emit($event)"
      ></app-crm-campaign-send-window>

      @if (scheduled() && emailTemplateName()) {
        <p class="rounded-xl bg-[var(--color-warning)]/10 p-3 text-sm text-[var(--color-text-primary)]" data-testid="campaign-template-live">
          {{ templateNote }}
        </p>
      }
      @if (est.channel === 'whatsapp' && !est.template_verified) {
        <p class="rounded-xl bg-[var(--color-warning)]/10 p-3 text-sm text-[var(--color-text-primary)]">
          No pudimos verificar la plantilla en tu cuenta; Meta la validará al enviar.
        </p>
      }
      @if (costChanged()) {
        <p class="rounded-xl bg-[var(--color-warning)]/10 p-3 text-sm text-[var(--color-text-primary)]" role="alert">
          Los destinatarios o el costo cambiaron. Revisa los nuevos valores y vuelve a confirmar.
        </p>
      }
      @if (blocker(); as text) {
        <p class="rounded-xl bg-[var(--color-error)]/10 p-3 text-sm text-[var(--color-error)]" role="alert">{{ text }}</p>
      } @else {
        <label class="flex min-h-11 items-center gap-3 text-sm text-[var(--color-text-primary)]">
          <input
            type="checkbox"
            class="h-5 w-5 shrink-0 accent-[var(--color-primary)]"
            data-testid="campaign-confirm"
            [ngModel]="confirmed()"
            (ngModelChange)="confirmed.set($event)"
          />
          <span>
            Confirmo <strong>{{ est.recipients }}</strong> {{ est.recipients === 1 ? 'destinatario' : 'destinatarios' }}
            y un costo estimado de <strong>{{ usd(est.estimated_cost) }}</strong>.
          </span>
        </label>
      }
    </div>
  `,
})
export class CampaignEstimateComponent {
  readonly estimate = input.required<CampaignEstimate>();
  /** WhatsApp template of the campaign. */
  readonly templateName = input<string | null>(null);
  /** Library template of an email campaign, only when it is the one sent. */
  readonly emailTemplateName = input<string | null>(null);
  /** It goes out on a date: the design of an email template may change until then. */
  readonly scheduled = input(false);
  /** Date it is confirmed for (ISO); `null` = now. */
  readonly sendAt = input<string | null>(null);
  /** The legal hours move it to the next allowed time (QUI-1495). */
  readonly movedChange = output<boolean>();
  readonly costChanged = input(false);
  readonly confirmed = model(false);

  protected readonly usd = formatUsd;
  protected readonly templateNote = SCHEDULED_TEMPLATE_NOTE;
  protected readonly blocker = computed(() => estimateBlocker(this.estimate()));
}
