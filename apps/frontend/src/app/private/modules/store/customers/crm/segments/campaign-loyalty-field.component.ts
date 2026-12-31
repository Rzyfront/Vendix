import { Component, computed, inject, input, model, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { catchError, firstValueFrom, of } from 'rxjs';
import { IconComponent, InputComponent, TextareaComponent } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CampaignCoupon, CrmSegment, LoyaltyBenefitKind } from '../shared/crm-segments.interface';
import {
  CARD_MESSAGE_MAX,
  LOYALTY_AUDIENCES,
  LOYALTY_BENEFITS,
  LoyaltyDraft,
  LoyaltySendContext,
  benefitEnds,
  loyaltyMessage,
  loyaltyProblem,
  segmentOfPreset,
} from './campaign-loyalty.utils';

/**
 * Content of a campaign to the loyalty card (QUI-1492): who, with the usual
 * audiences one touch away, what they get and what they read.
 */
@Component({
  selector: 'app-crm-campaign-loyalty-field',
  standalone: true,
  imports: [FormsModule, IconComponent, InputComponent, TextareaComponent],
  template: `
    <div class="flex flex-col gap-4" data-testid="campaign-loyalty">
      <div class="flex flex-col gap-2" role="group" aria-label="A quién">
        <span class="text-sm font-medium text-text-primary">A quién</span>
        <div class="flex flex-wrap gap-2">
          @for (chip of chips(); track chip.label) {
            <button
              type="button"
              class="inline-flex min-h-11 items-center rounded-full border px-3 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 disabled:opacity-50"
              [class]="chip.selected ? 'border-primary/25 bg-primary/10 text-primary-on-tint' : 'border-border bg-surface text-text-secondary'"
              data-testid="campaign-loyalty-audience"
              [attr.aria-pressed]="chip.selected"
              [disabled]="saving() || !chip.available"
              (click)="pick(chip.index)"
            >
              {{ chip.label }}{{ chip.count === null ? '' : ' · ' + chip.count }}
            </button>
          }
        </div>
        <span class="text-xs text-text-secondary">
          Al tocar uno queda como el segmento de la campaña. También puedes elegir otros segmentos arriba: solo le llega a
          quien tenga la tarjeta activa.
        </span>
        @if (error()) {
          <p class="text-sm text-error" role="alert">{{ error() }}</p>
        }
      </div>

      <fieldset class="flex flex-col gap-2">
        <legend class="mb-2 text-sm font-medium text-text-primary">Qué recibe</legend>
        @for (option of benefits; track option.kind) {
          <label
            class="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border p-3 text-sm focus-within:ring-2 focus-within:ring-primary/20"
            [class]="draft().kind === option.kind ? 'border-primary/25 bg-primary/10' : 'border-border bg-surface'"
          >
            <input
              type="radio"
              name="campaign-loyalty-benefit"
              class="mt-0.5 h-4 w-4 shrink-0 accent-[var(--color-primary)]"
              [checked]="draft().kind === option.kind"
              (change)="setKind(option.kind)"
            />
            <span class="flex flex-col">
              <span class="font-medium text-text-primary">{{ option.label }}</span>
              <span class="text-xs text-text-secondary">{{ option.hint }}</span>
            </span>
          </label>
        }
      </fieldset>

      @switch (draft().kind) {
        @case ('double_stamp') {
          <app-input
            label="Hasta cuándo suma doble"
            type="datetime-local"
            helperText="Empieza cuando sale la campaña y dura hasta 7 días. Cuenta la hora en que se paga la compra."
            [ngModel]="ends()"
            (ngModelChange)="patch({ ends: $event ?? '' })"
          ></app-input>
        }
        @case ('early_reward') {
          <p class="flex items-start gap-2 rounded-xl bg-warning/10 p-3 text-sm text-text-primary" data-testid="campaign-loyalty-reset">
            <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0"></app-icon>
            <span>La tarjeta de cada persona vuelve a 0 sellos apenas recibe el premio. No se puede deshacer.</span>
          </p>
        }
        @case ('coupon') {
          @if (coupons().length) {
            <label class="flex flex-col gap-1 text-sm font-medium text-text-primary">
              Cupón
              <select
                class="min-h-11 rounded-xl border border-border bg-surface px-3 text-sm font-normal"
                data-testid="campaign-loyalty-coupon"
                [ngModel]="draft().coupon_id"
                (ngModelChange)="patch({ coupon_id: $event })"
              >
                <option [ngValue]="null">Escoge un cupón</option>
                @for (coupon of coupons(); track coupon.id) {
                  <option [ngValue]="coupon.id">{{ coupon.code }} · {{ coupon.name }}</option>
                }
              </select>
            </label>
          } @else {
            <p class="text-sm text-text-secondary">
              No hay cupones activos que puedas usar. Crea uno en Marketing → Cupones y vuelve.
            </p>
          }
        }
      }

      <div class="flex flex-col gap-1">
        <app-textarea
          label="Mensaje"
          [rows]="2"
          [ngModel]="message()"
          (ngModelChange)="setMessage($event)"
        ></app-textarea>
        <span class="text-xs text-text-secondary">{{ message().length }} / {{ max }} caracteres, sin enlaces</span>
      </div>

      @if (problem(); as text) {
        <p class="text-sm text-error" role="alert" data-testid="campaign-loyalty-problem">{{ text }}</p>
      }

      <p class="flex items-start gap-2 rounded-xl bg-info/10 p-3 text-sm text-text-primary">
        <app-icon name="info" [size]="16" class="mt-0.5 shrink-0"></app-icon>
        <span>
          Llega como beneficio de la tarjeta. En Android puede sonar un aviso; en iPhone no suena: la persona lo ve al abrir
          su tarjeta. La publicidad general sale por WhatsApp, SMS o correo, solo a quien no se dio de baja.
        </span>
      </p>
    </div>
  `,
})
export class CampaignLoyaltyFieldComponent {
  private readonly api = inject(CrmSegmentsService);
  private readonly auth = inject(AuthFacade);

