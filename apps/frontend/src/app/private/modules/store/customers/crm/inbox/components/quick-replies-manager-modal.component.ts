import {
  Component,
  computed,
  effect,
  inject,
  model,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  ConfirmationModalComponent,
  EmptyStateComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  TextareaComponent,
  ToggleComponent,
  ToastService,
} from '../../../../../../../shared/components';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { CrmQuickRepliesService } from '../crm-inbox.service';
import { CrmQuickReply, CrmQuickReplyInput } from '../crm-inbox.interface';

/** Variables the API replaces when the reply is used (S2). */
const VARIABLES = [
  { token: '{{cliente}}', label: 'Nombre del cliente' },
  { token: '{{tienda}}', label: 'Nombre de la tienda' },
  { token: '{{ultimo_pedido}}', label: 'Número del último pedido' },
];

const SHORTCUT_PATTERN = /^\/?[A-Za-z0-9_-]{1,40}$/;

/** The confirmation modal renders its message as HTML: escape user text. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function emptyDraft(): CrmQuickReplyInput {
  return { title: '', shortcut: '', body: '', category: null, is_active: true };
}

/**
 * QUI-1218 · Quick replies of the store: the inbox's settings (there is no
 * separate CRM settings screen). Opened from the Bandeja header by whoever can
 * answer (`store:crm_inbox:manage`).
 */
