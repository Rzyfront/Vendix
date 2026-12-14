import {
  Component,
  output,
  model,
  inject,
  effect,
  DestroyRef,
  signal,
  computed,
} from '@angular/core';
import { NgClass, CurrencyPipe } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import { MAX_BULK_RECORDS } from '../../../../../../shared/utils/run-chunked';
// Solo tipos. El runtime (7,2 MB) llega por `await import('xlsx')` en los dos
// puntos que de verdad lo usan: descargar la plantilla y leer el archivo.
import type * as XLSX from 'xlsx';
import {
  ModalComponent,
  ButtonComponent,
  IconComponent,
  ToastService,
} from '../../../../../../shared/components';
import {
  StepsLineComponent,
  StepsLineItem,
} from '../../../../../../shared/components/steps-line/steps-line.component';
import {
  PurchaseOrdersService,
  CheckBulkPurchaseLineResult,
} from '../../services/purchase-orders.service';
import { BulkUploadLogService } from '../../../bulk-uploads/services/bulk-upload-log.service';
import type { ImportDocumentLine } from '../../../settings/imports/services/document-lines.api';
import {
  applyBulkLineMatch,
  bulkRowBasicErrors,
  mapWithConcurrency,
} from '../utils/bulk-row-check.util';

/** Filas por llamada a `bulk/check-lines` (tope del backend). */
const CHECK_LINES_CHUNK = 100;
/** QUI-1004 — `bulk/check-lines` batches validated in parallel. */
const CHECK_LINES_CONCURRENCY = 4;

/**
 * QUI-1004 — datos de la carga para el registro de cargas masivas. Se
 * registra cuando la orden de compra termina (ahí se conoce la PO-XXX).
 */
export interface PopBulkImportSummary {
  file_name: string;
  file_hash: string | null;
  total_rows: number;
  failed_rows: number;
}

export interface PopBulkImport {
  items: object[];
  summary: PopBulkImportSummary;
}

/** A row of today's load already matched with a catalog product. */
export interface PopMatchedBulkRow {
  name: string;
  sku: string;
  unit_cost: number;
  cost_price: number;
  quantity: number;
  stock_quantity: number;
  product_id: number;
  product_variant_id: number | null;
  will_create: false;
}

export interface PopDocumentLineRows {
  /** Same keys `confirmImport` emits for a matched row. */
  items: PopMatchedBulkRow[];
  /** Labels of lines whose catalog product has no SKU (the cart keys a line by its code). */
  without_code: string[];
}

/**
 * u5-20 — lines of «Llevar al asistente» (`GET …/document-lines`, u3-16) as
 * rows of this modal's load, so POP adds them through the same path as an
 * Excel matched with `bulk/check-lines`: existing product, its code (SKU of
 * the catalog), quantity and cost. Without cost the line enters at 0, as a
 * file without «Precio Compra» does today.
 */
export function documentLinesToPopBulkRows(lines: readonly ImportDocumentLine[]): PopDocumentLineRows {
  const items: PopMatchedBulkRow[] = [];
  const without_code: string[] = [];
  for (const line of lines) {
    const sku = line.sku?.trim() ?? '';
    const name = line.name?.trim() || sku;
    if (!sku) {
      without_code.push(name || `Producto ${line.product_id}`);
      continue;
    }
    const unit_cost = line.unit_cost ?? 0;
    items.push({
      name,
      sku,
      unit_cost,
      cost_price: unit_cost,
      quantity: line.quantity,
      stock_quantity: line.quantity,
      product_id: line.product_id,
      product_variant_id: line.product_variant_id ?? null,
      will_create: false,
    });
  }
  return { items, without_code };
}

interface AnalyzedItem {
  /** Fila del Excel (la de encabezados es la 1). */
  row_number: number;
  /** Producto existente que corresponde a la fila (QUI-1004). */
  product_id?: number | null;
  product_variant_id?: number | null;
  /** No existe en el catálogo: se crea al crear la orden (QUI-1004). */
  will_create?: boolean;
  name: string;
  sku: string;
  barcode?: string;
  unit_cost: number;
  quantity: number;
  cost_price: number;
  stock_quantity: number;
  base_price: number;
  profit_margin: number;
  product_type?: string;
  track_inventory?: boolean;
  pricing_type?: string;
  tax_category_ids?: number[];
  description?: string;
  brand_id?: string;
  category_ids?: string;
  state?: string;
  available_for_ecommerce?: boolean;
  is_featured?: boolean;
  allow_pos_price_override?: boolean;
  has_multiple_price_tiers?: boolean;
  // Packaging (units-per-package) is tier-owned now, not a product field.
  weight: number;
  is_on_sale?: boolean;
  sale_price?: number;
  status: 'ready' | 'warning' | 'error';
  warnings: string[];
  errors: string[];
}

interface AnalysisResult {
  total: number;
  valid: number;
  warnings: number;
  errors: number;
  /** Filas sin error cuyo producto no existe: se crearán. */
  new_products: number;
  items: AnalyzedItem[];
}