  readonly draft = model.required<LoyaltyDraft>();
  readonly context = input.required<LoyaltySendContext>();
  readonly segments = input<CrmSegment[]>([]);
  readonly segmentIds = model<number[]>([]);
  /** The audience had no segment yet and now it does. */
  readonly segmentCreated = output<CrmSegment>();

  protected readonly benefits = LOYALTY_BENEFITS;
  protected readonly max = CARD_MESSAGE_MAX;
  protected readonly coupons = computed<readonly CampaignCoupon[]>(() => this.context().coupons);
  protected readonly ends = computed(() => benefitEnds(this.draft(), this.context().sendAt));
  protected readonly message = computed(() => loyaltyMessage(this.draft(), this.context()));
  protected readonly problem = computed(() => loyaltyProblem(this.draft(), this.context()));

  protected readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);
  /** Customers of each audience; `null` while it is not known. */
  private readonly counts = signal<Array<number | null>>(LOYALTY_AUDIENCES.map(() => null));
  private readonly canCreate = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_segments:manage'),
  );
  protected readonly chips = computed(() => {
    const ids = this.segmentIds();
    return LOYALTY_AUDIENCES.map((audience, index) => {
      const saved = segmentOfPreset(this.segments(), audience);
      return {
        index,
        label: audience.label,
        count: this.counts()[index],
        available: !!saved || this.canCreate(),
        selected: !!saved && ids.length === 1 && ids[0] === saved.id,
      };
    });
  });

  constructor() {
    LOYALTY_AUDIENCES.forEach((audience, index) => void this.count(audience, index));
  }

  private async count(audience: (typeof LOYALTY_AUDIENCES)[number], index: number): Promise<void> {
    // Without the figure the audience can still be chosen.
    const preview = await firstValueFrom(
      this.api.previewSegment(audience.filter).pipe(catchError(() => of(null))),
    );
    if (preview) this.counts.update((list) => list.map((value, i) => (i === index ? preview.count : value)));
  }

  /** The audience takes the place of the chosen segments: adding it would reach more people. */
  protected async pick(index: number): Promise<void> {
    const audience = LOYALTY_AUDIENCES[index];
    if (this.saving()) return;
    this.error.set(null);
    const saved = segmentOfPreset(this.segments(), audience);
    if (saved) {
      this.segmentIds.set([saved.id]);
      return;
    }
    this.saving.set(true);
    try {
      const { name, filter } = audience;
      const created = await firstValueFrom(this.api.createSegment({ name, filter }));
      this.segmentCreated.emit(created);
      this.segmentIds.set([created.id]);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }

  protected setKind(kind: LoyaltyBenefitKind): void {
    // Another benefit starts from its own message.
    this.patch({ kind, message: null });
  }

  protected setMessage(value: string): void {
    const message = value ?? '';
    if (message !== this.message()) this.patch({ message });
  }

  protected patch(change: Partial<LoyaltyDraft>): void {
    this.draft.update((draft) => ({ ...draft, ...change }));
  }
}
