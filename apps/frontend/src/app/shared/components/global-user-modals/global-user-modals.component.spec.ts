import { Component, signal } from '@angular/core';
import { ComponentFixture, DeferBlockState, TestBed } from '@angular/core/testing';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { UserUiService } from '../../services/user-ui.service';
import { MyProfileModalComponent } from '../my-profile/my-profile-modal.component';
import { GlobalUserModalsComponent } from './global-user-modals.component';

@Component({ selector: 'app-my-profile-modal', standalone: true, template: 'MI PERFIL' })
class MyProfileStub {}

describe('GlobalUserModalsComponent · «Mi perfil» se descarga aparte', () => {
  let fixture: ComponentFixture<GlobalUserModalsComponent>;
  const isProfileOpen = signal(false);
  const isAuthenticated = signal(true);
  const currentPath = signal('/admin/pos');

  const text = async () => {
    await fixture.whenStable();
    return (fixture.nativeElement as HTMLElement).textContent!.trim();
  };

  beforeEach(() => {
    isProfileOpen.set(false);
    isAuthenticated.set(true);
    currentPath.set('/admin/pos');
    TestBed.configureTestingModule({
      imports: [GlobalUserModalsComponent],
      providers: [
        { provide: UserUiService, useValue: { isProfileOpen, currentPath } },
        { provide: AuthFacade, useValue: { isAuthenticated } },
      ],
    }).overrideComponent(GlobalUserModalsComponent, {
      remove: { imports: [MyProfileModalComponent] },
      add: { imports: [MyProfileStub] },
    });
    fixture = TestBed.createComponent(GlobalUserModalsComponent);
  });

  it('abre, cierra y vuelve a abrir', async () => {
    expect(await text()).toBe('');
    isProfileOpen.set(true);
    // El código baja aparte: se espera a que llegue.
    for (let i = 0; i < 100 && !(await text()); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await text()).toBe('MI PERFIL');
    isProfileOpen.set(false);
    expect(await text()).toBe('');
    isProfileOpen.set(true);
    expect(await text()).toBe('MI PERFIL');
  });

  it('sin sesión o fuera del panel no aparece', async () => {
    isProfileOpen.set(true);
    isAuthenticated.set(false);
    expect(await text()).toBe('');
    isAuthenticated.set(true);
    currentPath.set('/account');
    expect(await text()).toBe('');
  });

  it('mientras baja su código muestra que está cargando', async () => {
    await fixture.whenStable();
    const [block] = await fixture.getDeferBlocks();
    await block.render(DeferBlockState.Loading);
    expect(fixture.nativeElement.querySelector('[role="status"]')).not.toBeNull();
  });
});
