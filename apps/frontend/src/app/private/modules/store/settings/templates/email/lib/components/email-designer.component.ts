import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  ViewEncapsulation,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';
import type { Component as GjsComponent, Editor, ToolbarButtonProps } from 'grapesjs';
import { extractApiErrorMessage } from '../../../../../../../../core/utils/api-error-handler';
import { ImageUploadService } from '../../../../../../../../shared/services/image-upload.service';
import { ToastService } from '../../../../../../../../shared/components';
import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { DropdownComponent } from '../../../../../../../../shared/components/dropdown/dropdown.component';
import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import { ICON_REGISTRY } from '../../../../../../../../shared/components/icon/icons.registry';
import type { TemplateVariableGroup, TemplateVariableGroupKey } from '../../../shared/template-variables.model';
import { TemplateVariablesService } from '../../../shared/template-variables.service';
import { isPhoneWidth } from '../../../shared/templates-ui';
import {
  IMAGE_PLACEHOLDER,
  canvasImageSrc,
  designerText,
  buildDesignerBlocks,
  wrapDesignerBlock,
  type DesignerBlock,
} from '../utils/email-designer-blocks';

export interface EmailDesignerChange {
  mjml: string;
  html: string;
}

type DesignerDevice = 'desktop' | 'mobile';

/** What the toolbar knows about the selected block (QUI-1222 S6). */
interface DesignerSelection {
  name: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  copyable: boolean;
  removable: boolean;
}

/** Scroll and selection kept while the designer is hidden by «Vista previa» (QUI-1222 S4). */
interface DesignerViewState {
  scrollY: number;
  selected: GjsComponent | null;
}

const CHANGE_DEBOUNCE_MS = 400;

/** Groups of the «Insertar variable» menu, in this order (QUI-1222 S8). */
export const DESIGNER_VARIABLE_GROUPS: readonly TemplateVariableGroupKey[] = [
  'customer',
  'store',
  'order',
  'promotion',
  'product',
];

