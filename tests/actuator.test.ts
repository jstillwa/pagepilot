import { beforeEach, describe, expect, it, vi } from 'vitest';
import { actuateInFrame } from '../src/injected/actuator';
import { clearElementRefs, distillFrame } from '../src/injected/distiller';

describe('Resilient DOM actuator (src/injected/actuator.ts)', () => {
  beforeEach(() => {
    clearElementRefs();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('dispatches composed click events, hit-tests Shadow DOM, and returns outline diff receipts', () => {
    const host = document.createElement('div');
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = `<button id="toggle" aria-expanded="false">Show Details</button>`;
    document.body.appendChild(host);

    const btn = sr.getElementById('toggle') as HTMLButtonElement;
    const events: string[] = [];
    btn.addEventListener('pointerdown', (e) =>
      events.push(`pointerdown:${e.composed}`),
    );
    btn.addEventListener('mousedown', (e) =>
      events.push(`mousedown:${e.composed}`),
    );
    btn.addEventListener('click', (e) => {
      events.push(`click:${e.composed}`);
      btn.setAttribute('aria-expanded', 'true');
      btn.textContent = 'Hide Details';
    });

    const snap = distillFrame({ frameId: 0 });
    expect(snap.skipped).toBe(false);
    if (snap.skipped) return;
    const ref = snap.elements.find((e) => e.name === 'Show Details')?.ref;
    expect(ref).toBeDefined();

    const receipt = actuateInFrame({ kind: 'click', ref: ref as string });
    expect(receipt).toMatchObject({
      dispatched: true,
      effect: 'changed',
      postcondition: 'met',
      action: 'click',
      readbackText: 'Hide Details',
    });
    expect(receipt.outlineDiff).toMatchObject({
      beforeName: 'Show Details',
      afterName: 'Hide Details',
      beforeExpanded: false,
      afterExpanded: true,
      domChanged: true,
    });
    expect(events).toEqual([
      'pointerdown:true',
      'mousedown:true',
      'click:true',
    ]);
  });

  it('reports effect:none and postcondition:unmet when clicking an inert element', () => {
    document.body.innerHTML = `<div style="cursor: pointer">Dead Target</div>`;
    const snap = distillFrame({ frameId: 0 });
    expect(snap.skipped).toBe(false);
    if (snap.skipped) return;
    const ref = snap.elements[0]?.ref as string;

    const receipt = actuateInFrame({ kind: 'click', ref });
    expect(receipt.dispatched).toBe(true);
    expect(receipt.effect).toBe('none');
    expect(receipt.postcondition).toBe('unmet');
  });

  it('actuates React-controlled SPA inputs via native prototype setter and _valueTracker reset', () => {
    document.body.innerHTML = `
      <input id="react-input" type="text" aria-label="Project Name" />
    `;
    const input = document.getElementById('react-input') as HTMLInputElement & {
      _valueTracker?: { getValue: () => string; setValue: (v: string) => void };
    };

    // Simulate React's controlled value wrapper + _valueTracker
    let trackedValue = '';
    const nativeDesc = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    );
    Object.defineProperty(input, 'value', {
      configurable: true,
      get() {
        return nativeDesc?.get?.call(this) ?? '';
      },
      set(val: string) {
        trackedValue = val;
        nativeDesc?.set?.call(this, val);
      },
    });
    input._valueTracker = {
      getValue: () => trackedValue,
      setValue: (v: string) => {
        trackedValue = v;
      },
    };

    let reactChangeFired = false;
    input.addEventListener('input', () => {
      // React checks if _valueTracker.getValue() differs from el.value
      if (input._valueTracker?.getValue() !== input.value) {
        reactChangeFired = true;
      }
    });

    const snap = distillFrame({ frameId: 0 });
    expect(snap.skipped).toBe(false);
    if (snap.skipped) return;
    const ref = snap.elements[0]?.ref as string;

    const receipt = actuateInFrame({
      kind: 'type_text',
      ref,
      text: 'Alpha Release',
    });

    expect(reactChangeFired).toBe(true);
    expect(input.value).toBe('Alpha Release');
    expect(receipt).toMatchObject({
      dispatched: true,
      effect: 'changed',
      postcondition: 'met',
      readbackValue: 'Alpha Release',
    });
  });

  it('redacts sensitive input readback values and outline names on unlabeled password and sensitive textarea targets (INV-007)', () => {
    document.body.innerHTML = `
      <input id="pwd" type="password" />
      <textarea id="ta" name="api_key">initial-secret-xyz</textarea>
    `;
    const snap = distillFrame({ frameId: 0 });
    expect(snap.skipped).toBe(false);
    if (snap.skipped) return;
    const pwdRef = snap.elements.find((e) => e.tag === 'input')?.ref as string;
    const taRef = snap.elements.find((e) => e.tag === 'textarea')
      ?.ref as string;

    const pwdReceipt = actuateInFrame({
      kind: 'type_text',
      ref: pwdRef,
      text: 'super-secret-password',
    });
    expect(pwdReceipt.postcondition).toBe('met');
    expect(pwdReceipt.readbackValue).toBe('[REDACTED]');
    expect(pwdReceipt.readbackText).toBeUndefined();
    expect(pwdReceipt.outlineDiff?.beforeName).toBe('');
    expect(pwdReceipt.outlineDiff?.afterName).toBe('');
    expect(pwdReceipt.outlineDiff?.afterValue).toBe('[REDACTED]');
    expect(JSON.stringify(pwdReceipt)).not.toContain('super-secret-password');

    const taReceipt = actuateInFrame({
      kind: 'type_text',
      ref: taRef,
      text: 'updated-api-key-secret',
    });
    expect(taReceipt.postcondition).toBe('met');
    expect(taReceipt.readbackValue).toBe('[REDACTED]');
    expect(JSON.stringify(taReceipt)).not.toContain('initial-secret-xyz');
    expect(JSON.stringify(taReceipt)).not.toContain('updated-api-key-secret');
  });

  it('never leaks sensitive aria-label into outlineDiff on password inputs (INV-007)', () => {
    document.body.innerHTML = `
      <input id="labelled-pwd" type="password" aria-label="Password secret-123" placeholder="secret-placeholder-456" />
    `;
    const snap = distillFrame({ frameId: 0 });
    expect(snap.skipped).toBe(false);
    if (snap.skipped) return;
    const ref = snap.elements[0]?.ref as string;

    const receipt = actuateInFrame({
      kind: 'type_text',
      ref,
      text: 'typed-secret-789',
    });
    expect(receipt.postcondition).toBe('met');
    expect(receipt.readbackValue).toBe('[REDACTED]');
    expect(receipt.readbackText).toBeUndefined();
    expect(receipt.outlineDiff?.beforeName).toBe('');
    expect(receipt.outlineDiff?.afterName).toBe('');
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toContain('secret-123');
    expect(serialized).not.toContain('secret-placeholder-456');
    expect(serialized).not.toContain('typed-secret-789');
  });

  it('actuates contenteditable rich-text editors with beforeinput + input + readback', () => {
    document.body.innerHTML = `<div id="editor" contenteditable="true" role="textbox" aria-label="Comment">Draft</div>`;
    const editor = document.getElementById('editor') as HTMLElement;
    const fired: string[] = [];
    editor.addEventListener('beforeinput', () => fired.push('beforeinput'));
    editor.addEventListener('input', () => fired.push('input'));

    const snap = distillFrame({ frameId: 0 });
    expect(snap.skipped).toBe(false);
    if (snap.skipped) return;
    const ref = snap.elements[0]?.ref as string;

    const receipt1 = actuateInFrame({
      kind: 'type_text',
      ref,
      text: 'Hello World',
      clear: true,
    });
    expect(receipt1).toMatchObject({
      dispatched: true,
      effect: 'changed',
      postcondition: 'met',
      readbackText: 'Hello World',
    });
    expect(fired).toEqual(['beforeinput', 'input']);

    const receipt2 = actuateInFrame({
      kind: 'type_text',
      ref,
      text: '!',
      clear: false,
    });
    expect(receipt2.postcondition).toBe('met');
    expect(editor.textContent).toBe('Hello World!');
  });

  it('mutates <select> elements by value or label and reads back selection', () => {
    document.body.innerHTML = `
      <select aria-label="Role">
        <option value="viewer">Viewer</option>
        <option value="editor">Editor</option>
        <option value="admin">Administrator</option>
      </select>
    `;
    const select = document.querySelector('select') as HTMLSelectElement;
    let changed = false;
    select.addEventListener('change', () => {
      changed = true;
    });

    const snap = distillFrame({ frameId: 0 });
    expect(snap.skipped).toBe(false);
    if (snap.skipped) return;
    const ref = snap.elements[0]?.ref as string;

    const receipt = actuateInFrame({
      kind: 'select_option',
      ref,
      label: 'Administrator',
    });
    expect(changed).toBe(true);
    expect(select.value).toBe('admin');
    expect(receipt).toMatchObject({
      dispatched: true,
      effect: 'changed',
      postcondition: 'met',
      readbackValue: 'admin',
    });
  });

  it('scrolls containers with wheel + scrollTop and reports scrollPosition', () => {
    document.body.innerHTML = `<div id="list" style="overflow-y: auto; height: 100px"></div>`;
    const list = document.getElementById('list') as HTMLElement;
    Object.defineProperty(list, 'scrollHeight', { value: 600 });
    Object.defineProperty(list, 'clientHeight', { value: 100 });
    let wheelObserved = false;
    list.addEventListener('wheel', () => {
      wheelObserved = true;
    });

    const snap = distillFrame({ frameId: 0 });
    expect(snap.skipped).toBe(false);
    if (snap.skipped) return;
    const ref = snap.elements[0]?.ref as string;

    const receipt = actuateInFrame({
      kind: 'scroll',
      ref,
      direction: 'down',
      amount: 250,
    });
    expect(wheelObserved).toBe(true);
    expect(receipt).toMatchObject({
      dispatched: true,
      effect: 'changed',
      postcondition: 'met',
      scrollPosition: { scrollTop: 250, scrollLeft: 0 },
    });
  });

  it('dispatches keyboard events with modifiers', () => {
    document.body.innerHTML = `<input id="search" type="search" aria-label="Search" />`;
    const input = document.getElementById('search') as HTMLInputElement;
    const keys: string[] = [];
    input.addEventListener('keydown', (e) => {
      keys.push(`${e.key}:${e.ctrlKey}:${e.shiftKey}`);
    });

    const snap = distillFrame({ frameId: 0 });
    expect(snap.skipped).toBe(false);
    if (snap.skipped) return;
    const ref = snap.elements[0]?.ref as string;

    const receipt = actuateInFrame({
      kind: 'press_key',
      ref,
      key: 'k',
      modifiers: { ctrl: true },
    });
    expect(receipt.dispatched).toBe(true);
    expect(keys).toEqual(['k:true:false']);
  });

  it('uploads chunked files onto input[type=file] via DataTransfer and returns non-secret receipt', async () => {
    document.body.innerHTML = `<input id="doc" type="file" aria-label="Document" />`;
    const input = document.getElementById('doc') as HTMLInputElement;
    let changeFired = false;
    input.addEventListener('change', () => {
      changeFired = true;
    });

    const snap = distillFrame({ frameId: 0 });
    expect(snap.skipped).toBe(false);
    if (snap.skipped) return;
    const ref = snap.elements[0]?.ref as string;

    const chunk1 = btoa('Hello ');
    const chunk2 = btoa('BYOK!');
    const receipt = actuateInFrame({
      kind: 'upload_file',
      ref,
      files: [
        {
          name: 'notes.txt',
          mimeType: 'text/plain',
          chunksBase64: [chunk1, chunk2],
        },
      ],
    });

    expect(changeFired).toBe(true);
    expect(receipt).toMatchObject({
      dispatched: true,
      effect: 'changed',
      postcondition: 'met',
      readbackValue: '[1 file(s)]',
    });
    expect(input.files).toHaveLength(1);
    const uploaded = input.files?.[0];
    expect(uploaded?.name).toBe('notes.txt');
    expect(uploaded?.type).toBe('text/plain');
    expect(await uploaded?.text()).toBe('Hello BYOK!');
  });

  it('returns typed error receipts for missing refs and disabled targets', () => {
    document.body.innerHTML = `<button disabled>Locked</button>`;
    const snap = distillFrame({ frameId: 0 });
    expect(snap.skipped).toBe(false);
    if (snap.skipped) return;
    const disabledRef = snap.elements[0]?.ref as string;

    expect(actuateInFrame({ kind: 'click', ref: 'f0_e999' }).errorCode).toBe(
      'REF_NOT_FOUND',
    );

    expect(actuateInFrame({ kind: 'click', ref: disabledRef }).errorCode).toBe(
      'ELEMENT_DISABLED',
    );
  });

  it('allows actuation on opacity:0 custom controls while rejecting [hidden], inert, display:none, and visibility:hidden', () => {
    document.body.innerHTML = `
      <input id="custom-cb" type="checkbox" style="opacity: 0" aria-label="Hidden Checkbox" />
      <button id="vis-btn">Will Hide</button>
    `;
    const snap = distillFrame({ frameId: 0, includeHidden: true });
    expect(snap.skipped).toBe(false);
    if (snap.skipped) return;

    const cbRef = snap.elements.find((e) => e.name === 'Hidden Checkbox')
      ?.ref as string;
    const btnRef = snap.elements.find((e) => e.name === 'Will Hide')
      ?.ref as string;

    // opacity:0 custom checkbox must remain clickable
    const cbReceipt = actuateInFrame({ kind: 'click', ref: cbRef });
    expect(cbReceipt.dispatched).toBe(true);
    expect(cbReceipt.postcondition).toBe('met');

    // display:none / visibility:hidden / [hidden] / inert must be rejected
    const btn = document.getElementById('vis-btn') as HTMLButtonElement;
    btn.style.display = 'none';
    expect(actuateInFrame({ kind: 'click', ref: btnRef }).errorCode).toBe(
      'ELEMENT_NOT_VISIBLE',
    );

    btn.style.display = '';
    btn.style.visibility = 'hidden';
    expect(actuateInFrame({ kind: 'click', ref: btnRef }).errorCode).toBe(
      'ELEMENT_NOT_VISIBLE',
    );

    btn.style.visibility = '';
    btn.setAttribute('inert', '');
    expect(actuateInFrame({ kind: 'click', ref: btnRef }).errorCode).toBe(
      'ELEMENT_NOT_VISIBLE',
    );
  });
});
