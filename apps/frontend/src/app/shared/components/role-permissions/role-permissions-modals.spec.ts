import { Type, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';

import { PermissionTreeSelectorComponent } from '../../../private/modules/organization/roles/components/permission-tree-selector.component';
import { PaginatedPermissionsResponse } from '../../../private/modules/organization/roles/interfaces/role.interface';
import { OrgRolesService } from '../../../private/modules/organization/roles/services/org-roles.service';
import { StoreRolePermissionsModalComponent } from '../../../private/modules/store/settings/roles/components/store-role-permissions-modal.component';
import { StoreRolesService } from '../../../private/modules/store/settings/roles/services/store-roles.service';
import { DialogService } from '../dialog/dialog.service';
import { ToastService } from '../toast/toast.service';

const HIDDEN = 900;
const PERMISSIONS = [
  { id: 1, name: 'store:payments:view', status: 'active' },
  { id: 2, name: 'store:orders:order_flow:create', status: 'active' },
  { id: 3, name: 'store:orders:return_orders:create', status: 'active' },
  { id: 4, name: 'store:brands:read', status: 'active' },
  { id: 10, name: 'store:customers:read', status: 'active' },
  { id: 11, name: 'store:reviews:read', status: 'active' },
  { id: 5, name: 'store:sin_clasificar', description: 'Permiso nuevo', status: 'active' },
];
const page = (data: unknown[]) => of({ data } as unknown as PaginatedPermissionsResponse);
const access = (permission_ids: number[]) => of({ permission_ids, people_count: 1 });
const role = (scope: string, id = 7) => ({ id, name: 'Cajero', scope, _count: { user_roles: 5 } });

describe('pantallas de permisos de un rol (QUI-1393)', () => {
  let confirm: jasmine.Spy;
  let storeService: jasmine.SpyObj<StoreRolesService>;
  let orgService: jasmine.SpyObj<OrgRolesService>;
  let element: HTMLElement;
  let fixture: ComponentFixture<unknown>;

  beforeEach(() => {
    confirm = jasmine.createSpy('confirm').and.resolveTo(true);
    storeService = jasmine.createSpyObj<StoreRolesService>([
      'getAvailablePermissions',
      'getRolePermissions',
      'assignPermissions',
      'removePermissions',
    ]);
    storeService.getAvailablePermissions.and.returnValue(of(PERMISSIONS));
    storeService.getRolePermissions.and.returnValue(
      of({ role_id: 7, permission_ids: [1, 5, HIDDEN], total_permissions: 3, people_count: 4 }),
    );
    storeService.assignPermissions.and.returnValue(of({}));
    storeService.removePermissions.and.returnValue(of({}));
    orgService = jasmine.createSpyObj<OrgRolesService>(['getPermissions', 'getRoleAccess']);
    orgService.getPermissions.and.returnValue(page(PERMISSIONS));
    orgService.getRoleAccess.and.returnValue(access([1, 5, HIDDEN]));

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: DialogService, useValue: { confirm } },
        { provide: ToastService, useValue: jasmine.createSpyObj(['success', 'error', 'info']) },
        { provide: StoreRolesService, useValue: storeService },
        { provide: OrgRolesService, useValue: orgService },
      ],
    });
  });

  async function open<T>(component: Type<T>, value: unknown): Promise<ComponentFixture<T>> {
    const created = TestBed.createComponent(component);
    created.componentRef.setInput('role', value);
    created.componentRef.setInput('isOpen', true);
    await created.whenStable();
    fixture = created;
    element = created.nativeElement;
    return created;
  }

  const cardOf = (name: string): HTMLElement =>
    [...element.querySelectorAll<HTMLElement>('app-role-permission-card')].find(
      (card) => card.querySelector('.name')?.textContent === name,
    )!;
  const button = (root: HTMLElement, text: string): HTMLButtonElement =>
    [...root.querySelectorAll('button')].find((found) => found.textContent?.trim() === text)!;
  const click = async (target: HTMLElement): Promise<void> => {
    target.click();
    await fixture.whenStable();
  };
  const levelOf = (name: string): string | undefined =>
    cardOf(name)
      .querySelector('.levels-wide [aria-pressed=true]')
      ?.textContent?.trim();

  it('abre con las tarjetas contraídas, su conteo, su nivel y las personas', async () => {
    await open(StoreRolePermissionsModalComponent, role('store'));
    expect(element.querySelectorAll('.row').length).toBe(0);
    expect(cardOf('Órdenes').querySelector('.pill')?.textContent).toBe('1 de 3');
    expect(levelOf('Órdenes')).toBe('Solo ver');
    expect(levelOf('Productos')).toBe('Nada');
    expect(cardOf('Otros')).toBeTruthy();
    expect(element.querySelector('.people')?.textContent).toContain('4 personas');
  });

  it('organización: cuenta personas, no asignaciones', async () => {
    await open(PermissionTreeSelectorComponent, role('organization'));
    expect(element.querySelector('.people')?.textContent).toContain('1 persona');
  });

  it('avisa lo que «Solo ver» no incluye, también antes de apagarlo', async () => {
    await open(StoreRolePermissionsModalComponent, role('store'));
    const customers = cardOf('Clientes');
    expect(button(customers, 'Solo ver').title).toContain('Ver clientes y atender la fila');
    await click(customers.querySelector<HTMLElement>('.main')!);
    expect(customers.querySelector('.left-out')?.textContent).toContain(
      'Ver clientes y atender la fila',
    );
    await click(
      [...customers.querySelectorAll<HTMLElement>('.row')].find((row) =>
        row.textContent?.includes('Ver clientes y atender la fila'),
      )!,
    );
    expect(levelOf('Clientes')).toBe('A medida');
    await click(button(customers, 'Solo ver'));
    expect(confirm.calls.mostRecent().args[0].message).toContain(
      'También se apaga: Ver clientes y atender la fila.',
    );
    expect(levelOf('Clientes')).toBe('Solo ver');
  });

  it('no ofrece «Solo ver» cuando sería lo mismo que «Todo»', async () => {
    await open(StoreRolePermissionsModalComponent, role('store'));
    expect(button(cardOf('Productos'), 'Solo ver')).toBeUndefined();
    expect(button(cardOf('Productos'), 'Todo')).toBeTruthy();
    expect(cardOf('Productos').querySelector('.left-out')).toBeNull();
  });

  it('tienda: guardar sin tocar nada no manda nada', async () => {
    await open(StoreRolePermissionsModalComponent, role('store'));
    await click(button(element, 'Guardar Permisos'));
    expect(storeService.assignPermissions).not.toHaveBeenCalled();
    expect(storeService.removePermissions).not.toHaveBeenCalled();
  });

  it('tienda: manda solo lo cambiado y nunca el permiso que no se ve', async () => {
    await open(StoreRolePermissionsModalComponent, role('store'));
    await click(button(cardOf('Órdenes'), 'Nada'));
    await click(button(cardOf('Productos'), 'Todo'));
    await click(button(element, 'Guardar (2 cambios)'));
    expect(storeService.assignPermissions).toHaveBeenCalledOnceWith(7, [4]);
    expect(storeService.removePermissions).toHaveBeenCalledOnceWith(7, [1]);
  });

  it('organización: guardar sin tocar nada manda exactamente los mismos permisos', async () => {
    const created = await open(PermissionTreeSelectorComponent, role('organization'));
    let sent: number[] = [];
    created.componentInstance.permissionsChange.subscribe((value) => (sent = value.permission_ids));
    await click(button(element, 'Guardar Permisos'));
    expect([...sent].sort((a, b) => a - b)).toEqual([1, 5, HIDDEN]);
  });

  it('organización: un permiso de la plataforma solo se ve si el rol lo tiene, y bloqueado', async () => {
    orgService.getPermissions.and.returnValue(
      page([
        ...PERMISSIONS,
        { id: 6, name: 'system.test', is_system_permission: true },
        { id: 8, name: 'system.health', is_system_permission: true },
      ]),
    );
    orgService.getRoleAccess.and.returnValue(access([1, 6]));
    await open(PermissionTreeSelectorComponent, role('organization'));
    await click(cardOf('Plataforma Vendix').querySelector<HTMLElement>('.main')!);
    const rows = cardOf('Plataforma Vendix').querySelectorAll<HTMLButtonElement>('.row');
    expect(rows.length).toBe(1);
    expect(rows[0].disabled).toBe(true);
    expect(button(cardOf('Plataforma Vendix'), 'Nada').disabled).toBe(true);
  });

  it('organización: uno de la plataforma sin marca de sistema tampoco se ofrece, pero se puede quitar', async () => {
    orgService.getPermissions.and.returnValue(
      page([
        ...PERMISSIONS,
        { id: 6, name: 'email.switch.provider', is_system_permission: false },
        { id: 8, name: 'domains.create', is_system_permission: false },
      ]),
    );
    await open(PermissionTreeSelectorComponent, role('organization'));
    expect(cardOf('Plataforma Vendix')).toBeUndefined();

    orgService.getRoleAccess.and.returnValue(access([1, 6]));
    await open(PermissionTreeSelectorComponent, role('organization', 8));
    expect(cardOf('Plataforma Vendix').querySelector('.pill')?.textContent).toBe('1 de 1');
    await click(button(cardOf('Plataforma Vendix'), 'Nada'));
    expect(button(element, 'Guardar (1 cambios)').disabled).toBe(false);
  });

  it('si no se pudo cargar, avisa y no deja guardar', async () => {
    orgService.getRoleAccess.and.returnValue(throwError(() => new Error('sin red')));
    await open(PermissionTreeSelectorComponent, role('organization'));
    expect(element.querySelector('[role=alert]')?.textContent).toContain('No se pudieron cargar');
    expect(button(element, 'Guardar Permisos').disabled).toBe(true);
  });

  it('la respuesta tardía de otro rol no cae sobre el que está abierto', async () => {
    const late = new Subject<{ permission_ids: number[] }>();
    orgService.getRoleAccess.and.returnValues(late, access([4]));
    const created = await open(PermissionTreeSelectorComponent, role('organization', 7));
    created.componentRef.setInput('role', role('organization', 8));
    await created.whenStable();
    late.next({ permission_ids: [1, 2, 3] });
    late.complete();
    await created.whenStable();
    expect(levelOf('Órdenes')).toBe('Nada');
    expect(levelOf('Productos')).toBe('Todo');
  });

  it('un rol de solo lectura se ve completo y no se puede cambiar', async () => {
    await open(StoreRolePermissionsModalComponent, role('system'));
    await click(cardOf('Órdenes').querySelector<HTMLElement>('.main')!);
    const controls = cardOf('Órdenes').querySelectorAll<HTMLButtonElement>(
      '.row, [data-ui-segmented] > button',
    );
    expect(controls.length).toBeGreaterThan(3);
    expect([...controls].every(({ disabled }) => disabled)).toBe(true);
    expect(element.textContent).toContain('Rol de sistema');
    expect(button(element, 'Guardar Permisos')).toBeUndefined();
  });

  it('salir de «A medida» pregunta antes; si se cancela, no cambia nada', async () => {
    await open(StoreRolePermissionsModalComponent, role('store'));
    await click(cardOf('Órdenes').querySelector<HTMLElement>('.main')!);
    const refund = [...cardOf('Órdenes').querySelectorAll<HTMLElement>('.row')].find((row) =>
      row.textContent?.includes('Crear devoluciones de productos'),
    )!;
    await click(refund);
    expect(levelOf('Órdenes')).toBe('A medida');

    confirm.and.resolveTo(false);
    await click(button(cardOf('Órdenes'), 'Todo'));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(levelOf('Órdenes')).toBe('A medida');

    confirm.and.resolveTo(true);
    await click(button(cardOf('Órdenes'), 'Todo'));
    await fixture.whenStable();
    expect(levelOf('Órdenes')).toBe('Todo');
  });

  it('buscar abre las tarjetas que coinciden y deja solo esas', async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-25T12:00:00Z'));
    try {
      const created = TestBed.createComponent(StoreRolePermissionsModalComponent);
      created.componentRef.setInput('role', role('store'));
      created.componentRef.setInput('isOpen', true);
      created.detectChanges();
      element = created.nativeElement;
      const input = element.querySelector<HTMLInputElement>('app-inputsearch input')!;
      input.value = 'devolver';
      input.dispatchEvent(new Event('input'));
      jasmine.clock().tick(300);
      created.detectChanges();
      expect([...element.querySelectorAll('.name')].map((name) => name.textContent)).toEqual([
        'Órdenes',
      ]);
      expect(element.querySelectorAll('.row').length).toBe(2);
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('en «Encendidos», lo que se apaga sigue a la vista', async () => {
    await open(StoreRolePermissionsModalComponent, role('store'));
    await click(button(element, 'Encendidos'));
    await click(cardOf('Órdenes').querySelector<HTMLElement>('.main')!);
    await click(cardOf('Órdenes').querySelector<HTMLElement>('.row')!);
    const row = cardOf('Órdenes').querySelector('.row');
    expect(row?.getAttribute('aria-checked')).toBe('false');
    expect(cardOf('Productos')).toBeUndefined();
  });
});