/** Lucide icon of the registry as an inline SVG (GrapesJS renders plain HTML). */
function iconSvg(name: string): string {
  const nodes = (ICON_REGISTRY as Record<string, unknown>)[name] as
    | readonly [string, Record<string, string>][]
    | undefined;
  const body = (nodes ?? [])
    .map(([tag, attrs]) => {
      const props = Object.entries(attrs)
        .filter(([key]) => key !== 'key')
        .map(([key, value]) => `${key}="${value}"`)
        .join(' ');
      return `<${tag} ${props}></${tag}>`;
    })
    .join('');
  return `<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

const EMPTY_MJML =
  '<mjml><mj-body background-color="#f4f4f5" width="600px"></mj-body></mjml>';

/** Spanish labels of the GrapesJS-MJML plugin. */
const MJML_I18N_ES = {
  'grapesjs-mjml': {
    category: 'Bloques',
    panels: {
      buttons: {
        undo: 'Deshacer',
        redo: 'Rehacer',
        desktop: 'Escritorio',
        tablet: 'Tableta',
        mobile: 'Celular',
        import: 'Importar MJML',
      },
      import: { title: 'Importar MJML', button: 'Importar', label: 'Etiqueta' },
      export: { title: 'Código MJML' },
    },
    components: {
      names: {
        body: 'Correo',
        button: 'Botón',
        column: 'Columna',
        oneColumn: '1 columna',
        twoColumn: '2 columnas',
        threeColumn: '3 columnas',
        divider: 'Separador',
        group: 'Grupo',
        hero: 'Portada',
        image: 'Imagen',
        navBar: 'Barra de navegación',
        navLink: 'Enlace de navegación',
        section: 'Fila',
        socialGroup: 'Redes sociales',
        socialElement: 'Red social',
        spacer: 'Espacio',
        text: 'Texto',
        wrapper: 'Envoltura',
      },
    },
  },
};

/**
 * Panels of the editor with plain Spanish labels (no icon font is loaded).
 * QUI-1222 S7: no code view nor «vista limpia» (Vista previa replaces them);
 * the side panel says what each tab is for.
 */
const PANELS = [
  { id: 'commands', buttons: [{}] },
  {
    id: 'options',
    buttons: [
      { active: true, id: 'sw-visibility', label: 'Ver bordes', command: 'core:component-outline', context: 'sw-visibility', attributes: { title: 'Mostrar el borde de cada bloque' } },
      { id: 'fullscreen', label: 'Pantalla completa', command: 'fullscreen', context: 'fullscreen', attributes: { title: 'Usar toda la pantalla para el diseño' } },
    ],
  },
  {
    id: 'views',
    buttons: [
      { id: 'open-blocks', label: 'Bloques', command: 'open-blocks', active: true, togglable: false, attributes: { title: 'Bloques para arrastrar al correo' } },
      { id: 'open-sm', label: 'Estilo', command: 'open-sm', togglable: false, attributes: { title: 'Texto, colores, alineación y espaciado del bloque elegido' } },
      { id: 'open-tm', label: 'Detalles', command: 'open-tm', togglable: false, attributes: { title: 'Enlace y texto alternativo del bloque elegido' } },
      { id: 'open-layers', label: 'Orden', command: 'open-layers', togglable: false, attributes: { title: 'Todos los bloques del correo, en orden' } },
    ],
  },
];

const ALIGN_OPTIONS = [
  { id: 'left', label: 'Izquierda' },
  { id: 'center', label: 'Centro' },
  { id: 'right', label: 'Derecha' },
];

/**
 * QUI-1222 S7 · Options of the selected block, grouped and named without
 * technical terms. Only the properties the block supports show up.
 */
const STYLE_SECTORS = [
  {
    name: 'Texto',
    open: true,
    properties: [
      { extend: 'font-size', property: 'font-size', label: 'Tamaño de letra' },
      { extend: 'font-weight', property: 'font-weight', label: 'Grosor de letra' },
      { extend: 'color', property: 'color', label: 'Color del texto' },
      { property: 'align', type: 'radio', label: 'Alineación', default: 'left', options: ALIGN_OPTIONS },
      { property: 'text-align', type: 'radio', label: 'Alineación del contenido', default: 'left', options: ALIGN_OPTIONS },
      { extend: 'line-height', property: 'line-height', label: 'Espacio entre líneas' },
      { extend: 'font-family', property: 'font-family', label: 'Tipografía' },
    ],
  },
  {
    name: 'Colores',
    open: true,
    properties: [
      { extend: 'background-color', property: 'background-color', label: 'Color de fondo' },
      { property: 'container-background-color', type: 'color', label: 'Color alrededor del bloque', default: 'none' },
    ],
  },
  {
    name: 'Espaciado',
    open: false,
    properties: [{ extend: 'padding', property: 'padding', label: 'Espacio interior' }],
  },
  {
    name: 'Tamaño',
    open: false,
    properties: [
      { extend: 'width', property: 'width', label: 'Ancho' },
      { extend: 'height', property: 'height', label: 'Alto' },
    ],
  },
  {
    name: 'Bordes',
    open: false,
    properties: [
      { extend: 'border-radius', property: 'border-radius', label: 'Esquinas redondeadas' },
      { extend: 'border', property: 'border', label: 'Borde' },
    ],
  },
];

/** Settings of the selected block («Detalles») in plain words; technical ones are hidden. */
const TRAIT_LABELS: Readonly<Record<string, string>> = {
  href: 'Enlace (a dónde lleva al hacer clic)',
  alt: 'Texto alternativo (describe la imagen para quien no la ve)',
  src: 'Dirección de la imagen',
  title: 'Texto al pasar el mouse',
  target: 'Dónde se abre el enlace',
  name: 'Red social',
};
const HIDDEN_TRAITS = ['id', 'css-class', 'mj-class'];

/** Titles of the canvas toolbar of the selected block (its buttons are icons). */
const TOOLBAR_TITLES: Readonly<Record<string, string>> = {
  'core:component-exit': 'Elegir el bloque que lo contiene',
  'tlb-move': 'Arrastrar para mover',
  'tlb-clone': 'Duplicar',
  'tlb-delete': 'Eliminar',
};

/**
 * QUI-1131 · Drag-and-drop email designer: Angular wrapper of GrapesJS with
 * the MJML plugin. GrapesJS and its plugin are loaded lazily the first time
 * the designer renders, so the rest of the app is not affected. The compiled
 * HTML (tables + inline styles) is what the template stores in `body_html`
 * and the blocks (MJML) go in `design_json.mjml`.
 *
 * QUI-1222 · A toolbar for people who never designed an email: Deshacer /
 * Rehacer, «Agregar bloque» and «Insertar variable» menus (they also work
 * with the keyboard and on touch, where dragging does not), Subir / Bajar /
 * Duplicar / Eliminar for the selected block, and the side panel of options,
 * which opens on the block's style when a block is picked and folds away.
 */
@Component({
  selector: 'app-email-designer',
  standalone: true,
  imports: [ButtonComponent, DropdownComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  styleUrl: './email-designer.component.scss',
  styles: [
    `
      .vx-email-designer { position: relative; height: 100%; min-height: 560px; }
      .vx-email-designer .gjs-editor-cont { min-height: 560px; }
      .vx-email-designer .gjs-cv-canvas { width: calc(100% - 300px); }
      .vx-email-designer .gjs-pn-views-container,
      .vx-email-designer .gjs-pn-views { width: 300px; }
      .vx-email-designer .gjs-pn-options { right: 300px; }
      .vx-email-designer .gjs-pn-btn { width: auto; min-width: 32px; padding: 0 8px; font-size: 12px; white-space: nowrap; }
      .vx-email-designer .gjs-pn-views .gjs-pn-btn { flex: 1 1 25%; padding: 0 4px; }
      .vx-email-designer .gjs-block { min-height: 72px; width: 46%; }
      .vx-email-designer .gjs-block__media svg { width: 28px; height: 28px; }
      .vx-email-designer .gjs-block-label { font-size: 12px; }
      .vx-email-designer .gjs-sm-sector-title { font-size: 13px; }
      .vx-email-designer .gjs-sm-label, .vx-email-designer .gjs-trt-trait .gjs-label { font-size: 12px; }
      .vx-email-designer--collapsed .gjs-pn-views-container,
      .vx-email-designer--collapsed .gjs-pn-views { display: none; }
      .vx-email-designer--collapsed .gjs-cv-canvas { width: 100%; }
      .vx-email-designer--collapsed .gjs-pn-options { right: 0; }
      /* r1 H1 · On a phone the panel covers the canvas instead of leaving it ~40 px wide. */
      @media (max-width: 1023.98px) {
        .vx-email-designer .gjs-cv-canvas { width: 100%; }
        .vx-email-designer .gjs-pn-views-container,
        .vx-email-designer .gjs-pn-views { width: 100%; z-index: 4; }
        .vx-email-designer .gjs-pn-options { right: 0; }
      }
      .vx-email-designer .fa-italic::before { content: 'I'; font-style: italic; }
      .vx-email-designer .fa-underline::before { content: 'U'; text-decoration: underline; }
      .vx-email-designer .fa-strikethrough::before { content: 'S'; text-decoration: line-through; }
      .vx-email-designer .fa-font::before { content: 'A'; }
      .vx-email-designer .fa-times::before { content: '\\00d7'; }
      .vx-email-designer .fa-align-left::before { content: '\\2190'; }
      .vx-email-designer .fa-align-center::before { content: '\\2194'; }
      .vx-email-designer .fa-align-right::before { content: '\\2192'; }
      .vx-email-designer .fa-align-justify::before { content: '='; }
    `,
  ],
  template: `
    <div class="flex h-full min-h-[560px] flex-col">
      <div
        class="flex flex-wrap items-center gap-1 border-b border-border bg-surface p-1.5"
        role="toolbar"
        aria-label="Herramientas del diseño"
        data-testid="email-designer-toolbar"
      >
        @if (!readOnly()) {
          <app-button
            size="sm"
            variant="ghost"
            ariaLabel="Deshacer"
            title="Deshacer (Ctrl+Z)"
            data-testid="email-designer-undo"
            [disabled]="!canUndo()"
            (clicked)="undo()"
          >
            <app-icon slot="icon" name="undo-2" [size]="16" />
          </app-button>
          <app-button
            size="sm"
            variant="ghost"
            ariaLabel="Rehacer"
            title="Rehacer (Ctrl+Shift+Z)"
            data-testid="email-designer-redo"
            [disabled]="!canRedo()"
            (clicked)="redo()"
          >
            <app-icon slot="icon" name="redo-2" [size]="16" />
          </app-button>

          <span class="mx-1 h-5 w-px bg-border" aria-hidden="true"></span>

          <app-dropdown #blocksMenu align="left">
            <span dropdown-trigger class="inline-flex items-center gap-1 text-xs" data-testid="email-designer-add-block">
              <app-icon name="plus" [size]="14" />
              Agregar bloque
            </span>
            <div dropdown-item class="max-h-80 overflow-y-auto">
              @for (block of blocks(); track block.id) {
                <button
                  type="button"
                  role="menuitem"
                  class="flex w-full items-start gap-2 px-3 py-2 text-left hover:bg-surface-secondary focus-visible:bg-surface-secondary focus-visible:outline-none"
                  [attr.data-testid]="'email-designer-block-' + block.id"
                  (click)="addBlock(block); blocksMenu.close(true)"
                >
                  <app-icon [name]="block.icon" [size]="16" class="mt-0.5 shrink-0 text-text-secondary" />
                  <span class="min-w-0">
                    <span class="block text-sm text-text-primary">{{ block.label }}</span>
                    <span class="block text-xs text-text-secondary">{{ block.description }}</span>
                  </span>
                </button>
              }
            </div>
          </app-dropdown>

          <app-dropdown #variablesMenu align="left">
            <span dropdown-trigger class="inline-flex items-center gap-1 text-xs" data-testid="email-designer-variables">
              <app-icon name="tags" [size]="14" />
              Insertar variable
            </span>
            <div dropdown-item class="max-h-80 overflow-y-auto">
              @for (group of variableGroups(); track group.key) {
                <p class="px-3 pb-1 pt-2 text-xs font-semibold text-text-secondary" role="presentation">{{ group.label }}</p>
                @for (variable of group.variables; track variable.key) {
                  <button
                    type="button"
                    role="menuitem"
                    class="flex w-full flex-col px-3 py-1.5 text-left hover:bg-surface-secondary focus-visible:bg-surface-secondary focus-visible:outline-none"
                    [attr.data-testid]="'email-designer-variable-' + variable.key"
                    (click)="insertVariable(variable.key); variablesMenu.close(true)"
                  >
                    <span class="text-sm text-text-primary">{{ variable.label }}</span>
                    <span class="text-xs text-text-secondary">Ej.: {{ variable.sample }}</span>
                  </button>
                }
              } @empty {
                @if (variablesFailed()) {
                  <div class="px-3 py-2" role="alert" data-testid="email-designer-variables-error">
                    <p class="text-xs text-text-secondary">No se pudieron cargar las variables.</p>
                    <button
                      type="button"
                      role="menuitem"
                      class="mt-1 text-xs font-medium text-primary hover:underline focus-visible:underline focus-visible:outline-none"
                      data-testid="email-designer-variables-retry"
                      (click)="loadVariables()"
                    >
                      Reintentar
                    </button>
                  </div>
                } @else {
                  <p class="px-3 py-2 text-xs text-text-secondary" role="status">Cargando las variables...</p>
                }
              }
            </div>
          </app-dropdown>

          <span class="mx-1 h-5 w-px bg-border" aria-hidden="true"></span>

          <div class="flex items-center gap-0.5" role="group" aria-label="Bloque elegido" data-testid="email-designer-selection">
            <app-button
              size="sm"
              variant="ghost"
              ariaLabel="Subir el bloque"
              title="Subir el bloque"
              data-testid="email-designer-move-up"
              [disabled]="!selection()?.canMoveUp"
              (clicked)="moveSelected(-1)"
            >
              <app-icon slot="icon" name="arrow-up" [size]="16" />
            </app-button>
            <app-button
              size="sm"
              variant="ghost"
              ariaLabel="Bajar el bloque"
              title="Bajar el bloque"
              data-testid="email-designer-move-down"
              [disabled]="!selection()?.canMoveDown"
              (clicked)="moveSelected(1)"
            >
              <app-icon slot="icon" name="arrow-down" [size]="16" />
            </app-button>
            <app-button
              size="sm"
              variant="ghost"
              ariaLabel="Duplicar el bloque"
              title="Duplicar el bloque"
              data-testid="email-designer-duplicate"
              [disabled]="!selection()?.copyable"
              (clicked)="duplicateSelected()"
            >
              <app-icon slot="icon" name="copy" [size]="16" />
            </app-button>
            <app-button
              size="sm"
              variant="ghost"
              ariaLabel="Eliminar el bloque"
              title="Eliminar el bloque"
              data-testid="email-designer-delete"
              [disabled]="!selection()?.removable"
              (clicked)="removeSelected()"
            >
              <app-icon slot="icon" name="trash-2" [size]="16" />
            </app-button>
            <span class="ml-1 hidden text-xs text-text-secondary md:inline" aria-live="polite" data-testid="email-designer-selection-name">
              {{ selection()?.name ?? 'Haz clic en un bloque para editarlo' }}
            </span>
          </div>
        }

        <div class="ml-auto flex items-center gap-1">
          @if (!ready()) {
            <span class="text-xs text-text-secondary" role="status">Cargando el diseñador...</span>
          }
          @if (readOnly()) {
            <span class="text-xs text-text-secondary" data-testid="email-designer-read-only">
              Solo lectura: el diseño no se puede cambiar.
            </span>
          }
          <div class="flex rounded-xl border border-border p-0.5" role="group" aria-label="Tamaño del lienzo">
            <app-button
              size="sm"
              [variant]="device() === 'desktop' ? 'primary' : 'ghost'"
              [ariaPressed]="device() === 'desktop'"
              ariaLabel="Diseñar en tamaño escritorio"
              title="Escritorio"
              (clicked)="setDevice('desktop')"
            >
              <app-icon slot="icon" name="monitor" [size]="14" />
            </app-button>
            <app-button
              size="sm"
              [variant]="device() === 'mobile' ? 'primary' : 'ghost'"
              [ariaPressed]="device() === 'mobile'"
              ariaLabel="Diseñar en tamaño celular (375 px)"
              title="Celular (375 px)"
              (clicked)="setDevice('mobile')"
            >
              <app-icon slot="icon" name="smartphone" [size]="14" />
            </app-button>
          </div>
          @if (!readOnly()) {
            <app-button
              size="sm"
              variant="outline"
              [ariaPressed]="sidebarOpen()"
              [ariaLabel]="sidebarOpen() ? 'Ocultar el panel de bloques y opciones' : 'Mostrar el panel de bloques y opciones'"
              [title]="sidebarOpen() ? 'Ocultar el panel' : 'Mostrar el panel'"
              data-testid="email-designer-toggle-sidebar"
              (clicked)="toggleSidebar()"
            >
              <app-icon slot="icon" [name]="sidebarOpen() ? 'panel-right-close' : 'panel-right-open'" [size]="16" />
              <span class="hidden text-xs lg:inline">{{ sidebarOpen() ? 'Ocultar panel' : 'Bloques y opciones' }}</span>
            </app-button>
          }
        </div>
      </div>
      <!-- Read only: inert takes the whole editor (blocks, canvas, toolbars) out of reach. -->
      <div
        #host
        class="vx-email-designer min-h-0 flex-1"
        [class.vx-email-designer--collapsed]="!sidebarOpen() || readOnly()"
        [attr.inert]="readOnly() ? '' : null"
        [attr.aria-readonly]="readOnly() ? 'true' : null"
      ></div>
    </div>
  `,
})
export class EmailDesignerComponent {
  private readonly uploads = inject(ImageUploadService);
  private readonly toast = inject(ToastService);
  private readonly variables = inject(TemplateVariablesService);
  private readonly destroyRef = inject(DestroyRef);

  /** Initial MJML source (a full `<mjml>` document). */
  readonly mjml = input<string>('');
  /** Primary color of the store: the blocks of the palette take it. */
  readonly brandColor = input<string | null>(null);
  /** Font family of the store: texts and buttons of the palette take it (QUI-1222 S9). */
  readonly brandFont = input<string | null>(null);
  /** Logo of the store (a loadable URL): the canvas shows it where the email says `{{store.logo_url}}` (r2 H3). */
  readonly brandLogo = input<string | null>(null);
  /** No edits: nothing can be dragged or typed and `changed` never fires (no permission, or a template that is not editable). */
  readonly readOnly = input<boolean>(false);

  /** Emitted ~400 ms after the user stops editing. */
  readonly changed = output<EmailDesignerChange>();
  /** Emitted when MJML is loaded by code (initial load, `setMjml`). */
  readonly compiled = output<EmailDesignerChange>();
  /** The cursor is in the canvas (a component was selected or text is being edited): the variables panel inserts here. */
  readonly focused = output<void>();

  protected readonly device = signal<DesignerDevice>('desktop');
  protected readonly ready = signal(false);
  protected readonly canUndo = signal(false);
  protected readonly canRedo = signal(false);
  protected readonly selection = signal<DesignerSelection | null>(null);
  /** Folded on a phone: the canvas needs the whole width there (r1 H1). */
  protected readonly sidebarOpen = signal(!isPhoneWidth());
  protected readonly variableGroups = signal<TemplateVariableGroup[]>([]);
  /** The catalog could not be downloaded: the menu offers «Reintentar» (r1 H5). */
  protected readonly variablesFailed = signal(false);
  protected readonly blocks = computed(() =>
    buildDesignerBlocks({ color: this.brandColor(), fontFamily: this.brandFont() }),
  );

  private readonly host = viewChild.required<ElementRef<HTMLElement>>('host');
  private editor: Editor | null = null;
  private destroyed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastMjml = '';
  private pendingMjml: string | null = null;
  private viewState: DesignerViewState | null = null;

  constructor() {
    afterNextRender(() => void this.init());
    // The palette follows the store's branding when the settings arrive after the designer started.
    effect(() => {
      this.blocks();
      untracked(() => {
        if (this.editor) this.registerBlocks();
      });
    });
    this.loadVariables();
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      if (this.timer) clearTimeout(this.timer);
      this.editor?.destroy();
      this.editor = null;
    });
  }

  /** The variable menu offers the groups a person reaches for first (cliente, tienda, pedido, cupón, producto). */
  protected loadVariables(): void {
    this.variablesFailed.set(false);
    this.variables
      .catalog({ channel: 'email' })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (catalog) => this.variableGroups.set(pickVariableGroups(catalog.groups)),
        error: () => this.variablesFailed.set(true),
      });
  }

  /** Inserts `{{token}}` at the caret of the text being edited or, without it, in a new text block. */
  insertText(token: string): void {
    const editor = this.editor;
    if (!editor || this.readOnly()) return;
    const doc = editor.Canvas.getDocument();
    const active = doc?.activeElement as HTMLElement | null;
    if (doc && active?.isContentEditable) {
      doc.execCommand('insertText', false, token);
      this.schedule();
      return;
    }
    const selected = editor.getSelected();
    if (selected?.is('mj-text')) {
      selected.append(token);
      this.schedule();
      return;
    }
    // The same text as the palette's «Texto» block, in its own row (r2 H4).
    this.body()?.append(wrapDesignerBlock({ level: 'content', content: designerText(token, this.brandFont()) }));
    this.schedule();
  }

  /**
   * Loads a full MJML document, replacing the design. The undo history starts
   * over (the document is a new one) unless `keepHistory` is set: a Vex
   * proposal and its discard are steps of the same design, so Ctrl+Z still
   * reaches what was edited by hand.
   */
  setMjml(mjml: string, options: { keepHistory?: boolean } = {}): void {
    const editor = this.editor;
    if (!editor) {
      this.pendingMjml = mjml;
      return;
    }
    // An edit still waiting its debounce belongs to the design being replaced.
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.viewState = null;
    editor.setComponents(mjml || EMPTY_MJML);
    if (!options.keepHistory) editor.UndoManager.clear();
    this.lastMjml = this.getMjml();
    this.refreshState();
    this.compiled.emit(this.snapshot());
  }

  /** Current MJML source. */
  getMjml(): string {
    return (this.editor?.getHtml() ?? '').trim();
  }

  /** Recomputes the canvas size (after the designer was hidden). */
  refresh(): void {
    this.editor?.refresh();
  }

  /** QUI-1222 S4 · Keeps the scroll of the canvas and the selected block before «Vista previa» hides it. */
  captureView(): void {
    const editor = this.editor;
    if (!editor) return;
    this.viewState = {
      scrollY: editor.Canvas.getWindow()?.scrollY ?? 0,
      selected: editor.getSelected() ?? null,
    };
  }

  /** QUI-1222 S4 · Back on «Editar»: the same block selected and the canvas where it was. */
  restoreView(): void {
    const editor = this.editor;
    if (!editor) return;
    editor.refresh();
    const state = this.viewState;
    if (!state) return;
    if (state.selected && state.selected.parent() && editor.getSelected() !== state.selected) {
      editor.select(state.selected);
    }
    editor.Canvas.getWindow()?.scrollTo(0, state.scrollY);
  }

  protected setDevice(device: DesignerDevice): void {
    this.device.set(device);
    this.editor?.setDevice(device);
  }

  protected undo(): void {
    if (this.readOnly()) return;
    this.editor?.UndoManager.undo();
    this.refreshState();
    this.schedule();
  }

  protected redo(): void {
    if (this.readOnly()) return;
    this.editor?.UndoManager.redo();
    this.refreshState();
    this.schedule();
  }

  protected toggleSidebar(): void {
    this.sidebarOpen.update((open) => !open);
    // The canvas changes width: GrapesJS measures it again once the class is applied.
    setTimeout(() => this.editor?.refresh());
  }

  /**
   * «Agregar bloque» (keyboard and touch friendly): a content block goes after
   * the selected one inside its column; anything else, as a new row after
   * the selected row, or at the end of the email.
   */
  protected addBlock(block: DesignerBlock): void {
    const editor = this.editor;
    if (!editor || this.readOnly()) return;
    const body = this.body();
    if (!body) return;
    const selected = editor.getSelected();

    if (block.level === 'content' && selected) {
      const column = selected.is('mj-column') ? selected : selected.closestType('mj-column');
      if (column) {
        const at = selected !== column && selected.parent() === column ? selected.index() + 1 : column.components().length;
        this.selectAdded(column.components().add(block.content, { at }));
        return;
      }
    }
    const row = this.topLevel(selected, body);
    const at = row ? row.index() + 1 : body.components().length;
    this.selectAdded(body.components().add(wrapDesignerBlock(block), { at }));
  }

  protected insertVariable(key: string): void {
    this.insertText(`{{${key}}}`);
  }

  /** Moves the selected block one place up (-1) or down (1) among its siblings. */
  protected moveSelected(delta: -1 | 1): void {
    const editor = this.editor;
    const selected = editor?.getSelected();
    const parent = selected?.parent();
    if (!editor || !selected || !parent || this.readOnly()) return;
    const index = selected.index();
    const count = parent.components().length;
    if ((delta < 0 && index === 0) || (delta > 0 && index >= count - 1)) return;
    // `move` takes the place before removing the block: one down is index + 2.
    selected.move(parent, { at: delta < 0 ? index - 1 : index + 2 });
    editor.select(selected);
    this.refreshState();
    this.schedule();
  }

  protected duplicateSelected(): void {
    const editor = this.editor;
    if (!editor?.getSelected() || this.readOnly()) return;
    editor.runCommand('tlb-clone');
    this.refreshState();
    this.schedule();
  }

  protected removeSelected(): void {
    const editor = this.editor;
    if (!editor?.getSelected() || this.readOnly()) return;
    editor.runCommand('core:component-delete');
    this.refreshState();
    this.schedule();
  }

  /**
   * The `<mj-body>` of the design. By type: `find('mj-body')` matches the
   * rendered canvas, which has no `mj-*` tags, so it fell back to the wrapper
   * and a new row landed outside the body (r1 H6).
   */
  private body(): GjsComponent | undefined {
    const wrapper = this.editor?.getWrapper();
    return wrapper?.findType('mj-body')[0] ?? wrapper;
  }

  /** Row of the email (direct child of `mj-body`) that holds `component`. */
  private topLevel(component: GjsComponent | undefined, body: GjsComponent): GjsComponent | null {
    let current: GjsComponent | undefined = component;
    while (current && current.parent() && current.parent() !== body) current = current.parent();
    return current && current.parent() === body ? current : null;
  }

  private selectAdded(added: GjsComponent | GjsComponent[]): void {
    const first = Array.isArray(added) ? added[0] : added;
    if (first) this.editor?.select(first);
    this.refreshState();
    this.schedule();
  }

  private async init(): Promise<void> {
    const [{ default: grapesjs }, { default: mjmlPlugin }, { default: es }] =
      await Promise.all([
        import('grapesjs'),
        import('grapesjs-mjml'),
        import('grapesjs/locale/es.mjs'),
      ]);
    if (this.destroyed) return;

    const editor = grapesjs.init({
      container: this.host().nativeElement,
      height: '100%',
      width: 'auto',
      fromElement: false,
      storageManager: false,
      components: this.pendingMjml ?? (this.mjml() || EMPTY_MJML),
      i18n: { locale: 'es', detectLocale: false, messages: { es } },
      panels: { defaults: PANELS },
      styleManager: { sectors: STYLE_SECTORS },
      deviceManager: {
        devices: [
          { id: 'desktop', name: 'Escritorio', width: '' },
          { id: 'mobile', name: 'Celular', width: '375px', widthMedia: '480px' },
        ],
      },
      assetManager: {
        uploadFile: (event: Event) => void this.uploadAssets(event),
      },
      plugins: [mjmlPlugin],
      pluginsOpts: {
        [mjmlPlugin as unknown as string]: {
          blocks: [],
          resetDevices: false,
          imagePlaceholderSrc: IMAGE_PLACEHOLDER,
          i18n: { es: MJML_I18N_ES },
        },
      },
    });
    this.editor = editor;
    this.pendingMjml = null;

    this.registerBlocks();

    // The canvas is an iframe: its events do not reach the page, so the designer reports the focus.
    const focused = () => this.focused.emit();
    editor.on('component:selected', (component: GjsComponent) => {
      this.prepareSelected(component);
      // Picking a block shows its options (S7), unless the person folded the panel away.
      if (this.sidebarOpen()) editor.Panels.getButton('views', 'open-sm')?.set('active', true);
      this.refreshState();
      focused();
    });
    editor.on('component:deselected', () => this.refreshState());
    editor.on('rte:enable', focused);

    editor.on('update', () => {
      this.refreshState();
      this.schedule();
    });
    editor.on('load', () => {
      const doc = editor.Canvas.getDocument();
      doc?.addEventListener('focusin', focused);
      // Images whose source is a variable cannot load in the canvas: show the logo or a placeholder (r2 H3).
      doc?.addEventListener(
        'error',
        (event) => {
          const target = event.target as HTMLElement | null;
          if (target?.tagName === 'IMG') this.showVariableImage(target as HTMLImageElement);
        },
        true,
      );
      doc?.querySelectorAll('img').forEach((img) => this.showVariableImage(img));
      editor.setDevice(this.device());
      this.lastMjml = this.getMjml();
      this.ready.set(true);
      this.refreshState();
      this.compiled.emit(this.snapshot());
    });
  }

  /**
   * Canvas only (r2 H3): an image whose source is a variable (`{{store.logo_url}}`,
   * `{{product.image_url}}`) shows the store logo or a placeholder. The view is
   * rendered from the component's attributes, so the MJML keeps the variable.
   */
  private showVariableImage(img: HTMLImageElement): void {
    const original = img.dataset['vxVariableSrc'] ?? img.getAttribute('src');
    // A logo that also failed (e.g. an expired link) falls back to the placeholder.
    const logo = img.dataset['vxVariableSrc'] ? null : this.brandLogo();
    const src = canvasImageSrc(original, logo);
    if (!src || !original || img.getAttribute('src') === src) return;
    img.dataset['vxVariableSrc'] = original;
    img.setAttribute('src', src);
  }

  /** Plain names for the settings of the block and titles for its canvas toolbar. */
  private prepareSelected(component: GjsComponent): void {
    for (const name of HIDDEN_TRAITS) {
      if (component.getTrait(name)) component.removeTrait(name);
    }
    for (const trait of component.getTraits()) {
      const label = TRAIT_LABELS[trait.getName()];
      if (label) trait.set('label', label);
    }
    const toolbar = component.get('toolbar') as ToolbarButtonProps[] | undefined;
    if (Array.isArray(toolbar)) {
      component.set(
        'toolbar',
        toolbar.map((item): ToolbarButtonProps => {
          const title = typeof item.command === 'string' ? TOOLBAR_TITLES[item.command] : undefined;
          return title ? { ...item, attributes: { ...(item.attributes ?? {}), title, 'aria-label': title } } : item;
        }),
      );
    }
  }

  /** Undo / redo availability and the selected block, for the toolbar. */
  private refreshState(): void {
    const editor = this.editor;
    if (!editor) return;
    this.canUndo.set(editor.UndoManager.hasUndo());
    this.canRedo.set(editor.UndoManager.hasRedo());
    const selected = editor.getSelected();
    const parent = selected?.parent();
    if (!selected || !parent || selected.is('mj-body')) {
      this.selection.set(null);
      return;
    }
    const index = selected.index();
    this.selection.set({
      name: selected.getName(),
      canMoveUp: index > 0,
      canMoveDown: index < parent.components().length - 1,
      copyable: selected.get('copyable') !== false,
      removable: selected.get('removable') !== false,
    });
  }

  /** (Re)adds the palette with the store's branding. */
  private registerBlocks(): void {
    const editor = this.editor;
    if (!editor) return;
    for (const block of this.blocks()) {
      if (editor.Blocks.get(block.id)) editor.Blocks.remove(block.id);
      editor.Blocks.add(block.id, {
        label: block.label,
        category: block.category,
        media: iconSvg(block.icon),
        content: block.content,
        attributes: { title: block.description },
        select: true,
      });
    }
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.destroyed || !this.editor || this.readOnly()) return;
      const mjml = this.getMjml();
      if (mjml === this.lastMjml) return;
      this.lastMjml = mjml;
      this.changed.emit(this.snapshot());
    }, CHANGE_DEBOUNCE_MS);
  }

  private snapshot(): EmailDesignerChange {
    const editor = this.editor;
    const mjml = this.getMjml();
    let html = '';
    try {
      const result = editor?.runCommand('mjml-code-to-html') as
        | { html?: string }
        | undefined;
      html = result?.html ?? '';
    } catch {
      html = '';
    }
    return { mjml, html };
  }

  /** Uploads through the Vendix endpoint; the backend turns the URL into an S3 key on save. */
  private async uploadAssets(event: Event): Promise<void> {
    const editor = this.editor;
    const transfer = (event as DragEvent).dataTransfer;
    const input = event.target as HTMLInputElement | null;
    const files = Array.from(transfer?.files ?? input?.files ?? []);
    if (!editor || !files.length) return;

    for (const file of files) {
      try {
        const result = await firstValueFrom(
          this.uploads.uploadFile(file, 'email_templates'),
        );
        editor.AssetManager.add({
          type: 'image',
          src: result.url,
          name: file.name,
        });
      } catch (error) {
        this.toast.error(extractApiErrorMessage(error));
      }
    }
  }
}

/** The groups of the «Insertar variable» menu, in `DESIGNER_VARIABLE_GROUPS` order. */
export function pickVariableGroups(groups: readonly TemplateVariableGroup[]): TemplateVariableGroup[] {
  return DESIGNER_VARIABLE_GROUPS.map((key) => groups.find((group) => group.key === key)).filter(
    (group): group is TemplateVariableGroup => !!group && group.variables.length > 0,
  );
}
