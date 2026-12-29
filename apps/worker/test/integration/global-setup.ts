import { migrateTestDatabase } from '@xau/db/testing';
import { startAnalysis } from './analysis-service.js';

export default (): Promise<() => Promise<void>> => {
  migrateTestDatabase('xauusd_worker_test');
  return startAnalysis();
};
