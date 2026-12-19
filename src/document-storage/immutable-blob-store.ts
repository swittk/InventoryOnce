import { createHash } from 'node:crypto';
import type {
  InventoryOnceAtomicClassFields,
  InventoryOnceAtomicDocument,
  InventoryOnceImmutableDocumentPort,
} from './document-port.js';

/** Portable row family retaining immutable blob manifests. */
export const INVENTORY_ONCE_BLOB_CLASS = 'blob';
/** Portable row family retaining immutable bounded blob chunks. */
export const INVENTORY_ONCE_CHUNK_CLASS = 'chunk';
/** Raw bytes per chunk, safely below common database string limits after base64. */
const INVENTORY_ONCE_BLOB_CHUNK_BYTES = 180_000;
/** Maximum decoded snapshot size is bounded independently from the size of one database query. */
const INVENTORY_ONCE_MAX_BLOB_CHUNKS = 4096;
/** Each database read stays bounded even after the retained event journal grows. */
const INVENTORY_ONCE_BLOB_READ_PAGE_SIZE = 64;
/** Independent immutable chunk writes may overlap, but never flood the database connection pool. */
const INVENTORY_ONCE_BLOB_WRITE_CONCURRENCY = 8;

/** Exact retained blob manifest column types. */
const blobFields: InventoryOnceAtomicClassFields = {
  namespaceId: 'String', kind: 'String', digest: 'String', byteLength: 'Number',
  chunkCount: 'Number', encoding: 'String',
};

/** Exact retained chunk column types. */
const chunkFields: InventoryOnceAtomicClassFields = {
  namespaceId: 'String', blobId: 'String', chunkIndex: 'Number', data: 'String',
  digest: 'String', byteLength: 'Number',
};

/** Inputs for one namespace-isolated immutable JSON blob store. */
export interface InventoryOnceImmutableBlobStoreInput {
  /** Portable flat document port. */
  readonly documents: InventoryOnceImmutableDocumentPort;
  /** Stable tenant and inventory namespace. */
  readonly namespaceId: string;
}

/** Reference to one immutable JSON blob. */
export interface InventoryOnceImmutableBlobReference {
  /** Deterministic manifest object id. */
  readonly blobId: string;
  /** SHA-256 of the exact UTF-8 JSON bytes. */
  readonly digest: string;
  /** Original byte length before base64 chunking. */
  readonly byteLength: number;
  /** Number of retained chunks. */
  readonly chunkCount: number;
}

/** Create the namespace-isolated immutable chunked JSON store. */
export function createInventoryOnceImmutableBlobStore(
  input: InventoryOnceImmutableBlobStoreInput
): InventoryOnceImmutableBlobStore {
  return new InventoryOnceImmutableBlobStore(input.documents, input.namespaceId);
}

/** Immutable chunked JSON storage shared by plans and published worlds. */
export class InventoryOnceImmutableBlobStore {
  /** Portable document persistence. */
  private readonly documents: InventoryOnceImmutableDocumentPort;
  /** Stable storage namespace. */
  private readonly namespaceId: string;
  /** Share in-flight schema setup and retry it after an observed failure. */
  private ready?: Promise<void>;

  /** Bind one namespace. */
  constructor(documents: InventoryOnceImmutableDocumentPort, namespaceId: string) {
    if (namespaceId.trim().length === 0) {
      throw new Error('InventoryOnce durable namespaceId must not be empty.');
    }
    this.documents = documents;
    this.namespaceId = namespaceId;
  }

  /** Persist a value whose JSON serialization has an object or array root. */
  async put<Value extends object>(
    kind: string,
    value: Value
  ): Promise<InventoryOnceImmutableBlobReference> {
    if (kind.trim().length === 0) {
      throw new Error('InventoryOnce durable blob kind must not be empty.');
    }
    // Serialize once, before the first awaited operation; toJSON can change the root.
    const serialized = JSON.stringify(value);
    if (serialized?.[0] !== '{' && serialized?.[0] !== '[')
      throw new Error('InventoryOnce durable blob requires a JSON object or array.');
    const bytes = Buffer.from(serialized, 'utf8');
    const digest = sha256(bytes);
    const blobId = this.blobAddress(kind, digest);
    await this.ensureReady();
    const chunks: Buffer[] = [];
    if (bytes.length === 0) chunks.push(Buffer.alloc(0));
    for (let offset = 0; offset < bytes.length; offset += INVENTORY_ONCE_BLOB_CHUNK_BYTES)
      chunks.push(
        bytes.subarray(offset, Math.min(bytes.length, offset + INVENTORY_ONCE_BLOB_CHUNK_BYTES))
      );
    if (chunks.length > INVENTORY_ONCE_MAX_BLOB_CHUNKS) {
      throw new Error(
        `InventoryOnce ${kind} blob needs ${chunks.length} chunks; maximum is ${INVENTORY_ONCE_MAX_BLOB_CHUNKS}.`
      );
    }
    for (let offset = 0; offset < chunks.length; offset += INVENTORY_ONCE_BLOB_WRITE_CONCURRENCY) {
      const pending: Promise<void>[] = [];
      const through = Math.min(chunks.length, offset + INVENTORY_ONCE_BLOB_WRITE_CONCURRENCY);
      for (let index = offset; index < through; index += 1)
        pending.push(this.putChunk(blobId, index, chunks[index]!));
      // A caller may retry immediately after rejection; finish this batch before releasing it.
      try {
        await Promise.all(pending);
      } catch (error) {
        await Promise.allSettled(pending);
        throw error;
      }
    }
    const manifest: InventoryOnceAtomicDocument = {
      namespaceId: this.namespaceId,
      kind,
      digest,
      byteLength: bytes.length,
      chunkCount: chunks.length,
      encoding: 'json-utf8-base64-v1',
    };
    const result = await this.documents.create(INVENTORY_ONCE_BLOB_CLASS, blobId, manifest);
    if (result === 'existing') {
      assertDocumentEquals(
        await this.requireDocument(INVENTORY_ONCE_BLOB_CLASS, blobId),
        manifest,
        `InventoryOnce blob manifest ${blobId}`
      );
    }
    return {
      blobId,
      digest,
      byteLength: bytes.length,
      chunkCount: chunks.length,
    };
  }

