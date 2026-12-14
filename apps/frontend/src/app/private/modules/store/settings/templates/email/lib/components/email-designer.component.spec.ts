import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import type { Component as GjsComponent, Editor } from 'grapesjs';
import { ToastService } from '../../../../../../../../shared/components';
import { ImageUploadService } from '../../../../../../../../shared/services/image-upload.service';
import type { TemplateVariableCatalog, TemplateVariableGroup } from '../../../shared/template-variables.model';
import { TemplateVariablesService } from '../../../shared/template-variables.service';
import { buildDesignerBlocks, type DesignerBlock } from '../utils/email-designer-blocks';
import { DESIGNER_VARIABLE_GROUPS, EmailDesignerComponent, pickVariableGroups } from './email-designer.component';

/**
 * QUI-1222 S8 · Como dueño de tienda, quiero insertar variables (cliente,
 * tienda, pedido, cupón) desde un menú del diseñador, para no escribirlas a mano.
 */
describe('pickVariableGroups (QUI-1222)', () => {
  const group = (key: TemplateVariableGroup['key'], count = 1): TemplateVariableGroup => ({
    key,
    label: key,
    variables: Array.from({ length: count }, (_, i) => ({
      key: `${key}.v${i}`,
      label: `V${i}`,
      description: '',
      group: key,
      sample: 'x',
    })),
  });

  it('ordena cliente, tienda, pedido, cupón y producto, y deja fuera los demás grupos', () => {
    const picked = pickVariableGroups([group('booking'), group('store'), group('promotion'), group('customer'), group('order')]);
    expect(picked.map((g) => g.key)).toEqual(['customer', 'store', 'order', 'promotion']);
    expect(DESIGNER_VARIABLE_GROUPS[0]).toBe('customer');
  });

  it('omite los grupos vacíos', () => {
    expect(pickVariableGroups([group('customer', 0), group('store')]).map((g) => g.key)).toEqual(['store']);
  });
});

/** What the specs reach of the designer (protected/private members). */
interface DesignerHarness {
  editor: Editor | null;
  ready: () => boolean;
  canUndo: () => boolean;
  canRedo: () => boolean;
  sidebarOpen: () => boolean;
  variableGroups: () => TemplateVariableGroup[];
  variablesFailed: () => boolean;
  loadVariables(): void;
  addBlock(block: DesignerBlock): void;
  moveSelected(delta: -1 | 1): void;
  duplicateSelected(): void;
  removeSelected(): void;
  undo(): void;
  redo(): void;
  captureView(): void;
  restoreView(): void;
}

const MJML =
  '<mjml><mj-body><mj-section><mj-column><mj-text>Uno</mj-text><mj-text>Dos</mj-text></mj-column></mj-section>' +
  '<mj-section><mj-column><mj-text>Tres</mj-text></mj-column></mj-section></mj-body></mjml>';

const CATALOG: TemplateVariableCatalog = {
  groups: [
    {
      key: 'customer',
      label: 'Cliente',
      variables: [{ key: 'customer.first_name', label: 'Nombre', description: '', group: 'customer', sample: 'Ana' }],
    },
  ],
} as TemplateVariableCatalog;

function phoneMedia(query: string): MediaQueryList {
  return {
    matches: true,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  } as MediaQueryList;
}

/**
 * Revisión r1 · Como dueño de tienda que diseña un correo, quiero agregar,
 * subir, bajar, duplicar y eliminar bloques, deshacer y volver al mismo bloque
 * después de la vista previa, y usar el diseñador en el celular, para armar el
 * correo sin pelear con la herramienta. Monta GrapesJS de verdad.
 */
