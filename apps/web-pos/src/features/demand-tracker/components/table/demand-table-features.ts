import { tableFeatures } from "@tanstack/react-table";

/**
 * Fully server-paginated/filtered — only the core row model is needed
 * (same as the warranty feature's table).
 */
export const demandTableFeatures = tableFeatures({});

export type DemandTableFeatures = typeof demandTableFeatures;