  /** Encode the selected namespace, kind and content identity in one unambiguous tuple. */
  private blobAddress(kind: string, digest: string): string {
    return durableObjectId(JSON.stringify(['inventoryonce:blob:v2', this.namespaceId, kind, digest]));
  }

  /** Encode the exact selected manifest and its ordered chunk index. */
  private chunkAddress(blobId: string, index: number): string {
    return durableObjectId(JSON.stringify(['inventoryonce:chunk:v2', this.namespaceId, blobId, index]));
  }

  /** Load and verify one immutable JSON blob. */
  async get<Value extends object>(blobId: string, expectedKind: string): Promise<Value> {
    await this.ensureReady();
    const manifest = await this.requireDocument(INVENTORY_ONCE_BLOB_CLASS, blobId);
    assertStringField(manifest, 'namespaceId', this.namespaceId);
    assertStringField(manifest, 'kind', expectedKind);
    assertStringField(manifest, 'encoding', 'json-utf8-base64-v1');
    const digest = requireString(manifest, 'digest');
    if (blobId !== this.blobAddress(expectedKind, digest)) {
      throw new Error(`InventoryOnce blob ${blobId} does not match its content address.`);
    }
    const byteLength = requireNonNegativeInteger(manifest, 'byteLength');
    const chunkCount = requireNonNegativeInteger(manifest, 'chunkCount');
    if (chunkCount === 0)
      throw new Error("InventoryOnce durable field 'chunkCount' must be positive.");
    if (chunkCount > INVENTORY_ONCE_MAX_BLOB_CHUNKS) {
      throw new Error(
        `InventoryOnce blob ${blobId} exceeds the ${INVENTORY_ONCE_MAX_BLOB_CHUNKS}-chunk read bound.`
      );
    }
    if (chunkCount !== Math.max(1, Math.ceil(byteLength / INVENTORY_ONCE_BLOB_CHUNK_BYTES))) {
      throw new Error('InventoryOnce blob manifest byte length and chunk count disagree.');
    }
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < chunkCount; offset += INVENTORY_ONCE_BLOB_READ_PAGE_SIZE) {
      const length = Math.min(INVENTORY_ONCE_BLOB_READ_PAGE_SIZE, chunkCount - offset);
      const chunkIds: string[] = [];
      for (let index = 0; index < length; index += 1)
        chunkIds.push(this.chunkAddress(blobId, offset + index));
      const chunkRows = await this.documents.readMany(INVENTORY_ONCE_CHUNK_CLASS, chunkIds);
      for (let pageIndex = 0; pageIndex < length; pageIndex += 1) {
        const index = offset + pageIndex;
        const chunkId = chunkIds[pageIndex]!;
        const row = chunkRows[pageIndex];
        if (row === undefined)
          throw new Error(`InventoryOnce durable chunk ${chunkId} is missing.`);
        assertStringField(row, 'namespaceId', this.namespaceId);
        assertStringField(row, 'blobId', blobId);
        assertNumberField(row, 'chunkIndex', index);
        const expectedBytes = Math.min(
          INVENTORY_ONCE_BLOB_CHUNK_BYTES,
          byteLength - index * INVENTORY_ONCE_BLOB_CHUNK_BYTES
        );
        assertNumberField(row, 'byteLength', expectedBytes);
        const encoded = requireString(row, 'data');
        if (encoded.length !== 4 * Math.ceil(expectedBytes / 3))
          throw new Error('InventoryOnce durable chunk encoding exceeds its declared byte length.');
        const chunk = Buffer.from(encoded, 'base64');
        assertNumberField(row, 'byteLength', chunk.length);
        assertStringField(row, 'digest', sha256(chunk));
        chunks.push(chunk);
      }
    }
    const bytes = Buffer.concat(
      chunks.map(
        /** Copy away the Buffer generic mismatch while retaining the exact bytes. */
        (chunk) => Uint8Array.from(chunk)
      )
    );
    if (bytes.length !== byteLength) {
      throw new Error(
        `InventoryOnce blob ${blobId} byte length ${bytes.length} differs from ${byteLength}.`
      );
    }
    if (sha256(bytes) !== digest) {
      throw new Error(`InventoryOnce blob ${blobId} digest mismatch.`);
    }
    // These verified bytes were written by the object/array producer above.
    // The requested shape within that root remains owned by its typed caller.
    return JSON.parse(bytes.toString('utf8')) as Value;
  }

  /** Start storage setup only when an operation will await it. */
  private ensureReady(): Promise<void> {
    return this.ready ??= this.ensureSchema().catch(/** Release failed setup so the next operation can retry it. */ error => {
      delete this.ready;
      throw error;
    });
  }

  /** Ensure manifest and chunk schemas. */
  private async ensureSchema(): Promise<void> {
    await this.documents.ensureClass(INVENTORY_ONCE_BLOB_CLASS, blobFields);
    await this.documents.ensureClass(INVENTORY_ONCE_CHUNK_CLASS, chunkFields);
  }

  /** Persist and verify one deterministic immutable chunk. */
  private async putChunk(blobId: string, index: number, bytes: Buffer): Promise<void> {
    const objectId = this.chunkAddress(blobId, index);
    const document: InventoryOnceAtomicDocument = {
      namespaceId: this.namespaceId,
      blobId,
      chunkIndex: index,
      data: bytes.toString('base64'),
      digest: sha256(bytes),
      byteLength: bytes.length,
    };
    const result = await this.documents.create(INVENTORY_ONCE_CHUNK_CLASS, objectId, document);
    if (result === 'existing') {
      assertDocumentEquals(
        await this.requireDocument(INVENTORY_ONCE_CHUNK_CLASS, objectId),
        document,
        `InventoryOnce blob chunk ${objectId}`
      );
    }
  }

  /** Load one required internal document. */
  private async requireDocument(
    className: string,
    objectId: string
  ): Promise<InventoryOnceAtomicDocument> {
    const document = await this.documents.read(className, objectId);
    if (document === undefined) {
      throw new Error(`InventoryOnce durable document ${className}/${objectId} is missing.`);
    }
    return document;
  }
}

