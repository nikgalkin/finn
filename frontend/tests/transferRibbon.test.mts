import assert from 'node:assert/strict';
import test from 'node:test';
import { transferRibbonGeometry } from '../src/lib/transferRibbon.ts';

const layout = {
  sourceX: 0, sourceY: 30, sourceControlX: 60,
  targetX: 150, targetY: 110, targetControlX: 90,
  linkWidth: 18
};

test('keeps both edges of sloping ribbons parallel in either direction', () => {
  assert.equal(
    transferRibbonGeometry(layout).path,
    'M 0,22 C 60,22 90,102 150,102 L 150,118 C 90,118 60,38 0,38 Z'
  );
  assert.equal(
    transferRibbonGeometry({ ...layout, sourceY: 110, targetY: 30 }).path,
    'M 0,102 C 60,102 90,22 150,22 L 150,38 C 90,38 60,118 0,118 Z'
  );
});

test('leaves a clickable area around thin ribbons', () => {
  const { hitStrokeWidth } = transferRibbonGeometry({ ...layout, linkWidth: 2 });
  assert.equal(hitStrokeWidth, 8.5);
});
