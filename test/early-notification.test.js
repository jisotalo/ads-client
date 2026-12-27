/**
 * Tests for notifications that arrive before the response to their AddNotification request.
 *
 * Runs standalone - no PLC connection needed. Only the methods that need a network are replaced.
 *
 * Run: npx jest test/early-notification.test.js
 */
const { Client } = require('../dist/ads-client');

const ADDRESS = { amsNetId: '192.168.4.1.1.1', adsPort: 851 };
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

/** Returns a client whose AddNotification requests are answered by the test, and what it has done. */
const createClient = (settings = {}) => {
  const client = new Client({
    targetAmsNetId: ADDRESS.amsNetId,
    targetAdsPort: ADDRESS.adsPort,
    hideConsoleWarnings: true,
    ...settings
  });
  client.connection = { connected: true, localAmsNetId: '1.1.1.1.1.1', localAdsPort: 1 };
  const requests = [];
  const deleted = [];
  const received = [];

  client.sendAdsCommand = () => new Promise((resolve, reject) => requests.push({
    succeed: (notificationHandle) => resolve({
      ams: { sourceAmsAddress: ADDRESS },
      ads: { payload: { notificationHandle } }
    }),
    fail: () => reject(new Error('Timeout'))
  }));
  client.deleteNotificationHandle = async (handle) => { deleted.push(handle); };

  const subscribe = (name) => client.subscribe({
    target: { indexGroup: 1, indexOffset: 2, size: 1 },
    callback: ({ value }) => received.push([name, value[0]])
  });
  const notify = (notificationHandle, value) => client.onAdsCommandReceived({
    ams: { adsCommand: 8, sourceAmsAddress: ADDRESS },
    ads: { payload: { stamps: [{ timestamp: new Date(0), samples: [{ notificationHandle, payload: Buffer.from([value]) }] }] } }
  });

  return { client, requests, deleted, received, subscribe, notify };
};

describe('a notification that arrives before the AddNotification response', () => {

  test.each([true, false])('is delivered (deleteUnknownSubscriptions: %s)', async (deleteUnknownSubscriptions) => {
    const { requests, deleted, received, subscribe, notify } = createClient({ deleteUnknownSubscriptions });
    const pending = subscribe('a');
    await settle();

    notify(41, 1);
    notify(41, 2);
    requests[0].succeed(41);
    await pending;
    await settle();
    notify(41, 3);
    await settle();

    expect(received).toStrictEqual([['a', 1], ['a', 2], ['a', 3]]);
    expect(deleted).toStrictEqual([]);
  });

  test('is delivered after subscribe() has returned', async () => {
    const { client, requests, notify } = createClient();
    const order = [];
    const pending = client.subscribe({
      target: { indexGroup: 1, indexOffset: 2, size: 1 },
      callback: () => order.push('callback')
    }).then(() => order.push('subscribed'));
    await settle();

    notify(41, 1);
    requests[0].succeed(41);
    await pending;
    await settle();

    expect(order).toStrictEqual(['subscribed', 'callback']);
  });

  test('is kept while another subscription gets ready first', async () => {
    const { requests, deleted, received, subscribe, notify } = createClient();
    const pending = [subscribe('a'), subscribe('b')];
    await settle();

    notify(41, 1);
    notify(42, 2);
    requests[0].succeed(41);
    await settle();
    expect(received).toStrictEqual([['a', 1]]);

    requests[1].succeed(42);
    await Promise.all(pending);
    await settle();
    expect(received).toStrictEqual([['a', 1], ['b', 2]]);
    expect(deleted).toStrictEqual([]);
  });

  test('is dropped when the connection is closed', async () => {
    const { client, requests, deleted, received, subscribe, notify } = createClient();
    const pending = subscribe('a').catch(() => { });
    await settle();

    notify(41, 1);
    await client.disconnectFromTarget(true);
    requests[0].fail();
    await pending;
    await settle();

    expect(received).toStrictEqual([]);
    expect(deleted).toStrictEqual([]);
  });

});

describe('an unknown notification handle', () => {

  test('is deleted at once when no subscription is pending', () => {
    const { deleted, notify } = createClient();
    notify(41, 1);
    expect(deleted).toStrictEqual([41]);
  });

  test('is deleted once when the pending subscriptions did not own it', async () => {
    const { requests, deleted, received, subscribe, notify } = createClient();
    const pending = [subscribe('a'), subscribe('b').catch(() => { })];
    await settle();

    notify(99, 1);
    notify(99, 2);
    requests[0].succeed(41);
    await settle();
    expect(deleted).toStrictEqual([]);

    requests[1].fail();
    await Promise.all(pending);
    await settle();
    expect(deleted).toStrictEqual([99]);
    expect(received).toStrictEqual([]);
  });

  test('is not kept by subscriptions that start later', async () => {
    const { requests, deleted, subscribe, notify } = createClient();
    subscribe('a');
    await settle();

    notify(99, 1);
    subscribe('b');
    await settle();
    requests[0].succeed(41);
    await settle();

    expect(deleted).toStrictEqual([99]);
  });

});
