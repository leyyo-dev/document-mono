import { DocumentUnavailableError, type DocumentSettings } from '@leyyo/document';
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

  protected override async open(): Promise<void> {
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
  private readonly _gate = new Promise<void>((resolve) => {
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

  override get isConnected(): boolean {
    return this._client !== undefined;
  }

  protected override async open(): Promise<void> {
    if (this._client !== undefined) {
      return;
    }
    const client = { isClosed: false };
    this.clients.push(client);
    await this._gate;
    this._client = client;
    await super.open();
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
