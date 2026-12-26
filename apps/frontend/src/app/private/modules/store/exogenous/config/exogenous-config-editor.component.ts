import { Component, DestroyRef, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable, Subscription, forkJoin } from 'rxjs';
import {
  AlertBannerComponent,
  ButtonComponent,
  DialogService,
  IconComponent,
  ModalComponent,
  ToastService,
} from '../../../../../shared/components/index';
import { extractApiError } from '../../../../../shared/utils/http-error.util';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { ExogenousPreviewApiService } from '../preview/exogenous-preview-api.service';
import { ExogenousPreviewScope } from '../preview/exogenous-preview.interface';
import { EXOGENOUS_CONFIG_TEXTS } from './exogenous-config.texts';
import {
  EXOGENOUS_MOVEMENTS,
  ExogenousConfigDetail,
  ExogenousCopyResult,
  ExogenousDataSource,
  ExogenousHistoryEntry,
  ExogenousRule,
  ExogenousTemplateConcept,
} from './exogenous-config.interface';
import { panelHour } from '../../../../../shared/utils/panel-reading.util';

interface ConfigFormatOption {
  code: string;
  name: string;
  configured: boolean;
}

/**
 * FF3 (QUI-1110): configurador de la exógena por año. Reglas por formato,
 * concepto y columna con los cinco tipos de movimiento, copiar de otro año,
 * restaurar por defecto (formato o concepto) e historial. Sirve a la tienda y
 * a la organización (`scope`). Sin `exogenous:config:write` queda en solo
 * lectura. Emite `changed` cuando la configuración cambia para que la vista
 * previa recargue sus formatos.
 */
