import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  ViewEncapsulation,
  afterNextRender,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type { Editor } from 'grapesjs';
import { extractApiErrorMessage } from '../../../../../../../../core/utils/api-error-handler';
import { ImageUploadService } from '../../../../../../../../shared/services/image-upload.service';
import { ToastService } from '../../../../../../../../shared/components';
import { ICON_REGISTRY } from '../../../../../../../../shared/components/icon/icons.registry';

export interface EmailDesignerChange {
  mjml: string;
  html: string;
  projectData: object;
}

type DesignerDevice = 'desktop' | 'mobile';

const CHANGE_DEBOUNCE_MS = 400;

/** Neutral placeholder for new images (replaced on double click). */
const IMAGE_PLACEHOLDER =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="552" height="240"><rect width="552" height="240" fill="#e5e7eb"/><text x="276" y="125" font-family="Arial" font-size="16" fill="#6b7280" text-anchor="middle">Doble clic para elegir una imagen</text></svg>',
  );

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
  return `<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
}

const COLUMN_TEXT = (text: string) =>
  `<mj-text font-size="15px" line-height="24px" color="#333333">${text}</mj-text>`;

interface DesignerBlock {
  id: string;
  label: string;
  icon: string;
  category: string;
  content: string;
}

/** Palette of the designer: MJML components, labelled in Spanish. */
const BLOCKS: readonly DesignerBlock[] = [
  {
    id: 'vx-section',
    label: 'Sección',
    icon: 'layout-template',
    category: 'Estructura',
    content:
      '<mj-section background-color="#ffffff" padding="16px 24px"><mj-column></mj-column></mj-section>',
  },
  {
    id: 'vx-1-column',
    label: '1 columna',
    icon: 'square',
    category: 'Estructura',
    content: `<mj-section background-color="#ffffff" padding="16px 24px"><mj-column>${COLUMN_TEXT('Escribe aquí tu texto.')}</mj-column></mj-section>`,
  },
  {
    id: 'vx-2-columns',
    label: '2 columnas',
    icon: 'columns-2',
    category: 'Estructura',
    content: `<mj-section background-color="#ffffff" padding="16px 24px"><mj-column>${COLUMN_TEXT('Columna 1')}</mj-column><mj-column>${COLUMN_TEXT('Columna 2')}</mj-column></mj-section>`,
  },
  {
    id: 'vx-3-columns',
    label: '3 columnas',
    icon: 'columns',
    category: 'Estructura',
    content: `<mj-section background-color="#ffffff" padding="16px 24px"><mj-column>${COLUMN_TEXT('Columna 1')}</mj-column><mj-column>${COLUMN_TEXT('Columna 2')}</mj-column><mj-column>${COLUMN_TEXT('Columna 3')}</mj-column></mj-section>`,
  },
  {
    id: 'vx-text',
    label: 'Texto',
    icon: 'type',
    category: 'Contenido',
    content:
      '<mj-text font-size="15px" line-height="24px" color="#333333">Escribe aquí tu mensaje, {{customer.first_name|amigo}}.</mj-text>',
  },
  {
    id: 'vx-image',
    label: 'Imagen',
    icon: 'image',
    category: 'Contenido',
    content: `<mj-image src="${IMAGE_PLACEHOLDER}" alt="Imagen" padding="8px 24px"></mj-image>`,
  },
  {
    id: 'vx-button',
    label: 'Botón',
    icon: 'mouse-pointer-click',
    category: 'Contenido',
    content:
      '<mj-button href="{{store.url}}" background-color="#1e8e4e" color="#ffffff" border-radius="6px" font-size="15px" font-weight="bold">Ver más</mj-button>',
  },
  {
    id: 'vx-divider',
    label: 'Divisor',
    icon: 'minus',
    category: 'Contenido',
    content:
      '<mj-divider border-width="1px" border-color="#e5e7eb" padding="8px 24px"></mj-divider>',
  },
  {
    id: 'vx-spacer',
    label: 'Espaciador',
    icon: 'move-vertical',
    category: 'Contenido',
    content: '<mj-spacer height="24px"></mj-spacer>',
  },
  {
    id: 'vx-social',
    label: 'Redes sociales',
    icon: 'share-2',
    category: 'Contenido',
    content:
      '<mj-social font-size="13px" icon-size="28px" mode="horizontal" padding="8px 24px"><mj-social-element name="facebook" href="{{store.facebook}}"></mj-social-element><mj-social-element name="instagram" href="{{store.instagram}}"></mj-social-element></mj-social>',
  },
  {
    id: 'vx-header',
    label: 'Encabezado con logo',
    icon: 'panel-top',
    category: 'Negocio',
    content:
      '<mj-section background-color="#ffffff" padding="24px 24px 8px"><mj-column><mj-image src="{{store.logo_url}}" alt="{{store.name}}" width="160px" align="center" padding="0"></mj-image></mj-column></mj-section>',
  },
  {
    id: 'vx-footer',
    label: 'Pie con datos del negocio',
    icon: 'panel-bottom',
    category: 'Negocio',
    content:
      '<mj-section background-color="#f4f4f5" padding="24px"><mj-column><mj-text align="center" font-size="12px" line-height="20px" color="#6b7280"><strong>{{store.name}}</strong><br>{{store.address}}<br>{{store.phone}} · {{store.email}}<br><a href="{{store.url}}" style="color:#6b7280;">{{store.url}}</a></mj-text></mj-column></mj-section>',
  },
];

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
        mobile: 'Móvil',
        import: 'Importar MJML',
      },
      import: { title: 'Importar MJML', button: 'Importar', label: 'Etiqueta' },
      export: { title: 'Código MJML' },
    },
    components: {
      names: {
        body: 'Cuerpo',
        button: 'Botón',
        column: 'Columna',
        oneColumn: '1 columna',
        twoColumn: '2 columnas',
        threeColumn: '3 columnas',
        divider: 'Divisor',
        group: 'Grupo',
        hero: 'Portada',
        image: 'Imagen',
        navBar: 'Barra de navegación',
        navLink: 'Enlace de navegación',
        section: 'Sección',
        socialGroup: 'Redes sociales',
        socialElement: 'Red social',
        spacer: 'Espaciador',
        text: 'Texto',
        wrapper: 'Envoltura',
      },
    },
  },
};

/** Panels of the editor with Spanish text labels (no icon font is loaded). */
const PANELS = [
  { id: 'commands', buttons: [{}] },
  {
    id: 'options',
    buttons: [
      { active: true, id: 'sw-visibility', label: 'Contornos', command: 'core:component-outline', context: 'sw-visibility', attributes: { title: 'Ver contornos de los bloques' } },
      { id: 'preview', label: 'Vista limpia', command: 'preview', context: 'preview', attributes: { title: 'Ocultar paneles' } },
      { id: 'fullscreen', label: 'Pantalla completa', command: 'fullscreen', context: 'fullscreen', attributes: { title: 'Pantalla completa' } },
      { id: 'export-template', label: 'Código', command: 'export-template', attributes: { title: 'Ver el código MJML y HTML' } },
    ],
  },
  {
    id: 'views',
    buttons: [
      { id: 'open-blocks', label: 'Bloques', command: 'open-blocks', active: true, togglable: false, attributes: { title: 'Bloques para arrastrar' } },
      { id: 'open-sm', label: 'Estilos', command: 'open-sm', togglable: false, attributes: { title: 'Estilos del elemento' } },
      { id: 'open-tm', label: 'Ajustes', command: 'open-tm', togglable: false, attributes: { title: 'Ajustes del elemento' } },
      { id: 'open-layers', label: 'Capas', command: 'open-layers', togglable: false, attributes: { title: 'Estructura del correo' } },
    ],
  },
];

/**
 * QUI-1131 · Drag-and-drop email designer: Angular wrapper of GrapesJS with
 * the MJML plugin. GrapesJS and its plugin are loaded lazily the first time
 * the designer renders, so the rest of the app is not affected. The compiled
 * HTML (tables + inline styles) is what the template stores in `body_html`.
 */
@Component({
  selector: 'app-email-designer',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  styleUrl: './email-designer.component.scss',
  styles: [
    `
      .vx-email-designer { position: relative; height: 100%; min-height: 560px; }
      .vx-email-designer .gjs-editor-cont { min-height: 560px; }
      .vx-email-designer .gjs-pn-btn { width: auto; min-width: 32px; padding: 0 8px; font-size: 12px; white-space: nowrap; }
      .vx-email-designer .gjs-pn-views { min-width: 100%; }
      .vx-email-designer .gjs-pn-views .gjs-pn-btn { flex: 1 1 25%; padding: 0 4px; }
      .vx-email-designer .gjs-block { min-height: 72px; width: 46%; }
      .vx-email-designer .gjs-block__media svg { width: 28px; height: 28px; }
      .vx-email-designer .gjs-block-label { font-size: 12px; }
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
      <div class="flex items-center gap-1 border-b border-border bg-surface p-1.5">
        <button
          type="button"
          class="rounded-lg px-3 py-1 text-xs"
          [class.bg-primary]="device() === 'desktop'"
          [class.text-white]="device() === 'desktop'"
          (click)="setDevice('desktop')"
        >
          Escritorio
        </button>
        <button
          type="button"
          class="rounded-lg px-3 py-1 text-xs"
          [class.bg-primary]="device() === 'mobile'"
          [class.text-white]="device() === 'mobile'"
          (click)="setDevice('mobile')"
        >
          Móvil (375 px)
        </button>
        @if (!ready()) {
          <span class="ml-2 text-xs text-text-secondary">Cargando el diseñador...</span>
        }
        @if (readOnly()) {
          <span class="ml-auto text-xs text-text-secondary" data-testid="email-designer-read-only">
            Solo lectura: el diseño no se puede cambiar.
          </span>
        }
      </div>
      <!-- Read only: inert takes the whole editor (blocks, canvas, toolbars) out of reach. -->
      <div
        #host
        class="vx-email-designer min-h-0 flex-1"
        [attr.inert]="readOnly() ? '' : null"
        [attr.aria-readonly]="readOnly() ? 'true' : null"
      ></div>
    </div>
  `,
})
export class EmailDesignerComponent {
  private readonly uploads = inject(ImageUploadService);
  private readonly toast = inject(ToastService);

  /** Initial MJML source (a full `<mjml>` document). */
  readonly mjml = input<string>('');
  /** Optional GrapesJS project JSON; the MJML is the source of truth. */
  readonly projectData = input<object | null>(null);
  /** No edits: nothing can be dragged or typed and `changed` never fires (no permission, or a template that is not editable). */
  readonly readOnly = input<boolean>(false);

  /** Emitted ~400 ms after the user stops editing. */
  readonly changed = output<EmailDesignerChange>();
  /** Emitted when MJML is loaded by code (initial load, `setMjml`). */
  readonly compiled = output<EmailDesignerChange>();

  protected readonly device = signal<DesignerDevice>('desktop');
  protected readonly ready = signal(false);

  private readonly host = viewChild.required<ElementRef<HTMLElement>>('host');
  private editor: Editor | null = null;
  private destroyed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastMjml = '';
  private pendingMjml: string | null = null;

  constructor() {
    afterNextRender(() => void this.init());
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      if (this.timer) clearTimeout(this.timer);
      this.editor?.destroy();
      this.editor = null;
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
    const wrapper = editor.getWrapper();
    const body = wrapper?.find('mj-body')[0] ?? wrapper;
    body?.append(
      `<mj-section background-color="#ffffff" padding="8px 24px"><mj-column><mj-text font-size="15px" line-height="24px" color="#333333">${token}</mj-text></mj-column></mj-section>`,
    );
    this.schedule();
  }

  /** Loads a full MJML document, replacing the design. */
  setMjml(mjml: string): void {
    const editor = this.editor;
    if (!editor) {
      this.pendingMjml = mjml;
      return;
    }
    editor.setComponents(mjml || EMPTY_MJML);
    editor.UndoManager.clear();
    this.lastMjml = this.getMjml();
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

  protected setDevice(device: DesignerDevice): void {
    this.device.set(device);
    this.editor?.setDevice(device);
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
      deviceManager: {
        devices: [
          { id: 'desktop', name: 'Escritorio', width: '' },
          { id: 'mobile', name: 'Móvil', width: '375px', widthMedia: '480px' },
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

    for (const block of BLOCKS) {
      editor.Blocks.add(block.id, {
        label: block.label,
        category: block.category,
        media: iconSvg(block.icon),
        content: block.content,
        select: true,
      });
    }

    editor.on('update', () => this.schedule());
    editor.on('load', () => {
      editor.setDevice(this.device());
      this.lastMjml = this.getMjml();
      this.ready.set(true);
      this.compiled.emit(this.snapshot());
    });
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
    return { mjml, html, projectData: editor?.getProjectData() ?? {} };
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
