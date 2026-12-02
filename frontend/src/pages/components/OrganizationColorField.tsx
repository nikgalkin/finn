import { useLayoutEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { hexToHsl, hslToHex, normalizeHexColor, type HslColor } from '../../lib/hexColor';
import type { ConfiguredOrganization } from '../../types';

const initialColor = '#3b82f6';

function OrganizationColorPicker({ id, name, color, onApply, onClose }: {
  id: string;
  name: string;
  color: string;
  onApply: (color: string) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [hex, setHex] = useState(() => color.toUpperCase());
  const [hsl, setHsl] = useState(() => hexToHsl(color));
  const selectedColor = normalizeHexColor(hex);
  const { hue, saturation, lightness } = hsl;
  const sliders = [
    { channel: 'hue', label: 'Hue', max: 360, gradient: 'linear-gradient(to right, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)' },
    { channel: 'saturation', label: 'Saturation', max: 100, gradient: `linear-gradient(to right, hsl(${hue} 0% ${lightness}%), hsl(${hue} 100% ${lightness}%))` },
    { channel: 'lightness', label: 'Lightness', max: 100, gradient: `linear-gradient(to right, #000, hsl(${hue} ${saturation}% 50%), #fff)` }
  ] as const;

  useBodyScrollLock();
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  const updateHex = (text: string) => {
    setHex(text);
    const parsed = normalizeHexColor(text);
    if (parsed) setHsl(hexToHsl(parsed));
  };

  const updateChannel = (channel: keyof HslColor, value: number) => {
    const nextColor = { ...hsl, [channel]: value };
    setHsl(nextColor);
    setHex(hslToHex(nextColor).toUpperCase());
  };

  return (
    <dialog
      id={id}
      ref={dialogRef}
      className="organization-color-picker"
      aria-labelledby={`${id}-title`}
      data-escape-guard="true"
      data-hotkeys-guard="true"
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <form onSubmit={event => {
        event.preventDefault();
        if (selectedColor) onApply(selectedColor);
      }}>
        <h3 id={`${id}-title`}>Chart color for {name}</h3>
        <label className="organization-color-hex">
          <span>HEX</span>
          <input
            name="organization-color-hex"
            className="input"
            value={hex}
            onChange={event => updateHex(event.currentTarget.value)}
            aria-invalid={!selectedColor}
            aria-describedby={selectedColor ? undefined : `${id}-error`}
            autoComplete="off"
            spellCheck={false}
            autoFocus
          />
          <span className="organization-color-preview" style={{ backgroundColor: selectedColor ?? hslToHex(hsl) }} aria-hidden="true" />
        </label>
        {!selectedColor && <p id={`${id}-error`} className="organization-color-error">Enter a six-digit HEX color.</p>}
        {sliders.map(({ channel, label, max, gradient }) => (
          <label className="organization-color-channel" key={channel}>
            <span>{label}</span>
            <input
              type="range"
              name={channel}
              min={0}
              max={max}
              value={Math.round(hsl[channel])}
              style={{ backgroundImage: gradient }}
              onChange={event => updateChannel(channel, event.currentTarget.valueAsNumber)}
            />
          </label>
        ))}
        <div className="organization-color-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={!selectedColor}>Apply color</button>
        </div>
      </form>
    </dialog>
  );
}

export function OrganizationColorField({ index, organization, onChange }: {
  index: number;
  organization: ConfiguredOrganization;
  onChange: (color: string | undefined) => void;
}) {
  const dialogId = `settings-organization-${index}-color-picker`;
  const name = organization.name || `organization ${index + 1}`;
  const { color } = organization;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const close = () => setIsOpen(false);

  return (
    <div className="settings-organization-color">
      <button
        ref={triggerRef}
        id={`settings-organization-${index}-color`}
        type="button"
        className={`input app-select-trigger settings-organization-color-picker${isOpen ? ' is-open' : ''}`}
        title={color ? `Change chart color (${color.toUpperCase()})` : 'Choose chart color (automatic)'}
        aria-label={`Chart color for ${name}`}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? dialogId : undefined}
        onClick={event => {
          event.currentTarget.focus();
          setIsOpen(true);
        }}
      >
        {color ? <span className="settings-organization-color-swatch" style={{ backgroundColor: color }} /> : 'Auto'}
      </button>
      <button
        type="button"
        className="btn settings-organization-color-reset"
        title="Use automatic chart color"
        aria-label={`Reset chart color for ${name}`}
        disabled={!color}
        onClick={() => {
          onChange(undefined);
          triggerRef.current?.focus();
        }}
      >
        <RotateCcw size={14} aria-hidden="true" />
      </button>
      {isOpen && (
        <OrganizationColorPicker
          id={dialogId}
          name={name}
          color={color ?? initialColor}
          onApply={nextColor => {
            onChange(nextColor);
            close();
          }}
          onClose={close}
        />
      )}
    </div>
  );
}
