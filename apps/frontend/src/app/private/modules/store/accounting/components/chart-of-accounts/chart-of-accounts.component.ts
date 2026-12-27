import { Component, inject, computed, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';

import { ChartAccount } from '../../interfaces/accounting.interface';
import {
  selectAccounts,
  selectAccountsLoading,
} from '../../state/selectors/accounting.selectors';
import { deleteAccount } from '../../state/actions/accounting.actions';
import { AccountCreateComponent } from './account-create/account-create.component';
import { PucTreeComponent } from '../shared/puc-tree.component';
import {
  ButtonComponent,
  CardComponent,
  IconComponent,
  StatsComponent,
} from '../../../../../../shared/components/index';
import { injectImportEntry } from '../../../../../../shared/services/import-entry';
import { ImportButtonComponent } from '../../../settings/imports/components/import-button/import-button.component';
import { ImportModuleNoticeComponent } from '../../../settings/imports/components/import-module-notice/import-module-notice.component';

interface AccountStats {
  total: number;
  active: number;
  accepts_entries: number;
  types: number;
}

@Component({
  selector: 'vendix-chart-of-accounts',
  standalone: true,
  imports: [
    AccountCreateComponent,
    PucTreeComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    StatsComponent,
    ImportButtonComponent,
    ImportModuleNoticeComponent,
  ],
  template: `
    <div class="w-full">
      <!-- Stats: Sticky on mobile, static on desktop -->
      <div
        class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent"
      >
        @if (stats(); as stats) {
          <app-stats
            title="Total Cuentas"
            [value]="stats.total"
            iconName="book-open"
            iconBgColor="bg-blue-100"
            iconColor="text-blue-600"
            [clickable]="false"
          ></app-stats>
          <app-stats
            title="Activas"
            [value]="stats.active"
            iconName="check-circle"
            iconBgColor="bg-emerald-100"
            iconColor="text-emerald-600"
            [clickable]="false"
          ></app-stats>
          <app-stats
            title="Aceptan Asientos"
            [value]="stats.accepts_entries"
            iconName="file-text"
            iconBgColor="bg-purple-100"
            iconColor="text-purple-600"
            [clickable]="false"
          ></app-stats>
          <app-stats
            title="Tipos de Cuenta"
            [value]="stats.types"
            iconName="layers"
            iconBgColor="bg-amber-100"
            iconColor="text-amber-600"
            [clickable]="false"
          ></app-stats>
        }
      </div>

      <!-- Unified Container: Search Header + Data -->
      <app-card
        [responsive]="true"
        [padding]="false"
        customClasses="md:min-h-[400px]"
      >
        <div
          class="sticky top-[99px] z-10 bg-background px-2 pt-1.5 -mt-[5px]
                    md:mt-0 md:static md:bg-transparent md:px-4 md:pt-4 md:pb-1"
        >
          <h2
            class="text-[13px] font-bold text-gray-600 tracking-wide
                     md:text-lg md:font-semibold md:text-text-primary"
          >
            Catálogo de cuentas (PUC) ({{ flatCount() || 0 }})
          </h2>
        </div>

        @if (importEntry.visible()) {
          <app-import-module-notice
            target="chart_of_accounts"
            [canImport]="true"
            (launch)="importEntry.open()"
          />
        }

        <vendix-puc-tree
          memoryKey="puc:store"
          [accounts]="accounts()"
          [loading]="loading()"
          [editable]="true"
          (edit)="editAccount($event)"
          (remove)="onDeleteAccount($event)"
        >
          @if (importEntry.visible()) {
            <app-import-button pucTreeActions (launch)="importEntry.open()" />
          }
          <app-button
            pucTreeActions
            variant="primary"
            size="sm"
            (clicked)="openCreateModal()"
          >
            <app-icon name="plus" [size]="16" slot="icon"></app-icon>
            <span class="hidden sm:inline">Nueva Cuenta</span>
            <span class="sm:hidden">Nueva</span>
          </app-button>
        </vendix-puc-tree>
      </app-card>

      <!-- Account Create/Edit Modal -->
      <vendix-account-create
        [(isOpen)]="is_create_modal_open"
        [editAccount]="selected_account()"
        [accounts]="accounts() || []"
      ></vendix-account-create>
    </div>
  `,
})
export class ChartOfAccountsComponent {
  /** «Importar» (importador), a la izquierda de «Nueva Cuenta». */
  protected readonly importEntry = injectImportEntry('chart_of_accounts');

  private store = inject(Store);

  // State via toSignal
  readonly accounts = toSignal(this.store.select(selectAccounts), {
    initialValue: [] as ChartAccount[],
  });
  readonly loading = toSignal(this.store.select(selectAccountsLoading), {
    initialValue: false,
  });

  // The list is flat (the tree is rebuilt in `vendix-puc-tree`), so the stats
  // count each account once.
  readonly stats = computed<AccountStats>(() => {
    const flat = this.accounts();
    return {
      total: flat.length,
      active: flat.filter((a) => a.is_active).length,
      accepts_entries: flat.filter((a) => a.accepts_entries).length,
      types: new Set(flat.map((a) => a.account_type)).size,
    };
  });

  readonly flatCount = computed(() => this.accounts().length);

  readonly is_create_modal_open = signal(false);
  readonly selected_account = signal<ChartAccount | null>(null);

  // Accounts already loaded by parent AccountingComponent

  openCreateModal(): void {
    this.selected_account.set(null);
    this.is_create_modal_open.set(true);
  }

  editAccount(account: ChartAccount): void {
    this.selected_account.set(account);
    this.is_create_modal_open.set(true);
  }

  onDeleteAccount(account: ChartAccount): void {
    if (
      confirm(
        `¿Estás seguro de que deseas eliminar la cuenta "${account.code} - ${account.name}"?`,
      )
    ) {
      this.store.dispatch(deleteAccount({ id: account.id }));
    }
  }
}
