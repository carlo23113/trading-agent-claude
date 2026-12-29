import type { CalendarStore } from '@xau/db';
import { CALENDAR_AHEAD, CALENDAR_PAST, iso, type CalendarProvider } from '@xau/trading-domain';

export interface CalendarIngestorOptions {
  providers: readonly CalendarProvider[];
  store: CalendarStore;
  now: () => number;
}

/** Copies every calendar provider into storage. One failing never stops the others. */
export class CalendarIngestor {
  constructor(private readonly options: CalendarIngestorOptions) {}

  /** Throws after trying every provider, naming those that failed. */
  async tick(): Promise<void> {
    const failures: string[] = [];
    for (const provider of this.options.providers) {
      const { store, now } = this.options;
      const at = now();
      try {
        const page = await provider.fetch(iso(at - CALENDAR_PAST), iso(at + CALENDAR_AHEAD));
        await store.savePage(provider, page, now());
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await store.markFailure(provider, now(), message);
        failures.push(`${provider.id}: ${message}`);
      }
    }
    if (failures.length > 0) throw new Error(failures.join('; '));
  }
}
