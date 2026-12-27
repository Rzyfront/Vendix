/**
 * QUI-1224 — ventanas que abre el alta de un producto (variante, adiciones,
 * traslado de stock, seriales). Las comparten la vista gráfica y la de tabla:
 * ambas heredan el mismo motor de `PosProductSelectionComponent`.
 */
export const POS_PRODUCT_PICKER_MODALS = `
    <!-- Variant Selector Modal -->
    @if (showVariantSelector() && selectedProductForVariant()) {
      <app-pos-variant-selector
        [product]="selectedProductForVariant()"
        [variants]="selectedProductForVariant()!.product_variants"
        (variantSelected)="onVariantSelected($event)"
        (closed)="onVariantSelectorClosed()"
      ></app-pos-variant-selector>
    }

    <!-- Add-ons (adiciones) Modal -->
    @if (optionSelector(); as pending) {
      <app-pos-option-selector
        [productName]="pending.product.name"
        [groups]="pending.groups"
        [basePrice]="pending.basePrice"
        (confirmed)="onOptionsConfirmed($event)"
        (closed)="onOptionSelectorClosed()"
      ></app-pos-option-selector>
    }

    <!-- Stock Sourcing Suggestion Modal -->
    <app-pos-stock-sourcing-modal
      [(isOpen)]="showSourcingModal"
      [suggestion]="sourcingResponse()"
      [productName]="sourcingProductName()"
      [variantLabel]="sourcingVariantLabel()"
      (closed)="onSourcingModalClosed()"
    ></app-pos-stock-sourcing-modal>

    <!-- QUI-431: serial-number selection for serialized products -->
    <app-pos-serial-selection-modal
      [isOpen]="serialModalOpen()"
      [productName]="serialModalProductName()"
      [quantity]="serialModalQuantity()"
      [options]="serialModalOptions()"
      [loading]="serialModalLoading()"
      (confirmed)="onSerialConfirmed($event)"
      (cancelled)="onSerialCancelled()"
    ></app-pos-serial-selection-modal>
`;
