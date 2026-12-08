import { Component, signal } from '@angular/core';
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
      [(sidePanel)]="sidePanel"
      [keepSideMounted]="keepSide()"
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
  readonly panels: TemplateEditorSidePanel[] = [
    { id: 'variables', label: 'Variables', icon: 'code' },
    { id: 'vex', label: 'Diseñar con Vex', icon: 'sparkles' },
  ];
  saves = 0;
  retries = 0;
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

  it('emits the editor buttons and the «Más» menu items', async () => {
    await setup();
    buttonByText('Prueba de impresión')!.click();
    (root().querySelector('[data-testid="template-editor-menu"]')!.closest('button') as HTMLButtonElement).click();
    await settle();
    (root().querySelector('[data-testid="template-editor-action-history"]') as HTMLButtonElement).click();
    expect(host().actions).toEqual(['test-print', 'history']);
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
});
