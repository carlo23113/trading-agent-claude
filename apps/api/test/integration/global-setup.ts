import { migrateTestDatabase } from '@xau/db/testing';

export default (): void => migrateTestDatabase('xauusd_test');
