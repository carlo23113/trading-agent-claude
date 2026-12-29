import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import ModeBanner from '../app/components/ModeBanner.vue';
import ReadinessList from '../app/components/ReadinessList.vue';

const status = {
  requestedMode: 'DEMO',
  effectiveMode: 'PAPER',
  executionSource: 'SIMULATED',
  startsPaused: true,
  liveCapable: false,
  symbol: 'XAUUSD',
  displayTimezone: 'Asia/Manila',
} as const;

describe('ModeBanner', () => {
  it('shows the effective mode, not the requested one', () => {
    const text = mount(ModeBanner, { props: { status } }).text();
    expect(text).toContain('PAPER');
    expect(text).toContain('paused');
    expect(text).not.toContain('DEMO');
  });
  it('says the mode is unknown when the API is unreachable', () => {
    expect(mount(ModeBanner, { props: { status: null } }).text()).toContain('Mode unknown');
  });
});

describe('ReadinessList', () => {
  it('shows each dependency and never assumes an unknown one is up', () => {
    const known = mount(ReadinessList, {
      props: {
        readiness: {
          status: 'degraded',
          checks: { database: 'up', redis: 'up', analysis: 'down' },
        },
      },
    });
    expect(known.get('[data-testid=check-analysis]').text()).toBe('down');
    const unknown = mount(ReadinessList, { props: { readiness: null } });
    expect(unknown.findAll('dd').map((d) => d.text())).toEqual(['unknown', 'unknown', 'unknown']);
  });
});
