import { Component, signal } from '@angular/core';
import type { TemplateVariableIssue } from './template-variables.model';
import type { TemplateEditorMobileView } from './template-editor-layout.component';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import {
  TemplateEditorLayoutComponent,
  type TemplateEditorSidePanel,
} from './template-editor-layout.component';

@Component({
  standalone: true,
  imports: [TemplateEditorLayoutComponent],
  template: `
    <app-template-editor-layout
      title="Ticket de venta POS"
      backRoute="/admin/settings/templates/print"
      [status]="{ text: 'Activa', color: 'green' }"
      [dirty]="dirty()"
      [canSave]="canSave()"
      [saveBlockedReason]="reason()"
      [loading]="loading()"
      [error]="error()"
      [actions]="[{ id: 'test-print', label: 'Prueba de impresión', variant: 'outline', icon: 'printer' }]"
      [menuActions]="[{ id: 'history', label: 'Historial', icon: 'history' }]"
      [sidePanels]="panels"
      [sidePanel]="sidePanel()"
      (sidePanelChange)="onSidePanel($event)"
      [keepSideMounted]="keepSide()"
      [variableIssues]="issues()"
      [variableCheckUnavailable]="checkUnavailable()"
      (retryVariableCheck)="checkRetries = checkRetries + 1"
      [vexProposalPending]="proposal()"
      [singlePane]="singlePane()"
      [showSave]="showSave()"
      [dockSide]="dockSide()"
      [(mobileView)]="mobileView"
      (save)="saves = saves + 1"
      (actionClicked)="actions.push($event)"
      (retry)="retries = retries + 1"
    >
      <div templateEditorMain data-testid="main-content">Edición</div>
      <div templateEditorPreview data-testid="preview-content">Papel</div>
      <div templateEditorSide data-testid="side-content">Variables</div>
    </app-template-editor-layout>
  `,
})
class HostComponent {
  readonly dirty = signal(false);
  readonly canSave = signal(true);
  readonly reason = signal('');
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly sidePanel = signal<string | null>(null);
  readonly keepSide = signal(false);
  readonly issues = signal<TemplateVariableIssue[]>([]);
  readonly checkUnavailable = signal(false);
  checkRetries = 0;
  readonly proposal = signal(false);
  readonly singlePane = signal(false);
  readonly showSave = signal(true);
  readonly dockSide = signal(false);
  readonly mobileView = signal<TemplateEditorMobileView>('edit');
  readonly panels: TemplateEditorSidePanel[] = [
    { id: 'variables', label: 'Variables', icon: 'code' },
    { id: 'vex', label: 'Diseñar con Vex', icon: 'sparkles' },
  ];
  /** Like a page whose plan lacks Vex: it refuses to open that panel. */
  rejectVex = false;
  saves = 0;
  retries = 0;
  onSidePanel(id: string | null): void {
    if (id === 'vex' && this.rejectVex) return;
    this.sidePanel.set(id);
  }
  actions: string[] = [];
}

