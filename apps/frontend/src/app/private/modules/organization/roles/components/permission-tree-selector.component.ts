import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription, forkJoin } from 'rxjs';

import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
} from '../../../../../shared/components/index';
import { RolePermissionsEditorComponent } from '../../../../../shared/components/role-permissions/role-permissions-editor.component';
import {
  type RolePermissionItem,
  permissionChanges,
} from '../../../../../shared/components/role-permissions/role-permissions.logic';
import {
  canEditRoleScope,
  getRoleReadOnlyReason,
} from '../../../../../shared/constants/role-scope.constant';
import { PERMISSION_CATALOG } from '../../../../../shared/constants/permission-catalog/permission-catalog';
import { Role } from '../interfaces/role.interface';
import { OrgRolesService } from '../services/org-roles.service';

const ACTOR_LEVEL = 'organization' as const;

@Component({
  selector: 'app-permission-tree-selector',
  standalone: true,
  imports: [ButtonComponent, IconComponent, ModalComponent, RolePermissionsEditorComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onCancel()"
      size="lg"
      [fullScreenOnMobile]="true"
      [title]="'Permisos del rol ' + (role()?.name || '')"
      subtitle="Qué puede ver y hacer cada persona con este rol."
    >
      <span slot="header-end" class="tag"><app-icon name="shield" [size]="14" />Permisos</span>

      @switch (state()) {
        @case ('loading') {
          <p class="message" role="status">Cargando permisos…</p>
        }
        @case ('error') {
          <!-- Without the real list, saving would take away every permission. -->
          <div class="message" role="alert">
            <p>No se pudieron cargar los permisos de este rol.</p>
            <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
          </div>
        }
        @case ('ready') {
          @if (!canEdit()) {
            <p class="read-only"><app-icon name="lock" [size]="14" />{{ readOnlyReason() }}</p>
          }
          <app-role-permissions-editor
            [permissions]="permissions()"
            [(selected)]="selected"
            [disabled]="!canEdit() || isSubmitting()"
            [people]="people()"
          />
        }
      }

      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="outline" (clicked)="onCancel()" [disabled]="isSubmitting()">
          {{ canEdit() ? 'Cancelar' : 'Cerrar' }}
        </app-button>
        @if (canEdit()) {
          <app-button
            variant="primary"
            (clicked)="onSave()"
            [disabled]="isSubmitting() || state() !== 'ready'"
            [loading]="isSubmitting()"
          >
            {{ changeCount() > 0 ? 'Guardar (' + changeCount() + ' cambios)' : 'Guardar Permisos' }}
          </app-button>
        }
      </div>
    </app-modal>
  `,
  styleUrl: '../../../../../shared/components/role-permissions/role-permissions-modal.scss',
})
export class PermissionTreeSelectorComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly rolesService = inject(OrgRolesService);

  readonly isOpen = input(false);
  readonly role = input<Role | null>(null);
  readonly isSubmitting = input(false);

  readonly isOpenChange = output<boolean>();
  readonly permissionsChange = output<{ permission_ids: number[] }>();
  readonly cancel = output<void>();

  protected readonly state = signal<'loading' | 'ready' | 'error'>('loading');
  protected readonly permissions = signal<RolePermissionItem[]>([]);
  /** Every id the role has, also the ones this screen does not show. */
  private readonly original = signal<ReadonlySet<number>>(new Set());
  protected readonly selected = signal<ReadonlySet<number>>(new Set());

  protected readonly changeCount = computed(() => {
    const { toAdd, toRemove } = permissionChanges(this.original(), this.selected());
    return toAdd.length + toRemove.length;
  });

  protected readonly canEdit = computed(() => canEditRoleScope(this.role()?.scope, ACTOR_LEVEL));
  protected readonly readOnlyReason = computed(
    () => getRoleReadOnlyReason(this.role()?.scope, ACTOR_LEVEL) ?? '',
  );
  protected readonly people = signal<number | null>(null);

  private readonly openRoleId = computed(() => (this.isOpen() ? (this.role()?.id ?? null) : null));
  private loading?: Subscription;

  constructor() {
    effect(() => {
      if (this.openRoleId() !== null) untracked(() => this.load());
    });
  }

  protected load(): void {
    const roleId = this.openRoleId();
    if (roleId === null) return;

    // A late answer for another role must never land on this one.
    this.loading?.unsubscribe();
    this.state.set('loading');
    this.loading = forkJoin({
      available: this.rolesService.getPermissions({ status: 'active' }),
      current: this.rolesService.getRoleAccess(roleId),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ available, current }) => {
          const ids = new Set(current.permission_ids);
          this.people.set(current.people_count ?? null);
          // Permissions of the platform only show when the role already has
          // them; locked if the backend rejects any change to them.
          this.permissions.set(
            available.data
              .filter(
                ({ id, name, is_system_permission }) =>
                  ids.has(id) ||
                  (!is_system_permission && PERMISSION_CATALOG.get(name)?.module !== 'platform'),
              )
              .map(({ id, name, description, is_system_permission }) => ({
                id,
                name,
                description,
                locked: is_system_permission === true,
              })),
          );
          this.original.set(ids);
          this.selected.set(ids);
          this.state.set('ready');
        },
        error: () => this.state.set('error'),
      });
  }

  protected onSave(): void {
    if (this.state() !== 'ready' || this.isSubmitting() || !this.canEdit()) return;
    this.permissionsChange.emit({ permission_ids: [...this.selected()] });
  }

  protected onCancel(): void {
    this.cancel.emit();
    this.isOpenChange.emit(false);
  }
}
