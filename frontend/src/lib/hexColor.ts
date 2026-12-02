export type HslColor = { hue: number; saturation: number; lightness: number };

export function normalizeHexColor(value: unknown): string | undefined {
  const digits = typeof value === 'string' ? value.trim().replace(/^#/, '') : '';
  return /^[0-9a-f]{6}$/i.test(digits) ? `#${digits.toLowerCase()}` : undefined;
}

export function hexToHsl(color: string): HslColor {
  const rgb = Number.parseInt(color.slice(1), 16);
  const red = (rgb >> 16) / 255;
  const green = ((rgb >> 8) & 255) / 255;
  const blue = (rgb & 255) / 255;
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const chroma = max - min;
  const lightness = (max + min) / 2;
  if (chroma === 0) return { hue: 0, saturation: 0, lightness: lightness * 100 };

  const sector = max === red ? (green - blue) / chroma
    : max === green ? (blue - red) / chroma + 2
    : (red - green) / chroma + 4;
  return {
    hue: (sector * 60 + 360) % 360,
    saturation: chroma / (1 - Math.abs(2 * lightness - 1)) * 100,
    lightness: lightness * 100
  };
}

export function hslToHex({ hue, saturation, lightness }: HslColor): string {
  const level = lightness / 100;
  const amplitude = saturation / 100 * Math.min(level, 1 - level);
  // Each RGB channel uses the same hue curve with a different offset.
  const channel = (offset: number) => {
    const phase = (offset + hue / 30) % 12;
    const value = level - amplitude * Math.max(-1, Math.min(phase - 3, 9 - phase, 1));
    return Math.round(255 * value).toString(16).padStart(2, '0');
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}