@Component({
  selector: 'app-crm-quick-replies-manager-modal',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    ConfirmationModalComponent,
    EmptyStateComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    TextareaComponent,
    ToggleComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Respuestas rápidas"
      subtitle="Textos guardados para responder más rápido. En el chat, escribe «/» para usarlos."
      size="md"
    >
      @if (editing(); as draft) {
        <div class="flex flex-col gap-4" data-testid="quick-reply-form">
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <app-input
              label="Título"
              placeholder="Ej.: Tiempo de envío"
              [maxlength]="80"
              [ngModel]="draft.title"
              (ngModelChange)="patch({ title: $event })"
            ></app-input>
            <app-input
              label="Atajo"
              placeholder="Ej.: envio"
              helperText="Se usa escribiendo «/» y el atajo."
              [maxlength]="41"
              [error]="shortcutError() ?? undefined"
              [ngModel]="draft.shortcut"
              (ngModelChange)="patch({ shortcut: $event })"
            ></app-input>
          </div>
          <app-input
            label="Categoría (opcional)"
            placeholder="Ej.: Ventas, Envíos, Pagos"
            [maxlength]="60"
            [ngModel]="draft.category ?? ''"
            (ngModelChange)="patch({ category: $event })"
          ></app-input>
          <app-textarea
            label="Texto"
            [placeholder]="bodyPlaceholder"
            [rows]="5"
            [ngModel]="draft.body"
            (ngModelChange)="patch({ body: $event })"
          ></app-textarea>
          <div class="flex flex-wrap items-center gap-2 text-xs text-[var(--color-text-secondary)]">
            <span>Variables:</span>
            @for (variable of variables; track variable.token) {
              <button
                type="button"
                class="rounded-full border border-[var(--color-border)] px-2 py-0.5 font-mono text-primary hover:bg-primary/5"
                [title]="variable.label"
                (click)="appendVariable(variable.token)"
              >
                {{ variable.token }}
              </button>
            }
          </div>
          <p class="text-xs text-[var(--color-text-secondary)]">
            Si un dato no existe (por ejemplo, el cliente no tiene pedidos), la variable se deja vacía.
          </p>
          <app-toggle
            label="Activa"
            [checked]="draft.is_active"
            (changed)="patch({ is_active: $event })"
          ></app-toggle>
        </div>
      } @else if (loading()) {
        <div class="flex items-center justify-center gap-2 py-6 text-sm text-[var(--color-text-secondary)]" role="status">
          <app-icon name="loader-2" [size]="16" [spin]="true"></app-icon>
          Cargando…
        </div>
      } @else if (replies().length === 0) {
        <app-empty-state
          size="sm"
          icon="message-square"
          title="Aún no hay respuestas rápidas"
          description="Crea la primera para usarla en el chat con «/»."
          [showActionButton]="false"
        ></app-empty-state>
      } @else {
        <ul class="flex flex-col divide-y divide-[var(--color-border)]" data-testid="quick-replies-list">
          @for (reply of replies(); track reply.id) {
            <li class="flex items-start gap-3 py-3">
              <div class="min-w-0 flex-1">
                <p class="flex flex-wrap items-center gap-2 text-sm font-semibold text-[var(--color-text-primary)]">
                  <span class="text-primary">/{{ reply.shortcut }}</span>
                  <span>{{ reply.title }}</span>
                  @if (reply.category) {
                    <span class="rounded-full border border-[var(--color-border)] px-2 text-xs font-normal text-[var(--color-text-secondary)]">{{ reply.category }}</span>
                  }
                  @if (!reply.is_active) {
                    <span class="rounded-full bg-[var(--color-border)] px-2 text-xs font-normal text-[var(--color-text-secondary)]">Inactiva</span>
                  }
                </p>
                <p class="mt-1 line-clamp-2 whitespace-pre-wrap text-xs text-[var(--color-text-secondary)]">{{ reply.body }}</p>
              </div>
              <button
                type="button"
                class="flex h-8 w-8 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-primary/5"
                aria-label="Editar"
                title="Editar"
                (click)="edit(reply)"
              >
                <app-icon name="pencil" [size]="14"></app-icon>
              </button>
              <button
                type="button"
                class="flex h-8 w-8 items-center justify-center rounded-md text-error hover:bg-error/5"
                aria-label="Eliminar"
                title="Eliminar"
                (click)="toDelete.set(reply)"
              >
                <app-icon name="trash-2" [size]="14"></app-icon>
              </button>
            </li>
          }
        </ul>
      }

      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        @if (editing()) {
          <app-button variant="outline" size="md" (clicked)="cancelEdit()">Volver</app-button>
          <app-button
            variant="primary"
            size="md"
            [disabled]="!canSave()"
            [loading]="saving()"
            (clicked)="save()"
          >
            Guardar
          </app-button>
        } @else {
          <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cerrar</app-button>
          <app-button variant="primary" size="md" (clicked)="startNew()">
            <app-icon name="plus" [size]="14" slot="icon"></app-icon>
            Nueva respuesta
          </app-button>
        }
      </div>
    </app-modal>

    <app-confirmation-modal
      [isOpen]="!!toDelete()"
      (isOpenChange)="!$event && toDelete.set(null)"
      title="Eliminar respuesta rápida"
      [message]="deleteMessage()"
      confirmText="Eliminar"
      cancelText="Cancelar"
      confirmVariant="danger"
      (confirm)="confirmDelete()"
      (cancel)="toDelete.set(null)"
    ></app-confirmation-modal>
  `,
})
export class QuickRepliesManagerModalComponent {
  private readonly api = inject(CrmQuickRepliesService);
  private readonly toast = inject(ToastService);

  readonly isOpen = model(false);

  protected readonly variables = VARIABLES;
  protected readonly bodyPlaceholder = 'Hola {{cliente}}, gracias por escribir a {{tienda}}.';
  protected readonly replies = signal<CrmQuickReply[]>([]);
  protected readonly loading = signal(false);
  protected readonly saving = signal(false);
  /** Form open: the reply being edited (`id` null = new). */
  protected readonly editing = signal<CrmQuickReplyInput | null>(null);
  private readonly editingId = signal<number | null>(null);
  protected readonly toDelete = signal<CrmQuickReply | null>(null);

  protected readonly shortcutError = computed(() => {
    const shortcut = this.editing()?.shortcut.trim() ?? '';
    if (!shortcut || SHORTCUT_PATTERN.test(shortcut)) return null;
    return 'Solo letras, números, guion y guion bajo, sin espacios.';
  });

  protected readonly canSave = computed(() => {
    const draft = this.editing();
    if (!draft || this.saving()) return false;
    return (
      draft.title.trim().length > 0 &&
      draft.body.trim().length > 0 &&
      SHORTCUT_PATTERN.test(draft.shortcut.trim())
    );
  });

  protected readonly deleteMessage = computed(() => {
    const reply = this.toDelete();
    return reply
      ? `¿Eliminar la respuesta «${escapeHtml(reply.title)}» (/${escapeHtml(reply.shortcut)})? Esta acción no se puede deshacer.`
      : '';
  });

  constructor() {
    effect(() => {
      if (this.isOpen()) {
        untracked(() => {
          this.cancelEdit();
          void this.load();
        });
      }
    });
  }

  protected startNew(): void {
    this.editingId.set(null);
    this.editing.set(emptyDraft());
  }

  protected edit(reply: CrmQuickReply): void {
    this.editingId.set(reply.id);
    this.editing.set({
      title: reply.title,
      shortcut: reply.shortcut,
      body: reply.body,
      category: reply.category,
      is_active: reply.is_active,
    });
  }

  protected cancelEdit(): void {
    this.editing.set(null);
    this.editingId.set(null);
  }

  protected patch(change: Partial<CrmQuickReplyInput>): void {
    const draft = this.editing();
    if (draft) this.editing.set({ ...draft, ...change });
  }

  protected appendVariable(token: string): void {
    const draft = this.editing();
    if (!draft) return;
    const separator = draft.body && !/\s$/.test(draft.body) ? ' ' : '';
    this.patch({ body: `${draft.body}${separator}${token}` });
  }

  protected async save(): Promise<void> {
    const draft = this.editing();
    if (!draft || !this.canSave()) return;
    const payload: CrmQuickReplyInput = {
      title: draft.title.trim(),
      shortcut: draft.shortcut.trim(),
      body: draft.body,
      category: draft.category?.trim() || null,
      is_active: draft.is_active,
    };
    const id = this.editingId();
    this.saving.set(true);
    try {
      await firstValueFrom(id ? this.api.update(id, payload) : this.api.create(payload));
      this.toast.success(id ? 'Respuesta rápida actualizada' : 'Respuesta rápida creada');
      this.cancelEdit();
      await this.load();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }

  protected async confirmDelete(): Promise<void> {
    const reply = this.toDelete();
    if (!reply) return;
    this.toDelete.set(null);
    try {
      await firstValueFrom(this.api.remove(reply.id));
      this.toast.success('Respuesta rápida eliminada');
      await this.load();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  protected async load(): Promise<void> {
    this.loading.set(true);
    try {
      this.replies.set(await firstValueFrom(this.api.list()));
    } catch (error) {
      this.replies.set([]);
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
  }
}
