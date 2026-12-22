/**
 * Tests for cleanup when `setupPlcConnection()` fails during `connect()`.
 *
 * When connecting through an AMS router, `registerAdsPort()` succeeds and sets
 * `connection.connected = true` before `setupPlcConnection()` runs. If `setupPlcConnection()`
 * then fails (e.g. target unreachable or stale route) and `allowHalfOpen` is false, `connect()`
 * must tear down the socket and reset connection state instead of leaving a half-open zombie.
 *
 * Runs standalone - uses a local mock TCP router, no PLC needed.
 *
 * Run: npx jest test/failed-setup-cleanup.test.js
 */
const net = require('net');
const { Client } = require('../dist/ads-client');

const AMS_TCP_PORT_AMS_CMD = 0x0000;
const AMS_TCP_PORT_CONNECT = 0x1000;
const ADS_ERR_TARGET_PORT_NOT_FOUND = 6;

/**
 * Starts a minimal local TCP mock router that accepts AMS_TCP_PORT_CONNECT
 * and answers every ADS command with an AMS error (simulating a reachable local
 * router whose remote target cannot be reached).
 */
function startMockRouter() {
  return new Promise((resolve, reject) => {
    let nextPort = 32768;
    const sockets = [];
    const closedSockets = [];

    const server = net.createServer((socket) => {
      sockets.push(socket);
      let buf = Buffer.alloc(0);

      socket.on('close', () => {
        closedSockets.push(socket);
      });

      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 6) {
          const cmd = buf.readUInt16LE(0);
          const len = buf.readUInt32LE(2);
          if (buf.length < 6 + len) break;

          const frame = buf.subarray(0, 6 + len);
          buf = buf.subarray(6 + len);

          if (cmd === AMS_TCP_PORT_CONNECT) {
            const reply = Buffer.alloc(14);
            reply.writeUInt16LE(AMS_TCP_PORT_CONNECT, 0);
            reply.writeUInt32LE(8, 2);
            // Local AmsNetId 127.0.0.1.1.1 + assigned port
            Buffer.from([127, 0, 0, 1, 1, 1]).copy(reply, 6);
            reply.writeUInt16LE(nextPort++, 12);
            socket.write(reply);
          } else if (cmd === AMS_TCP_PORT_AMS_CMD && len >= 32) {
            const reply = Buffer.alloc(38);
            reply.writeUInt16LE(AMS_TCP_PORT_AMS_CMD, 0);
            reply.writeUInt32LE(32, 2);
            // Swap target (6..13) and source (14..21)
            frame.copy(reply, 6, 14, 22);
            frame.copy(reply, 14, 6, 14);
            // Echo ADS command
            frame.copy(reply, 22, 22, 24);
            // State flags: ADS response (0x0005)
            reply.writeUInt16LE(0x0005, 24);
            // Data length: 0
            reply.writeUInt32LE(0, 26);
            // AMS error code: target port not found
            reply.writeUInt32LE(ADS_ERR_TARGET_PORT_NOT_FOUND, 30);
            // Echo invokeId
            frame.copy(reply, 34, 34, 38);
            socket.write(reply);
          }
        }
      });
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        sockets,
        closedSockets,
        close: () => new Promise((done) => {
          for (const s of sockets) s.destroy();
          server.close(() => done());
        })
      });
    });
  });
}

const waitFor = (predicate, timeoutMs = 1000) => new Promise((resolve, reject) => {
  const deadline = Date.now() + timeoutMs;
  const check = () => {
    if (predicate()) return resolve();
    if (Date.now() > deadline) return reject(new Error('Timed out waiting for condition'));
    setTimeout(check, 10);
  };
  check();
});

