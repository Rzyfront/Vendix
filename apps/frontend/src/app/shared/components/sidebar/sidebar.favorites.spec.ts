import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { ToastService } from '../toast/toast.service';
import { MenuItem, SidebarComponent } from './sidebar.component';

describe('Sidebar · favoritos y menú compacto (QUI-1395)', () => {
  const pos: MenuItem = { label: 'Punto de Venta', icon: 'store', route: '/admin/pos' };
  const tables: MenuItem = { label: 'Mesas', icon: 'store', route: '/admin/restaurant-ops/tables' };
  let fixture: ComponentFixture<SidebarComponent>;

  async function render(inputs: Record<string, unknown>): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [SidebarComponent],
      providers: [
        provideRouter([]),
        { provide: MenuFilterService, useValue: {} },
        { provide: ToastService, useValue: {} },
      ],
    });
    fixture = TestBed.createComponent(SidebarComponent);
    fixture.componentRef.setInput('menuItems', [pos, { label: 'Restaurante', icon: 'store', children: [tables] }]);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.componentInstance.isMobile.set(false);
    fixture.detectChanges();
    await fixture.whenStable();
    return fixture.nativeElement;
  }

  it('sin favoritos el menú queda como siempre', async () => {
    const host = await render({});
    expect(host.querySelector('[data-testid="sidebar-favorites"]')).toBeNull();
    expect(host.querySelector('.menu-item')?.hasAttribute('title')).toBeFalse();
  });

  it('los favoritos van de primeros y las pantallas siguen en su lugar', async () => {
    const host = await render({ favorites: [tables, pos] });
    const nav = host.querySelector('nav')!;
    const favorites = nav.firstElementChild!;
    expect(favorites.getAttribute('data-testid')).toBe('sidebar-favorites');
    expect(Array.from(favorites.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual([
      '/admin/restaurant-ops/tables',
      '/admin/pos',
    ]);
    expect(nav.querySelectorAll('a[href="/admin/pos"]').length).toBe(2);
  });

  it('compacto, cada ícono dice su nombre', async () => {
    const host = await render({ favorites: [tables], collapsed: true });
    expect(Array.from(host.querySelectorAll('.menu-item')).map((el) => el.getAttribute('title'))).toEqual([
      'Mesas',
      'Punto de Venta',
      'Restaurante',
    ]);
  });
});
