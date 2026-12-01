import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getLeadPhotoExtension,
  getLeadPhotoUploadErrorCode,
  getLeadPhotoUploadErrorMessage,
  LeadPhotoUploadError,
  MAX_LEAD_PHOTO_SIZE_BYTES,
  prepareLeadPhotoForUpload,
} from "../src/lib/photo-upload.ts";

const IMAGE_SIGNATURES = {
  "image/jpeg": [0xff, 0xd8, 0xff],
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  "image/webp": [0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50],
};

function mockImageFile({ name = "vehicle.jpg", type = "image/jpeg", size = 1024 } = {}) {
  const signature = IMAGE_SIGNATURES[type] ?? [];
  return {
    name,
    type,
    size,
    lastModified: 1,
    slice(start = 0, end = 12) {
      return new Blob([new Uint8Array(signature.slice(start, end))]);
    },
  };
}

function restoreGlobal(t, key) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
  t.after(() => {
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      delete globalThis[key];
    }
  });
}

test("rejects files over 50 MiB before starting compression", async (t) => {
  restoreGlobal(t, "createImageBitmap");
  let compressionStarted = false;
  globalThis.createImageBitmap = async () => {
    compressionStarted = true;
    throw new Error("should not be called");
  };

  await assert.rejects(
    prepareLeadPhotoForUpload(mockImageFile({ size: MAX_LEAD_PHOTO_SIZE_BYTES + 1 })),
    (error) => {
      assert.equal(error.code, "file_too_large");
      assert.match(getLeadPhotoUploadErrorMessage(error), /50 MiB/);
      return true;
    },
  );
  assert.equal(compressionStarted, false);
});

test("accepts a file exactly at the 50 MiB boundary", async (t) => {
  restoreGlobal(t, "createImageBitmap");
  globalThis.createImageBitmap = async () => {
    throw new Error("compression fallback");
  };

  const boundaryImage = mockImageFile({
    size: MAX_LEAD_PHOTO_SIZE_BYTES,
  });
  assert.equal(await prepareLeadPhotoForUpload(boundaryImage), boundaryImage);
});

test("does not recompress small files", async (t) => {
  restoreGlobal(t, "createImageBitmap");
  globalThis.createImageBitmap = async () => {
    throw new Error("small images should not be decoded");
  };

  const smallImage = mockImageFile({ size: 1024 });
  assert.equal(await prepareLeadPhotoForUpload(smallImage), smallImage);
});

test("accepts only JPEG, PNG, and WebP with MIME-based extensions", async () => {
  assert.equal(getLeadPhotoExtension({ type: "image/jpeg" }), "jpg");
  assert.equal(getLeadPhotoExtension({ type: "image/png" }), "png");
  assert.equal(getLeadPhotoExtension({ type: "image/webp" }), "webp");
  assert.equal(getLeadPhotoExtension({ type: "image/jpeg", name: "vehicle.heic" }), "jpg");

  for (const [name, type] of [
    ["vehicle.heic", "image/heic"],
    ["vehicle.heif", "image/heif"],
    ["vehicle.gif", "image/gif"],
    ["notes.txt", "text/plain"],
  ]) {
    await assert.rejects(prepareLeadPhotoForUpload(mockImageFile({ name, type })), (error) => {
      assert.equal(error.code, "unsupported_format");
      assert.match(getLeadPhotoUploadErrorMessage(error), /JPEG, PNG, or WebP/);
      return true;
    });
  }
});

test("rejects a MIME type that does not match the file signature", async () => {
  const mislabeledImage = mockImageFile({
    name: "vehicle.jpg",
    type: "image/jpeg",
  });
  mislabeledImage.slice = () => new Blob([new Uint8Array(IMAGE_SIGNATURES["image/png"])]);

  await assert.rejects(
    prepareLeadPhotoForUpload(mislabeledImage),
    (error) => error.code === "unsupported_format",
  );
});

