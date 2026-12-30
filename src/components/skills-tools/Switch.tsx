/** An on/off switch at the end of a row. */
export function Switch({
  on,
  onToggle,
  label,
  disabled,
  testid,
}: {
  on: boolean;
  onToggle: () => void;
  label: string;
  disabled?: boolean;
  testid?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      className="st-switch"
      disabled={disabled}
      onClick={onToggle}
      data-testid={testid}
    />
  );
}
