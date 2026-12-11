import type {
  ActionErrorCode,
  ActionReceipt,
  ActuatorCommand,
} from '../../driver/types';

export interface ElementStateSnapshot {
  name: string;
  value: string | undefined;
  disabled: boolean | undefined;
  checked: boolean | 'mixed' | undefined;
  expanded: boolean | undefined;
}

export function failReceipt(
  ref: string,
  action: ActuatorCommand['kind'],
  errorCode: ActionErrorCode,
  errorMessage: string,
): ActionReceipt {
  return {
    dispatched: false,
    effect: 'none',
    postcondition: 'unmet',
    ref,
    action,
    errorCode,
    errorMessage,
  };
}
