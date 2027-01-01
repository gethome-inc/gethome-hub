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

it.each(['info first', 'offline first'])('restores only the stopped controller identity on replay (%s)', async (order) => {
  const { bridges, bus, output } = setup();
  const info = () => bridges.restoreInfo('one', '{"name":"Hall","host":"pi.local"}');
  const offline = () => bridges.receive('one', [], 'offline', true);
  if (order === 'info first') info();
  else offline();
  expect(bus.deviceUpserted).not.toHaveBeenCalled();
  if (order === 'info first') offline();
  else info();
  expect(bus.deviceUpserted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    externalId: 'one', suggestedName: 'Hall', program: { mqttBridge: true, host: 'pi.local' },
  }));
  expect(bus.reachabilityChanged).toHaveBeenLastCalledWith('mqtt', 'one', false);
  expect(bus.reachabilityChanged).not.toHaveBeenCalledWith('mqtt', 'one', true);
  expect(bus.stateChanged).not.toHaveBeenCalled();
  await expect(bridges.execute('one', 1, { type: 'toggle' })).rejects.toThrow('unavailable');
  expect(output).not.toHaveBeenCalled();
});

it('retains only changed identity, ignores late replay and clears it on removal', async () => {
  const { bridges, bus, output, status } = setup();
  const topic = 'gethome/device/one/bridge-info';
  const info = { name: 'Hall', host: 'pi.local' };
  bridges.receive('one', [], JSON.stringify({ ...info, enabled: true, online: ['pad'] }), false);
  bridges.receive('one', [], JSON.stringify({ ...info, enabled: false, online: [] }), false);
  expect(output).toHaveBeenCalledExactlyOnceWith(topic, JSON.stringify(info), true);
  status('one');
  bridges.restoreInfo('one', JSON.stringify(info));
  bridges.receive('one', [], 'offline', false);
  expect(output).toHaveBeenCalledTimes(2);
  expect(output).toHaveBeenLastCalledWith(topic, '{"name":"Hall"}', true);
  expect(bus.deviceUpserted).toHaveBeenLastCalledWith(expect.objectContaining({ program: { mqttBridge: true } }));
  await bridges.forget('one');
  expect(output).toHaveBeenCalledWith(topic, '', true);
  bridges.receive('one', [], '', false);
  bus.deviceUpserted.mockClear();
  bridges.receive('one', [], 'offline', true);
  expect(bus.deviceUpserted).not.toHaveBeenCalled();
});

it('does not discover an orphaned identity or let it supply reachability', () => {
  const { bridges, bus, output, status } = setup();
  expect(() => bridges.restoreInfo('one', '{"name":"Hall","online":["pad"]}')).toThrow();
  bridges.restoreInfo('one', '{"name":"Hall"}');
  expect(bridges.owns('one')).toBe(false);
  expect(bus.deviceUpserted).not.toHaveBeenCalled();
  status('one');
  expect(output).not.toHaveBeenCalled();
  bridges.receive('one', [], '', false);
  expect(output).toHaveBeenCalledExactlyOnceWith('gethome/device/one/bridge-info', '', true);
});

it('retries a failed retained write on the next heartbeat without rediscovering the switch', async () => {
  const { bus, output, status } = setup();
  output.mockRejectedValueOnce(new Error('disconnected'));
  status('one');
  await Promise.resolve();
  expect(bus.activity).toHaveBeenCalledOnce();
  status('one');
  status('one');
  expect(output).toHaveBeenCalledTimes(2);
  expect(bus.deviceUpserted).toHaveBeenCalledOnce();
});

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
