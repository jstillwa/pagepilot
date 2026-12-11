export interface ListenableEvent<TArgs extends unknown[]> {
  addListener(callback: (...args: TArgs) => void): void;
  removeListener(callback: (...args: TArgs) => void): void;
}

export function safeListen<TArgs extends unknown[]>(
  event: ListenableEvent<TArgs> | null | undefined,
  listener: (...args: TArgs) => void,
): () => void {
  if (!event) {
    return () => {};
  }
  let attached = false;
  try {
    event.addListener(listener);
    attached = true;
  } catch {
    attached = false;
  }
  return () => {
    if (!attached) {
      return;
    }
    attached = false;
    try {
      event.removeListener(listener);
    } catch {
      // Ignore listener teardown errors on closed/restricted contexts
    }
  };
}
