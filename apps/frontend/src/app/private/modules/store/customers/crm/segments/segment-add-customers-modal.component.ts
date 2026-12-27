import { Component, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  InputsearchComponent,
  ModalComponent,
  SpinnerComponent,
  ToastService,
} from '../../../../../../shared/components';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { customerContactLabel } from '../../../../../../shared/utils/customer-display-name.util';
import { CustomersService } from '../../services/customers.service';
import { Customer } from '../../models/customer.model';
import { CrmService } from '../shared/crm.service';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CrmSegment } from '../shared/crm-segments.interface';

const PAGE_SIZE = 20;
/** `POST /segments/:id/members` accepts at most this many ids per call. */
const ADD_CHUNK = 500;

/** `Ana Díaz` / `Acme S.A.S.` / teléfono o correo si no tiene nombre. */
export function customerLabel(customer: Pick<Customer, 'first_name' | 'last_name' | 'legal_name' | 'person_type' | 'phone' | 'email'>): string {
  const legal = (customer.legal_name ?? '').trim();
  if (customer.person_type === 'JURIDICA' && legal) return legal;
  const natural = `${customer.first_name ?? ''} ${customer.last_name ?? ''}`.trim();
  return natural || legal || customerContactLabel(customer);
}

interface AddCustomerRow {
  id: number;
  name: string;
  detail: string;
  member: boolean;
  checked: boolean;
}

/**
 * Search the store customers and add several to a manual segment at once
 * (QUI-1289). The selection survives new searches; customers already in the
 * segment show «Ya está» and cannot be picked again.
 */