@Component({
  selector: 'app-exogenous-config-editor',
  standalone: true,
  imports: [AlertBannerComponent, ButtonComponent, IconComponent, ModalComponent],
  template: `
    <section class="bg-[var(--color-surface)] rounded-lg shadow mt-4 p-4" data-testid="exogenous-config">
      <h2 class="text-lg font-semibold text-text-primary">{{ t.title }}</h2>
      <p class="text-sm text-text-secondary mb-4">{{ t.subtitle }}</p>

      @if (!canWrite()) {
        <app-alert-banner variant="info" class="mb-3 block" data-testid="config-read-only">{{ t.readOnly }}</app-alert-banner>
      }

      <div class="flex flex-col md:flex-row gap-4 md:items-end md:flex-wrap">
        <div>
          <label class="block text-sm font-medium text-text-primary mb-1" for="exo-config-year">{{ t.year }}</label>
          <input id="exo-config-year" type="number" [value]="year()"
            (change)="onYearChange($any($event.target).value)"
            class="block w-32 rounded-md border border-border bg-[var(--color-surface)] text-text-primary sm:text-sm px-3 py-2" />
        </div>
        @if (formats().length > 0) {
          <div>
            <label class="block text-sm font-medium text-text-primary mb-1" for="exo-config-format">{{ t.format }}</label>
            <select id="exo-config-format"
              (change)="onFormatChange($any($event.target).value)"
              class="block w-72 rounded-md border border-border bg-[var(--color-surface)] text-text-primary sm:text-sm px-3 py-2">
              @for (option of formats(); track option.code) {
                <option [value]="option.code" [selected]="option.code === formatCode()">
                  {{ option.code }} - {{ option.name }}{{ option.configured ? '' : t.notConfiguredSuffix }}
                </option>
              }
            </select>
          </div>
        }
        @if (canWrite() && formatsLoaded() && formats().length > 0) {
          <div class="flex flex-wrap gap-2">
            @if (selectedConfigured()) {
              <app-button variant="outline" [disabled]="busy()" (clicked)="restoreFormat()" data-testid="config-restore-format">
                <app-icon name="rotate-ccw" [size]="16" slot="icon" />
                {{ t.restoreFormat }}
              </app-button>
            } @else if (formatCode()) {
              <app-button variant="secondary" [loading]="busy()" (clicked)="createFromTemplate()" data-testid="config-create">
                {{ t.createFromTemplate }}
              </app-button>
            }
            <app-button variant="outline" [disabled]="busy()" (clicked)="openCopy()" data-testid="config-copy">
              <app-icon name="copy" [size]="16" slot="icon" />
              {{ t.copyFromYear }}
            </app-button>
          </div>
        }
      </div>

      @if (formatsLoaded() && formats().length === 0) {
        <app-alert-banner variant="warning" class="mt-4 block" data-testid="config-no-templates">
          {{ t.noTemplates(year()) }}
        </app-alert-banner>
      }

      @if (errorMessage(); as message) {
        <app-alert-banner variant="danger" class="mt-4 block" data-testid="config-error">{{ message }}</app-alert-banner>
      }

      @if (copyResult(); as r) {
        <app-alert-banner variant="info" class="mt-4 block" [heading]="t.copy.resultTitle" data-testid="config-copy-result">
          <p>{{ t.copy.copied(copiedFormats(r)) }}</p>
          @if (r.skipped_formats.length > 0) {
            <p class="mt-2 font-medium">{{ t.copy.skippedFormats }}</p>
            <ul class="list-disc ml-4">
              @for (f of r.skipped_formats; track f.format_code) {
                <li>{{ f.reason }}</li>
              }
            </ul>
          }
          @if (r.skipped_rules.length > 0) {
            <p class="mt-2 font-medium">{{ t.copy.skippedRules }}</p>
            <ul class="list-disc ml-4">
              @for (s of r.skipped_rules; track $index) {
                <li>{{ s.format_code }} · {{ s.concept_code }}: {{ s.reason }}</li>
              }
            </ul>
          }
        </app-alert-banner>
      }

      @if (formatsLoaded() && formatCode() && !selectedConfigured() && formats().length > 0) {
        <p class="mt-4 text-sm text-text-secondary" data-testid="config-not-configured">{{ t.notConfigured }}</p>
      }

      @if (loadingConfig()) {
        <p class="mt-4 text-sm text-text-secondary">{{ t.loading }}</p>
      } @else if (config(); as c) {
        <p class="mt-4 text-xs text-text-secondary" data-testid="config-template-info">
          {{ t.templateInfo(c.template.name, c.template.format_version, c.template.dian_resolution, c.version) }}
        </p>

        <div class="mt-3 space-y-3">
          @for (concept of c.template.concepts; track concept.concept_code) {
            <div class="rounded-md border border-border p-3" [attr.data-testid]="'concept-' + concept.concept_code">
              <div class="flex flex-col md:flex-row md:items-start md:justify-between gap-2">
                <div>
                  <p class="font-medium text-text-primary">{{ concept.concept_code }} - {{ concept.name }}</p>
                  <p class="text-xs text-text-secondary">
                    {{ t.concept.source }}: {{ sourceOptions(concept).map(sourceLabel).join(' / ') }}
                    @if (isDirty(concept.concept_code)) {
                      <span class="ml-2 font-medium text-[var(--color-warning)]">{{ t.concept.unsaved }}</span>
                    }
                  </p>
                </div>
                @if (canWrite()) {
                  <div class="flex flex-wrap gap-2">
                    <app-button variant="ghost" size="sm" [disabled]="busy()" (clicked)="addRule(concept)"
                      [attr.data-testid]="'add-rule-' + concept.concept_code">
                      <app-icon name="plus" [size]="14" slot="icon" />
                      {{ t.concept.addRule }}
                    </app-button>
                    <app-button variant="ghost" size="sm" [disabled]="busy()" (clicked)="restoreConcept(concept)"
                      [attr.data-testid]="'restore-concept-' + concept.concept_code">
                      <app-icon name="rotate-ccw" [size]="14" slot="icon" />
                      {{ t.concept.restore }}
                    </app-button>
                    @if (isDirty(concept.concept_code)) {
                      <app-button variant="ghost" size="sm" [disabled]="busy()" (clicked)="discard(concept.concept_code)">
                        {{ t.concept.discard }}
                      </app-button>
                      <app-button variant="primary" size="sm" [loading]="savingConcept() === concept.concept_code"
                        [disabled]="busy()" (clicked)="saveConcept(concept.concept_code)"
                        [attr.data-testid]="'save-concept-' + concept.concept_code">
                        <app-icon name="save" [size]="14" slot="icon" />
                        {{ t.concept.save }}
                      </app-button>
                    }
                  </div>
                }
              </div>

              @if (rulesOf(concept.concept_code).length === 0) {
                <p class="mt-2 text-sm text-text-secondary">{{ t.concept.noRules }}</p>
              } @else {
                <div class="mt-2 overflow-x-auto">
                  <table class="min-w-full text-sm">
                    <thead>
                      <tr class="text-left text-xs text-text-secondary">
                        <th class="px-2 py-1">{{ t.ruleColumns.column }}</th>
                        <th class="px-2 py-1">{{ t.ruleColumns.source }}</th>
                        <th class="px-2 py-1">{{ t.ruleColumns.account }}</th>
                        <th class="px-2 py-1">{{ t.ruleColumns.match }}</th>
                        <th class="px-2 py-1">{{ t.ruleColumns.exclude }}</th>
                        <th class="px-2 py-1">{{ t.ruleColumns.movement }}</th>
                        <th class="px-2 py-1">{{ t.ruleColumns.payrollField }}</th>
                        <th class="px-2 py-1"></th>
                      </tr>
                    </thead>
                    <tbody>
                      @for (rule of rulesOf(concept.concept_code); track $index; let i = $index) {
                        <tr class="border-t border-border" [attr.data-testid]="'rule-' + concept.concept_code + '-' + i">
                          <td class="px-2 py-1">
                            <select [disabled]="!canWrite()" [attr.aria-label]="t.ruleColumns.column"
                              (change)="updateRule(concept.concept_code, i, { column_code: $any($event.target).value })"
                              class="rounded-md border border-border bg-[var(--color-surface)] text-text-primary text-sm px-2 py-1">
                              @for (col of c.template.columns; track col.code) {
                                <option [value]="col.code" [selected]="col.code === rule.column_code">{{ col.name }}</option>
                              }
                            </select>
                          </td>
                          <td class="px-2 py-1">
                            <select [disabled]="!canWrite() || sourceOptions(concept).length < 2"
                              [attr.aria-label]="t.ruleColumns.source"
                              (change)="changeSource(concept.concept_code, i, $any($event.target).value)"
                              class="rounded-md border border-border bg-[var(--color-surface)] text-text-primary text-sm px-2 py-1">
                              @for (source of sourceOptions(concept); track source) {
                                <option [value]="source" [selected]="source === rule.source">{{ sourceLabel(source) }}</option>
                              }
                            </select>
                          </td>
                          @if (rule.source === 'ACCOUNTING') {
                            <td class="px-2 py-1">
                              <input type="text" inputmode="numeric" [value]="rule.account_pattern ?? ''" [disabled]="!canWrite()"
                                [attr.aria-label]="t.ruleColumns.account"
                                (input)="updateRule(concept.concept_code, i, { account_pattern: $any($event.target).value.trim() || null })"
                                class="w-28 rounded-md border border-border bg-[var(--color-surface)] text-text-primary text-sm px-2 py-1" />
                            </td>
                            <td class="px-2 py-1">
                              <select [disabled]="!canWrite()" [attr.aria-label]="t.ruleColumns.match"
                                (change)="updateRule(concept.concept_code, i, { match_type: $any($event.target).value })"
                                class="rounded-md border border-border bg-[var(--color-surface)] text-text-primary text-sm px-2 py-1">
                                <option value="PREFIX" [selected]="rule.match_type === 'PREFIX'">{{ t.matchTypes.PREFIX }}</option>
                                <option value="EXACT" [selected]="rule.match_type === 'EXACT'">{{ t.matchTypes.EXACT }}</option>
                              </select>
                            </td>
                            <td class="px-2 py-1 text-center">
                              <input type="checkbox" [checked]="rule.exclude" [disabled]="!canWrite()" [attr.aria-label]="t.ruleColumns.exclude"
                                (change)="updateRule(concept.concept_code, i, { exclude: $any($event.target).checked })" />
                            </td>
                            <td class="px-2 py-1">
                              <select [disabled]="!canWrite()" [attr.aria-label]="t.ruleColumns.movement"
                                (change)="updateRule(concept.concept_code, i, { movement: $any($event.target).value })"
                                class="rounded-md border border-border bg-[var(--color-surface)] text-text-primary text-sm px-2 py-1">
                                @for (m of movements; track m) {
                                  <option [value]="m" [selected]="m === rule.movement">{{ t.movements[m] }}</option>
                                }
                              </select>
                            </td>
                            <td class="px-2 py-1 text-text-secondary">-</td>
                          } @else {
                            <td class="px-2 py-1 text-text-secondary">-</td>
                            <td class="px-2 py-1 text-text-secondary">-</td>
                            <td class="px-2 py-1 text-text-secondary">-</td>
                            <td class="px-2 py-1 text-text-secondary">-</td>
                            <td class="px-2 py-1">
                              <select [disabled]="!canWrite()" [attr.aria-label]="t.ruleColumns.payrollField"
                                (change)="updateRule(concept.concept_code, i, { source_field: $any($event.target).value || null })"
                                class="rounded-md border border-border bg-[var(--color-surface)] text-text-primary text-sm px-2 py-1">
                                <option value="" [selected]="!rule.source_field"></option>
                                @for (field of payrollFieldKeys; track field) {
                                  <option [value]="field" [selected]="field === rule.source_field">{{ t.payrollFields[field] }}</option>
                                }
                              </select>
                            </td>
                          }
                          <td class="px-2 py-1 text-right">
                            @if (canWrite()) {
                              <button type="button" class="text-text-secondary hover:text-[var(--color-error)] p-1"
                                [attr.aria-label]="t.ruleColumns.remove" [title]="t.ruleColumns.remove"
                                (click)="removeRule(concept.concept_code, i)">
                                <app-icon name="trash-2" [size]="16" />
                              </button>
                            }
                          </td>
                        </tr>
                      }
                    </tbody>
                  </table>
                </div>
              }
            </div>
          }
        </div>

        <div class="mt-4" data-testid="config-history">
          <h3 class="flex items-center gap-1.5 text-sm font-semibold text-text-primary">
            <app-icon name="history" [size]="16" />
            {{ t.history.title }}
          </h3>
          @if (history().length === 0) {
            <p class="mt-1 text-sm text-text-secondary">{{ t.history.empty }}</p>
          } @else {
            <ul class="mt-2 divide-y divide-border rounded-md border border-border">
              @for (entry of history(); track $index) {
                <li class="px-3 py-2 text-sm" [attr.data-testid]="'history-' + entry.action">
                  <span class="font-medium text-text-primary">{{ t.history.actions[entry.action] }}</span>
                  <span class="text-text-secondary"> · {{ historyDetail(entry) }}</span>
                  <div class="text-xs text-text-secondary">
                    {{ formatDate(entry.created_at) }} · {{ entry.user_name ?? t.history.unknownUser }}
                  </div>
                </li>
              }
            </ul>
          }
        </div>
      }

      <app-modal [isOpen]="copyOpen()" (isOpenChange)="copyOpen.set($event)" size="md" [title]="t.copy.title">
        <p class="text-sm text-text-secondary">{{ t.copy.help(year()) }}</p>
        <label class="block text-sm font-medium text-text-primary mt-3 mb-1" for="exo-copy-source">{{ t.copy.sourceYear }}</label>
        <input id="exo-copy-source" type="number" [value]="copySourceYear()"
          (input)="copySourceYear.set(+$any($event.target).value)" data-testid="copy-source-year"
          class="block w-32 rounded-md border border-border bg-[var(--color-surface)] text-text-primary sm:text-sm px-3 py-2" />
        <div slot="footer" class="flex justify-end gap-2">
          <app-button variant="outline" (clicked)="copyOpen.set(false)">{{ t.copy.cancel }}</app-button>
          <app-button variant="primary" [loading]="busy()" (clicked)="copyFromYear()" data-testid="copy-confirm">
            {{ busy() ? t.copy.copying : t.copy.confirm }}
          </app-button>
        </div>
      </app-modal>
    </section>
  `,
})
export class ExogenousConfigEditorComponent {
  /** `store` o `organization`: define la API y el permiso que se exige. */
  readonly scope = input<ExogenousPreviewScope>('store');
  /** Solo organización con `fiscal_scope` STORE: tienda a configurar. */
  readonly storeId = input<string | null>(null);
  /** La configuración cambió (crear, copiar, restaurar o guardar). */
  readonly changed = output<void>();

