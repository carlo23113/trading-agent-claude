import type { AccountSnapshot, ApprovedIntent, Bar, Instrument, Quote } from '@xau/contracts';
import type { Timeframe } from './market/time.js';

export interface Money {
  amount: string;
  currency: string;
}
export interface LossEstimateRequest {
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: string;
  entry: string;
  exit: string;
}
export interface MarginEstimateRequest {
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: string;
  price: string;
}
export interface BrokerPosition {
  positionId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: string;
  averageEntry: string;
  stopLoss: string | null;
  takeProfit: string | null;
}
export interface BrokerOrder {
  orderId: string;
  intentId: string | null;
  requestedQuantity: string;
  filledQuantity: string;
  state: 'OPEN' | 'PARTIAL' | 'FILLED' | 'CANCELLED';
}
export interface BrokerDeal {
  dealId: string;
  orderId: string;
  positionId: string;
  side: 'BUY' | 'SELL';
  quantity: string;
  price: string;
  filledAt: string;
}
export interface CheckResult {
  ok: boolean;
  reasons: string[];
}
export interface ExecutionResult {
  intentId: string;
  /** UNKNOWN means the outcome must be reconciled. It never means "try again". */
  status: 'FILLED' | 'PARTIAL' | 'REJECTED' | 'UNKNOWN';
  filledQuantity: string;
  orderId: string | null;
  reasons: string[];
}

/** Contract from README section 4. All adapters, simulated or not, implement exactly this. */
export interface BrokerAdapter {
  getAccount(): Promise<AccountSnapshot>;
  getInstrument(symbol: string): Promise<Instrument>;
  getQuote(symbol: string): Promise<Quote>;
  getBars(symbol: string, tf: Timeframe, fromUtc: string, toUtc: string): Promise<Bar[]>;
  getPositions(): Promise<BrokerPosition[]>;
  getOrders(): Promise<BrokerOrder[]>;
  getDeals(sinceUtc: string): Promise<BrokerDeal[]>;
  calculateLoss(request: LossEstimateRequest): Promise<Money>;
  calculateMargin(request: MarginEstimateRequest): Promise<Money>;
  check(intent: ApprovedIntent): Promise<CheckResult>;
  execute(intent: ApprovedIntent): Promise<ExecutionResult>;
}
