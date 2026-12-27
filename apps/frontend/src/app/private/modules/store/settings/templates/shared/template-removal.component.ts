import { ChangeDetectionStrategy, Component, inject, output, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { ConfirmationModalComponent } from '../../../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import type { TemplatesChannel } from '../../../../../../shared/constants/templates-module.constant';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { TemplatesApiService } from './templates-api.service';
import type { TemplateUse } from './templates.model';
import {
  TEMPLATE_USE_KIND_ICON,
  TEMPLATE_USE_KIND_LABEL,
  TEMPLATE_USE_KIND_LINK,
} from './template-uses';

export interface TemplateRemovalTarget {
  channel: TemplatesChannel;
  ref: string;
  name: string;
  /** Extra consequence for the confirmation (e.g. WhatsApp: Meta keeps it). */
  note?: string;
}

/**
 * QUI-1199 (D7) · «Eliminar» of the three tabs. It first asks where the
 * template is used: a template with live uses is never deleted, the dialog
 * lists them with a link to where each one is changed. Otherwise it asks for
 * confirmation and deletes. A use that appears between both steps comes back
 * as 409 `TEMPLATE_IN_USE_001` with the uses, and shows the same list.
 */
@Component({
  selector: 'app-template-removal',
  standalone: true,
  imports: [ButtonComponent, ConfirmationModalComponent, IconComponent, ModalComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-confirmation-modal
      [isOpen]="confirmOpen()"
      (isOpenChange)="confirmOpen.set($event)"
      title="Eliminar plantilla"
      [message]="confirmMessage()"
      confirmText="Eliminar"
      confirmVariant="danger"
      (confirm)="remove()"
    />

    <app-modal
      [isOpen]="usesOpen()"
      (isOpenChange)="usesOpen.set($event)"
      title="Esta plantilla está en uso"
      [subtitle]="target()?.name ?? ''"
      size="md"
    >
      <div class="space-y-3" data-testid="template-in-use">
        <p class="text-sm text-text-secondary">
          No se puede eliminar mientras se use. Cambia o apaga estos usos y vuelve a intentarlo;
          también puedes desactivarla.
        </p>
        @if (!uses().length) {
          <p
            class="rounded-xl border border-border bg-surface-secondary px-3 py-2.5 text-sm text-text-secondary"
            data-testid="template-in-use-unlisted"
          >
            Una función o un envío automático todavía la usa y no podemos mostrar cuál. Revisa
            tus notificaciones, campañas y flujos, o desactívala en lugar de eliminarla.
          </p>
        } @else {
        <ul class="divide-y divide-border rounded-xl border border-border">
          @for (use of uses(); track use.kind + ':' + use.ref) {
            <li class="flex items-center gap-3 px-3 py-2.5">
              <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-surface-secondary text-text-secondary">
                <app-icon [name]="kindIcon[use.kind]" [size]="16" />
              </span>
              <div class="min-w-0 flex-1">
                <p class="truncate text-sm font-medium text-text-primary">{{ use.label }}</p>
                <p class="text-xs text-text-secondary">{{ kindLabel[use.kind] }}</p>
              </div>
              @if (kindLink[use.kind]; as link) {
                <a
                  class="inline-flex shrink-0 items-center gap-1 text-xs font-semibold text-primary hover:underline"
                  [routerLink]="link.route"
                  [queryParams]="link.queryParams"
                  (click)="usesOpen.set(false)"
                >
                  Ir a cambiarlo
                  <app-icon name="external-link" [size]="12" />
                </a>
              }
            </li>
          }
        </ul>
        }
      </div>
      <div slot="footer" class="flex justify-end">
        <app-button variant="outline" (clicked)="usesOpen.set(false)">Entendido</app-button>
      </div>
    </app-modal>
  `,
})
export class TemplateRemovalComponent {
  private readonly api = inject(TemplatesApiService);
  private readonly toast = inject(ToastService);

  readonly removed = output<TemplateRemovalTarget>();

  protected readonly target = signal<TemplateRemovalTarget | null>(null);
  protected readonly confirmOpen = signal(false);
  protected readonly usesOpen = signal(false);
  protected readonly uses = signal<TemplateUse[]>([]);
  protected readonly confirmMessage = signal('');
  /**
   * A usage query or a DELETE is in flight: a second click (double tap on
   * «Eliminar») is ignored instead of sending it twice, which ended in a
   * «no encontrada» toast after a good delete.
   */
  readonly busy = signal(false);

  protected readonly kindLabel = TEMPLATE_USE_KIND_LABEL;
  protected readonly kindIcon = TEMPLATE_USE_KIND_ICON;
  protected readonly kindLink = TEMPLATE_USE_KIND_LINK;

  /** Starts the flow: uses first, then confirmation. */
  async start(target: TemplateRemovalTarget): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.target.set(target);
    try {
      const usage = await firstValueFrom(this.api.usage(target.channel, target.ref));
      if (usage.in_use) {
        this.showUses(usage.uses);
        return;
      }
      this.confirmMessage.set(
        [`Se eliminará «${target.name}». Esta acción no se puede deshacer.`, target.note]
          .filter(Boolean)
          .join(' '),
      );
      this.confirmOpen.set(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  protected async remove(): Promise<void> {
    const target = this.target();
    if (!target || this.busy()) return;
    this.busy.set(true);
    try {
      await firstValueFrom(this.api.remove(target.channel, target.ref));
      this.toast.success('Plantilla eliminada.');
      this.removed.emit(target);
    } catch (error) {
      const parsed = parseApiError(error);
      const uses = readUses(parsed.details);
      if (parsed.errorCode === 'TEMPLATE_IN_USE_001' && uses.length) {
        this.showUses(uses);
        return;
      }
      this.toast.error(parsed.userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  private showUses(uses: TemplateUse[]): void {
    this.uses.set(uses.filter((use) => use.active));
    this.usesOpen.set(true);
  }
}

/** `details.uses` of a 409 `TEMPLATE_IN_USE_001`, tolerant to other shapes. */
function readUses(details: unknown): TemplateUse[] {
  const raw = (details as { uses?: unknown } | null)?.uses;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (use): use is TemplateUse =>
      !!use && typeof use.kind === 'string' && typeof use.label === 'string',
  );
}
