import { afterEach, expect, it, vi } from 'vitest';
import { MqttBridges } from '../src/adapters/mqtt/bridge.js';

function setup() {
  vi.useFakeTimers();
  const bus = {
    deviceUpserted: vi.fn(), deviceRemoved: vi.fn(), reachabilityChanged: vi.fn(), stateChanged: vi.fn(),
    activity: vi.fn(), commandFailed: vi.fn(), radioReachabilityChanged: vi.fn(),
  };
  const output = vi.fn(async () => {});
  const bridges = new MqttBridges(bus, output);
  const status = (service: string) => bridges.receive(service, [], JSON.stringify({
    name: 'Hall', enabled: true, online: ['pad'],
  }), true);
  const announce = (service: string, state: object = {}) => bridges.receive(service, ['pad'], JSON.stringify({
    config: { name: 'Pad', endpoints: [{ endpointId: 1, deviceKind: 'remote', capabilities: ['event'], primary: 'event' }] },
    states: [{ endpointId: 1, state }],
  }), true);
  return { bridges, bus, output, status, announce };
}

afterEach(() => { vi.useRealTimers(); });

it('expires a stale retained status independently of other controllers with the same child key', async () => {
  const { bridges, bus, status, announce } = setup();
  status('one');
  announce('one');
  vi.advanceTimersByTime(60_000);
  announce('two');
  status('two');
  vi.advanceTimersByTime(30_000);
  expect(bus.reachabilityChanged).toHaveBeenCalledWith('mqtt', 'one', false);
  expect(bus.reachabilityChanged).toHaveBeenCalledWith('mqtt', 'one/pad', false);
  expect(bus.reachabilityChanged).toHaveBeenCalledWith('mqtt', 'two/pad', true);
  await expect(bridges.execute('one/pad', 1, { type: 'toggle' })).rejects.toThrow('unavailable');
  bridges.disconnected();
  expect(bus.reachabilityChanged).toHaveBeenCalledWith('mqtt', 'two/pad', false);
});

it('never replays a button event, ignores a withdrawn device and waits for an explicit rejoin', () => {
  const { bridges, bus, status, announce } = setup();
  status('one');
  expect(() => announce('one', { event: { action: 'press' } })).toThrow();
  expect(() => announce('one', { reachable: true })).toThrow();
  announce('one');
  bus.stateChanged.mockClear();
  const press = (retained: boolean) => bridges.receive('one', ['pad', 'event', '1'], '{"action":"press"}', retained);
  press(true);
  expect(bus.stateChanged).not.toHaveBeenCalled();
  press(false);
  expect(bus.stateChanged).toHaveBeenCalledOnce();
  bridges.receive('one', ['pad', 'removed'], '1', true);
  bus.deviceUpserted.mockClear();
  announce('one');
  press(false);
  expect(bus.stateChanged).toHaveBeenCalledOnce();
  expect(bus.deviceUpserted).not.toHaveBeenCalled();
  bridges.receive('one', ['pad', 'removed'], '', false);
  announce('one');
  expect(bus.deviceUpserted).toHaveBeenCalledOnce();
});
