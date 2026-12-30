import { Component, inject, input, viewChild } from '@angular/core';
import { LoyaltyCardWindowComponent } from '../../../../loyalty-counter/loyalty-card-window.component';
import { LoyaltyCounterService } from '../../../../loyalty-counter/loyalty-counter.service';
import type { TableAccountActions } from '../../account/table-account-actions.base';
import { AddItemsModalComponent } from '../add-items-modal/add-items-modal.component';
import { AssignCustomerModalComponent } from '../assign-customer-modal/assign-customer-modal.component';
import { QuickStatusModalComponent } from '../quick-status-modal/quick-status-modal.component';
import { SplitOrderModalComponent } from '../split-order-modal/split-order-modal.component';
import { TablePaymentModalComponent } from '../table-payment-modal/table-payment-modal.component';
import { TransferTableModalComponent } from '../transfer-table-modal/transfer-table-modal.component';
import { RoomChargeModalComponent } from '../../../../hospitality/reservations/components/room-charge-modal/room-charge-modal.component';

/**
 * QUI-1389 — las ventanas de las acciones de una cuenta: agregar, dividir,
 * cambiar de mesa, cargar a habitación, cobrar, cliente y estado. Las mismas en
 * la pantalla de la cuenta y sobre el plano; la lógica vive en `account`.
 */
@Component({
  selector: 'app-table-account-windows',
  standalone: true,
  imports: [
    AddItemsModalComponent,
    AssignCustomerModalComponent,
    LoyaltyCardWindowComponent,
    QuickStatusModalComponent,
    RoomChargeModalComponent,
    SplitOrderModalComponent,
    TablePaymentModalComponent,
    TransferTableModalComponent,
  ],
  template: `
    @let a = account();
      <app-add-items-modal
        [isOpen]="a.isAddItemsOpen()"
        [loading]="a.isAddingItems()"
        [accountLines]="a.accountLines()"
        [searchByCategories]="a.searchByCategoriesEnabled()"
        [tableLayout]="a.tableLayoutEnabled()"
        (isOpenChange)="a.isAddItemsOpen.set($event)"
        (addItems)="a.onAddItems($event)"
      />

      @if (a.checkoutEnabled()) {
        <app-split-order-modal
          [isOpen]="a.isSplitOpen()"
          (isOpenChange)="a.isSplitOpen.set($event)"
          [orderId]="a.session()?.order_id ?? null"
          [items]="a.items()"
          (splitCompleted)="a.onSplitCompleted($event)"
        />
      }

      <app-transfer-table-modal
        [isOpen]="a.isTransferOpen()"
        [table]="a.transferSourceTable()"
        [tables]="[]"
        [mode]="a.tableMoveMode()"
        [orderId]="a.session()?.order_id ?? null"
        (isOpenChange)="a.isTransferOpen.set($event)"
        (confirmed)="a.onTransferConfirmed($event)"
        (reassigned)="a.onReassignmentConfirmed($event)"
      />

      @if (a.canChargeToRoom()) {
        <app-room-charge-modal
          [isOpen]="a.isRoomChargeOpen()"
          [amount]="a.orderTotal()"
          [busy]="a.isChargingRoom()"
          (confirmed)="a.onRoomChargeConfirmed($event)"
          (closed)="a.isRoomChargeOpen.set(false)"
        />
      }

      @if (a.checkoutEnabled()) {
        <app-table-payment-modal
          [isOpen]="a.isPayOpen()"
          [total]="a.amountToCharge()"
          [tipBase]="a.tipBase()"
          [replaceableTip]="a.voidedTip()"
          [tableName]="a.session()?.table?.name ?? ''"
          [orderId]="a.session()?.order_id ?? null"
          [isProcessing]="a.isPaying()"
          (isOpenChange)="a.isPayOpen.set($event)"
          (pay)="a.onPay($event)"
        />
      }

      <app-assign-customer-modal
        [isOpen]="a.isAssignCustomerOpen()"
        [current]="a.customer()"
        [isProcessing]="a.isAssigningCustomer()"
        (isOpenChange)="a.isAssignCustomerOpen.set($event)"
        (assign)="a.onAssignCustomer($event)"
        [loyaltyCard]="loyalty.canScan()"
        (loyaltyCardRequested)="a.isAssignCustomerOpen.set(false); cardWindow()?.open()"
      />

      @if (loyalty.canScan()) {
        <app-loyalty-card-window
          [customer]="a.loyaltyCustomer()"
          (picked)="a.onLoyaltyCustomerPicked($event)"
        />
      }

      <app-quick-status-modal
        [isOpen]="a.isQuickStatusOpen()"
        [table]="a.session()?.table ?? null"
        [historySteps]="a.tableStatusSteps()"
        [historyExpanded]="a.statusModalShowsHistory()"
        subtitleText="Cambia el estado de la mesa o revisa su historial."
        (isOpenChange)="a.isQuickStatusOpen.set($event)"
        (changed)="a.onTableStatusChanged($event)"
      />
  `,
})
export class TableAccountWindowsComponent {
  readonly account = input.required<TableAccountActions>();
  protected readonly loyalty = inject(LoyaltyCounterService);
  protected readonly cardWindow = viewChild(LoyaltyCardWindowComponent);

  constructor() {
    this.loyalty.load();
  }
}
