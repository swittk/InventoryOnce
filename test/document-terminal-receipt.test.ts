import { expect, it } from 'vitest';
import {
  InventoryOnceFenceKind,
  InventoryOnceHistoryKind,
  InventoryOncePublicationDocuments,
  type InventoryOnceAtomicDocument,
  type InventoryOnceDocumentTerminalHead,
  type InventoryOncePublicationDocumentPort,
} from '../src/document-storage-api.js';

/** An already published operation whose receipt is not yet compacted. */
const terminalHead: InventoryOnceDocumentTerminalHead = {
  namespaceId: 'clinic-a', revision: 2, worldBlobId: 'world', worldRoot: 'root',
  fenceKind: InventoryOnceFenceKind.Operation, fenceId: 'receive-1', fenceIntent: 'intent-1',
  fencePlanBlobId: 'plan', worldWritten: true, worldPublished: true, abortClaimed: false,
  targetWorldBlobId: 'world', targetStateBlobId: 'state', targetWorldRoot: 'root',
};

/** Capture persisted order and keep exact immutable documents across adapter instances. */
function fixture() {
  const rows = new Map<string, InventoryOnceAtomicDocument>();
  const calls: string[] = [];
  const port: InventoryOncePublicationDocumentPort = {
    ensureClass: async () => {},
    read: async (_family, id) => rows.get(id),
    readMany: async (_family, ids) => ids.map(id => rows.get(id)),
    create: async (_family, id, document) => {
      if (rows.has(id)) return 'existing';
      calls.push('store receipt');
      rows.set(id, document);
      return 'created';
    },
    compareAndSet: async () => { calls.push('clear fence'); return true; },
  };
  const make = () => new InventoryOncePublicationDocuments(
    port, 'clinic-a', 'head', async () => terminalHead,
    async head => { calls.push('repair'); return head; },
  );
  return { make, calls };
}

/** Caller-supplied completed operation data before the receipt is persisted. */
const receipt = {
  kind: InventoryOnceHistoryKind.Operation, entityId: 'receive-1', intent: 'intent-1',
  state: 'completed' as const, payload: { receiptId: 'the-receipt' },
};

it('never clears an applying fence or uses a proof minted by a different adapter', async () => {
  const f = fixture();
  const writer = f.make();
  const proof = await writer.writeTerminalReceipt(receipt);
  await expect(writer.releaseTerminalFence(proof, {
    ...terminalHead, worldWritten: false, worldPublished: false,
  })).rejects.toThrow('disagrees');
  const restarted = f.make();
  await expect(restarted.releaseTerminalFence(proof, terminalHead)).rejects.toThrow('disagrees');
  expect(f.calls).toEqual(['store receipt']);
  const recovered = await restarted.readTerminalReceiptEvidence(receipt.kind, receipt.entityId);
  if (!recovered) throw Error('missing receipt');
  await restarted.releaseTerminalFence(recovered, terminalHead);
  expect(f.calls).toEqual(['store receipt', 'repair', 'clear fence']);
});

it('rejects a changed receipt even when its retry identity is the same', async () => {
  const f = fixture();
  const writer = f.make();
  await writer.writeTerminalReceipt(receipt);
  await expect(writer.writeTerminalReceipt({
    ...receipt, payload: { receiptId: 'a-different-receipt' },
  })).rejects.toThrow('changed immutable field');
  expect(f.calls).toEqual(['store receipt']);
});
