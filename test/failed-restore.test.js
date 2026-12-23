/**
 * Tests for subscriptions that fail to restore while the connection stays up.
 *
 * Runs standalone - no PLC connection needed. Only the methods that need a network are replaced.
 *
 * Run: npx jest test/failed-restore.test.js
 */
const { Client } = require('../dist/ads-client');

const TARGETS = ['a', 'b', 'c', 'd', 'e'];
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/** Returns a connected client with TARGETS subscribed. Subscribing to a target in `refused` fails. */
const connectedClient = async () => {
  const client = new Client({
    targetAmsNetId: '192.168.4.1.1.1',
    targetAdsPort: 851,
    reconnectInterval: 100,
    hideConsoleWarnings: true
  });
  const refused = new Set();
  let handle = 0;

  client.connectToTarget = async () => {
    //A PLC starts its handles over on a new connection
    handle = 0;
    client.socket = { off: () => { }, removeAllListeners: () => { }, destroy: () => { } };
    return client.connection = { connected: true, localAmsNetId: '1.1.1.1.1.1', localAdsPort: 1 };
  };
  client.unregisterAdsPort = async () => { };
  client.readPlcUploadInfo = async () => { };
  client.deleteNotificationHandle = async () => { };
  client.addSubscription = async (settings) => {
    await sleep(1);
    if (refused.has(settings.target)) {
      throw new Error('Target port not found');
    }
    const subscription = {
      settings,
      notificationHandle: ++handle,
      remoteAddress: { amsNetId: '192.168.4.1.1.1', adsPort: 851 },
      unsubscribe: () => client.unsubscribe(subscription)
    };
    (client.activeSubscriptions['192.168.4.1.1.1:851'] ??= {})[handle] = subscription;
    return subscription;
  };

  await client.connect();
  for (const target of TARGETS) {
    await client.subscribe({ target, callback: () => { } });
  }
  return { client, refused };
};

const subscribedTargets = (client) => Object.values(client.activeSubscriptions)
  .flatMap(subscriptions => Object.values(subscriptions))
  .map(subscription => subscription.settings.target)
  .sort();

describe('subscriptions that fail to restore', () => {

  test('are restored later on the same connection', async () => {
    const { client, refused } = await connectedClient();
    const events = [];
    client.on('reconnect', (allRestored, failures) => events.push([allRestored, failures]));

    ['b', 'd', 'e'].forEach(target => refused.add(target));
    await client.reconnect(true);
    expect(subscribedTargets(client)).toStrictEqual(['a', 'c']);
    expect(events).toStrictEqual([[false, ['b', 'd', 'e']]]);

    refused.clear();
    await sleep(200);
    expect(subscribedTargets(client)).toStrictEqual(TARGETS);
    expect(client.restoreTimer.timer).toBeUndefined();
    await client.disconnect(true);
  });

  test('are restored by the next reconnect', async () => {
    const { client, refused } = await connectedClient();
    ['b', 'd', 'e'].forEach(target => refused.add(target));
    await client.reconnect(true);

    refused.clear();
    await client.reconnect(true);
    expect(subscribedTargets(client)).toStrictEqual(TARGETS);
    await client.disconnect(true);
  });

  test('are restored after the PLC symbol version has changed', async () => {
    const { client, refused } = await connectedClient();
    client.metaData.plcSymbolVersion = 1;
    refused.add('b');
    await client.onPlcSymbolVersionChanged(Buffer.from([2]));
    expect(subscribedTargets(client)).toStrictEqual(['a', 'c', 'd', 'e']);

    refused.clear();
    await sleep(200);
    expect(subscribedTargets(client)).toStrictEqual(TARGETS);
    await client.disconnect(true);
  });

  test('are not restored after a disconnect by the user', async () => {
    const { client, refused } = await connectedClient();
    refused.add('b');
    await client.reconnect(true);
    refused.clear();

    await client.disconnect();
    await client.connect();
    await sleep(200);
    expect(subscribedTargets(client)).toStrictEqual([]);

    await client.reconnect(true);
    expect(subscribedTargets(client)).toStrictEqual([]);
    await client.disconnect(true);
  });

});
