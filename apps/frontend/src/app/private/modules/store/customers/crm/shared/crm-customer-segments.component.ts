import { Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  SelectorComponent,
  SpinnerComponent,
  ToastService,
  type SelectorOption,
} from '../../../../../../shared/components';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmService } from './crm.service';
import { CrmSegmentsService } from './crm-segments.service';
import { CrmSegment } from './crm-segments.interface';
import {
  CrmSegmentMembership,
  CrmSegmentOrigin,
  CustomerCrmMemberships,
} from './crm.interface';

const SEGMENT_CHIP =
  'inline-flex h-8 max-w-full items-center gap-1 rounded-full border px-3 text-xs font-semibold border-primary/25 bg-primary/10 text-primary-on-tint';

/**
 * QUI-1135: the segments of one customer, managed from where the seller works
 * (an opportunity of the pipeline). Same rules as the customer profile: a
 * segment can be added by hand; only the manual membership can be removed (a
 * match by rules stays). Every change carries `origin`, so the customer
 * history shows it was made from the pipeline.
 */
@Component({
  selector: 'app-crm-customer-segments',
  standalone: true,
  imports: [FormsModule, ButtonComponent, IconComponent, SelectorComponent, SpinnerComponent],
  template: `
    @if (loading() && !memberships()) {
      <div class="flex justify-center py-4"><app-spinner size="sm"></app-spinner></div>
    } @else {
      <div class="flex flex-wrap gap-2" data-testid="customer-segments">
        @for (segment of memberships()?.segments ?? []; track segment.id) {
          <span [class]="chip" [attr.title]="viaLabel(segment)">
            <app-icon [name]="segment.via === 'manual' ? 'users' : 'sparkles'" [size]="12"></app-icon>
            <span class="truncate">{{ segment.name }}</span>
            @if (editable() && segment.via === 'manual') {
              <button
                type="button"
                class="ml-0.5 inline-flex h-5 w-5 items-center justify-center rounded-full hover:bg-primary/15"
                [attr.aria-label]="'Quitar del segmento ' + segment.name"
                [disabled]="saving()"
                (click)="remove(segment.id)"
              >
                <app-icon name="x" [size]="12"></app-icon>
              </button>
            }
          </span>
        } @empty {
          <p class="text-sm text-[var(--color-text-muted)]">No está en ningún segmento.</p>
        }
      </div>
      @if (editable()) {
        <div class="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
          <app-selector
            class="flex-1"
            label="Agregar a segmento"
            placeholder="Elige un segmento"
            [options]="options()"
            [disabled]="saving() || !options().length"
            [ngModel]="pick() ?? ''"
            (ngModelChange)="pick.set($event ? +$event : null)"
          ></app-selector>
          <app-button
            variant="outline"
            size="md"
            [disabled]="!pick()"
            [loading]="saving()"
            (clicked)="add()"
          >
            Agregar
          </app-button>
        </div>
      }
    }
  `,
})
export class CrmCustomerSegmentsComponent {
  private readonly crm = inject(CrmService);
  private readonly segmentsApi = inject(CrmSegmentsService);
  private readonly toast = inject(ToastService);

  readonly customerId = input.required<number>();
  /** Where the change is made from; shown in the customer history. */
  readonly origin = input<CrmSegmentOrigin | undefined>(undefined);
  /** Whether the person may add or remove (store:customers:update). */
  readonly editable = input(true);
  /** Emits the new memberships after every change. */
  readonly changed = output<CustomerCrmMemberships>();

  protected readonly chip = SEGMENT_CHIP;
  protected readonly memberships = signal<CustomerCrmMemberships | null>(null);
  protected readonly catalog = signal<CrmSegment[]>([]);
  protected readonly loading = signal(false);
  protected readonly saving = signal(false);
  protected readonly pick = signal<number | null>(null);

  /** Segments the customer is not in yet; adding to a rule segment pins them by hand too. */
  protected readonly options = computed<SelectorOption[]>(() => {
    const current = new Set((this.memberships()?.segments ?? []).map((segment) => segment.id));
    return this.catalog()
      .filter((segment) => !current.has(segment.id))
      .map((segment) => ({
        value: segment.id,
        label: segment.is_dynamic ? segment.name : `${segment.name} (manual)`,
      }));
  });

  constructor() {
    effect(() => {
      const customerId = this.customerId();
      untracked(() => void this.load(customerId));
    });
  }

  protected viaLabel(segment: CrmSegmentMembership): string {
    if (segment.via === 'manual') return 'Agregado a mano';
    if (segment.via === 'rule') return 'Cumple las reglas del segmento';
    return 'Cumple las reglas y fue agregado a mano';
  }

  async add(): Promise<void> {
    const segmentId = this.pick();
    if (!segmentId || this.saving()) return;
    this.saving.set(true);
    try {
      const row = await firstValueFrom(
        this.crm.addToSegment(this.customerId(), segmentId, this.origin()),
      );
      this.memberships.set(row);
      this.pick.set(null);
      this.changed.emit(row);
      this.toast.success('Cliente agregado al segmento');
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }

  async remove(segmentId: number): Promise<void> {
    if (this.saving()) return;
    this.saving.set(true);
    try {
      const row = await firstValueFrom(
        this.crm.removeFromSegment(this.customerId(), segmentId, this.origin()),
      );
      this.memberships.set(row);
      this.changed.emit(row);
      this.toast.success('Cliente quitado del segmento');
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }

  private async load(customerId: number): Promise<void> {
    this.loading.set(true);
    this.memberships.set(null);
    this.pick.set(null);
    try {
      const [memberships, catalog] = await Promise.all([
        firstValueFrom(this.crm.customerSegments(customerId)),
        firstValueFrom(this.segmentsApi.segments()).catch(() => [] as CrmSegment[]),
      ]);
      if (customerId !== this.customerId()) return;
      this.memberships.set(memberships);
      this.catalog.set(catalog);
    } catch (error) {
      if (customerId === this.customerId()) {
        this.toast.error(parseApiError(error).userMessage);
      }
    } finally {
      if (customerId === this.customerId()) this.loading.set(false);
    }
  }
}
