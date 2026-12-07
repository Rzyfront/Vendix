import { Component, DestroyRef, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription, forkJoin } from 'rxjs';
import {
  AlertBannerComponent,
  ButtonComponent,
  IconComponent,
  ModalComponent,
} from '../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { extractApiError } from '../../../../../shared/utils/http-error.util';
import { downloadBlob } from '../../../../../shared/utils/download-blob.util';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { isExogenousFormatBlocked } from '../interfaces/exogenous.interface';
import { ExogenousPreviewApiService } from './exogenous-preview-api.service';
import { EXOGENOUS_PREVIEW_TEXTS } from './exogenous-preview.texts';
import {
  ExogenousCellDetail,
  ExogenousCellLine,
  DEFAULT_MINOR_AMOUNT_BASIS,
  ExogenousMinorAmountBasis,
  ExogenousPreview,
  ExogenousPreviewRow,
  ExogenousPreviewScope,
} from './exogenous-preview.interface';

interface FormatOption {
  code: string;
  name: string;
  configured: boolean;
  blocked: boolean;
  /** Solo formatos configurados: cómo se mide su tope de cuantías menores. */
  minor_amount_basis: ExogenousMinorAmountBasis;
}

const MINOR_BASIS_OPTIONS: ExogenousMinorAmountBasis[] = ['total_tercero', 'por_columna'];

/**
 * FF2 · TF2.3 (R1 · RF3.1, RF3.2, RF3.3; R9 · DT-68): vista previa de la
 * exógena con sus validaciones, detalle por celda y exportación a Excel.
 * Sirve a la tienda y a la organización (`scope`). Sin el permiso de vista
 * previa queda en solo lectura: lista los formatos pero no los calcula.
 */
