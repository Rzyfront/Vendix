import {
  Component,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

import { environment } from '../../../../../environments/environment';
import { FiscalActivationWizardService } from '../../../../core/services/fiscal-activation-wizard.service';
import { FiscalWizardStepId } from '../../../../core/models/fiscal-status.model';
import { FiscalWizardStepHost } from '../wizard-step.contract';
import {
  AccountMappingsFormComponent,
  AccountMappingsValue,
  MappingKeyDef,
  MappingRowNote,
} from '../../forms/account-mappings-form/account-mappings-form.component';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { ToastService } from '../../toast/toast.service';
import { ButtonComponent } from '../../button/button.component';
import { DialogService } from '../../dialog/dialog.service';
import {
  isBlockingMappingStatus,
  MappingLike,
  mappingStatusLine,
  suspenseDestinationText,
} from '../../../../private/modules/store/accounting/components/shared/accounting-finder';
import {
  changedMappingRows,
  mappingsStepConfirmation,
  proposalSource,
  REQUIRES_CHOICE_LABEL,
  suggestionFromPayload,
  suggestionPatch,
  SuggestionRequiresChoice,
} from '../utils/account-mapping-suggestion.util';

/** C3 — `GET …/mappings/suggestions`: proposal for the store's industry. */
export interface AccountMappingSuggestion {
  industry: string;
  industry_label: string;
  /**
   * Present when the proposal fell back to the general accounts, when the
   * chart has none of the proposed auxiliaries, or when it failed to load.
   */
  notice?: string;
  items: Array<{
    mapping_key: string;
    account_code: string;
    account_id: number;
    account_name: string;
    differs_from_default: boolean;
    equivalent_of?: string;
  }>;
  /** Concepts whose system account means something else in the plan: never applied. */
  requires_choice?: SuggestionRequiresChoice[];
}

/**
 * RESPALDO — no es la fuente de verdad.
 *
 * La lista canónica de claves de mapeo vive en el backend
 * (`AccountMappingService`) y se descarga al abrir el paso; en cuanto llega,
 * `mappingKeys` se reemplaza entera. Esta copia sólo cubre los dos huecos en que
 * la pantalla quedaría vacía: el instante previo a que responda el HTTP, y una
 * respuesta sin elementos.
 *
 * Se llama RESPALDO y no «por defecto» a propósito: mientras se llamó
 * `DEFAULT_`, invitaba a editar una etiqueta acá creyendo que surtía efecto en
 * la pantalla, cuando el backend la pisa un instante después.
 */
const MAPPING_KEYS_FALLBACK: MappingKeyDef[] = [
  { key: 'invoice.validated.accounts_receivable', label: 'Factura validada · Cuentas por Cobrar' },
  { key: 'invoice.validated.revenue', label: 'Factura validada · Ingresos' },
  { key: 'invoice.validated.vat_payable', label: 'Factura validada · IVA por Pagar' },
  { key: 'payment.received.cash', label: 'Pago recibido · Caja/Banco' },
  { key: 'payment.received.accounts_receivable', label: 'Pago recibido · Cuentas por Cobrar' },
  { key: 'payment.received.revenue', label: 'Pago recibido · Ingresos por Ventas (venta directa sin factura)' },
  { key: 'expense.approved.expense', label: 'Gasto aprobado · Gastos Diversos' },
  { key: 'expense.approved.accounts_payable', label: 'Gasto aprobado · Proveedores' },
  { key: 'expense.paid.accounts_payable', label: 'Gasto pagado · Proveedores' },
  { key: 'expense.paid.cash', label: 'Gasto pagado · Caja/Banco' },
  { key: 'expense.refunded.accounts_payable', label: 'Gasto reembolsado · Proveedores (Reversión)' },
  { key: 'expense.refunded.cash', label: 'Gasto reembolsado · Caja/Banco (Reembolso)' },
  { key: 'expense.refunded.expense', label: 'Gasto reembolsado · Gastos Diversos (Reversión)' },
  { key: 'expense.cancelled.accounts_payable', label: 'Gasto cancelado · Proveedores (Cancelación)' },
  { key: 'expense.cancelled.expense', label: 'Gasto cancelado · Gastos Diversos (Cancelación)' },
  { key: 'payroll.approved.payroll_expense', label: 'Nómina aprobada · Gastos de Personal' },
  { key: 'payroll.approved.payroll_expense.administrative', label: 'Nómina aprobada · Gastos de Personal (Administrativo)' },
  { key: 'payroll.approved.payroll_expense.operational', label: 'Nómina aprobada · Mano de Obra Directa (Operacional)' },
  { key: 'payroll.approved.payroll_expense.sales', label: 'Nómina aprobada · Gastos de Personal (Ventas)' },
  { key: 'payroll.approved.salaries_payable', label: 'Nómina aprobada · Salarios por Pagar' },
  { key: 'payroll.approved.health_payable', label: 'Nómina aprobada · EPS' },
  { key: 'payroll.approved.pension_payable', label: 'Nómina aprobada · Pension' },
  { key: 'payroll.approved.withholdings', label: 'Nómina aprobada · Otras deducciones (libranzas, embargos)' },
  { key: 'payroll.approved.labor_withholding', label: 'Nómina aprobada · Retención en la Fuente - Laboral' },
  { key: 'payroll.paid.bank', label: 'Nómina pagada · Banco' },
  { key: 'order.completed.cogs', label: 'Orden completada · Costo de Ventas' },
  { key: 'order.completed.inventory', label: 'Orden completada · Inventario' },
  { key: 'refund.completed.revenue', label: 'Reembolso completado · Devoluciones en ventas (reversa)' },
  { key: 'refund.completed.cash', label: 'Reembolso completado · Caja/Banco' },
  { key: 'purchase_order.received.inventory', label: 'Orden de compra recibida · Inventario' },
  { key: 'purchase_order.received.accounts_payable', label: 'Orden de compra recibida · Proveedores' },
  { key: 'support_document.accepted.expense', label: 'Documento soporte aceptado · Compra/Gasto soportado' },
  { key: 'support_document.accepted.vat_deductible', label: 'Documento soporte aceptado · IVA descontable' },
  { key: 'support_document.accepted.withholding_payable', label: 'Documento soporte aceptado · Retenciones por pagar' },
  { key: 'support_document.accepted.accounts_payable', label: 'Documento soporte aceptado · Proveedor documento soporte' },
  { key: 'purchase.vat_recognized.iva_deductible', label: 'IVA descontable de compra (POP) · IVA descontable' },
  { key: 'purchase.vat_recognized.accounts_payable', label: 'IVA descontable de compra (POP) · Proveedores (complemento IVA)' },
  { key: 'purchase_order.payment.accounts_payable', label: 'Pago orden de compra · Proveedores (pago OC)' },
  { key: 'purchase_order.payment.cash_bank', label: 'Pago orden de compra · Banco (pago OC)' },
  { key: 'inventory.adjusted.inventory', label: 'Ajuste de inventario · Inventario' },
  { key: 'inventory.adjusted.shrinkage', label: 'Ajuste de inventario · Faltantes de Inventario' },
  { key: 'production.completed.finished_goods', label: 'Producción completada · Inventario de productos terminados (producción)' },
  { key: 'production.completed.ingredient_consumed', label: 'Producción completada · Inventario de insumos consumidos (producción)' },
  { key: 'kitchen.fired.cogs', label: 'Fired a cocina · Costo de Ventas (fire-to-kitchen)' },
  { key: 'kitchen.fired.inventory', label: 'Fired a cocina · Inventario (fire-to-kitchen)' },
  { key: 'payment.received.bank', label: 'Pago recibido · Banco (Transferencia/Tarjeta)' },
  { key: 'payment.received.vat_payable', label: 'Pago recibido · IVA por Pagar (venta directa)' },
  { key: 'credit_sale.created.accounts_receivable', label: 'Venta a crédito · Cuentas por Cobrar (venta a crédito)' },
  { key: 'credit_sale.created.revenue', label: 'Venta a crédito · Ingresos por Ventas (venta a crédito)' },
  { key: 'credit_sale.created.vat_payable', label: 'Venta a crédito · IVA por Pagar (venta a crédito)' },
  { key: 'installment_payment.received.accounts_receivable', label: 'Abono a cuota de crédito · Cuentas por Cobrar (abono de cuota)' },
  { key: 'refund.completed.vat_payable', label: 'Reembolso completado · IVA por Pagar (reversa devolución)' },
  { key: 'invoice.validated.iva_payable', label: 'Factura validada · IVA por Pagar (factura)' },
  { key: 'invoice.validated.inc_payable', label: 'Factura validada · Impuesto al Consumo por Pagar (factura)' },
  { key: 'invoice.validated.ica_payable', label: 'Factura validada · ICA por Pagar (factura)' },
  { key: 'payment.received.iva_payable', label: 'Pago recibido · IVA por Pagar (venta directa)' },
  { key: 'payment.received.inc_payable', label: 'Pago recibido · Impuesto al Consumo por Pagar (venta directa)' },
  { key: 'payment.received.ica_payable', label: 'Pago recibido · ICA por Pagar (venta directa)' },
  { key: 'credit_sale.created.iva_payable', label: 'Venta a crédito · IVA por Pagar (venta a crédito)' },
  { key: 'credit_sale.created.inc_payable', label: 'Venta a crédito · Impuesto al Consumo por Pagar (venta a crédito)' },
  { key: 'credit_sale.created.ica_payable', label: 'Venta a crédito · ICA por Pagar (venta a crédito)' },
  { key: 'refund.completed.iva_payable', label: 'Reembolso completado · IVA por Pagar (reversa devolución)' },
  { key: 'refund.completed.inc_payable', label: 'Reembolso completado · Impuesto al Consumo por Pagar (reversa devolución)' },
  { key: 'refund.completed.ica_payable', label: 'Reembolso completado · ICA por Pagar (reversa devolución)' },
  { key: 'credit_note.accepted.sales_returns', label: 'Nota crédito aceptada · Devoluciones en Ventas (nota crédito)' },
  { key: 'credit_note.accepted.iva_payable', label: 'Nota crédito aceptada · IVA por Pagar (reversa nota crédito)' },
  { key: 'credit_note.accepted.inc_payable', label: 'Nota crédito aceptada · Impuesto al Consumo por Pagar (reversa nota crédito)' },
  { key: 'credit_note.accepted.ica_payable', label: 'Nota crédito aceptada · ICA por Pagar (reversa nota crédito)' },
  { key: 'credit_note.accepted.accounts_receivable', label: 'Nota crédito aceptada · Cuentas por Cobrar (reversa nota crédito)' },
  { key: 'credit_note.accepted.customer_refund_payable', label: 'Nota crédito aceptada · Saldo a favor del cliente (nota crédito POS)' },
  { key: 'payment.received.sales_discount', label: 'Pago recibido · Descuentos en Ventas (POS)' },
  { key: 'credit_sale.created.sales_discount', label: 'Venta a crédito · Descuentos en Ventas (Crédito)' },
  { key: 'lodging.folio_payment.cash', label: 'Pago de folio hotelero · Caja (pago de folio hotelero)' },
  { key: 'lodging.folio_payment.bank', label: 'Pago de folio hotelero · Banco (pago de folio hotelero)' },
  { key: 'lodging.folio_payment.customer_advance', label: 'Pago de folio hotelero · Anticipos de Clientes (folio hotelero)' },
  { key: 'lodging.deposit.cash', label: 'Depósito de reserva hotelera · Caja (depósito de reserva)' },
  { key: 'lodging.deposit.bank', label: 'Depósito de reserva hotelera · Banco (depósito de reserva)' },
  { key: 'lodging.deposit.customer_advance', label: 'Depósito de reserva hotelera · Anticipos de Clientes (depósito de reserva)' },
  { key: 'lodging.deposit_retained.customer_advance', label: 'Penalidad retenida del depósito · Anticipos de Clientes (depósito retenido)' },
  { key: 'lodging.deposit_retained.penalty_income', label: 'Penalidad retenida del depósito · Ingresos Diversos (penalidad de reserva)' },
  { key: 'lodging.folio_settlement.customer_advance', label: 'Factura del folio hotelero · Anticipos de Clientes (cruce con la factura del folio)' },
  { key: 'lodging.folio_settlement.receivable', label: 'Factura del folio hotelero · Clientes (factura del folio hotelero)' },
  { key: 'layaway.payment.cash', label: 'Pago plan separe · Caja (pago cuota separé)' },
  { key: 'layaway.payment.bank', label: 'Pago plan separe · Banco (pago cuota separé)' },
  { key: 'layaway.payment.customer_advance', label: 'Pago plan separe · Anticipos de Clientes (separé)' },
  { key: 'layaway.completed.customer_advance', label: 'Plan separe completado · Anticipos de Clientes (separé completado)' },
  { key: 'layaway.completed.revenue', label: 'Plan separe completado · Ingresos por Ventas (separé completado)' },
  { key: 'layaway.cancelled.advance', label: 'Plan separe cancelado · Anticipos de Clientes (reversa separé cancelado)' },
  { key: 'layaway.cancelled.refund', label: 'Plan separe cancelado · Caja/Banco (devolución separé cancelado)' },
  { key: 'layaway.cancelled.refund_bank', label: 'Plan separe cancelado · Bancos (devolución por transferencia/tarjeta)' },
  { key: 'layaway.cancelled.refund_wallet', label: 'Plan separe cancelado · Anticipos de clientes (devolución a la billetera)' },
  { key: 'layaway.cancelled.forfeit_income', label: 'Plan separe cancelado · Otros Ingresos (penalización separé cancelado)' },
  { key: 'depreciation.monthly.depreciation_expense', label: 'Depreciación mensual · Gasto por Depreciación' },
  { key: 'depreciation.monthly.accumulated_depreciation', label: 'Depreciación mensual · Depreciación Acumulada' },
  { key: 'disposal.fixed_asset.asset_cost', label: 'Baja de activo fijo · Propiedad Planta y Equipo' },
  { key: 'disposal.fixed_asset.accumulated_depreciation', label: 'Baja de activo fijo · Depreciación Acumulada (baja)' },
  { key: 'disposal.fixed_asset.loss', label: 'Baja de activo fijo · Pérdida en Baja de Activos' },
  { key: 'disposal.fixed_asset.gain', label: 'Baja de activo fijo · Utilidad en Venta de Activos' },
  { key: 'disposal.fixed_asset.cash', label: 'Baja de activo fijo · Caja (venta activo)' },
  { key: 'withholding.applied.expense', label: 'Retención aplicada · Gasto / Compra (base retención)' },
  { key: 'withholding.applied.withholding_payable', label: 'Retención aplicada · Retención en la Fuente por Pagar' },
  { key: 'withholding.applied.accounts_payable', label: 'Retención aplicada · Proveedores (neto después de retención)' },
  { key: 'withholding.practiced.retefuente_payable', label: 'Retención practicada · Retención en la Fuente por Pagar (Compras)' },
  { key: 'withholding.practiced.reteiva_payable', label: 'Retención practicada · IVA Retenido por Pagar (ReteIVA practicada)' },
  { key: 'withholding.practiced.reteica_payable', label: 'Retención practicada · ICA Retenido por Pagar (ReteICA practicada)' },
  { key: 'withholding.suffered.retefuente_receivable', label: 'Retención sufrida · Retención en la Fuente a Favor (ReteFuente sufrida)' },
  { key: 'withholding.suffered.reteiva_receivable', label: 'Retención sufrida · IVA Retenido a Favor (ReteIVA sufrida)' },
  { key: 'withholding.suffered.reteica_receivable', label: 'Retención sufrida · ICA Retenido a Favor (ReteICA sufrida)' },
  { key: 'settlement.approved.pending_salary', label: 'Liquidación aprobada · Gastos de Personal - Salario Pendiente (causación)' },
  { key: 'settlement.approved.indemnification', label: 'Liquidación aprobada · Gastos de Personal - Indemnización (causación)' },
  { key: 'settlement.approved.salaries_payable', label: 'Liquidación aprobada · Salarios por Pagar (causación liquidación)' },
  { key: 'settlement.paid.pending_salary', label: 'Liquidación pagada · Gastos de Personal (Salario Pendiente)' },
  { key: 'settlement.paid.indemnification', label: 'Liquidación pagada · Gastos de Personal (Indemnización)' },
  { key: 'settlement.paid.health_deduction', label: 'Liquidación pagada · EPS (deducción del empleado)' },
  { key: 'settlement.paid.pension_deduction', label: 'Liquidación pagada · AFP (deducción del empleado)' },
  { key: 'settlement.paid.bank', label: 'Liquidación pagada · Bancos (Pago Liquidación)' },
  { key: 'settlement.paid.salaries_payable', label: 'Liquidación pagada · Salarios por Pagar (drenaje pago liquidación)' },
  { key: 'payment.received.wompi', label: 'Pago recibido · Banco (Wompi - Nequi/PSE/Tarjeta)' },
  { key: 'ar.write_off.bad_debt', label: 'Castigo de cartera (CxC) · Provisión Cartera Dudosa' },
  { key: 'ar.write_off.accounts_receivable', label: 'Castigo de cartera (CxC) · Cuentas por Cobrar (castigo)' },
  { key: 'wallet.topup.customer_advance', label: 'Recarga de wallet · Anticipos de Clientes (Wallet)' },
  { key: 'wallet.topup.cash_bank', label: 'Recarga de wallet · Caja (recarga wallet)' },
  { key: 'wallet.debit.customer_advance', label: 'Uso de wallet · Anticipos de Clientes (uso wallet)' },
  { key: 'wallet.debit.revenue', label: 'Uso de wallet · Ingresos por Ventas (pago con wallet)' },
  { key: 'ap.payment.accounts_payable', label: 'Pago de CxP · Proveedores (pago CxP)' },
  { key: 'ap.payment.cash_bank', label: 'Pago de CxP · Banco (pago a proveedor)' },
  { key: 'ap.write_off.accounts_payable', label: 'Castigo de CxP · Proveedores (castigo CxP)' },
  { key: 'ap.write_off.other_income', label: 'Castigo de CxP · Otros Ingresos (castigo CxP a favor)' },
  { key: 'stock_transfer.completed.inventory_origin', label: 'Transferencia de stock · Inventario (tienda origen)' },
  { key: 'stock_transfer.completed.inventory_destination', label: 'Transferencia de stock · Inventario (tienda destino)' },
  { key: 'intercompany_transfer.shipped.receivable', label: 'Transferencia intercompany enviada · Cuentas por cobrar a vinculados' },
  { key: 'intercompany_transfer.shipped.inventory', label: 'Transferencia intercompany enviada · Inventario transferido a vinculada' },
  { key: 'intercompany_transfer.received.inventory', label: 'Transferencia intercompany recibida · Inventario recibido de vinculada' },
  { key: 'intercompany_transfer.received.payable', label: 'Transferencia intercompany recibida · Cuentas por pagar a vinculados' },
  { key: 'commission.calculated.expense', label: 'Comisión calculada · Gastos Diversos - Comisiones' },
  { key: 'commission.calculated.payable', label: 'Comisión calculada · Costos y Gastos por Pagar - Comisiones' },
  { key: 'payroll.approved.transport_subsidy', label: 'Nómina aprobada · Aux. Transporte Nómina' },
  { key: 'payroll.approved.provision_severance', label: 'Nómina aprobada · Gasto Cesantías' },
  { key: 'payroll.approved.provision_severance_interest', label: 'Nómina aprobada · Gasto Intereses Cesantías' },
  { key: 'payroll.approved.provision_vacation', label: 'Nómina aprobada · Gasto Vacaciones' },
  { key: 'payroll.approved.provision_bonus', label: 'Nómina aprobada · Gasto Prima de Servicios' },
  { key: 'payroll.approved.health_employer', label: 'Nómina aprobada · EPS Empleador (Gasto)' },
  { key: 'payroll.approved.pension_employer', label: 'Nómina aprobada · AFP Empleador (Gasto)' },
  { key: 'payroll.approved.arl_expense', label: 'Nómina aprobada · ARL (Gasto)' },
  { key: 'payroll.approved.sena_expense', label: 'Nómina aprobada · SENA (Gasto)' },
  { key: 'payroll.approved.icbf_expense', label: 'Nómina aprobada · ICBF (Gasto)' },
  { key: 'payroll.approved.compensation_fund_expense', label: 'Nómina aprobada · Caja Compensación (Gasto)' },
  { key: 'payroll.approved.liability_severance', label: 'Nómina aprobada · Cesantías por Pagar' },
  { key: 'payroll.approved.liability_severance_interest', label: 'Nómina aprobada · Intereses Cesantías por Pagar' },
  { key: 'payroll.approved.liability_vacation', label: 'Nómina aprobada · Vacaciones por Pagar' },
  { key: 'payroll.approved.liability_bonus', label: 'Nómina aprobada · Prima de Servicios por Pagar' },
  { key: 'payroll.approved.health_employer_payable', label: 'Nómina aprobada · EPS Empleador por Pagar' },
  { key: 'payroll.approved.pension_employer_payable', label: 'Nómina aprobada · AFP Empleador por Pagar' },
  { key: 'payroll.approved.arl_payable', label: 'Nómina aprobada · ARL por Pagar' },
  { key: 'payroll.approved.sena_payable', label: 'Nómina aprobada · SENA por Pagar' },
  { key: 'payroll.approved.icbf_payable', label: 'Nómina aprobada · ICBF por Pagar' },
  { key: 'payroll.approved.compensation_fund_payable', label: 'Nómina aprobada · Caja Compensación por Pagar' },
  { key: 'payroll.approved.advance_deduction', label: 'Nómina aprobada · Descuento Anticipos Empleados' },
  { key: 'cash_register.opened.cash', label: 'Apertura de caja · Caja (apertura)' },
  { key: 'cash_register.opened.cash_base', label: 'Apertura de caja · Banco/Fondo base (apertura)' },
  { key: 'cash_register.closed.cash', label: 'Cierre de caja · Caja (cierre)' },
  { key: 'cash_register.closed.bank', label: 'Cierre de caja · Banco (cierre/consignación)' },
  { key: 'cash_register.closed.surplus', label: 'Cierre de caja · Sobrante de caja' },
  { key: 'cash_register.closed.shortage', label: 'Cierre de caja · Faltante de caja' },
  { key: 'dispatch_route.closed.cash', label: 'Cierre de ruta · Caja (cuadre de ruta)' },
  { key: 'dispatch_route.closed.surplus', label: 'Cierre de ruta · Otros Ingresos (sobrante de ruta)' },
  { key: 'dispatch_route.closed.shortage_receivable', label: 'Cierre de ruta · Cuentas por Cobrar a Trabajadores (faltante de ruta, conductor)' },
  { key: 'cash_register.movement.cash', label: 'Movimiento de caja · Caja (movimiento manual)' },
  { key: 'cash_register.movement.other', label: 'Movimiento de caja · Otros Deudores Varios (cuenta puente del movimiento manual de caja)' },
  { key: 'saas_refund.revenue', label: 'Reembolso suscripción SaaS · Devoluciones en Ventas (SaaS refund)' },
  { key: 'saas_refund.cash_bank', label: 'Reembolso suscripción SaaS · Bancos (reembolso SaaS)' },
  { key: 'saas_bad_debt.expense', label: 'Cartera incobrable SaaS · Gasto Incobrable SaaS' },
  { key: 'saas_bad_debt.receivable', label: 'Cartera incobrable SaaS · Cuentas por Cobrar SaaS (provisión incobrable)' },
  { key: 'saas_partner_payout.commissions_payable', label: 'Pago comisión partner SaaS · CxP Comisiones Partners' },
  { key: 'saas_partner_payout.cash_bank', label: 'Pago comisión partner SaaS · Bancos (pago comisiones partner)' },
  { key: 'saas_subscription_expense.expense', label: 'Gasto suscripción SaaS · Gasto suscripción SaaS Vendix (cliente)' },
  { key: 'saas_subscription_expense.cash_bank', label: 'Gasto suscripción SaaS · Pago a Vendix (suscripción) — banco del cliente' },
  { key: 'saas_revenue.cash_bank', label: 'Ingreso suscripción SaaS · Bancos (cobro suscripción SaaS — plataforma Vendix)' },
  { key: 'saas_revenue.revenue', label: 'Ingreso suscripción SaaS · Ingreso suscripción SaaS (plataforma Vendix)' },
  { key: 'saas_revenue.partner_payable', label: 'Ingreso suscripción SaaS · CxP Comisión partner SaaS (plataforma Vendix)' },
];

@Component({
  selector: 'app-fiscal-accounting-mappings-step',
  standalone: true,
  imports: [CommonModule, AccountMappingsFormComponent, ButtonComponent],
  template: `
    <div class="step-body">
      @if (suggestionChanges() > 0 || suggestionApplied()) {
        <div class="step-suggestion" role="note">
          <p>
            <strong>Propuesta para {{ suggestion()?.industry_label }}:</strong>
            @if (suggestionChanges() > 0) {
              {{ suggestionChanges() }} cuentas por ajustar (ingresos y costo
              de ventas de tu tipo de negocio, y conceptos en cuentas que no
              reciben asientos). Las cuentas que personalizaste no se cambian.
            } @else {
              aplicada. Revisa las cuentas y continúa para guardarlas.
            }
          </p>
          <app-button
            variant="outline"
            size="sm"
            [disabled]="
              submitting() || readOnlyForStore() || suggestionChanges() === 0
            "
            (clicked)="onApplySuggestion()"
          >
            {{ suggestionChanges() > 0 ? 'Aplicar propuesta' : 'Propuesta aplicada' }}
          </app-button>
        </div>
      }
      @if (suggestion()?.notice; as notice) {
        <p class="step-hint">{{ notice }}</p>
      }
      @if (pendingChoiceCount() > 0) {
        <p class="step-hint" role="note">
          {{ pendingChoiceCount() }} concepto(s) requieren tu elección: elige su
          cuenta abajo. Mientras no la elijas, sus asientos
          {{ suspenseDestination() }}.
        </p>
      }
      <p class="step-hint">
        Elige subcuentas auxiliares que acepten movimientos:
        las cuentas de agrupación, como 1105 o 5195, solo suman a sus
        subcuentas. Mientras un concepto no tenga una cuenta usable, sus
        asientos {{ suspenseDestination() }}.
      </p>
      <app-account-mappings-form
        #form
        [initialValue]="initial()"
        [disabled]="submitting() || readOnlyForStore()"
        [mappingKeys]="mappingKeys()"
        [rowNotes]="rowNotes()"
        [scope]="lookupScope()"
        [storeId]="lookupStoreId()"
        (validityChange)="onValidity($event)"
        (valueChange)="currentMappings.set($event.mappings)"
        (applyDefaultsClicked)="onApplyDefaults()"
      ></app-account-mappings-form>

      @if (localError()) {
        <p class="step-error" role="alert">{{ localError() }}</p>
      }
    </div>
  `,
  styles: [
    `
      .step-body {
        display: flex;
        flex-direction: column;
        gap: 1rem;
      }
      .step-suggestion {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem;
        padding: 0.75rem 1rem;
        border: 1px solid var(--color-border);
        border-radius: 0.5rem;
        background: var(--color-surface-secondary);
        font-size: 0.85rem;
      }
      .step-suggestion p {
        margin: 0;
      }
      .step-hint {
        margin: 0;
        font-size: 0.8rem;
        color: var(--color-text-secondary);
      }
      .step-error {
        margin: 0;
        font-size: 0.85rem;
        color: var(--color-destructive, #b91c1c);
      }
    `,
  ],
})
export class FiscalAccountingMappingsStepComponent
  implements FiscalWizardStepHost
{
  private readonly service = inject(FiscalActivationWizardService);
  private readonly http = inject(HttpClient);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);

  readonly stepId: FiscalWizardStepId = 'accounting_mappings';
  readonly valid = signal(true);
  readonly submitting = signal(false);
  readonly localError = signal<string | null>(null);
  readonly initial = signal<Partial<AccountMappingsValue> | null>(null);
  readonly mappingKeys = signal<MappingKeyDef[]>(MAPPING_KEYS_FALLBACK);
  readonly existingCount = signal(0);
  /** C3 — accounts proposed for the store's type of business. */
  readonly suggestion = signal<AccountMappingSuggestion | null>(null);
  /** Where each loaded mapping comes from: store/organization row or default. */
  private readonly mappingSources = signal<Record<string, string>>({});
  /** Live form value, so the proposal is compared with what the form holds. */
  readonly currentMappings = signal<
    Record<string, number | string | null>
  >({});
  /**
   * H4 — what «Aplicar propuesta» writes: industry accounts only for keys
   * that still follow the system default, plus keys stuck on an account that
   * cannot take entries. Merchant customisations are never overwritten.
   */
  readonly suggestionToApply = computed(() =>
    suggestionPatch(
      this.suggestion()?.items ?? [],
      this.currentMappings(),
      this.mappingSources(),
      this.unusableInitial(),
      this.requiresChoice(),
    ),
  );
  readonly suggestionChanges = computed(
    () => Object.keys(this.suggestionToApply()).length,
  );
  readonly suggestionApplied = signal(false);
  /** Accounts written by «Aplicar propuesta» (saved with origin `system` unless edited after). */
  private readonly appliedFromProposal = signal<Record<string, number>>({});
  /** Server rows as loaded: the state line of each concept comes from them. */
  private readonly loadedRows = signal<MappingLike[]>([]);
  /** r3 H10.5 — suspense account of this plan, or the pending tray if none. */
  readonly suspenseDestination = computed(() =>
    suspenseDestinationText(this.loadedRows()),
  );
  /** Concepts of the proposal that need the person's choice (never applied). */
  readonly requiresChoice = computed(
    () => this.suggestion()?.requires_choice ?? [],
  );
  /** Line under each row: server state, or «Requiere tu elección» + reason. */
  readonly rowNotes = computed<Record<string, MappingRowNote>>(() => {
    const notes: Record<string, MappingRowNote> = {};
    const loaded = this.initial()?.mappings ?? {};
    const current = this.currentMappings();
    for (const row of this.loadedRows()) {
      // r5 H7 — an account picked and not saved yet: «Cambio sin guardar».
      const line = row?.mapping_key
        ? mappingStatusLine(row, current[row.mapping_key], {
            readOnly: this.readOnlyForStore(),
          })
        : null;
      if (line) notes[row.mapping_key] = line;
    }
    const rows_by_key = new Map(
      this.loadedRows().map((row) => [row.mapping_key, row] as const),
    );
    for (const item of this.requiresChoice()) {
      // A concept the engine already posts to (`ok` / `equivalent`) is never
      // «requires choice», whatever the proposal says.
      const row = rows_by_key.get(item.mapping_key);
      if (row && !isBlockingMappingStatus(row.account_status)) continue;
      // Once the person picks an account, the row is theirs: drop the note.
      if (Number(current[item.mapping_key]) !== Number(loaded[item.mapping_key])) continue;
      notes[item.mapping_key] = {
        tone: 'warning',
        // r8 H7: the backend clause, closed as a sentence.
        text: `${REQUIRES_CHOICE_LABEL}: ${item.reason_text.replace(/[.\s]*$/, '')}.`,
      };
    }
    return notes;
  });
  readonly pendingChoiceCount = computed(
    () =>
      this.requiresChoice().filter(
        (item) => this.rowNotes()[item.mapping_key]?.text.startsWith(REQUIRES_CHOICE_LABEL),
      ).length,
  );
  /**
   * Rows loaded pointing to an account the engine cannot post to (grouping,
   * inactive, missing or of another meaning). The step does not advance while one of them keeps
   * that account: it would freeze a wrong account as «configured».
   */
  private readonly unusableInitial = signal<Record<string, number>>({});
  readonly readOnlyForStore = computed(
    () =>
      this.service.userScope() === 'store' &&
      this.service.lastStatus()?.fiscal_scope === 'ORGANIZATION',
  );

  /**
   * Lookup routing forwarded to every `app-account-select` inside the form.
   * Exposed as component signals because `service` is private and
   * `storeContext()` is a plain method (not reactive) — reading either
   * directly from the template would break template type-checking or
   * change detection.
   */
  readonly lookupScope = computed(() => this.service.userScope());
  readonly lookupStoreId = computed<number | null>(
    () => this.service.storeContext().store_id ?? null,
  );

  private readonly form =
    viewChild.required<AccountMappingsFormComponent>('form');
  private loadedContextKey: string | null = null;

  constructor() {
    effect(() => {
      const key = this.service.fiscalContextKey();
      if (key && key !== this.loadedContextKey) {
        this.loadedContextKey = key;
        void this.loadData();
      }
    });
  }

  private mappingsUrl(): string {
    // userScope routes the request, not org-level fiscal_scope.
    // Org uses `/mappings` while store uses `/account-mappings`.
    // TODO: surface read-only banner if STORE_ADMIN hits an org-owned config.
    return this.service.userScope() === 'organization'
      ? `${environment.apiUrl}/organization/accounting/mappings`
      : `${environment.apiUrl}/store/accounting/account-mappings`;
  }

  /** Canonical mapping-key catalog, served by the backend for either scope. */
  private mappingKeysUrl(): string {
    return `${this.mappingsUrl()}/keys`;
  }

  private async loadData(): Promise<void> {
    try {
      // Prefill gives us the already-mapped keys (no account_id though),
      // so we seed `existingCount` from there. We still need the canonical
      // GET for the full account_id mappings — that is not in the prefill
      // snapshot, so it is NOT redundant. Alongside it we pull the mapping-key
      // catalog. The chart of accounts is no longer fetched here: each row's
      // `app-account-select` searches it server-side, which is what replaced
      // the old `?limit=500` bulk read of half the PUC.
      const prefillMappings = this.service.prefill()?.accounting_mappings;
      this.existingCount.set(prefillMappings?.total ?? 0);

      // The mappings GET accepts `?store_id=` to narrow the org-level view when
      // a specific store is selected (operating_scope=STORE or per-store
      // overrides). For consolidated org reads (no targetStoreId) the query
      // is omitted and the backend returns org-wide rows. The key catalog is
      // static, so it takes no store query.
      const storeQuery = this.service.storeContext().store_id
        ? `store_id=${this.service.storeContext().store_id}`
        : '';
      const mappingsUrl = storeQuery
        ? `${this.mappingsUrl()}?${storeQuery}`
        : this.mappingsUrl();
      const suggestionsUrl = storeQuery
        ? `${this.mappingsUrl()}/suggestions?${storeQuery}`
        : `${this.mappingsUrl()}/suggestions`;
      const [mappingsRes, keysRes, suggestionsRes]: any[] = await Promise.all([
        firstValueFrom(this.http.get(mappingsUrl)),
        firstValueFrom(this.http.get(this.mappingKeysUrl())),
        // The proposal is a help, never a blocker: a failure is reported as a
        // notice and the merchant can still pick the accounts by hand.
        firstValueFrom(this.http.get(suggestionsUrl)).catch(() => null),
      ]);
      this.suggestion.set(
        suggestionFromPayload<AccountMappingSuggestion>(suggestionsRes),
      );
      this.suggestionApplied.set(false);
      this.appliedFromProposal.set({});

      const keyItems: any[] = Array.isArray(keysRes?.data)
        ? keysRes.data
        : Array.isArray(keysRes)
          ? keysRes
          : [];
      if (keyItems.length > 0) {
        this.mappingKeys.set(
          keyItems.map((k: any) => ({
            key: String(k.key),
            label: String(k.label ?? k.description ?? k.key),
            allowedPrefixes: Array.isArray(k.allowed_prefixes)
              ? k.allowed_prefixes.map(String)
              : [],
          })),
        );
      }

      const mappingsPayload = mappingsRes?.data ?? mappingsRes;
      const mappingItems: any[] = Array.isArray(mappingsPayload)
        ? mappingsPayload
        : Array.isArray(mappingsPayload?.items)
          ? mappingsPayload.items
          : [];
      const initialMap: Record<string, number | string | null> = {};
      const unusable: Record<string, number> = {};
      const sources: Record<string, string> = {};
      mappingItems.forEach((m: any) => {
        if (m?.mapping_key) initialMap[m.mapping_key] = m.account_id ?? null;
        if (m?.mapping_key) sources[m.mapping_key] = String(proposalSource(m));
        if (
          m?.mapping_key &&
          m.account_id != null &&
          // The same criterion as the row state: whatever the engine cannot
          // post to (grouping, inactive, wrong meaning, missing) blocks
          // «Continuar»; `equivalent` is used by the engine and does not.
          isBlockingMappingStatus(m.account_status)
        ) {
          unusable[m.mapping_key] = Number(m.account_id);
        }
      });
      this.loadedRows.set(mappingItems);
      this.unusableInitial.set(unusable);
      this.mappingSources.set(sources);
      this.currentMappings.set(initialMap);
      // Seed the form with the full cascade (incl. `source: 'default'`
      // suggestions resolved from DEFAULT_ACCOUNT_MAPPINGS) so the user sees
      // sensible pre-filled accounts. But `existingCount` must reflect ONLY
      // actually-persisted rows ('store'/'organization' sources). Counting the
      // default-cascade entries made `submit()` believe the step was "already
      // configured", skip the PUT, and never write rows — so the fiscal
      // validation step saw mapeos as permanently incomplete (even after a
      // reload), because the backend only counts real `is_active` rows.
      const persistedCount = mappingItems.filter(
        (m: any) =>
          (m?.source === 'store' || m?.source === 'organization') &&
          m.account_id != null,
      ).length;
      this.existingCount.set(persistedCount);
      this.initial.set({ mappings: initialMap });
    } catch (e) {
      // Never hide a load failure. If the mapping-key catalog or the mappings
      // GET fails (network, 403, 5xx) the form would silently render with zero
      // rows and the user could not tell why nothing works. Surface an inline,
      // actionable message instead of swallowing it.
      const parsed = parseApiError(e);
      this.localError.set(
        parsed.errorCode
          ? parsed.userMessage
          : 'No se pudieron cargar las claves de mapeo y los mapeos contables. Revisa tu conexión e inténtalo de nuevo.',
      );
    }
  }

  /**
   * Fills the form with the proposal (only `suggestionToApply`, never the
   * merchant's customised keys); the merchant reviews and saves it.
   */
  onApplySuggestion(): void {
    const patch = this.suggestionToApply();
    if (Object.keys(patch).length === 0 || this.readOnlyForStore()) return;
    this.form().applyDefaults(patch);
    this.appliedFromProposal.update((prev) => ({ ...prev, ...patch }));
    this.suggestionApplied.set(true);
  }

  /** Keys that still hold an account that cannot take entries. */
  private stillUnusable(value: AccountMappingsValue): string[] {
    const unusable = this.unusableInitial();
    return Object.keys(unusable).filter(
      (key) => Number(value.mappings[key]) === unusable[key],
    );
  }

  /** r5 H1 — «Continuar» without changes, from the backend's step rule. */
  private async confirmation(inherited: boolean) {
    // Fresh: the PUC or another tab may have changed the plan meanwhile.
    await this.service.loadPrefill(true).catch(() => undefined);
    const prefill = this.service.prefill()?.accounting_mappings;
    return mappingsStepConfirmation({
      complete: Boolean(prefill?.complete),
      inherited,
      suspense_count: prefill?.suspense_keys?.length ?? 0,
      suspense_destination: this.suspenseDestination(),
      scope: this.service.userScope() === 'organization' ? 'organization' : 'store',
    });
  }

  /** True when the form differs from what was loaded. */
  private hasChanges(value: AccountMappingsValue): boolean {
    const initial = this.initial()?.mappings ?? {};
    return Object.entries(value.mappings).some(
      ([key, v]) => (v ?? null) !== (initial[key] ?? null) &&
        Number(v) !== Number(initial[key]),
    );
  }

  onValidity(v: boolean): void {
    this.valid.set(v);
  }

  async onApplyDefaults(): Promise<void> {
    if (this.readOnlyForStore()) return;
    const confirmed = await this.dialog.confirm({
      title: 'Volver a las cuentas del sistema',
      message:
        'Esto borra las cuentas que elegiste y deja las cuentas del sistema en todos los conceptos. Los asientos ya contabilizados no cambian. ¿Quieres continuar?',
      confirmText: 'Volver a las del sistema',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    try {
      // Reset accepts `store_id` in the body via ResetAccountMappingDto.
      const body =
        this.service.userScope() === 'organization'
          ? { ...this.service.storeContext() }
          : {};
      await firstValueFrom(
        this.http.post(`${this.mappingsUrl()}/reset`, body),
      );
      await this.loadData();
    } catch (e) {
      this.localError.set(parseApiError(e).userMessage);
    }
  }

  async submit(): Promise<{ ref: Record<string, unknown> } | null> {
    const form = this.form();
    form.markAllTouched();
    if (!this.valid()) return null;

    this.submitting.set(true);
    this.localError.set(null);
    if (this.readOnlyForStore()) {
      // r5 H1 — inherited view: it cannot save, so it advances only when the
      // backend says the step is complete (never by counting rows).
      const confirmation = await this.confirmation(true);
      if (confirmation.kind === 'blocked') {
        this.localError.set(confirmation.message);
        this.submitting.set(false);
        return null;
      }
      this.toast.info(confirmation.message);
      const ref = {
        count: this.existingCount(),
        inherited: true,
        completed_at: new Date().toISOString(),
      };
      await this.service.commitStep(this.stepId, ref);
      this.submitting.set(false);
      return { ref };
    }

    // C3: never freeze a grouping / inactive account as «configured».
    const pending = this.stillUnusable(form.getValue());
    if (pending.length > 0) {
      // r5 H7 — name the concepts, so the person knows which rows to fix.
      const labels = new Map(this.mappingKeys().map((k) => [k.key, k.label]));
      const names = pending.map((key) => labels.get(key) ?? key);
      const listed = names.slice(0, 5).join('; ');
      const more = names.length > 5 ? ` y ${names.length - 5} más` : '';
      this.localError.set(
        `Estos conceptos apuntan a una cuenta de agrupación, inactiva, inexistente o que no corresponde al concepto: ${listed}${more}. ` +
          'Elige una subcuenta auxiliar para cada uno (o aplica la propuesta) antes de continuar.',
      );
      this.submitting.set(false);
      return null;
    }

    // Non-readOnly path: detect "already configured" before re-PUTing.
    // The form may have been seeded from the prefill / loadData() so the
    // user clicks "Continuar" on data that is already persisted server-side.
    // In that case, skip the PUT, notify, and advance.
    const seeded = form.getValue();
    const seededCount = Object.values(seeded.mappings).filter(
      (v) => v !== null && v !== undefined,
    ).length;
    if (!this.hasChanges(seeded)) {
      // r5 H1 — the toast says what the backend decided, not «configured»
      // while some concept still goes to the suspense account.
      const confirmation = await this.confirmation(false);
      if (confirmation.kind === 'advance' && confirmation.variant === 'warning') {
        this.toast.warning(confirmation.message);
      } else {
        this.toast.info(confirmation.message);
      }
      const ref = {
        count: seededCount,
        completed_at: new Date().toISOString(),
      };
      try {
        await this.service.commitStep(this.stepId, ref);
      } finally {
        this.submitting.set(false);
      }
      return { ref };
    }

    try {
      const value = form.getValue();
      // B9: only the rows that changed versus the server, each with its
      // origin; never a PUT of every key.
      const mappings = changedMappingRows(
        value.mappings,
        this.initial()?.mappings ?? {},
        this.appliedFromProposal(),
      );

      if (mappings.length === 0) {
        // Nothing to save (e.g. a cleared row): the step is just confirmed.
        const ref = { count: seededCount, completed_at: new Date().toISOString() };
        await this.service.commitStep(this.stepId, ref);
        return { ref };
      }

      // Org PUT accepts `store_id` via UpsertAccountMappingDto.store_id;
      // when omitted, the backend defaults to org-level mappings.
      const body = {
        mappings,
        ...(this.service.userScope() === 'organization'
          ? this.service.storeContext()
          : {}),
      };
      await firstValueFrom(this.http.put(this.mappingsUrl(), body));

      // Refresh the read-only prefill so `accounting_mappings` lands in
      // `satisfied_steps` immediately (mirrors the PUC step). Without this the
      // in-session prefill stays stale and downstream screens rely on a manual
      // reload to reflect the just-saved mappings.
      await this.service.loadPrefill(true).catch(() => undefined);

      const ref = {
        count: mappings.length,
        completed_at: new Date().toISOString(),
      };
      await this.service.commitStep(this.stepId, ref);
      return { ref };
    } catch (e) {
      // 409 / "ya existe" — the endpoint is idempotent or the row was
      // created out-of-band. Treat as "already configured" instead of
      // a hard error so the user can advance.
      const parsed = parseApiError(e);
      const isAlreadyExists =
        parsed.errorCode === 'CONFLICT' ||
        parsed.errorCode === 'ALREADY_EXISTS' ||
        (parsed.devMessage ?? '').toLowerCase().includes('ya existe') ||
        (parsed.devMessage ?? '').toLowerCase().includes('already exists');
      if (isAlreadyExists) {
        this.toast.info(
          'Este paso ya está configurado. Avanzando al siguiente paso.',
        );
        const ref = {
          count: this.existingCount() || seededCount,
          completed_at: new Date().toISOString(),
        };
        try {
          await this.service.commitStep(this.stepId, ref);
        } finally {
          this.submitting.set(false);
        }
        return { ref };
      }
      this.localError.set(parsed.userMessage);
      return null;
    } finally {
      this.submitting.set(false);
    }
  }
}
