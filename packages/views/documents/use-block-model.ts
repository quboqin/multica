import { useMemo } from "react";

export function useBlockModel<T>(raw: string, read: (source: string) => T, canShowSource: boolean) {
  return useMemo(() => {
    try {
      return read(raw);
    } catch (error) {
      // Readers can show invalid historical source. Editors require a valid model.
      if (!canShowSource) throw error;
      return null;
    }
  }, [raw, read, canShowSource]);
}
