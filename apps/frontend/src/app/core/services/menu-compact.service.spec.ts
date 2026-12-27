import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { AuthFacade } from '../store/auth/auth.facade';
import { MenuCompactService } from './menu-compact.service';

describe('MenuCompactService (QUI-1395)', () => {
  const userId = signal<number | null>(1);

  function open(): MenuCompactService {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [{ provide: AuthFacade, useValue: { userId } }] });
    return TestBed.inject(MenuCompactService);
  }

  const clear = () => [1, 2].forEach((id) => localStorage.removeItem(`vendix:menu-compact:${id}`));
  beforeEach(() => {
    clear();
    userId.set(1);
  });
  afterEach(clear);

  it('de fábrica es amplio', () => {
    expect(open().collapsed()).toBeFalse();
  });

  it('recuerda lo elegido al volver a abrir', () => {
    open().toggle();
    expect(open().collapsed()).toBeTrue();
    open().choose(false);
    expect(open().collapsed()).toBeFalse();
    expect(localStorage.getItem('vendix:menu-compact:1')).toBeNull();
  });

  it('abrir un grupo lo amplía sin cambiar lo elegido', () => {
    const menu = open();
    menu.choose(true);
    menu.expandForNow();
    expect(menu.collapsed()).toBeFalse();
    expect(menu.compact()).toBeTrue();
    expect(open().collapsed()).toBeTrue();
    // Elegir «Compacto» otra vez lo vuelve a cerrar.
    menu.choose(true);
    expect(menu.collapsed()).toBeTrue();
  });

  it('al elegir una pantalla vuelve a lo elegido', () => {
    const menu = open();
    menu.choose(true);
    menu.expandForNow();
    menu.restore();
    expect(menu.collapsed()).toBeTrue();
    menu.choose(false);
    menu.restore();
    expect(menu.collapsed()).toBeFalse();
  });

  it('otra persona en el mismo equipo tiene el suyo', () => {
    const menu = open();
    menu.choose(true);
    userId.set(2);
    expect(menu.collapsed()).toBeFalse();
    userId.set(1);
    expect(menu.collapsed()).toBeTrue();
  });
});
