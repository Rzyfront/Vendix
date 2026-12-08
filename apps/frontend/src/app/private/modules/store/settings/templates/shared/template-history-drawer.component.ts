import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { BadgeComponent, type BadgeVariant } from '../../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import type { TemplatesChannel } from '../../../../../../shared/constants/templates-module.constant';
import { TemplatesApiService } from './templates-api.service';
import type { TemplateVersionSource, TemplateVersionSummary } from './templates.model';
import { formatTemplateDate, injectTemplateTimezone } from './templates-ui';

/** What the editor reloads after the history changed the template. */
export interface TemplateHistoryRestored {
  kind: 'version' | 'factory';
  /** Number of the version put back (`version` only). */
  version?: number;
}

const SOURCE_BADGE: Readonly<Record<TemplateVersionSource, { label: string; variant: BadgeVariant }>> = {
  original: { label: 'Original', variant: 'neutral' },
  manual: { label: 'Guardada', variant: 'primary' },
  vex: { label: 'Diseñada con Vex', variant: 'info' },
  restore: { label: 'Restaurada', variant: 'warning' },
  factory: { label: 'De fábrica', variant: 'neutral' },
};

const FIRST_VERSION_BADGE: { label: string; variant: BadgeVariant } = { label: 'Primera versión', variant: 'neutral' };

/** A print format (not a library template) goes back to the Vendix standard. */
function isPrintFormat(channel: TemplatesChannel, ref: string): boolean {
  return channel === 'print' && !ref.startsWith('lib:');
}

/**
 * QUI-1199 (S6, D9, D46, D106) · «Historial» of an editor: every version with
 * who and when, «Restaurar» on the older ones and «Restaurar de fábrica»
 * (print formats: Vendix has a design of its own for them) or «Volver a la
 * primera versión» (email, WhatsApp, print library: no Vendix starting point;
 * the first version is the one saved on creation, hidden while there is no
 * history). Both
 * ask first and go through the facade, which saves through the channel (it
 * validates again) and keeps what the template had as one more version, so
 * nothing is lost. Opens as a modal (full screen on a phone).
 */
