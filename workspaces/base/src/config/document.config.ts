import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `DocumentConfig`. */
export const DOCUMENT_CONFIG = FQN.of('DocumentConfig');

/**
 * The settings of every document store of the process, `DOCUMENT_*`: operations force the open at
 * start without code. It wins over the same key of a store's own config (`DOCUMENT_MONGODB_EAGER`)
 * and over its `.configure(...)`.
 */
@Config(DOCUMENT_CONFIG, { prefix: 'DOCUMENT' })
export class DocumentConfig {
  /**
   * `DOCUMENT_EAGER`: `true` opens every document store at start, `false` leaves every one for its
   * first call (the memory store too); when unset each store's own `eager` decides (off by
   * default, on for the memory store).
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
