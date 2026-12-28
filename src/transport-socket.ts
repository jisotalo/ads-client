import EventEmitter from "events";
import type { AdsTransport, AdsTransportHandlers } from "./types/ads-client-types";

/**
 * Presents an `AdsTransport` as the subset of `net.Socket` that the client uses.
 *
 * See `transport` in the client settings.
 */
export default class TransportSocket extends EventEmitter {
  /**
   * True once the socket is destroyed. No events are emitted afterwards.
   */
  public destroyed = false;

  /**
   * A transport has no remote IP address.
   */
  public readonly remoteAddress: string | undefined = undefined;

  private timeoutTimer?: NodeJS.Timeout = undefined;

  constructor(private readonly transport: AdsTransport) {
    super();
  }

  /**
   * Does nothing, as Nagle's algorithm is a setting of a TCP socket.
   */
  setNoDelay(_noDelay?: boolean): this {
    return this;
  }

  /**
   * Emits `timeout` once after given time (milliseconds), or cancels it if the time is 0.
   */
  setTimeout(timeout: number): this {
    clearTimeout(this.timeoutTimer);
    this.timeoutTimer = timeout > 0 ? setTimeout(() => this.forward("timeout"), timeout) : undefined;

    return this;
  }

  /**
   * Opens the transport. Emits `connect` or `error`.
   */
  connect(_options?: unknown): this {
    const handlers: AdsTransportHandlers = {
      data: (data) => this.forward("data", data),
      close: (hadError) => this.forward("close", hadError),
      error: (err) => this.forward("error", err)
    };

    this.transport.connect(handlers).then(
      () => this.forward("connect"),
      (err) => this.forward("error", err)
    );

    return this;
  }

  write(data: Buffer): boolean {
    this.transport.write(data);

    return true;
  }

  end(callback?: () => void): this {
    this.destroy();
    callback?.();

    return this;
  }

  destroy(): this {
    if (this.destroyed) {
      return this;
    }

    this.destroyed = true;
    clearTimeout(this.timeoutTimer);
    this.transport.close().catch(() => { });

    return this;
  }

  /**
   * Emits the event, unless the socket is destroyed.
   *
   * An `error` event without a listener would throw, and nothing listens after `destroy()`.
   */
  private forward(event: string, ...args: unknown[]) {
    if (this.destroyed || (event === "error" && this.listenerCount("error") === 0)) {
      return;
    }

    this.emit(event, ...args);
  }
}