describe('EmailDesignerComponent (revisión r1)', () => {
  let fixture: ComponentFixture<EmailDesignerComponent>;
  let catalog: jasmine.Spy;

  const designer = () => fixture.componentInstance as unknown as DesignerHarness;
  const editor = () => designer().editor!;
  const texts = () => editor().getWrapper()!.findType('mj-text').map((text: GjsComponent) => text.getInnerHTML().trim());
  const text = (content: string) => editor().getWrapper()!.findType('mj-text').find((t: GjsComponent) => t.getInnerHTML().trim() === content)!;
  const block = (id: string) => buildDesignerBlocks(null).find((b) => b.id === id)!;

  function create(): void {
    fixture = TestBed.createComponent(EmailDesignerComponent);
    fixture.componentRef.setInput('mjml', MJML);
    fixture.detectChanges();
  }

  /** Each click is its own step for the undo history: GrapesJS fuses changes made in the same tick. */
  const click = () => new Promise((resolve) => setTimeout(resolve, 20));

  async function ready(): Promise<void> {
    create();
    const started = Date.now();
    while (!designer().ready()) {
      if (Date.now() - started > 15000) throw new Error('GrapesJS no terminó de cargar');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  beforeEach(async () => {
    catalog = jasmine.createSpy('catalog').and.returnValue(of(CATALOG));
    await TestBed.configureTestingModule({
      imports: [EmailDesignerComponent],
      providers: [
        { provide: TemplateVariablesService, useValue: { catalog } },
        { provide: ImageUploadService, useValue: {} },
        { provide: ToastService, useValue: { error: () => undefined } },
      ],
    }).compileComponents();
  });

  afterEach(() => fixture?.destroy());

  it('H1 · en el celular el panel arranca plegado y el lienzo usa todo el ancho', () => {
    spyOn(window, 'matchMedia').and.callFake(phoneMedia);
    create();
    expect(designer().sidebarOpen()).toBeFalse();
    const host = (fixture.nativeElement as HTMLElement).querySelector('.vx-email-designer')!;
    expect(host.classList).toContain('vx-email-designer--collapsed');
  });

  it('H1 · en escritorio el panel arranca abierto', () => {
    spyOn(window, 'matchMedia').and.callFake((query: string) => ({ ...phoneMedia(query), matches: false }));
    create();
    expect(designer().sidebarOpen()).toBeTrue();
  });

  it('H5 · si el catálogo falla, el menú lo dice y «Reintentar» lo pide otra vez', () => {
    catalog.and.returnValue(throwError(() => new Error('500')));
    create();
    expect(designer().variablesFailed()).toBeTrue();
    expect(designer().variableGroups()).toEqual([]);

    catalog.and.returnValue(of(CATALOG));
    designer().loadVariables();
    expect(catalog).toHaveBeenCalledTimes(2);
    expect(designer().variablesFailed()).toBeFalse();
    expect(designer().variableGroups().map((g) => g.key)).toEqual(['customer']);
  });

  it('agrega un texto después del bloque elegido, o como fila nueva al final si no hay ninguno', async () => {
    await ready();
    editor().select(text('Uno'));
    designer().addBlock(block('vx-text'));
    expect(texts()[0]).toBe('Uno');
    expect(texts()[1]).toContain('Escribe aquí tu mensaje');
    expect(texts()[2]).toBe('Dos');
    expect(editor().getSelected()?.parent()).toBe(text('Uno').parent());

    editor().select(null as unknown as GjsComponent);
    designer().addBlock(block('vx-divider'));
    const rows = editor().getWrapper()!.findType('mj-body')[0].components();
    expect(rows.length).toBe(3);
    expect(rows.at(2).findType('mj-divider').length).toBe(1);
    expect(editor().getHtml().trim()).toMatch(/<\/mj-body>\s*<\/mjml>$/);
  }, 20000);

  it('sube y baja el bloque elegido un puesto', async () => {
    await ready();
    editor().select(text('Uno'));
    designer().moveSelected(1);
    expect(texts().slice(0, 2)).toEqual(['Dos', 'Uno']);
    expect(editor().getSelected()).toBe(text('Uno'));
    designer().moveSelected(-1);
    expect(texts().slice(0, 2)).toEqual(['Uno', 'Dos']);
  }, 20000);

  it('duplica y elimina con un clic, y deshace y rehace', async () => {
    await ready();
    expect(designer().canUndo()).toBeFalse();
    editor().select(text('Dos'));
    await click();
    designer().duplicateSelected();
    expect(texts()).toEqual(['Uno', 'Dos', 'Dos', 'Tres']);
    await click();

    editor().select(text('Tres'));
    await click();
    designer().removeSelected();
    expect(texts()).toEqual(['Uno', 'Dos', 'Dos']);
    expect(designer().canUndo()).toBeTrue();
    await click();

    designer().undo();
    expect(texts()).toEqual(['Uno', 'Dos', 'Dos', 'Tres']);
    expect(designer().canRedo()).toBeTrue();
    designer().redo();
    expect(texts()).toEqual(['Uno', 'Dos', 'Dos']);
  }, 20000);

  it('una variable sin bloque elegido va en un texto nuevo dentro del correo', async () => {
    await ready();
    editor().select(null as unknown as GjsComponent);
    fixture.componentInstance.insertText('{{store.name}}');
    const rows = editor().getWrapper()!.findType('mj-body')[0].components();
    expect(rows.length).toBe(3);
    expect(texts()[3]).toBe('{{store.name}}');
  }, 20000);

  it('al volver de la vista previa conserva el bloque elegido', async () => {
    await ready();
    editor().select(text('Tres'));
    designer().captureView();
    editor().select(null as unknown as GjsComponent);
    designer().restoreView();
    expect(editor().getSelected()).toBe(text('Tres'));
  }, 20000);
});
