import type { Logger } from "pino";
import type { TicketApi } from "./api-client.js";
import { toError } from "./errors.js";
import { readUploadImage, type ReadUploadImageResult } from "./helpers/read-upload-image.js";
import { redactSecrets } from "./helpers/redact-secrets.js";
import type { Ticket } from "./types.js";

export const MAX_IMAGE_UPLOADS_PER_RUN = 20;

export type ImageUploadResult =
  | { status: "uploaded"; url: string }
  | { status: "rejected"; reason: "limit" | "closed" | Extract<ReadUploadImageResult, { ok: false }>["reason"]; message: string }
  | { status: "failed"; message: string };

export class ImageUploader {
  private readonly controller = new AbortController();
  private occupiedSlots = 0;

  constructor(private readonly options: {
    api: Pick<TicketApi, "uploadImage">;
    ticket: Ticket;
    logger: Logger;
    /** Folders the agent may upload from: the run's working directory and its artifact directory. */
    roots: readonly string[];
    signal?: AbortSignal;
  }) {
    options.signal?.addEventListener("abort", this.close, { once: true });
    if (options.signal?.aborted) this.close();
  }

  close = (): void => {
    this.options.signal?.removeEventListener("abort", this.close);
    this.controller.abort();
  };

  async upload(path: string): Promise<ImageUploadResult> {
    const { ticket, api, logger, roots } = this.options;
    const { signal } = this.controller;
    if (signal.aborted) return this.reject("closed", "Image uploads are closed for this run.");
    if (this.occupiedSlots >= MAX_IMAGE_UPLOADS_PER_RUN) {
      return this.reject("limit", `This run has reached its limit of ${MAX_IMAGE_UPLOADS_PER_RUN} image uploads.`);
    }

    this.occupiedSlots += 1;
    let uploaded = false;
    try {
      const result = await readUploadImage(path, { roots });
      if (signal.aborted) return this.reject("closed", "Image uploads are closed for this run.");
      if (!result.ok) return this.reject(result.reason, result.message);
      if (!api.uploadImage) throw new Error("Image uploads are unavailable.");

      const url = await api.uploadImage(ticket, result.image, signal);
      uploaded = true;
      logger.info({ event: "image.upload_completed", ticket_id: ticket.ticket_id }, "Image uploaded");
      return { status: "uploaded", url };
    } catch (cause) {
      logger.warn({ event: "image.upload_failed", ticket_id: ticket.ticket_id }, "Image upload failed");
      return { status: "failed", message: redactSecrets(toError(cause).message) };
    } finally {
      if (!uploaded) this.occupiedSlots -= 1;
    }
  }

  private reject(reason: Extract<ImageUploadResult, { status: "rejected" }>["reason"], message: string): ImageUploadResult {
    const { ticket, logger } = this.options;
    logger.info({ event: "image.upload_rejected", ticket_id: ticket.ticket_id, reason }, "Image upload rejected");
    return { status: "rejected", reason, message };
  }
}
