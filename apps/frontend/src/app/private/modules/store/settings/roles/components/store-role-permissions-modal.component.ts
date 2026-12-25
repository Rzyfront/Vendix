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
import { Observable, Subscription, forkJoin } from 'rxjs';

import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  ToastService,
} from '../../../../../../shared/components/index';
import { RolePermissionsEditorComponent } from '../../../../../../shared/components/role-permissions/role-permissions-editor.component';
import { permissionChanges } from '../../../../../../shared/components/role-permissions/role-permissions.logic';
import {
  canEditRoleScope,
  getRoleReadOnlyReason,
} from '../../../../../../shared/constants/role-scope.constant';
import { StorePermission, StoreRole } from '../interfaces/store-role.interface';
import { StoreRolesService } from '../services/store-roles.service';
import { storeRoleErrorMessage } from '../utils/store-role-errors';

const ACTOR_LEVEL = 'store' as const;

@Component({
  selector: 'app-store-role-permissions-modal',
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
          <!-- Without the real list there is nothing safe to save. -->
          <div class="message" role="alert">
            <p>No se pudieron cargar los permisos de este rol.</p>
            <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
          </div>
        }
        @case ('ready') {
          @if (!canEdit()) {
            <!-- El backend responde 403 ROLE_SCOPE_001 al cambiar un rol de
                 sistema o heredado de la organización desde la tienda. -->
            <p class="read-only"><app-icon name="lock" [size]="14" />{{ readOnlyReason() }}</p>
          }
          <app-role-permissions-editor
            [permissions]="permissions()"
            [(selected)]="selected"
            [disabled]="!canEdit() || isSaving()"
            [people]="people()"
          />
        }
      }

      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="outline" (clicked)="onCancel()" [disabled]="isSaving()">
          {{ canEdit() ? 'Cancelar' : 'Cerrar' }}
        </app-button>
        @if (canEdit()) {
          <app-button
            variant="primary"
            (clicked)="onSave()"
            [disabled]="isSaving() || state() !== 'ready'"
            [loading]="isSaving()"
          >
            {{ changeCount() > 0 ? 'Guardar (' + changeCount() + ' cambios)' : 'Guardar Permisos' }}
          </app-button>
        }
      </div>
    </app-modal>
  `,
  styleUrl: '../../../../../../shared/components/role-permissions/role-permissions-modal.scss',
})
export class StoreRolePermissionsModalComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly storeRolesService = inject(StoreRolesService);
  private readonly toastService = inject(ToastService);

  readonly isOpen = input(false);
  readonly role = input<StoreRole | null>(null);
  readonly isOpenChange = output<boolean>();
  readonly onPermissionsUpdated = output<void>();

  protected readonly state = signal<'loading' | 'ready' | 'error'>('loading');
  protected readonly permissions = signal<StorePermission[]>([]);
  /** Every id the role has, also the ones this screen does not show. */
  private readonly original = signal<ReadonlySet<number>>(new Set());
  protected readonly selected = signal<ReadonlySet<number>>(new Set());
  protected readonly people = signal<number | null>(null);
  protected readonly isSaving = signal(false);

  private readonly changes = computed(() => permissionChanges(this.original(), this.selected()));
  protected readonly changeCount = computed(
    () => this.changes().toAdd.length + this.changes().toRemove.length,
  );

  /** QUI-72: sólo `scope === 'store'` permite tocar permisos desde la tienda. */
  protected readonly canEdit = computed(() => canEditRoleScope(this.role()?.scope, ACTOR_LEVEL));
  protected readonly readOnlyReason = computed(
    () => getRoleReadOnlyReason(this.role()?.scope, ACTOR_LEVEL) ?? '',
  );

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
      available: this.storeRolesService.getAvailablePermissions(),
      current: this.storeRolesService.getRolePermissions(roleId),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ available, current }) => {
          const ids = new Set(current.permission_ids);
          this.permissions.set(available);
          this.people.set(current.people_count ?? null);
          this.original.set(ids);
          this.selected.set(ids);
          this.state.set('ready');
        },
        error: () => this.state.set('error'),
      });
  }

  protected onSave(): void {
    const role = this.role();
    if (!role || this.isSaving() || this.state() !== 'ready' || !this.canEdit()) return;

    const { toAdd, toRemove } = this.changes();
    if (!toAdd.length && !toRemove.length) {
      this.toastService.success('No hay cambios en los permisos');
      this.isOpenChange.emit(false);
      return;
    }

    const requests: Observable<unknown>[] = [];
    if (toAdd.length) requests.push(this.storeRolesService.assignPermissions(role.id, toAdd));
    if (toRemove.length) requests.push(this.storeRolesService.removePermissions(role.id, toRemove));

    this.isSaving.set(true);
    forkJoin(requests)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isSaving.set(false);
          this.toastService.success('Permisos actualizados exitosamente');
          this.onPermissionsUpdated.emit();
          this.isOpenChange.emit(false);
        },
        error: (error: unknown) => {
          this.isSaving.set(false);
          this.toastService.error(storeRoleErrorMessage(error, 'Error al actualizar los permisos'));
        },
      });
  }

  protected onCancel(): void {
    this.isOpenChange.emit(false);
  }
}
