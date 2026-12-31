/** The four durable revision markers the published-index repair protocol owns. */
export interface InventoryDocumentPublicationHead {
  /** Published revision selected by the authoritative CAS head. */
  readonly revision: number;
  /** Last event sequence committed by that head. */
  readonly recordSequence: number;
  /** Last contiguous event sequence visible in the durable journal index. */
  readonly journalIndexedThrough: number;
  /** Last published revision fully applied to the current-state index. */
  readonly stateIndexedRevision: number;
}

/** A published event in the same contiguous sequence as the authority head. */
export interface InventoryDocumentPublicationEvent {
  /** Sequence assigned by the original authority, never by repair. */
  readonly recordSequence: number;
}

/** Read and complete published repair evidence through the host's storage port. */
export interface InventoryDocumentPublicationRepairPort<
  Head extends InventoryDocumentPublicationHead,
  Event extends InventoryDocumentPublicationEvent,
> {
  /** Read the primary authority head without recursively starting repair. */
  readHead(): Promise<Head>;
  /** Return ordered, already published evidence; freeze any detached native receipt before returning it. */
  readPublishedEvents(head: Head): Promise<readonly Event[] | undefined>;
  /** Idempotently index the event and every posting, failing on conflicting retained identity. */
  appendJournalEvent(event: Event): Promise<void>;
  /** CAS the observed revision, last event sequence and prior journal cursor together. */
  advanceJournal(head: Head, through: number): Promise<boolean>;
  /** Apply the complete selected state plan idempotently, including each page's pre-write effects. */
  applyPublishedState(head: Head): Promise<void>;
  /** CAS the observed revision and previous state cursor together. */
  advanceState(head: Head): Promise<boolean>;
}

/** Repair committed journal and state prefixes before exposing indexed reads or advancing the authority. */
export class InventoryDocumentPublicationRepair<
  Head extends InventoryDocumentPublicationHead,
  Event extends InventoryDocumentPublicationEvent,
> {
  /** In-process single flight only; actual ownership is always fenced by persisted markers. */
  private pending: Promise<Head> | undefined;

  /** The host selects evidence and owns physical writes; this class owns repair ordering and retries. */
  constructor(private readonly port: InventoryDocumentPublicationRepairPort<Head, Event>) {}

  /** Finish a lagging journal prefix before any state work; share repairs within this adapter instance. */
  async repair(
    observed: Head,
    applyState: (head: Head) => Promise<void> = /** Recovery reads the durable plan. */ head => this.port.applyPublishedState(head),
  ): Promise<Head> {
    let head = observed;
    while (
      head.journalIndexedThrough !== head.recordSequence ||
      head.stateIndexedRevision !== head.revision
    ) {
      const pending = this.pending;
      if (pending) {
        await pending;
        head = await this.port.readHead();
        continue;
      }
      const repair = this.repairStateAfterJournal(head, applyState);
      this.pending = repair;
      try {
        head = await repair;
      } finally {
        if (this.pending === repair) this.pending = undefined;
      }
    }
    return head;
  }

  /** Index exactly the contiguous committed range selected by each observed head. */
  private async repairJournal(observed: Head): Promise<Head> {
    let head = observed;
    while (head.journalIndexedThrough !== head.recordSequence) {
      if (head.journalIndexedThrough > head.recordSequence)
        throw new Error('InventoryOnce journal prefix exceeds the published head.');
      const events = await this.port.readPublishedEvents(head);
      if (events === undefined)
        throw new Error('InventoryOnce journal prefix lost its published repair evidence.');
      let through = head.journalIndexedThrough;
      for (const event of events) {
        if (event.recordSequence <= through) continue;
        if (event.recordSequence !== through + 1)
          throw new Error('InventoryOnce published journal is not contiguous.');
        await this.port.appendJournalEvent(event);
        through = event.recordSequence;
      }
      if (through !== head.recordSequence)
        throw new Error('InventoryOnce journal repair did not reach its published head.');
      await this.port.advanceJournal(head, through);
      // A losing CAS must repair from the winner's evidence, never reuse this head's plan.
      head = await this.port.readHead();
    }
    return head;
  }

  /** Re-read after each CAS and never expose a state cursor until the entire plan has been applied. */
  private async repairStateAfterJournal(observed: Head, applyState: (head: Head) => Promise<void>): Promise<Head> {
    let head = await this.repairJournal(observed);
    while (head.stateIndexedRevision !== head.revision) {
      if (head.stateIndexedRevision > head.revision)
        throw new Error('InventoryOnce state index exceeds its published revision.');
      await applyState(head);
      await this.port.advanceState(head);
      // Another process can advance the head between passes. Its journal must precede its state too.
      head = await this.repairJournal(await this.port.readHead());
    }
    return head;
  }
}
