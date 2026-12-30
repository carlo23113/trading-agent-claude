import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import ModeBanner from '../app/components/ModeBanner.vue';
import TradingControls from '../app/components/TradingControls.vue';
import type { Risk } from '../app/utils/trading';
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

const risk = {
  runState: 'PAUSED',
  reason: 'WORKER_RESTARTED',
  stopEpoch: 7,
  closingAll: false,
  workerActive: true,
  blockers: [],
  ledger: null,
  policy: null,
  source: 'SIMULATED',
} as Risk;

describe('ModeBanner', () => {
  it.each([
    [{ ...risk, runState: 'RUNNING' } as Risk, 'New entries are running.'],
    [{ ...risk, runState: 'RUNNING', workerActive: false } as Risk, 'worker is not running'],
    [{ ...risk, runState: 'HALTED' } as Risk, 'Halted'],
    [null, 'Entry state unknown.'],
  ])('never claims a pause it does not know of', (state, text) => {
    const banner = mount(ModeBanner, { props: { status, risk: state } }).text();
    expect(banner).toContain(text);
    expect(banner).not.toContain('paused');
  });
  it('shows the effective mode, not the requested one', () => {
    const text = mount(ModeBanner, { props: { status, risk } }).text();
    expect(text).toContain('PAPER');
    expect(text).toContain('paused');
    expect(text).not.toContain('DEMO');
  });
  it('says the mode is unknown when the API is unreachable', () => {
    expect(mount(ModeBanner, { props: { status: null } }).text()).toContain('Mode unknown');
  });
});

describe('TradingControls', () => {
  const controls = (over: Partial<Risk> = {}, codeNeeded = false) =>
    mount(TradingControls, { props: { risk: { ...risk, ...over }, codeNeeded } });
  const press = (w: ReturnType<typeof controls>, name: string) =>
    w
      .findAll('button')
      .find((b) => b.text() === name)!
      .trigger('click');

  it('starts only with a password, for the state that was shown', async () => {
    const w = controls();
    await press(w, 'Start entries');
    expect(w.emitted('command')).toBeUndefined();
    await w.get('input[type=password]').setValue('secret');
    await w.get('form').trigger('submit');
    expect(w.emitted('command')).toEqual([['start', { password: 'secret', stopEpoch: 7 }]]);
  });
  it('asks for the code too once two-step sign-in is on, but never to stop', async () => {
    const w = controls({}, true);
    await press(w, 'Start entries');
    await w.get('input[type=password]').setValue('secret');
    await w.get('input[autocomplete=one-time-code]').setValue('123456');
    await w.get('form').trigger('submit');
    await press(w, 'Halt');
    expect(w.emitted('command')).toEqual([
      ['start', { password: 'secret', code: '123456', stopEpoch: 7 }],
      ['halt', {}],
    ]);
  });
  it('says when losses leave too little room to trade', () => {
    const ledger = { nextTradeRisk: '4.10', squeezedBy: 'DRAWDOWN_LIMIT', tooLargeSince: 3 };
    const w = controls({ runState: 'RUNNING', ledger: ledger as Risk['ledger'] });
    expect(w.get('[data-testid=run-state]').text()).toContain('too little room');
    expect(w.get('[data-testid=stalled]').text()).toContain('$4.10');
    expect(controls().find('[data-testid=stalled]').exists()).toBe(false);
  });
  it('stops at once, but asks before closing positions', async () => {
    const w = controls({ runState: 'RUNNING' });
    await press(w, 'Pause entries');
    await press(w, 'Halt');
    expect(w.emitted('command')).toEqual([
      ['pause', {}],
      ['halt', {}],
    ]);
    await press(w, 'Close all positions');
    expect(w.emitted('command')).toHaveLength(2);
    await w.get('form').trigger('submit');
    expect(w.emitted('command')![2]).toEqual(['flatten', { confirm: 'CLOSE ALL' }]);
  });
  it('cannot start while something is in the way, and says what', () => {
    const w = controls({ blockers: ['MARKET_NOT_FRESH', 'NEW_CODE'] });
    const start = w.findAll('button').find((b) => b.text() === 'Start entries')!;
    expect(start.attributes('disabled')).toBeDefined();
    expect(w.get('[data-testid=blockers]').text()).toMatch(/not up to date.*NEW_CODE/);
  });
  it('offers a review, not a start, after a halt', () => {
    const names = controls({ runState: 'HALTED' })
      .findAll('button')
      .map((b) => b.text());
    expect(names).toEqual(['Review halt', 'Close all positions']);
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