describe('failed setupPlcConnection cleanup', () => {
  let router;

  beforeEach(async () => {
    router = await startMockRouter();
  });

  afterEach(async () => {
    if (router) {
      await router.close();
      router = undefined;
    }
  });

  const newClient = (overrides = {}) => new Client({
    targetAmsNetId: '100.70.46.31.1.1',
    targetAdsPort: 851,
    routerAddress: '127.0.0.1',
    routerTcpPort: router.port,
    timeoutDelay: 500,
    hideConsoleWarnings: true,
    ...overrides
  });

  test('resets connection state and closes socket when setupPlcConnection fails', async () => {
    const client = newClient();
    const events = [];
    client.on('connect', () => events.push('connect'));
    client.on('disconnect', () => events.push('disconnect'));

    await expect(client.connect()).rejects.toThrow(/failed to set PLC connection/);

    expect(client.connection.connected).toBe(false);
    expect(client.socket).toBeUndefined();
    expect(events).toEqual([]);

    // Router side sees the socket closed rather than leaked
    await waitFor(() => router.closedSockets.length === 1);
    expect(router.sockets).toHaveLength(1);
    expect(router.closedSockets).toHaveLength(1);
  });

  test('allows a subsequent connect() attempt instead of throwing "Connection is already opened"', async () => {
    const client = newClient();

    await expect(client.connect()).rejects.toThrow(/failed to set PLC connection/);
    // Second attempt must fail for the same target reason, not "Connection is already opened"
    await expect(client.connect()).rejects.toThrow(/failed to set PLC connection/);

    expect(client.connection.connected).toBe(false);
    expect(client.socket).toBeUndefined();

    await waitFor(() => router.closedSockets.length === 2);
    expect(router.sockets).toHaveLength(2);
  });

  test('cleans up partial setup state (poller timer, metadata, internal subscriptions)', async () => {
    const client = newClient();

    // Simulate setupPlcConnection() failing after starting the poller and populating state
    client.setupPlcConnection = async () => {
      client.metaData.tcSystemState = { adsState: 5, adsStateStr: 'Run', deviceState: 0 };
      client.startTcSystemStatePoller();
      client.activeSubscriptions.DeviceData = { 1: { internal: true } };
      throw new Error('simulated mid-setup failure');
    };

    await expect(client.connect()).rejects.toThrow(/simulated mid-setup failure/);

    expect(client.connection.connected).toBe(false);
    expect(client.socket).toBeUndefined();
    expect(client.tcSystemStatePollerTimer.timer).toBeUndefined();
    expect(client.metaData.tcSystemState).toBeUndefined();
    expect(client.activeSubscriptions).toEqual({});
  });

  test('preserves reconnectionTimer when connectToTarget fails during background reconnect', async () => {
    const client = newClient();

    // Simulate an active background reconnect timer owned by onConnectionLost()
    const timer = setTimeout(() => {}, 60000);
    client.reconnectionTimer = { id: 42, timer };

    try {
      await expect(client.connectToTarget(true)).rejects.toThrow(/failed to set PLC connection/);

      expect(client.connection.connected).toBe(false);
      expect(client.socket).toBeUndefined();
      // Timer must survive so onConnectionLost()'s retry loop keeps running
      expect(client.reconnectionTimer.id).toBe(42);
      expect(client.reconnectionTimer.timer).toBe(timer);
    } finally {
      clearTimeout(timer);
    }
  });

  test('still keeps the half-open connection when allowHalfOpen is true', async () => {
    const client = newClient({ allowHalfOpen: true });
    const events = [];
    client.on('connect', () => events.push('connect'));

    const conn = await client.connect();

    expect(conn.connected).toBe(true);
    expect(client.connection.connected).toBe(true);
    expect(client.socket).toBeDefined();
    expect(events).toEqual(['connect']);

    await client.disconnect(true);
  });

  //The first reconnect is still setting up when the connection is lost again and a second reconnect succeeds
  test.each(['fails', 'succeeds'])('a stale attempt that %s leaves the newer connection alone', async (outcome) => {
    const client = newClient({ reconnectInterval: 20 });
    let setups = 0;
    let finishStaleSetup;

    client.setupPlcConnection = () => ++setups !== 2 ? Promise.resolve() : new Promise((resolve, reject) => {
      finishStaleSetup = outcome === 'fails' ? () => reject(new Error('Timeout')) : resolve;
    });
    let reconnects = 0;
    client.on('reconnect', () => reconnects++);

    try {
      await client.connect();
      client.onConnectionLost(true);
      await waitFor(() => setups === 2);
      client.onConnectionLost(true);
      await waitFor(() => reconnects === 1);

      const socket = client.socket;
      finishStaleSetup();
      await new Promise(resolve => setTimeout(resolve, 100));

      expect(client.connection.connected).toBe(true);
      expect(client.socket).toBe(socket);
      expect(socket.destroyed).toBe(false);
      expect(reconnects).toBe(1);
    } finally {
      await client.disconnectFromTarget(true);
    }
  });
});
