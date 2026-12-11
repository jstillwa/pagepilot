export { distillFrame } from './distiller/distill-frame';
export { collectSensitiveLayout } from './distiller/sensitive-layout';
export type {
  CollectSensitiveLayoutOptions,
  DistillFrameOptions,
  DistillFrameResult,
  DistillSkippedResult,
  SensitiveLayoutResult,
  SensitiveLayoutSnapshot,
} from './distiller/types';
export { clearElementRefs, resolveElementRef } from './dom/ref-store';