describe('TemplateEditorLayoutComponent (QUI-1199 P8)', () => {
  let fixture: ComponentFixture<HostComponent>;

  async function setup() {
    await TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideRouter([])],
    }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    await settle();
  }

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const host = () => fixture.componentInstance;
  const root = () => fixture.nativeElement as HTMLElement;
  const buttonByText = (text: string) =>
    Array.from(root().querySelectorAll('button')).find((b) => b.textContent?.trim().includes(text)) as
      | HTMLButtonElement
      | undefined;
  const pane = (id: string) => root().querySelector(`[data-testid="template-editor-${id}"]`) as HTMLElement | null;

  it('shows the state and keeps Guardar disabled until there are changes', async () => {
    await setup();
    expect(root().textContent).toContain('Activa');
    expect(buttonByText('Guardar')?.disabled).toBeTrue();

    host().dirty.set(true);
    await settle();
    expect(root().textContent).toContain('Sin guardar');
    const save = buttonByText('Guardar')!;
    expect(save.disabled).toBeFalse();
    save.click();
    expect(host().saves).toBe(1);
  });

  it('QUI-1503 · a page that saves by itself hides Guardar and keeps its own buttons', async () => {
    await setup();
    host().showSave.set(false);
    await settle();
    expect(buttonByText('Guardar')).toBeUndefined();
    expect(buttonByText('Prueba de impresión')).toBeDefined();
  });

  it('QUI-1503 · the side panel only docks from 1024 px when the page asks for it', async () => {
    await setup();
    host().sidePanel.set('variables');
    await settle();
    const side = () => root().querySelector('[data-testid="template-editor-side"]') as HTMLElement;
    expect(side().className).toContain('lg:max-xl:fixed');
    host().dockSide.set(true);
    await settle();
    expect(side().className).not.toContain('lg:max-xl:fixed');
    expect(side().className).toContain('lg:sticky');
  });

  it('disables Guardar with the reason while variables are invalid', async () => {
    await setup();
    host().dirty.set(true);
    host().canSave.set(false);
    host().reason.set('Corrige la variable que no existe antes de guardar.');
    await settle();

    const save = buttonByText('Guardar')!;
    expect(save.disabled).toBeTrue();
    expect(root().querySelector('[title="Corrige la variable que no existe antes de guardar."]')).not.toBeNull();
  });

  it('r4 H2 · with a Vex proposal on screen Guardar waits for Aplicar / Descartar, with the reason', async () => {
    await setup();
    host().dirty.set(true);
    host().proposal.set(true);
    await settle();

    const save = buttonByText('Guardar')!;
    expect(save.disabled).toBeTrue();
    expect(root().querySelector('[title="Aplica o descarta la propuesta de Vex primero."]')).not.toBeNull();
    save.click();
    expect(host().saves).toBe(0);

    host().proposal.set(false);
    await settle();
    expect(buttonByText('Guardar')!.disabled).toBeFalse();
  });

  it('emits the editor buttons and the «Más» menu items', async () => {
    await setup();
    buttonByText('Prueba de impresión')!.click();
    (root().querySelector('[data-testid="template-editor-menu"]')!.closest('button') as HTMLButtonElement).click();
    await settle();
    (root().querySelector('[data-testid="template-editor-action-history"]') as HTMLButtonElement).click();
    expect(host().actions).toEqual(['test-print', 'history']);
  });

  it('r9 H18 · choosing a «Más» item closes the menu and leaves the focus on its trigger', async () => {
    await setup();
    document.body.appendChild(root());
    const trigger = root().querySelector('[data-testid="template-editor-menu"]')!.closest('button') as HTMLButtonElement;
    trigger.click();
    await settle();
    (root().querySelector('[data-testid="template-editor-action-history"]') as HTMLButtonElement).click();
    await settle();
    expect(document.activeElement).toBe(trigger);
    root().remove();
  });

  it('r8 H6 · H21 · on a phone the state and the Editar / Vista previa switch stay in the fixed header', async () => {
    await setup();
    host().dirty.set(true);
    await settle();
    const header = root().querySelector('app-sticky-header') as HTMLElement;
    expect(getComputedStyle(header).position).toBe('sticky');

    // The badge is not hidden below 768 px (no bare `hidden` class).
    const badge = header.querySelector('[data-testid="sticky-header-badge-legacy"]') as HTMLElement;
    expect(badge.textContent).toContain('Sin guardar');
    expect(badge.classList).not.toContain('hidden');
    expect(badge.classList).toContain('flex');

    // The view switch and the side panel buttons live inside the sticky header.
    const toolbar = header.querySelector('[data-testid="template-editor-toolbar"]');
    expect(toolbar?.querySelector('[data-testid="template-editor-view-edit"]')).not.toBeNull();
    expect(toolbar?.querySelector('[data-testid="template-editor-view-preview"]')).not.toBeNull();
    expect(toolbar?.querySelector('[data-testid="template-editor-panel-variables"]')).not.toBeNull();

    host().loading.set(true);
    await settle();
    expect(root().querySelector('[data-testid="template-editor-toolbar"]')).toBeNull();
  });

  it('projects edit and preview side by side and switches them on a phone', async () => {
    await setup();
    expect(pane('main')?.textContent).toContain('Edición');
    expect(pane('preview')?.textContent).toContain('Papel');
    expect(pane('main')?.classList).not.toContain('hidden');
    expect(pane('preview')?.classList).toContain('hidden');
    expect(pane('preview')?.classList).toContain('lg:block');

    (root().querySelector('[data-testid="template-editor-view-preview"] button') as HTMLButtonElement).click();
    await settle();
    expect(pane('main')?.classList).toContain('hidden');
    expect(pane('preview')?.classList).not.toContain('hidden');
  });

  it('opens and closes the side panel as a third column', async () => {
    await setup();
    expect(pane('side')).toBeNull();

    (root().querySelector('[data-testid="template-editor-panel-variables"] button') as HTMLButtonElement).click();
    await settle();
    expect(host().sidePanel()).toBe('variables');
    expect(pane('side')?.getAttribute('aria-label')).toBe('Variables');
    expect(pane('side')?.textContent).toContain('Variables');
    // On a phone the panel takes the place of the edit pane.
    expect(pane('main')?.classList).toContain('hidden');

    (root().querySelector('[data-testid="template-editor-side-close"] button') as HTMLButtonElement).click();
    await settle();
    expect(host().sidePanel()).toBeNull();
    expect(pane('side')).toBeNull();
  });

  it('keeps a started side panel (the Vex chat) mounted but hidden while closed (QUI-1199 P13)', async () => {
    await setup();
    host().keepSide.set(true);
    host().sidePanel.set('vex');
    await settle();
    const side = pane('side')!;
    expect(side.getAttribute('aria-label')).toBe('Diseñar con Vex');
    expect(side.classList).toContain('flex');

    host().sidePanel.set(null);
    await settle();
    expect(pane('side')).toBe(side);
    expect(side.classList).toContain('hidden');
    expect(side.getAttribute('aria-hidden')).toBe('true');
    expect(side.textContent).toContain('Variables');
    expect(pane('main')?.classList).not.toContain('hidden');
  });

  it('shows loading and error states in place of the body', async () => {
    await setup();
    host().loading.set(true);
    await settle();
    expect(root().querySelector('[aria-label="Cargando el editor"]')).not.toBeNull();
    expect(pane('main')).toBeNull();

    host().loading.set(false);
    host().error.set('La plantilla no existe.');
    await settle();
    expect(root().textContent).toContain('No pudimos abrir la plantilla');
    buttonByText('Reintentar')!.click();
    expect(host().retries).toBe(1);
  });

  it('lists the invalid variables above the edit column and opens Variables from the notice', async () => {
    await setup();
    expect(root().querySelector('[data-testid="template-editor-variable-issues"]')).toBeNull();

    const issue: TemplateVariableIssue = { key: 'orden.numero', field: 'body', index: 0, line: 1, column: 1, message: 'No existe' };
    host().issues.set([issue, { ...issue, index: 9 }, { ...issue, key: 'cliente.apodo', index: 20 }]);
    await settle();
    const notice = root().querySelector('[data-testid="template-editor-variable-issues"]') as HTMLElement;
    expect(notice.getAttribute('role')).toBe('alert');
    expect(notice.textContent).toContain('Hay 3 variables que no existen.');
    const keys = Array.from(notice.querySelectorAll('li')).map((li) => li.textContent?.trim());
    expect(keys).toEqual(['orden.numero', 'cliente.apodo']);

    (notice.querySelector('[data-testid="template-editor-variable-issues-open"] button') as HTMLButtonElement).click();
    await settle();
    expect(host().sidePanel()).toBe('variables');
  });

  it('r11 H3 · says when the variable check could not answer and retries it', async () => {
    await setup();
    const notice = () => root().querySelector('[data-testid="template-editor-variable-check-unavailable"]') as HTMLElement | null;
    expect(notice()).toBeNull();

    host().checkUnavailable.set(true);
    await settle();
    expect(notice()?.textContent).toContain('No pudimos revisar las variables.');
    (notice()!.querySelector('[data-testid="template-editor-variable-check-retry"] button') as HTMLButtonElement).click();
    expect(host().checkRetries).toBe(1);

    // Marked issues (a 422 of the save) take its place.
    const issue: TemplateVariableIssue = { key: 'orden.numero', field: 'body', index: 0, line: 1, column: 1, message: 'No existe' };
    host().issues.set([issue]);
    await settle();
    expect(notice()).toBeNull();
    expect(root().querySelector('[data-testid="template-editor-variable-issues"]')).not.toBeNull();
  });

  it('shows inherited variables apart, as a calm status that does not ask to fix them to save (r5 H10)', async () => {
    await setup();
    const legacy: TemplateVariableIssue = {
      key: 'order.order_number', field: 'body', index: 0, line: 1, column: 1, message: 'No existe', legacy: true,
    };
    host().issues.set([legacy]);
    await settle();
    expect(root().querySelector('[data-testid="template-editor-variable-issues"]')).toBeNull();
    const note = root().querySelector('[data-testid="template-editor-variable-legacy"]') as HTMLElement;
    expect(note.getAttribute('role')).toBe('status');
    expect(note.textContent).toContain('Hay 1 variable heredada que ya no existe.');
    expect(note.textContent).toContain('No impiden guardar');
    expect(note.textContent).not.toContain('Corrígelas para poder guardar');

    host().issues.set([legacy, { ...legacy, key: 'cliente.apodo', index: 5, legacy: false }]);
    await settle();
    const alert = root().querySelector('[data-testid="template-editor-variable-issues"]') as HTMLElement;
    expect(alert.textContent).toContain('Hay 1 variable que no existe.');
    expect(Array.from(alert.querySelectorAll('li')).map((li) => li.textContent?.trim())).toEqual(['cliente.apodo']);
    expect(root().querySelector('[data-testid="template-editor-variable-legacy"]')).not.toBeNull();
  });

  it('never opens a side panel the page refuses: no empty Vex panel behind a plan notice (r5 H7)', async () => {
    await setup();
    host().rejectVex = true;
    buttonByText('Diseñar con Vex')!.click();
    await settle();
    expect(host().sidePanel()).toBeNull();
    expect(root().querySelector('aside')).toBeNull();

    buttonByText('Variables')!.click();
    await settle();
    expect(host().sidePanel()).toBe('variables');
    expect(root().querySelector('aside')).not.toBeNull();
  });

  it('switches a phone to Vista previa when Vex proposes, and leaves desktop alone', async () => {
    const phone = spyOn(window, 'matchMedia').and.returnValue({ matches: true } as MediaQueryList);
    await setup();
    host().sidePanel.set('vex');
    await settle();
    host().proposal.set(true);
    await settle();
    expect(host().sidePanel()).toBeNull();
    expect(host().mobileView()).toBe('preview');

    phone.and.returnValue({ matches: false } as MediaQueryList);
    host().proposal.set(false);
    host().mobileView.set('edit');
    host().sidePanel.set('vex');
    await settle();
    host().proposal.set(true);
    await settle();
    expect(host().sidePanel()).toBe('vex');
    expect(host().mobileView()).toBe('edit');
  });

  it('keeps the side panel as a third column only from 1280 px', async () => {
    await setup();
    host().sidePanel.set('variables');
    await settle();
    const grid = pane('main')!.parentElement!;
    expect(grid.className).toContain('xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_340px]');
    expect(grid.className).not.toContain('lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_320px]');
    expect(pane('side')!.className).toContain('lg:max-xl:fixed');
  });
  describe('floating side panel (1024-1279 px, H13)', () => {
    function floatingAt(matches: boolean) {
      return spyOn(window, 'matchMedia').and.callFake(
        (query: string) =>
          ({
            matches: query.includes('1279') ? matches : false,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
          }) as unknown as MediaQueryList,
      );
    }

    const opener = () => fixture.nativeElement.querySelector('[data-testid="template-editor-panel-variables"] button') as HTMLButtonElement;
    const side = () => pane('side') as HTMLElement;
    const escape = () => side().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

    it('is a labelled modal dialog that takes focus, closes with Escape and returns focus to its opener', async () => {
      floatingAt(true);
      await setup();
      const button = opener();
      button.focus();
      button.click();
      await settle();

      expect(side().getAttribute('role')).toBe('dialog');
      expect(side().getAttribute('aria-modal')).toBe('true');
      expect(side().getAttribute('aria-label')).toBe('Variables');
      expect(document.activeElement).toBe(side());

      escape();
      await settle();
      expect(host().sidePanel()).toBeNull();
      expect(document.activeElement).toBe(button);
    });

    it('keeps Tab inside the floating panel', async () => {
      floatingAt(true);
      await setup();
      opener().click();
      await settle();
      const close = side().querySelector('[data-testid="template-editor-side-close"] button') as HTMLButtonElement;
      close.focus();
      const tab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
      side().dispatchEvent(tab);
      expect(tab.defaultPrevented).toBeTrue();
      expect(side().contains(document.activeElement)).toBeTrue();
    });

    it('docked widths keep the plain complementary region: no dialog role, Escape does not close it', async () => {
      floatingAt(false);
      await setup();
      opener().click();
      await settle();

      expect(side().getAttribute('role')).toBeNull();
      expect(side().getAttribute('aria-modal')).toBeNull();
      escape();
      await settle();
      expect(host().sidePanel()).toBe('variables');
    });
  });

  /**
   * QUI-1222 S1 · Como dueño de tienda en el editor de correo, quiero que el
   * editor use todo el espacio y que «Editar / Vista previa» cambie entre los
   * dos, para tener lugar para las opciones del diseño.
   * Pasos: abrir una plantilla de correo → ver solo el editor a todo el ancho →
   * pulsar «Vista previa» → ver solo la vista previa → volver a «Editar».
   */
  describe('singlePane (QUI-1222)', () => {
    it('shows only one pane at every width and the switch is always visible', async () => {
      await setup();
      host().singlePane.set(true);
      await settle();

      const main = pane('main')!;
      const preview = pane('preview')!;
      expect(main.className).toContain('block');
      expect(main.className).not.toContain('lg:block');
      expect(preview.className).toContain('hidden');
      expect(preview.className).not.toContain('lg:block');
      const switcher = root().querySelector('[aria-label="Vista del editor"]') as HTMLElement;
      expect(switcher.classList.contains('lg:hidden')).toBeFalse();
      // One column: the edit pane takes the whole work area.
      expect(main.parentElement!.className).not.toContain('lg:grid-cols-');

      buttonByText('Vista previa')!.click();
      await settle();
      expect(host().mobileView()).toBe('preview');
      expect(pane('main')!.className).toContain('hidden');
      expect(pane('main')!.className).not.toContain('lg:block');
      expect(pane('preview')!.className).not.toContain('hidden');

      buttonByText('Editar')!.click();
      await settle();
      expect(host().mobileView()).toBe('edit');
      expect(pane('preview')!.className).toContain('hidden');
    });

    /**
     * Revisión r1 H4 · Como dueño de tienda en un computador con «Variables»
     * abierto, quiero ver cuál de «Editar / Vista previa» está activo, para
     * saber en qué vista estoy (también con lector de pantalla).
     */
    it('on a computer the active view stays pressed with a side panel open (r1 H4)', async () => {
      spyOn(window, 'matchMedia').and.callFake(
        (query: string) =>
          ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }) as unknown as MediaQueryList,
      );
      await setup();
      host().singlePane.set(true);
      host().sidePanel.set('variables');
      await settle();
      const pressed = (id: string) =>
        root().querySelector(`[data-testid="template-editor-view-${id}"] button`)!.getAttribute('aria-pressed');
      expect(pressed('edit')).toBe('true');
      expect(pressed('preview')).toBe('false');

      buttonByText('Vista previa')!.click();
      await settle();
      expect(host().sidePanel()).toBe('variables');
      expect(pressed('edit')).toBe('false');
      expect(pressed('preview')).toBe('true');
    });

    /**
     * Revisión r1 H7 · Como dueño de tienda que diseñaba abajo del correo,
     * quiero que la primera «Vista previa» empiece arriba, para ver el asunto
     * y la línea de bandeja de entrada; al volver a «Editar» sigo donde estaba.
     */
    it('the first time on «Vista previa» starts at the top and «Editar» keeps its place (r1 H7)', async () => {
      await setup();
      host().singlePane.set(true);
      await settle();
      const scroller = document.createElement('div');
      scroller.style.cssText = 'height:200px;overflow-y:auto';
      const spacer = document.createElement('div');
      spacer.style.height = '3000px';
      document.body.appendChild(scroller);
      scroller.append(root(), spacer);
      try {
        scroller.scrollTop = 900;
        buttonByText('Vista previa')!.click();
        await settle();
        expect(scroller.scrollTop).toBe(0);

        buttonByText('Editar')!.click();
        await settle();
        expect(scroller.scrollTop).toBe(900);
      } finally {
        scroller.remove();
      }
    });

    it('without singlePane keeps the side-by-side layout of print and WhatsApp', async () => {
      await setup();
      const switcher = root().querySelector('[aria-label="Vista del editor"]') as HTMLElement;
      expect(switcher.classList.contains('lg:hidden')).toBeTrue();
      // The hidden preview still shows from 1024 px, next to the edit column.
      expect(pane('preview')!.className).toContain('hidden');
      expect(pane('preview')!.className).toContain('lg:block');
      expect(pane('main')!.parentElement!.className).toContain('lg:grid-cols-');
    });
  });
});
