import {
  classifySensitiveAttributes,
  isLuhnValid,
  LUHN_CANDIDATE_RE,
  type SensitiveRectReason,
} from '../../safety/secret-patterns';

export function isContentEditableEl(el: Element): boolean {
  const attr = el.getAttribute('contenteditable');
  return (
    attr === '' || attr === 'true' || (el as HTMLElement).isContentEditable
  );
}

function hasLuhnCardNumber(raw: string): boolean {
  if (!raw) return false;
  const stripped = raw.replace(/[\s-]/g, '');
  if (isLuhnValid(stripped)) return true;

  LUHN_CANDIDATE_RE.lastIndex = 0;
  let match = LUHN_CANDIDATE_RE.exec(raw);
  while (match) {
    if (isLuhnValid(match[0].replace(/[ -]/g, ''))) {
      return true;
    }
    match = LUHN_CANDIDATE_RE.exec(raw);
  }
  return false;
}

export function classifyElementSensitivity(
  el: Element | null,
): SensitiveRectReason | null {
  if (!el) return null;
  const tag = el.tagName.toLowerCase();

  if (tag === 'input') {
    const input = el as HTMLInputElement;
    const attrReason = classifySensitiveAttributes({
      inputType: (input.type || 'text').toLowerCase(),
      autocomplete: input.getAttribute('autocomplete') || undefined,
      name: input.name,
      id: input.id,
      ariaLabel: input.getAttribute('aria-label') || undefined,
      placeholder: input.placeholder || undefined,
    });
    if (attrReason) return attrReason;
    return hasLuhnCardNumber(input.value) ? 'luhn_card_number' : null;
  }

  if (tag === 'textarea') {
    const ta = el as HTMLTextAreaElement;
    const attrReason = classifySensitiveAttributes({
      autocomplete: ta.getAttribute('autocomplete') || undefined,
      name: ta.name,
      id: ta.id,
      ariaLabel: ta.getAttribute('aria-label') || undefined,
      placeholder:
        ta.placeholder || ta.getAttribute('placeholder') || undefined,
    });
    if (attrReason) return attrReason;
    return hasLuhnCardNumber(ta.value) ? 'luhn_card_number' : null;
  }

  if (isContentEditableEl(el)) {
    const attrReason = classifySensitiveAttributes({
      name: el.getAttribute('name') || undefined,
      id: el.id || undefined,
      ariaLabel: el.getAttribute('aria-label') || undefined,
      placeholder: el.getAttribute('placeholder') || undefined,
    });
    if (attrReason) return attrReason;
    return hasLuhnCardNumber(el.textContent || '') ? 'luhn_card_number' : null;
  }

  return null;
}
