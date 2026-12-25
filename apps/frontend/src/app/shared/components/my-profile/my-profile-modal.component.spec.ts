import { Component, output, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { MyProfileModalComponent } from './my-profile-modal.component';
import { ModalComponent } from '../modal/modal.component';
import { ScrollableTabsComponent } from '../scrollable-tabs/scrollable-tabs.component';
import { UserUiService } from '../../services/user-ui.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';

// The real tab bodies (profile, notifications, settings) load data from the
// API; these stubs keep their selectors and outputs so the view can be tested
// on its own: which tab shows, how it reaches the URL and how it closes.
@Component({ selector: 'app-profile-modal', standalone: true, template: 'PERFIL' })
class ProfileStub {
  readonly closeRequested = output<void>();
}
@Component({ selector: 'app-my-notifications', standalone: true, template: 'NOTIFICACIONES' })
class NotificationsStub {}
@Component({ selector: 'app-settings-modal', standalone: true, template: 'PREFERENCIAS' })
class SettingsStub {
  readonly closeRequested = output<void>();
}

@Component({ selector: 'app-my-profile-start-menu', standalone: true, template: 'INICIO Y MENÚ' })
class StartMenuStub {}

describe('QUI-1214 · vista «Mi perfil» con pestañas', () => {
  let fixture: ComponentFixture<MyProfileModalComponent>;
  const requestedSection = signal<string | null>('perfil');
  let appType: string;
  let userUi: { requestedSection: typeof requestedSection; selectSection: jasmine.Spy; closeProfile: jasmine.Spy };

  async function render(): Promise<HTMLElement> {
    userUi = {
      requestedSection,
      selectSection: jasmine.createSpy('selectSection'),
      closeProfile: jasmine.createSpy('closeProfile'),
    };
    await TestBed.configureTestingModule({
      imports: [MyProfileModalComponent],
      providers: [
        { provide: UserUiService, useValue: userUi },
        { provide: AuthFacade, useValue: { getUserSettings: () => ({ app_type: appType }) } },
      ],
    })
      .overrideComponent(MyProfileModalComponent, {
        set: {
          imports: [ModalComponent, ScrollableTabsComponent, ProfileStub, NotificationsStub, SettingsStub, StartMenuStub],
        },
      })
      .compileComponents();
    fixture = TestBed.createComponent(MyProfileModalComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return document.body;
  }

  function tabLabels(host: HTMLElement): string[] {
    return Array.from(host.querySelectorAll('[role="tab"]')).map((t) => t.textContent?.trim() ?? '');
  }

  function panel(host: HTMLElement): HTMLElement {
    return host.querySelector('#my-profile-panel') as HTMLElement;
  }

  beforeEach(() => {
    appType = 'STORE_ADMIN';
    requestedSection.set('perfil');
  });

  afterEach(() => fixture?.destroy());

  it('se titula «Mi perfil» y en la tienda tiene Perfil, Notificaciones y Preferencias', async () => {
    const host = await render();
    expect(host.textContent).toContain('Mi perfil');
    expect(tabLabels(host)).toEqual(['Perfil', 'Notificaciones', 'Preferencias']);
    expect(host.textContent).not.toContain('Mis módulos');
  });

  it('en la organización no hay pestaña de Notificaciones', async () => {
    appType = 'ORG_ADMIN';
    const host = await render();
    expect(tabLabels(host)).toEqual(['Perfil', 'Preferencias']);
  });

  it('la pestaña de la URL es la que se ve', async () => {
    requestedSection.set('preferencias');
    const host = await render();
    expect(panel(host).textContent).toContain('PREFERENCIAS');
    expect(panel(host).textContent).toContain('INICIO Y MENÚ');
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain('Preferencias');

    requestedSection.set('notificaciones');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(panel(host).textContent).toContain('NOTIFICACIONES');
  });

  it('un valor desconocido en la URL muestra Perfil', async () => {
    requestedSection.set('mis-modulos');
    const host = await render();
    expect(panel(host).textContent).toContain('PERFIL');
  });

  it('tocar una pestaña la refleja en la URL', async () => {
    const host = await render();
    const tab = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((t) =>
      t.textContent?.includes('Notificaciones'),
    );
    tab!.click();
    expect(userUi.selectSection).toHaveBeenCalledWith('notificaciones');
  });

  it('cerrar desde una pestaña cierra «Mi perfil»', async () => {
    await render();
    const profile = fixture.debugElement.query((de) => de.componentInstance instanceof ProfileStub);
    (profile.componentInstance as ProfileStub).closeRequested.emit();
    expect(userUi.closeProfile).toHaveBeenCalled();
  });
});
