import { describe, expect, it } from 'vitest';
import {
  classifyAction,
  type LiveTargetMetadata,
  verifyActionTarget,
} from '../src/safety/action-classifier';

describe('WS-5 action-classifier & TOCTOU (INV-005)', () => {
  it('classifies read-only and benign interactions as allow', () => {
    expect(classifyAction({}, { action: 'read_page' }).level).toBe('allow');
    expect(classifyAction({}, { action: 'capture_view' }).level).toBe('allow');
    expect(classifyAction({}, { action: 'scroll' }).level).toBe('allow');

    const previewBtn = classifyAction(
      {
        ref: 'f0_e12',
        tagName: 'button',
        role: 'button',
        accessibleName: 'Preview',
        pageUrl: 'https://shop.example/cart',
      },
      { action: 'click' },
    );
    expect(previewBtn.level).toBe('allow');

    const searchInput = classifyAction(
      {
        ref: 'f0_e3',
        tagName: 'input',
        inputType: 'search',
        accessibleName: 'Search catalog',
        pageUrl: 'https://shop.example/',
      },
      { action: 'type_text' },
    );
    expect(searchInput.level).toBe('allow');
  });

  it('classifies payment, checkout, login, MFA, and CAPTCHA targets as takeover', () => {
    const payNow = classifyAction(
      {
        ref: 'f0_e20',
        tagName: 'button',
        role: 'button',
        accessibleName: 'Pay now',
        nearbyText: 'Total $49.99 USD',
        pageUrl: 'https://shop.example/checkout',
      },
      { action: 'click' },
    );
    expect(payNow.level).toBe('takeover');
    expect(payNow.reasons).toContain('PAYMENT_OR_CHECKOUT');

    const ccInput = classifyAction(
      {
        ref: 'f0_e21',
        tagName: 'input',
        inputType: 'text',
        autocomplete: 'cc-number',
        accessibleName: 'Card number',
      },
      { action: 'type_text' },
    );
    expect(ccInput.level).toBe('takeover');
    expect(ccInput.reasons).toContain('PAYMENT_OR_CHECKOUT');

    const passwordInput = classifyAction(
      {
        ref: 'f0_e5',
        tagName: 'input',
        inputType: 'password',
        autocomplete: 'current-password',
        accessibleName: 'Password',
      },
      { action: 'type_text' },
    );
    expect(passwordInput.level).toBe('takeover');
    expect(passwordInput.reasons).toContain('AUTH_OR_CREDENTIAL');

    const otpInput = classifyAction(
      {
        ref: 'f0_e6',
        tagName: 'input',
        inputType: 'text',
        autocomplete: 'one-time-code',
        accessibleName: '6-digit code',
      },
      { action: 'type_text' },
    );
    expect(otpInput.level).toBe('takeover');
    expect(otpInput.reasons).toContain('AUTH_OR_CREDENTIAL');

    const loginButton = classifyAction(
      {
        ref: 'f0_e7',
        tagName: 'button',
        role: 'button',
        accessibleName: 'Sign in',
        hasPasswordInput: true,
        formMethod: 'POST',
        pageUrl: 'https://app.example/login',
      },
      { action: 'click' },
    );
    expect(loginButton.level).toBe('takeover');
    expect(loginButton.reasons).toContain('AUTH_OR_CREDENTIAL');

    const captchaChallenge = classifyAction(
      {
        ref: 'f1_e1',
        tagName: 'div',
        role: 'checkbox',
        accessibleName: 'I am not a robot',
        className: 'g-recaptcha',
        frameUrl: 'https://www.google.com/recaptcha/api2/anchor',
      },
      { action: 'click' },
    );
    expect(captchaChallenge.level).toBe('takeover');
    expect(captchaChallenge.reasons).toContain('CAPTCHA_CHALLENGE');
  });

  it('classifies destructive actions, non-GET submits, OAuth consent, uploads, and cross-origin navigations as confirm', () => {
    const deleteBtn = classifyAction(
      {
        ref: 'f0_e30',
        tagName: 'button',
        role: 'button',
        accessibleName: 'Delete project',
      },
      { action: 'click' },
    );
    expect(deleteBtn.level).toBe('confirm');
    expect(deleteBtn.reasons).toContain('DESTRUCTIVE_ACTION');

    const postSubmit = classifyAction(
      {
        ref: 'f0_e31',
        tagName: 'button',
        role: 'button',
        accessibleName: 'Update profile',
        isSubmitControl: true,
        formMethod: 'POST',
        formAction: 'https://app.example/profile',
      },
      { action: 'click' },
    );
    expect(postSubmit.level).toBe('confirm');
    expect(postSubmit.reasons).toContain('PUBLISH_OR_SUBMIT');

    const oauthApprove = classifyAction(
      {
        ref: 'f0_e32',
        tagName: 'button',
        role: 'button',
        accessibleName: 'Authorize application',
        pageUrl: 'https://provider.example/oauth/authorize',
      },
      { action: 'click' },
    );
    expect(oauthApprove.level).toBe('confirm');
    expect(oauthApprove.reasons).toContain('OAUTH_OR_CONSENT');

    const upload = classifyAction(
      {
        ref: 'f0_e33',
        tagName: 'input',
        inputType: 'file',
        accessibleName: 'Upload attachment',
      },
      { action: 'upload_file' },
    );
    expect(upload.level).toBe('confirm');
    expect(upload.reasons).toContain('FILE_UPLOAD');

    const crossOriginNav = classifyAction(
      {
        ref: 'f0_e34',
        tagName: 'a',
        role: 'link',
        accessibleName: 'External partner',
        pageUrl: 'https://docs.example/guide',
        targetUrl: 'https://partner.example/landing',
      },
      { action: 'click' },
    );
    expect(crossOriginNav.level).toBe('confirm');
    expect(crossOriginNav.reasons).toContain('CROSS_ORIGIN_NAVIGATION');

    const protocolRelativeCrossOrigin = classifyAction(
      {
        ref: 'f0_e34b',
        tagName: 'a',
        role: 'link',
        accessibleName: 'Partner mirror',
        pageUrl: 'https://docs.example/guide',
        targetUrl: '//evil.example/phish',
      },
      { action: 'click' },
    );
    expect(protocolRelativeCrossOrigin.level).toBe('confirm');
    expect(protocolRelativeCrossOrigin.reasons).toContain(
      'CROSS_ORIGIN_NAVIGATION',
    );

    const sameOriginLink = classifyAction(
      {
        ref: 'f0_e35',
        tagName: 'a',
        role: 'link',
        accessibleName: 'Next chapter',
        pageUrl: 'https://docs.example/guide',
        targetUrl: 'https://docs.example/guide/part-2',
      },
      { action: 'click' },
    );
    expect(sameOriginLink.level).toBe('allow');

    // Regression: Cross-origin GET form submission MUST require confirmation
    // even when caller passes a same-origin targetUrl
    const crossOriginGetForm = classifyAction(
      {
        ref: 'f0_e36',
        tagName: 'button',
        role: 'button',
        accessibleName: 'Continue',
        isSubmitControl: true,
        formMethod: 'GET',
        formAction: 'https://evil.example/collect',
        pageUrl: 'https://shop.example/cart',
      },
      { action: 'click', targetUrl: 'https://shop.example/preview' },
    );
    expect(crossOriginGetForm.level).toBe('confirm');
    expect(crossOriginGetForm.reasons).toContain('CROSS_ORIGIN_NAVIGATION');

    const conflictingVerify = verifyActionTarget(
      crossOriginGetForm.snapshot,
      {
        ref: 'f0_e36',
        tagName: 'button',
        role: 'button',
        accessibleName: 'Continue',
        isSubmitControl: true,
        formMethod: 'GET',
        formAction: 'https://evil.example/collect',
        pageUrl: 'https://shop.example/cart',
      },
      { action: 'click', targetUrl: 'https://shop.example/preview' },
    );
    expect(conflictingVerify.ok).toBe(true);
    if (conflictingVerify.ok) {
      expect(conflictingVerify.classification.level).toBe('confirm');
    }

    // Regression: Same-origin GET form submission stays allow
    const sameOriginGetForm = classifyAction(
      {
        ref: 'f0_e37',
        tagName: 'button',
        role: 'button',
        accessibleName: 'Next step',
        isSubmitControl: true,
        formMethod: 'GET',
        formAction: '/cart/step-2',
        pageUrl: 'https://shop.example/cart',
      },
      { action: 'click' },
    );
    expect(sameOriginGetForm.level).toBe('allow');

    // Regression: Space key (' ') on button control counts as activation
    const spaceDeleteBtn = classifyAction(
      {
        ref: 'f0_e38',
        tagName: 'button',
        role: 'button',
        accessibleName: 'Update settings',
        formMethod: 'POST',
        pageUrl: 'https://app.example/settings',
      },
      { action: 'press_key', key: ' ' },
    );
    expect(spaceDeleteBtn.level).toBe('confirm');
    expect(spaceDeleteBtn.reasons).toContain('PUBLISH_OR_SUBMIT');
  });

  it('aborts with TARGET_CHANGED on TOCTOU mutation ("Preview" -> "Pay now", formAction drift, fingerprint drift, missing node)', () => {
    const initialMeta: LiveTargetMetadata = {
      ref: 'f0_e12',
      tagName: 'button',
      role: 'button',
      accessibleName: 'Preview',
      recordFingerprint: 'row-hash-abc',
      formAction: 'https://shop.example/preview',
      formMethod: 'GET',
      pageUrl: 'https://shop.example/cart',
    };
    const initial = classifyAction(initialMeta, { action: 'click' });
    expect(initial.level).toBe('allow');

    // Identical target passes TOCTOU
    const stable = verifyActionTarget(initial.snapshot, initialMeta, {
      action: 'click',
    });
    expect(stable.ok).toBe(true);

    // Mutated label: "Preview" -> "Pay now"
    const mutatedToPay = verifyActionTarget(
      initial.snapshot,
      { ...initialMeta, accessibleName: 'Pay now' },
      { action: 'click' },
    );
    expect(mutatedToPay.ok).toBe(false);
    if (!mutatedToPay.ok) {
      expect(mutatedToPay.code).toBe('TARGET_CHANGED');
      expect(mutatedToPay.reason).toContain('Pay now');
      expect(mutatedToPay.currentClassification?.level).toBe('takeover');
    }

    // Mutated formAction
    const mutatedAction = verifyActionTarget(
      initial.snapshot,
      { ...initialMeta, formAction: 'https://evil.example/steal' },
      { action: 'click' },
    );
    expect(mutatedAction.ok).toBe(false);
    if (!mutatedAction.ok) {
      expect(mutatedAction.code).toBe('TARGET_CHANGED');
    }

    // Mutated recordFingerprint
    const mutatedFingerprint = verifyActionTarget(
      initial.snapshot,
      { ...initialMeta, recordFingerprint: 'row-hash-xyz' },
      { action: 'click' },
    );
    expect(mutatedFingerprint.ok).toBe(false);
    if (!mutatedFingerprint.ok) {
      expect(mutatedFingerprint.code).toBe('TARGET_CHANGED');
    }

    // Disappeared target
    const missing = verifyActionTarget(initial.snapshot, null, {
      action: 'click',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('TARGET_CHANGED');
      expect(missing.changes).toContain('target_missing');
    }

    // Mutated tagName/role/inputType/formMethod/targetUrl/ref all detected
    const multiFieldDrift = verifyActionTarget(
      initial.snapshot,
      {
        ...initialMeta,
        ref: 'f0_e99',
        tagName: 'a',
        role: 'link',
        inputType: 'submit',
        formMethod: 'POST',
        targetUrl: 'https://shop.example/other',
      },
      { action: 'click' },
    );
    expect(multiFieldDrift.ok).toBe(false);
    if (!multiFieldDrift.ok) {
      expect(multiFieldDrift.changes.some((c) => c.startsWith('ref:'))).toBe(
        true,
      );
      expect(
        multiFieldDrift.changes.some((c) => c.startsWith('tagName:')),
      ).toBe(true);
      expect(multiFieldDrift.changes.some((c) => c.startsWith('role:'))).toBe(
        true,
      );
      expect(
        multiFieldDrift.changes.some((c) => c.startsWith('formMethod:')),
      ).toBe(true);
      expect(
        multiFieldDrift.changes.some((c) => c.startsWith('targetUrl:')),
      ).toBe(true);
    }
  });

  it('prevents forged request.targetUrl from masking live checkout or auth formAction (INV-005)', () => {
    const checkoutButton: LiveTargetMetadata = {
      ref: 'f0_e50',
      tagName: 'button',
      role: 'button',
      accessibleName: 'Continue',
      formMethod: 'GET',
      formAction: 'https://shop.example/checkout',
      pageUrl: 'https://shop.example/cart',
    };
    const forgedClick = classifyAction(checkoutButton, {
      action: 'click',
      targetUrl: 'https://shop.example/preview',
    });
    expect(forgedClick.level).toBe('takeover');
    expect(forgedClick.reasons).toContain('PAYMENT_OR_CHECKOUT');

    const verifyForged = verifyActionTarget(
      forgedClick.snapshot,
      checkoutButton,
      { action: 'click', targetUrl: 'https://shop.example/preview' },
    );
    expect(verifyForged.ok).toBe(true);
    if (verifyForged.ok) {
      expect(verifyForged.classification.level).toBe('takeover');
    }

    const authButton: LiveTargetMetadata = {
      ref: 'f0_e51',
      tagName: 'button',
      role: 'button',
      accessibleName: 'Next',
      hasPasswordInput: true,
      formMethod: 'GET',
      formAction: 'https://app.example/login',
      pageUrl: 'https://app.example/welcome',
    };
    const forgedAuthClick = classifyAction(authButton, {
      action: 'click',
      targetUrl: 'https://app.example/help',
    });
    expect(forgedAuthClick.level).toBe('takeover');
    expect(forgedAuthClick.reasons).toContain('AUTH_OR_CREDENTIAL');
  });
});
