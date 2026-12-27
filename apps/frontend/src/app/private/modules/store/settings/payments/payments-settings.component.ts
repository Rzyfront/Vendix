import {Component, OnInit, signal, computed, inject,
  DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../../../../environments/environment';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';

import { FormsModule, ReactiveFormsModule } from '@angular/forms';
import { FormBuilder, FormGroup } from '@angular/forms';

import { PaymentMethodsService } from './services/payment-methods.service';
import type {
  BankAccountOption,
} from '../../../../../../app/shared/components/payment-collector/payment-collector.model';
import {
  PaymentMethodStats,
  StorePaymentMethod,
  SystemPaymentMethod,
  CombinedPaymentMethod} from './interfaces/payment-methods.interface';
import {
  ToastService,
  StatsComponent,
  DialogService,
  ButtonComponent,
  ModalComponent,
  InputsearchComponent,
  IconComponent,
  ResponsiveDataViewComponent,
  TableColumn,
  TableAction,
  ItemListCardConfig,
  CardComponent,
  InputComponent,
  ToggleComponent,
  SelectorComponent,
  AlertBannerComponent,
  ImageSourceModalComponent} from '../../../../../../app/shared/components/index';
import { ImageUploadService } from '../../../../../../app/shared/services/image-upload.service';
import { dataUrlToFile } from '../../../../../../app/shared/utils/data-url.util';

@Component({
  selector: 'app-payments-settings',
  standalone: true,
  imports: [
    FormsModule,
    ReactiveFormsModule,
    StatsComponent,
    ButtonComponent,
    ModalComponent,
    InputsearchComponent,
    IconComponent,
    ResponsiveDataViewComponent,
    CardComponent,
    InputComponent,
    ToggleComponent,
    SelectorComponent,
    AlertBannerComponent,
    ImageSourceModalComponent
],
  template: `
    <div class="w-full md:space-y-4">
      <!-- Stats: Sticky on mobile, static on desktop -->
      <div
        class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent"
      >
        <app-stats
          title="Total Métodos"
          [value]="payment_method_stats()?.total_methods || 0"
          smallText="Métodos en plataforma"
          iconName="credit-card"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-600"
        ></app-stats>
        <app-stats
          title="Activos"
          [value]="payment_method_stats()?.enabled_methods || 0"
          smallText="Listos para usar"
          iconName="check-circle"
          iconBgColor="bg-green-100"
          iconColor="text-green-600"
        ></app-stats>
        <app-stats
          title="Requieren Config"
          [value]="payment_method_stats()?.requires_config || 0"
          smallText="Acción requerida"
          iconName="settings"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-600"
        ></app-stats>
        <app-stats
          title="Transacciones"
          [value]="payment_method_stats()?.successful_transactions || 0"
          smallText="Pagos completados"
          iconName="check"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-600"
        ></app-stats>
      </div>

      <!-- Content Container: Transparent on mobile, surface on desktop -->
      <app-card [responsive]="true" [padding]="false">
        <!-- Search Section: Sticky on mobile, static on desktop -->
        <div
          class="sticky top-[99px] z-10 bg-background px-2 py-1.5 -mt-[5px]
                    md:mt-0 md:static md:bg-transparent md:px-6 md:py-4 md:border-b md:border-border"
        >
          <div
            class="flex flex-col gap-2 md:flex-row md:justify-between md:items-center md:gap-4"
          >
            <h2
              class="text-[13px] font-bold text-gray-600 tracking-wide
                       md:text-lg md:font-semibold md:text-text-primary"
            >
              Métodos de Pago ({{ filtered_methods().length }})
            </h2>
            <div class="flex items-center gap-2 w-full md:w-auto">
              <app-inputsearch
                class="flex-1 md:w-64 shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none rounded-[10px]"
                size="sm"
                placeholder="Buscar métodos..."
                [debounceTime]="300"
                [ngModel]="search_term()"
                (ngModelChange)="onSearchChange($event)"
              ></app-inputsearch>
              <app-button
                variant="outline"
                size="md"
                (clicked)="openAddModal()"
                customClasses="w-10 sm:w-11 !px-0 bg-surface shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none !rounded-[10px] shrink-0"
                title="Agregar Método"
              >
                <app-icon slot="icon" name="plus" [size]="18"></app-icon>
              </app-button>
            </div>
          </div>
        </div>

        <!-- Data View -->
        @if (!is_loading() && filtered_methods().length > 0) {
          <div class="px-2 pb-2 pt-3 md:p-4">
            <app-responsive-data-view
              [data]="filtered_methods()"
              [columns]="table_columns"
              [cardConfig]="card_config"
              [actions]="table_actions"
              [loading]="is_loading()"
              emptyMessage="No hay métodos de pago"
              emptyIcon="credit-card"
            ></app-responsive-data-view>
          </div>
        }

        <!-- Loading State -->
        @if (is_loading()) {
          <div class="p-4 md:p-6 text-center">
            <div
              class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-primary"
            ></div>
            <p class="mt-2 text-text-secondary">Cargando métodos de pago...</p>
          </div>
        }

        <!-- Empty State -->
        @if (!is_loading() && filtered_methods().length === 0) {
          <div class="p-8 text-center">
            <div
              class="w-12 h-12 mx-auto mb-3 rounded-full bg-gray-100 flex items-center justify-center"
            >
              <app-icon
                name="credit-card"
                [size]="24"
                class="text-gray-400"
              ></app-icon>
            </div>
            @if (search_term()) {
              <p class="text-sm text-text-secondary">
                No se encontraron métodos con ese criterio
              </p>
            } @else {
              <p class="text-sm text-text-secondary">
                No hay métodos de pago configurados
              </p>
              <p class="text-xs text-gray-400 mt-1">
                Agrega tu primer método de pago
              </p>
            }
          </div>
        }
      </app-card>
    </div>

    <!-- Add Payment Method Modal -->
    <app-modal
      [isOpen]="show_add_modal()"
      title="Agregar Método de Pago"
      subtitle="Selecciona los métodos disponibles para tu tienda"
      size="lg"
      (closed)="closeAddModal()"
    >
      <div slot="header">
        <div
          class="w-10 h-10 rounded-xl bg-blue-50 flex items-center justify-center border border-blue-100"
        >
          <app-icon
            name="credit-card"
            [size]="20"
            class="text-blue-600"
          ></app-icon>
        </div>
      </div>

      <div class="mb-4">
        <app-inputsearch
          class="w-full"
          size="sm"
          placeholder="Buscar métodos disponibles..."
          [debounceTime]="300"
          [ngModel]="modal_search_term()"
          (ngModelChange)="onModalSearchChange($event)"
        ></app-inputsearch>
      </div>

      @if (is_loading_available()) {
        <div class="p-4 text-center">
          <div
            class="inline-block animate-spin rounded-full h-6 w-6 border-b-2 border-primary"
          ></div>
          <p class="mt-2 text-sm text-text-secondary">
            Cargando métodos disponibles...
          </p>
        </div>
      }

      @if (!is_loading_available() && filtered_available_methods().length > 0) {
        <app-responsive-data-view
          [data]="filtered_available_methods()"
          [columns]="modal_columns"
          [cardConfig]="modal_card_config"
          [actions]="modal_actions"
          [loading]="is_loading_available()"
          emptyMessage="No hay métodos disponibles"
          emptyIcon="credit-card"
        ></app-responsive-data-view>
      }

      @if (
        !is_loading_available() && filtered_available_methods().length === 0
      ) {
        <div class="p-6 text-center">
          <div
            class="w-12 h-12 mx-auto mb-3 rounded-full bg-green-50 flex items-center justify-center"
          >
            <app-icon
              name="check-circle"
              [size]="24"
              class="text-green-500"
            ></app-icon>
          </div>
          <p class="text-sm text-text-secondary">
            @if (modal_search_term()) {
              No hay métodos disponibles con ese criterio
            } @else {
              ¡Todos los métodos están activados!
            }
          </p>
        </div>
      }

      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="ghost" (clicked)="closeAddModal()">
          Cerrar
        </app-button>
      </div>
    </app-modal>

    <!-- Configure Payment Method Modal -->
    <app-modal
      [isOpen]="show_config_modal()"
      [title]="edit_mode() ? 'Editar ' + (editing_store_method?.display_name || config_method?.display_name || '') : 'Configurar ' + (config_method?.display_name || '')"
      [subtitle]="edit_mode() ? 'Actualiza la configuración de este método de pago' : 'Ingresa las credenciales para este método de pago'"
      size="md"
      [canClose]="canCloseConfigModal"
      (closed)="closeConfigModal()"
    >
      <div slot="header">
        <div class="w-10 h-10 rounded-xl bg-purple-50 flex items-center justify-center border border-purple-100">
          <app-icon name="settings" [size]="20" class="text-purple-600"></app-icon>
        </div>
      </div>

      <form [formGroup]="config_form" class="cfg-form">
        @if (isWompiConfig()) {
          <!-- Wompi: explicit layout matching Pencil design -->
          <div class="cfg-grid" [formGroup]="config_form">
            <!-- Row 1: Public Key + Private Key -->
            <div class="cfg-cell">
              <app-input label="Public Key" type="text" placeholder="pub_test_ o pub_prod_"
                formControlName="public_key" [required]="true" size="sm">
              </app-input>
            </div>
            <div class="cfg-cell">
              <app-input label="Private Key" type="password" placeholder="prv_test_ o prv_prod_"
                formControlName="private_key" [required]="true" size="sm">
              </app-input>
            </div>
            <!-- Row 2: Events Secret + Integrity Secret -->
            <div class="cfg-cell">
              <app-input label="Events Secret" type="password" placeholder="Secret de eventos"
                formControlName="events_secret" [required]="true" size="sm">
              </app-input>
            </div>
            <div class="cfg-cell">
              <app-input label="Integrity Secret" type="password" placeholder="Secret de integridad"
                formControlName="integrity_secret" [required]="true" size="sm">
              </app-input>
            </div>
            <!-- Row 3: Ambiente + Badge -->
            <div class="cfg-cell">
              <app-selector label="Ambiente"
                [options]="[{value: 'SANDBOX', label: 'SANDBOX'}, {value: 'PRODUCTION', label: 'PRODUCTION'}]"
                formControlName="environment" size="sm">
              </app-selector>
            </div>
            <div class="cfg-cell cfg-badge-cell">
              @if (config_form.value.environment === 'SANDBOX') {
                <div class="cfg-sandbox-badge">
                  <app-icon name="flask-conical" [size]="13"></app-icon>
                  Modo de pruebas activo
                </div>
              }
            </div>
          </div>

          @if (getWompiKeyWarning()) {
            <div class="cfg-warn">
              <app-icon name="alert-triangle" [size]="13"></app-icon>
              {{ getWompiKeyWarning() }}
            </div>
          }

          <!-- Webhook URL + Test Connection -->
          <div class="cfg-footer-section">
            <div class="cfg-footer-row">
              <div class="cfg-webhook">
                <span class="cfg-wh-label">
                  <app-icon name="webhook" [size]="13"></app-icon>
                  URL de Eventos
                </span>
                <div class="cfg-wh-box">
                  <code>{{ wompiWebhookUrl }}</code>
                  <button type="button" class="cfg-copy-btn" (click)="copyWompiWebhookUrl()">
                    <app-icon [name]="wompiUrlCopied ? 'check' : 'copy'" [size]="11"></app-icon>
                    {{ wompiUrlCopied ? 'Copiado' : 'Copiar' }}
                  </button>
                </div>
                <span class="cfg-wh-hint">
                  Pega en <a href="https://comercios.wompi.co" target="_blank">comercios.wompi.co</a> > Config. avanzadas > Seguimiento
                </span>
              </div>
              <div class="cfg-test-btn">
                <app-button variant="outline" size="sm" [loading]="wompiTestLoading" (clicked)="testWompiConnection()">
                  <app-icon name="plug" [size]="13" slot="icon" ></app-icon>
                  Probar
                </app-button>
              </div>
            </div>
            @if (wompiTestResult) {
              <div class="cfg-test-msg" [class.ok]="wompiTestResult.success" [class.fail]="!wompiTestResult.success">
                <app-icon [name]="wompiTestResult.success ? 'check-circle' : 'x-circle'" [size]="13"></app-icon>
                {{ wompiTestResult.message }}
              </div>
            }
          </div>
        } @else {
          <!-- Generic: other payment methods use dynamic grid -->
          <div class="cfg-grid" [formGroup]="config_form">
            @for (field of config_fields; track field.key) {
              @if (field.enum_values) {
                <div class="cfg-cell" style="grid-column: 1 / -1">
                  <app-selector [label]="field.title" [options]="getEnumOptions(field.enum_values)"
                    [formControlName]="field.key" [required]="field.required" size="sm">
                  </app-selector>
                </div>
              } @else if (field.type === 'boolean') {
                <div class="cfg-cell flex flex-col gap-1">
                  <app-toggle [label]="field.title" [formControlName]="field.key"></app-toggle>
                  @if (field.description) {
                    <span class="text-xs text-text-secondary">{{ field.description }}</span>
                  }
                </div>
              } @else {
                <div class="cfg-cell">
                  <app-input [label]="field.title"
                    [type]="field.type === 'number' ? 'number' : field.type === 'password' || field.key.includes('secret') || field.key.includes('private') ? 'password' : 'text'"
                    [placeholder]="field.title" [formControlName]="field.key"
                    [required]="field.required" size="sm">
                  </app-input>
                </div>
              }
            }
          </div>

          <!-- QUI-728: editor multi-cuenta para transferencia bancaria -->
          @if (isBankTransferConfig()) {
            <div class="cfg-bank-accounts">
              <div class="cfg-bank-banner">
                <app-alert-banner variant="info">
                  Ahora puedes configurar varias cuentas bancarias para
                  transferencia. Tu cuenta actual se migró automáticamente;
                  revísala antes de cobrar.
                </app-alert-banner>
              </div>

              <div class="cfg-bank-toolbar">
                <span class="cfg-bank-title">Cuentas de destino</span>
                <app-button
                  variant="outline"
                  size="sm"
                  (clicked)="addBankConfigAccount()"
                >
                  <app-icon name="plus" [size]="12" slot="icon"></app-icon>
                  Agregar cuenta
                </app-button>
              </div>

              @if (unselectedStoreBankAccounts().length > 0) {
                <div class="cfg-bank-available">
                  <span class="cfg-bank-available-label">
                    Cuentas disponibles para esta tienda (clic para agregar):
                  </span>
                  <div class="cfg-bank-available-list">
                    @for (avail of unselectedStoreBankAccounts(); track avail.id ?? avail.account_number) {
                      <button
                        type="button"
                        class="cfg-bank-available-chip"
                        (click)="addAvailableBankConfigAccount(avail)"
                      >
                        <app-icon name="plus" [size]="12"></app-icon>
                        <span>{{ avail.bank_name }} · {{ avail.account_number }}</span>
                        @if (avail.name) {
                          <span class="cfg-bank-available-name">({{ avail.name }})</span>
                        }
                      </button>
                    }
                  </div>
                </div>
              }

              @if (bankConfigAccounts().length === 0) {
                <p class="cfg-warn">
                  Sin cuentas configuradas. Agrega al menos una cuenta bancaria.
                </p>
              }

              @for (acc of bankConfigAccounts(); track $index) {
                <div class="cfg-bank-row">
                  <!-- Cada campo lleva su rótulo encima: el placeholder
                       desaparece al escribir y la fila se quedaba sin decir
                       qué es cada casilla. La fila es flex-wrap, no grid, así
                       que el rótulo va dentro del campo (una cabecera común
                       se desalinearía al envolver). -->
                  <label class="cfg-bank-field">
                    <span class="cfg-bank-field-label">Banco</span>
                    <input
                      class="cfg-bank-in"
                      placeholder="Bancolombia, NEQUI, Davivienda..."
                      [value]="acc.bank_name ?? ''"
                      (input)="bankConfigAccountInput($event, $index, 'bank_name')"
                    />
                  </label>
                  <label class="cfg-bank-field">
                    <span class="cfg-bank-field-label">Número de cuenta o llave</span>
                    <input
                      class="cfg-bank-in"
                      placeholder="123-456789-00, correo, celular o llave"
                      [value]="acc.account_number ?? ''"
                      (input)="bankConfigAccountInput($event, $index, 'account_number')"
                    />
                  </label>
                  <label class="cfg-bank-field">
                    <span class="cfg-bank-field-label">Titular</span>
                    <input
                      class="cfg-bank-in"
                      placeholder="A nombre de quién está la cuenta"
                      [value]="acc.name ?? ''"
                      (input)="bankConfigAccountInput($event, $index, 'name')"
                    />
                  </label>
                  <div class="cfg-bank-field cfg-bank-field--image">
                    <span class="cfg-bank-field-label">Imagen 21:9</span>
                    <div class="cfg-bank-image">
                    @if (signedPreviewUrl(acc, $index); as preview) {
                      <img
                        [src]="preview"
                        alt="Imagen de la cuenta"
                        class="cfg-bank-image-preview"
                      />
                    }
                    <button
                      type="button"
                      class="cfg-bank-image-btn"
                      (click)="openBankAccountImageModal($index)"
                      [disabled]="uploadingBankAccountImage"
                      title="Subir o cambiar la imagen de la cuenta"
                    >
                      <app-icon
                        [name]="acc.image_s3_key ? 'refresh-cw' : 'upload'"
                        [size]="12"
                      ></app-icon>
                      {{ acc.image_s3_key ? 'Cambiar imagen' : 'Subir imagen' }}
                    </button>
                    </div>
                  </div>
                  <button
                    type="button"
                    class="cfg-bank-remove"
                    (click)="removeBankConfigAccount($index)"
                    title="Quitar cuenta"
                  >
                    <app-icon name="trash-2" [size]="14"></app-icon>
                  </button>
                </div>
              }
            </div>
          }
        }
      </form>

      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="ghost" (clicked)="closeConfigModal()">Cancelar</app-button>
        <app-button
          variant="primary"
          [loading]="config_saving()"
          [disabled]="!edit_mode() && config_form.invalid"
          (clicked)="edit_mode() ? saveEdit() : saveConfigAndEnable()"
        >
          {{ edit_mode() ? 'Guardar Cambios' : 'Guardar y Confirmar' }}
        </app-button>
      </div>
    </app-modal>

    <!-- QUI-728 — modal de subida de imagen por cuenta bancaria. -->
    <app-image-source-modal
      [isOpen]="bankAccountImageModalIdx() !== null"
      [singleImage]="true"
      headerTitle="Imagen de la cuenta"
      (closed)="closeBankAccountImageModal()"
      (imagesAdded)="onBankAccountImage($event)"
    ></app-image-source-modal>
  `,
  styles: [
    `
      :host {
        display: block;
        width: 100%;
      }

      /* ── Config modal: exact Pencil design replica ──
         460px modal, 20px side padding, 10px grid gap
         2 equal columns of ~205px each
         Inputs: 34px height, 7px radius
         Labels: 11px/500, #374151
      */
      .cfg-form {
        display: flex;
        flex-direction: column;
        gap: 10px;
      }

      /* 2-column grid matching Pencil layout */
      .cfg-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
      }
      .cfg-cell { min-width: 0; }

      /* Badge cell: align to bottom so badge sits next to the select input */
      .cfg-badge-cell {
        display: flex;
        align-items: flex-end;
      }
      .cfg-sandbox-badge {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        width: 100%;
        height: 34px;
        padding: 0 10px;
        border-radius: 7px;
        background: var(--color-warning-subtle, #FEF3C7);
        border: 1px solid var(--color-warning-border, #FCD34D);
        font-size: 11px;
        font-weight: 500;
        color: var(--color-warning-text, #92400E);
        white-space: nowrap;
      }

      @media (max-width: 480px) {
        .cfg-grid { grid-template-columns: 1fr; }
        .cfg-env-row { grid-template-columns: 1fr; }
      }

      /* Warning banner */
      .cfg-warn {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 10px;
        background: color-mix(in srgb, var(--warning) 10%, transparent);
        border: 1px solid var(--warning);
        border-radius: 6px;
        font-size: 11px;
        color: var(--warning);
      }

      /* Webhook + Test section below divider */
      .cfg-footer-section {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding-top: 10px;
        border-top: 1px solid var(--color-border);
      }
      .cfg-footer-row {
        display: flex;
        align-items: center;
        gap: 10px;
      }
      @media (max-width: 480px) {
        .cfg-footer-row { flex-direction: column; align-items: stretch; }
      }

      .cfg-webhook { flex: 1; min-width: 0; }

      .cfg-wh-label {
        display: flex;
        align-items: center;
        gap: 4px;
        font-size: 10px;
        font-weight: 600;
        color: var(--color-text-secondary);
        margin-bottom: 4px;
        text-transform: uppercase;
        letter-spacing: 0.3px;
      }

      .cfg-wh-box {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 4px 8px;
        height: 30px;
        background: var(--color-surface-secondary, #F3F4F6);
        border: 1px solid var(--color-border);
        border-radius: 6px;
      }
      .cfg-wh-box code {
        flex: 1;
        font-size: 10px;
        font-family: 'IBM Plex Mono', 'Fira Code', monospace;
        word-break: break-all;
        color: var(--color-text-primary);
        line-height: 1.2;
      }
      .cfg-copy-btn {
        flex-shrink: 0;
        display: flex;
        align-items: center;
        gap: 3px;
        background: var(--color-surface, #fff);
        border: 1px solid var(--color-border);
        border-radius: 4px;
        padding: 2px 8px;
        height: 22px;
        cursor: pointer;
        color: var(--color-text-secondary);
        font-size: 10px;
        font-family: inherit;
        transition: all 0.15s;
      }
      .cfg-copy-btn:hover {
        color: var(--color-text-primary);
        background: var(--color-surface-hover, #f9fafb);
      }

      .cfg-wh-hint {
        display: block;
        font-size: 9.5px;
        color: var(--color-text-muted);
        margin-top: 3px;
      }
      .cfg-wh-hint a {
        color: var(--vx-primary-text, var(--color-primary, var(--accent)));
        text-decoration: none;
      }
      .cfg-wh-hint a:hover { text-decoration: underline; }

      /* Test connection */
      .cfg-test-btn {
        flex-shrink: 0;
      }
      .cfg-test-msg {
        display: flex;
        align-items: flex-start;
        gap: 4px;
        font-size: 11px;
        line-height: 1.4;
        word-break: break-word;
      }
      .cfg-test-msg.ok { color: var(--success); }
      .cfg-test-msg.fail { color: var(--danger); }

      /* QUI-728 — editor multi-cuenta de transferencia bancaria */
      .cfg-bank-accounts {
        display: flex;
        flex-direction: column;
        gap: 10px;
        margin-top: 8px;
      }
      .cfg-bank-banner { margin-bottom: 2px; }
      .cfg-bank-toolbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .cfg-bank-title {
        font-size: 12px;
        font-weight: 600;
        color: var(--color-text-secondary);
      }
      .cfg-bank-available {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 8px 10px;
        background: var(--color-surface-secondary, #F3F4F6);
        border: 1px dashed var(--color-border);
        border-radius: 8px;
      }
      .cfg-bank-available-label {
        font-size: 11px;
        font-weight: 600;
        color: var(--color-text-secondary, #6b7280);
      }
      .cfg-bank-available-list {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .cfg-bank-available-chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 4px 8px;
        font-size: 11px;
        font-weight: 500;
        color: var(--color-text-primary);
        background: var(--color-surface, #fff);
        border: 1px solid var(--color-border);
        border-radius: 9999px;
        cursor: pointer;
      }
      .cfg-bank-available-chip:hover {
        border-color: var(--color-primary);
        color: var(--vx-primary-text, var(--color-primary));
      }
      .cfg-bank-available-name {
        color: var(--color-text-secondary, #6b7280);
      }
      /* OJO: este bloque vive dentro de un template literal de styles.
         Nada de acentos graves aqui dentro: uno solo lo cierra y Angular
         responde con "Code: 1010" sin nombrar el archivo. */
      .cfg-bank-field {
        display: flex;
        flex-direction: column;
        gap: 4px;
        flex: 1 1 140px;
        min-width: 0;
      }
      .cfg-bank-field--image {
        flex: 0 0 auto;
      }
      .cfg-bank-field-label {
        font-size: 11px;
        font-weight: 600;
        line-height: 1.2;
        color: var(--color-text-secondary, #6b7280);
      }
      .cfg-bank-field .cfg-bank-in {
        flex: none;
        width: 100%;
      }
      .cfg-bank-row {
        display: flex;
        flex-wrap: wrap;
        align-items: flex-end;
        gap: 8px;
        padding: 8px;
        background: var(--color-surface-secondary, #F3F4F6);
        border: 1px solid var(--color-border);
        border-radius: 8px;
      }
      .cfg-bank-in {
        flex: 1 1 140px;
        min-width: 0;
        height: 32px;
        padding: 0 8px;
        font-size: 12px;
        background: var(--color-surface, #fff);
        border: 1px solid var(--color-border);
        border-radius: 6px;
      }
      .cfg-bank-remove {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        border: 1px solid var(--color-border);
        border-radius: 6px;
        background: transparent;
        color: var(--danger, #ef4444);
        cursor: pointer;
      }
      /* QUI-728 — bloque de imagen por cuenta */
      .cfg-bank-image {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex: 0 0 auto;
      }
      .cfg-bank-image-preview {
        height: 32px;
        width: auto;
        max-width: 80px;
        object-fit: contain;
        background: var(--color-surface, #fff);
        border: 1px solid var(--color-border);
        border-radius: 4px;
        padding: 2px;
      }
      .cfg-bank-image-btn {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        height: 28px;
        padding: 0 8px;
        font-size: 11px;
        font-weight: 500;
        color: var(--color-text-secondary);
        background: var(--color-surface, #fff);
        border: 1px solid var(--color-border);
        border-radius: 6px;
        cursor: pointer;
        white-space: nowrap;
      }
      .cfg-bank-image-btn:hover {
        color: var(--color-text-primary);
        background: var(--color-surface-hover, #f9fafb);
      }
      .cfg-bank-image-btn:disabled {
        opacity: 0.6;
        cursor: not-allowed;
      }
    `,
  ]})
export class PaymentsSettingsComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  private readonly auth = inject(AuthFacade);

  /** El mismo permiso que exige la API para activar o configurar un método. */
  readonly can_manage = computed(
    () =>
      this.auth.isOwner() ||
      this.auth.hasPermission('store:payment_methods:manage'),
  );

// Signals
  payment_methods = signal<StorePaymentMethod[]>([]);
  available_payment_methods = signal<SystemPaymentMethod[]>([]);
  payment_method_stats = signal<PaymentMethodStats | null>(null);
  store_payment_method_ids = signal<Set<string>>(new Set());

  is_loading = signal(false);
  is_loading_stats = signal(false);
  is_loading_available = signal(false);
  is_enabling = signal(false);
  enabling_method_id = signal<string | null>(null);

  // Config modal state
  show_config_modal = signal(false);
  edit_mode = signal(false);
  editing_store_method: StorePaymentMethod | null = null;
  config_method: SystemPaymentMethod | null = null;
  config_form: FormGroup = new FormGroup({});
  config_fields: Array<{ key: string; title: string; type: string; required: boolean; description: string; enum_values?: string[]; default_value?: any }> = [];
  config_saving = signal(false);

  // QUI-728 — editor multi-cuenta para transferencia bancaria (settings).
  // Lista de cuentas de destino en el `custom_config.accounts` del método.
  bankConfigAccounts = signal<BankAccountOption[]>([]);
  // QUI-1061 — cuentas ya activas y disponibles para esta tienda (propias o
  // asignadas por la organización), para seleccionarlas sin redigitar.
  availableStoreBankAccounts = signal<BankAccountOption[]>([]);
  unselectedStoreBankAccounts = computed(() => {
    const selectedIds = new Set(
      this.bankConfigAccounts()
        .map((a) => a.id)
        .filter((id): id is number => typeof id === 'number' && id > 0),
    );
    return this.availableStoreBankAccounts().filter(
      (a) => !a.id || !selectedIds.has(a.id),
    );
  });
  // QUI-728 — índice de la cuenta cuyo modal de imagen está abierto (null = cerrado).
  bankAccountImageModalIdx = signal<number | null>(null);
  // QUI-728 — cache local idx → URL firmada devuelta por el upload más reciente,
  // para previsualizar la imagen sin esperar al reload del `custom_config`.
  bankAccountImagesCache = signal<Map<number, string>>(new Map());
  uploadingBankAccountImage = false;

  // Wompi UX enhancements
  readonly wompiFieldHelp: Record<string, string> = {
    public_key: 'Se encuentra en tu dashboard de Wompi > Desarrolladores > Llaves del API',
    private_key: 'Se encuentra en tu dashboard de Wompi > Desarrolladores > Llaves del API. Nunca se comparte con el frontend.',
    events_secret: 'Se encuentra en tu dashboard de Wompi > Desarrolladores > Secretos para integración técnica > Eventos',
    integrity_secret: 'Se encuentra en tu dashboard de Wompi > Desarrolladores > Secretos para integración técnica > Integridad',
    environment: 'Usa SANDBOX para pruebas con llaves pub_test_/prv_test_. Usa PRODUCTION para pagos reales con llaves pub_prod_/prv_prod_.'};
  wompiTestLoading = false;
  wompiTestResult: { success: boolean; message: string } | null = null;
  wompiWebhookUrl = `${environment.apiUrl}/store/webhooks/wompi`;
  wompiUrlCopied = false;

  // UI State
  search_term = signal('');
  modal_search_term = signal('');
  show_add_modal = signal(false);

  // Main table columns (desktop)
  table_columns: TableColumn[] = [
    { key: 'display_name', label: 'Método', sortable: true, priority: 1 },
    {
      key: 'type',
      label: 'Tipo',
      badge: true,
      priority: 2,
      badgeConfig: {
        type: 'custom',
        colorMap: {
          cash: '#64748b',
          card: '#3b82f6',
          paypal: '#7c3aed',
          bank_transfer: '#f59e0b'}},
      transform: (v: string) => this.getTypeLabel(v)},
    {
      key: 'state',
      label: 'Estado',
      badge: true,
      priority: 2,
      badgeConfig: {
        type: 'custom',
        colorMap: {
          enabled: '#22c55e',
          disabled: '#6b7280',
          requires_configuration: '#f59e0b',
          available: '#3b82f6'}},
      transform: (v: string) => this.getStateLabel(v)},
  ];

  // Mobile card config
  card_config: ItemListCardConfig = {
    titleKey: 'display_name',
    subtitleKey: 'provider',
    subtitleTransform: (item: CombinedPaymentMethod) =>
      item.is_store_method
        ? item.store_payment_method?.system_payment_method?.provider ||
          'Personalizado'
        : item.provider || 'Sistema',
    avatarFallbackIcon: 'credit-card',
    avatarShape: 'square',
    badgeKey: 'state',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: {
        enabled: '#22c55e',
        disabled: '#6b7280',
        requires_configuration: '#f59e0b',
        available: '#3b82f6'}},
    badgeTransform: (v: string) => this.getStateLabel(v),
    detailKeys: [
      {
        key: 'type',
        label: 'Tipo',
        transform: (v: string) => this.getTypeLabel(v)},
      {
        key: 'is_store_method',
        label: 'Origen',
        transform: (v: boolean) => (v ? 'Tienda' : 'Sistema')},
    ]};

  // Shared actions for main list
  table_actions: TableAction[] = [
    {
      label: (item: CombinedPaymentMethod) =>
        item.state === 'enabled' ? 'Desactivar' : 'Activar',
      icon: (item: CombinedPaymentMethod) =>
        item.state === 'enabled' ? 'pause' : 'check-circle',
      variant: 'ghost',
      action: (item: CombinedPaymentMethod) => this.toggleMethod(item),
      show: (item: CombinedPaymentMethod) =>
        this.can_manage() && !this.needsActivation(item) && item.is_store_method},
    {
      // QUI-1415: «Disponible» y «Config. Requerida» se activan desde su fila.
      label: 'Activar',
      icon: 'check-circle',
      variant: 'ghost',
      action: (item: CombinedPaymentMethod) => this.activateFromTable(item),
      show: (item: CombinedPaymentMethod) =>
        this.can_manage() &&
        this.needsActivation(item) &&
        item.store_payment_method?.system_payment_method?.is_active !== false,
      disabled: () => this.enabling_method_id() !== null},
    {
      label: 'Editar',
      icon: 'edit',
      action: (item: CombinedPaymentMethod) => this.editMethod(item),
      show: (item: CombinedPaymentMethod) => item.is_store_method,
      variant: 'info'},
  ];

  // Modal table columns (desktop)
  modal_columns: TableColumn[] = [
    { key: 'display_name', label: 'Método', priority: 1 },
    {
      key: 'type',
      label: 'Tipo',
      badge: true,
      priority: 2,
      badgeConfig: {
        type: 'custom',
        colorMap: {
          cash: '#64748b',
          card: '#3b82f6',
          paypal: '#7c3aed',
          bank_transfer: '#f59e0b'}},
      transform: (v: string) => this.getTypeLabel(v)},
  ];

  // Modal mobile card config
  modal_card_config: ItemListCardConfig = {
    titleKey: 'display_name',
    subtitleKey: 'description',
    subtitleTransform: (item: SystemPaymentMethod) =>
      item.description || 'Sin descripción',
    avatarFallbackIcon: 'plus-circle',
    avatarShape: 'square',
    badgeKey: 'type',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: {
        cash: '#64748b',
        card: '#3b82f6',
        paypal: '#7c3aed',
        bank_transfer: '#f59e0b'}},
    badgeTransform: (v: string) => this.getTypeLabel(v)};

  // Modal actions
  modal_actions: TableAction[] = [
    {
      label: 'Agregar',
      icon: 'plus',
      action: (method: SystemPaymentMethod) => this.enableMethod(method),
      variant: 'primary',
      disabled: () => this.is_enabling()},
  ];

  // Computed
  readonly all_methods = computed<CombinedPaymentMethod[]>(() => {
    const store_methods = this.payment_methods();
    const available_methods = this.available_payment_methods();
    const enabled_ids = new Set(
      store_methods.map((m) => m.system_payment_method_id),
    );

    const combined: CombinedPaymentMethod[] = [];

    // Add store payment methods
    store_methods.forEach((store_method) => {
      combined.push({
        id: store_method.id,
        display_name: store_method.display_name,
        type: store_method.system_payment_method?.type || 'unknown',
        provider: store_method.system_payment_method?.provider || 'unknown',
        state: store_method.state,
        is_system: false,
        is_store_method: true,
        system_payment_method_id: store_method.system_payment_method_id,
        store_payment_method: store_method,
        created_at: store_method.created_at});
    });

    // Add available methods that are NOT yet added to store
    available_methods
      .filter((m) => !enabled_ids.has(m.id))
      .forEach((available_method) => {
        combined.push({
          id: available_method.id,
          display_name: available_method.display_name,
          type: available_method.type,
          provider: available_method.provider,
          state: 'available',
          is_system: available_method.provider === 'system',
          is_store_method: false,
          system_payment_method_id: available_method.id,
          created_at: available_method.created_at});
      });

    return combined;
  });

  readonly filtered_methods = computed(() => {
    const term = this.search_term().toLowerCase();
    const methods = this.all_methods();
    if (!term) return methods;
    return methods.filter(
      (m) =>
        m.display_name?.toLowerCase().includes(term) ||
        m.type?.toLowerCase().includes(term) ||
        m.provider?.toLowerCase().includes(term),
    );
  });

  readonly filtered_available_methods = computed(() => {
    const term = this.modal_search_term().toLowerCase();
    const methods = this.available_payment_methods();
    if (!term) return methods;
    return methods.filter(
      (m) =>
        m.display_name?.toLowerCase().includes(term) ||
        m.type?.toLowerCase().includes(term) ||
        m.provider?.toLowerCase().includes(term) ||
        m.description?.toLowerCase().includes(term),
    );
  });

  constructor(
    private payment_methods_service: PaymentMethodsService,
    private toast_service: ToastService,
    private dialog_service: DialogService,
    private fb: FormBuilder,
  ) {}

  ngOnInit(): void {
    this.loadPaymentMethods();
    this.loadPaymentMethodStats();
    this.loadAvailablePaymentMethods();
  }