@Component({
  selector: 'app-crm-segment-add-customers-modal',
  standalone: true,
  imports: [BadgeComponent, ButtonComponent, IconComponent, InputsearchComponent, ModalComponent, SpinnerComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Agregar clientes"
      [subtitle]="'Busca y marca los clientes que quieres sumar a «' + (segment()?.name ?? '') + '».'"
      size="lg"
      [fullScreenOnMobile]="true"
    >
      @if (isOpen()) {
        <div class="flex flex-col gap-3">
          <app-inputsearch
            placeholder="Nombre, documento, correo o teléfono"
            ariaLabel="Buscar clientes por nombre, documento, correo o teléfono"
            [debounceTime]="300"
            (searchChange)="onSearch($event)"
          ></app-inputsearch>

          @if (error()) {
            <p class="text-sm text-error" role="alert">{{ error() }}</p>
          } @else if (loading() && !rows().length) {
            <div class="flex justify-center py-8"><app-spinner></app-spinner></div>
          } @else if (!rows().length) {
            <p class="py-6 text-center text-sm text-text-secondary">
              {{ term() ? 'Ningún cliente coincide con la búsqueda.' : 'Tu tienda aún no tiene clientes.' }}
            </p>
          } @else {
            <ul
              class="flex flex-col divide-y divide-border transition-opacity"
              [class.opacity-50]="loading()"
              [class.pointer-events-none]="loading()"
              [attr.aria-busy]="loading()"
              role="list"
              aria-label="Resultados de la búsqueda"
            >
              @for (row of rows(); track row.id) {
                <li>
                  <label
                    class="flex min-h-11 items-center gap-3 py-2 text-sm"
                    [class.cursor-pointer]="!row.member"
                    [attr.data-testid]="'add-customer-' + row.id"
                  >
                    <input
                      type="checkbox"
                      class="h-5 w-5 shrink-0 accent-[var(--color-primary)]"
                      [checked]="row.checked"
                      [disabled]="row.member"
                      (change)="toggle(row)"
                    />
                    <span class="min-w-0 flex-1">
                      <span class="block truncate font-medium text-text-primary">{{ row.name }}</span>
                      <span class="block truncate text-xs text-text-secondary">{{ row.detail }}</span>
                    </span>
                    @if (row.member) {
                      <app-badge variant="neutral" size="xs">Ya está</app-badge>
                    }
                  </label>
                </li>
              }
            </ul>
            @if (page() < totalPages()) {
              <div class="flex justify-center">
                <app-button variant="outline" size="sm" [loading]="loading()" (clicked)="load(false)">
                  Ver más
                </app-button>
              </div>
            }
          }
        </div>
      }

      <div slot="footer" class="flex flex-wrap items-center justify-between gap-2">
        <p class="text-sm text-text-secondary" aria-live="polite">
          <strong class="text-text-primary">{{ selectedCount() }}</strong>
          {{ selectedCount() === 1 ? 'seleccionado' : 'seleccionados' }}
          @if (selectedCount()) {
            <button type="button" class="ml-2 text-xs font-medium text-primary underline" (click)="clear()">
              Quitar selección
            </button>
          }
        </p>
        <div class="flex gap-2">
          <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cancelar</app-button>
          <app-button
            variant="primary"
            size="md"
            [disabled]="!selectedCount()"
            [loading]="saving()"
            (clicked)="submit()"
          >
            <app-icon name="user-plus" [size]="16" slot="icon"></app-icon>
            Agregar ({{ selectedCount() }})
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class SegmentAddCustomersModalComponent {
  private readonly customersApi = inject(CustomersService);
  private readonly crmApi = inject(CrmService);
  private readonly segmentsApi = inject(CrmSegmentsService);
  private readonly toast = inject(ToastService);

  readonly isOpen = model(false);
  readonly segment = input<CrmSegment | null>(null);
  /** Customers were added; carries how many. */
  readonly added = output<number>();

  protected readonly term = signal('');
  protected readonly results = signal<Customer[]>([]);
  protected readonly page = signal(1);
  protected readonly totalPages = signal(1);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly saving = signal(false);
  /** Customers known to be in the segment already. */
  private readonly memberIds = signal<ReadonlySet<number>>(new Set());
  /** Picked customers, kept across searches. */
  private readonly selected = signal<ReadonlySet<number>>(new Set());
  private request = 0;

  protected readonly selectedCount = computed(() => this.selected().size);
  protected readonly rows = computed<AddCustomerRow[]>(() => {
    const members = this.memberIds();
    const selected = this.selected();
    return this.results().map((customer) => {
      const member = members.has(customer.id);
      return {
        id: customer.id,
        name: customerLabel(customer),
        detail:
          [customer.document_number, customer.email, customer.phone].filter(Boolean).join(' · ') ||
          'Sin documento ni contacto',
        member,
        checked: member || selected.has(customer.id),
      };
    });
  });

  constructor() {
    effect(() => {
      if (!this.isOpen() || !this.segment()) return;
      untracked(() => {
        this.term.set('');
        this.selected.set(new Set());
        this.memberIds.set(new Set());
        void this.load(true);
      });
    });
  }

  onSearch(term: string): void {
    this.term.set((term ?? '').trim());
    void this.load(true);
  }

  async load(reset: boolean): Promise<void> {
    const segment = this.segment();
    if (!segment) return;
    const request = ++this.request;
    this.loading.set(true);
    this.error.set(null);
    try {
      const page = reset ? 1 : this.page() + 1;
      const term = this.term();
      const response = await firstValueFrom(
        this.customersApi.getCustomers(page, PAGE_SIZE, term ? { search: term } : undefined),
      );
      if (request !== this.request) return;
      const customers = response?.data ?? [];
      await this.markMembers(segment.id, customers.map((customer) => customer.id));
      if (request !== this.request) return;
      this.results.update((rows) => (reset ? customers : [...rows, ...customers]));
      this.page.set(response?.meta?.page ?? page);
      this.totalPages.set(response?.meta?.totalPages ?? 1);
    } catch (error) {
      if (request === this.request) this.error.set(parseApiError(error).userMessage);
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }

  toggle(row: AddCustomerRow): void {
    if (row.member) return;
    const next = new Set(this.selected());
    if (next.has(row.id)) next.delete(row.id);
    else next.add(row.id);
    this.selected.set(next);
  }

  clear(): void {
    this.selected.set(new Set());
  }

  async submit(): Promise<void> {
    const segment = this.segment();
    const ids = [...this.selected()];
    if (!segment || !ids.length || this.saving()) return;
    this.saving.set(true);
    try {
      let added = 0;
      let already = 0;
      let missing = 0;
      for (let start = 0; start < ids.length; start += ADD_CHUNK) {
        const result = await firstValueFrom(
          this.segmentsApi.addSegmentMembers(segment.id, ids.slice(start, start + ADD_CHUNK)),
        );
        added += result.added;
        already += result.already;
        missing += result.not_found?.length ?? 0;
      }
      let message = `Se agregaron ${added} ${added === 1 ? 'cliente' : 'clientes'}`;
      if (already) message += ` · ${already} ya estaban`;
      if (missing) message += ` · ${missing} no se ${missing === 1 ? 'pudo' : 'pudieron'} agregar`;
      this.toast.success(message);
      this.selected.set(new Set());
      this.added.emit(added);
      this.isOpen.set(false);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }

  /**
   * Marks which of these customers are already in the segment. If the lookup
   * fails the list still shows; the server skips repeated customers anyway.
   */
  private async markMembers(segmentId: number, customerIds: number[]): Promise<void> {
    if (!customerIds.length) return;
    try {
      const memberships = await firstValueFrom(this.crmApi.memberships(customerIds));
      const inSegment = memberships
        .filter((row) => row.segments.some((membership) => membership.id === segmentId))
        .map((row) => row.customer_id);
      if (!inSegment.length) return;
      this.memberIds.update((ids) => new Set([...ids, ...inSegment]));
      // A picked customer that turns out to be a member is no longer pending.
      this.selected.update((ids) => {
        if (!inSegment.some((id) => ids.has(id))) return ids;
        const next = new Set(ids);
        inSegment.forEach((id) => next.delete(id));
        return next;
      });
    } catch {
      // Best effort: «Ya está» is a hint; addMany never duplicates.
    }
  }
}