/** Stable SHA-256 hex digest. */
export function inventoryOnceDurableDigest(value: string | Buffer): string {
  return sha256(value);
}

/** Parse-safe deterministic custom object id. */
export function inventoryOnceDurableObjectId(value: string): string {
  return durableObjectId(value);
}

/** Stable SHA-256 hex helper. */
function sha256(value: string | Buffer): string {
  const hash = createHash('sha256');
  if (typeof value === 'string') hash.update(value);
  else hash.update(Uint8Array.from(value));
  return hash.digest('hex');
}

/** Return a conservative 40-character alphanumeric Parse object id. */
function durableObjectId(value: string): string {
  return sha256(value).slice(0, 40);
}

/** Verify every immutable expected field against an existing document. */
function assertDocumentEquals(
  actual: InventoryOnceAtomicDocument,
  expected: InventoryOnceAtomicDocument,
  label: string
): void {
  for (const [key, value] of Object.entries(expected)) {
    if (actual[key] !== value) {
      throw new Error(`${label} changed immutable field '${key}'.`);
    }
  }
}

/** Read one required string field. */
function requireString(document: InventoryOnceAtomicDocument, field: string): string {
  const value = document[field];
  if (typeof value !== 'string') {
    throw new Error(`InventoryOnce durable field '${field}' must be a string.`);
  }
  return value;
}

/** Read one non-negative safe integer field. */
function requireNonNegativeInteger(document: InventoryOnceAtomicDocument, field: string): number {
  const value = document[field];
  if (!Number.isSafeInteger(value) || typeof value !== 'number' || value < 0) {
    throw new Error(`InventoryOnce durable field '${field}' must be a non-negative safe integer.`);
  }
  return value;
}

/** Verify one exact string field. */
function assertStringField(
  document: InventoryOnceAtomicDocument,
  field: string,
  expected: string
): void {
  if (document[field] !== expected) {
    throw new Error(`InventoryOnce durable field '${field}' differs from '${expected}'.`);
  }
}

/** Verify one exact number field. */
function assertNumberField(
  document: InventoryOnceAtomicDocument,
  field: string,
  expected: number
): void {
  if (document[field] !== expected) {
    throw new Error(`InventoryOnce durable field '${field}' differs from ${expected}.`);
  }
}
