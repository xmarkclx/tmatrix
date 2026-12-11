import type { WorkerObservation } from "../local-worker-state.js";
import type { SteeringEvent } from "../types.js";

interface LocalMessage { id: string; message: string }
interface LocalMailbox {
  takeLocal(): LocalMessage | undefined;
  returnLocal(message: LocalMessage): void;
  hasLocal(): boolean;
  subscribe(listener: () => void): () => void;
}

/** A failure before any runtime send was attempted. */
export class NotSentError extends Error {}

/** Serial delivery alongside the event stream, including quiet tools/sleeps. */
export class LiveSteering {
  private active = false;
  private pending: Promise<void> | undefined;
  private readonly received = new Set<string>();
  private readonly unsubscribe: () => void;
  private attemptedRevision = -1;

  constructor(private readonly options: {
    mailbox: LocalMailbox;
    deliver: (message: string) => Promise<boolean>;
    observe: (event: WorkerObservation) => Promise<void>;
    remote?: {
      next: (attemptedRevision: number) => SteeringEvent | undefined;
      deliver: (event: SteeringEvent) => Promise<boolean | undefined>;
    };
  }) {
    this.unsubscribe = options.mailbox.subscribe(() => this.pump());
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
      if (this.active && (this.options.mailbox.hasLocal() || this.options.remote?.next(this.attemptedRevision))) this.pump();
    });
  }

  private async deliverQueued(): Promise<void> {
    while (this.active) {
      const local = this.options.mailbox.takeLocal();
      if (!local) {
        const remote = this.options.remote;
        const event = remote?.next(this.attemptedRevision);
        if (!remote || !event) return;
        // Keep the revision available for a follow-up turn without retrying it live.
        this.attemptedRevision = event.input_revision;
        try {
          if (await remote.deliver(event) === false) this.end();
        } catch {
          this.end();
          // Delivery is unconfirmed. The newest queued revision can still start a follow-up turn.
        }
        continue;
      }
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
