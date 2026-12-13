import { ChangeDetectionStrategy, Component, computed, inject, model, output, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { DialogService } from '../../../../../../../shared/components/dialog/dialog.service';
import { EmptyStateComponent } from '../../../../../../../shared/components/empty-state/empty-state.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { MmToPxService } from '../../../../../../../shared/services/print/mm-to-px.service';
import { PrintGatewayClientService } from '../../../../../../../shared/services/print/print-gateway-client.service';
import { PrintTemplate } from '../../../../../../../core/models/print-formats.model';
import { PrintFormatsFacade } from '../../services/print-formats.facade';
import {
  TemplateCardComponent,
  type TemplateCardBadge,
} from '../../../templates/shared/template-card.component';
import { TemplateCardsSkeletonComponent } from '../../../templates/shared/template-cards-skeleton.component';
import {
  TemplateThumbnailComponent,
  type TemplateThumbnailContent,
} from '../../../templates/shared/template-thumbnail.component';

const USE_ACTION = { id: 'use', label: 'Usar esta plantilla', icon: 'download' };

/**
 * QUI-1199 · «Usar otra plantilla» of the print editor: the templates
 * of the library for this format as cards (same pieces as the list). Picking
 * one rewrites what the store prints, so it asks first, with the words of the
 * list and a warning when the editor holds unsaved changes.
 */
@Component({
  selector: 'app-print-library-modal',
  standalone: true,
  imports: [
    ModalComponent,
    ButtonComponent,
    EmptyStateComponent,
    TemplateCardComponent,
    TemplateCardsSkeletonComponent,
    TemplateThumbnailComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      size="xl"
      title="Usar otra plantilla"
      subtitle="Elige una plantilla de Vendix, de tu tienda o de tu organización para este formato."
    >
      <div class="max-h-[70vh] overflow-y-auto p-1" data-testid="print-library-body">
        @if (facade.libraryLoading()) {
          <app-template-cards-skeleton />
        } @else if (facade.libraryError(); as error) {
          <app-empty-state
            size="sm"
            mode="error"
            icon="alert-triangle"
            title="No pudimos cargar las plantillas"
            [description]="error"
            [showActionButton]="false"
            (retry)="reload()"
          />
        } @else if (!templates().length) {
          <app-empty-state
            size="sm"
            icon="inbox"
            title="No hay otras plantillas para este formato"
            description="Cuando tu tienda, tu organización o Vendix agreguen plantillas para este formato, aparecerán aquí."
            [showActionButton]="false"
          />
        } @else {
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            @for (template of templates(); track template.id) {
              <app-template-card
                [cardId]="'library-' + template.id"
                [title]="template.name"
                [subtitle]="originOf(template)"
                [note]="template.description || ''"
                [footer]="detailOf(template)"
                [badges]="badgesOf(template)"
                [primaryAction]="useAction"
                (opened)="use(template)"
                (actionClicked)="use(template)"
              >
                <app-template-thumbnail
                  cardThumbnail
                  fallbackIcon="printer"
                  [cacheKey]="thumbnailKey(template)"
                  [render]="thumbnailOf(template)"
                />
              </app-template-card>
            }
          </div>
        }
      </div>

      <div slot="footer" class="flex justify-end">
        <app-button variant="outline" size="sm" (clicked)="close()">Cerrar</app-button>
      </div>
    </app-modal>
  `,
})
export class PrintLibraryModalComponent {
  /** The library template was applied: the editor's draft is another document now. */
  readonly applied = output<void>();
  readonly isOpen = model<boolean>(false);
  protected readonly facade = inject(PrintFormatsFacade);
  private readonly dialog = inject(DialogService);
  private readonly printClient = inject(PrintGatewayClientService);
  private readonly mmToPx = inject(MmToPxService);

  protected readonly useAction = USE_ACTION;
  /** A second click while the first is being applied would apply twice. */
  private readonly busy = signal(false);

  protected readonly templates = computed<PrintTemplate[]>(() => this.facade.libraryTemplates());

  protected originOf(template: PrintTemplate): string {
    if (template.is_system) return 'Plantilla de Vendix';
    return template.store_id != null ? 'Plantilla de esta tienda' : 'Plantilla de la organización';
  }

  protected badgesOf(template: PrintTemplate): TemplateCardBadge[] {
    return template.is_system ? [{ label: 'Vendix', variant: 'info' }] : [];
  }

  protected detailOf(template: PrintTemplate): string {
    const paper = template.definition.paper;
    return `${paper.width_mm} mm · ${template.definition.sections.length} bloques`;
  }

  protected thumbnailKey(template: PrintTemplate): string {
    return `print-library:${template.id}:${template.updated_at}`;
  }

  protected thumbnailOf(template: PrintTemplate): () => Promise<TemplateThumbnailContent> {
    return async () => {
      const preview = await firstValueFrom(
        this.printClient.previewFormat(template.format_type, undefined, undefined, undefined, template.id),
      );
      return { html: preview.html, widthPx: this.mmToPx.mmToPx(preview.width_mm) };
    };
  }

  protected reload(): void {
    const formatType = this.facade.editorFormatType();
    if (formatType) void this.facade.loadLibraryTemplates(formatType);
  }

  /** Same words as the list's «Usar esta plantilla», plus what the editor would lose. */
  protected async use(template: PrintTemplate): Promise<void> {
    if (this.busy() || this.facade.isSaving()) return;
    this.busy.set(true);
    try {
      const formatName = this.facade.selectedFormatDetail()?.name ?? 'este formato';
      const dirtyNote = this.facade.isDirty() ? ' Los cambios sin guardar del editor se pierden.' : '';
      const confirmed = await this.dialog.confirm({
        title: 'Usar esta plantilla',
        message: `«${template.name}» pasará a ser lo que la tienda imprime en ${formatName}. Lo que tenía ese formato queda guardado en su historial y puedes restaurarlo.${dirtyNote}`,
        confirmText: 'Usar plantilla',
        cancelText: 'Cancelar',
      });
      if (!confirmed) return;
      if (await this.facade.cloneTemplate(template.id)) {
        this.applied.emit();
        this.isOpen.set(false);
      }
    } finally {
      this.busy.set(false);
    }
  }

  protected close(): void {
    this.isOpen.set(false);
  }
}