onSearchChange(term: string): void {
    this.search_term.set(term);
  }

  onModalSearchChange(term: string): void {
    this.modal_search_term.set(term);
  }

  openAddModal(): void {
    this.modal_search_term.set('');
    this.show_add_modal.set(true);
  }

  closeAddModal(): void {
    this.show_add_modal.set(false);
  }

  loadPaymentMethods(): void {
    this.is_loading.set(true);
    this.payment_methods_service
      .getStorePaymentMethods()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const methods = response.data || response;
          this.payment_methods.set(methods || []);
          this.is_loading.set(false);
        },
        error: (error: any) => {
          this.toast_service.error(
            'Error al cargar métodos de pago: ' + error.message,
          );
          this.payment_methods.set([]);
          this.is_loading.set(false);
        }});
  }

  loadPaymentMethodStats(): void {
    this.is_loading_stats.set(true);
    this.payment_methods_service
      .getPaymentMethodStats()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (stats: any) => {
          this.payment_method_stats.set(stats.data || stats);
          this.is_loading_stats.set(false);
        },
        error: (error: any) => {
          this.toast_service.error(
            'Error al cargar estadísticas: ' + error.message,
          );
          this.payment_method_stats.set(null);
          this.is_loading_stats.set(false);
        }});
  }

  loadAvailablePaymentMethods(): void {
    this.is_loading_available.set(true);
    this.payment_methods_service
      .getAvailablePaymentMethods()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (methods: any) => {
          const methods_data = methods.data || methods;
          this.available_payment_methods.set(methods_data || []);
          this.is_loading_available.set(false);
        },
        error: (error: any) => {
          this.toast_service.error(
            'Error al cargar métodos disponibles: ' + error.message,
          );
          this.available_payment_methods.set([]);
          this.is_loading_available.set(false);
        }});
  }

  /** Filas que aún no se pueden usar: sin agregar, o agregadas sin configurar. */
  private needsActivation(item: CombinedPaymentMethod): boolean {
    return !item.is_store_method || item.state === 'requires_configuration';
  }

  /** QUI-1415: «Activar» en la tabla abre el mismo flujo que «+». */
  activateFromTable(item: CombinedPaymentMethod): void {
    const store_method = item.store_payment_method;
    const method =
      store_method?.system_payment_method ??
      this.available_payment_methods().find((m) => m.id === item.id);
    if (!method) return;

    this.enableMethod(method, 'Activar');
    if (store_method && this.show_config_modal()) {
      this.prefillStoredConfig(store_method.custom_config);
    }
  }

  /**
   * Conserva lo que la tienda ya había escrito. Los secretos llegan
   * enmascarados («****1234») y se dejan vacíos: guardarlos los dañaría.
   */
  private prefillStoredConfig(config?: Record<string, any> | null): void {
    if (!config) return;
    if (this.isBankTransferConfig()) {
      if (Array.isArray(config['accounts'])) this.seedBankConfigAccounts(config);
      return;
    }
    this.config_form.patchValue(
      Object.fromEntries(
        Object.entries(config).filter(
          ([, value]) => !(typeof value === 'string' && value.startsWith('****')),
        ),
      ),
    );
  }

  enableMethod(
    method: SystemPaymentMethod,
    verb: 'Agregar' | 'Activar' = 'Agregar',
  ): void {
    // Dos toques seguidos no abren dos confirmaciones ni lo agregan dos veces.
    if (this.enabling_method_id() !== null) return;

    if (method.requires_config && method.config_schema) {
      // Open config modal for methods that need configuration
      this.config_method = method;
      this.buildConfigForm(method.config_schema);
      this.show_config_modal.set(true);
      return;
    }

    // Simple confirmation for methods without config
    this.enabling_method_id.set(method.id);
    // `confirmChoice` también avisa si la cierran con la X; `confirm` no
    // respondería y la acción quedaría bloqueada.
    this.dialog_service
      .confirmChoice({
        title: `${verb} Método de Pago`,
        message: `¿Deseas ${verb.toLowerCase()} "${method.display_name}" como método de pago?`,
        confirmText: verb,
        cancelText: 'Cancelar',
        confirmVariant: 'primary'})
      .then((outcome) => {
        if (outcome !== 'confirm') {
          this.enabling_method_id.set(null);
        } else {
          this.payment_methods_service
            .enablePaymentMethod(method.id, {
              display_name: method.display_name})
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: () => {
                this.toast_service.success('Método de pago agregado correctamente');
                this.enabling_method_id.set(null);
                this.loadPaymentMethods();
                this.loadPaymentMethodStats();
                this.loadAvailablePaymentMethods();
              },
              error: (error: any) => {
                this.toast_service.error('Error al agregar método de pago: ' + error.message);
                this.enabling_method_id.set(null);
              }});
        }
      });
  }

  isBankTransferConfig(): boolean {
    return (
      (this.config_method?.type as string) === 'bank_transfer' ||
      this.config_method?.provider === 'bank_transfer'
    );
  }

  seedBankConfigAccounts(config?: any): void {
    const accounts = config?.accounts as BankAccountOption[] | undefined;
    this.bankConfigAccounts.set(
      Array.isArray(accounts)
        ? accounts.map((a: any) => ({ ...a }))
        : [],
    );
    this.loadAvailableStoreBankAccounts();
  }

  private loadAvailableStoreBankAccounts(): void {
    this.http
      .get<{ data?: BankAccountOption[] }>(
        `${environment.apiUrl}/store/payments/bank-accounts`,
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const list = Array.isArray(res?.data) ? res.data : [];
          this.availableStoreBankAccounts.set(list);
        },
        error: () => {
          this.availableStoreBankAccounts.set([]);
        },
      });
  }

  addAvailableBankConfigAccount(account: BankAccountOption): void {
    const alreadyExists = this.bankConfigAccounts().some(
      (a) => a.id && account.id && a.id === account.id,
    );
    if (alreadyExists) return;
    this.bankConfigAccounts.update((list) => [...list, { ...account }]);
  }

  addBankConfigAccount(): void {
    this.bankConfigAccounts.update((list) => [
      ...list,
      { name: '', bank_name: '', account_number: '' },
    ]);
  }

  removeBankConfigAccount(index: number): void {
    this.bankConfigAccounts.update((list) =>
      list.filter((_, i) => i !== index),
    );
  }

  bankConfigAccountInput(
    event: Event,
    index: number,
    field: 'name' | 'bank_name' | 'account_number',
  ): void {
    const value = (event.target as HTMLInputElement).value;
    this.bankConfigAccounts.update((list) =>
      list.map((acc, i) => {
        if (i !== index) return acc;
        if (field === 'name') return { ...acc, name: value };
        if (field === 'bank_name') return { ...acc, bank_name: value };
        return { ...acc, account_number: value };
      }),
    );
  }

  /**
   * QUI-728 — abre el modal de imagen apuntando a la cuenta `idx`. El modal
   * emite `imagesAdded` con data URLs listas para subir.
   */
  openBankAccountImageModal(idx: number): void {
    this.bankAccountImageModalIdx.set(idx);
  }

  closeBankAccountImageModal(): void {
    this.bankAccountImageModalIdx.set(null);
  }

  /**
   * QUI-728 — devuelve la URL firmada de preview para una cuenta, priorizando
   * la cacheada localmente (subida reciente) y cayendo al `image_url` que
   * llegó del backend con la cuenta.
   */
  signedPreviewUrl(acc: BankAccountOption, idx: number): string | null {
    const cached = this.bankAccountImagesCache().get(idx);
    if (cached) return cached;
    return acc.image_url ?? null;
  }

  /**
   * QUI-728 — handler de subida de imagen por cuenta. Flujo:
   *  1. Convierte el data URL a `File`.
   *  2. Sube vía `ImageUploadService` con `entityType='bank_account_logos'`
   *     (la tienda se infiere del `RequestContext`).
   *  3. Cachea la URL firmada devuelta para previsualización inmediata.
   *  4. PATCH inmediato si la cuenta ya tiene id (persistencia ya).
   *  5. Si la cuenta aún no tiene id, `persistBankConfigAccounts` enviará el
   *     `image_s3_key` dentro del POST inicial.
   */
  onBankAccountImage(dataUrls: string[]): void {
    const dataUrl = dataUrls?.[0];
    const idx = this.bankAccountImageModalIdx();
    if (!dataUrl || idx === null) return;
    const accounts = this.bankConfigAccounts();
    const acc = accounts[idx];
    if (!acc) return;

    const file = dataUrlToFile(dataUrl, `bank-account-logo-${Date.now()}.jpg`);

    this.uploadingBankAccountImage = true;
    this.imageUploadService
      .uploadFile(file, 'bank_account_logos')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          // Guardar key en el objeto local de la cuenta.
          this.bankConfigAccounts.update((arr) => {
            const next = [...arr];
            next[idx] = { ...next[idx], image_s3_key: result.key };
            return next;
          });
          // Cachear la URL firmada (thumbUrl preferida, sino url).
          const previewUrl = result.thumbUrl ?? result.url ?? null;
          if (previewUrl) {
            this.bankAccountImagesCache.update((m) => {
              const next = new Map(m);
              next.set(idx, previewUrl);
              return next;
            });
          }

          // Si la cuenta ya tiene id, PATCH inmediato para persistir ya.
          if (acc.id && acc.id > 0) {
            this.http
              .patch(
                `${environment.apiUrl}/store/payments/bank-accounts/${acc.id}`,
                { image_s3_key: result.key },
              )
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({
                error: () =>
                  this.toast_service.error(
                    'No se pudo guardar la imagen de la cuenta',
                  ),
              });
          }
          // Si no tiene id todavía, la imagen se enviará en el POST inicial
          // vía `persistBankConfigAccounts` (spread condicional).

          this.uploadingBankAccountImage = false;
          this.bankAccountImageModalIdx.set(null);
        },
        error: () => {
          this.toast_service.error('No se pudo subir la imagen');
          this.uploadingBankAccountImage = false;
        },
      });
  }

  /**
   * QUI-728 — garantiza que cada ref de cuenta tenga un `bank_accounts.id` real.
   * Las cuentas sin `id` (alta desde el editor) se crean contra el endpoint
   * `POST /store/payments/bank-accounts` del módulo de payments; las que ya
   * traen `id` se conservan. El endpoint es idempotente por
   * `(organization_id, account_number)`: reenviar una cuenta ya existente
   * devuelve la fila con su id, no un duplicado.
   *
   * Una ref sin `id` NO se guarda: el cobro no podría enviar `bank_account_id`
   * y el pago caería en "Pagos sin asignar" sin que nadie se entere. Antes el
   * `?? { ...acc }` del camino feliz hacía exactamente eso — el backend
   * respondía 201 con `success:false` (P2002 por duplicado), `data` llegaba
   * `undefined`, el `catch` nunca corría y la cuenta quedaba huérfana de id.
   */
  private async persistBankConfigAccounts(): Promise<BankAccountOption[]> {
    const accounts = this.bankConfigAccounts();
    const resolved: BankAccountOption[] = [];
    for (const acc of accounts) {
      if (acc.id && acc.id > 0) {
        resolved.push(acc);
        continue;
      }
      const created = await firstValueFrom(
        this.http.post<{ data: BankAccountOption }>(
          `${environment.apiUrl}/store/payments/bank-accounts`,
          {
            name: acc.name || acc.bank_name || 'Cuenta de transferencia',
            bank_name: acc.bank_name,
            account_number: acc.account_number,
            ...(acc.image_s3_key && { image_s3_key: acc.image_s3_key }),
          },
        ),
      );
      const persisted = created?.data;
      if (!persisted?.id) {
        throw new Error(
          `No se pudo registrar la cuenta "${acc.name || acc.bank_name || acc.account_number}". Revisa los datos e inténtalo de nuevo.`,
        );
      }
      resolved.push(persisted);
    }
    return resolved;
  }

  buildConfigForm(schema: any, seedBankAccounts = true): void {
    // QUI-728 — el editor multi-cuenta de `bank_transfer` es una lista
    // dinámica, no el grid genérico que asume inputs planos. Se deja el form
    // vacío (válido) y la UI maneja `custom_config.accounts` vía
    // `bankConfigAccounts`.
    if (this.isBankTransferConfig()) {
      if (seedBankAccounts) {
        this.seedBankConfigAccounts(
          (this.config_method as any)?.default_config,
        );
      }
      this.config_fields = [];
      this.config_form = this.fb.group({});
      return;
    }

    const properties = schema.properties || {};
    const required_fields = schema['required'] || [];
    const controls: Record<string, any> = {};
    this.config_fields = [];

    for (const [key, prop] of Object.entries(properties) as [string, any][]) {
      const is_required = required_fields.includes(key);
      const default_value = this.config_method?.default_config?.[key] ?? prop.default ?? (prop.type === 'boolean' ? false : '');
      controls[key] = [default_value];
      this.config_fields.push({
        key,
        title: prop.title || key.replace(/_/g, ' '),
        type: prop.format === 'password' ? 'password' : (prop.type || 'string'),
        required: is_required,
        description: prop.description || '',
        enum_values: prop.enum,
        default_value});
    }

    this.config_form = this.fb.group(controls);
  }

  private getConfigValues(): Record<string, any> {
    const config = { ...this.config_form.value } as Record<string, any>;
    for (const field of this.config_fields) {
      if (field.type !== 'number') continue;
      if (config[field.key] === '' || config[field.key] === null) {
        delete config[field.key];
      } else {
        config[field.key] = Number(config[field.key]);
      }
    }
    return config;
  }

  saveConfigAndEnable(): void {
    if (!this.config_method || this.config_saving()) return;

    // QUI-455: feedback explícito si el form es inválido. Antes solo salía
    // silenciosamente, dejando al usuario sin indicación de por qué
    // "Guardar y Confirmar" no funcionaba.
    if (this.config_form.invalid) {
      this.toast_service.warning(
        'Completa los campos requeridos antes de guardar el método de pago.',
      );
      this.config_form.markAllAsTouched();
      return;
    }

    // QUI-728 — `bank_transfer` expone una lista dinámica de cuentas, no un
    // campo plano en el form; se valida y se arma el custom_config por separado.
    if (this.isBankTransferConfig()) {
      if (this.bankConfigAccounts().length === 0) {
        this.toast_service.error(
          'Agrega al menos una cuenta bancaria para transferencia.',
        );
        return;
      }
    }

    // Validate required fields (se omite para `bank_transfer`: su campo
    // requerido `accounts` vive en `bankConfigAccounts`, no en el form plano).
    if (!this.isBankTransferConfig()) {
      const required = this.config_method.config_schema?.['required'] || [];
      for (const key of required) {
        const value = this.config_form.value[key];
        if (value === null || value === undefined || value === '') {
          this.toast_service.error(`El campo "${key}" es requerido`);
          return;
        }
      }
    }

    this.config_saving.set(true);

    // QUI-728 — para `bank_transfer`, las cuentas sin `id` se crean contra el
    // endpoint del módulo de payments antes de guardar el custom_config, para
    // que cada ref tenga un `bank_accounts.id` real y el cajero pueda cobrar.
    const configMethod = this.config_method;
    void (async (): Promise<Record<string, any>> => {
      if (this.isBankTransferConfig()) {
        const accounts = await this.persistBankConfigAccounts();
        return { accounts };
      }
      return this.getConfigValues();
    })().then(
      (custom_config) => {
        this.payment_methods_service
          .enablePaymentMethod(configMethod.id, {
            display_name: configMethod.display_name,
            custom_config})
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: () => {
              this.toast_service.success('Método de pago configurado y agregado correctamente');
              this.config_saving.set(false);
              this.show_config_modal.set(false);
              this.config_method = null;
              this.loadPaymentMethods();
              this.loadPaymentMethodStats();
              this.loadAvailablePaymentMethods();
            },
            error: (error: any) => {
              this.toast_service.error('Error: ' + (error.error?.message || error.message));
              this.config_saving.set(false);
            }});
      },
      (error: unknown) => this.reportBankAccountPersistError(error),
    );
  }

  /**
   * QUI-728 — el alta de cuentas ya no se traga los fallos, así que el
   * `.then()` que guarda el `custom_config` necesita rama de rechazo: sin ella
   * la promesa quedaba sin manejar y `config_saving` se congelaba en `true`
   * (spinner eterno, modal inservible) justo en el caso que este fix expone.
   */
  private reportBankAccountPersistError(error: unknown): void {
    const parsed = parseApiError(error);
    const httpMessage = (error as { error?: { message?: string } })?.error?.message;
    const message =
      (parsed.errorCode ? parsed.userMessage : null) ||
      httpMessage ||
      (error instanceof Error ? error.message : null) ||
      'No se pudieron registrar las cuentas bancarias.';
    this.toast_service.error(message);
    this.config_saving.set(false);
  }

  // QUI-438: confirma antes de descartar cambios sin guardar en el modal
  // de configuración de métodos de pago. Usa DialogService en vez de
  // window.confirm — `canClose` acepta Promise<boolean>, así que el diálogo
  // del design system encaja directo y respeta el tema y el foco.
  canCloseConfigModal = (): Promise<boolean> => {
    if (this.config_form.pristine) return Promise.resolve(true);
    return this.dialog_service.confirm({
      title: 'Descartar cambios',
      message: 'Tienes cambios sin guardar. ¿Cerrar y descartarlos?',
      confirmText: 'Descartar',
      cancelText: 'Seguir editando',
      confirmVariant: 'danger'});
  };

  closeConfigModal(): void {
    this.show_config_modal.set(false);
    this.edit_mode.set(false);
    this.editing_store_method = null;
    this.config_method = null;
    this.config_fields = [];
    // QUI-728 — limpiar la lista de cuentas al cerrar el modal.
    this.bankConfigAccounts.set([]);
    this.availableStoreBankAccounts.set([]);
    this.bankAccountImageModalIdx.set(null);
    this.bankAccountImagesCache.set(new Map());
    this.wompiTestResult = null;
  }

  isWompiConfig(): boolean {
    return this.config_method?.provider === 'wompi' || (this.config_method?.type as string) === 'wompi';
  }

  getWompiKeyWarning(): string | null {
    if (!this.config_form || !this.isWompiConfig()) return null;

    const env = this.config_form.value.environment || 'SANDBOX';
    const pubKey = this.config_form.value.public_key || '';
    const prvKey = this.config_form.value.private_key || '';

    if (env === 'SANDBOX') {
      if (pubKey && !pubKey.startsWith('pub_test_')) return 'La llave pública debe iniciar con pub_test_ para el ambiente SANDBOX';
      if (prvKey && !prvKey.startsWith('prv_test_')) return 'La llave privada debe iniciar con prv_test_ para el ambiente SANDBOX';
    } else if (env === 'PRODUCTION') {
      if (pubKey && !pubKey.startsWith('pub_prod_')) return 'La llave pública debe iniciar con pub_prod_ para el ambiente PRODUCTION';
      if (prvKey && !prvKey.startsWith('prv_prod_')) return 'La llave privada debe iniciar con prv_prod_ para el ambiente PRODUCTION';
    }

    return null;
  }

  getEnumOptions(values: string[]): { value: string; label: string }[] {
    return values.map((v) => ({ value: v, label: v }));
  }

  copyWompiWebhookUrl(): void {
    navigator.clipboard.writeText(this.wompiWebhookUrl).then(() => {
      this.wompiUrlCopied = true;
      setTimeout(() => (this.wompiUrlCopied = false), 2000);
    });
  }

  private readonly http = inject(HttpClient);
  private readonly imageUploadService = inject(ImageUploadService);

  testWompiConnection(): void {
    this.wompiTestLoading = true;
    this.wompiTestResult = null;

    this.http
      .post<{ success: boolean; message?: string; environment?: string }>(
        `${environment.apiUrl}/store/payments/wompi/test-connection`,
        this.config_form.value,
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.wompiTestLoading = false;
          this.wompiTestResult = {
            success: res.success,
            message: res.message || (res.success ? 'Conexión exitosa con Wompi' : 'Error de conexión')};
        },
        error: (err) => {
          this.wompiTestLoading = false;
          const msg = err?.error?.message || err?.statusText || 'Error al probar la conexión';
          this.wompiTestResult = {
            success: false,
            message: typeof msg === 'string' ? msg : 'Error al probar la conexión'};
        }});
  }

  toggleMethod(method: CombinedPaymentMethod): void {
    if (!method.is_store_method || !method.store_payment_method) return;

    const store_method = method.store_payment_method;

    if (store_method.state === 'enabled') {
      this.dialog_service
        .confirm({
          title: 'Desactivar Método de Pago',
          message: `¿Deseas desactivar "${method.display_name}"?`,
          confirmText: 'Desactivar',
          cancelText: 'Cancelar',
          confirmVariant: 'danger'})
        .then((confirmed: boolean) => {
          if (confirmed) {
            this.payment_methods_service
              .disablePaymentMethod(store_method.id)
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({
                next: () => {
                  this.toast_service.success('Método de pago desactivado');
                  this.loadPaymentMethods();
                  this.loadPaymentMethodStats();
                },
                error: (error: any) => {
                  this.toast_service.error(
                    'Error al desactivar método: ' + error.message,
                  );
                }});
          }
        });
    } else {
      this.payment_methods_service
        .enableStorePaymentMethod(store_method.id)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.toast_service.success('Método de pago activado');
            this.loadPaymentMethods();
            this.loadPaymentMethodStats();
          },
          error: (error: any) => {
            this.toast_service.error(
              'Error al activar método: ' + error.message,
            );
          }});
    }
  }

  editMethod(method: CombinedPaymentMethod): void {
    if (!method.is_store_method || !method.store_payment_method) return;

    const store_method = method.store_payment_method;
    const sys_method = store_method.system_payment_method;

    this.edit_mode.set(true);
    this.editing_store_method = store_method;
    this.config_method = sys_method;

    if (sys_method?.config_schema) {
      this.buildConfigForm(sys_method.config_schema, false);
      // QUI-728 — `bank_transfer` edita `custom_config.accounts` desde la lista
      // dinámica, no desde el form plano.
      if (this.isBankTransferConfig()) {
        this.seedBankConfigAccounts(store_method.custom_config as any);
      } else {
        this.config_form.patchValue(store_method.custom_config || {});
      }
    } else {
      this.config_fields = [];
      this.config_form = this.fb.group({ display_name: [store_method.display_name] });
    }

    this.wompiTestResult = null;
    this.show_config_modal.set(true);
  }

  saveEdit(): void {
    if (!this.editing_store_method) return;

    const store_method = this.editing_store_method;
    const has_config = !!this.config_method?.config_schema;

    // QUI-728 — `bank_transfer`: lista dinámica de cuentas.
    if (this.isBankTransferConfig()) {
      if (this.bankConfigAccounts().length === 0) {
        this.toast_service.error(
          'Agrega al menos una cuenta bancaria para transferencia.',
        );
        return;
      }
    }

    if (has_config && !this.isBankTransferConfig()) {
      const required = this.config_method!.config_schema?.['required'] || [];
      for (const key of required) {
        const value = this.config_form.value[key];
        if (value === null || value === undefined || value === '') {
          this.toast_service.error(`El campo "${key}" es requerido`);
          return;
        }
      }
    }

    this.config_saving.set(true);

    // QUI-728 — para `bank_transfer`, resolver ids reales antes de guardar.
    void (async (): Promise<Record<string, any>> => {
      if (this.isBankTransferConfig()) {
        const accounts = await this.persistBankConfigAccounts();
        return { accounts };
      }
      return this.getConfigValues();
    })().then(
      (custom_config) => {
        const update_data = has_config
          ? { custom_config }
          : { display_name: this.config_form.value['display_name'] as string };

        this.payment_methods_service
          .updateStorePaymentMethod(store_method.id, update_data)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: () => {
              this.toast_service.success('Método de pago actualizado correctamente');
              this.config_saving.set(false);
              this.closeConfigModal();
              this.loadPaymentMethods();
              this.loadPaymentMethodStats();
            },
            error: (error: any) => {
              this.toast_service.error('Error al actualizar: ' + (error.error?.message || error.message));
              this.config_saving.set(false);
            }});
      },
      (error: unknown) => this.reportBankAccountPersistError(error),
    );
  }

  getStateLabel(state: string): string {
    const state_map: Record<string, string> = {
      enabled: 'Activo',
      disabled: 'Inactivo',
      requires_configuration: 'Config. Requerida',
      available: 'Disponible'};
    return state_map[state] || state;
  }

  getTypeLabel(type: string): string {
    const type_map: Record<string, string> = {
      cash: 'Efectivo',
      card: 'Tarjeta',
      paypal: 'PayPal',
      bank_transfer: 'Transferencia'};
    return type_map[type] || type;
  }
}
