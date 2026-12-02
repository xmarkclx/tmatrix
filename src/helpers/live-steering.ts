import type { WorkerObservation } from "../local-worker-state.js";
import { isSteeringComment, steeringCommentLabel, type SteeringEvent } from "../types.js";

interface LocalMessage { id: string; message: string }
interface LocalMailbox {
  takeLocal(): LocalMessage | undefined;
  returnLocal(message: LocalMessage): void;
  hasLocal(): boolean;
  subscribeLocal(listener: () => void): () => void;
  takeRevision?(): SteeringEvent | undefined;
  returnRevision?(event: SteeringEvent): boolean;
  hasRevision?(): boolean;
  revisionDelivered?(event: SteeringEvent): void;
}

/** A failure before any runtime send was attempted. */
export class NotSentError extends Error {}

/** Serial delivery alongside the event stream, including quiet tools/sleeps.
 * Only an explicit rejection may go back to the queue; ambiguous failures must
 * never replay input that the runtime might already have received. */
export class LiveSteering {
  private active = false;
  private pending: Promise<void> | undefined;
  private readonly received = new Set<string>();
  private readonly unsubscribe: () => void;

  constructor(private readonly options: {
    mailbox: LocalMailbox;
    deliver: (message: string) => Promise<boolean>;
    /** Sends a Tzu Do task update into the running turn instead of waiting for it to end. */
    deliverRevision?: (event: SteeringEvent) => Promise<boolean>;
    observe: (event: WorkerObservation) => Promise<void>;
  }) {
    this.unsubscribe = options.mailbox.subscribeLocal(() => this.pump());
  }

  start(): void { this.active = true; this.pump(); }
  end(): void { this.active = false; }

  async responseObserved(): Promise<void> {
    // An acknowledgement arriving while we report this response belongs to a
    // later response, not to the one we are currently observing.
    for (const id of [...this.received]) {
      this.received.delete(id);
      await this.options.observe({ kind: "steering.response_observed", text: "A response was observed after the local message", steering_id: id });
    }
  }

  async close(): Promise<void> {
    this.end();
    this.unsubscribe();
    await this.pending;
  }

  private pump(): void {
    if (!this.active || this.pending) return;
    this.pending = this.deliverQueued().finally(() => {
      this.pending = undefined;
      if (this.active && (this.options.mailbox.hasLocal() || this.hasRevision())) this.pump();
    });
  }

  private hasRevision(): boolean {
    return !!this.options.deliverRevision && !!this.options.mailbox.hasRevision?.();
  }

  /**
   * Returns false when the runtime rejected the update; it then waits in the
   * mailbox for the next turn. An ambiguous failure is not resent here.
   */
  private async deliverRevision(event: SteeringEvent): Promise<boolean> {
    const { mailbox } = this.options;
    const revision = { input_revision: event.input_revision };
    const comment = isSteeringComment(event);
    const kind = comment ? "comment" : "revision";
    const label = comment ? steeringCommentLabel(event) : `Task update (revision ${event.input_revision})`;
    const defer = async (preparationFailed: boolean): Promise<false> => {
      const returned = mailbox.returnRevision?.(event);
      this.end();
      const detail = comment && returned === false ? "is included in the newer task update"
        : preparationFailed ? "could not be prepared now; it will be sent after the current turn"
          : "will be sent after the current turn";
      await this.options.observe({ kind: `${kind}.deferred`, text: `${label} ${detail}`, ...revision });
      return false;
    };
    try {
      if (!await this.options.deliverRevision!(event)) return defer(false);
      mailbox.revisionDelivered?.(event);
      await this.options.observe({ kind: `${kind}.delivered`, text: `${label} sent to the running conversation`, ...revision });
    } catch (cause) {
      if (cause instanceof NotSentError) return defer(true);
      const input = comment ? label : "task update";
      await this.options.observe({ kind: `${kind}.failed`, text: `Could not confirm ${input} delivery. It will not be resent automatically because the runtime may have received it.`, ...revision });
    }
    return true;
  }

  private async deliverQueued(): Promise<void> {
    while (this.active) {
      const revision = this.options.deliverRevision ? this.options.mailbox.takeRevision?.() : undefined;
      if (revision) {
        if (!await this.deliverRevision(revision)) return;
        continue;
      }
      const local = this.options.mailbox.takeLocal();
      if (!local) return;
      try {
        if (!await this.options.deliver(local.message)) {
          this.options.mailbox.returnLocal(local);
          this.end();
          await this.options.observe({ kind: "steering.deferred", text: "The worker already replied, so this message will start its next turn once the current run finishes.", steering_id: local.id });
          return;
        }
        this.received.add(local.id);
        await this.options.observe({ kind: "steering.runtime_received", text: "Runtime accepted the local message in the active turn. Waiting for a visible response.", steering_id: local.id });
      } catch (cause) {
        const text = cause instanceof NotSentError
          ? "Message was not sent because input preparation failed."
          : "Could not confirm message delivery. It will not be resent automatically because the runtime may have received it.";
        await this.options.observe({ kind: "steering.failed", text, steering_id: local.id });
      }
    }
  }
}
