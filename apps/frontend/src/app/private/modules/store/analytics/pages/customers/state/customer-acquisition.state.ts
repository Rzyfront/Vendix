import { DateRangeFilter } from '../../../interfaces/analytics.interface';
import { CustomerTrend } from '../../../interfaces/customers-analytics.interface';
import { getDefaultStartDate, getDefaultEndDate } from '../../../../../../../shared/utils/date.util';
import {
  AcquisitionChannelView,
  AcquisitionSummaryView,
} from './customer-acquisition.actions';

export interface CustomerAcquisitionState {
  summary: AcquisitionSummaryView | null;
  trends: CustomerTrend[];
  channels: AcquisitionChannelView[];
  /** Cómo se derivó el canal (rótulo de aproximación que manda el backend). */
  channelsNote: string;
  dateRange: DateRangeFilter;
  granularity: string;
  loadingTrends: boolean;
  loadingChannels: boolean;
  error: string | null;
}

export const initialCustomerAcquisitionState: CustomerAcquisitionState = {
  summary: null,
  trends: [],
  channels: [],
  channelsNote: '',
  dateRange: {
    start_date: getDefaultStartDate(),
    end_date: getDefaultEndDate(),
    preset: 'thisMonth',
  },
  granularity: 'day',
  loadingTrends: false,
  loadingChannels: false,
  error: null,
};
