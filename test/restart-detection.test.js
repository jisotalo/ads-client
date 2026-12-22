/**
 * Tests for reading the TwinCAT system state when connecting.
 *
 * The extended state has a restart index, which reveals a restart that happens between two polls.
 * It must be given up only if the target answers that it isn't supported, not if there is no answer.
 *
 * Runs standalone - no PLC connection needed. The socket is replaced.
 *
 * Run: npx jest test/restart-detection.test.js
 */
const { Client, ADS } = require('../dist/ads-client');

const EXTENDED_STATE_INDEX_GROUP = 240;

/** Returns a client whose target handles the extended state read with `onExtendedRead` and answers ReadState with Run */
const clientWithTarget = (onExtendedRead) => {
  const client = new Client({
    targetAmsNetId: '192.168.4.1.1.1',
    targetAdsPort: 851,
    timeoutDelay: 50,
    hideConsoleWarnings: true
  });
  client.connection = { connected: true, localAmsNetId: '1.1.1.1.1.1', localAdsPort: 32768 };

  client.socketWrite = (data) => {
    const command = data.readUInt16LE(22);
    const answer = client.activeAdsRequests[data.readUInt32LE(34)].responseCallback;

    if (command === ADS.ADS_COMMAND.ReadState) {
      setImmediate(() => answer({ ams: { error: false }, ads: { payload: { adsState: ADS.ADS_STATE.Run, adsStateStr: 'Run', deviceState: 0 } } }));
    } else if (command === ADS.ADS_COMMAND.Read && data.readUInt32LE(38) === EXTENDED_STATE_INDEX_GROUP) {
      setImmediate(() => onExtendedRead(answer));
    }
  };

  //Only the system state matters here
  client.startTcSystemStatePoller = async () => { };
  client.addSubscription = async () => { };
  client.readDeviceInfo = async () => { };
  client.readPlcUploadInfo = async () => { };
  client.readPlcSymbolVersion = async () => { };
  return client;
};

describe('system state when connecting', () => {

  test('extended state is used when available', async () => {
    const payload = Buffer.alloc(16);
    payload.writeUInt16LE(ADS.ADS_STATE.Run, 0);
    payload.writeUInt16LE(7, 4);
    const client = clientWithTarget(answer => answer({ ams: { error: false }, ads: { payload } }));

    await client.setupPlcConnection();
    expect(client.metaData.tcSystemState.restartIndex).toBe(7);
  });

  test('falls back to the basic state when the target answers with an error', async () => {
    const client = clientWithTarget(answer => answer({ ams: { error: false }, ads: { error: true, errorCode: 1794, errorStr: 'Invalid index group' } }));

    await client.setupPlcConnection();
    expect(client.metaData.tcSystemState.adsStateStr).toBe('Run');
    expect(client.metaData.tcSystemState.restartIndex).toBeUndefined();
  });

  test.each([6, 7, 1861])('fails when the router answers with error %i, so that connecting can be tried again', async (errorCode) => {
    const client = clientWithTarget(answer => answer({ ams: { error: true, errorCode, errorStr: 'Router error' }, ads: {} }));

    await expect(client.setupPlcConnection()).rejects.toThrow('Reading TwinCAT system service state failed');
    expect(client.metaData.tcSystemState).toBeUndefined();
  });

  test('fails when there is no answer, so that connecting can be tried again', async () => {
    const client = clientWithTarget(() => { });

    await expect(client.setupPlcConnection()).rejects.toThrow('Reading TwinCAT system service state failed');
    expect(client.metaData.tcSystemState).toBeUndefined();
  });

});
