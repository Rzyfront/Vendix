import { Component, computed, inject } from '@angular/core';

import { PosSettingsForm } from '../components/pos-settings-form/pos-settings-form.component';
import { ReceiptsSettingsForm } from '../components/receipts-settings-form/receipts-settings-form.component';
import { ScheduledOrdersSettingsForm } from '../components/scheduled-orders-settings-form/scheduled-orders-settings-form.component';
import { CreditRemindersSettingsForm } from '../components/credit-reminders-settings-form/credit-reminders-settings-form.component';
import { PromotionsSettingsForm } from '../components/promotions-settings-form/promotions-settings-form.component';
import { SettingsSectionComponent } from '../components/settings-section/settings-section.component';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { GeneralSettingsStore } from '../services/general-settings.store';

/**
 * Pestaña «Venta»: cómo se cobra y qué documento sale impreso.
 *
 * Reúne «Punto de Venta», «Recibos y Facturación» y «Promociones».
 * Las tres viven juntas a propósito: el store se encarga de persistir cada bloque.
 */
@Component({
  selector: 'app-sales-settings-page',
  standalone: true,
  imports: [
    SettingsSectionComponent,
    PosSettingsForm,
    ReceiptsSettingsForm,
    PromotionsSettingsForm,
    ScheduledOrdersSettingsForm,
    CreditRemindersSettingsForm,
  ],
  template: `
    <div class="settings-page">
      <!-- Promociones y Descuentos -->
      <app-settings-section
        anchorId="section-promotions"
        icon="tag"
        iconTone="green"
        title="Promociones y Descuentos"
        hint="Define si las promociones compiten (Winner-Takes-All) o se acumulan inteligentemente (Stacking Groups).">
        <app-promotions-settings-form
          [settings]="store.settings().promotions"
          [settingsLoaded]="store.settingsLoaded()"
          (settingsChange)="store.onSectionChange('promotions', $event)" />
      </app-settings-section>

      <!-- Punto de Venta -->
      <app-settings-section
        anchorId="section-pos"
        icon="monitor"
        iconTone="orange"
        title="Punto de Venta (POS)"
        hint="Aplica a todos los cajeros de esta tienda, no sólo a tu sesión.">
        <app-pos-settings-form
          [settings]="store.settings().pos"
          [settingsLoaded]="store.settingsLoaded()"
          (settingsChange)="store.onSectionChange('pos', $event)" />
        <!-- Ventas a crédito: recordatorios de cuotas (sección credit_reminders) -->
        <app-credit-reminders-settings-form
          id="section-credit-reminders"
          class="mt-6 block"
          [settings]="store.settings().credit_reminders"
          (settingsChange)="store.onSectionChange('credit_reminders', $event)" />
      </app-settings-section>

      @if (scheduledOrdersAvailable()) {
        <!-- Pedidos programados y Adiciones -->
        <app-settings-section
          anchorId="section-scheduled-orders"
          icon="calendar-clock"
          iconTone="pink"
          title="Pedidos programados y adiciones"
          hint="Define cuándo puedes cumplir encargos y si tus productos ofrecen adiciones. Son ajustes independientes.">
          <app-scheduled-orders-settings-form
            [settings]="store.settings().scheduled_orders"
            [productOptions]="store.settings().product_options"
            (settingsChange)="store.onSectionChange('scheduled_orders', $event)"
            (productOptionsChange)="store.onSectionChange('product_options', $event)" />
        </app-settings-section>
      }

      <!-- Recibos y Facturación — el título depende del estado real de emisión
           (GET dian-config/emission-status), no de que el wizard fiscal esté
           completo. -->
      <app-settings-section
        anchorId="section-receipts"
        icon="file-text"
        iconTone="indigo"
        [title]="
          store.electronicInvoicingActive()
            ? 'Facturación Electrónica'
            : 'Recibos y Facturación'
        "
        hint="Define qué documento respalda la venta y si se imprime solo al cobrar.">
        <app-receipts-settings-form
          [settings]="store.settings().receipts"
          [emissionStage]="store.emissionStage()"
          [pendingReason]="store.emissionReason()"
          [pendingBlockers]="store.emissionBlockers()"
          [posAutoPrint]="store.posAutoPrint()"
          [posTicketPrintFormat]="store.posTicketPrintFormat()"
          [invoicePrintFormat]="store.invoicePrintFormat()"
          (settingsChange)="store.onReceiptsChange($event)"
          (posAutoPrintChange)="store.onPosAutoPrintChange($event)" />
      </app-settings-section>
    </div>
  `,
  styleUrls: ['./_settings-page.scss'],
})
export class SalesSettingsPage {
  protected readonly store = inject(GeneralSettingsStore);
  private readonly menuFilter = inject(MenuFilterService);
  /**
   * QUI-1001: Pedidos programados (and its Adiciones toggles) follow the
   * `orders_scheduled` industry rule, restaurant only, through the same helper
   * as the sidebar. Hiding the section never touches the stored settings.
   */
  protected readonly scheduledOrdersAvailable = computed(() =>
    this.menuFilter.industryAllowsModule('orders_scheduled'),
  );
}