test("compresses large JPEGs while retaining dimensions, MIME, and extension", async (t) => {
  restoreGlobal(t, "createImageBitmap");
  restoreGlobal(t, "document");

  let dimensions;
  let quality;
  globalThis.createImageBitmap = async () => ({
    width: 4000,
    height: 3000,
    close() {},
  });
  globalThis.document = {
    createElement() {
      return {
        width: 0,
        height: 0,
        getContext() {
          return { drawImage() {} };
        },
        toBlob(callback, mimeType, requestedQuality) {
          dimensions = [this.width, this.height];
          quality = requestedQuality;
          callback(
            new Blob([new Uint8Array([...IMAGE_SIGNATURES[mimeType], ...new Array(128).fill(0)])], {
              type: mimeType,
            }),
          );
        },
      };
    },
  };

  const original = new File(
    [
      new Uint8Array([
        ...IMAGE_SIGNATURES["image/jpeg"],
        ...new Array(3 * 1024 * 1024 - 3).fill(0),
      ]),
    ],
    "vehicle.JPEG",
    { type: "image/jpeg", lastModified: 1 },
  );
  const compressed = await prepareLeadPhotoForUpload(original);

  assert.notEqual(compressed, original);
  assert.equal(compressed.type, original.type);
  assert.equal(compressed.name, original.name);
  assert.deepEqual(dimensions, [2560, 1920]);
  assert.equal(quality, 0.86);
  assert.equal(getLeadPhotoExtension(compressed), "jpg");
});

test("preserves PNG alpha when re-encoding", async (t) => {
  restoreGlobal(t, "createImageBitmap");
  restoreGlobal(t, "document");

  let alpha;
  globalThis.createImageBitmap = async () => ({
    width: 4000,
    height: 3000,
    close() {},
  });
  globalThis.document = {
    createElement() {
      return {
        width: 0,
        height: 0,
        getContext(_contextType, options) {
          alpha = options.alpha;
          return { drawImage() {} };
        },
        toBlob(callback, mimeType) {
          callback(
            new Blob([new Uint8Array([...IMAGE_SIGNATURES[mimeType], ...new Array(64).fill(0)])], {
              type: mimeType,
            }),
          );
        },
      };
    },
  };

  const original = new File(
    [new Uint8Array([...IMAGE_SIGNATURES["image/png"], ...new Array(3 * 1024 * 1024 - 8).fill(0)])],
    "vehicle.png",
    { type: "image/png", lastModified: 1 },
  );
  const compressed = await prepareLeadPhotoForUpload(original);

  assert.notEqual(compressed, original);
  assert.equal(alpha, true);
  assert.equal(compressed.type, "image/png");
  assert.equal(getLeadPhotoExtension(compressed), "png");
});

test("falls back to the original image if compression fails", async (t) => {
  restoreGlobal(t, "createImageBitmap");
  restoreGlobal(t, "document");
  globalThis.createImageBitmap = async () => ({
    width: 4000,
    height: 3000,
    close() {},
  });
  globalThis.document = {
    createElement() {
      throw new Error("canvas unavailable");
    },
  };

  const original = mockImageFile({ size: 3 * 1024 * 1024 });
  assert.equal(await prepareLeadPhotoForUpload(original), original);
});

test("maps storage size and format errors to safe customer messages", () => {
  assert.equal(
    getLeadPhotoUploadErrorCode({
      statusCode: "413",
      message: "Payload too large",
    }),
    "file_too_large",
  );
  assert.equal(
    getLeadPhotoUploadErrorCode({
      statusCode: "415",
      message: "Mime type not supported",
    }),
    "unsupported_format",
  );

  const failure = new LeadPhotoUploadError("upload_failed", new Error("sensitive provider detail"));
  assert.doesNotMatch(getLeadPhotoUploadErrorMessage(failure), /sensitive provider detail/);
});
