import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { NgClass, DatePipe } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule, Validators } from '@angular/forms';
import { Actions, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import {
  DianDocumentEvent,
  Invoice,
  InvoiceItem,
  InvoiceTax,
  resolveInvoiceAiuTaxableBasis,
} from '../../interfaces/invoice.interface';
import { invoiceOrderReference } from '../../utils/invoice-order-reference.util';
import { canEditContractInvoice } from '../../interfaces/invoice-contract-editability';
import { InvoicingService } from '../../services/invoicing.service';
import { DocumentPrintService } from '../../../../../../shared/services/print/document-print.service';
import * as InvoicingActions from '../../state/actions/invoicing.actions';
import {
  selectCurrentInvoice,
  selectDianEvents,
  selectDianEventsInvoiceId,
  selectDianEventsLoading,
  selectDianRejection,
  selectPdfRegenerating,
} from '../../state/selectors/invoicing.selectors';
import {
  DianRejection,
  DianRejectionReason,
  describeApiFailure,
  formatReason,
  readPersistedDianRejection,
} from '../../utils/invoicing-errors.util';
import {
  computeLineMath,
  normalizeRatePercent,
} from '../../utils/invoice-line-math';
import {
  ContingencyWindow,
  FiscalStatusCell,
  dianEventLabel,
  dianEventStatusLabel,
  dianEventStatusTone,
  fiscalStatusCells,
  readContingency,
  retryStatusLabel,
  retryStatusTone,
  toneClasses,
} from './invoice-fiscal-status.util';
import { DianEventRegisterModalComponent } from './dian-event-register-modal.component';
import { InvoiceNoteCreateComponent } from '../invoice-note-create/invoice-note-create.component';
import { InvoiceRejectedCorrectionModalComponent } from './invoice-rejected-correction-modal.component';
import { REJECTED_INVOICE_CORRECTION_SCOPE } from './invoice-rejected-correction.util';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { AlertBannerComponent } from '../../../../../../shared/components/alert-banner/alert-banner.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { customerDisplayName } from '../../../../../../shared/utils/customer-display-name.util';
import {
  formatDateOnlyUTC,
  formatStoreDate,
  formatPanelDateTime,
} from '../../../../../../shared/utils/date.util';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { AccountingEntriesPanelComponent } from '../../../accounting/components/journal-entries/accounting-entries-panel/accounting-entries-panel.component';
import { PRINT_FORMATS_MENU_PATH } from '../../../../../../shared/constants/templates-module.constant';

@Component({
  selector: 'vendix-invoice-detail',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AccountingEntriesPanelComponent,
    NgClass,
    DatePipe,
    ModalComponent,
    InputComponent,
    ReactiveFormsModule,
    ButtonComponent,
    IconComponent,
    AlertBannerComponent,
    DianEventRegisterModalComponent,
    InvoiceNoteCreateComponent,
    InvoiceRejectedCorrectionModalComponent,
  ],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      (cancel)="onClose()"
      [title]="detail() ? 'Factura ' + detail()!.invoice_number : 'Detalle de Factura'"
      size="xl"
      >
      @if (detail(); as inv) {
        <div class="p-4">
          @if (!canEditContractInvoice(inv)) {
            <app-alert-banner variant="warning" heading="Acuerdo económico congelado" class="mb-4 block">
              Esta factura pertenece al contrato #{{ inv.contract_id }} y conserva el snapshot aceptado. No se puede editar el borrador ni volver a capturar sus importes; sí puedes validar, enviar a la DIAN o cancelar el borrador con las acciones disponibles.
            </app-alert-banner>
          }
          <!-- ── RECHAZO DE LA DIAN ────────────────────────────────────────
               Aqui, y no en un toast: dian_errors[] puede traer N reglas
               («FAB10a: Valor del CUFE no esta calculado correctamente»), y
               esas son las que el comerciante tiene que corregir. Un toast de
               dos segundos las tira a la basura igual que el catchError vacio
               que este trabajo vino a arreglar. El panel vive junto al boton
               "Enviar" que produjo el rechazo y sobrevive hasta el reintento.

               Y SOBREVIVE A LA RECARGA: rejection() cae a la evidencia
               persistida en provider_response cuando el error en vivo ya no
               esta. Antes, recargar borraba los motivos y dejaba el badge de
               rechazo solo, sin nada que corregir.
          -->
          @if (rejection(); as rej) {
            <div
              role="alert"
              class="mb-4 rounded-lg border border-error bg-error-light p-3 space-y-2"
            >
              <div class="flex items-start gap-2">
                <app-icon name="alert-triangle" [size]="16" class="text-error" />
                <div class="flex-1 min-w-0">
                  <p class="text-sm font-semibold text-error">La DIAN rechazó el documento</p>
                  <p class="text-sm text-error">{{ rej.headline }}</p>
                </div>
              </div>

              @if (rej.reasons.length) {
                <ul class="list-disc pl-6 space-y-1">
                  @for (reason of rej.reasons; track reason.message) {
                    <li class="text-sm text-error">
                      {{ describeReason(reason) }}
                      @if (reason.severity === 'warning') {
                        <span class="ml-1 text-xs opacity-70">(advertencia)</span>
                      }
                    </li>
                  }
                </ul>
              }

              @if (rej.statusDescription || rej.statusCode) {
                <p class="text-xs text-error">
                  Estado DIAN:
                  {{ rej.statusDescription || rej.statusCode }}
                  @if (rej.statusDescription && rej.statusCode) {
                    <span> ({{ rej.statusCode }})</span>
                  }
                </p>
              }
              @if (rej.trackingId) {
                <p class="text-xs text-error break-all">
                  Tracking DIAN: <code>{{ rej.trackingId }}</code>
                </p>
              }

              <!-- QUI-1114 — qué se puede corregir de verdad antes de reenviar
                   con el mismo número, y la salida cuando cambia el total. -->
              @if (canCorrectRejected()) {
                <p class="text-xs text-text-primary">{{ rejectedCorrectionScope }}</p>
                <app-button
                  variant="outline"
                  size="sm"
                  (clicked)="correctionModalOpen.set(true)">
                  <app-icon slot="icon" name="edit" [size]="14"></app-icon>
                  Corregir datos
                </app-button>
              }
            </div>
          }

          <!-- ── CONTINGENCIA Y SU PLAZO DE 48 H ───────────────────────────
               Anexo Tecnico 1.9 §12.2: cuando la DIAN no responde, el documento
               se ENTREGA al adquiriente sin validacion previa y queda debiendo
               su transmision dentro de 48 h. Sin este bloque la factura se veia
               exactamente igual que una que nadie envio nunca — y el reloj
               corriendo era invisible.

               El vencimiento NO se calcula aqui: «contingency_deadline» lo
               persiste el backend, que es quien sabe que las 48 h corren desde
               la PRIMERA declaracion y no desde el ultimo reintento.
          -->
          @if (contingency(); as cont) {
            <div
              role="status"
              class="mb-4 rounded-lg border p-3 space-y-2"
              [ngClass]="cont.expired
                ? 'border-error bg-error-light'
                : 'border-warning bg-warning-light'"
            >
              <div class="flex items-start gap-2">
                <app-icon
                  name="clock"
                  [size]="16"
                  [ngClass]="cont.expired ? 'text-error' : 'text-warning'"
                />
                <div class="flex-1 min-w-0">
                  <p
                    class="text-sm font-semibold"
                    [ngClass]="cont.expired ? 'text-error' : 'text-warning'"
                  >
                    Documento expedido en contingencia — {{ cont.typeLabel }}
                  </p>
                  <p class="text-sm" [ngClass]="cont.expired ? 'text-error' : 'text-warning'">
                    Se entregó al adquiriente sin validación previa de la DIAN y debe
                    transmitirse dentro de las 48 horas siguientes.
                  </p>
                </div>
              </div>

              <div class="grid grid-cols-1 sm:grid-cols-2 gap-1 text-xs">
                @if (cont.declaredAt) {
                  <div [ngClass]="cont.expired ? 'text-error' : 'text-warning'">
                    Declarada: {{ formatInvoiceDateTime(cont.declaredAt) }}
                  </div>
                }
                @if (cont.deadline) {
                  <div [ngClass]="cont.expired ? 'text-error' : 'text-warning'">
                    Vence: {{ formatInvoiceDateTime(cont.deadline) }}
                  </div>
                }
              </div>

              @if (cont.countdown) {
                <p
                  class="text-sm font-semibold"
                  [ngClass]="cont.expired ? 'text-error' : 'text-warning'"
                >
                  {{ cont.countdown }}
                </p>
              } @else {
                <!-- Sin «contingency_deadline» no se inventa la cuenta: el plazo
                     legal no puede salir de una resta hecha en el navegador. -->
                <p class="text-xs" [ngClass]="cont.expired ? 'text-error' : 'text-warning'">
                  El backend no registró la fecha límite de este documento; consulta el
                  plazo con soporte antes de asumir que sigue vigente.
                </p>
              }

              @if (cont.reason) {
                <p class="text-xs break-words" [ngClass]="cont.expired ? 'text-error' : 'text-warning'">
                  Motivo: {{ cont.reason }}
                </p>
              }
            </div>
          }

          <!-- Status & Type Banner -->
          <div class="flex items-center justify-between mb-4 p-3 rounded-lg bg-[var(--color-surface-secondary)] border border-border">
            <div class="flex items-center gap-2">
              <span class="text-sm text-text-secondary">Tipo:</span>
              <span class="text-sm font-medium text-text-primary">{{ getTypeLabel(inv.invoice_type) }}</span>
            </div>
            <span
              class="px-2.5 py-1 text-xs font-medium rounded-full"
              [ngClass]="getStatusClasses(inv.status)"
              >
              {{ getStatusLabel(inv.status) }}
            </span>
          </div>

          <!-- ── LOS TRES ESTADOS FISCALES ─────────────────────────────────
               «status» no es el unico estado de una factura: la fila lleva
               ademas «transmission_status«, «dian_status« y «accounting_status«,
               y cada uno responde una pregunta distinta. Antes solo se pintaba
               «status» y se escupia «send_status« en crudo («sent_error»), asi
               que «la DIAN no lo ha juzgado» y «el asiento esta bloqueado» eran
               indistinguibles desde la pantalla.
          -->
          @if (fiscalCells().length) {
            <div class="mb-4">
              <h4 class="text-sm font-semibold text-text-primary mb-2">Estado fiscal</h4>
              <div class="grid grid-cols-2 lg:grid-cols-4 gap-2">
                @for (cell of fiscalCells(); track cell.label) {
                  <div class="p-2 rounded-lg border border-border bg-[var(--color-surface-secondary)]">
                    <p class="text-xs text-text-secondary mb-1">{{ cell.label }}</p>
                    <span
                      class="inline-block px-2 py-0.5 text-xs font-medium rounded-full"
                      [ngClass]="tone(cell.tone)"
                      >{{ cell.text }}</span
                    >
                    @if (cell.hint) {
                      <p class="mt-1 text-[11px] leading-tight text-text-secondary">{{ cell.hint }}</p>
                    }
                  </div>
                }
              </div>
            </div>
          }

          <!-- ── CORRECCIÓN FISCAL: NOTA CRÉDITO Y NOTA DÉBITO ─────────────
               ESTE BLOQUE SE PINTA SIEMPRE que el documento sea corregible, y
               ese «siempre» es el arreglo.

               Las notas ya existían —modal, acción, effect, endpoints— y el
               comerciante reportó que no las veía. No se equivocaba: el ÚNICO
               punto de entrada era un botón del pie condicionado a
               «status === 'accepted'», y en una tienda sin facturas aceptadas
               ese botón no se pintaba jamás. Una función que solo aparece
               cuando ya sabes que existe no está descubierta por nadie.

               Ahora los dos botones se muestran siempre; cuando todavía no
               aplican van APAGADOS y con el motivo escrito al lado. Y la regla
               fiscal —una factura aceptada no se borra ni se edita— se dice
               acá, que es donde el usuario llega preguntándose por qué no puede
               borrarla.
          -->
          @if (isCorrectableType()) {
            <div class="mb-4 rounded-xl border border-border p-3">
              <div class="mb-2 flex items-center gap-2">
                <app-icon name="file-minus" [size]="15" class="text-text-secondary" />
                <h4 class="text-sm font-semibold text-text-primary">Corrección fiscal</h4>
              </div>

              <p class="mb-3 text-xs text-text-secondary">
                Una factura aceptada por la DIAN no se elimina ni se edita: es un
                documento público con CUFE. Se corrige emitiendo una
                <strong>nota crédito</strong> (disminuir o anular) o una
                <strong>nota débito</strong> (aumentar), que la referencian sin
                borrarla.
              </p>

              <div class="flex flex-wrap items-center gap-2">
                <app-button
                  variant="outline"
                  size="sm"
                  [disabled]="!canCreateNote()"
                  (clicked)="openNoteModal('credit')">
                  <app-icon slot="icon" name="file-minus" [size]="14"></app-icon>
                  Nota crédito
                </app-button>

                <app-button
                  variant="outline"
                  size="sm"
                  [disabled]="!canCreateNote()"
                  (clicked)="openNoteModal('debit')">
                  <app-icon slot="icon" name="file-plus" [size]="14"></app-icon>
                  Nota débito
                </app-button>
              </div>

              @if (noteBlockedReason(); as reason) {
                <p class="mt-2 flex items-start gap-1.5 text-xs text-text-secondary">
                  <app-icon name="info" [size]="13" class="mt-0.5 shrink-0" />
                  <span>{{ reason }}</span>
                </p>
              }
            </div>
          }

          <!-- ── COLA DE REINTENTOS ────────────────────────────────────────
               «retry_status« viene de «invoice_retry_queue« y HOY lo adjuntan LOS
               DOS endpoints: «findAll« y «findOne« de invoicing.service.ts
               aplican el MISMO criterio de elegibilidad
               (RETRY_ELIGIBLE_SEND_STATUSES ∪ RETRY_ELIGIBLE_TRANSMISSION_STATUSES).
               Acá decía lo contrario —«sólo la lista lo trae»— y era falso: se
               verificó releyendo «findOne«. Una nota caducada sobre de dónde sale
               un dato es justo la que hace que el próximo lector conserve un
               apaño que ya no hace falta.

               Ausente NO significa «no vino»: significa «esta factura no es
               candidata a reintento». Por eso el panel se pinta sobre la
               presencia del objeto y nunca sobre la de la clave.
          -->
          @if (inv.retry_status; as retry) {
            <div class="mb-4 p-3 rounded-lg border border-border bg-[var(--color-surface-secondary)] space-y-2">
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <app-icon name="refresh-cw" [size]="14" class="text-text-secondary" />
                  <h4 class="text-sm font-semibold text-text-primary">Reintentos automáticos</h4>
                </div>
                <span
                  class="px-2 py-0.5 text-xs font-medium rounded-full"
                  [ngClass]="tone(retryTone(retry.status))"
                  >{{ retryLabel(retry.status) }}</span
                >
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-1 text-xs text-text-secondary">
                <div>Intentos: {{ retry.attempts }} de {{ retry.max_attempts }}</div>
                @if (retry.next_retry_at) {
                  <div>Próximo intento: {{ formatInvoiceDateTime(retry.next_retry_at) }}</div>
                }
              </div>
              @if (retry.last_error) {
                <p class="text-xs text-error break-words">Último error: {{ retry.last_error }}</p>
              }
            </div>
          }

          <!-- ── ADQUIRIENTE ────────────────────────────────────────────────
               Ficha en tarjeta, no cuatro «Etiqueta: valor» sueltos. Y con
               estado vacío REAL: antes, una factura cuyo snapshot estaba en
               null pintaba cuatro guiones seguidos aunque tuviera cliente
               asociado — se veía rota y no decía nada. Ahora o hay ficha, o hay
               una frase que explica que es una venta de mostrador.
          -->
          <section class="mb-4">
            <h4 class="mb-2 flex items-center gap-2 text-sm font-semibold text-text-primary">
              <app-icon name="user" [size]="15" class="text-text-secondary" />
              Adquiriente
            </h4>

            @if (hasAcquirer()) {
              <div class="rounded-xl border border-border bg-surface-secondary/40 p-4">
                <div class="flex items-start gap-3">
                  <div
                    class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full
                           bg-primary/10 text-sm font-semibold text-primary"
                  >
                    {{ acquirerInitials() }}
                  </div>
                  <div class="min-w-0 flex-1">
                    <p class="truncate text-sm font-semibold text-text-primary">
                      {{ acquirerName() }}
                    </p>
                    @if (acquirerDocument(); as doc) {
                      <p class="text-xs text-text-secondary">{{ doc }}</p>
                    }
                  </div>
                </div>

                @if (acquirerEmail() || acquirerPhone() || inv.customer_address) {
                  <dl class="mt-3 grid grid-cols-1 gap-x-6 gap-y-2 border-t border-border pt-3 sm:grid-cols-2">
                    @if (acquirerEmail(); as mail) {
                      <div class="min-w-0">
                        <dt class="text-[11px] uppercase tracking-wide text-text-secondary">Correo</dt>
                        <dd class="truncate text-sm text-text-primary">{{ mail }}</dd>
                      </div>
                    }
                    @if (acquirerPhone(); as phone) {
                      <div class="min-w-0">
                        <dt class="text-[11px] uppercase tracking-wide text-text-secondary">Teléfono</dt>
                        <dd class="truncate text-sm text-text-primary">{{ phone }}</dd>
                      </div>
                    }
                    @if (acquirerAddress(); as addr) {
                      <div class="min-w-0 sm:col-span-2">
                        <dt class="text-[11px] uppercase tracking-wide text-text-secondary">Dirección</dt>
                        <dd class="text-sm text-text-primary">{{ addr }}</dd>
                      </div>
                    }
                  </dl>
                }
              </div>
            } @else {
              <div
                class="flex items-start gap-2 rounded-xl border border-dashed border-border
                       bg-surface-secondary/30 p-4"
              >
                <app-icon name="users" [size]="16" class="mt-0.5 text-text-secondary" />
                <div>
                  <p class="text-sm font-medium text-text-primary">Venta a consumidor final</p>
                  <p class="text-xs text-text-secondary">
                    El documento no identifica adquiriente, así que viaja con el
                    <code class="rounded bg-surface px-1">222222222222</code> que la DIAN reserva
                    para el mostrador. Es válido en caja; una factura nominativa sí tiene que
                    identificarlo.
                  </p>
                </div>
              </div>
            }
          </section>

          <!-- ── FECHAS, MONEDA Y TIPO DE OPERACIÓN ─────────────────────────
               La divisa se pinta aquí y no en los totales porque no es un
               importe: es una DECLARACIÓN sobre el documento. El total siempre
               va en pesos (Art. 73 Res. 000042/2020); lo que la operación
               pactó en otra moneda se dice al lado, con su TRM y su fecha.
          -->
          <div class="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div class="rounded-lg border border-border px-3 py-2">
              <p class="text-[11px] uppercase tracking-wide text-text-secondary">Emisión</p>
              <p class="text-sm font-medium text-text-primary">
                {{ formatInvoiceDate(inv.issue_date) }}
              </p>
            </div>
            <div class="rounded-lg border border-border px-3 py-2">
              <p class="text-[11px] uppercase tracking-wide text-text-secondary">Vencimiento</p>
              <p class="text-sm font-medium text-text-primary">
                {{ inv.due_date ? formatInvoiceDate(inv.due_date) : 'Contado' }}
              </p>
            </div>
            <div class="rounded-lg border border-border px-3 py-2">
              <p class="text-[11px] uppercase tracking-wide text-text-secondary">Moneda</p>
              <p class="text-sm font-medium text-text-primary">{{ inv.currency || 'COP' }}</p>
            </div>
            <div class="rounded-lg border border-border px-3 py-2">
              <p class="text-[11px] uppercase tracking-wide text-text-secondary">Operación</p>
              <p class="text-sm font-medium text-text-primary">{{ operationTypeLabel() }}</p>
            </div>
            @if (orderReference(); as order) {
              <div class="col-span-2 rounded-lg border border-border px-3 py-2">
                <p class="text-[11px] uppercase tracking-wide text-text-secondary">{{ order.label }}</p>
                <p class="break-all text-sm font-medium text-text-primary">{{ order.code }}</p>
              </div>
            }
          </div>

          @if (exchangeDeclaration(); as fx) {
            <div
              class="mb-4 flex flex-wrap items-center gap-x-6 gap-y-1 rounded-lg border
                     border-[var(--color-info)]/30 bg-[var(--color-info-light)] px-3 py-2"
            >
              <div class="flex items-center gap-2">
                <app-icon name="refresh-cw" [size]="14" class="text-[var(--color-info)]" />
                <span class="text-xs font-semibold text-[var(--color-info)]">
                  Operación pactada en {{ fx.currency }}
                </span>
              </div>
              @if (fx.foreignTotal) {
                <span class="text-xs text-[var(--color-info)]">Valor: {{ fx.foreignTotal }}</span>
              }
              @if (fx.rate) {
                <span class="text-xs text-[var(--color-info)]">TRM: {{ fx.rate }}</span>
              }
              @if (fx.date) {
                <span class="text-xs text-[var(--color-info)]">
                  del {{ fx.date | date:'dd/MM/yyyy':'UTC' }}
                </span>
              }
            </div>
          }

          <!-- ── RESOLUCIÓN — INFORMATIVA, NUNCA UN SELECTOR ────────────────
               Se pintan prefijo, número, rango, consecutivo consumido y
               vigencia — NUNCA «technical_key». La ClTec es el secreto con el
               que se calcula el CUFE; el backend ya la excluye del payload
               (RESOLUTION_PUBLIC_SELECT) y aquí no se reintroduce.

               El rango y la vigencia se pintan con su estado: una resolución al
               95% de su numeración o a tres semanas de vencer es una emisión
               que va a fallar pronto, y el sitio donde el comerciante lo puede
               ver es esta factura.
          -->
          @if (resolutionBanner(); as res) {
            <section
              class="mb-4 rounded-xl border border-[var(--color-info)]/30
                     bg-[var(--color-info-light)] p-4"
            >
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div class="min-w-0">
                  <p class="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-[var(--color-info)]">
                    <app-icon name="file-text" [size]="14" />
                    Resolución DIAN
                  </p>
                  <p class="mt-1 text-sm font-semibold text-text-primary">
                    {{ res.number }}
                  </p>
                  <p class="text-xs text-text-secondary">
                    Prefijo <span class="font-medium text-text-primary">{{ res.prefix }}</span>
                    · rango {{ res.rangeFrom }}–{{ res.rangeTo }}
                  </p>
                </div>

                <div class="flex flex-wrap gap-2">
                  <span
                    class="rounded-full px-2.5 py-1 text-xs font-medium"
                    [ngClass]="res.usageTone"
                  >
                    {{ res.usageLabel }}
                  </span>
                  <span
                    class="rounded-full px-2.5 py-1 text-xs font-medium"
                    [ngClass]="res.validityTone"
                  >
                    {{ res.validityLabel }}
                  </span>
                </div>
              </div>

              <!-- Barra de consumo: el número autorizado que queda es lo que de
                   verdad limita cuántas facturas más se pueden emitir. -->
              <div class="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-surface">
                <div
                  class="h-full rounded-full transition-[width] duration-300"
                  [ngClass]="res.barTone"
                  [style.width.%]="res.usedPercent"
                ></div>
              </div>
            </section>
          }
          <!-- ── TRAZABILIDAD AIU ──────────────────────────────────────────
               Con qué reglas salió ESTE documento. Son las columnas que el
               backend escribió al calcular los importes, y son las mismas que
               invoice-flow lee para decidir qué línea lleva «cac:TaxTotal» en
               el XML. El perfil NO participa de esa decisión —la emisión no lo
               consulta nunca—: aparece sólo como procedencia, para saber desde
               qué preset se capturó. Vive en el detalle y no en la pantalla de
               perfiles porque la pregunta que contesta es sobre la factura: un
               perfil que cambió ayer no dice nada de lo que se emitió el mes
               pasado.
          -->
          @if (aiuTrace(); as aiu) {
            <section
              class="mb-4 rounded-xl border p-4"
              [ngClass]="
                aiu.gaps.length
                  ? 'border-[var(--color-error)]/40 bg-error-light'
                  : 'border-border bg-surface'
              "
            >
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div class="min-w-0">
                  <p class="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-text-secondary">
                    <app-icon name="shield" [size]="14" />
                    Base gravable AIU
                  </p>
                  <p class="mt-1 text-sm font-semibold text-text-primary">
                    {{ aiu.regimeLabel }}
                  </p>
                  <p class="text-xs text-text-secondary">{{ aiu.regimeHint }}</p>
                </div>

                <div class="flex flex-wrap items-center gap-2">
                  <span
                    class="rounded-full px-2.5 py-1 text-xs font-medium"
                    [ngClass]="aiu.profileTone"
                    [title]="aiu.profileHint"
                  >
                    {{ aiu.profileLabel }}
                  </span>
                  <span
                    class="rounded-full px-2.5 py-1 text-xs font-medium"
                    [ngClass]="
                      aiu.minimumApplied
                        ? 'bg-info-light text-[var(--color-info)]'
                        : 'bg-surface text-text-secondary'
                    "
                    [title]="aiu.minimumHint"
                  >
                    {{ aiu.minimumLabel }}
                  </span>
                </div>
              </div>

              <!-- El perfil se movió DESPUÉS de emitir. No es un error: es
                   exactamente lo que el par congelado protege. Se dice porque
                   quien audita necesita saber que el perfil que vería hoy en
                   pantalla no es el que produjo estos números. -->
              @if (aiu.profileMovedLabel) {
                <p class="mt-3 flex items-start gap-2 text-xs text-text-secondary">
                  <app-icon name="info" [size]="14" class="mt-0.5 flex-shrink-0" />
                  {{ aiu.profileMovedLabel }}
                </p>
              }

              <!-- Componentes gravados que no declararon ninguna tarifa. Cada
                   uno es IVA que el documento debía declarar y no declara:
                   rechazo FAU04 con el consecutivo ya quemado. -->
              @if (aiu.gaps.length) {
                <p
                  class="mt-3 flex items-start gap-2 rounded-lg bg-surface px-3 py-2 text-xs font-medium text-error"
                  role="alert"
                >
                  <app-icon name="alert-triangle" [size]="14" class="mt-0.5 flex-shrink-0" />
                  <span>
                    Gravado sin tarifa: {{ aiu.gapsLabel }}. El régimen mete
                    {{ aiu.gaps.length === 1 ? 'este componente' : 'estos componentes' }}
                    en la base gravable y el documento no declara IVA sobre
                    {{ aiu.gaps.length === 1 ? 'él' : 'ellos' }}.
                  </span>
                </p>
              }

              @if (aiu.rows.length) {
                <div class="mt-3 overflow-x-auto">
                  <table class="w-full min-w-[520px] text-xs">
                    <thead>
                      <tr class="border-b border-border text-left text-text-secondary">
                        <th scope="col" class="py-1.5 pr-3 font-medium">Componente</th>
                        <th scope="col" class="py-1.5 pr-3 font-medium">En la base</th>
                        <th scope="col" class="py-1.5 pr-3 text-right font-medium">Base</th>
                        <th scope="col" class="py-1.5 pr-3 text-right font-medium">Impuesto</th>
                        <th scope="col" class="py-1.5 font-medium">Tarifas</th>
                      </tr>
                    </thead>
                    <tbody>
                      @for (row of aiu.rows; track row.component) {
                        <tr class="border-b border-border/60 last:border-0">
                          <td class="py-1.5 pr-3 font-medium text-text-primary">
                            {{ row.label }}
                            <span class="font-normal text-text-secondary">
                              ({{ row.lines }}
                              {{ row.lines === 1 ? 'línea' : 'líneas' }})
                            </span>
                          </td>
                          <td class="py-1.5 pr-3">
                            <span
                              class="rounded-full px-2 py-0.5 text-[11px] font-medium"
                              [ngClass]="
                                row.taxable
                                  ? 'bg-success-light text-success'
                                  : 'bg-surface text-text-secondary'
                              "
                            >
                              {{ row.taxable ? 'Grava' : 'No grava' }}
                            </span>
                          </td>
                          <td class="py-1.5 pr-3 text-right tabular-nums text-text-primary">
                            {{ row.base }}
                          </td>
                          <td class="py-1.5 pr-3 text-right tabular-nums text-text-primary">
                            {{ row.tax }}
                          </td>
                          <td class="py-1.5 text-text-secondary">
                            @if (row.rates) {
                              {{ row.rates }}
                            } @else {
                              <span [ngClass]="row.taxable ? 'text-error' : ''">—</span>
                            }
                          </td>
                        </tr>
                      }
                    </tbody>
                  </table>
                </div>
              }
            </section>
          }
          <!-- Items Table -->
          <div class="mb-4">
            <h4 class="text-sm font-semibold text-text-primary mb-2">Productos / Servicios</h4>
            <div class="overflow-x-auto">
              <table class="w-full text-sm">
                <thead>
                  <tr class="border-b border-border">
                    <th scope="col" class="text-left py-2 px-2 text-text-secondary font-medium">Producto</th>
                    <th scope="col" class="text-center py-2 px-2 text-text-secondary font-medium">Cant.</th>
                    <th scope="col" class="text-right py-2 px-2 text-text-secondary font-medium">Precio</th>
                    <th scope="col" class="text-right py-2 px-2 text-text-secondary font-medium">Desc.</th>
                    <!-- «Impuestos», no «IVA»: la columna suma TODO lo que grava
                         la línea. Rotularla IVA sobre una línea con INC o ICA
                         hace que el número no cuadre con nada y que nadie sepa
                         qué impuesto está mirando. -->
                    <th scope="col" class="text-right py-2 px-2 text-text-secondary font-medium">Impuestos</th>
                    <th scope="col" class="text-right py-2 px-2 text-text-secondary font-medium">Total</th>
                  </tr>
                </thead>
                <tbody>
                  @for (item of lines(); track item.id) {
                    <tr class="border-b border-border">
                      <td class="py-2 px-2 text-text-primary">
                        <div class="flex flex-wrap items-center gap-1.5">
                          <span>{{ item.product_name || item.description }}</span>
                          <!-- La marca AIU decide si la línea se grava y si sale
                               con «cac:TaxTotal». Sin pintarla, un documento AIU
                               es indistinguible de uno estándar en pantalla. -->
                          @if (aiuLabel(item); as aiu) {
                            <span
                              class="rounded-full bg-primary/10 px-2 py-0.5 text-[11px]
                                     font-medium text-primary"
                              [title]="aiu.hint"
                              [attr.aria-label]="aiu.label + '. ' + aiu.hint"
                            >
                              {{ aiu.label }}
                            </span>
                          }
                          <!-- F-054: el 'title' solo no lo lee el teclado ni la
                               mayoría de lectores; el 'aria-label' espeja el
                               texto para quien no pasa el cursor. -->
                          @if (item.is_inclusive) {
                            <span
                              class="rounded-full bg-surface-secondary px-2 py-0.5 text-[11px] text-text-secondary"
                              title="El precio de la línea ya trae el impuesto dentro."
                              aria-label="Impuesto incluido: el precio de la línea ya trae el impuesto dentro."
                            >
                              IVA incluido
                            </span>
                          }
                        </div>
                        @if (item.applied_price_tier_name) {
                          <span class="block text-xs text-text-secondary">Tarifa: {{ item.applied_price_tier_name }}</span>
                        }
                        @if (isPackageLine(item)) {
                          <span class="block text-xs text-text-secondary">
                            {{ item.quantity }} paq. = {{ item.stock_units_consumed }} u. (×{{ packagePerUnit(item) }})
                          </span>
                        }
                        @if (lineFiscalNote(item); as note) {
                          <span class="block text-xs text-text-secondary">{{ note }}</span>
                        }
                      </td>
                      <td class="py-2 px-2 text-center text-text-primary">{{ item.quantity }}</td>
                      <td class="py-2 px-2 text-right text-text-primary">{{ formatCurrency(item.unit_price) }}</td>
                      <td class="py-2 px-2 text-right text-text-secondary">{{ formatCurrency(item.discount_amount) }}</td>
                      <td class="py-2 px-2 text-right text-text-secondary">{{ formatCurrency(item.tax_amount) }}</td>
                      <td class="py-2 px-2 text-right font-medium text-text-primary">{{ formatCurrency(item.total_amount) }}</td>
                    </tr>
                  } @empty {
                    <tr>
                      <td colspan="6" class="py-4 text-center text-text-secondary">Sin productos</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          </div>
          <!-- Taxes Summary -->
          @if (taxLines().length) {
            <div class="mb-4">
              <h4 class="text-sm font-semibold text-text-primary mb-2">Impuestos</h4>
              <div class="space-y-1">
                @for (tax of taxLines(); track tax.id) {
                  <div class="flex justify-between text-sm">
                    <span class="text-text-secondary">{{ tax.tax_name }} ({{ formatPercent(tax.tax_rate) }})</span>
                    <span class="text-text-primary">{{ formatCurrency(tax.tax_amount) }}</span>
                  </div>
                }
              </div>
            </div>
          }
          <!-- ── TOTALES ────────────────────────────────────────────────────
               LA RETENCIÓN NO RESTA DEL TOTAL, y esta columna tenía que
               dejarlo de decir. El Anexo 1.9 §11.9.1 es literal: la validación
               previa de la DIAN «no incluye en el fragmento
               <cac:LegalMonetaryTotal/> operaciones con el elemento
               <cac:WithholdingTaxTotal/>». El backend ya lo respeta —
               total_amount NO descuenta la retención— pero la pantalla la
               pintaba con signo menos justo encima del total, de modo que la
               columna no cuadraba: 1.500.000 + 190.000 − 37.500 ≠ 1.690.000. El
               comerciante veía una suma rota en el documento que va a la DIAN.

               Ahora el total del documento cierra con lo que suma, y la
               retención va DEBAJO, separada, con el neto que efectivamente se
               recauda — que es un dato de tesorería, no del documento fiscal.
          -->
          <div class="rounded-xl border border-border bg-surface-secondary/40 p-4">
            <div class="space-y-1.5">
              <div class="flex justify-between text-sm">
                <span class="text-text-secondary">Subtotal</span>
                <span class="text-text-primary">{{ formatCurrency(inv.subtotal_amount) }}</span>
              </div>
              <!-- El subtotal de la factura YA suma la línea «Envio» (base
                   neta si el domicilio lleva INC incluido; su tributo va en
                   Impuestos). Mostrarlo como fila propia lo contaba dos veces:
                   se deja como desglose informativo del subtotal, no sumando. -->
              @if (shippingAmount() > 0) {
                <div class="flex justify-between pl-3 text-xs">
                  <span class="text-text-secondary">Incluye envío (base)</span>
                  <span class="text-text-secondary">{{ formatCurrency(shippingAmount()) }}</span>
                </div>
              }
              @if (inv.discount_amount > 0) {
                <div class="flex justify-between text-sm">
                  <span class="text-text-secondary">Descuentos</span>
                  <span class="text-error">−{{ formatCurrency(inv.discount_amount) }}</span>
                </div>
              }
              <div class="flex justify-between text-sm">
                <span class="text-text-secondary">Impuestos</span>
                <span class="text-text-primary">{{ formatCurrency(inv.tax_amount) }}</span>
              </div>
            </div>

            <div
              class="mt-2 flex items-baseline justify-between border-t border-border pt-2"
            >
              <span class="text-base font-semibold text-text-primary">Total del documento</span>
              <span class="text-lg font-bold text-primary">
                {{ formatCurrency(inv.total_amount) }}
              </span>
            </div>

            <!-- B.1 (F-051): marca de régimen anterior. Estática y sólo
              cuando el snapshot difiere del recómputo que cierra: el total
              refleja la regla anterior y se corrige vía nota crédito. -->
            @if (priorRegimeHint()) {
              <div class="mt-3 space-y-1.5 rounded-lg bg-surface px-3 py-2.5">
                <div class="flex items-start gap-2">
                  <app-icon name="info" [size]="14" class="mt-0.5 text-text-secondary" />
                  <p class="text-xs text-text-secondary">
                    {{ priorRegimeHint() }}
                  </p>
                </div>
              </div>
            }

            @if (withholdingAmount() > 0) {
              <div class="mt-3 space-y-1.5 rounded-lg bg-surface px-3 py-2.5">
                <div class="flex items-start gap-2">
                  <app-icon name="info" [size]="14" class="mt-0.5 text-text-secondary" />
                  <p class="text-xs text-text-secondary">
                    La retención no descuenta del total facturado: la DIAN valida
                    <code class="rounded bg-surface-secondary px-1">PayableAmount</code> sin ella
                    (Anexo 1.9 §11.9.1). Se declara aparte y afecta lo que se recauda, no lo que
                    se factura.
                  </p>
                </div>
                <div class="flex justify-between text-sm">
                  <span class="text-text-secondary">Retenciones declaradas</span>
                  <span class="font-medium text-warning">
                    {{ formatCurrency(withholdingAmount()) }}
                  </span>
                </div>
                <div class="flex justify-between border-t border-border pt-1.5 text-sm">
                  <span class="font-medium text-text-primary">Neto a recaudar</span>
                  <span class="font-semibold text-text-primary">
                    {{ formatCurrency(netCollectable()) }}
                  </span>
                </div>
              </div>
            }
          </div>
          <!-- Notes -->
          @if (inv.notes) {
            <div class="mt-4 p-3 bg-[var(--color-surface-secondary)] rounded-lg">
              <h4 class="text-sm font-semibold text-text-primary mb-1">Notas</h4>
              <p class="text-sm text-text-secondary">{{ inv.notes }}</p>
            </div>
          }
          <!-- DIAN Details (CUFE/QR) -->
          @if (inv.cufe || inv.qr_code) {
            <div class="mt-4 p-3 bg-success-light rounded-lg space-y-3">
              <h4 class="text-sm font-semibold text-success">Información DIAN</h4>
              @if (inv.cufe) {
                <div class="flex items-center gap-2">
                  <span class="text-xs text-success font-medium">CUFE:</span>
                  <code class="text-xs text-success bg-success-light px-2 py-0.5 rounded break-all flex-1">{{ inv.cufe }}</code>
                  <app-button variant="ghost" size="sm" (clicked)="copyCufe()">
                    <app-icon slot="icon" name="copy" [size]="12"></app-icon>
                  </app-button>
                </div>
              }
              <!--
                Ver «qrImageSrc»: «inv.qr_code» es el CONTENIDO del QR, no una
                imagen. Se pinta como <img> solo si de verdad lo es; si no, se
                ofrece el enlace de verificación, que es lo que el QR abre.
              -->
              @if (qrImageSrc(); as qrSrc) {
                <div class="text-center">
                  <img [src]="qrSrc" alt="Código QR de verificación DIAN" class="w-32 h-32 mx-auto border border-success rounded" />
                </div>
              }
              <!--
                Sin «as» acá: Angular solo admite el alias en la rama primaria
                de un «@if», nunca en un «@else if».
              -->
              @if (!qrImageSrc() && dianCatalogUrl()) {
                <a
                  [href]="dianCatalogUrl()"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="inline-flex items-center gap-1.5 text-xs font-medium text-success underline">
                  <app-icon name="external-link" [size]="13"></app-icon>
                  Verificar en el catálogo de la DIAN
                </a>
              }
            </div>
          }

          <!-- ── DOCUMENTOS DESCARGABLES ───────────────────────────────────
               El PDF NO se abre desde «inv.pdf_url«: esa columna guarda la
               LLAVE S3, no una URL («invoice-pdf.service.ts« persiste
               «stores/…/invoice-XXX.pdf«). Abrirla directo producia una ruta
               relativa rota. «GET :id/pdf« es el que la firma.

               El XML se arma en el cliente con «xml_document«, que ya viaja en
               el payload: no existe endpoint de descarga de XML en el backend.
          -->
          <div class="mt-4 p-3 rounded-lg border border-border bg-[var(--color-surface-secondary)]">
            <h4 class="text-sm font-semibold text-text-primary mb-2">Documentos</h4>
            <div class="flex flex-wrap items-center gap-2">
              <app-button
                variant="outline"
                size="sm"
                [loading]="pdfLoading()"
                (clicked)="downloadPdf()">
                <app-icon slot="icon" name="download" [size]="14"></app-icon>
                Descargar PDF
              </app-button>

              <app-button
                variant="outline"
                size="sm"
                [loading]="pdfRegenerating()"
                (clicked)="regeneratePdf()">
                <app-icon slot="icon" name="rotate-cw" [size]="14"></app-icon>
                Regenerar PDF
              </app-button>

              <!--
                IMPRIMIR. El diseño lo resuelve el backend a partir del PERFIL
                que esta factura congeló al emitirse, no de la plantilla que la
                tienda tenga activa hoy: una reimpresión tiene que salir igual
                que la primera copia.
              -->
              <app-button
                variant="outline"
                size="sm"
                [loading]="printing()"
                (clicked)="printInvoice()">
                <app-icon slot="icon" name="printer" [size]="14"></app-icon>
                Imprimir
              </app-button>

              @if (inv.xml_document) {
                <app-button
                  variant="outline"
                  size="sm"
                  (clicked)="downloadXml()">
                  <app-icon slot="icon" name="file-text" [size]="14"></app-icon>
                  Descargar XML
                </app-button>
              }
            </div>
            @if (!inv.xml_document) {
              <p class="mt-2 text-xs text-text-secondary">
                Este documento todavía no tiene XML firmado: el XML sólo existe después
                de transmitirlo a la DIAN.
              </p>
            }
          </div>

          <!-- ── EVENTOS RADIAN (Res. 000085/2022) ─────────────────────────
               «GET /store/invoicing/:id/events« existia en el backend y no
               tenia UN solo cliente: la pista de auditoria del titulo valor
               —acuse, recibo, aceptacion, endoso, pago— no se podia ver desde
               el panel. Se cargan solo cuando hay CUFE porque un evento
               referencia el documento POR su CUFE dentro del catalogo DIAN:
               sin CUFE la lista siempre esta vacia y la llamada sobra.
          -->
          @if (inv.cufe) {
            <div class="mt-4 p-3 rounded-lg border border-border">
              <div class="flex items-center justify-between gap-2 mb-2">
                <div class="flex items-center gap-2">
                  <app-icon name="history" [size]="14" class="text-text-secondary" />
                  <h4 class="text-sm font-semibold text-text-primary">Eventos RADIAN</h4>
                </div>
                <div class="flex items-center gap-1">
                  <!-- Registrar sólo con la factura ACEPTADA: un evento
                       referencia el documento por su CUFE dentro del catálogo
                       DIAN, y sobre un documento no aceptado el backend rechaza
                       con DIAN_EVENT_001. Ofrecer el botón antes sería ofrecer
                       un error. -->
                  @if (inv.status === 'accepted') {
                    <app-button
                      variant="ghost"
                      size="sm"
                      (clicked)="openEventModal()">
                      <app-icon slot="icon" name="plus" [size]="12"></app-icon>
                      Registrar
                    </app-button>
                  }
                  <app-button
                    variant="ghost"
                    size="sm"
                    [loading]="eventsLoading()"
                    (clicked)="reloadEvents()">
                    <app-icon slot="icon" name="refresh-cw" [size]="12"></app-icon>
                  </app-button>
                </div>
              </div>

              @if (eventsLoading()) {
                <p class="text-sm text-text-secondary">Cargando eventos…</p>
              } @else {
                <ol class="space-y-2">
                  @for (event of events(); track event.id) {
                    <li class="border-l-2 border-border pl-3 py-1">
                      <div class="flex flex-wrap items-center gap-2">
                        <span class="text-sm font-medium text-text-primary">
                          {{ event.event_code }} · {{ eventLabel(event.event_code) }}
                        </span>
                        <span
                          class="px-2 py-0.5 text-[11px] font-medium rounded-full"
                          [ngClass]="tone(eventTone(event.status))"
                          >{{ eventStatus(event.status) }}</span
                        >
                      </div>
                      <p class="text-xs text-text-secondary">
                        {{ formatInvoiceDateTime(event.issued_at || event.created_at) }}
                        @if (event.event_number) {
                          <span> · N° {{ event.event_number }}</span>
                        }
                      </p>
                      @if (event.dian_status_message) {
                        <p class="text-xs text-text-secondary break-words">
                          {{ event.dian_status_code ? event.dian_status_code + ': ' : '' }}{{ event.dian_status_message }}
                        </p>
                      }
                      @if (event.cude) {
                        <p class="text-[11px] text-text-secondary break-all">CUDE: {{ event.cude }}</p>
                      }
                    </li>
                  } @empty {
                    <li class="text-sm text-text-secondary">
                      Este documento no tiene eventos RADIAN registrados.
                    </li>
                  }
                </ol>
              }
            </div>
          }

          <!-- Cross-module Links -->
          @if (inv.order_id) {
            <div class="mt-4">
              <a class="text-sm text-primary hover:underline cursor-pointer" (click)="navigateToOrder()">
                <app-icon name="external-link" [size]="12"></app-icon>
                Ver Orden Asociada
              </a>
            </div>
          }
        </div>
      }

      <!-- Footer with actions -->
      <!-- FT1 · RT1.3: asientos contables del documento -->
      <div class="px-4 pb-4">
        <vendix-accounting-entries-panel documentType="invoice" [documentId]="invoice()?.id" />
      </div>
      <div slot="footer">
        <div class="flex items-center justify-between gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border">
          <div class="flex flex-wrap items-center gap-2">
            @if (canValidate()) {
              <app-button
                variant="outline"
                size="sm"
                (clicked)="onValidate()">
                <app-icon slot="icon" name="check" [size]="14"></app-icon>
                Validar
              </app-button>
            }
            @if (canSend()) {
              <app-button
                variant="outline"
                size="sm"
                [disabled]="sending()"
                (clicked)="onSend()">
                <app-icon slot="icon" name="send" [size]="14"></app-icon>
                {{ sending() ? 'Enviando…' : sendLabel() }}
              </app-button>
            }
            <!-- REENVIAR. No hay endpoint de "resend": el reenvio es el MISMO
                 «PATCH :id/send«, y la tabla de transiciones del backend
                 («VALID_TRANSITIONS«) lo autoriza expresamente desde
                 «rejected« («rejected: ['sent', 'voided']«). Un boton aparte
                 apuntando a otra ruta seria una ruta inventada. -->
            @if (canCorrectRejected()) {
              <app-button
                variant="outline"
                size="sm"
                (clicked)="correctionModalOpen.set(true)">
                <app-icon slot="icon" name="edit" [size]="14"></app-icon>
                Corregir datos
              </app-button>
            }
            @if (canResend()) {
              <app-button
                variant="outline"
                size="sm"
                [disabled]="sending()"
                (clicked)="onSend()">
                <app-icon slot="icon" name="refresh-cw" [size]="14"></app-icon>
                {{ sending() ? 'Enviando…' : 'Reenviar a la DIAN' }}
              </app-button>
            }
            @if (canDeliver()) {
              <app-button
                variant="outline"
                size="sm"
                (clicked)="openDeliverModal()">
                <app-icon slot="icon" name="mail" [size]="14"></app-icon>
                Reenviar por correo
              </app-button>
            }
            <!-- El pie solo ofrece el atajo cuando la nota SE PUEDE crear; la
                 explicación de por qué (y el par crédito/débito completo) vive
                 arriba, en el bloque «Corrección fiscal», que sí se pinta
                 siempre. Repetir acá los botones apagados llenaría de ruido una
                 barra que ya lleva hasta seis acciones. -->
            @if (canCreateNote()) {
              <app-button
                variant="outline"
                size="sm"
                (clicked)="openNoteModal('credit')">
                <app-icon slot="icon" name="file-minus" [size]="14"></app-icon>
                Nota Crédito
              </app-button>
              <app-button
                variant="outline"
                size="sm"
                (clicked)="openNoteModal('debit')">
                <app-icon slot="icon" name="file-plus" [size]="14"></app-icon>
                Nota Débito
              </app-button>
            }
            @if (canAccept()) {
              <app-button
                variant="primary"
                size="sm"
                (clicked)="onAccept()">
                <app-icon slot="icon" name="check-circle" [size]="14"></app-icon>
                Aceptar
              </app-button>
            }
            @if (canReject()) {
              <app-button
                variant="outline-danger"
                size="sm"
                (clicked)="onReject()">
                <app-icon slot="icon" name="x-circle" [size]="14"></app-icon>
                Rechazar
              </app-button>
            }
            @if (canCancel()) {
              <app-button
                variant="outline"
                size="sm"
                (clicked)="onCancel()">
                <app-icon slot="icon" name="slash" [size]="14"></app-icon>
                Cancelar
              </app-button>
            }
            @if (canVoid()) {
              <app-button
                variant="outline-danger"
                size="sm"
                (clicked)="onVoid()">
                <app-icon slot="icon" name="trash-2" [size]="14"></app-icon>
                Anular
              </app-button>
            }
          </div>

          <app-button
            variant="outline"
            (clicked)="onClose()">
            Cerrar
          </app-button>
        </div>
      </div>
    </app-modal>

    <app-modal
      [(isOpen)]="deliverModalOpen"
      title="Reenviar factura por correo"
      size="sm"
    >
      <div class="p-4 space-y-3">
        <app-input
          label="Correo electrónico de destino"
          type="email"
          placeholder="cliente@empresa.com"
          [formControl]="deliverEmailControl"
        ></app-input>
        @if (deliverEmailControl.touched && deliverEmailControl.invalid) {
          <p class="text-xs text-red-600">Ingresa un correo válido.</p>
        }
      </div>
      <div slot="footer" class="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
        <app-button
          variant="outline"
          class="w-full sm:w-auto"
          [disabled]="delivering()"
          (clicked)="deliverModalOpen.set(false)">
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          class="w-full sm:w-auto"
          [loading]="delivering()"
          [disabled]="delivering()"
          (clicked)="confirmDeliver()">
          Enviar
        </app-button>
      </div>
    </app-modal>

    <!-- HERMANO del modal de detalle, no hijo. Metido dentro del cuerpo del
         detalle, el desplegable del selector —posicionado absoluto— quedaría
         recortado por el «overflow-y-auto« del modal padre, y el usuario vería
         media lista de eventos. Acá arriba sólo se monta cuando hay factura, así
         que «invoiceId« (input requerido) nunca se queda sin valor. -->
    @if (detail(); as inv) {
      <vendix-dian-event-register-modal
        [(isOpen)]="eventModalOpen"
        [invoiceId]="inv.id"
        [invoiceNumber]="inv.invoice_number"
      ></vendix-dian-event-register-modal>

      <!-- HERMANO del detalle, igual que el modal de eventos y por el mismo
           motivo: el desplegable del selector de concepto está posicionado
           absoluto y dentro del cuerpo del detalle quedaría recortado por su
           «overflow-y-auto». -->
      <vendix-invoice-note-create
        [(isOpen)]="noteModalOpen"
        [(noteType)]="noteModalType"
        [invoice]="inv"
      ></vendix-invoice-note-create>

      <!-- QUI-1114 — corrección de factura rechazada. Hermano del detalle por
           el mismo motivo que los modales de arriba. -->
      <vendix-invoice-rejected-correction-modal
        [(isOpen)]="correctionModalOpen"
        [invoice]="inv"
        (corrected)="onRejectedCorrected()"
      ></vendix-invoice-rejected-correction-modal>
    }
    `
})
export class InvoiceDetailComponent {
  readonly canEditContractInvoice = canEditContractInvoice;

  /**
   * `model()` publica su propio `isOpenChange`. El `output()` manual que habia
   * aqui era un segundo canal para el mismo estado: el padre se enteraba del
   * cierre, pero el `input` interno seguia en `true` (patron prohibido en
   * `vendix-frontend-modal`).
   */
  readonly isOpen = model<boolean>(false);
  readonly invoice = input<Invoice | null>(null);

  /**
   * DECLARADO Y YA NO EMITIDO. No es un descuido.
   *
   * El detalle hospeda ahora su PROPIO modal de notas
   * (`vendix-invoice-note-create`, hermano del modal como el de eventos
   * RADIAN), porque solo así puede abrirlo preseleccionado en crédito o en
   * débito. Delegar en el padre obligaba a abrir siempre en «crédito» con un
   * conmutador dentro, que es donde se emite el documento equivocado.
   *
   * La salida se conserva porque `invoicing.component.ts` todavía enlaza
   * `(creditNote)` en su template: quitarla rompería esa compilación, y ese
   * archivo pertenece a otro frente de trabajo. Un enlace a una salida que no
   * dispara es inerte. Cuando ese contenedor se limpie, se van juntos el
   * enlace, esta salida y el modal antiguo `credit-note-create`.
   */
  readonly creditNote = output<Invoice>();

  private store = inject(Store);
  private actions$ = inject(Actions);
  private destroyRef = inject(DestroyRef);
  private currencyService = inject(CurrencyFormatService);
  private invoicingService = inject(InvoicingService);
  private toast = inject(ToastService);
  private printService = inject(DocumentPrintService);
  private storeSettingsFacade = inject(StoreSettingsFacade);

  private readonly storeRejection = this.store.selectSignal(selectDianRejection);
  private readonly hydratedInvoice = this.store.selectSignal(selectCurrentInvoice);
  private readonly allEvents = this.store.selectSignal(selectDianEvents);
  private readonly eventsInvoiceId = this.store.selectSignal(
    selectDianEventsInvoiceId,
  );
  readonly eventsLoading = this.store.selectSignal(selectDianEventsLoading);
  readonly pdfRegenerating = this.store.selectSignal(selectPdfRegenerating);

  /** Descarga del PDF en curso. Señal, no booleano plano: en zoneless un campo
   *  mutado dentro de un `subscribe` no repinta nada. */
  readonly pdfLoading = signal(false);

  /** Envio a la DIAN en curso: deshabilita Enviar/Reenviar (evita doble transmision). */
  readonly sending = signal(false);

  /** Impresión en curso. Misma razón que `pdfLoading`. */
  readonly printing = signal(false);

  /** Visibilidad del modal de registro de eventos RADIAN. */
  readonly eventModalOpen = signal(false);

  /** Modal de nota crédito/débito, y con qué tipo se abre. */
  readonly noteModalOpen = signal(false);

  /** Sub-modal de reenvio por correo (`POST :id/deliver`). */
  readonly deliverModalOpen = signal(false);
  readonly delivering = signal(false);
  readonly deliverEmailControl = new FormControl('', {
    nonNullable: true,
    validators: [Validators.required, Validators.email],
  });
  readonly noteModalType = signal<'credit' | 'debit'>('credit');

  /** QUI-1114 — modal de corrección de una factura rechazada por la DIAN. */
  readonly correctionModalOpen = signal(false);
  readonly rejectedCorrectionScope = REJECTED_INVOICE_CORRECTION_SCOPE;

  /**
   * Reloj que late para la cuenta regresiva de las 48 h.
   *
   * `Date.now()` leido dentro de un `computed` se congela en el primer calculo:
   * la cuenta se quedaria en el valor del momento en que se abrio el modal y
   * mentiria durante horas. Un `signal` que se reescribe cada minuto es lo que
   * hace que el `computed` de contingencia se invalide y vuelva a calcular.
   * Cada minuto basta: la ventana es de 48 h y el texto se expresa en minutos.
   */
  private readonly nowMs = signal(Date.now());

  /** Factura para la que ya se pidieron detalle y eventos, para no repetirlo. */
  private hydratedFor: number | null = null;

  constructor() {
    const ticker = setInterval(() => this.nowMs.set(Date.now()), 60_000);
    this.destroyRef.onDestroy(() => clearInterval(ticker));

    /**
     * HIDRATACION AL ABRIR.
     *
     * El padre pinta el detalle con la FILA DE LA LISTA, y esa fila no trae
     * `invoice_items` ni `invoice_taxes` (`findAll` sólo hace `include` de
     * customer/resolution/created_by_user). Por eso la tabla de productos salía
     * siempre vacía sobre facturas que sí tenían líneas. `GET :id` sí las trae.
     *
     * `untracked` alrededor de los dispatch: sin él, la escritura en el store
     * que el propio efecto provoca volvería a entrar por las señales que lee y
     * el efecto se realimentaría.
     */
    effect(() => {
      const open = this.isOpen();
      const base = this.invoice();
      if (!open || !base) {
        // Cerrar reinicia el candado: reabrir la MISMA factura debe volver a
        // pedir datos frescos, no reutilizar los de hace media hora.
        this.hydratedFor = null;
        return;
      }
      if (this.hydratedFor === base.id) {
        return;
      }
      this.hydratedFor = base.id;
      untracked(() => {
        this.store.dispatch(InvoicingActions.loadInvoice({ id: base.id }));
        if (base.cufe) {
          this.store.dispatch(
            InvoicingActions.loadDianEvents({ invoiceId: base.id }),
          );
        }
      });
    });

    // Fin del envio a la DIAN (exito o fallo): libera los botones.
    this.actions$
      .pipe(
        ofType(
          InvoicingActions.sendInvoiceSuccess,
          InvoicingActions.sendInvoiceFailure,
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => this.sending.set(false));

    // El PDF regenerado se abre cuando la respuesta llega con su URL firmada.
    // Se escucha la accion de exito en vez de suscribirse al HTTP desde aqui
    // para no duplicar la llamada que el effect ya hace.
    this.actions$
      .pipe(
        ofType(InvoicingActions.regenerateInvoicePdfSuccess),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ id, url }) => {
        if (url && id === this.detail()?.id) {
          this.openUrl(url);
        }
      });
  }

  /**
   * La factura que se pinta: la fila de la lista ENRIQUECIDA con el detalle
   * completo cuando ya llegó.
   *
   * El orden del spread importa: `full` (de `GET :id`) manda porque es el dato
   * fresco. Ambos traen `retry_status` —`findOne` lo adjunta con el mismo
   * criterio que `findAll`; lo contrario decía este comentario y era falso—, así
   * que el fusionado se queda con el del detalle, que es el más reciente. El
   * `...base` de abajo sigue siendo necesario para cualquier clave que la lista
   * traiga y el detalle no, no para ésta en particular.
   */
  readonly detail = computed<Invoice | null>(() => {
    const base = this.invoice();
    if (!base) {
      return null;
    }
    const full = this.hydratedInvoice();
    return full && full.id === base.id ? { ...base, ...full } : base;
  });

  /**
   * EL MOTIVO DEL RECHAZO, VENGA DE DONDE VENGA.
   *
   * Dos fuentes, un solo panel:
   *
   *  1. EL ERROR EN VIVO (`dianRejection` del store). Manda porque es el mas
   *     reciente: es la respuesta del intento que el usuario acaba de hacer, y
   *     puede ser mas nueva que la fila que se cargo al abrir el modal.
   *  2. LO PERSISTIDO (`invoice.provider_response`). El respaldo, y el que
   *     resuelve el fallo real: el error en vivo es transitorio —el reducer lo
   *     limpia en cuatro puntos, `loadInvoice` incluido— asi que al recargar la
   *     pagina, o al abrir una factura rechazada de ayer, el panel quedaba
   *     vacio y el badge «Rechazado por la DIAN» no venia con una sola regla.
   *     El backend ya guardaba esa evidencia; nadie la leia.
   *
   * El error en vivo solo se pinta sobre la factura que lo produjo:
   * `details.invoice_id` es el amarre. Sin ese filtro, el rechazo de una
   * factura se mostraria encima de cualquier otra que el usuario abriera
   * despues — y ahora, ademas, taparia el motivo persistido de esa otra.
   *
   * Las dos fuentes producen el MISMO `DianRejection`, asi que el template no
   * distingue de cual salio: un solo camino de render, un solo copy.
   */
  readonly rejection = computed<DianRejection | null>(() => {
    const inv = this.detail();
    if (!inv) {
      return null;
    }
    const live = this.storeRejection();
    if (live && (live.invoiceId == null || live.invoiceId === inv.id)) {
      return live;
    }
    return readPersistedDianRejection(inv);
  });

  /** Los tres estados fiscales + el de envío, ya traducidos. */
  readonly fiscalCells = computed<FiscalStatusCell[]>(() => {
    const inv = this.detail();
    return inv ? fiscalStatusCells(inv) : [];
  });

  /** Ventana de contingencia con su cuenta regresiva viva. */
  readonly contingency = computed<ContingencyWindow | null>(() => {
    const inv = this.detail();
    return inv ? readContingency(inv, this.nowMs()) : null;
  });

  /**
   * Eventos RADIAN de ESTA factura, en orden cronológico ascendente.
   *
   * El backend los devuelve `id desc` (más nuevo primero); acá se invierten
   * porque una pista de auditoría se lee de lo que pasó primero a lo último.
   * El `id` es el consecutivo del evento, así que ordenar por él es ordenar por
   * el momento en que Vendix lo registró — más fiable que `issued_at`, que es
   * nullable.
   */
  readonly events = computed<DianDocumentEvent[]>(() => {
    const inv = this.detail();
    if (!inv || this.eventsInvoiceId() !== inv.id) {
      return [];
    }
    return [...this.allEvents()].sort((a, b) => a.id - b.id);
  });

  /**
   * Líneas del documento. Se leen PRIMERO los nombres reales del backend
   * (`invoice_items`, como nombra Prisma la relación) y sólo después el alias
   * `items` que el frontend declaraba: leyendo únicamente `items` la tabla
   * salía vacía SIEMPRE, porque ninguna respuesta del backend usa ese nombre.
   *
   * F-018: los importes se normalizan a `number` UNA vez, acá. Prisma
   * serializa `Decimal` como string (`"222.22"`) y la interfaz lo declara
   * ancho a propósito; pasado este punto todo es número y ningún `+`,
   * `toFixed` o comparador del template vuelve a tocar el crudo.
   */
  readonly lines = computed<InvoiceItem[]>(() => {
    const inv = this.detail();
    return (inv?.invoice_items ?? inv?.items ?? []).map((item) => ({
      ...item,
      unit_price: this.toNumber(item?.unit_price),
      discount_amount: this.toNumber(item?.discount_amount),
      tax_amount: this.toNumber(item?.tax_amount),
      total_amount: this.toNumber(item?.total_amount),
    }));
  });

  /**
   * Filas de impuesto crudas (una por fila persistida): solo las consume
   * `priorRegimeHint`, que necesita el enlace por línea (`invoice_item_id`)
   * para el recómputo. El template usa `taxLines` (agrupadas).
   */
  private readonly rawTaxLines = computed<InvoiceTax[]>(() => {
    const inv = this.detail();
    return (inv?.invoice_taxes ?? inv?.taxes ?? []).map((tax) => ({
      ...tax,
      tax_rate: this.toNumber(tax?.tax_rate),
      tax_amount: this.toNumber(tax?.tax_amount),
      taxable_amount: this.toNumber(tax?.taxable_amount),
    }));
  });

  /**
   * B6 — una sola fila por `tax_type|tax_rate`: con dos o más tributos el
   * backend persiste una fila por (línea × tributo), así que plato INC 8 % +
   * envío INC 8 % llegaban como dos filas idénticas. Se suman los importes YA
   * truncados (igual que `aggregateInvoiceTaxes` del ticket). Sin tipo ⇒ IVA
   * (contrato tipado: lo no tipado es IVA).
   */
  readonly taxLines = computed<InvoiceTax[]>(() => {
    const grouped = new Map<string, InvoiceTax>();
    for (const tax of this.rawTaxLines()) {
      const key = `${tax?.tax_type ?? 'iva'}|${tax?.tax_rate}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.tax_amount =
          Number(existing.tax_amount) + Number(tax?.tax_amount);
        existing.taxable_amount =
          Number(existing.taxable_amount) + Number(tax?.taxable_amount);
      } else {
        grouped.set(key, { ...tax });
      }
    }
    return Array.from(grouped.values());
  });

  /**
   * Hint de régimen anterior (B.1, F-051): sólo para documentos pre-fix con
   * líneas inclusivas, sin marcador de schema.
   *
   * Reutiliza el kernel del preview (`computeLineMath`, el mismo que pinta
   * el formulario de creación): si el snapshot de alguna línea inclusiva
   * difiere del recómputo que cierra (base o total a ≥1¢), el documento se
   * calculó con la regla anterior y el total refleja esa regla. Estático y
   * en el bloque de totales: el total NO se reescribe (documento aceptado no
   * se toca, ADR-02) y la corrección es vía nota crédito.
   *
   * Sólo se miran líneas inclusivas sin componente AIU: el camino
   * exclusivo/agregado/AIU es byte-idéntico antes y después del fix, así que
   * ahí no hay residuo que buscar y cualquier diferencia sería un falso
   * positivo. Líneas cuyo recómputo no cierra se saltan por la misma razón.
   */
  readonly priorRegimeHint = computed<string | null>(() => {
    const lines = this.lines();
    if (lines.length === 0) return null;
    const taxes = this.rawTaxLines() as Array<
      InvoiceTax & {
        invoice_item_id?: number | null;
        is_inclusive?: boolean | null;
      }
    >;
    const headerRows = taxes.filter((tax) => tax?.invoice_item_id == null);

    for (const line of lines) {
      const item = line as InvoiceItem & {
        is_inclusive?: boolean | null;
        price_unit_quantity?: number | string | null;
        aiu_component?: string | null;
      };
      if (item?.aiu_component != null) continue;
      const linked = taxes.filter(
        (tax) =>
          tax?.invoice_item_id != null &&
          Number(tax.invoice_item_id) === Number(item?.id),
      );
      const lineTaxes = linked.length > 0 ? linked : headerRows;
      if (lineTaxes.length === 0) continue;
      const selections = lineTaxes.map((tax) => ({
        tax_rate_id:
          Number.isFinite(Number((tax as { tax_rate_id?: unknown })?.tax_rate_id)) &&
          Number((tax as { tax_rate_id?: unknown })?.tax_rate_id) > 0
            ? Number((tax as { tax_rate_id?: unknown })?.tax_rate_id)
            : 0,
        rate: normalizeRatePercent(tax?.tax_rate),
        name: tax?.tax_name ?? '',
        tax_type: tax?.tax_type ?? undefined,
        is_inclusive:
          tax?.is_inclusive === true
            ? true
            : tax?.is_inclusive === false
              ? false
              : item?.is_inclusive === true,
      }));
      if (!selections.some((selection) => selection.is_inclusive === true)) {
        continue;
      }
      const math = computeLineMath({
        quantity: item?.quantity,
        unit_price: item?.unit_price,
        discount_amount: item?.discount_amount,
        price_unit_quantity: item?.price_unit_quantity,
        taxes: selections,
      });
      // Con el centavo en la cuota, un documento viejo que quedó un centavo
      // corto no es de «la regla anterior»: se calla, como siempre.
      if (math.unclosedResidualCents !== 0 || math.settledCents !== 0) continue;
      const snapshotBaseCents =
        Math.round(Number(item?.total_amount) * 100) -
        Math.round(Number(item?.tax_amount) * 100);
      const snapshotTotalCents = Math.round(Number(item?.total_amount) * 100);
      if (
        Math.abs(math.baseCents - snapshotBaseCents) >= 1 ||
        Math.abs(math.totalCents - snapshotTotalCents) >= 1
      ) {
        return 'Este documento se calculó con la regla anterior de impuesto incluido: el total refleja esa regla (base y cuota anteriores). Los documentos nuevos ya cierran con la regla vigente; este se corrige con nota crédito.';
      }
    }
    return null;
  });

  // ───────────────────────────────────────────────────────────────────────────
  // ADQUIRIENTE — snapshot primero, ficha viva después.
  //
  // El orden no es capricho: `customer_name` / `customer_tax_id` son lo que
  // VIAJÓ a la DIAN y lo que hay que mostrar sobre un documento ya emitido,
  // aunque el cliente se haya renombrado después. La ficha viva sólo rellena lo
  // que el snapshot dejó en null — que es el caso normal de una factura creada
  // desde el modal, donde el nombre no se teclea a mano.
  // ───────────────────────────────────────────────────────────────────────────

  /** QUI-1536 — orden de origen; `null` en la facturación directa. */
  readonly orderReference = computed(() => invoiceOrderReference(this.detail()));

  readonly acquirerName = computed(() => {
    const inv = this.detail();
    const snapshot = (inv?.customer_name ?? '').trim();
    if (snapshot) return snapshot;
    return customerDisplayName(inv?.customer, '');
  });

  readonly acquirerDocument = computed(() => {
    const inv = this.detail();
    const id = (inv?.customer_tax_id ?? '').trim();
    if (!id) return '';
    const dv = (inv?.customer_verification_digit ?? '').toString().trim();
    const type = (inv?.customer_document_type ?? '').toString().trim();
    const number = dv ? `${id}-${dv}` : id;
    return type ? `${type} ${number}` : number;
  });

  readonly acquirerEmail = computed(() => {
    const inv = this.detail();
    return (inv?.customer_email ?? inv?.customer?.email ?? '').trim();
  });

  readonly acquirerPhone = computed(() => {
    const inv = this.detail();
    return (inv?.customer_phone ?? inv?.customer?.phone ?? '').trim();
  });

  /**
   * `invoices.customer_address` es JSONB y el histórico guardó ahí tanto un
   * objeto como una cadena suelta. Se aplana a una línea legible sin leer
   * propiedades de un `string`, que devolvería `undefined` en silencio.
   */
  readonly acquirerAddress = computed(() => {
    const raw = this.detail()?.customer_address as unknown;
    if (!raw) return '';
    if (typeof raw === 'string') return raw.trim();
    if (typeof raw !== 'object') return '';
    const addr = raw as Record<string, unknown>;
    const parts = [
      addr['address_line'] ?? addr['address_line_1'] ?? addr['address_line1'],
      addr['city_name'] ?? addr['city'],
      addr['department_name'] ?? addr['state'],
    ]
      .map((part) => (typeof part === 'string' ? part.trim() : ''))
      .filter(Boolean);
    return parts.join(', ');
  });

  readonly hasAcquirer = computed(
    () =>
      !!(
        this.acquirerName() ||
        this.acquirerDocument() ||
        this.acquirerEmail() ||
        this.acquirerPhone()
      ),
  );

  readonly acquirerInitials = computed(() => {
    const name = this.acquirerName();
    if (!name) return '—';
    const initials = name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((word) => word[0]?.toUpperCase() ?? '')
      .join('');
    return initials || '—';
  });

  /**
   * `CustomizationID` en palabras. Un código de dos dígitos en pantalla no le
   * dice nada a nadie, y este en concreto tiene que ser COHERENTE con las
   * líneas: `'09'` sobre líneas sin AIU, o `'10'` sobre líneas con AIU, es un
   * documento que la DIAN rechaza.
   */
  readonly operationTypeLabel = computed(() => {
    const code = (this.detail()?.operation_type ?? '').toString().trim();
    return InvoiceDetailComponent.OPERATION_TYPES[code] ?? (code || 'Estándar');
  });

  /**
   * La declaración de divisa, o `null` cuando la operación fue en pesos.
   *
   * Se exige la MONEDA para pintar el bloque: una `exchange_rate` suelta sobre
   * una operación en COP es ruido histórico, no una operación en divisa.
   */
  readonly exchangeDeclaration = computed(() => {
    const inv = this.detail();
    const currency = (inv?.foreign_currency ?? '').toString().trim();
    if (!currency) return null;

    const rate = this.toNumber(inv?.exchange_rate);
    const foreignTotal = this.toNumber(inv?.foreign_total_amount);

    return {
      currency,
      rate: rate > 0 ? this.currencyService.format(rate) : '',
      foreignTotal:
        foreignTotal > 0
          ? `${foreignTotal.toLocaleString('es-CO', {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })} ${currency}`
          : '',
      date: inv?.exchange_rate_date ?? null,
    };
  });

  /**
   * Estado de la resolución que respalda ESTE documento, con su consumo y su
   * vigencia ya juzgados.
   *
   * Es informativo por diseño (nunca un selector): la resolución de una factura
   * la elige el generador de consecutivos, no el usuario. Lo que sí necesita
   * ver es cuánto rango le queda y cuándo vence, porque las dos cosas hacen
   * fallar la PRÓXIMA emisión y este es el sitio donde las está mirando.
   */
  /**
   * TRAZABILIDAD AIU — qué reglas produjeron los importes de ESTE documento.
   *
   * Se lee de las columnas congeladas de la factura (`aiu_regime`,
   * `aiu_minimum_percent`, `aiu_taxable_matrix`) y NUNCA de la configuración
   * viva de la tienda ni del perfil actual. La razón es la única que importa
   * en un módulo fiscal: el perfil es mutable y el documento emitido no. Si
   * este panel leyera el perfil de hoy, una factura de hace tres meses
   * mostraría una gravabilidad que no es la que se declaró a la DIAN — y sería
   * un panel que miente justo donde se lo consulta para auditar.
   *
   * Devuelve `null` cuando no hay matriz: los documentos que no son AIU no
   * tienen nada que explicar acá y la sección no se pinta.
   */
  readonly aiuTrace = computed(() => {
    const inv = this.detail();
    const matrix = inv?.aiu_taxable_matrix ?? null;
    if (!inv || !matrix) return null;

    // Se nombra la BASE GRAVABLE, no el régimen, y por eso hay un resolvedor en
    // vez de un `??` entre dos claves: bajo `'subtotal'` NINGUNA de las dos
    // trae un régimen legal —no existe— y la cascada anterior caía en «Régimen
    // no declarado / el documento no dejó constancia». Era el peor sitio
    // posible para un hueco: este panel es el que se abre cuando la DIAN
    // pregunta, y afirmaba que no se sabía con qué se calculó un documento que
    // sí lo dejó dicho.
    const basis = resolveInvoiceAiuTaxableBasis(inv);
    const regimeLabel =
      basis === 'utilidad'
        ? 'Decreto 1372/1992 · sólo Utilidad'
        : basis === 'subtotal'
          ? 'Sin tratamiento AIU · base = contrato completo'
          : 'Art. 462-1 ET · AIU completo';
    const regimeHint =
      basis === 'utilidad'
        ? 'Grava sólo la Utilidad. Es el régimen de los contratos de construcción.'
        : basis === 'subtotal'
          ? 'El documento declinó el tratamiento AIU: el impuesto se calculó sobre el valor TOTAL del contrato —costo reembolsable incluido— y sin piso legal, porque no hay AIU que pisar.'
          : 'Grava Administración, Imprevistos y Utilidad.';

    // ── Perfil congelado. La ausencia es información, no un hueco: dice que
    //    la configuración vino de `store_settings`, que es mutable, y que por
    //    tanto no hay una versión inmutable que respalde estos números.
    const snap = inv.profile_snapshot ?? null;
    const has_profile = inv.profile_id != null && inv.profile_version != null;
    const profileLabel = has_profile
      ? `Perfil: ${snap?.profile?.name ?? '#' + inv.profile_id} v${inv.profile_version}`
      : 'Sin perfil';
    const profileTone = has_profile
      ? 'bg-success-light text-success'
      : 'bg-warning-light text-warning';
    const profileHint = has_profile
      ? 'Procedencia: el documento se capturó partiendo de este perfil y guarda de qué versión. La gravabilidad emitida son las columnas de la factura, no el perfil — cambiarlo no altera este documento.'
      : 'Se capturó sin partir de un perfil. Los importes y la gravabilidad son los del documento; no hay preset del que provengan.';

    const frozen_version = inv.profile_version ?? null;
    const current_version = snap?.profile?.current_version ?? null;
    const profileMovedLabel =
      has_profile &&
      frozen_version !== null &&
      current_version !== null &&
      current_version > frozen_version
        ? `El perfil ya va en la versión ${current_version}; este documento se capturó desde la ${frozen_version}. Lo que ves abajo son los importes del documento, no los que el perfil propondría hoy.`
        : null;

    // ── Piso legal. `enforced` dice si se APLICÓ, no si estaba configurado:
    //    son cosas distintas y la que importa para auditar es la primera.
    const minimum = matrix.minimum ?? null;
    const minimumApplied = minimum?.enforced === true;
    const percent = minimum?.percent ?? inv.aiu_minimum_percent ?? null;
    const minimumLabel = minimumApplied
      ? `Piso ${this.formatPercent(percent)}`
      : 'Sin piso legal';
    const minimumHint = minimumApplied
      ? 'La base gravable no bajó de este porcentaje del valor del contrato.'
      : basis === 'utilidad'
        ? 'El Decreto 1372/1992 no fija piso sobre la utilidad del constructor.'
        : basis === 'subtotal'
          ? 'Sin tratamiento AIU no hay piso que aplicar: la base gravable ya es el valor total del contrato.'
          : 'El piso quedó desactivado explícitamente para este documento.';

    // `costo` es el CUARTO bucket, y aparece en la matriz cuando la base es
    // `'subtotal'`: ahí el costo reembolsable sí grava. Sin esta entrada la
    // fila se pintaba con su clave cruda —«costo», en minúscula y sin
    // explicación— justo en la tabla que sustenta la gravabilidad declarada.
    const componentLabel: Record<string, string> = {
      administracion: 'Administración',
      imprevistos: 'Imprevistos',
      utilidad: 'Utilidad',
      costo: 'Costo reembolsable',
    };

    const rows = (matrix.components ?? []).map((c) => ({
      component: c.component,
      label: componentLabel[c.component] ?? c.component,
      taxable: c.taxable === true,
      lines: Number(c.lines) || 0,
      // La matriz guarda los importes como cadena de 2 decimales (viene de
      // `Decimal.toFixed(2)`), así que hay que numerizar antes de formatear:
      // `formatCurrency` recibe `number` y una cadena entraría por el `|| 0`.
      base: this.formatCurrency(Number(c.taxable_amount) || 0),
      tax: this.formatCurrency(Number(c.tax_amount) || 0),
      // Una tarifa se lee como «IVA 19%». `rate_basis` no se pinta: bajo AIU
      // la base no es el total de la línea, y mostrar dos números sin explicar
      // la diferencia confunde más de lo que aclara.
      rates: (c.rates ?? [])
        .map((r) =>
          [
            // `tax_type` viene en minúsculas de la base («iva», «inc»). Son
            // siglas, y en sigla el usuario las reconoce: «IVA 19%».
            r.tax_type ? String(r.tax_type).toUpperCase() : null,
            r.tax_rate != null ? this.formatPercent(r.tax_rate) : null,
          ]
            .filter(Boolean)
            .join(' '),
        )
        .filter((t) => t.length > 0)
        .join(' · '),
    }));

    const gaps = (matrix.taxable_without_rate ?? []).slice();

    return {
      regimeLabel,
      regimeHint,
      profileLabel,
      profileTone,
      profileHint,
      profileMovedLabel,
      minimumApplied,
      minimumLabel,
      minimumHint,
      rows,
      gaps,
      gapsLabel: gaps.map((g) => componentLabel[g] ?? g).join(', '),
    };
  });

  /**
   * Porcentaje legible. Se recorta el `.00` porque «19%» es lo que dice la
   * norma y «19.00%» es lo que dice el `Decimal(5,2)` de la base — el usuario
   * está leyendo la norma, no la columna.
   *
   * F-019: la unidad se normaliza a porcentaje ANTES de formatear (misma
   * guarda que el preview, `normalizeRatePercent`): una fracción colada
   * (`0.08`) se leía «0.08%» junto a la cuota correcta. `8` y `8.00` rinden
   * «8%»; `8.5` rinde «8.50%».
   *
   * Pública porque la plantilla la invoca (AOT no admite `private` en el
   * template).
   */
  formatPercent(value: number | string | null | undefined): string {
    if (value === null || value === undefined || value === '') return '—';
    const n = normalizeRatePercent(value);
    if (n > 0) return `${Number.isInteger(n) ? n : n.toFixed(2)}%`;
    return Number(value) === 0 ? '0%' : String(value);
  }

  /**
   * `issue_date`/`due_date`-shaped civil date (`DD/MM/YYYY`) in the store's
   * timezone. See `formatStoreDate` in `date.util.ts` for the UTC-midnight
   * bifurcation this applies (order-truth-and-invoice-tz-plan, Step 9).
   * Public because the template invokes it (AOT does not allow `private`).
   */
  formatInvoiceDate(value: string | Date | null | undefined): string {
    if (!value) return '';
    return formatStoreDate(value, this.storeSettingsFacade.timezone());
  }

  /**
   * Real-instant date + time (`DD/MM/YYYY HH:mm`) in the store's timezone —
   * for columns that always carry a genuine instant (contingency deadlines,
   * DIAN retry timestamps, DIAN event timestamps), never `issue_date`/
   * `due_date`. Public because the template invokes it.
   */
  formatInvoiceDateTime(value: string | Date | null | undefined): string {
    if (!value) return '';
    return formatPanelDateTime(value, this.storeSettingsFacade.timezone());
  }

  readonly resolutionBanner = computed(() => {
    const res = this.detail()?.resolution;
    if (!res) return null;

    const from = Number(res.range_from) || 0;
    const to = Number(res.range_to) || 0;
    const current = Number(res.current_number) || 0;
    const total = Math.max(0, to - from + 1);
    // `current_number` arranca en `range_from - 1`: hasta que la DIAN no vio un
    // consecutivo, lo consumido es cero y no puede pintarse como uno.
    const used = total > 0 ? Math.min(total, Math.max(0, current - from + 1)) : 0;
    const remaining = Math.max(0, total - used);
    const usedPercent = total > 0 ? Math.round((used / total) * 100) : 0;

    const exhausted = total > 0 && remaining === 0;
    const running_low = !exhausted && total > 0 && remaining <= Math.ceil(total * 0.1);

    const valid_to = res.valid_to ? new Date(res.valid_to) : null;
    const days_left =
      valid_to && !Number.isNaN(valid_to.getTime())
        ? Math.floor((valid_to.getTime() - this.nowMs()) / 86_400_000)
        : null;
    const expired = days_left !== null && days_left < 0;
    const expiring = !expired && days_left !== null && days_left <= 30;

    const tone = (state: 'ok' | 'warn' | 'bad') =>
      state === 'bad'
        ? 'bg-error-light text-error'
        : state === 'warn'
          ? 'bg-warning-light text-warning'
          : 'bg-success-light text-success';

    return {
      number: `Resolución ${res.resolution_number}`,
      prefix: res.prefix,
      rangeFrom: from,
      rangeTo: to,
      usedPercent,
      usageLabel: exhausted
        ? 'Rango agotado'
        : `Consecutivo ${current} · quedan ${remaining} de ${total}`,
      usageTone: tone(exhausted ? 'bad' : running_low ? 'warn' : 'ok'),
      barTone: exhausted
        ? 'bg-error'
        : running_low
          ? 'bg-warning'
          : 'bg-success',
      validityLabel: expired
        ? 'Vigencia vencida'
        : days_left === null
          ? 'Sin vigencia registrada'
          : expiring
            ? `Vence en ${days_left} día${days_left === 1 ? '' : 's'}`
            : `Vigente hasta ${formatDateOnlyUTC(res.valid_to!)}`,
      validityTone: tone(expired ? 'bad' : expiring || days_left === null ? 'warn' : 'ok'),
    };
  });

  readonly withholdingAmount = computed(() =>
    this.toNumber(this.detail()?.withholding_amount),
  );

  readonly shippingAmount = computed(() =>
    this.toNumber(this.detail()?.shipping_amount),
  );

  /**
   * Lo que de verdad entra a caja: el total facturado MENOS la retención que el
   * adquiriente practica. No es el total del documento —ese no la resta, §11.9.1—
   * y por eso vive en su propio bloque y con su propio rótulo.
   */
  readonly netCollectable = computed(() =>
    Math.max(0, this.toNumber(this.detail()?.total_amount) - this.withholdingAmount()),
  );

  readonly canValidate = computed(() => this.detail()?.status === 'draft');

  readonly canSend = computed(() => this.detail()?.status === 'validated');

  /**
   * Un documento en contingencia sigue en `validated` —`handleContingency` no
   * toca `status`—, así que el botón es el mismo. Cambia el verbo: no se está
   * enviando por primera vez, se está saldando la deuda de las 48 h.
   */
  readonly sendLabel = computed(() =>
    this.detail()?.transmission_status === 'contingency'
      ? 'Retransmitir a la DIAN'
      : 'Enviar',
  );

  /**
   * Reenvio por correo: el backend solo rechaza `draft` (INVOICING_DELIVERY_002),
   * pero el paquete util lleva CUFE/QR, que solo existen una vez la DIAN acepta.
   */
  readonly canDeliver = computed(() => this.detail()?.status === 'accepted');

  /**
   * REENVÍO. `VALID_TRANSITIONS` del backend autoriza `rejected → sent`, que es
   * la única forma legítima de volver a intentar un documento que la DIAN
   * devolvió (corregido antes, se entiende). No existe endpoint de "resend".
   */
  readonly canResend = computed(() => this.detail()?.status === 'rejected');

  /**
   * Qué documentos admiten corrección por nota crédito o débito.
   *
   * NO es cosmético dejar fuera al resto. `credit-notes.service.ts` NO valida
   * el `invoice_type` del documento referenciado (filtra por `id` a secas), así
   * que el backend aceptaría una nota crédito contra un documento equivalente
   * POS — y eso es un error fiscal: la Res. 000165/2023 exige para el POS una
   * nota de ajuste de documento equivalente ('93'/'94'), no una nota crédito.
   * Como el backend no pone la puerta, la pone la UI: es el único sitio donde
   * hoy se puede evitar gastar un consecutivo en un documento que la DIAN va a
   * rechazar. Ver el reporte de contratos del backend.
   */
  readonly isCorrectableType = computed(() => {
    const type = this.detail()?.invoice_type;
    return type === 'sales_invoice' || type === 'export_invoice';
  });

  /**
   * `invoices.qr_code` NO es una imagen: es el CONTENIDO del QR.
   *
   * El Anexo Técnico 1.9 §11.2 define ese campo como el texto que se codifica
   * —`NumFac`, `FecFac`, `NitFac`, `DocAdq`, `ValFac`, `ValIva`, `ValOtroIm`,
   * `ValTolFac`, `CUFE` y, en la última línea, la URL del catálogo—, no como un
   * PNG ni un data URI. Pasárselo a `<img [src]>` producía en cada factura
   * aceptada un `net::ERR_UNKNOWN_URL_SCHEME` en consola y un recuadro roto en
   * pantalla: el navegador intentaba resolver «numfac: DEV18FecFac: …» como si
   * fuera una URL.
   *
   * Así que solo se pinta como imagen lo que de verdad puede serlo. El texto
   * plano del payload —que siempre trae espacios y saltos de línea— nunca pasa
   * este filtro. No se genera el QR acá: dibujarlo exigiría una librería nueva y
   * una decisión de producto que no es de esta tarea; lo que sí se hace es dejar
   * de mostrar algo roto y ofrecer el enlace, que es para lo que sirve el QR.
   */
  readonly qrImageSrc = computed<string | null>(() => {
    const raw = this.detail()?.qr_code;
    if (typeof raw !== 'string') {
      return null;
    }
    const value = raw.trim();
    if (/\s/.test(value)) {
      return null;
    }
    return /^(data:image\/|https?:\/\/)/i.test(value) ? value : null;
  });

  /**
   * La URL de verificación en el catálogo DIAN, extraída del payload del QR.
   *
   * Es la última línea del contenido del QR y lo único que el adquiriente hace
   * con él: abrir el documento en el portal de la DIAN. Cuando el payload no la
   * trae se reconstruye desde el CUFE con el mismo host que usa el backend, para
   * que una factura aceptada nunca se quede sin forma de verificarse.
   */
  readonly dianCatalogUrl = computed<string | null>(() => {
    const raw = this.detail()?.qr_code;
    if (typeof raw === 'string') {
      const match = raw.match(/https?:\/\/[^\s"']+searchqr[^\s"']*/i);
      if (match) {
        return match[0];
      }
    }
    return null;
  });

  /**
   * El backend exige la factura ACEPTADA (`INVOICING_STATUS_002`, mensaje
   * «Invoice must be accepted by DIAN first»). Ofrecer el botón antes sería
   * ofrecer un 400.
   */
  readonly canCreateNote = computed(
    () => this.isCorrectableType() && this.detail()?.status === 'accepted',
  );

  /**
   * POR QUÉ los botones están apagados, en el idioma del comerciante.
   *
   * Un botón gris sin explicación es la misma pared que un botón ausente. Cada
   * rama nombra el estado real y qué falta para salir de él.
   */
  readonly noteBlockedReason = computed<string | null>(() => {
    const inv = this.detail();
    if (!inv || this.canCreateNote()) {
      return null;
    }
    switch (inv.status) {
      case 'draft':
        return 'La factura todavía está en borrador: valídala y envíala a la DIAN. Mientras no esté emitida se corrige editándola, o se cancela.';
      case 'validated':
        return 'La factura está validada pero aún no se envió a la DIAN. Envíala primero; hasta entonces todavía puedes cancelarla sin nota.';
      case 'sent':
        return 'La factura está en la DIAN esperando veredicto. Las notas se habilitan cuando quede aceptada.';
      case 'rejected':
        return 'La DIAN rechazó la factura, así que no se corrige con una nota: con «Corregir datos» ajusta el cliente, los códigos o las descripciones y reenvíala con el mismo número. Si cambia el total, anúlala y vuelve a facturar.';
      case 'cancelled':
        return 'La factura fue cancelada antes de emitirse: nunca llegó a la DIAN y no admite nota.';
      case 'voided':
        return 'La factura está anulada. Una nota solo corrige documentos aceptados.';
      default:
        return 'Las notas crédito y débito solo se emiten sobre una factura ya aceptada por la DIAN.';
    }
  });

  readonly canAccept = computed(() => this.detail()?.status === 'sent');

  readonly canReject = computed(() => this.detail()?.status === 'sent');

  readonly canCancel = computed(
    () =>
      this.detail()?.status === 'draft' ||
      this.detail()?.status === 'validated',
  );

  /**
   * Anular sólo lo que la DIAN NUNCA aceptó.
   *
   * `accepted` salía de acá y el backend contestaba 409 sin excepción
   * (`invoice-flow.service.ts` → `void()`): el botón era un callejón sin
   * salida que además insinuaba que anular una factura ya aceptada era
   * posible. La acción correcta para ese estado ya está al lado —
   * `canCreateNote()` habilita «Nota crédito» y «Nota débito» exactamente
   * para `accepted`, y el bloque «Corrección fiscal» las anuncia incluso
   * cuando todavía no aplican—, así que quitarlo no deja al usuario sin
   * salida: lo deja con la única que la DIAN reconoce.
   */
  readonly canVoid = computed(() => this.detail()?.status === 'rejected');

  /**
   * QUI-1114 — una factura rechazada se corrige (cliente, códigos y
   * descripciones) antes de reenviarla con el mismo número. Las notas crédito
   * y débito tienen su propio flujo y no pasan por aquí.
   */
  readonly canCorrectRejected = computed(() => {
    const inv = this.detail();
    return (
      inv?.status === 'rejected' &&
      inv.invoice_type !== 'credit_note' &&
      inv.invoice_type !== 'debit_note'
    );
  });

  /** `FAB10a: Valor del CUFE no está calculado correctamente`. */
  describeReason(reason: DianRejectionReason): string {
    return formatReason(reason);
  }

  // ── Helpers de presentación (delegan en el util) ──────────

  tone = toneClasses;
  retryLabel = retryStatusLabel;
  retryTone = retryStatusTone;
  eventLabel = dianEventLabel;
  eventStatus = dianEventStatusLabel;
  eventTone = dianEventStatusTone;

  /**
   * Acepta el `Decimal` serializado como string (F-018): el servicio ya
   * lo numeriza, pero la firma ancha evita que un llamador futuro tenga que
   * elegir entre mentirle al compilador o pre-convertir por su cuenta.
   */
  formatCurrency(value: number | string | null | undefined): string {
    return this.currencyService.format(Number(value) || 0);
  }

  /** True when the line consumed packaging stock different from its quantity. */
  isPackageLine(item: InvoiceItem): boolean {
    const consumed = Number(item.stock_units_consumed ?? 0);
    return (
      Number.isFinite(consumed) &&
      consumed > 0 &&
      consumed !== Number(item.quantity)
    );
  }

  /** Units of stock consumed per sold unit (packaging factor), rounded to 2dp. */
  packagePerUnit(item: InvoiceItem): number {
    const consumed = Number(item.stock_units_consumed ?? 0);
    const qty = Number(item.quantity) || 1;
    return Math.round((consumed / qty) * 100) / 100;
  }

  /**
   * `CustomizationID` → rótulo. Tabla estática porque es un catálogo cerrado de
   * la DIAN, no una configuración de la tienda.
   */
  private static readonly OPERATION_TYPES: Record<string, string> = {
    '09': 'AIU',
    '10': 'Estándar',
    '11': 'Mandatos',
    '12': 'Transporte',
    '20': 'Nota crédito que referencia factura',
    '22': 'Nota crédito sin referencia a factura',
    '30': 'Nota débito que referencia factura',
    '32': 'Nota débito sin referencia a factura',
  };

  /**
   * Cómo se rotula la marca AIU de una línea, y qué explica al pasar el cursor.
   *
   * El texto de ayuda no es adorno: hay TRES bases gravables y la misma línea
   * de «Imprevistos» lleva impuesto o no según cuál rija —`'aiu'` y
   * `'subtotal'` la gravan, `'utilidad'` no—. Lo que la pantalla puede afirmar
   * sin conocer la base es qué componente es; lo demás lo dice la línea misma
   * con su columna de impuestos, y el panel de trazabilidad de arriba nombra la
   * base con la que se calculó.
   *
   * Los textos decían «los dos regímenes» y contaban de menos: con la tercera
   * base, «gravable en los dos» es una afirmación falsa en el sitio donde se
   * audita un documento ya emitido.
   */
  aiuLabel(item: InvoiceItem): { label: string; hint: string } | null {
    switch (item.aiu_component) {
      case 'administracion':
        return {
          label: 'AIU · Administración',
          hint: 'Componente de Administración del contrato AIU. Es la línea que lleva la nota «Contrato de servicios AIU por concepto de:» exigida por el Anexo 1.9 §CAV03.',
        };
      case 'imprevistos':
        return {
          label: 'AIU · Imprevistos',
          hint: 'Componente de Imprevistos. Grava bajo el Art. 462-1 ET y cuando se declinó el tratamiento AIU (base = contrato completo); bajo el Decreto 1372/1992 queda fuera de la base gravable y se emite sin bloque de impuestos.',
        };
      case 'utilidad':
        return {
          label: 'AIU · Utilidad',
          hint: 'Componente de Utilidad. Es la única porción que es base gravable en las TRES bases: AIU completo, sólo utilidad, y contrato completo.',
        };
      case 'contrato':
        // Modelo 1 (`no_sumada`, ADR-6): esta línea ES el contrato completo,
        // no un componente entre otros tres — sin este `case` caía al
        // `default` y se pintaba sin marca alguna, indistinguible de una
        // línea de costo reembolsable.
        return {
          label: 'AIU · Contrato completo',
          hint: 'Modelo 1: esta línea declara el contrato AIU completo en un solo renglón. Administración, Imprevistos y Utilidad se reparten puertas adentro por los porcentajes configurados — no como líneas separadas del documento.',
        };
      default:
        return null;
    }
  }

  /**
   * La segunda línea fiscal de un ítem: unidad declarada y subcuenta PUC.
   *
   * Cadena vacía cuando no hay nada que decir — `null` obligaría al template a
   * distinguir dos formas de ausencia sin ganar nada.
   */
  lineFiscalNote(item: InvoiceItem): string {
    const parts: string[] = [];
    if (item.unit_code) parts.push(`Unidad ${item.unit_code}`);
    if (item.account_code) parts.push(`Cuenta ${item.account_code}`);
    return parts.join(' · ');
  }

  /**
   * Prisma serializa `Decimal` como STRING. `value > 0` sobre `"37500"` es una
   * comparación entre string y number que TypeScript no deja pasar y que en
   * JavaScript daría el resultado correcto por coerción — pero `"0.00" > 0` es
   * `false` y `"" > 0` también, de modo que el único camino honesto es
   * normalizar una vez y comparar números.
   */
  private toNumber(value: number | string | null | undefined): number {
    const parsed = typeof value === 'string' ? Number(value) : (value ?? 0);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  // ── Transiciones de estado ────────────────────────────────

  onValidate(): void {
    const inv = this.detail();
    if (inv) {
      this.store.dispatch(InvoicingActions.validateInvoice({ id: inv.id }));
    }
  }

  onSend(): void {
    const inv = this.detail();
    if (inv && !this.sending()) {
      this.sending.set(true);
      this.store.dispatch(InvoicingActions.sendInvoice({ id: inv.id }));
    }
  }

  onAccept(): void {
    const inv = this.detail();
    if (inv) {
      this.store.dispatch(InvoicingActions.acceptInvoice({ id: inv.id }));
    }
  }

  onReject(): void {
    const inv = this.detail();
    if (inv) {
      this.store.dispatch(InvoicingActions.rejectInvoice({ id: inv.id }));
    }
  }

  onCancel(): void {
    const inv = this.detail();
    if (inv) {
      this.store.dispatch(InvoicingActions.cancelInvoice({ id: inv.id }));
    }
  }

  /** Tras corregir, se recarga el detalle para pintar los datos nuevos. */
  onRejectedCorrected(): void {
    const inv = this.detail();
    if (inv) {
      this.store.dispatch(InvoicingActions.loadInvoice({ id: inv.id }));
    }
  }

  onVoid(): void {
    const inv = this.detail();
    if (inv) {
      this.store.dispatch(InvoicingActions.voidInvoice({ id: inv.id }));
    }
  }

  // ── Eventos RADIAN ────────────────────────────────────────

  reloadEvents(): void {
    const inv = this.detail();
    if (inv && !this.eventsLoading()) {
      this.store.dispatch(InvoicingActions.loadDianEvents({ invoiceId: inv.id }));
    }
  }

  openEventModal(): void {
    this.eventModalOpen.set(true);
  }

  // ── Corrección fiscal ─────────────────────────────────────

  /**
   * Abre el modal de notas YA en el tipo elegido.
   *
   * El tipo se preselecciona en vez de dejar que el usuario lo cambie dentro:
   * quien pulsa «Nota débito» ya decidió, y abrir en «crédito» con un conmutador
   * es la clase de paso extra en el que se emite el documento equivocado.
   */
  openNoteModal(type: 'credit' | 'debit'): void {
    if (!this.canCreateNote()) {
      return;
    }
    this.noteModalType.set(type);
    this.noteModalOpen.set(true);
  }

  // ── Documentos ────────────────────────────────────────────

  copyCufe(): void {
    const cufe = this.detail()?.cufe;
    if (cufe) {
      navigator.clipboard.writeText(cufe);
      this.toast.success('CUFE copiado');
    }
  }

  openDeliverModal(): void {
    this.deliverEmailControl.reset(this.acquirerEmail());
    this.deliverModalOpen.set(true);
  }

  confirmDeliver(): void {
    const inv = this.detail();
    if (!inv || this.delivering()) {
      return;
    }
    this.deliverEmailControl.markAsTouched();
    if (this.deliverEmailControl.invalid) {
      return;
    }
    this.delivering.set(true);
    this.invoicingService
      .deliverInvoice(inv.id, this.deliverEmailControl.value.trim())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.delivering.set(false);
          this.deliverModalOpen.set(false);
          this.toast.success(
            response?.message ||
              `Factura reenviada a ${response?.data?.recipient ?? 'el correo indicado'}`,
          );
        },
        error: (error: unknown) => {
          this.delivering.set(false);
          this.toast.error(describeApiFailure(error).message);
        },
      });
  }

  /**
   * Descarga el PDF pidiendo la URL FIRMADA.
   *
   * `invoices.pdf_url` NO es una URL sino la llave S3
   * (`stores/{id}/invoices/{id}/invoice-XXX.pdf`, ver `invoice-pdf.service.ts`):
   * el `window.open(invoice.pdf_url)` anterior abría una ruta relativa rota.
   * `GET :id/pdf` la firma, y si la factura todavía no tiene PDF lo genera.
   *
   * Va por el servicio y no por NgRx a propósito: es una LECTURA, y encadenar
   * el `window.open` a un effect alejaría la apertura del gesto del usuario que
   * la autoriza. El error se reporta con el mismo copy curado que usan los
   * effects (`describeApiFailure` → `ERROR_MESSAGES[error_code]`), nunca con el
   * mensaje de desarrollador del backend.
   */
  downloadPdf(): void {
    const inv = this.detail();
    if (!inv || this.pdfLoading()) {
      return;
    }
    this.pdfLoading.set(true);
    this.invoicingService
      .getInvoicePdfUrl(inv.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.pdfLoading.set(false);
          const url = response?.data?.url;
          if (!url) {
            this.toast.error('El servidor no devolvió la URL del PDF');
            return;
          }
          this.openUrl(url);
        },
        error: (error: unknown) => {
          this.pdfLoading.set(false);
          this.toast.error(describeApiFailure(error).message);
        },
      });
  }

  /**
   * Imprime la factura por el Print Gateway.
   *
   * NO se le pasa plantilla: la resuelve el servidor leyendo el snapshot del
   * perfil que la factura tiene congelado. Si el cliente pudiera elegirla, dos
   * impresiones del mismo documento fiscal podrían verse distintas, y eso es
   * exactamente lo que una reimpresión no debe poder hacer.
   *
   * Sin `fallbackRequest`: el emisor local no sabe armar un documento fiscal
   * (CUFE, QR, resolución), así que un «fallback» produciría un papel que
   * PARECE una factura y no lo es. Si el gateway falla, se dice.
   */
  printInvoice(): void {
    const inv = this.detail();
    if (!inv || this.printing()) {
      return;
    }
    this.printing.set(true);
    void this.printService
      .printViaGateway({
        formatType: 'fiscal_electronic_invoice',
        documentId: inv.id,
        title: inv.invoice_number,
      })
      .then((result) => {
        this.printing.set(false);
        if (!result) {
          this.toast.error(
            `No se pudo imprimir: revisa el formato «Factura Electrónica (DIAN)» en ${PRINT_FORMATS_MENU_PATH}.`,
          );
        }
      })
      .catch((error: unknown) => {
        this.printing.set(false);
        this.toast.error(describeApiFailure(error).message);
      });
  }

  /** Reconstruye el PDF en el servidor. Mutación ⇒ va por acción + effect. */
  regeneratePdf(): void {
    const inv = this.detail();
    if (inv && !this.pdfRegenerating()) {
      this.store.dispatch(InvoicingActions.regenerateInvoicePdf({ id: inv.id }));
    }
  }

  /**
   * Descarga el XML firmado.
   *
   * NO hay endpoint de XML en `invoicing.controller.ts` — se verificó ruta por
   * ruta. Lo que sí hay es la columna `invoices.xml_document`, que viaja entera
   * en el payload de la factura porque el backend hace `include` sin `select`.
   * Con eso el archivo se arma en el navegador, sin inventar una ruta que el
   * servidor no expone.
   */
  downloadXml(): void {
    const inv = this.detail();
    const xml = inv?.xml_document;
    if (!inv || !xml) {
      return;
    }
    const blob = new Blob([xml], { type: 'application/xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${inv.invoice_number}.xml`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    // El objeto vive hasta que el navegador termina de leerlo; revocarlo en el
    // mismo tick aborta la descarga en algunos navegadores.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /**
   * Abre una URL firmada. Si el bloqueador de ventanas emergentes la corta,
   * `window.open` devuelve `null` y hay que DECIRLO: un click sin efecto ni
   * mensaje es el mismo fallo silencioso que este trabajo vino a cerrar.
   */
  private openUrl(url: string): void {
    const opened = window.open(url, '_blank', 'noopener');
    if (!opened) {
      this.toast.warning(
        'El navegador bloqueó la ventana del documento. Permite las ventanas emergentes para este sitio.',
      );
    }
  }

  navigateToOrder(): void {
    // Emit event for parent to handle navigation
    this.isOpen.set(false);
  }

  onClose(): void {
    this.isOpen.set(false);
  }

  getStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      draft: 'Borrador',
      validated: 'Validada',
      sent: 'Enviada',
      accepted: 'Aceptada',
      rejected: 'Rechazada',
      cancelled: 'Cancelada',
      voided: 'Anulada',
    };
    return labels[status] || status;
  }

  getTypeLabel(type: string): string {
    const labels: Record<string, string> = {
      sales_invoice: 'Factura de Venta',
      purchase_invoice: 'Factura de Compra',
      credit_note: 'Nota Crédito',
      debit_note: 'Nota Débito',
      export_invoice: 'Factura de Exportación',
    };
    return labels[type] || type;
  }

  getStatusClasses(status: string): Record<string, boolean> {
    const map: Record<string, string> = {
      draft: 'bg-[var(--color-surface-secondary)] text-text-secondary',
      validated: 'bg-[var(--color-info-light)] text-[var(--color-info)]',
      sent: 'bg-[var(--color-info-light)] text-[var(--color-info)]',
      accepted: 'bg-success-light text-success',
      rejected: 'bg-error-light text-error',
      cancelled: 'bg-warning-light text-warning',
      voided: 'bg-[var(--color-surface-secondary)] text-text-secondary',
    };
    const classes = (map[status] || 'bg-[var(--color-surface-secondary)] text-text-secondary').split(' ');
    return classes.reduce((acc, cls) => ({ ...acc, [cls]: true }), {} as Record<string, boolean>);
  }
}
