import {
  DocumentStoreError,
  DocumentUnavailableError,
  type DocumentOpened,
  type DocumentSettings,
} from '@leyyo/document';
import {
  DocumentMemory,
  DocumentMemorySetup,
  type DocumentMemoryOptions,
} from '@leyyo/document/testing';

/**
 * A memory store that fails to open while `failOpen` is set, like a server that is down, and whose
 * ping and collections fail while `isDropped` is set, like a server cut off after it opened.
 */
export class FlakyMemory extends DocumentMemory {
  failOpen = false;
  isDropped = false;
  /** Holds the next open until it settles, so first calls surely meet while it opens. */
  openGate: Promise<void> | undefined;
  /** How many times the open ran to its end. */
  opens = 0;

  static override create(name?: string): DocumentMemorySetup {
    return new DocumentMemorySetup(name, (settings, n) => new FlakyMemory(n, settings), undefined);
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentMemoryOptions, DocumentMemoryOptions>,
  ) {
    super(name, settings);
  }

  protected override async open(): Promise<undefined> {
    if (this.failOpen) {
      throw new DocumentUnavailableError({
        connection: this.name,
        driver: this.tech,
        op: 'connect',
      });
    }
    const gate = this.openGate;
    this.openGate = undefined;
    await gate;
    await super.open();
    this.opens += 1;
    return undefined;
  }

  protected override sendPing(): Promise<void> {
    return this.isDropped
      ? Promise.reject(
          new DocumentUnavailableError({ connection: this.name, driver: this.tech, op: 'ping' }),
        )
      : super.sendPing();
  }

  override docs(collection: string): ReturnType<DocumentMemory['docs']> {
    if (this.isDropped) {
      throw new DocumentUnavailableError({ connection: this.name, driver: this.tech, op: 'read' });
    }
    return super.docs(collection);
  }
}

/**
 * A memory store whose open waits for `release`, as a driver that creates its client over the
 * network: it opens a new client only when it has none, and keeps it once the wait ends.
 */
export class GatedMemory extends DocumentMemory {
  /** The clients the opens created, each with whether it was closed. */
  readonly clients: { isClosed: boolean }[] = [];
  private _client: { isClosed: boolean } | undefined;
  private _release: () => void = () => undefined;
  private _gate = new Promise<void>((resolve) => {
    this._release = resolve;
  });

  static override create(name?: string): DocumentMemorySetup {
    return new DocumentMemorySetup(name, (settings, n) => new GatedMemory(n, settings), undefined);
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentMemoryOptions, DocumentMemoryOptions>,
  ) {
    super(name, settings);
  }

  /** Lets every open in flight end. */
  release(): void {
    this._release();
  }

  /** Lets the next opens end at once; the ones in flight go on waiting for `release`. */
  letNextOpen(): void {
    this._gate = Promise.resolve();
  }

  override get isConnected(): boolean {
    return this._client !== undefined;
  }

  protected override async open(): Promise<DocumentOpened | undefined> {
    if (this._client !== undefined) {
      return undefined;
    }
    const client = { isClosed: false };
    this.clients.push(client);
    await this._gate;
    return {
      keep: () => {
        this._client = client;
        void super.open();
      },
      close: () => {
        client.isClosed = true;
      },
    };
  }

  protected override async shut(): Promise<void> {
    const client = this._client;
    if (client === undefined) {
      return;
    }
    this._client = undefined;
    client.isClosed = true;
    await super.shut();
  }
}

/** A memory store whose close waits for `release`, and whose client cannot be kept on `failKeep`. */
export class SlowMemory extends DocumentMemory {
  failKeep = false;
  /** How many times the driver opened a client. */
  opens = 0;
  /** How many clients the base closed without keeping them. */
  closedClients = 0;
  private _isOpen = false;
  private readonly _gate = Promise.withResolvers<undefined>();

  static override create(name?: string): DocumentMemorySetup {
    return new DocumentMemorySetup(name, (settings, n) => new SlowMemory(n, settings), undefined);
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentMemoryOptions, DocumentMemoryOptions>,
  ) {
    super(name, settings);
  }

  /** Lets the closes end. */
  release(): void {
    this._gate.resolve(undefined);
  }

  override get isConnected(): boolean {
    return this._isOpen;
  }

  protected override open(): Promise<DocumentOpened | undefined> {
    if (this._isOpen) {
      return Promise.resolve(undefined);
    }
    this.opens += 1;
    return Promise.resolve({
      keep: () => {
        if (this.failKeep) {
          throw new DocumentStoreError({ connection: this.name, op: 'connect' });
        }
        this._isOpen = true;
      },
      close: () => {
        this.closedClients += 1;
      },
    });
  }

  protected override async shut(): Promise<void> {
    if (this._isOpen) {
      this._isOpen = false;
      await this._gate.promise;
      await super.shut();
    }
  }
}
