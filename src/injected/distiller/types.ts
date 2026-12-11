import type { FrameIframeRect, FrameSnapshot, Rect } from '../../driver/types';

export interface DistillFrameOptions {
  frameId?: number;
  parentFrameId?: number;
  maxElements?: number;
  includeHidden?: boolean;
  includeTree?: boolean;
}

export interface CollectSensitiveLayoutOptions {
  frameId?: number;
  parentFrameId?: number;
}

export interface DistillSkippedResult {
  skipped: true;
  frameId: number;
  parentFrameId: number;
  url: string;
  reason: 'tracking-size';
}

export type DistillFrameResult =
  | ({ skipped: false } & FrameSnapshot)
  | DistillSkippedResult;

export interface SensitiveLayoutSnapshot {
  skipped: false;
  frameId: number;
  parentFrameId: number;
  url: string;
  viewport: {
    devicePixelRatio: number;
  };
  sensitiveRects: Rect[];
  iframeRects: FrameIframeRect[];
}

export type SensitiveLayoutResult =
  | SensitiveLayoutSnapshot
  | DistillSkippedResult;
