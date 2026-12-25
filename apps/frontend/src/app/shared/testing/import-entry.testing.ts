import { Provider, EnvironmentProviders, provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { environment } from '../../../environments/environment';
import { AuthFacade } from '../../core/store/auth/auth.facade';
import { IMPORT_ENABLED_SCOPE } from '../constants/import-decisions';
import { CurrencyFormatService } from '../pipes/currency';

/**
 * Helpers for the specs of the lists that offer «Importar» (u5-08): the real
 * options menu, the real notice and the real launcher over a fake session.
 */
export const IMPORTS_USE = 'store:imports:use';
export const IMPORT_HISTORY_URL = `${environment.apiUrl}/store/imports/history`;

/** `permissions` are the ones of the fake session; the store is always 3 and the person 7. */
export function importEntryProviders(permissions: readonly string[]): (Provider | EnvironmentProviders)[] {
  return [
    provideZonelessChangeDetection(),
    provideRouter([]),
    provideHttpClient(),
    provideHttpClientTesting(),
    {
      provide: AuthFacade,
      useValue: {
        userId: signal(7),
        userStore: signal({ id: 3 }),
        userOrganization: signal({ id: 1 }),
        selectedAppType: signal('STORE_ADMIN'),
        userPermissions: signal([...permissions]),
        hasPermission: (permission: string) => permissions.includes(permission),
        hasAnyPermission: (some: readonly string[]) => some.some((permission) => permissions.includes(permission)),
        isOwner: () => false,
        ownerFlag: signal(false),
        isHospitality: signal(false),
      },
    },
    {
      provide: CurrencyFormatService,
      useValue: { loadCurrency: () => undefined, format: String, currencySymbol: signal('$') },
    },
  ];
}

/** Turns on «Importar» in these modules, as a later phase will. Returns how to undo it. */
export function launchTargets(targets: readonly string[]): () => void {
  const before = IMPORT_ENABLED_SCOPE.launch_targets;
  IMPORT_ENABLED_SCOPE.launch_targets = targets;
  return () => (IMPORT_ENABLED_SCOPE.launch_targets = before);
}

export async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
  fixture.detectChanges();
  await new Promise((resolve) => setTimeout(resolve, 0));
  fixture.detectChanges();
}

/** Opens «Acciones» and returns its items as the person sees them. */
export async function openActionsMenu(fixture: ComponentFixture<unknown>): Promise<HTMLButtonElement[]> {
  const root = fixture.nativeElement as HTMLElement;
  const items = () => Array.from(root.querySelectorAll<HTMLButtonElement>('.actions-list .action-item'));
  if (items().length === 0) {
    root.querySelector<HTMLButtonElement>('.actions-trigger')!.click();
    await settle(fixture);
  }
  return items();
}

export const menuLabels = (items: readonly HTMLElement[]): string[] =>
  items.map((item) => item.textContent!.trim());

export async function chooseAction(fixture: ComponentFixture<unknown>, label: string): Promise<void> {
  const item = (await openActionsMenu(fixture)).find((button) => button.textContent!.trim() === label);
  if (!item) throw new Error(`«${label}» no está en el menú`);
  item.click();
  await settle(fixture);
}

/** «Importar» outside a menu (`app-import-button`, §14.2 rules 3 and 4). */
export const importButton = (root: HTMLElement): HTMLButtonElement | null =>
  root.querySelector<HTMLButtonElement>('app-import-button button');

/** Accessible names of the buttons of the search bar, in the order they are seen. */
export const barButtons = (root: HTMLElement): string[] =>
  Array.from(root.querySelectorAll<HTMLButtonElement>('app-list-search-bar app-button button, app-list-search-bar .actions-trigger'))
    .map((button) => button.getAttribute('aria-label') || button.textContent!.trim().replace(/\s+/g, ' '));

/** Icon of a button, by its registered name. */
export const iconOf = (button: Element): string | null =>
  button.querySelector('app-icon')?.getAttribute('name') ?? null;

/** Answers `GET store/imports/history?active=true`; returns how many requests there were. */
export function answerActive(locks: readonly { lock_type: string; status: string; public_id?: string }[]): number {
  const requests = TestBed.inject(HttpTestingController).match(
    (request) => request.url === IMPORT_HISTORY_URL && request.params.get('active') === 'true',
  );
  for (const request of requests) request.flush({ data: locks });
  return requests.length;
}

export const importNotice = (root: HTMLElement): HTMLElement | null =>
  root.querySelector<HTMLElement>('.dismissible-banner');

export const runningLine = (root: HTMLElement): HTMLElement | null =>
  root.querySelector<HTMLElement>('p[role="status"]');