  private readonly api = inject(ExogenousPreviewApiService);
  private readonly auth = inject(AuthFacade);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly t = EXOGENOUS_CONFIG_TEXTS;
  readonly movements = EXOGENOUS_MOVEMENTS;
  readonly payrollFieldKeys = Object.keys(EXOGENOUS_CONFIG_TEXTS.payrollFields);

  readonly year = signal(new Date().getFullYear());
  readonly formatCode = signal('');
  readonly formats = signal<ConfigFormatOption[]>([]);
  readonly formatsLoaded = signal(false);
  readonly config = signal<ExogenousConfigDetail | null>(null);
  readonly loadingConfig = signal(false);
  readonly history = signal<ExogenousHistoryEntry[]>([]);
  /** Reglas en edición por concepto; se parten de las guardadas. */
  readonly drafts = signal<Record<string, ExogenousRule[]>>({});
  readonly dirty = signal<Record<string, boolean>>({});
  readonly savingConcept = signal<string | null>(null);
  readonly busy = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly copyOpen = signal(false);
  readonly copySourceYear = signal(new Date().getFullYear() - 1);
  readonly copyResult = signal<ExogenousCopyResult | null>(null);

  readonly canWrite = computed(() => this.auth.hasPermission(`${this.scope()}:exogenous:config:write`));
  readonly selectedConfigured = computed(
    () => this.formats().find((f) => f.code === this.formatCode())?.configured ?? false,
  );

