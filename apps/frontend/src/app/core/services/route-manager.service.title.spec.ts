import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Title } from '@angular/platform-browser';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { Actions } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { NEVER } from 'rxjs';
import { AppType } from '../models/environment.enum';
import {
  NEUTRAL_DOCUMENT_TITLE,
  VENDIX_DOCUMENT_TITLE,
} from '../utils/vendix-document-title.util';
import type { AppConfig } from './app-config.service';
import { RouteManagerService } from './route-manager.service';

@Component({ template: '' })
class BlankComponent {}

/** Como las páginas con metadatos: guarda el título que encuentra y lo devuelve al salir. */
@Component({ template: '' })
class PageWithTitleComponent {
  static previous = '';
  constructor(title: Title) {
    PageWithTitleComponent.previous = title.getTitle();
    title.setTitle('Términos | Vendix');
  }
}

describe('RouteManagerService — título de las pantallas de Vendix', () => {
  let title: Title;
  let originalTitle: string;
  let harness: RouterTestingHarness;
  let manager: RouteManagerService;

  const config = (environment: AppType): AppConfig =>
    ({
      environment,
      domainConfig: { environment },
      routes: [
        { path: '', pathMatch: 'full', component: BlankComponent },
        { path: 'onboarding', component: BlankComponent },
        { path: 'catalog', component: BlankComponent },
        { path: 'legal/terminos', component: PageWithTitleComponent },
      ],
    }) as unknown as AppConfig;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: Actions, useValue: new Actions(NEVER) },
        { provide: Store, useValue: {} },
      ],
    });
    title = TestBed.inject(Title);
    originalTitle = title.getTitle();
    title.setTitle(NEUTRAL_DOCUMENT_TITLE);
    manager = TestBed.inject(RouteManagerService);
    harness = await RouterTestingHarness.create();
  });

  afterEach(() => title.setTitle(originalTitle));

  it('/onboarding abierto directo en un panel muestra el título de Vendix', async () => {
    manager.configureDynamicRoutes(config(AppType.ORG_ADMIN));
    await harness.navigateByUrl('/onboarding');
    expect(title.getTitle()).toBe(VENDIX_DOCUMENT_TITLE);
  });

  it('el título queda listo antes de crear la página, que lo guarda para restaurarlo', async () => {
    manager.configureDynamicRoutes(config(AppType.VENDIX_LANDING));
    await harness.navigateByUrl('/legal/terminos');
    expect(PageWithTitleComponent.previous).toBe(VENDIX_DOCUMENT_TITLE);
    expect(title.getTitle()).toBe('Términos | Vendix');
  });

  it('una tienda conserva el título neutro hasta poner el suyo', async () => {
    manager.configureDynamicRoutes(config(AppType.STORE_ECOMMERCE));
    await harness.navigateByUrl('/catalog');
    expect(title.getTitle()).toBe(NEUTRAL_DOCUMENT_TITLE);
  });

  it('al pasar de una tienda a su panel usa el entorno nuevo', async () => {
    manager.configureDynamicRoutes(config(AppType.STORE_ECOMMERCE));
    await harness.navigateByUrl('/catalog');
    manager.replaceRoutes(config(AppType.STORE_ADMIN));
    await TestBed.inject(Router).navigateByUrl('/legal/terminos');
    expect(PageWithTitleComponent.previous).toBe(VENDIX_DOCUMENT_TITLE);
  });
});
