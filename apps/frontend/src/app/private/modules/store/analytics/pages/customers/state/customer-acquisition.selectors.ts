import { createFeatureSelector, createSelector } from '@ngrx/store';
import { CustomerAcquisitionState } from './customer-acquisition.state';

export const selectCustomerAcquisitionState =
  createFeatureSelector<CustomerAcquisitionState>('customerAcquisition');

export const selectSummary = createSelector(
  selectCustomerAcquisitionState,
  (state) => state.summary,
);

export const selectTrends = createSelector(
  selectCustomerAcquisitionState,
  (state) => state.trends,
);

export const selectChannels = createSelector(
  selectCustomerAcquisitionState,
  (state) => state.channels,
);

export const selectChannelsNote = createSelector(
  selectCustomerAcquisitionState,
  (state) => state.channelsNote,
);

export const selectLoadingTrends = createSelector(
  selectCustomerAcquisitionState,
  (state) => state.loadingTrends,
);

export const selectLoadingChannels = createSelector(
  selectCustomerAcquisitionState,
  (state) => state.loadingChannels,
);

export const selectDateRange = createSelector(
  selectCustomerAcquisitionState,
  (state) => state.dateRange,
);

export const selectGranularity = createSelector(
  selectCustomerAcquisitionState,
  (state) => state.granularity,
);

export const selectError = createSelector(
  selectCustomerAcquisitionState,
  (state) => state.error,
);
