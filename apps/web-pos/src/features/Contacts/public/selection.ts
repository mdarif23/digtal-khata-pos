import { useContactStore } from "../useContactStore";

export function useSupplierSelection() {
  const suppliers = useContactStore(state => state.suppliers);
  const getSuppliers = useContactStore(state => state.getSuppliers);
  return { suppliers, getSuppliers };
}
