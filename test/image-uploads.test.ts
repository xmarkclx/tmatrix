import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TicketApi } from "../src/api-client.js";
import { ImageUploader } from "../src/image-uploads.js";
import { nullLogger } from "../src/logger.js";
import { GIF } from "./fixtures/images.js";
import { deferred, makeTicket } from "./helpers.js";

const url = "https://cdn.example/media/image.gif";
const ticket = makeTicket();
ticket.endpoints.image_upload = "POST https://tasks.example.test/v2/media/upload";

describe("ImageUploader", () => {
  let directory: string;
  let path: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "tmatrix-image-uploads-"));
    path = join(directory, "image.gif");
    await writeFile(path, GIF);
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  function uploader(uploadImage: NonNullable<TicketApi["uploadImage"]>, signal?: AbortSignal) {
    return new ImageUploader({ api: { uploadImage }, ticket, logger: nullLogger(), roots: [directory], ...(signal ? { signal } : {}) });
  }

  it("reserves 20 slots before reading and keeps successful uploads against the limit", async () => {
    const pending = deferred<string>();
    const uploadImage = vi.fn(() => pending.promise);
    const images = uploader(uploadImage);
    const uploads = Array.from({ length: 20 }, () => images.upload(path));
    expect(await images.upload(path)).toMatchObject({ status: "rejected", reason: "limit" });
    pending.resolve(url);
    expect(await Promise.all(uploads)).toEqual(Array.from({ length: 20 }, () => ({ status: "uploaded", url })));
    expect(uploadImage).toHaveBeenCalledTimes(20);
    expect(await images.upload(path)).toMatchObject({ status: "rejected", reason: "limit" });
    images.close();
  });

  it("releases rejected and failed slots and redacts secrets from failed receipts", async () => {
    const uploadImage = vi.fn<NonNullable<TicketApi["uploadImage"]>>()
      .mockRejectedValueOnce(new Error("server said Bearer tzu_live_fixture_secret"))
      .mockResolvedValue(url);
    const images = uploader(uploadImage);
    expect(await images.upload("relative.gif")).toMatchObject({ status: "rejected", reason: "invalid_path" });
    expect(await images.upload(path)).toEqual({ status: "failed", message: "server said Bearer [redacted]" });
    const uploads = await Promise.all(Array.from({ length: 20 }, () => images.upload(path)));
    expect(uploads).toEqual(Array.from({ length: 20 }, () => ({ status: "uploaded", url })));
    expect(uploadImage).toHaveBeenCalledTimes(21);
    expect(uploadImage).toHaveBeenLastCalledWith(ticket, {
      bytes: new Uint8Array(GIF), filename: "image.gif", contentType: "image/gif"
    }, expect.any(AbortSignal));
    images.close();
  });

  it("rejects a path outside the roots without uploading it", async () => {
    const uploadImage = vi.fn<NonNullable<TicketApi["uploadImage"]>>();
    const images = uploader(uploadImage);
    expect(await images.upload("/etc/hostname")).toEqual({
      status: "rejected",
      reason: "outside_roots",
      message: `Only images inside these folders can be uploaded: ${directory}. Copy the image into one of them first.`
    });
    expect(uploadImage).not.toHaveBeenCalled();
    images.close();
  });

  it.each(["close", "abort"])("aborts the request and refuses new uploads on %s", async action => {
    const caller = new AbortController();
    const started = deferred<void>();
    const uploadImage = vi.fn<NonNullable<TicketApi["uploadImage"]>>((_ticket, _image, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("Upload aborted")), { once: true });
      started.resolve();
    }));
    const images = uploader(uploadImage, caller.signal);
    const upload = images.upload(path);
    await started.promise;
    if (action === "close") images.close();
    else caller.abort();
    expect(await upload).toEqual({ status: "failed", message: "Upload aborted" });
    expect(await images.upload(path)).toMatchObject({ status: "rejected", reason: "closed" });
    expect(uploadImage).toHaveBeenCalledOnce();
  });
});
