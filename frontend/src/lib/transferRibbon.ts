import type { SankeyLinkProps } from 'recharts';

export const TRANSFER_RIBBON_SENDER_PERCENT = 70;
export const TRANSFER_RIBBON_RECIPIENT_PERCENT = 100 - TRANSFER_RIBBON_SENDER_PERCENT;

type RibbonLayout = Pick<SankeyLinkProps,
  'sourceX' | 'sourceY' | 'sourceControlX' | 'targetX' | 'targetY' | 'targetControlX' | 'linkWidth'
>;

export function transferRibbonGeometry({
  sourceX, sourceY, sourceControlX, targetX, targetY, targetControlX, linkWidth
}: RibbonLayout) {
  // Separate neighboring ribbons of the same color without narrowing their hit area.
  const width = linkWidth - Math.min(2, linkWidth * 0.25);
  const halfWidth = width / 2;
  const sourceTop = sourceY - halfWidth;
  const sourceBottom = sourceY + halfWidth;
  const targetTop = targetY - halfWidth;
  const targetBottom = targetY + halfWidth;

  return {
    path: [
      `M ${sourceX},${sourceTop}`,
      `C ${sourceControlX},${sourceTop} ${targetControlX},${targetTop} ${targetX},${targetTop}`,
      `L ${targetX},${targetBottom}`,
      `C ${targetControlX},${targetBottom} ${sourceControlX},${sourceBottom} ${sourceX},${sourceBottom}`,
      'Z'
    ].join(' '),
    hitStrokeWidth: Math.max(10, linkWidth) - width
  };
}
