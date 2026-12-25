import { of } from 'rxjs';
import { Component, computed, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, type Routes, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { DialogService, UNSAVED_CHANGES_DIALOG } from '../../../../../shared/components/dialog/dialog.service';
import { StickyHeaderComponent } from '../../../../../shared/components/sticky-header/sticky-header.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { SettingsCenterShellComponent } from './components/settings-center-shell.component';
import { SettingsSectionsModalComponent } from './components/settings-sections-modal.component';
import { SettingsHomePage } from './pages/settings-home.page';
import { SettingsSectionPage } from './pages/settings-section.page';
import { SETTINGS_ENTRIES, SETTINGS_SECTIONS } from './settings-catalog';
import { VendixWhatsappService } from '../../my-notifications/vendix-whatsapp.service';
import { SettingsCenterService } from './settings-center.service';
import { SettingsDraftService } from './settings-draft.service';
import { SETTINGS_HOSTED_ROUTES } from './settings-hosted.routes';
import { settingsLeaveGuard } from './settings-leave.guard';
import { settingsTabGuard } from './settings-tab.guard';

const drafts = (): SettingsDraftService => TestBed.inject(SettingsDraftService);

/** A section with its own editor, the way the next units will add them. */
@Component({ standalone: true, template: `<p class="editor">{{ value() }}</p>` })
class EditorPage {
  readonly value = signal('guardado');
  readonly stored = signal('guardado');
  readonly saving = signal(false);
  readonly valid = signal(true);
  serverAccepts = true;
  serverThrows = false;

  constructor() {
    drafts().register({
      dirty: computed(() => this.value() !== this.stored()),
      saving: this.saving,
      valid: this.valid,
      save: async () => {
        if (this.serverThrows) throw new Error('sin conexión');
        if (this.serverAccepts) this.stored.set(this.value());
        return this.serverAccepts;
      },
      discard: () => this.value.set(this.stored()),
    });
  }
}

/** A screen of a module, with its own header and actions. */
@Component({
  standalone: true,
  imports: [StickyHeaderComponent],
  template: `
    <app-sticky-header title="Título del módulo" [actions]="actions" />
    <p class="module-page">Contenido</p>
  `,
})
class ModulePage {
  readonly actions = [{ id: 'new', label: 'Nuevo', variant: 'primary' as const }];
}

/** Stands for the editor of a tab. */
@Component({ standalone: true, template: `<p class="tab-page">editor</p>` })
class TabPage {}

const TAB_PAGES: Routes = SETTINGS_HOSTED_ROUTES.map(({ path, pathMatch, loadComponent, loadChildren }) => ({
  path,
  pathMatch,
  canActivate: [settingsTabGuard],
  ...(path === 'dominios'
    ? { component: ModulePage }
    : loadComponent || loadChildren
      ? { component: TabPage }
      : { children: [] }),
}));

describe('Configuración · plantilla', () => {
  let harness: RouterTestingHarness;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;
  const root = (): HTMLElement => harness.fixture.nativeElement;
  const settle = async (): Promise<void> => {
    harness.detectChanges();
    await harness.fixture.whenStable();
    harness.detectChanges();
  };
  const button = (text: string): HTMLButtonElement | undefined =>
    Array.from(root().querySelectorAll('button')).find((el) => el.textContent?.trim() === text);

  beforeEach(async () => {
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirmChoice']);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['warning']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([
          {
            path: 'admin/configuracion',
            component: SettingsCenterShellComponent,
            children: [
              { path: '', pathMatch: 'full', component: SettingsHomePage },
              { path: 'negocio', component: EditorPage, canDeactivate: [settingsLeaveGuard] },
              { path: ':section', component: SettingsSectionPage, children: TAB_PAGES },
            ],
          },
        ]),
        {
          provide: SettingsCenterService,
          useValue: {
            sections: signal(SETTINGS_SECTIONS),
            entries: signal(SETTINGS_ENTRIES),
            loadAccess: () => Promise.resolve({ sections: SETTINGS_SECTIONS }),
          },
        },
        { provide: VendixWhatsappService, useValue: { store: () => of({ available: false, enabled: false }) } },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
      ],
    });
    harness = await RouterTestingHarness.create();
  });

  const openEditor = async (): Promise<EditorPage> => {
    await harness.navigateByUrl('/admin/configuracion/negocio');
    await settle();
    const page = harness.fixture.debugElement.query((el) => el.componentInstance instanceof EditorPage);
    return page.componentInstance as EditorPage;
  };

  it('la portada lista las secciones y el buscador abre el ajuste con Enter', async () => {
    await harness.navigateByUrl('/admin/configuracion');
    await settle();
    expect(root().querySelectorAll('nav a').length).toBe(SETTINGS_SECTIONS.length);

    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    const input = root().querySelector('input')!;
    input.value = 'propina';
    input.dispatchEvent(new Event('input'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    await settle();
    expect(root().querySelector('app-settings-search-results a')?.textContent).toContain('Registrar propinas');
    input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
    expect(navigate).toHaveBeenCalledWith(
      ['/admin/configuracion/ventas/propinas'],
      jasmine.objectContaining({ queryParams: { ajuste: 'registrar-propinas' } }),
    );
  });

  it('el encabezado salta a otra sección y marca la actual', async () => {
    await harness.navigateByUrl('/admin/configuracion/ventas');
    await settle();
    const trigger = root().querySelector<HTMLButtonElement>('h1 button')!;
    expect(trigger.textContent).toContain('Ventas y POS');
    trigger.click();
    await settle();
    const options = Array.from(root().querySelectorAll<HTMLAnchorElement>('#settings-sections-menu a'));
    expect(options.length).toBe(SETTINGS_SECTIONS.length);
    expect(options.find((el) => el.getAttribute('aria-current') === 'page')?.textContent).toContain('Ventas y POS');

    options.find((el) => el.textContent?.trim() === 'Plantillas')!.click();
    await settle();
    expect(TestBed.inject(Router).url).toBe('/admin/configuracion/plantillas/plantillas-impresion');
    expect(root().querySelector('#settings-sections-menu')).toBeNull();
    expect(root().querySelector('h1 button')?.textContent).toContain('Plantillas');
  });

  it('salir del buscador con Tab cierra sus resultados', async () => {
    await harness.navigateByUrl('/admin/configuracion/ventas');
    await settle();
    const input = root().querySelector<HTMLInputElement>('header input')!;
    input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    input.value = 'propina';
    input.dispatchEvent(new Event('input'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    await settle();
    const result = root().querySelector<HTMLAnchorElement>('header app-settings-search-results a')!;
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: result }));
    await settle();
    expect(root().querySelector('header app-settings-search-results')).not.toBeNull();

    const outside = root().querySelector<HTMLElement>('[role="tab"]')!;
    result.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: outside }));
    await settle();
    expect(root().querySelector('header app-settings-search-results')).toBeNull();
  });

  it('al volver con el navegador, el desplegable no queda abierto', async () => {
    await harness.navigateByUrl('/admin/configuracion/ventas');
    await settle();
    root().querySelector<HTMLButtonElement>('h1 button')!.click();
    await settle();
    expect(root().querySelector('#settings-sections-menu')).not.toBeNull();
    await harness.navigateByUrl('/admin/configuracion/plantillas');
    await settle();
    expect(root().querySelector('#settings-sections-menu')).toBeNull();
  });

  it('cada grupo es una pestaña; la elegida queda en la dirección y abre su editor', async () => {
    const tabs = () => Array.from(root().querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const active = () => tabs().find((tab) => tab.getAttribute('aria-selected') === 'true')?.textContent?.trim();
    const url = () => TestBed.inject(Router).url;
    await harness.navigateByUrl('/admin/configuracion/ventas');
    await settle();
    expect(url()).toBe('/admin/configuracion/ventas/punto-venta');
    expect(active()).toBe('Punto de venta');
    expect(root().querySelectorAll('.tab-page').length).toBe(1);
    expect(root().querySelector('app-settings-group')).toBeNull();

    tabs().find((tab) => tab.textContent?.trim() === 'Propinas')!.click();
    await settle();
    expect(url()).toBe('/admin/configuracion/ventas/propinas');
    expect(active()).toBe('Propinas');

    // A tab still edited in its own screen lists its settings.
    await harness.navigateByUrl('/admin/configuracion/inventario?grupo=bodegas');
    await settle();
    expect(active()).toBe('Bodegas');
    expect(root().querySelectorAll('app-settings-group').length).toBe(1);
    expect(root().querySelector('.tab-page')).toBeNull();
    await harness.navigateByUrl('/admin/configuracion/plantillas');
    await settle();
    expect(tabs().map((tab) => tab.textContent?.trim())).toEqual(['Impresión', 'Impresoras', 'Correo', 'WhatsApp']);
  });

  it('una pestaña con editor lo muestra ahí mismo, sin el encabezado de su módulo', async () => {
    await harness.navigateByUrl('/admin/configuracion/legal/dominios?ajuste=dominios');
    await settle();
    expect(root().querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim()).toBe('Dominios');
    expect(root().querySelector('.module-page')?.textContent).toContain('Contenido');
    expect(root().querySelector('.embedded-frame app-sticky-header')?.textContent).not.toContain('Título del módulo');
    expect(root().querySelector('.embedded-frame app-sticky-header')?.textContent).toContain('Nuevo');
    expect(root().querySelector('app-settings-group')).toBeNull();
  });

  it('un enlace con ?ajuste abre la pestaña de ese ajuste', async () => {
    await harness.navigateByUrl('/admin/configuracion/ventas?ajuste=registrar-propinas');
    await settle();
    expect(TestBed.inject(Router).url).toBe('/admin/configuracion/ventas/propinas?ajuste=registrar-propinas');

    await harness.navigateByUrl('/admin/configuracion/inventario?ajuste=bodegas');
    await settle();
    const marked = root().querySelectorAll('[data-highlighted]');
    expect(marked.length).toBe(1);
    expect(marked[0].textContent).toContain('Bodegas');
  });

  it('la pestaña de otra sección vuelve a la sección pedida', async () => {
    await harness.navigateByUrl('/admin/configuracion/ventas/marca');
    await settle();
    expect(TestBed.inject(Router).url).toBe('/admin/configuracion/ventas/punto-venta');
  });

  it('la barra solo está con cambios; Descartar restaura y Guardar la retira', async () => {
    const page = await openEditor();
    expect(button('Guardar cambios')).toBeUndefined();

    page.value.set('nuevo');
    await settle();
    button('Descartar')!.click();
    await settle();
    expect(page.value()).toBe('guardado');
    expect(button('Guardar cambios')).toBeUndefined();

    page.value.set('nuevo');
    await settle();
    button('Guardar cambios')!.click();
    await settle();
    expect(page.stored()).toBe('nuevo');
    expect(button('Guardar cambios')).toBeUndefined();
  });

  it('no deja guardar un valor inválido, y si el guardado falla el cambio sigue en pantalla', async () => {
    const page = await openEditor();
    page.value.set('malo');
    page.valid.set(false);
    await settle();
    expect(button('Guardar cambios')!.disabled).toBeTrue();
    expect(await drafts().save()).toBeFalse();

    page.valid.set(true);
    page.serverAccepts = false;
    await settle();
    button('Guardar cambios')!.click();
    await settle();
    expect(page.value()).toBe('malo');
    expect(button('Guardar cambios')).toBeDefined();

    page.serverThrows = true;
    spyOn(console, 'error');
    expect(await drafts().save()).toBeFalse();
    expect(page.value()).toBe('malo');
  });

  describe('salir con cambios', () => {
    const leave = async (): Promise<string> => {
      await harness.navigateByUrl('/admin/configuracion/plantillas').catch(() => undefined);
      return TestBed.inject(Router).url;
    };

    it('sin cambios no pregunta', async () => {
      await openEditor();
      expect(await leave()).toBe('/admin/configuracion/plantillas/plantillas-impresion');
      expect(dialog.confirmChoice).not.toHaveBeenCalled();
    });

    it('cerrar el aviso se queda, con el cambio intacto', async () => {
      const page = await openEditor();
      page.value.set('nuevo');
      dialog.confirmChoice.and.resolveTo('dismiss');
      expect(await leave()).toBe('/admin/configuracion/negocio');
      expect(dialog.confirmChoice).toHaveBeenCalledOnceWith(jasmine.anything(), UNSAVED_CHANGES_DIALOG);
      expect(page.value()).toBe('nuevo');
    });

    it('«Guardar» guarda y sale; si falla, se queda', async () => {
      const page = await openEditor();
      page.value.set('nuevo');
      dialog.confirmChoice.and.resolveTo('confirm');
      page.serverAccepts = false;
      expect(await leave()).toBe('/admin/configuracion/negocio');
      page.serverAccepts = true;
      expect(await leave()).toBe('/admin/configuracion/plantillas/plantillas-impresion');
      expect(page.stored()).toBe('nuevo');
    });

    it('«Guardar» con un valor inválido se queda y dice por qué', async () => {
      const page = await openEditor();
      page.value.set('malo');
      page.valid.set(false);
      dialog.confirmChoice.and.resolveTo('confirm');
      expect(await leave()).toBe('/admin/configuracion/negocio');
      expect(toast.warning).toHaveBeenCalledTimes(1);
      expect(page.value()).toBe('malo');
    });

    it('«Salir sin guardar» sale y no deja cambios pendientes', async () => {
      const page = await openEditor();
      page.value.set('nuevo');
      dialog.confirmChoice.and.resolveTo('cancel');
      expect(await leave()).toBe('/admin/configuracion/plantillas/plantillas-impresion');
      expect(page.stored()).toBe('guardado');
      expect(drafts().dirty()).toBeFalse();
    });
  });

  it('el modal muestra las secciones y se cierra al elegir una', async () => {
    const fixture = TestBed.createComponent(SettingsSectionsModalComponent);
    fixture.componentInstance.isOpen.set(true);
    await fixture.whenStable();
    const links = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll<HTMLAnchorElement>('nav a'));
    expect(links.length).toBe(SETTINGS_SECTIONS.length);
    links.find((link) => link.textContent?.includes('Ventas y POS'))!.click();
    await fixture.whenStable();
    expect(fixture.componentInstance.isOpen()).toBeFalse();
    expect(TestBed.inject(Router).url).toBe('/admin/configuracion/ventas/punto-venta');
  });
});
