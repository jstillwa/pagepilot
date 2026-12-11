import { defineUnlistedScript } from 'wxt/utils/define-unlisted-script';
import type { ActuatorCommand } from '../src/driver/types';
import { actuateInFrame } from '../src/injected/actuator';
import {
  type CollectSensitiveLayoutOptions,
  collectSensitiveLayout,
  type DistillFrameOptions,
  distillFrame,
} from '../src/injected/distiller';

interface PageEngineApi {
  distill: (options?: DistillFrameOptions) => ReturnType<typeof distillFrame>;
  collectSensitiveLayout: (
    options?: CollectSensitiveLayoutOptions,
  ) => ReturnType<typeof collectSensitiveLayout>;
  actuate: (command: ActuatorCommand) => ReturnType<typeof actuateInFrame>;
}

interface PageEngineHost {
  __byokPageEngine?: PageEngineApi;
}

export default defineUnlistedScript(() => {
  const host = globalThis as unknown as PageEngineHost;
  if (host.__byokPageEngine) {
    return;
  }
  host.__byokPageEngine = {
    distill: (options) => distillFrame(options),
    collectSensitiveLayout: (options) => collectSensitiveLayout(options),
    actuate: (command) => actuateInFrame(command),
  };
});
