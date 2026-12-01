export const MAX_LEAD_PHOTO_SIZE_BYTES = 50 * 1024 * 1024;

const COMPRESSION_THRESHOLD_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 2560;
const JPEG_QUALITY = 0.86;

type SupportedLeadPhotoMimeType = "image/jpeg" | "image/png" | "image/webp";

const EXTENSION_BY_IMAGE_TYPE: Record<SupportedLeadPhotoMimeType, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

function isSupportedLeadPhotoMimeType(mimeType: string): mimeType is SupportedLeadPhotoMimeType {
  return Object.hasOwn(EXTENSION_BY_IMAGE_TYPE, mimeType);
}

export type LeadPhotoUploadErrorCode = "file_too_large" | "unsupported_format" | "upload_failed";

export class LeadPhotoUploadError extends Error {
  readonly code: LeadPhotoUploadErrorCode;
  readonly originalError?: unknown;

  constructor(code: LeadPhotoUploadErrorCode, originalError?: unknown) {
    super(code);
    this.name = "LeadPhotoUploadError";
    this.code = code;
    this.originalError = originalError;
  }
}

export function getLeadPhotoUploadErrorMessage(error: unknown): string {
  if (!(error instanceof LeadPhotoUploadError)) {
    return "We couldn't upload this photo. Please try again, or continue without photos.";
  }

  switch (error.code) {
    case "file_too_large":
      return error.originalError
        ? "This photo exceeds the upload size limit. Please choose a smaller image."
        : "Photos must be 50 MiB or smaller. Please choose a smaller image.";
    case "unsupported_format":
      return "HEIC/HEIF and other formats aren't supported. Please upload a JPEG, PNG, or WebP image.";
    case "upload_failed":
      return "We couldn't upload this photo. Please try again, or continue without photos.";
  }
}

export function getLeadPhotoExtension(file: Pick<File, "type">): string {
  const mimeType = file.type.toLowerCase();
  if (!isSupportedLeadPhotoMimeType(mimeType)) {
    throw new LeadPhotoUploadError("unsupported_format");
  }
  return EXTENSION_BY_IMAGE_TYPE[mimeType];
}

export function getLeadPhotoUploadErrorCode(error: unknown): LeadPhotoUploadErrorCode {
  const details =
    typeof error === "object" && error !== null
      ? (error as {
          message?: unknown;
          error?: unknown;
          status?: unknown;
          statusCode?: unknown;
        })
      : {};
  const status = String(details.statusCode ?? details.status ?? "");
  const message = String(details.message ?? details.error ?? "").toLowerCase();

  if (
    status === "413" ||
    /payload too large|file.{0,30}too large|exceed(?:ed|s)? .{0,40}(?:size|limit)|(?:size|limit).{0,40}exceed/i.test(
      message,
    )
  ) {
    return "file_too_large";
  }

  if (
    status === "415" ||
    /mime type|content-type|unsupported.{0,30}(?:format|mime|image)|invalid.{0,20}mime/i.test(
      message,
    )
  ) {
    return "unsupported_format";
  }

  return "upload_failed";
}

function logCompressionFallback(error: unknown): void {
  if (import.meta.env?.DEV) {
    console.warn("Lead photo compression failed; using the original image.", error);
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error("The browser could not encode the image."));
        }
      },
      mimeType,
      JPEG_QUALITY,
    );
  });
}

async function hasExpectedImageSignature(
  file: Blob,
  mimeType: SupportedLeadPhotoMimeType,
): Promise<boolean> {
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());

  if (mimeType === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }

  if (mimeType === "image/png") {
    return (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }

  return (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  );
}

async function compressImage(file: File, mimeType: SupportedLeadPhotoMimeType): Promise<File> {
  let bitmap: ImageBitmap | undefined;

  try {
    bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;

    const context = canvas.getContext("2d", {
      alpha: mimeType === "image/png",
    });
    if (!context) {
      throw new Error("The browser could not prepare the image for compression.");
    }

    context.drawImage(bitmap, 0, 0, width, height);
    const blob = await canvasToBlob(canvas, mimeType);

    if (blob.type.toLowerCase() !== mimeType) {
      throw new Error("The browser changed the image format during compression.");
    }
    if (!(await hasExpectedImageSignature(blob, mimeType))) {
      throw new Error("The browser produced an invalid image encoding.");
    }

    if (blob.size >= file.size || blob.size > MAX_LEAD_PHOTO_SIZE_BYTES) {
      return file;
    }

    return new File([blob], file.name, {
      type: mimeType,
      lastModified: file.lastModified,
    });
  } catch (error) {
    logCompressionFallback(error);
    return file;
  } finally {
    bitmap?.close();
  }
}

export async function prepareLeadPhotoForUpload(file: File): Promise<File> {
  const mimeType = file.type.toLowerCase();
  if (!isSupportedLeadPhotoMimeType(mimeType)) {
    throw new LeadPhotoUploadError("unsupported_format");
  }

  if (file.size > MAX_LEAD_PHOTO_SIZE_BYTES) {
    throw new LeadPhotoUploadError("file_too_large");
  }

  if (!(await hasExpectedImageSignature(file, mimeType))) {
    throw new LeadPhotoUploadError("unsupported_format");
  }

  if (file.size <= COMPRESSION_THRESHOLD_BYTES) {
    return file;
  }

  return compressImage(file, mimeType);
}
