import { createReducer, on } from '@ngrx/store';
import { initialCustomerAcquisitionState } from './customer-acquisition.state';
import * as AcquisitionActions from './customer-acquisition.actions';

export const customerAcquisitionReducer = createReducer(
  initialCustomerAcquisitionState,

  on(AcquisitionActions.setDateRange, (state, { dateRange }) => ({
    ...state,
    dateRange,
  })),
  on(AcquisitionActions.setGranularity, (state, { granularity }) => ({
    ...state,
    granularity,
  })),

  on(AcquisitionActions.loadAcquisitionTrends, (state) => ({
    ...state,
    loadingTrends: true,
    error: null,
  })),
  on(AcquisitionActions.loadAcquisitionTrendsSuccess, (state, { trends }) => ({
    ...state,
    trends,
    loadingTrends: false,
    error: null,
  })),
  on(AcquisitionActions.loadAcquisitionTrendsFailure, (state, { error }) => ({
    ...state,
    loadingTrends: false,
    error,
  })),

  on(AcquisitionActions.loadAcquisitionChannels, (state) => ({
    ...state,
    loadingChannels: true,
    error: null,
  })),
  on(
    AcquisitionActions.loadAcquisitionChannelsSuccess,
    (state, { channels, summary, note }) => ({
      ...state,
      channels,
      summary,
      channelsNote: note,
      loadingChannels: false,
      error: null,
    }),
  ),
  // Un error nunca deja a la vista mostrando canales o tarjetas de otra consulta.
  on(AcquisitionActions.loadAcquisitionChannelsFailure, (state, { error }) => ({
    ...state,
    channels: [],
    summary: null,
    loadingChannels: false,
    error,
  })),

  on(AcquisitionActions.clearCustomerAcquisitionState, () => initialCustomerAcquisitionState),
);
