// Optional database adapter machinery; the main entry point does not import it.
export {
  InventoryDocumentPublicationRepair,
  type InventoryDocumentPublicationEvent,
  type InventoryDocumentPublicationHead,
  type InventoryDocumentPublicationRepairPort,
} from './document-storage/publication-repair.js';
export {
  applyInventoryDocumentStatePlan,
  type InventoryDocumentStateRepairInput,
  type InventoryDocumentStateRepairPlan,
} from './document-storage/state-plan-repair.js';
