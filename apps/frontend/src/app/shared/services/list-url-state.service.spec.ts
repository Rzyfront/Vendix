import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { StickyHeaderComponent } from '../components/sticky-header/sticky-header.component';
import {
  ListUrlConfig,
  ListUrlStateService,
  lastPageIfEmptied,
  urlDate,
  urlId,
  urlOneOf,
} from './list-url-state.service';

const CONFIG: ListUrlConfig = {
  path: '/lista',
  rules: {
    status: urlOneOf(['draft', 'received']),
    account: urlId(true),
    date_from: urlDate(),
  },
};

@Component({ standalone: true, template: '' })
class ListPage {}

@Component({
  standalone: true,
  imports: [StickyHeaderComponent],
  template: `<app-sticky-header title="Detalle" [showBackButton]="true" backRoute="/lista" />`,
})
class DetailPage {}

describe('ListUrlStateService (QUI-1331)', () => {
  let service: ListUrlStateService;
  let router: Router;
  let harness: RouterTestingHarness;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([
          { path: 'lista', component: ListPage },
          { path: 'lista/:id', component: DetailPage },
        ]),
      ],
    });
    service = TestBed.inject(ListUrlStateService);
    router = TestBed.inject(Router);
    harness = await RouterTestingHarness.create();
  });

  const clickBack = async () => {
    harness.routeNativeElement!.querySelector<HTMLElement>('app-sticky-header app-button button')!.click();
    await harness.fixture.whenStable();
    return router.url;
  };

  it('lee lo válido e ignora lo que no lo es', async () => {
    await harness.navigateByUrl(
      '/lista?search=ana&status=nada&account=3&account=x&date_from=2026-02-31&page=4',
    );
    expect(service.read(CONFIG)).toEqual({ search: 'ana', page: 4, values: { account: ['3'] } });
  });

  it('escribe en la URL, respeta parámetros ajenos y quita lo que ya no aplica', async () => {
    await harness.navigateByUrl('/lista?otro=1');
    service.write(CONFIG, {
      search: 'ana',
      page: 2,
      values: { status: 'draft', account: ['3', '4'], date_from: '2026-12-01T08:00' },
    });
    await harness.fixture.whenStable();
    expect(router.parseUrl(router.url).queryParams).toEqual({
      otro: '1', search: 'ana', status: 'draft', account: ['3', '4'],
      date_from: '2026-12-01T08:00', page: '2',
    });

    service.write(CONFIG, { search: '', page: 1, values: {} });
    await harness.fixture.whenStable();
    expect(router.url).toBe('/lista?otro=1');
  });

  it('«Volver» del detalle regresa a la lista con sus filtros', async () => {
    await harness.navigateByUrl('/lista');
    service.read(CONFIG);
    service.write(CONFIG, { search: '', page: 3, values: { status: 'draft' } });
    await harness.fixture.whenStable();
    await harness.navigateByUrl('/lista/9');
    expect(await clickBack()).toBe('/lista?status=draft&page=3');
  });

  it('entrar de nuevo al listado desde el menú lo deja limpio', async () => {
    await harness.navigateByUrl('/lista?status=draft');
    service.read(CONFIG);
    await harness.navigateByUrl('/lista');
    service.read(CONFIG);
    await harness.navigateByUrl('/lista/9');
    expect(await clickBack()).toBe('/lista');
  });
});

describe('lastPageIfEmptied', () => {
  it('solo cambia de página si la pedida se vació y hay una anterior con filas', () => {
    expect(lastPageIfEmptied(0, 20, 3, 10)).toBe(2);
    expect(lastPageIfEmptied(0, 1, 3, 10)).toBe(1);
    expect(lastPageIfEmptied(4, 24, 3, 10)).toBeNull();
    // Lista vacía, página que existe y servidor que no dijo el total.
    expect(lastPageIfEmptied(0, 0, 3, 10)).toBeNull();
    expect(lastPageIfEmptied(0, 20, 2, 10)).toBeNull();
    expect(lastPageIfEmptied(0, undefined, 3, 10)).toBeNull();
    expect(lastPageIfEmptied(0, 20, 3, undefined)).toBeNull();
  });
});