@Component({
  selector: 'app-exogenous-preview',
  standalone: true,
  imports: [AlertBannerComponent, ButtonComponent, IconComponent, ModalComponent],
  template: `
    <section class="bg-[var(--color-surface)] rounded-lg shadow mt-4 p-4" data-testid="exogenous-preview">
      <h2 class="text-lg font-semibold text-text-primary">{{ t.title }}</h2>
      <p class="text-sm text-text-secondary mb-4">{{ t.subtitle }}</p>

      @if (!canPreview()) {
        <app-alert-banner variant="info" data-testid="preview-no-permission">
          {{ t.noPermission }}
        </app-alert-banner>
      }

      <div class="flex flex-col md:flex-row gap-4 md:items-end">
        <div>
          <label class="block text-sm font-medium text-text-primary mb-1" for="exo-preview-year">{{ t.year }}</label>
          <input id="exo-preview-year" type="number" [value]="year()"
            (change)="onYearChange($any($event.target).value)"
            class="block w-32 rounded-md border border-border bg-[var(--color-surface)] text-text-primary sm:text-sm px-3 py-2" />
        </div>
        <div>
          <label class="block text-sm font-medium text-text-primary mb-1" for="exo-preview-format">{{ t.format }}</label>
          <select id="exo-preview-format" [value]="formatCode()"
            (change)="onFormatChange($any($event.target).value)"
            class="block w-72 rounded-md border border-border bg-[var(--color-surface)] text-text-primary sm:text-sm px-3 py-2">
            @for (option of formatOptions(); track option.code) {
              <option [value]="option.code" [disabled]="option.blocked">
                {{ option.code }} - {{ option.name }}{{ option.blocked ? t.blockedSuffix : '' }}
              </option>
            }
          </select>
        </div>
        @if (selectedConfigured()) {
          <app-button variant="primary" [disabled]="!canPreview()" [loading]="loading()"
            (clicked)="loadPreview()" data-testid="preview-load">
            {{ loading() ? t.loading : t.load }}
          </app-button>
          <app-button variant="outline" [disabled]="!canPreview() || !preview()" [loading]="exporting()"
            (clicked)="exportXlsx()" data-testid="preview-export">
            {{ exporting() ? t.exporting : t.export }}
          </app-button>
        } @else if (formatCode() && canWrite()) {
          <app-button variant="secondary" [loading]="creating()" (clicked)="createFromTemplate()"
            data-testid="preview-create">
            {{ creating() ? t.creating : t.createFromTemplate }}
          </app-button>
        }
      </div>

      @if (selectedConfigured()) {
        <fieldset class="mt-4 rounded-md border border-border p-3" data-testid="minor-basis">
          <legend class="px-1 text-sm font-medium text-text-primary">{{ t.minorBasis.legend }}</legend>
          <p class="flex items-start gap-1.5 text-xs text-text-secondary mb-2">
            <app-icon name="info" [size]="14" class="mt-px shrink-0" />
            <span>{{ t.minorBasis.help }}</span>
          </p>
          <div class="flex flex-col md:flex-row gap-3">
            @for (basis of minorBasisOptions; track basis) {
              <label class="flex flex-1 items-start gap-2 rounded-md border border-border p-2 text-sm"
                [class.cursor-pointer]="canWrite() && !savingBasis()"
                [attr.data-testid]="'minor-basis-' + basis">
                <input type="radio" name="exo-minor-basis" class="mt-1" [value]="basis"
                  [checked]="selectedBasis() === basis" [disabled]="!canWrite() || savingBasis()"
                  (change)="onMinorBasisChange(basis)" />
                <span>
                  <span class="font-medium text-text-primary">{{ t.minorBasis.options[basis].label }}</span>
                  @if (basis === defaultBasis) {
                    <span class="ml-1 text-xs text-text-secondary">{{ t.minorBasis.defaultTag }}</span>
                  }
                  <span class="block text-xs text-text-secondary">{{ t.minorBasis.options[basis].description }}</span>
                </span>
              </label>
            }
          </div>
          @if (savingBasis()) {
            <p class="mt-2 text-xs text-text-secondary">{{ t.minorBasis.saving }}</p>
          }
        </fieldset>
      }

      @if (formatOptions().length > 0 && !hasConfigs()) {
        <p class="mt-3 text-sm text-text-secondary">{{ t.noConfigs }}</p>
      }

      @if (errorMessage(); as message) {
        <app-alert-banner variant="danger" class="mt-4 block" data-testid="preview-error">{{ message }}</app-alert-banner>
      }

      @if (preview(); as p) {
        <div class="mt-4 space-y-3">
          <p class="text-xs text-text-secondary">
            {{ p.format.code }} · {{ p.format.name }} · versión {{ p.format.format_version }} · {{ p.format.dian_resolution }}
          </p>

          @if (p.notice) {
            <app-alert-banner variant="warning" [heading]="t.noticeHeading" data-testid="preview-notice">
              {{ p.notice }}
            </app-alert-banner>
          }

          @if (p.validations.blocking.length > 0) {
            <app-alert-banner variant="danger" [heading]="t.blockingHeading + ' (' + p.validations.blocking.length + ')'"
              data-testid="preview-blocking">
              <ul class="list-disc ml-4 space-y-1">
                @for (issue of p.validations.blocking; track $index) {
                  <li>{{ issue.message }} <span class="font-medium">→ {{ issue.fix.label }}</span></li>
                }
              </ul>
            </app-alert-banner>
          }
          @if (p.validations.warnings.length > 0) {
            <app-alert-banner variant="warning" [heading]="t.warningsHeading + ' (' + p.validations.warnings.length + ')'"
              data-testid="preview-warnings">
              <ul class="list-disc ml-4 space-y-1">
                @for (issue of p.validations.warnings; track $index) {
                  <li>{{ issue.message }} <span class="font-medium">→ {{ issue.fix.label }}</span></li>
                }
              </ul>
            </app-alert-banner>
          }

          @if (p.can_generate) {
            <p data-testid="preview-generate-status" class="text-sm font-medium text-[var(--color-success)]">
              {{ t.readyToGenerate }}
            </p>
          } @else if (p.review_clean) {
            <p data-testid="preview-generate-status" class="text-sm font-medium text-text-secondary">
              {{ t.reviewClean }}
            </p>
          } @else {
            <p data-testid="preview-generate-status" class="text-sm font-medium text-[var(--color-error)]">
              {{ p.generate_blocked_reason }}
            </p>
          }

          @if (p.rows.length === 0) {
            <p class="text-sm text-text-secondary">{{ t.emptyRows }}</p>
          } @else {
            <div class="overflow-x-auto border border-border rounded-md">
              <table class="min-w-full text-sm" data-testid="preview-table">
                <thead class="bg-[var(--color-surface-secondary)]">
                  <tr>
                    <th class="px-3 py-2 text-left">{{ t.concept }}</th>
                    <th class="px-3 py-2 text-left">{{ t.thirdParty }}</th>
                    @for (column of p.columns; track column.code) {
                      <th class="px-3 py-2 text-right">{{ column.name }}</th>
                    }
                    <th class="px-3 py-2 text-right">{{ t.total }}</th>
                  </tr>
                </thead>
                <tbody>
                  @for (row of p.rows; track row.concept_code + '-' + row.third_party.nit) {
                    <tr class="border-t border-border">
                      <td class="px-3 py-2" [title]="row.concept_name">{{ row.concept_code }}</td>
                      <td class="px-3 py-2">
                        <div class="font-medium">{{ row.third_party.name }}</div>
                        <div class="text-xs text-text-secondary">{{ partyId(row) }}</div>
                      </td>
                      @for (column of p.columns; track column.code) {
                        <td class="px-3 py-2 text-right">
                          @if (row.cells[column.code]) {
                            <button type="button" class="text-[var(--color-primary)] hover:underline"
                              (click)="openCell(row, column.code)" [attr.data-testid]="'cell-' + row.third_party.nit + '-' + column.code">
                              {{ money(row.cells[column.code]) }}
                            </button>
                          } @else {
                            <span class="text-text-secondary">-</span>
                          }
                        </td>
                      }
                      <td class="px-3 py-2 text-right font-medium">{{ money(row.total) }}</td>
                    </tr>
                  }
                </tbody>
                <tfoot class="bg-[var(--color-surface-secondary)] font-semibold">
                  <tr>
                    <td class="px-3 py-2" colspan="2">{{ t.totals }}</td>
                    @for (column of p.columns; track column.code) {
                      <td class="px-3 py-2 text-right">{{ money(p.totals[column.code] ?? 0) }}</td>
                    }
                    <td class="px-3 py-2 text-right">{{ money(p.grand_total) }}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          }
        </div>
      }

      <app-modal [isOpen]="cellOpen()" (isOpenChange)="cellOpen.set($event)" size="xl" [title]="t.cellTitle"
        [subtitle]="cellSubtitle()">
        @if (cellLoading()) {
          <p class="text-sm text-text-secondary">{{ t.cellLoading }}</p>
        } @else if (cell(); as c) {
          <div class="overflow-x-auto">
            <table class="min-w-full text-sm" data-testid="cell-lines">
              <thead>
                <tr class="text-left">
                  <th class="px-2 py-1">{{ t.lineColumns.date }}</th>
                  @if (c.third_party.is_generic) {
                    <th class="px-2 py-1">{{ t.lineColumns.thirdParty }}</th>
                  }
                  <th class="px-2 py-1">{{ t.lineColumns.origin }}</th>
                  <th class="px-2 py-1">{{ t.lineColumns.document }}</th>
                  <th class="px-2 py-1">{{ t.lineColumns.entry }}</th>
                  <th class="px-2 py-1">{{ t.lineColumns.account }}</th>
                  <th class="px-2 py-1">{{ t.lineColumns.description }}</th>
                  <th class="px-2 py-1 text-right">{{ t.lineColumns.amount }}</th>
                </tr>
              </thead>
              <tbody>
                @for (line of c.lines; track $index) {
                  <tr class="border-t border-border">
                    <td class="px-2 py-1">{{ line.date }}</td>
                    @if (c.third_party.is_generic) {
                      <td class="px-2 py-1">{{ line.third_party_name }} ({{ line.third_party_nit }})</td>
                    }
                    <td class="px-2 py-1">{{ line.origin }}</td>
                    <td class="px-2 py-1">{{ lineDocument(line) }}</td>
                    <td class="px-2 py-1">{{ line.entry_number ?? '-' }}</td>
                    <td class="px-2 py-1">{{ line.account_code ? line.account_code + ' ' + line.account_name : '-' }}</td>
                    <td class="px-2 py-1">{{ line.description ?? '' }}</td>
                    <td class="px-2 py-1 text-right">{{ money(line.amount) }}</td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      </app-modal>
    </section>
  `,
})
export class ExogenousPreviewComponent {
  /** `store` o `organization`: define la API y el permiso que se exige. */
  readonly scope = input<ExogenousPreviewScope>('store');
  /** Solo organización con `fiscal_scope` STORE: tienda a calcular. */
  readonly storeId = input<string | null>(null);
  /** FF3: cambia cuando el configurador guarda; recarga los formatos del año. */
  readonly reloadToken = input(0);