@Component({
  selector: 'app-template-history-drawer',
  standalone: true,
  imports: [BadgeComponent, ButtonComponent, EmptyStateComponent, IconComponent, ModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Historial de versiones"
      [subtitle]="templateName()"
      size="md"
      [fullScreenOnMobile]="true"
    >
      <div class="flex min-h-[280px] flex-col gap-3" data-testid="template-history">
        @if (showFactory()) {
        <div class="flex flex-wrap items-start justify-between gap-3 rounded-xl bg-surface-secondary p-3">
          <p class="min-w-0 flex-1 text-xs text-text-secondary">{{ factoryNote() }}</p>
          <app-button
            size="sm"
            variant="outline"
            [disabled]="!canManage() || !factoryAvailable() || busy()"
            [loading]="busyFactory()"
            [title]="factoryDisabledReason()"
            data-testid="template-history-factory"
            (clicked)="restoreFactory()"
          >
            <app-icon slot="icon" name="factory" [size]="14" />
            {{ factoryLabel() }}
          </app-button>
        </div>
        }

        @if (loading()) {
          <div class="flex flex-col gap-2" role="status" aria-label="Cargando historial">
            @for (row of skeletonRows; track row) {
              <div class="h-16 animate-pulse rounded-xl bg-surface-secondary"></div>
            }
          </div>
        } @else if (error()) {
          <app-empty-state
            size="sm"
            mode="error"
            icon="alert-triangle"
            title="No pudimos cargar el historial"
            [description]="error()"
            [showActionButton]="false"
            (retry)="load()"
          />
        } @else if (!versions().length) {
          <app-empty-state
            size="sm"
            icon="history"
            title="Aún no hay versiones"
            description="Cada vez que guardes, apliques una propuesta de Vex o restaures, queda una versión aquí. La primera guarda lo que la plantilla tenía antes."
            [showActionButton]="false"
          />
        } @else {
          <ol class="flex flex-col gap-2" aria-label="Versiones, de la más reciente a la más antigua">
            @for (version of versions(); track version.id; let first = $first) {
              <li
                class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border p-3"
                [attr.data-testid]="'template-version-' + version.version"
              >
                <div class="flex min-w-0 flex-1 flex-col gap-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="text-sm font-medium text-text-primary">Versión {{ version.version }}</span>
                    <app-badge size="xs" [variant]="badgeOf(version).variant">{{ badgeOf(version).label }}</app-badge>
                    @if (first) {
                      <app-badge size="xs" variant="success">Actual</app-badge>
                    }
                  </div>
                  @if (version.label && version.label !== badgeOf(version).label) {
                    <p class="truncate text-xs text-text-secondary" [title]="version.label">{{ version.label }}</p>
                  }
                  <p class="text-[11px] text-text-secondary">
                    {{ version.author?.name ?? 'Sistema' }} · {{ dateOf(version) }}
                  </p>
                </div>
                @if (!first && canManage()) {
                  <app-button
                    size="sm"
                    variant="ghost"
                    [disabled]="busy()"
                    [loading]="busyVersion() === version.id"
                    [ariaLabel]="'Restaurar la versión ' + version.version"
                    (clicked)="restoreVersion(version)"
                  >
                    <app-icon slot="icon" name="rotate-ccw" [size]="14" />
                    Restaurar
                  </app-button>
                }
              </li>
            }
          </ol>
        }
      </div>
    </app-modal>
  `,
})
export class TemplateHistoryDrawerComponent {
  private readonly api = inject(TemplatesApiService);
  private readonly timezone = injectTemplateTimezone();
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);

  readonly isOpen = model(false);
  readonly channel = input.required<TemplatesChannel>();
  /** Facade ref: `<format_type>`, `lib:<id>` or the email/WhatsApp id. */
  readonly templateRef = input.required<string>();
  readonly templateName = input('');
  readonly canManage = input(true);
  /** The editor has unsaved changes: restoring discards them, so it says so. */
  readonly dirty = input(false);

  readonly restored = output<TemplateHistoryRestored>();

  protected readonly skeletonRows = [1, 2, 3];
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly versions = signal<TemplateVersionSummary[]>([]);
  /** The history answered at least once for the current template. */
  private readonly loaded = signal(false);
  protected readonly busyVersion = signal<number | null>(null);
  protected readonly busyFactory = signal(false);
  protected readonly busy = computed(() => this.busyVersion() !== null || this.busyFactory());

  private readonly printFormat = computed(() => isPrintFormat(this.channel(), this.templateRef()));

  /** Vendix owns the starting point of a print format only (D106). */
  private readonly hasSystemFactory = computed(() => this.printFormat());

  protected readonly factoryAvailable = computed(
    () => this.hasSystemFactory() || (!this.loading() && this.versions().length > 0),
  );

  /** Without a Vendix template and without history there is nothing to go back to: no action. */
  protected readonly showFactory = computed(
    () => this.hasSystemFactory() || (this.loaded() && this.versions().length > 0),
  );

  protected readonly factoryLabel = computed(() =>
    this.hasSystemFactory() ? 'Restaurar de fábrica' : 'Volver a la primera versión',
  );

  protected readonly factoryNote = computed(() => {
    if (!this.hasSystemFactory()) {
      return 'Volver a la primera versión deja la plantilla como la primera que se guardó. Lo que tienes ahora queda en el historial.';
    }
    return 'Restaurar de fábrica vuelve al formato estándar de Vendix. Lo que tienes ahora queda en el historial.';
  });

  protected readonly factoryDisabledReason = computed(() => {
    if (!this.canManage()) return 'No tienes permiso para cambiar esta plantilla.';
    if (!this.factoryAvailable()) return 'Esta plantilla aún no tiene versiones a las cuales volver.';
    return '';
  });

  constructor() {
    effect(() => {
      if (this.isOpen()) {
        this.channel();
        this.templateRef();
        untracked(() => void this.load());
      }
    });
  }

  async load(): Promise<void> {
    const channel = this.channel();
    const ref = this.templateRef();
    this.loading.set(true);
    this.loaded.set(false);
    this.error.set(null);
    try {
      const versions = await firstValueFrom(this.api.versions(channel, ref));
      if (this.isCurrent(channel, ref)) {
        this.versions.set(versions);
        this.loaded.set(true);
      }
    } catch (error) {
      if (this.isCurrent(channel, ref)) this.error.set(parseApiError(error).userMessage);
    } finally {
      if (this.isCurrent(channel, ref)) this.loading.set(false);
    }
  }

  protected badgeOf(version: TemplateVersionSummary): { label: string; variant: BadgeVariant } {
    // Only a print format has a Vendix design; elsewhere `factory` was a return to the first version (D106).
    if (version.source === 'factory' && !this.hasSystemFactory()) return FIRST_VERSION_BADGE;
    return SOURCE_BADGE[version.source] ?? SOURCE_BADGE.manual;
  }

  protected dateOf(version: TemplateVersionSummary): string {
    return formatTemplateDate(version.created_at, this.timezone());
  }

  async restoreVersion(version: TemplateVersionSummary): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: `Restaurar la versión ${version.version}`,
      message: this.withDirtyNote(
        `La plantilla vuelve a como estaba en la versión ${version.version}. Lo que tienes ahora queda en el historial y puedes recuperarlo.`,
      ),
      confirmText: 'Restaurar',
      cancelText: 'Cancelar',
    });
    if (!confirmed) return;
    this.busyVersion.set(version.id);
    try {
      await firstValueFrom(this.api.restoreVersion(this.channel(), this.templateRef(), version.id));
      this.toast.success(`Versión ${version.version} restaurada.`);
      this.restored.emit({ kind: 'version', version: version.version });
      await this.load();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.busyVersion.set(null);
    }
  }

  /**
   * Also called from the editor's «Más» menu with the history closed: it
   * loads the versions first and stops, with a notice, when there is nothing
   * to go back to (the same rule that disables the button of the history).
   */
  async restoreFactory(): Promise<void> {
    if (!this.canManage()) {
      this.toast.warning('No tienes permiso para cambiar esta plantilla.');
      return;
    }
    if (!this.hasSystemFactory() && !this.loaded()) await this.load();
    if (!this.factoryAvailable()) {
      this.toast.info(
        this.error() ? 'No pudimos revisar el historial. Inténtalo de nuevo.' : this.factoryDisabledReason(),
      );
      return;
    }
    const label = this.factoryLabel();
    const confirmed = await this.dialog.confirm({
      title: label,
      message: this.withDirtyNote(this.factoryNote()),
      confirmText: label,
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    this.busyFactory.set(true);
    try {
      await firstValueFrom(this.api.restoreFactory(this.channel(), this.templateRef()));
      this.toast.success(
        this.hasSystemFactory() ? 'El formato volvió al estándar de Vendix.' : 'La plantilla volvió a su primera versión.',
      );
      this.restored.emit({ kind: 'factory' });
      await this.load();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.busyFactory.set(false);
    }
  }

  private withDirtyNote(message: string): string {
    return this.dirty() ? `${message} Los cambios sin guardar del editor se pierden.` : message;
  }

  private isCurrent(channel: TemplatesChannel, ref: string): boolean {
    return this.channel() === channel && this.templateRef() === ref;
  }
}
