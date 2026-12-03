import assert from 'node:assert/strict';
import test from 'node:test';
import { hexToHsl, hslToHex, normalizeHexColor } from '../src/lib/hexColor.ts';

test('normalizes six-digit HEX entries from the picker', () => {
  assert.equal(normalizeHexColor(' #8B5CF6 '), '#8b5cf6');
  assert.equal(normalizeHexColor('00AEFF'), '#00aeff');
  assert.equal(normalizeHexColor('#8b5c'), undefined);
  assert.equal(normalizeHexColor('rgb(139, 92, 246)'), undefined);
});

test('moving the color sliders writes HEX and loading HEX preserves the selected color', () => {
  assert.equal(hslToHex({ hue: 120, saturation: 100, lightness: 50 }), '#00ff00');
  assert.equal(hslToHex({ hue: 360, saturation: 100, lightness: 50 }), '#ff0000');
  for (const color of ['#3b82f6', '#8b5cf6', '#12813d', '#ff1133', '#808080', '#000000', '#ffffff']) {
    assert.equal(hslToHex(hexToHsl(color)), color);
  }
});
