import { createHash, randomUUID } from "node:crypto";

const SIDECAR_ENDPOINT = "http://127.0.0.1:1106";
const INSURANCE_PREFIX = "worker-insurance";

export type PrivateObjectMetadata = {
  contentType?: string;
  sizeBytes?: number;
};

type PrivateObjectStore = {
  issueUpload(userId: string): Promise<{ objectPath: string; uploadURL: string }>;
  head(userId: string, objectPath: string): Promise<PrivateObjectMetadata | null>;
};

function privateObjectDir() {
  const value = process.env.PRIVATE_OBJECT_DIR;
  if (!value) throw new Error("PRIVATE_OBJECT_DIR is not configured");
  return value.replace(/\/+$/, "");
}

function parseStoragePath(value: string) {
  const parts = value.replace(/^\/+/, "").split("/");
  if (parts.length < 2 || !parts[0] || !parts.slice(1).join("/")) {
    throw new Error("PRIVATE_OBJECT_DIR must include a bucket and directory");
  }
  return { bucketName: parts[0], objectName: parts.slice(1).join("/") };
}

/** A stable hash keeps raw Clerk identifiers out of object names. */
export function insuranceOwnerNamespace(userId: string) {
  return createHash("sha256").update(userId).digest("hex");
}

export function insuranceObjectPrefix(userId: string) {
  return `/objects/${INSURANCE_PREFIX}/${insuranceOwnerNamespace(userId)}/`;
}

function isCanonicalInsuranceObjectPath(userId: string, objectPath: string) {
  const prefix = insuranceObjectPrefix(userId);
  if (!objectPath.startsWith(prefix)) return false;
  const id = objectPath.slice(prefix.length);
  return /^[0-9a-f-]{36}$/i.test(id);
}

async function signedUrl(
  objectPath: string,
  method: "PUT" | "HEAD",
): Promise<string> {
  const { bucketName, objectName } = parseStoragePath(objectPath);
  const response = await fetch(`${SIDECAR_ENDPOINT}/object-storage/signed-object-url`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      bucket_name: bucketName,
      object_name: objectName,
      method,
      expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`Could not sign private object URL (${response.status})`);
  }
  const body = (await response.json()) as { signed_url?: unknown };
  if (typeof body.signed_url !== "string") {
    throw new Error("Object storage sidecar returned an invalid signed URL");
  }
  return body.signed_url;
}

const sidecarStore: PrivateObjectStore = {
  async issueUpload(userId) {
    const canonicalPath = `${insuranceObjectPrefix(userId)}${randomUUID()}`;
    const storagePath = `${privateObjectDir()}/${canonicalPath.slice("/objects/".length)}`;
    return { objectPath: canonicalPath, uploadURL: await signedUrl(storagePath, "PUT") };
  },
  async head(userId, objectPath) {
    if (!isCanonicalInsuranceObjectPath(userId, objectPath)) return null;
    const storagePath = `${privateObjectDir()}/${objectPath.slice("/objects/".length)}`;
    const response = await fetch(await signedUrl(storagePath, "HEAD"), {
      method: "HEAD",
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Could not inspect private object (${response.status})`);
    const contentLength = response.headers.get("content-length");
    const parsedSize = contentLength === null ? null : Number(contentLength);
    return {
      contentType: response.headers.get("content-type")?.split(";", 1)[0],
      sizeBytes: parsedSize !== null && Number.isSafeInteger(parsedSize) && parsedSize >= 0 ? parsedSize : undefined,
    };
  },
};

const memoryObjects = new Map<string, PrivateObjectMetadata>();
const memoryStore: PrivateObjectStore = {
  async issueUpload(userId) {
    const objectPath = `${insuranceObjectPrefix(userId)}${randomUUID()}`;
    return { objectPath, uploadURL: `memory://private-insurance/${objectPath.slice("/objects/".length)}` };
  },
  async head(userId, objectPath) {
    return isCanonicalInsuranceObjectPath(userId, objectPath)
      ? memoryObjects.get(objectPath) ?? null
      : null;
  },
};

function activeStore() {
  return process.env.NODE_ENV === "test" ? memoryStore : sidecarStore;
}

/** Test-only integration hook; deliberately unavailable in non-test runtimes. */
export function seedPrivateInsuranceObjectForTest(
  userId: string,
  objectPath: string,
  metadata: PrivateObjectMetadata,
) {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("The in-memory private object adapter is only available in tests");
  }
  if (!isCanonicalInsuranceObjectPath(userId, objectPath)) {
    throw new Error("Test object path is outside its owner's private namespace");
  }
  memoryObjects.set(objectPath, metadata);
}

export async function requestPrivateInsuranceUpload(userId: string) {
  return activeStore().issueUpload(userId);
}

export async function validatePrivateInsuranceObject(
  userId: string,
  objectPath: string,
  submitted: Required<Pick<PrivateObjectMetadata, "contentType" | "sizeBytes">>,
) {
  if (!isCanonicalInsuranceObjectPath(userId, objectPath)) {
    return { ok: false as const, error: "Document must be a canonical private object owned by this worker" };
  }
  const metadata = await activeStore().head(userId, objectPath);
  if (!metadata) return { ok: false as const, error: "Private insurance document was not uploaded or no longer exists" };
  if (metadata.contentType && metadata.contentType.toLowerCase() !== submitted.contentType.toLowerCase()) {
    return { ok: false as const, error: "Uploaded document content type does not match the submitted metadata" };
  }
  if (metadata.sizeBytes !== undefined && metadata.sizeBytes !== submitted.sizeBytes) {
    return { ok: false as const, error: "Uploaded document size does not match the submitted metadata" };
  }
  return { ok: true as const };
}