  private formatsSubscription?: Subscription;
  private configSubscription?: Subscription;

  constructor() {
    effect(() => {
      const scope = this.scope();
      const store_id = this.storeId();
      const year = this.year();
      untracked(() => this.loadFormats(scope, year, store_id));
    });
  }

  onYearChange(value: string): void {
    const year = Number(value);
    if (!Number.isInteger(year) || year < 2000) return;
    this.copyResult.set(null);
    this.copySourceYear.set(year - 1);
    this.year.set(year);
  }

  onFormatChange(code: string): void {
    this.formatCode.set(code);
    this.errorMessage.set(null);
    this.loadConfig();
  }

  loadFormats(
    scope: ExogenousPreviewScope = this.scope(),
    year: number = this.year(),
    store_id: string | null = this.storeId(),
  ): void {
    this.formatsLoaded.set(false);
    this.clearConfig();
    this.formatsSubscription?.unsubscribe();
    this.formatsSubscription = forkJoin({
      templates: this.api.listTemplates(scope, year),
      configs: this.api.listConfigs(scope, year, store_id),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ templates, configs }) => {
          const configured = new Set((configs.data ?? []).map((c) => c.format_code));
          const options = (templates.data ?? []).map((tpl) => ({
            code: tpl.format_code,
            name: tpl.name,
            configured: configured.has(tpl.format_code),
          }));
          this.formats.set(options);
          this.formatsLoaded.set(true);
          const current = options.find((o) => o.code === this.formatCode());
          const first = options.find((o) => o.configured) ?? options[0];
          this.formatCode.set(current?.code ?? first?.code ?? '');
          this.loadConfig();
        },
        error: (err) => {
          this.formats.set([]);
          this.fail(err, this.t.errors.formats);
        },
      });
  }

  /**
   * Reloads the selected format. `keepPendingExcept` keeps the unsaved drafts
   * of every other concept, so saving or restoring one concept does not
   * discard what the user edited in the rest.
   */
  loadConfig(keepPendingExcept: string | null = null): void {
    const pending = keepPendingExcept === null ? {} : this.pendingDrafts(keepPendingExcept);
    this.clearConfig();
    if (!this.selectedConfigured()) return;
    const scope = this.scope();
    const year = this.year();
    const code = this.formatCode();
    const store_id = this.storeId();
    this.loadingConfig.set(true);
    this.configSubscription = forkJoin({
      config: this.api.getConfig(scope, year, code, store_id),
      history: this.api.history(scope, year, code, store_id),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ config, history }) => {
          this.loadingConfig.set(false);
          this.setConfig(config.data ?? null);
          this.restorePending(pending);
          this.history.set(history.data ?? []);
        },
        error: (err) => {
          this.loadingConfig.set(false);
          this.fail(err, this.t.errors.load);
        },
      });
  }

  createFromTemplate(): void {
    this.run(
      this.api.createFromTemplate(this.scope(), this.year(), this.formatCode(), this.storeId()),
      this.t.success.created,
      this.t.errors.create,
      () => this.loadFormats(),
    );
  }

  openCopy(): void {
    this.errorMessage.set(null);
    this.copySourceYear.set(this.year() - 1);
    this.copyOpen.set(true);
  }

  copyFromYear(): void {
    const source = this.copySourceYear();
    if (!Number.isInteger(source) || source === this.year()) {
      this.errorMessage.set(this.t.errors.sourceYear);
      this.copyOpen.set(false);
      return;
    }
    this.copyResult.set(null);
    this.run(
      this.api.copyFromYear(this.scope(), this.year(), source, this.storeId()),
      this.t.success.copied,
      this.t.errors.copy,
      (res) => {
        this.copyOpen.set(false);
        this.copyResult.set((res as { data?: ExogenousCopyResult }).data ?? null);
        this.loadFormats();
      },
      () => this.copyOpen.set(false),
    );
  }

  async restoreFormat(): Promise<void> {
    const code = this.formatCode();
    const confirmed = await this.dialog.confirm({
      title: this.t.restoreFormatConfirm.title,
      message: this.t.restoreFormatConfirm.message(code, this.year()),
      confirmText: this.t.restoreFormatConfirm.confirm,
      cancelText: this.t.cancel,
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    this.run(
      this.api.restoreFormat(this.scope(), this.year(), code, this.storeId()),
      this.t.success.restoredFormat,
      this.t.errors.restore,
      () => this.loadConfig(),
    );
  }

  async restoreConcept(concept: ExogenousTemplateConcept): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: this.t.restoreConceptConfirm.title,
      message: this.t.restoreConceptConfirm.message(`${concept.concept_code} - ${concept.name}`),
      confirmText: this.t.restoreConceptConfirm.confirm,
      cancelText: this.t.cancel,
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    this.run(
      this.api.restoreConcept(this.scope(), this.year(), this.formatCode(), concept.concept_code, this.storeId()),
      this.t.success.restoredConcept,
      this.t.errors.restore,
      () => this.loadConfig(concept.concept_code),
    );
  }

  saveConcept(concept_code: string): void {
    this.savingConcept.set(concept_code);
    this.run(
      this.api.updateConcept(
        this.scope(),
        this.year(),
        this.formatCode(),
        concept_code,
        this.rulesOf(concept_code),
        this.storeId(),
      ),
      this.t.success.saved,
      this.t.errors.save,
      () => {
        this.savingConcept.set(null);
        this.loadConfig(concept_code);
      },
      () => this.savingConcept.set(null),
    );
  }

  rulesOf(concept_code: string): ExogenousRule[] {
    return this.drafts()[concept_code] ?? [];
  }

  isDirty(concept_code: string): boolean {
    return !!this.dirty()[concept_code];
  }

  sourceOptions(concept: ExogenousTemplateConcept): ExogenousDataSource[] {
    return [concept.default_source, concept.alternative_source].filter(
      (s): s is ExogenousDataSource => !!s,
    );
  }

  readonly sourceLabel = (source: ExogenousDataSource): string => this.t.sources[source] ?? source;

  addRule(concept: ExogenousTemplateConcept): void {
    const column = this.config()?.template.columns[0]?.code ?? '';
    const source = concept.default_source;
    this.setRules(concept.concept_code, [
      ...this.rulesOf(concept.concept_code),
      this.blankRule(column, source),
    ]);
  }

  removeRule(concept_code: string, index: number): void {
    this.setRules(
      concept_code,
      this.rulesOf(concept_code).filter((_, i) => i !== index),
    );
  }

  updateRule(concept_code: string, index: number, patch: Partial<ExogenousRule>): void {
    this.setRules(
      concept_code,
      this.rulesOf(concept_code).map((rule, i) => (i === index ? { ...rule, ...patch } : rule)),
    );
  }

  /** Cambiar la fuente limpia los datos de la otra fuente. */
  changeSource(concept_code: string, index: number, source: ExogenousDataSource): void {
    const column = this.rulesOf(concept_code)[index]?.column_code ?? '';
    this.updateRule(concept_code, index, this.blankRule(column, source));
  }

  discard(concept_code: string): void {
    const saved = this.groupRules(this.config())[concept_code] ?? [];
    this.drafts.update((d) => ({ ...d, [concept_code]: saved }));
    this.dirty.update((d) => ({ ...d, [concept_code]: false }));
  }

  copiedFormats(result: ExogenousCopyResult): string {
    return result.copied.map((c) => c.format_code).join(', ') || '-';
  }

  historyDetail(entry: ExogenousHistoryEntry): string {
    const parts = [this.t.history.version(entry.config_version)];
    if (entry.concept_code) parts.push(this.t.history.concept(entry.concept_code));
    if (entry.after?.source_year) parts.push(this.t.history.fromYear(entry.after.source_year));
    if (entry.after?.rules) {
      parts.push(
        this.t.history.rules(
          entry.before?.rules ? entry.before.rules.length : null,
          entry.after.rules.length,
        ),
      );
    }
    return parts.join(' · ');
  }

  formatDate(value: string): string {
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? ''
      : date.toLocaleString('es-CO', panelHour({ dateStyle: 'medium', timeStyle: 'short' }));
  }

  private blankRule(column_code: string, source: ExogenousDataSource): ExogenousRule {
    return source === 'ACCOUNTING'
      ? {
          column_code,
          source,
          account_pattern: null,
          match_type: 'PREFIX',
          exclude: false,
          movement: 'DEBIT',
          source_field: null,
        }
      : {
          column_code,
          source,
          account_pattern: null,
          match_type: 'PREFIX',
          exclude: false,
          movement: null,
          source_field: null,
        };
  }

  private setRules(concept_code: string, rules: ExogenousRule[]): void {
    this.drafts.update((d) => ({ ...d, [concept_code]: rules }));
    this.dirty.update((d) => ({ ...d, [concept_code]: true }));
  }

  private setConfig(config: ExogenousConfigDetail | null): void {
    this.config.set(config);
    this.drafts.set(this.groupRules(config));
    this.dirty.set({});
  }

  private pendingDrafts(except: string): Record<string, ExogenousRule[]> {
    const drafts = this.drafts();
    const pending: Record<string, ExogenousRule[]> = {};
    for (const [code, isDirty] of Object.entries(this.dirty())) {
      if (isDirty && code !== except && drafts[code]) pending[code] = drafts[code];
    }
    return pending;
  }

  private restorePending(pending: Record<string, ExogenousRule[]>): void {
    const codes = Object.keys(pending);
    if (!codes.length) return;
    this.drafts.update((d) => ({ ...d, ...pending }));
    this.dirty.update((d) => ({ ...d, ...Object.fromEntries(codes.map((c) => [c, true])) }));
  }

  private clearConfig(): void {
    this.configSubscription?.unsubscribe();
    this.loadingConfig.set(false);
    this.setConfig(null);
    this.history.set([]);
  }

  private groupRules(config: ExogenousConfigDetail | null): Record<string, ExogenousRule[]> {
    const grouped: Record<string, ExogenousRule[]> = {};
    for (const rule of [...(config?.rules ?? [])].sort((a, b) => a.sort_order - b.sort_order)) {
      (grouped[rule.concept_code] ??= []).push({
        column_code: rule.column_code,
        source: rule.source,
        account_pattern: rule.account_pattern,
        match_type: rule.match_type,
        exclude: rule.exclude,
        movement: rule.movement,
        source_field: rule.source_field,
      });
    }
    return grouped;
  }

  /** Ejecuta una escritura: avisa, notifica el cambio o muestra el error de la API. */
  private run<T>(
    request: Observable<T>,
    success: string,
    fallback: string,
    onSuccess: (res: T) => void,
    onError?: () => void,
  ): void {
    this.errorMessage.set(null);
    this.busy.set(true);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        this.busy.set(false);
        this.toast.success(success);
        this.changed.emit();
        onSuccess(res);
      },
      error: (err) => {
        this.busy.set(false);
        onError?.();
        this.fail(err, fallback);
      },
    });
  }

  private fail(err: unknown, fallback: string): void {
    this.errorMessage.set(extractApiError(err).message || fallback);
  }
}
