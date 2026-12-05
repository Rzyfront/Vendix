import { createAction, props } from '@ngrx/store';
import { DateRangeFilter } from '../../../interfaces/analytics.interface';
import { CustomerTrend } from '../../../interfaces/customers-analytics.interface';

export const setDateRange = createAction(
  '[Customer Acquisition] Set Date Range',
  props<{ dateRange: DateRangeFilter }>(),
);
export const setGranularity = createAction(
  '[Customer Acquisition] Set Granularity',
  props<{ granularity: string }>(),
);

export const loadAcquisitionTrends = createAction(
  '[Customer Acquisition] Load Trends',
);
export const loadAcquisitionTrendsSuccess = createAction(
  '[Customer Acquisition] Load Trends Success',
  props<{ trends: CustomerTrend[] }>(),
);
export const loadAcquisitionTrendsFailure = createAction(
  '[Customer Acquisition] Load Trends Failure',
  props<{ error: string }>(),
);

/**
 * QUI-627 — canales y tarjetas salen de UNA sola respuesta
 * (`GET /store/analytics/customers/channels`), así monto y % reconcilian.
 */
export const loadAcquisitionChannels = createAction(
  '[Customer Acquisition] Load Channels',
);
export const loadAcquisitionChannelsSuccess = createAction(
  '[Customer Acquisition] Load Channels Success',
  props<{
    channels: AcquisitionChannelView[];
    summary: AcquisitionSummaryView;
    note: string;
  }>(),
);
export const loadAcquisitionChannelsFailure = createAction(
  '[Customer Acquisition] Load Channels Failure',
  props<{ error: string }>(),
);

export const clearCustomerAcquisitionState = createAction(
  '[Customer Acquisition] Clear State',
);

/** Fila de canal lista para la dona (canal de la primera compra, aproximación). */
export interface AcquisitionChannelView {
  channel: string;
  label: string;
  customers: number;
  customers_percentage: number;
  orders: number;
  orders_percentage: number;
  revenue: number;
  revenue_percentage: number;
}

/** Tarjetas de Adquisición, todas del mismo endpoint que la dona. */
export interface AcquisitionSummaryView {
  /** Vinculados a la tienda dentro del período. */
  newCustomers: number;
  /** Vinculados a la tienda al cierre del período. */
  totalCustomersAtClose: number;
  /** % vs período anterior; `null` = sin base de comparación. */
  newCustomersGrowth: number | null;
  /** Clientes con primera compra consumada en el período. */
  acquiredCustomers: number;
  /** Vinculados en el período sin compra consumada al cierre. */
  linkedWithoutPurchase: number;
  dominantChannel: string | null;
  dominantChannelLabel: string | null;
}
