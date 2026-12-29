import type { BrokerAdapter } from '../broker.js';

/** Read-only part of the broker contract. Ingestion depends on this, so it cannot trade. */
export type MarketDataSource = Pick<BrokerAdapter, 'getInstrument' | 'getQuote' | 'getBars'>;