@Component({
  selector: 'app-pop-bulk-data-modal',
  standalone: true,
  imports: [
    NgClass,
    CurrencyPipe,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    StepsLineComponent,
  ],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      (cancel)="onCancel()"
      [size]="'lg'"
      title="Carga Masiva al Pedido"
      (closed)="onCancel()"
      subtitle="Importa productos desde un archivo Excel al pedido de compra"
    >
      <!-- INTRO SCREEN -->
      @if (showingIntro()) {
        <div class="space-y-3">
          <div class="text-center">
            <div
              class="inline-flex items-center justify-center w-12 h-12 bg-primary/10 rounded-full mb-2"
            >
              <app-icon
                name="shopping-cart"
                [size]="24"
                class="text-primary"
              ></app-icon>
            </div>
            <h3 class="text-base font-semibold text-gray-900">
              Carga masiva al pedido
            </h3>
            <p class="text-xs text-gray-500 mt-0.5">
              Importa productos desde un archivo Excel al pedido de compra
            </p>
          </div>

          <div class="space-y-2">
            <div
              class="flex items-start gap-2.5 px-3 py-2 bg-blue-50 rounded-lg border border-blue-100"
            >
              <div
                class="flex items-center justify-center w-6 h-6 rounded-full bg-blue-600 text-white text-[10px] font-bold shrink-0"
              >
                1
              </div>
              <div>
                <p class="text-xs font-medium text-blue-900">
                  Descarga la plantilla
                </p>
                <p class="text-[11px] text-blue-700">
                  Excel con columnas pre-configuradas para tus productos.
                </p>
              </div>
            </div>
            <div
              class="flex items-start gap-2.5 px-3 py-2 bg-indigo-50 rounded-lg border border-indigo-100"
            >
              <div
                class="flex items-center justify-center w-6 h-6 rounded-full bg-indigo-600 text-white text-[10px] font-bold shrink-0"
              >
                2
              </div>
              <div>
                <p class="text-xs font-medium text-indigo-900">
                  Completa los datos
                </p>
                <p class="text-[11px] text-indigo-700">
                  Nombre, SKU, Precio Compra, Cantidad y más.
                </p>
              </div>
            </div>
            <div
              class="flex items-start gap-2.5 px-3 py-2 bg-violet-50 rounded-lg border border-violet-100"
            >
              <div
                class="flex items-center justify-center w-6 h-6 rounded-full bg-violet-600 text-white text-[10px] font-bold shrink-0"
              >
                3
              </div>
              <div>
                <p class="text-xs font-medium text-violet-900">
                  Sube el archivo
                </p>
                <p class="text-[11px] text-violet-700">
                  Excel (.xlsx, .xls) o CSV. Máx. 10.000 productos por archivo.
                </p>
              </div>
            </div>
            <div
              class="flex items-start gap-2.5 px-3 py-2 bg-green-50 rounded-lg border border-green-100"
            >
              <div
                class="flex items-center justify-center w-6 h-6 rounded-full bg-green-600 text-white text-[10px] font-bold shrink-0"
              >
                4
              </div>
              <div>
                <p class="text-xs font-medium text-green-900">
                  Revisa y confirma
                </p>
                <p class="text-[11px] text-green-700">
                  Vista previa producto por producto antes de importar al
                  pedido.
                </p>
              </div>
            </div>
          </div>

          <div class="bg-gray-50 border rounded-lg px-3 py-2">
            <p class="text-[11px] font-medium text-gray-700 mb-1">
              Ejemplo de Excel:
            </p>
            <div class="overflow-x-auto">
              <table class="text-[10px] text-gray-500 font-mono">
                <thead>
                  <tr class="border-b border-gray-200">
                    <th class="px-2 py-0.5 text-left text-gray-600">Nombre</th>
                    <th class="px-2 py-0.5 text-left text-gray-600">SKU</th>
                    <th class="px-2 py-0.5 text-left text-gray-600">Tipo</th>
                    <th class="px-2 py-0.5 text-right text-gray-600">
                      Precio Venta
                    </th>
                    <th class="px-2 py-0.5 text-right text-gray-600">
                      Precio Compra
                    </th>
                    <th class="px-2 py-0.5 text-right text-gray-600">
                      Cantidad Inicial
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td class="px-2 py-0.5">Camiseta Básica Blanca</td>
                    <td class="px-2 py-0.5">CAM-BAS-BLA-001</td>
                    <td class="px-2 py-0.5">Producto</td>
                    <td class="px-2 py-0.5 text-right">15000</td>
                    <td class="px-2 py-0.5 text-right">8000</td>
                    <td class="px-2 py-0.5 text-right">50</td>
                  </tr>
                  <tr>
                    <td class="px-2 py-0.5">Pantalón Jean Clásico</td>
                    <td class="px-2 py-0.5">PAN-JEA-CLA-032</td>
                    <td class="px-2 py-0.5">Producto</td>
                    <td class="px-2 py-0.5 text-right">45000</td>
                    <td class="px-2 py-0.5 text-right">22000</td>
                    <td class="px-2 py-0.5 text-right">30</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div
            class="flex items-center justify-between pt-1.5 border-t border-gray-100"
          >
            <label class="flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                [checked]="dontShowIntroAgain()"
                (change)="toggleDontShowAgain()"
                class="w-3.5 h-3.5 rounded border-gray-300 text-primary focus:ring-primary"
              />
              <span class="text-[11px] text-gray-500">No volver a mostrar</span>
            </label>
            <div class="flex items-center gap-1.5">
              <div class="w-16 h-1 bg-gray-200 rounded-full overflow-hidden">
                <div
                  class="h-full bg-primary rounded-full transition-all duration-100"
                  [style.width.%]="introProgress()"
                ></div>
              </div>
              <span class="text-[10px] text-gray-400"
                >{{ introCountdown() }}s</span
              >
            </div>
          </div>
        </div>
      }

      <!-- WIZARD -->
      @if (!showingIntro()) {
        <div class="mb-4">
          <app-steps-line
            [steps]="steps"
            [currentStep]="currentStep()"
            size="sm"
          ></app-steps-line>
        </div>

        <!-- STEP 0: Preparar -->
        @if (currentStep() === 0) {
          <div class="space-y-3">
            <div
              class="bg-blue-50 px-3 py-2 rounded-lg border border-blue-100 flex items-start gap-2"
            >
              <app-icon
                name="info"
                [size]="14"
                class="text-blue-600 shrink-0 mt-0.5"
              ></app-icon>
              <p class="text-[11px] text-blue-800 leading-relaxed">
                <span class="font-medium">Descarga la plantilla</span>, completa
                los datos de tus productos y sube el archivo. Formatos: .xlsx,
                .xls, .csv · Máx. 10.000 productos.
              </p>
            </div>

            <div>
              <p class="text-xs font-medium text-gray-700 mb-2">
                1. Descarga una plantilla
              </p>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div
                  class="border border-indigo-200 hover:border-indigo-500 bg-indigo-50 rounded-lg px-3 py-2.5 cursor-pointer transition-all group flex items-center gap-3"
                  (click)="downloadTemplate('quick')"
                >
                  <div
                    class="p-1.5 bg-indigo-100 rounded-full text-indigo-600 group-hover:bg-indigo-600 group-hover:text-white transition-colors shrink-0"
                  >
                    <app-icon name="check-circle" [size]="16"></app-icon>
                  </div>
                  <div class="min-w-0">
                    <p class="font-semibold text-indigo-900 text-xs">
                      Plantilla Rápida
                    </p>
                    <p class="text-[10px] text-indigo-600 truncate">
                      Solo campos indispensables: Nombre, SKU, Tipo, Precio
                      Venta, Precio Compra y Cantidad Inicial
                    </p>
                    <div
                      class="flex items-center text-[10px] font-bold text-indigo-600 group-hover:text-indigo-800 mt-1"
                    >
                      <app-icon
                        name="download"
                        [size]="12"
                        class="mr-1"
                      ></app-icon>
                      DESCARGAR EXCEL
                    </div>
                  </div>
                </div>
                <div
                  class="border border-green-200 hover:border-green-500 bg-green-50 rounded-lg px-3 py-2.5 cursor-pointer transition-all group flex items-center gap-3"
                  (click)="downloadTemplate('complete')"
                >
                  <div
                    class="p-1.5 bg-green-100 rounded-full text-green-600 group-hover:bg-green-600 group-hover:text-white transition-colors shrink-0"
                  >
                    <app-icon name="file-text" [size]="16"></app-icon>
                  </div>
                  <div class="min-w-0">
                    <p class="font-semibold text-green-900 text-xs">
                      Plantilla Completa
                    </p>
                    <p class="text-[10px] text-green-600 truncate">
                      Compra + catálogo: Marca, impuestos, ecommerce, POS y
                      listas de precio.
                    </p>
                    <div
                      class="flex items-center text-[10px] font-bold text-green-600 group-hover:text-green-800 mt-1"
                    >
                      <app-icon
                        name="download"
                        [size]="12"
                        class="mr-1"
                      ></app-icon>
                      DESCARGAR EXCEL
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div
              class="bg-amber-50 px-3 py-2 rounded-lg border border-amber-100 flex items-start gap-2"
            >
              <app-icon
                name="alert-triangle"
                [size]="14"
                class="text-amber-600 shrink-0 mt-0.5"
              ></app-icon>
              <p class="text-[11px] text-amber-800 leading-relaxed">
                <span class="font-medium">Importante:</span> Los productos se
                cargarán temporalmente en la orden. Los que no existan en tu
                catálogo (por SKU o código de barras) se crearán al confirmar,
                igual que las marcas o categorías nuevas. Las filas inválidas
                (sin SKU ni código de barras, cantidad o costo inválidos, o un
                producto nuevo sin nombre) se marcan como error y se omiten.
              </p>
            </div>

            <div>
              <p class="text-xs font-medium text-gray-700 mb-2">
                2. Sube tu archivo
              </p>
              <div
                class="border-2 border-dashed border-gray-300 rounded-lg p-5 text-center hover:border-blue-500 hover:bg-blue-50 transition-all cursor-pointer"
                (dragover)="onDragOver($event)"
                (dragleave)="onDragLeave($event)"
                (drop)="onDrop($event)"
                (click)="fileInput.click()"
                [class.border-blue-500]="isDragging()"
                [class.bg-blue-50]="isDragging()"
              >
                <input
                  #fileInput
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  class="hidden"
                  (change)="onFileSelected($event)"
                />

                @if (!selectedFile()) {
                  <app-icon
                    name="upload-cloud"
                    [size]="36"
                    class="mx-auto text-gray-400 mb-2"
                    [class.text-blue-500]="isDragging()"
                  ></app-icon>
                  <p class="text-sm text-gray-900 font-medium">
                    Arrastra tu archivo Excel aquí
                  </p>
                  <p class="text-xs text-gray-500 mt-0.5">
                    o haz clic para seleccionar · .xlsx, .xls, .csv · Máximo 5
                    MB
                  </p>
                }

                @if (selectedFile(); as file) {
                  <app-icon
                    name="file-spreadsheet"
                    [size]="36"
                    class="mx-auto text-green-500 mb-2"
                  ></app-icon>
                  <p class="text-sm text-gray-900 font-medium">
                    {{ file.name }}
                  </p>
                  <p class="text-xs text-gray-500 mt-0.5">
                    {{ formatFileSize(file.size) }}
                  </p>
                }
              </div>
            </div>

            @if (uploadError()) {
              <div
                class="bg-red-50 px-3 py-2 rounded-lg border border-red-100 text-red-700 text-xs flex items-start gap-2"
              >
                <app-icon
                  name="alert-circle"
                  [size]="14"
                  class="shrink-0 mt-0.5"
                ></app-icon>
                <p>{{ uploadError() }}</p>
              </div>
            }
          </div>
        }

        <!-- STEP 1: Revisar -->
        @if (currentStep() === 1) {
          <div class="space-y-3">
            @if (isProcessing()) {
              <div class="flex flex-col items-center justify-center py-8 gap-3">
                <app-icon
                  name="loader"
                  [size]="36"
                  class="text-primary animate-spin"
                ></app-icon>
                <p class="text-sm text-gray-900 font-medium">
                  Procesando archivo...
                </p>
                <p class="text-xs text-gray-500">
                  Verificando productos y datos
                </p>
              </div>
            }

            @if (analysisResult(); as result) {
              @if (!isProcessing()) {
                <div
                  class="flex overflow-x-auto gap-2 pb-1 md:grid md:grid-cols-4 md:gap-3 md:overflow-visible"
                >
                  <div
                    class="min-w-[100px] bg-blue-50 px-3 py-2 rounded-lg border border-blue-100 shrink-0"
                  >
                    <div class="text-[10px] text-blue-600 font-medium">Total</div>
                    <div class="text-xl font-bold text-blue-700">
                      {{ result.total }}
                    </div>
                  </div>
                  <div
                    class="min-w-[100px] bg-green-50 px-3 py-2 rounded-lg border border-green-100 shrink-0"
                  >
                    <div class="text-[10px] text-green-600 font-medium">
                      Listos
                    </div>
                    <div class="text-xl font-bold text-green-700">
                      {{ result.valid }}
                    </div>
                  </div>
                  <div
                    class="min-w-[100px] bg-amber-50 px-3 py-2 rounded-lg border border-amber-100 shrink-0"
                  >
                    <div class="text-[10px] text-amber-600 font-medium">
                      Advertencias
                    </div>
                    <div class="text-xl font-bold text-amber-700">
                      {{ result.warnings }}
                    </div>
                  </div>
                  <div
                    class="min-w-[100px] bg-red-50 px-3 py-2 rounded-lg border border-red-100 shrink-0"
                  >
                    <div class="text-[10px] text-red-600 font-medium">
                      Errores
                    </div>
                    <div class="text-xl font-bold text-red-700">
                      {{ result.errors }}
                    </div>
                  </div>
                </div>

                <p class="text-sm font-medium text-gray-900 mt-3">
                  {{ result.total - result.errors }} listas ·
                  {{ result.errors }} con error
                  @if (result.new_products > 0) {
                    <span class="font-normal text-gray-600">
                      ({{ result.new_products }} producto(s) nuevo(s) se
                      crearán)
                    </span>
                  }
                </p>
                @if (result.errors > 0) {
                  <div
                    class="mt-2 bg-red-50 border border-red-100 rounded-lg px-3 py-2 max-h-32 overflow-y-auto"
                  >
                    <p class="text-xs font-medium text-red-800 mb-1">
                      Estas filas se omitirán:
                    </p>
                    @for (item of errorItems(); track item.row_number) {
                      <p class="text-xs text-red-700">
                        Fila {{ item.row_number }}: {{ item.errors.join('; ') }}
                      </p>
                    }
                  </div>
                }

                <!-- Detail table (desktop) -->
                <div
                  class="hidden md:block border rounded-lg overflow-hidden mt-3"
                >
                  <div class="max-h-52 overflow-y-auto">
                    <table class="min-w-full divide-y divide-gray-200">
                      <thead class="bg-gray-50 sticky top-0">
                        <tr>
                          <th
                            class="px-3 py-2 text-left text-xs font-medium text-gray-500 uppercase"
                          >
                            Producto
                          </th>
                          <th
                            class="px-3 py-2 text-left text-xs font-medium text-gray-500 uppercase"
                          >
                            SKU
                          </th>
                          <th
                            class="px-3 py-2 text-right text-xs font-medium text-gray-500 uppercase"
                          >
                            Cantidad
                          </th>
                          <th
                            class="px-3 py-2 text-right text-xs font-medium text-gray-500 uppercase"
                          >
                            P. Compra
                          </th>
                          <th
                            class="px-3 py-2 text-right text-xs font-medium text-gray-500 uppercase"
                          >
                            P. Venta
                          </th>
                          <th
                            class="px-3 py-2 text-left text-xs font-medium text-gray-500 uppercase"
                          >
                            Estado
                          </th>
                        </tr>
                      </thead>
                      <tbody class="bg-surface divide-y divide-gray-200">
                        @for (item of result.items; track $index) {
                          <tr>
                            <td
                              class="px-3 py-2 text-sm text-gray-900 max-w-[180px] truncate"
                            >
                              {{ item.name || '—' }}
                            </td>
                            <td
                              class="px-3 py-2 text-sm font-mono text-xs text-gray-600"
                            >
                              {{ item.sku || '—' }}
                              @if (item.barcode) {
                                <div class="text-gray-400">{{ item.barcode }}</div>
                              }
                            </td>
                            <td
                              class="px-3 py-2 text-sm text-right text-gray-700"
                            >
                              {{ item.quantity }}
                            </td>
                            <td
                              class="px-3 py-2 text-sm text-right text-gray-700"
                            >
                              {{
                                item.cost_price
                                  | currency: 'COP' : 'symbol-narrow' : '1.0-0'
                              }}
                            </td>
                            <td
                              class="px-3 py-2 text-sm text-right text-gray-700"
                            >
                              {{
                                item.base_price
                                  | currency: 'COP' : 'symbol-narrow' : '1.0-0'
                              }}
                            </td>
                            <td class="px-3 py-2 text-sm">
                              <span
                                class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium"
                                [ngClass]="{
                                  'bg-green-100 text-green-800':
                                    item.status === 'ready',
                                  'bg-amber-100 text-amber-800':
                                    item.status === 'warning',
                                  'bg-red-100 text-red-800':
                                    item.status === 'error',
                                }"
                              >
                                {{
                                  item.status === 'ready'
                                    ? 'Listo'
                                    : item.status === 'warning'
                                      ? 'Advertencia'
                                      : 'Error'
                                }}
                              </span>
                            </td>
                          </tr>
                          @if (
                            item.warnings.length > 0 || item.errors.length > 0
                          ) {
                            <tr class="bg-gray-50">
                              <td colspan="6" class="px-3 py-2">
                                @for (warning of item.warnings; track warning) {
                                  <p
                                    class="text-xs text-amber-700 flex items-start gap-1"
                                  >
                                    <app-icon
                                      name="alert-triangle"
                                      [size]="12"
                                      class="shrink-0 mt-0.5"
                                    ></app-icon>
                                    {{ warning }}
                                  </p>
                                }
                                @for (error of item.errors; track error) {
                                  <p
                                    class="text-xs text-red-700 flex items-start gap-1"
                                  >
                                    <app-icon
                                      name="x-circle"
                                      [size]="12"
                                      class="shrink-0 mt-0.5"
                                    ></app-icon>
                                    {{ error }}
                                  </p>
                                }
                              </td>
                            </tr>
                          }
                        }
                      </tbody>
                    </table>
                  </div>
                </div>

                <!-- Mobile cards -->
                <div
                  class="block md:hidden space-y-2 mt-3 max-h-52 overflow-y-auto"
                >
                  @for (item of result.items; track $index) {
                    <div class="border rounded-lg p-3 bg-surface">
                      <div class="flex items-center justify-between mb-2">
                        <span
                          class="text-sm font-medium text-gray-900 truncate mr-2"
                          >{{ item.name || '—' }}</span
                        >
                        <span
                          class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium shrink-0"
                          [ngClass]="{
                            'bg-green-100 text-green-800':
                              item.status === 'ready',
                            'bg-amber-100 text-amber-800':
                              item.status === 'warning',
                            'bg-red-100 text-red-800': item.status === 'error',
                          }"
                        >
                          {{
                            item.status === 'ready'
                              ? 'Listo'
                              : item.status === 'warning'
                                ? 'Advertencia'
                                : 'Error'
                          }}
                        </span>
                      </div>
                      <p class="text-xs text-gray-500 font-mono mb-2">
                        {{ item.sku || '—' }}
                        @if (item.barcode) {
                          · {{ item.barcode }}
                        }
                      </p>
                      <div class="flex gap-3 text-xs text-gray-600">
                        <span>Cant: {{ item.quantity }}</span>
                        <span
                          >Compra:
                          {{
                            item.cost_price
                              | currency: 'COP' : 'symbol-narrow' : '1.0-0'
                          }}</span
                        >
                        <span
                          >Venta:
                          {{
                            item.base_price
                              | currency: 'COP' : 'symbol-narrow' : '1.0-0'
                          }}</span
                        >
                      </div>
                      @if (item.warnings.length > 0 || item.errors.length > 0) {
                        <div class="mt-2 pt-2 border-t border-gray-100 space-y-1">
                          @for (warning of item.warnings; track warning) {
                            <p
                              class="text-[11px] text-amber-700 flex items-start gap-1"
                            >
                              <span class="shrink-0">⚠</span> {{ warning }}
                            </p>
                          }
                          @for (error of item.errors; track error) {
                            <p
                              class="text-[11px] text-red-700 flex items-start gap-1"
                            >
                              <span class="shrink-0">✗</span> {{ error }}
                            </p>
                          }
                        </div>
                      }
                    </div>
                  }
                </div>
              }
            }
          </div>
        }

        <!-- STEP 2: Confirmar -->
        @if (currentStep() === 2) {
          <div class="space-y-3">
            <div class="bg-surface border rounded-lg overflow-hidden">
              <div
                class="bg-gray-50 px-3 py-2 border-b flex justify-between items-center"
              >
                <h4 class="text-sm font-medium text-gray-900">
                  Resumen de Importación
                </h4>
                <span class="text-xs text-gray-500"
                  >{{ importedItems().length }} productos</span
                >
              </div>
              <div class="p-3 space-y-3">
                <div
                  class="bg-green-50 px-4 py-3 rounded-lg border border-green-100 flex items-center gap-3"
                >
                  <app-icon
                    name="check-circle"
                    [size]="24"
                    class="text-green-500"
                  ></app-icon>
                  <div>
                    <h4 class="text-sm font-medium text-green-900">
                      Productos importados al pedido
                    </h4>
                    <p class="text-xs text-green-700">
                      Se agregaron {{ importedItems().length }} productos al
                      pedido de compra.
                    </p>
                  </div>
                </div>

                <div class="bg-green-50 border border-green-200 rounded-lg px-4 py-3 flex items-start gap-3">
                  <app-icon name="package-plus" [size]="20" class="text-green-600 shrink-0 mt-0.5"></app-icon>
                  <div class="flex-1 text-sm text-green-800">
                    <p class="font-medium mb-1">Productos nuevos serán creados en el catálogo</p>
                    <p class="text-xs text-green-700">
                      Los productos que no existan en el catálogo se crearán automáticamente.
                      Los productos existentes recibirán stock con costo trazable y respaldo contable.
                      Las filas con error se omitieron; al crear la orden verás el resumen de la carga.
                    </p>
                  </div>
                </div>
              </div>
            </div>

            <div class="border rounded-lg overflow-hidden">
              <div
                class="bg-gray-50 px-3 py-2 border-b text-gray-800 font-medium text-xs flex items-center"
              >
                <app-icon name="list" [size]="14" class="mr-1.5"></app-icon>
                Productos Importados
              </div>
              <div class="max-h-48 overflow-y-auto bg-surface">
                <table class="min-w-full divide-y divide-gray-200">
                  <thead class="bg-gray-50">
                    <tr>
                      <th
                        class="px-3 py-2 text-left text-xs font-medium text-gray-500 uppercase"
                      >
                        Producto
                      </th>
                      <th
                        class="px-3 py-2 text-left text-xs font-medium text-gray-500 uppercase"
                      >
                        SKU
                      </th>
                      <th
                        class="px-3 py-2 text-right text-xs font-medium text-gray-500 uppercase"
                      >
                        Cantidad
                      </th>
                      <th
                        class="px-3 py-2 text-right text-xs font-medium text-gray-500 uppercase"
                      >
                        P. Compra
                      </th>
                    </tr>
                  </thead>
                  <tbody class="bg-surface divide-y divide-gray-200">
                    @for (item of importedItems(); track $index) {
                      <tr>
                        <td
                          class="px-3 py-2 text-sm text-gray-900 max-w-[150px] truncate"
                        >
                          {{ item.name || '—' }}
                        </td>
                        <td
                          class="px-3 py-2 whitespace-nowrap text-sm font-mono text-xs text-gray-600"
                        >
                          {{ item.sku || '—' }}
                        </td>
                        <td class="px-3 py-2 text-sm text-right text-gray-700">
                          {{ item.quantity }}
                        </td>
                        <td class="px-3 py-2 text-sm text-right text-gray-700">
                          {{
                            item.cost_price
                              | currency: 'COP' : 'symbol-narrow' : '1.0-0'
                          }}
                        </td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        }
      }

      <!-- Footer -->
      <div
        slot="footer"
        class="flex justify-end gap-2 pt-4 border-t border-gray-200 mt-4"
      >
        @if (showingIntro()) {
          <app-button variant="outline" (clicked)="onCancel()"
            >Cancelar</app-button
          >
          <app-button variant="primary" (clicked)="skipIntro()">
            Continuar
            <app-icon name="arrow-right" [size]="16" slot="icon" ></app-icon>
          </app-button>
        }
        @if (!showingIntro() && currentStep() === 0) {
          <app-button variant="outline" (clicked)="onCancel()"
            >Cancelar</app-button
          >
          @if (selectedFile()) {
            <app-button variant="primary" (clicked)="analyzeFile()">
              <app-icon name="search" [size]="16" slot="icon" ></app-icon>
              Analizar Archivo
            </app-button>
          }
        }
        @if (!showingIntro() && currentStep() === 1 && !isProcessing()) {
          <app-button variant="outline" (clicked)="goBack()">Atrás</app-button>
          <app-button variant="outline" (clicked)="onCancel()"
            >Cancelar</app-button
          >
          @if (analysisResult() && totalValidItems() > 0) {
            <app-button variant="primary" (clicked)="confirmImport()">
              <app-icon name="package-plus" [size]="16" slot="icon" ></app-icon>
              Crear catálogo + ingresar mercancía ({{ totalValidItems() }})
            </app-button>
          }
        }
        @if (!showingIntro() && currentStep() === 2) {
          <app-button variant="outline" (clicked)="onCancel()"
            >Cerrar</app-button
          >
        }
      </div>
    </app-modal>
  `,
  styles: [
    `
      :host {
        display: block;
      }
    `,
  ],
})
export class PopBulkDataModalComponent {
  readonly isOpen = model<boolean>(false);
  readonly close = output<void>();
  readonly dataLoaded = output<PopBulkImport>();

  private static readonly INTRO_CACHE_KEY = 'vendix_bulk_pop_intro_dismissed';
  private static readonly INTRO_DURATION = 20000;
  private static readonly INTRO_TICK = 100;

  // Intro state
  readonly showingIntro = signal(false);
  readonly dontShowIntroAgain = signal(false);
  readonly introProgress = signal(0);
  readonly introCountdown = signal(20);
  private introTimerId: ReturnType<typeof setInterval> | null = null;
  private introElapsed = 0;

  // Wizard state
  readonly steps: StepsLineItem[] = [
    { label: 'Preparar' },
    { label: 'Revisar' },
    { label: 'Confirmar' },
  ];
  readonly currentStep = signal(0);

  // File state
  readonly selectedFile = signal<File | null>(null);
  readonly isDragging = signal(false);

  // Analysis state (client-side)
  readonly isProcessing = signal(false);
  readonly analysisResult = signal<AnalysisResult | null>(null);

  // Import state
  readonly importedItems = signal<any[]>([]);

  // Error state
  readonly uploadError = signal<string | null>(null);

  /** Huella del archivo para el registro y el aviso de repetido (QUI-1004). */
  private readonly fileHash = signal<string | null>(null);

  readonly errorItems = computed(
    () => this.analysisResult()?.items.filter((i) => i.status === 'error') ?? [],
  );

  readonly totalValidItems = computed(() => {
    const result = this.analysisResult();
    if (!result) return 0;
    return result.items.filter((i) => i.status !== 'error').length;
  });

  private toastService = inject(ToastService);
  private purchaseOrdersService = inject(PurchaseOrdersService);
  private bulkUploadLog = inject(BulkUploadLogService);

  constructor() {
    inject(DestroyRef).onDestroy(() => this.clearIntroTimer());
    effect(() => {
      if (this.isOpen()) {
        this.onModalOpen();
      } else {
        this.clearIntroTimer();
      }
    });
  }

  // Intro logic
  private onModalOpen() {
    const dismissed = localStorage.getItem(
      PopBulkDataModalComponent.INTRO_CACHE_KEY,
    );
    if (dismissed === 'true') {
      this.showingIntro.set(false);
      return;
    }
    this.showingIntro.set(true);
    this.introElapsed = 0;
    this.introProgress.set(0);
    this.introCountdown.set(
      Math.ceil(PopBulkDataModalComponent.INTRO_DURATION / 1000),
    );
    this.startIntroTimer();
  }

  private startIntroTimer() {
    this.clearIntroTimer();
    this.introTimerId = setInterval(() => {
      this.introElapsed += PopBulkDataModalComponent.INTRO_TICK;
      this.introProgress.set(
        Math.min(
          100,
          (this.introElapsed / PopBulkDataModalComponent.INTRO_DURATION) * 100,
        ),
      );
      this.introCountdown.set(
        Math.max(
          0,
          Math.ceil(
            (PopBulkDataModalComponent.INTRO_DURATION - this.introElapsed) /
              1000,
          ),
        ),
      );

      if (this.introElapsed >= PopBulkDataModalComponent.INTRO_DURATION) {
        this.skipIntro();
      }
    }, PopBulkDataModalComponent.INTRO_TICK);
  }

  private clearIntroTimer() {
    if (this.introTimerId) {
      clearInterval(this.introTimerId);
      this.introTimerId = null;
    }
  }

  skipIntro() {
    this.clearIntroTimer();
    if (this.dontShowIntroAgain()) {
      localStorage.setItem(PopBulkDataModalComponent.INTRO_CACHE_KEY, 'true');
    }
    this.showingIntro.set(false);
  }

  toggleDontShowAgain() {
    this.dontShowIntroAgain.update((v) => !v);
  }

  // Navigation
  goBack() {
    this.currentStep.update((s) => Math.max(0, s - 1));
  }

  onCancel() {
    this.close.emit();
    this.isOpen.set(false);
    this.resetState();
  }

  resetState() {
    this.clearIntroTimer();
    this.showingIntro.set(false);
    this.introProgress.set(0);
    this.introElapsed = 0;
    this.currentStep.set(0);
    this.selectedFile.set(null);
    this.isDragging.set(false);
    this.isProcessing.set(false);
    this.analysisResult.set(null);
    this.importedItems.set([]);
    this.uploadError.set(null);
    this.fileHash.set(null);
  }

  // Step 0: File operations
  async downloadTemplate(type: 'quick' | 'complete') {
    const headers =
      type === 'complete'
        ? [
            'Nombre',
            'SKU',
            'Tipo',
            'Estado',
            'Controla Inventario',
            'Precio Venta',
            'Precio Compra',
            'Cantidad Inicial',
            'Descripción',
            'Marca',
            'Categorías',
            'Impuestos IDs',
            'Tipo Precio',
            'Disponible Ecommerce',
            'Destacado',
            'Permite Cambiar Precio POS',
            'Usa Listas de Precio',
            'Peso',
            'En Oferta',
            'Precio Oferta',
            'Código de barras',
          ]
        : [
            'Nombre',
            'SKU',
            'Tipo',
            'Estado',
            'Precio Venta',
            'Precio Compra',
            'Cantidad Inicial',
            'Controla Inventario',
            'Disponible Ecommerce',
            'Código de barras',
          ];

    const rows =
      type === 'complete'
        ? [
            {
              Nombre: 'Zapatillas Running Pro',
              SKU: 'ZAP-RUN-PRO-42',
              Tipo: 'físico',
              Estado: 'activo',
              'Controla Inventario': 'sí',
              'Precio Venta': 85000,
              'Precio Compra': 52000,
              'Cantidad Inicial': 12,
              Descripción: 'Zapatillas ideales para correr largas distancias.',
              Marca: 'Nike',
              Categorías: 'Deportes, Calzado',
              'Impuestos IDs': '',
              'Tipo Precio': 'unidad',
              'Disponible Ecommerce': 'sí',
              Destacado: 'sí',
              'Permite Cambiar Precio POS': 'no',
              'Usa Listas de Precio': 'no',
              Peso: 0.8,
              'En Oferta': 'no',
              'Precio Oferta': 0,
              'Código de barras': '7701234567890',
            },
            {
              Nombre: 'Leche Entera 1L',
              SKU: 'LEC-ENT-1L-COL',
              Tipo: 'físico',
              Estado: 'activo',
              'Controla Inventario': 'sí',
              'Precio Venta': 5200,
              'Precio Compra': 3400,
              'Cantidad Inicial': 48,
              Descripción: 'Leche entera pasteurizada.',
              Marca: 'Colanta',
              Categorías: 'Alimentos, Lácteos',
              'Impuestos IDs': '',
              'Tipo Precio': 'unidad',
              'Disponible Ecommerce': 'no',
              Destacado: 'no',
              'Permite Cambiar Precio POS': 'no',
              'Usa Listas de Precio': 'no',
              Peso: 1.05,
              'En Oferta': 'no',
              'Precio Oferta': 0,
              'Código de barras': '0770123456789',
            },
          ]
        : [
            {
              Nombre: 'Camiseta Básica Blanca',
              SKU: 'CAM-BAS-BLA-001',
              Tipo: 'físico',
              Estado: 'activo',
              'Precio Venta': 15000,
              'Precio Compra': 8000,
              'Cantidad Inicial': 50,
              'Controla Inventario': 'sí',
              'Disponible Ecommerce': 'sí',
              'Código de barras': '0770123456789',
            },
          ];

    let xlsx: typeof XLSX;
    try {
      xlsx = await import('xlsx');
    } catch {
      this.toastService.error('No se pudo cargar el generador de Excel. Reintenta.');
      return;
    }

    const worksheet = xlsx.utils.json_to_sheet(rows, { header: headers });
    worksheet['!cols'] = headers.map((header) => ({
      wch: Math.max(14, header.length + 2),
    }));

    // Código de barras como texto ('@') para preservar ceros iniciales. Solo
    // las filas de ejemplo: una celda vacía de relleno la lee sheet_to_json
    // como fila no vacía y el archivo re-subido trae cientos de filas fantasma.
    const barcodeCol = headers.indexOf('Código de barras');
    for (let r = 1; r <= rows.length; r++) {
      const addr = xlsx.utils.encode_cell({ r, c: barcodeCol });
      const cell = worksheet[addr];
      if (cell?.v === undefined || cell.v === '') continue;
      worksheet[addr] = { t: 's', v: String(cell.v), z: '@' };
    }

    const workbook = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(workbook, worksheet, 'Pedido POP');
    const buffer = xlsx.write(workbook, { bookType: 'xlsx', type: 'array' });
    const blob = new Blob([buffer], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `plantilla-pedido-${type}.xlsx`;
    link.click();
    window.URL.revokeObjectURL(url);
  }

  onDragOver(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(true);
  }

  onDragLeave(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(false);
  }

  onDrop(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(false);
    const files = event.dataTransfer?.files;
    if (files && files.length > 0) {
      this.validateAndSetFile(files[0]);
    }
  }

  onFileSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      this.validateAndSetFile(input.files[0]);
    }
  }

  private validateAndSetFile(file: File) {
    const allowedExtensions = ['.csv', '.xlsx', '.xls'];
    const ext = '.' + file.name.split('.').pop()?.toLowerCase();
    if (!allowedExtensions.includes(ext)) {
      this.toastService.error(
        'Por favor selecciona un archivo válido (.xlsx, .xls o .csv)',
      );
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      this.toastService.error('El archivo excede el límite de 20 MB');
      return;
    }
    this.selectedFile.set(file);
    this.uploadError.set(null);
  }

  formatFileSize(bytes: number): string {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  private normalizeHeaderKey(value: string): string {
    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private createRowReader(row: Record<string, any>) {
    const normalizedRow = new Map<string, any>();
    Object.keys(row).forEach((key) => {
      normalizedRow.set(this.normalizeHeaderKey(key), row[key]);
    });

    return (...aliases: string[]) => {
      for (const alias of aliases) {
        const value = normalizedRow.get(this.normalizeHeaderKey(alias));
        if (value !== undefined && value !== null && value !== '') return value;
      }
      return undefined;
    };
  }

  private parseText(value: unknown, fallback = ''): string {
    if (value === undefined || value === null) return fallback;
    return String(value).trim();
  }

  /**
   * Coerces a barcode cell to exact text. Returns `{ value }` on success or
   * `{ error }` when the cell lost precision (scientific notation / unsafe
   * integer) or exceeds 64 chars.
   */
  private parseBarcode(value: unknown): { value?: string; error?: string } {
    if (value === undefined || value === null) return {};
    const formatHint = 'formatee la columna como texto';
    let text: string;
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value)) {
        return { error: `Código de barras inválido (${formatHint})` };
      }
      text = String(value);
    } else {
      text = String(value).trim();
      if (/^[+-]?\d+(\.\d+)?e[+-]?\d+$/i.test(text)) {
        return { error: `Código de barras en notación científica (${formatHint})` };
      }
    }
    if (!text) return {};
    if (text.length > 64) {
      return { error: 'Código de barras excede 64 caracteres' };
    }
    return { value: text };
  }

  private parseNumber(value: unknown, fallback = 0): number {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;

    let normalized = String(value)
      .trim()
      .replace(/[^\d,.-]/g, '');

    const lastComma = normalized.lastIndexOf(',');
    const lastDot = normalized.lastIndexOf('.');

    if (lastComma > -1 && lastDot > -1) {
      normalized =
        lastComma > lastDot
          ? normalized.replace(/\./g, '').replace(',', '.')
          : normalized.replace(/,/g, '');
    } else if (lastComma > -1) {
      normalized = normalized.replace(',', '.');
    } else if (/^-?\d{1,3}(\.\d{3})+$/.test(normalized)) {
      normalized = normalized.replace(/\./g, '');
    }

    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  private parseOptionalNumber(value: unknown): number | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const parsed = this.parseNumber(value, Number.NaN);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  private parseBoolean(value: unknown, fallback: boolean): boolean {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;

    const normalized = this.normalizeHeaderKey(String(value));
    if (
      ['si', 'yes', 'true', 'verdadero', '1', 'activo', 'x'].includes(
        normalized,
      )
    ) {
      return true;
    }
    if (
      ['no', 'false', 'falso', '0', 'inactivo', 'ninguno'].includes(
        normalized,
      )
    ) {
      return false;
    }
    return fallback;
  }

  private normalizeProductType(value: unknown): string {
    const normalized = this.normalizeHeaderKey(String(value ?? ''));
    return ['servicio', 'service'].includes(normalized) ? 'service' : 'physical';
  }

  private normalizeState(value: unknown): string {
    const normalized = this.normalizeHeaderKey(String(value ?? ''));
    if (['inactivo', 'inactive', 'deshabilitado'].includes(normalized)) {
      return 'inactive';
    }
    if (['archivado', 'archived'].includes(normalized)) {
      return 'archived';
    }
    return 'active';
  }

  private normalizePricingType(value: unknown): string {
    const normalized = this.normalizeHeaderKey(String(value ?? ''));
    return ['peso', 'weight', 'por peso'].includes(normalized) ? 'weight' : 'unit';
  }

  private parseTaxCategoryIds(value: unknown): number[] | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const values = Array.isArray(value)
      ? value
      : String(value)
          .split(/[;,]/)
          .map((item) => item.trim());
    const ids = values
      .map((item) => this.parseOptionalNumber(item))
      .filter((item): item is number => item !== undefined && item > 0);
    return ids.length > 0 ? Array.from(new Set(ids)) : undefined;
  }

  // Step 0 -> 1: Analyze file client-side
  analyzeFile() {
    const file = this.selectedFile();
    if (!file) return;

    this.isProcessing.set(true);
    this.uploadError.set(null);
    this.currentStep.set(1);

    const reader = new FileReader();
    reader.onload = async (e: any) => {
      try {
        const bstr: string = e.target.result;
        const xlsx = await import('xlsx');
        const wb: XLSX.WorkBook = xlsx.read(bstr, { type: 'binary' });
        const wsname: string = wb.SheetNames[0];
        const ws: XLSX.WorkSheet = wb.Sheets[wsname];
        // Descarta filas cuyas celdas son todas vacías (formato sin datos).
        const data = xlsx.utils
          .sheet_to_json(ws)
          .filter((row: any) =>
            Object.values(row).some((v) => String(v ?? '').trim() !== ''),
          );

        if (!data || data.length === 0) {
          this.toastService.error(
            'El archivo está vacío o tiene un formato incorrecto',
          );
          this.isProcessing.set(false);
          this.currentStep.set(0);
          return;
        }

        if (data.length > MAX_BULK_RECORDS) {
          this.toastService.error(
            `El archivo excede el límite de ${MAX_BULK_RECORDS.toLocaleString('es-CO')} items (tiene ${data.length.toLocaleString('es-CO')})`,
          );
          this.isProcessing.set(false);
          this.currentStep.set(0);
          return;
        }

        const items: AnalyzedItem[] = data.map((row: any, index: number) => {
          const read = this.createRowReader(row);
          // `__rowNum__` (base 0) lo pone xlsx: sobrevive al filtro de filas
          // vacías, así «Fila N» es la del Excel.
          const row_number =
            (typeof row?.__rowNum__ === 'number' ? row.__rowNum__ : index + 1) + 1;
          const name = this.parseText(read('Nombre', 'name', 'producto'));
          const sku = this.parseText(read('SKU', 'sku', 'código', 'codigo'));
          const barcodeParsed = this.parseBarcode(
            read('Código de barras', 'codigo de barras', 'barcode', 'ean', 'gtin'),
          );
          const barcode = barcodeParsed.value;
          const product_type = this.normalizeProductType(read('Tipo', 'product_type'));
          const state = this.normalizeState(read('Estado', 'state', 'status'));
          const track_inventory = this.parseBoolean(
            read('Controla Inventario', 'track_inventory'),
            product_type !== 'service',
          );
          const cost = this.parseNumber(
            read('Precio Compra', 'Costo', 'cost_price', 'unit_cost'),
          );
          const qty = this.parseNumber(
            read(
              'Cantidad',
              'Cantidad Inicial',
              'stock_quantity',
              'quantity',
              'qty',
            ),
          );
          const base_price = this.parseNumber(
            read('Precio Venta', 'base_price'),
          );
          let profit_margin = this.parseNumber(
            read('Margen', 'profit_margin'),
          );
          if (profit_margin > 0 && profit_margin < 1) {
            profit_margin = profit_margin * 100;
          }
          const description = this.parseText(
            read('Descripción', 'description', 'detalle'),
          );
          const brand_id = this.parseText(read('Marca', 'brand_id', 'brand'));
          const category_ids = this.parseText(
            read('Categorías', 'Categorias', 'category_ids', 'categories'),
          );
          const tax_category_ids = this.parseTaxCategoryIds(
            read('Impuestos IDs', 'tax_category_ids', 'impuestos'),
          );
          const pricingTypeRaw = read('Tipo Precio', 'pricing_type');
          const pricing_type =
            pricingTypeRaw === undefined
              ? undefined
              : this.normalizePricingType(pricingTypeRaw);
          const available_for_ecommerce = this.parseBoolean(
            read('Disponible Ecommerce', 'available_for_ecommerce', 'ecommerce'),
            true,
          );
          const featuredRaw = read('Destacado', 'is_featured');
          const is_featured =
            featuredRaw === undefined
              ? undefined
              : this.parseBoolean(featuredRaw, false);
          const allowPosRaw = read(
            'Permite Cambiar Precio POS',
            'allow_pos_price_override',
            'cambiar precio pos',
          );
          const allow_pos_price_override =
            allowPosRaw === undefined
              ? undefined
              : this.parseBoolean(allowPosRaw, false);
          const priceTiersRaw = read(
            'Usa Listas de Precio',
            'has_multiple_price_tiers',
          );
          const has_multiple_price_tiers =
            priceTiersRaw === undefined
              ? undefined
              : this.parseBoolean(priceTiersRaw, false);
          const weight = this.parseNumber(read('Peso', 'weight'));
          const onSaleRaw = read('En Oferta', 'is_on_sale');
          const is_on_sale =
            onSaleRaw === undefined
              ? undefined
              : this.parseBoolean(onSaleRaw, false);
          const salePriceRaw = read('Precio Oferta', 'sale_price');
          const sale_price =
            salePriceRaw === undefined
              ? undefined
              : this.parseNumber(salePriceRaw);

          const warnings: string[] = [];
          const errors: string[] = [];

          // QUI-1004 — solo las filas inválidas son error. Si el producto no
          // existe se crea con la orden (`bulk/check-lines` lo marca abajo).
          errors.push(
            ...bulkRowBasicErrors({ sku, barcode, quantity: qty, unit_cost: cost }),
          );
          if (barcodeParsed.error) {
            warnings.push(`${barcodeParsed.error}; se ignora el código de barras`);
          }
          if (isNaN(cost) || cost === 0) {
            warnings.push('Precio de compra no especificado');
          }
          if (is_on_sale && (sale_price ?? 0) <= 0) {
            warnings.push('Producto en oferta sin precio de oferta');
          }

          let status: 'ready' | 'warning' | 'error' = 'ready';
          if (errors.length > 0) {
            status = 'error';
          } else if (warnings.length > 0) {
            status = 'warning';
          }

          return {
            row_number,
            name,
            sku,
            barcode,
            unit_cost: isNaN(cost) ? 0 : cost,
            quantity: isNaN(qty) ? 0 : qty,
            cost_price: isNaN(cost) ? 0 : cost,
            stock_quantity: isNaN(qty) ? 0 : qty,
            base_price: isNaN(base_price) ? 0 : base_price,
            profit_margin: isNaN(profit_margin) ? 0 : profit_margin,
            product_type,
            track_inventory,
            pricing_type,
            tax_category_ids,
            description,
            brand_id,
            category_ids,
            state,
            available_for_ecommerce,
            is_featured,
            allow_pos_price_override,
            has_multiple_price_tiers,
            weight: isNaN(weight) ? 0 : weight,
            is_on_sale,
            sale_price,
            status,
            warnings,
            errors,
          };
        });

        // QUI-1004 — cada fila debe ser un producto EXISTENTE de la tienda.
        try {
          await this.matchExistingProducts(items);
        } catch {
          this.uploadError.set(
            'No se pudieron validar los productos contra el catálogo. Intenta de nuevo.',
          );
          this.isProcessing.set(false);
          this.currentStep.set(0);
          return;
        }
        this.fileHash.set(await this.bulkUploadLog.fingerprint(file));

        const valid = items.filter((i) => i.status === 'ready').length;
        const withWarnings = items.filter((i) => i.status === 'warning').length;
        const withErrors = items.filter((i) => i.status === 'error').length;
        const newProducts = items.filter(
          (i) => i.status !== 'error' && i.will_create,
        ).length;

        this.analysisResult.set({
          total: items.length,
          valid,
          warnings: withWarnings,
          errors: withErrors,
          new_products: newProducts,
          items,
        });

        this.isProcessing.set(false);

        if (withErrors > 0) {
          this.toastService.warning(
            `${withErrors} fila(s) con error se omitirán`,
          );
        }
      } catch (err) {
        console.error('Error parsing file:', err);
        this.uploadError.set(
          'Error al procesar el archivo. Verifica el formato.',
        );
        this.toastService.error('Error al procesar el archivo');
        this.isProcessing.set(false);
        this.currentStep.set(0);
      }
    };

    reader.readAsBinaryString(file);
  }

  async confirmImport() {
    const result = this.analysisResult();
    const file = this.selectedFile();
    if (!result || !file) return;

    // QUI-1004 — aviso de archivo repetido; Cancelar no agrega nada.
    const fileHash = this.fileHash();
    if (
      !(await this.bulkUploadLog.confirmFileIsNew('purchase_orders', fileHash))
    ) {
      return;
    }

    const validItems = result.items
      .filter((i) => i.status !== 'error')
      .map(({ status, warnings, errors, row_number, ...item }) => item);

    this.importedItems.set(validItems);
    this.currentStep.set(2);
    this.dataLoaded.emit({
      items: validItems,
      summary: {
        file_name: file.name,
        file_hash: fileHash,
        total_rows: result.total,
        failed_rows: result.errors,
      },
    });
    this.toastService.success(
      `${validItems.length} producto(s) agregados al pedido`,
    );
  }

  /**
   * Empareja las filas sin error con productos existentes (`bulk/check-lines`,
   * de a 100). La fila sin producto NO es error: se marca `will_create` y se
   * crea con la orden (si trae nombre); la emparejada completa nombre/SKU
   * desde el catálogo para que el carrito la reconozca aunque el Excel solo
   * traiga el código de barras. Reglas en `bulk-row-check.util`.
   */
  private async matchExistingProducts(items: AnalyzedItem[]): Promise<void> {
    const pending = items.filter((i) => i.errors.length === 0);
    const chunks: AnalyzedItem[][] = [];
    for (let start = 0; start < pending.length; start += CHECK_LINES_CHUNK) {
      chunks.push(pending.slice(start, start + CHECK_LINES_CHUNK));
    }
    // Up to CHECK_LINES_CONCURRENCY batches in flight (10.000 rows used to be
    // 100 sequential calls) and one retry per batch before aborting.
    await mapWithConcurrency(chunks, CHECK_LINES_CONCURRENCY, async (chunk) => {
      const response = await firstValueFrom(
        this.purchaseOrdersService.checkBulkLines(
          chunk.map((i) => ({
            ...(i.sku ? { sku: i.sku } : {}),
            ...(i.barcode ? { barcode: i.barcode } : {}),
          })),
        ),
      );
      const results: CheckBulkPurchaseLineResult[] = response?.data?.items ?? [];
      chunk.forEach((item, index) => {
        applyBulkLineMatch(
          item,
          results.find((r) => r.index === index),
        );
      });
    });
    for (const item of items) {
      item.status =
        item.errors.length > 0
          ? 'error'
          : item.warnings.length > 0
            ? 'warning'
            : 'ready';
    }
  }
}
