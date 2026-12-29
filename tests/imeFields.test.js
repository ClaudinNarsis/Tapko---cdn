// #153 follow-up: the drawing text input and pin edit box ignore IME keys too.
import { describe, it, expect, vi } from 'vitest';
import { DrawingCanvas } from '../src/components/DrawingCanvas.js';
import PinManager from '../src/managers/PinManager.js';

const press = (el, key, init = {}) =>
  el.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true, ...init }));

describe('IME composition outside the comment card', () => {
  it('drawing text input ignores Enter and Esc while composing', () => {
    const canvas = new DrawingCanvas();
    canvas.container = document.createElement('div');
    canvas._showTextInput(1, 1);
    canvas._finalizeTextInput = vi.fn();
    canvas._cancelTextInput = vi.fn();
    press(canvas.textInput, 'Enter', { isComposing: true });
    press(canvas.textInput, 'Escape', { keyCode: 229 });
    expect(canvas._finalizeTextInput).not.toHaveBeenCalled();
    expect(canvas._cancelTextInput).not.toHaveBeenCalled();
    press(canvas.textInput, 'Enter');
    expect(canvas._finalizeTextInput).toHaveBeenCalledTimes(1);
  });

  it('pin edit box ignores Esc while composing', () => {
    const pm = new PinManager(document.createElement('div'), { userId: 'u1' });
    const data = { id: 'p1', isOwner: true, comment: { text: 'hello', createdAt: new Date().toISOString() }, position: {} };
    const card = pm._createPinDetailCard(data);
    pm._handleEditClick(data, card);
    press(card.querySelector('textarea'), 'Escape', { isComposing: true });
    expect(card.querySelector('textarea')).not.toBeNull();
    press(card.querySelector('textarea'), 'Escape');
    expect(card.querySelector('textarea')).toBeNull();
  });
});
