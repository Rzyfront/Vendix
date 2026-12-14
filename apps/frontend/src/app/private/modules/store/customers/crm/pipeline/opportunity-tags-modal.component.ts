import { Component, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  ModalComponent,
  SpinnerComponent,
  ToastService,
} from '../../../../../../shared/components';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmService } from '../shared/crm.service';
import { CrmPerson, CrmTag, personName } from '../shared/crm.interface';

/**
 * QUI-1220: toggle the store tags of a card's customer from the board.
 * Starts from the customer's current tags (`memberships`) and saves the full
 * set with `setTags`.
 */
@Component({
  selector: 'app-crm-opportunity-tags-modal',
  standalone: true,
  imports: [ButtonComponent, ModalComponent, SpinnerComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [canClose]="canClose"
      title="Etiquetas"
      [subtitle]="subtitle()"
      size="md"
    >
      @if (loading()) {
        <div class="flex justify-center py-6"><app-spinner></app-spinner></div>
      } @else if (loadFailed()) {
        <div class="flex flex-col items-start gap-3" data-testid="tags-load-error">
          <p class="text-sm text-[var(--color-text-secondary)]">No pudimos cargar las etiquetas del cliente.</p>
          <app-button variant="outline" size="sm" (clicked)="retry()">Reintentar</app-button>
        </div>
      } @else if (!catalog().length) {
        <p class="text-sm text-[var(--color-text-muted)]">La tienda aún no tiene etiquetas creadas.</p>
      } @else {
        <div class="flex flex-wrap gap-2" role="group" aria-label="Etiquetas del cliente">
          @for (tag of catalog(); track tag.id) {
            <button
              type="button"
              class="inline-flex min-h-11 items-center rounded-full border px-3 text-xs font-medium"
              [class]="isSelected(tag.id) ? 'border-primary/40 bg-primary/15 text-primary-on-tint' : 'border-[var(--color-border)]'"
              [attr.aria-pressed]="isSelected(tag.id)"
              (click)="toggle(tag.id)"
            >
              {{ tag.name }}
            </button>
          }
        </div>
      }
      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="outline" size="md" [disabled]="saving()" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <app-button variant="primary" size="md" [disabled]="!canSave()" [loading]="saving()" (clicked)="save()">Guardar</app-button>
      </div>
    </app-modal>
  `,
})
export class OpportunityTagsModalComponent {
  private readonly crm = inject(CrmService);
  private readonly toast = inject(ToastService);

  readonly isOpen = model(false);
  readonly customer = input<CrmPerson | null>(null);
  readonly saved = output<void>();

  protected readonly catalog = signal<CrmTag[]>([]);
  protected readonly selected = signal<number[]>([]);
  protected readonly loading = signal(false);
  protected readonly saving = signal(false);
  /** Set when the current customer's tags could not be read: saving would overwrite them blindly. */
  protected readonly loadFailed = signal(false);
  /** Customer whose tags are on screen; save only ever writes that customer. */
  private readonly loadedFor = signal<number | null>(null);
  private request = 0;
  protected readonly canSave = computed(
    () =>
      !this.loading() &&
      !this.loadFailed() &&
      this.loadedFor() !== null &&
      this.loadedFor() === this.customer()?.id,
  );
  protected readonly canClose = () => !this.saving();
  protected readonly subtitle = computed(() => personName(this.customer()));

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      const customer = this.customer();
      untracked(() => void this.load(customer));
    });
  }

  protected isSelected(id: number): boolean {
    return this.selected().includes(id);
  }

  protected toggle(id: number): void {
    this.selected.update((ids) => (ids.includes(id) ? ids.filter((row) => row !== id) : [...ids, id]));
  }

  protected retry(): void {
    void this.load(this.customer());
  }

  /** Every opening starts clean and only the latest request may fill the modal. */
  private async load(customer: CrmPerson | null): Promise<void> {
    const request = ++this.request;
    this.selected.set([]);
    this.catalog.set([]);
    this.loadedFor.set(null);
    this.loadFailed.set(false);
    if (!customer) return;
    this.loading.set(true);
    try {
      const [tags, memberships] = await Promise.all([
        firstValueFrom(this.crm.tags()),
        firstValueFrom(this.crm.memberships([customer.id])),
      ]);
      if (request !== this.request) return;
      this.catalog.set(tags);
      this.selected.set(
        (memberships.find((row) => row.customer_id === customer.id)?.tags ?? []).map((tag) => tag.id),
      );
      this.loadedFor.set(customer.id);
    } catch (error) {
      if (request !== this.request) return;
      this.loadFailed.set(true);
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }

  async save(): Promise<void> {
    const customer = this.customer();
    if (!customer || this.saving() || !this.canSave()) return;
    this.saving.set(true);
    try {
      await firstValueFrom(this.crm.setTags(customer.id, this.selected()));
      this.toast.success('Etiquetas actualizadas');
      this.saved.emit();
      this.isOpen.set(false);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }
}
