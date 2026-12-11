interface RefStoreHost {
  __byokElementRefs?: Map<string, Element>;
}

export function getRefStore(): Map<string, Element> | undefined {
  return (globalThis as unknown as RefStoreHost).__byokElementRefs;
}

export function ensureRefStore(frameId: number): Map<string, Element> {
  const host = globalThis as unknown as RefStoreHost;
  if (!host.__byokElementRefs) {
    host.__byokElementRefs = new Map<string, Element>();
  }
  const map = host.__byokElementRefs;
  const framePrefix = `f${frameId}_`;
  for (const key of map.keys()) {
    if (key.startsWith(framePrefix)) {
      map.delete(key);
    }
  }
  return map;
}

export function resolveElementRef(ref: string): Element | null {
  const map = getRefStore();
  if (!map) return null;
  const el = map.get(ref);
  return el?.isConnected ? el : null;
}

export function clearElementRefs(frameId?: number): void {
  const map = getRefStore();
  if (!map) return;
  if (frameId === undefined) {
    map.clear();
    return;
  }
  const prefix = `f${frameId}_`;
  for (const key of map.keys()) {
    if (key.startsWith(prefix)) {
      map.delete(key);
    }
  }
}
