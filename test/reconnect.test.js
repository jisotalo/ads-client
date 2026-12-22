/**
 * Tests for losing the connection again while a reconnect is still restoring subscriptions.
 *
 * Runs standalone - no PLC connection needed. Only the methods that need a network are replaced.
 *
 * Run: npx jest test/reconnect.test.js
 */
const { Client } = require('../dist/ads-client');

const TARGETS = ['a', 'b', 'c', 'd', 'e'];
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/** Returns a connected client with TARGETS subscribed. Each subscribe takes `subscribeMs`. */
const connectedClient = async (subscribeMs) => {
  const client = new Client({
    targetAmsNetId: '192.168.4.1.1.1',
    targetAdsPort: 851,
    reconnectInterval: 50,
    hideConsoleWarnings: true
  });
  let handle = 0;

  const activate = (settings) => {
    const subscriptions = client.activeSubscriptions.target ??= {};
    subscriptions[++handle] = { settings, notificationHandle: handle };
  };

  client.connectToTarget = async () => client.connection = { connected: true, localAmsNetId: '1.1.1.1.1.1', localAdsPort: 1 };
  client.disconnectFromTarget = async () => {
    client.connection = { connected: false };
    client.activeSubscriptions = {};
  };
  client.socket = { off: () => { } };
  client.subscribe = async (settings) => {
    const connection = client.connection;
    await sleep(subscribeMs);
    if (client.connection !== connection || !connection.connected) {
      throw new Error('Timeout');
    }
    activate(settings);
  };

  await client.connectToTarget();
  TARGETS.forEach(target => activate({ target }));
  return client;
};

const subscribedTargets = (client) => Object.values(client.activeSubscriptions.target ?? {}).map(s => s.settings.target);

describe('connection lost', () => {

  test('reconnects and restores the subscriptions', async () => {
    const client = await connectedClient(20);

    client.onConnectionLost();
    await sleep(500);

    expect(client.connection.connected).toBe(true);
    expect(subscribedTargets(client)).toStrictEqual(TARGETS);
    expect(client.reconnectionTimer.timer).toBeUndefined();
  });

  //20 ms: the interrupted restore ends before the next attempt, 200 ms: it is still running then
  test.each([20, 200])('again while restoring: reconnects and restores each subscription once (%i ms per subscribe)', async (subscribeMs) => {
    const client = await connectedClient(subscribeMs);

    client.onConnectionLost();
    await sleep(50 + subscribeMs * 2.5);
    expect(subscribedTargets(client)).toStrictEqual(['a', 'b']);

    client.onConnectionLost();
    await sleep(500 + subscribeMs * 6);

    expect(client.connection.connected).toBe(true);
    expect(subscribedTargets(client)).toStrictEqual(TARGETS);
    expect(client.reconnectionTimer.timer).toBeUndefined();
  });

});
