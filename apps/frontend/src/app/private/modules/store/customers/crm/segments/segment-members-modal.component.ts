import { Component, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type * as XLSX from 'xlsx';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  SpinnerComponent,
  ToastService,
} from '../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { injectImportEntry } from '../../../../../../shared/services/import-entry';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ImportButtonComponent } from '../../../settings/imports/components/import-button/import-button.component';
import { ImportModuleNoticeComponent } from '../../../settings/imports/components/import-module-notice/import-module-notice.component';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import {
  CrmSegment,
  SegmentCustomer,
  SegmentMembersImportResult,
} from '../shared/crm-segments.interface';
import { IMPORT_IDENTIFIERS_MAX, identifiersFromRows, rowsFromText } from './segment-members.utils';
import { SegmentAddCustomersModalComponent } from './segment-add-customers-modal.component';

const PAGE_SIZE = 25;

/**
 * Customers of a segment. On a manual segment the owner removes customers,
 * picks several from a search (QUI-1289) or imports a file (emails, document
 * numbers or phones) to add them in bulk.
 */
@Component({
  selector: 'app-crm-segment-members-modal',
  standalone: true,
  imports: [
    ButtonComponent,
    CurrencyPipe,
    IconComponent,
    ImportButtonComponent,
    ImportModuleNoticeComponent,
    ModalComponent,
    SegmentAddCustomersModalComponent,
    SpinnerComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="segment()?.name ?? 'Clientes del segmento'"
      [subtitle]="
        segment()?.is_dynamic
          ? 'Clientes que cumplen las reglas o se agregaron a mano.'
          : 'Segmento manual: agrega y quita clientes a mano.'
      "
      size="lg"
      [fullScreenOnMobile]="true"
    >
      @if (isOpen()) {
        <div class="flex flex-col gap-4">
          @if (canAddByHand()) {
            <app-import-module-notice
              target="crm_segment_members"
              [canImport]="importEntry.visible()"
              (launch)="openImporter()"
            />
            <div class="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border p-3">
              <div class="min-w-0">
                <p class="text-sm font-medium text-text-primary">Buscar y elegir clientes</p>
                <p class="text-xs text-text-secondary">Busca por nombre, documento, correo o teléfono y marca varios.</p>
              </div>
              <app-button variant="primary" size="sm" (clicked)="addOpen.set(true)">
                <app-icon name="user-plus" [size]="14" slot="icon"></app-icon>
                Agregar clientes
              </app-button>
            </div>
            <div class="flex flex-col gap-2 rounded-2xl border border-border p-3">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="min-w-0">
                  <p class="text-sm font-medium text-text-primary">Importar clientes desde un archivo</p>
                  <p class="text-xs text-text-secondary">
                    Excel (.xlsx) o CSV con correos, números de documento o celulares de tus clientes.
                  </p>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  @if (importEntry.visible()) {
                    <app-import-button (launch)="openImporter()" />
                  }
                  <app-button variant="outline" size="sm" [loading]="importing()" (clicked)="fileInput.click()">
                    <app-icon name="file-spreadsheet" [size]="14" slot="icon"></app-icon>
                    Carga con plantilla
                  </app-button>
                </div>
                <input
                  #fileInput
                  type="file"
                  class="hidden"
                  accept=".xlsx,.xls,.csv,.txt"
                  (change)="onFile($event)"
                />
              </div>
              @if (importResult(); as result) {
                <p class="text-sm text-text-primary" aria-live="polite">
                  Se agregaron <strong>{{ result.added }}</strong>
                  {{ result.added === 1 ? 'cliente' : 'clientes' }}
                  @if (result.already) {
                    · {{ result.already }} ya estaban
                  }
                  @if (result.not_found.length) {
                    · {{ result.not_found.length }} sin cliente en tu tienda
                  }
                </p>
                @if (result.not_found.length) {
                  <p class="text-xs text-text-secondary">
                    No encontrados: {{ result.not_found.slice(0, 10).join(', ') }}
                    @if (result.not_found.length > 10) {
                      y {{ result.not_found.length - 10 }} más
                    }
                  </p>
                }
              }
            </div>
          }

          @if (canManage() && segment()?.is_dynamic) {
            <p class="text-xs text-text-secondary" data-testid="dynamic-add-note">
              Este segmento se arma solo con sus reglas, por eso aquí no se eligen clientes a mano. Para elegirlos
              uno a uno, crea un segmento manual.
            </p>
          }

          @if (error()) {
            <p class="text-sm text-error">{{ error() }}</p>
          } @else if (loading() && !customers().length) {
            <div class="flex justify-center py-8"><app-spinner></app-spinner></div>
          } @else if (!customers().length) {
            <p class="py-6 text-center text-sm text-text-secondary">
              @if (canAddByHand()) {
                Este segmento aún no tiene clientes. Agrégalos con «Agregar clientes», desde la lista de
                clientes («Agregar a segmento»), desde su ficha, importando un archivo o pidiéndoselo a Vex.
              } @else {
                Este segmento aún no tiene clientes. Agrégalos desde la lista de clientes («Agregar a
                segmento»), desde su ficha, importando un archivo o pidiéndoselo a Vex.
              }
            </p>
          } @else {
            <p class="text-sm text-text-secondary">
              <strong class="text-text-primary">{{ total() }}</strong>
              {{ total() === 1 ? 'cliente' : 'clientes' }}
            </p>
            <ul class="flex flex-col divide-y divide-border" role="list">
              @for (customer of customers(); track customer.id) {
                <li class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2 text-sm">
                  <div class="min-w-0">
                    <p class="font-medium text-text-primary">{{ customer.first_name }} {{ customer.last_name }}</p>
                    <p class="text-xs text-text-secondary">
                      {{ customer.email || customer.phone || 'Sin contacto' }} · {{ customer.orders_count }} compras ·
                      {{ +customer.total_spent | currency }}
                    </p>
                  </div>
                  @if (canManage() && !segment()!.is_dynamic) {
                    <app-button
                      variant="ghost"
                      size="sm"
                      [loading]="removing() === customer.id"
                      (clicked)="remove(customer)"
                    >
                      <app-icon name="user-minus" [size]="14" slot="icon"></app-icon>
                      Quitar
                    </app-button>
                  }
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

      <div slot="footer" class="flex justify-end">
        <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cerrar</app-button>
      </div>
    </app-modal>

    <!-- After the members modal in the DOM: the later sibling modal stacks on top. -->
    <app-crm-segment-add-customers-modal
      [isOpen]="addOpen()"
      (isOpenChange)="addOpen.set($event)"
      [segment]="segment()"
      (added)="onAdded($event)"
    ></app-crm-segment-add-customers-modal>
  `,
})
export class SegmentMembersModalComponent {
  private readonly api = inject(CrmSegmentsService);
  private readonly toast = inject(ToastService);
  /** «Importar» (importador); el archivo de siempre es «Carga con plantilla» (D4, D11). */
  protected readonly importEntry = injectImportEntry('crm_segment_members');

  readonly isOpen = model(false);
  readonly segment = input<CrmSegment | null>(null);
  readonly canManage = input(false);
  /** The member count changed (the list refreshes its counts). */
  readonly changed = output<void>();

  protected readonly customers = signal<SegmentCustomer[]>([]);
  protected readonly total = signal(0);
  protected readonly page = signal(1);
  protected readonly totalPages = signal(1);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly removing = signal<number | null>(null);
  protected readonly importing = signal(false);
  protected readonly importResult = signal<SegmentMembersImportResult | null>(null);
  protected readonly addOpen = signal(false);
  /** Picking customers by hand only applies to manual segments (`is_dynamic: false`). */
  protected readonly canAddByHand = computed(() => {
    const segment = this.segment();
    return this.canManage() && !!segment && !segment.is_dynamic;
  });
  private request = 0;

  constructor() {
    effect(() => {
      if (!this.isOpen() || !this.segment()) return;
      untracked(() => {
        this.importResult.set(null);
        void this.load(true);
      });
    });
  }

  async load(reset: boolean): Promise<void> {
    const segment = this.segment();
    if (!segment) return;
    const request = ++this.request;
    this.loading.set(true);
    this.error.set(null);
    try {
      const page = reset ? 1 : this.page() + 1;
      const result = await firstValueFrom(
        this.api.segmentCustomers(segment.id, { page, limit: PAGE_SIZE }),
      );
      if (request !== this.request) return;
      this.customers.update((rows) => (reset ? result.data : [...rows, ...result.data]));
      this.total.set(result.total);
      this.page.set(result.page);
      this.totalPages.set(result.totalPages);
    } catch (error) {
      if (request === this.request) this.error.set(parseApiError(error).userMessage);
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }

  /** The importer is another screen: this modal does not stay open over it. */
  protected openImporter(): void {
    this.isOpen.set(false);
    this.importEntry.open();
  }

  async onAdded(added: number): Promise<void> {
    if (added) this.changed.emit();
    await this.load(true);
  }

  async remove(customer: SegmentCustomer): Promise<void> {
    const segment = this.segment();
    if (!segment || this.removing()) return;
    this.removing.set(customer.id);
    try {
      await firstValueFrom(this.api.removeSegmentMembers(segment.id, [customer.id]));
      this.toast.success('Cliente quitado del segmento');
      this.changed.emit();
      await this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.removing.set(null);
    }
  }

  async onFile(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    const segment = this.segment();
    if (!file || !segment || this.importing()) return;
    this.importing.set(true);
    this.importResult.set(null);
    try {
      const identifiers = identifiersFromRows(await this.readRows(file));
      if (!identifiers.length) {
        this.toast.error('El archivo no tiene correos, documentos ni celulares.');
        return;
      }
      if (identifiers.length > IMPORT_IDENTIFIERS_MAX) {
        this.toast.error(`El archivo tiene más de ${IMPORT_IDENTIFIERS_MAX} clientes. Divídelo en partes.`);
        return;
      }
      const result = await firstValueFrom(this.api.importSegmentMembers(segment.id, identifiers));
      this.importResult.set(result);
      if (result.added) this.changed.emit();
      await this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.importing.set(false);
    }
  }

  /** Sheets load `xlsx` on demand (7 MB) only when a spreadsheet is picked. */
  private async readRows(file: File): Promise<unknown[][]> {
    if (/\.(csv|txt)$/i.test(file.name)) return rowsFromText(await file.text());
    const xlsx = await import('xlsx');
    const workbook: XLSX.WorkBook = xlsx.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    return sheet ? (xlsx.utils.sheet_to_json(sheet, { header: 1, raw: false, rawNumbers: true }) as unknown[][]) : [];
  }
}