  private readonly api = inject(ExogenousPreviewApiService);
  private readonly auth = inject(AuthFacade);
  private readonly currency = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);

  readonly t = EXOGENOUS_PREVIEW_TEXTS;

  readonly year = signal(new Date().getFullYear());
  readonly formatCode = signal<string>('');
  readonly formatOptions = signal<FormatOption[]>([]);
  readonly preview = signal<ExogenousPreview | null>(null);
  readonly loading = signal(false);
  readonly exporting = signal(false);
  readonly creating = signal(false);
  readonly savingBasis = signal(false);
  readonly minorBasisOptions = MINOR_BASIS_OPTIONS;
  readonly defaultBasis = DEFAULT_MINOR_AMOUNT_BASIS;
  readonly errorMessage = signal<string | null>(null);
  readonly cellOpen = signal(false);
  readonly cellLoading = signal(false);
  readonly cell = signal<ExogenousCellDetail | null>(null);

  readonly canPreview = computed(() => this.auth.hasPermission(`${this.scope()}:exogenous:preview`));
  readonly canWrite = computed(() => this.auth.hasPermission(`${this.scope()}:exogenous:config:write`));
  readonly hasConfigs = computed(() => this.formatOptions().some((o) => o.configured));
  readonly selectedConfigured = computed(
    () => this.formatOptions().find((o) => o.code === this.formatCode())?.configured ?? false,
  );
  /** Valor elegido mientras se guarda; al terminar (bien o mal) manda el guardado. */
  private readonly pendingBasis = signal<ExogenousMinorAmountBasis | null>(null);
  readonly selectedBasis = computed(
    () =>
      this.pendingBasis() ??
      this.formatOptions().find((o) => o.code === this.formatCode())?.minor_amount_basis ??
      DEFAULT_MINOR_AMOUNT_BASIS,
  );
  readonly cellSubtitle = computed(() => {
    const c = this.cell();
    return c ? `${c.concept_code} · ${c.third_party.name} · ${c.column_name}: ${this.money(c.amount)}` : '';
  });

  constructor() {
    // Recarga los formatos del año cuando cambian el alcance, la tienda, el año
    // o el configurador guarda un cambio (FF3).
    effect(() => {
      const scope = this.scope();
      const store_id = this.storeId();
      const year = this.year();
      this.reloadToken();
      untracked(() => this.loadFormats(scope, year, store_id));
    });
  }

  onYearChange(value: string): void {
    const year = Number(value);
    if (!Number.isInteger(year) || year < 2000) return;
    this.preview.set(null);
    this.year.set(year);
  }

  onFormatChange(code: string): void {
    this.formatCode.set(code);
    this.preview.set(null);
    this.errorMessage.set(null);
  }

  private formatsSubscription?: Subscription;

  loadFormats(
    scope: ExogenousPreviewScope = this.scope(),
    year: number = this.year(),
    store_id: string | null = this.storeId(),
  ): void {
    this.preview.set(null);
    // Un cambio de año cancela la consulta anterior: una respuesta vieja no
    // pisa el selector del año nuevo.
    this.formatsSubscription?.unsubscribe();
    this.formatsSubscription = forkJoin({
      templates: this.api.listTemplates(scope, year),
      configs: this.api.listConfigs(scope, year, store_id),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ templates, configs }) => {
          const configured = new Map((configs.data ?? []).map((c) => [c.format_code, c]));
          const options = (templates.data ?? []).map((tpl) => ({
            code: tpl.format_code,
            name: tpl.name,
            configured: configured.has(tpl.format_code),
            blocked: isExogenousFormatBlocked(tpl.format_code),
            minor_amount_basis:
              configured.get(tpl.format_code)?.minor_amount_basis ?? DEFAULT_MINOR_AMOUNT_BASIS,
          }));
          this.formatOptions.set(options);
          const current = options.find((o) => o.code === this.formatCode() && !o.blocked);
          const first = options.find((o) => o.configured && !o.blocked) ?? options.find((o) => !o.blocked);
          this.formatCode.set(current?.code ?? first?.code ?? '');
        },
        error: (err) => this.fail(err, this.t.errors.configs),
      });
  }

  createFromTemplate(): void {
    this.errorMessage.set(null);
    this.creating.set(true);
    this.api
      .createFromTemplate(this.scope(), this.year(), this.formatCode(), this.storeId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.creating.set(false);
          this.loadFormats();
        },
        error: (err) => {
          this.creating.set(false);
          this.fail(err, this.t.errors.create);
        },
      });
  }

  /** EXO-T0: guarda cómo se mide el tope; la vista previa anterior deja de valer. */
  onMinorBasisChange(basis: ExogenousMinorAmountBasis): void {
    const code = this.formatCode();
    if (!this.canWrite() || basis === this.selectedBasis()) return;
    this.errorMessage.set(null);
    this.pendingBasis.set(basis);
    this.savingBasis.set(true);
    this.api
      .updateMinorAmountBasis(this.scope(), this.year(), code, basis, this.storeId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.formatOptions.update((options) =>
            options.map((o) => (o.code === code ? { ...o, minor_amount_basis: basis } : o)),
          );
          this.pendingBasis.set(null);
          this.savingBasis.set(false);
          this.preview.set(null);
        },
        error: (err) => {
          // El radio vuelve al valor guardado.
          this.pendingBasis.set(null);
          this.savingBasis.set(false);
          this.fail(err, this.t.errors.minorBasis);
        },
      });
  }

  loadPreview(): void {
    if (!this.canPreview()) return;
    this.errorMessage.set(null);
    this.loading.set(true);
    this.api
      .preview(this.scope(), this.year(), this.formatCode(), this.storeId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.loading.set(false);
          this.preview.set(res.data ?? null);
        },
        error: (err) => {
          this.loading.set(false);
          this.fail(err, this.t.errors.load);
        },
      });
  }

  openCell(row: ExogenousPreviewRow, column_code: string): void {
    this.cell.set(null);
    this.cellOpen.set(true);
    this.cellLoading.set(true);
    this.api
      .cell(
        this.scope(),
        this.year(),
        this.formatCode(),
        { concept_code: row.concept_code, nit: row.third_party.nit, column_code },
        this.storeId(),
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.cellLoading.set(false);
          this.cell.set(res.data ?? null);
        },
        error: (err) => {
          this.cellLoading.set(false);
          this.cellOpen.set(false);
          this.fail(err, this.t.errors.cell);
        },
      });
  }

  exportXlsx(): void {
    this.exporting.set(true);
    this.api
      .export(this.scope(), this.year(), this.formatCode(), this.storeId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          this.exporting.set(false);
          downloadBlob(blob, `vista-previa-exogena-${this.formatCode()}-${this.year()}.xlsx`);
        },
        error: (err) => {
          this.exporting.set(false);
          this.fail(err, this.t.errors.export);
        },
      });
  }

  lineDocument(line: ExogenousCellLine): string {
    return [line.document_type, line.document].filter(Boolean).join(' ') || '-';
  }

  partyId(row: ExogenousPreviewRow): string {
    const p = row.third_party;
    const id = p.dv ? `${p.nit}-${p.dv}` : p.nit;
    return p.document_type ? `${p.document_type} ${id}` : id;
  }

  money(value: number): string {
    return this.currency.format(Number(value) || 0, 0);
  }

  private fail(err: unknown, fallback: string): void {
    this.errorMessage.set(extractApiError(err).message || fallback);
  }
}
