import { useState } from 'react';

export interface SecretInputProps {
  id: string;
  label: string;
  value: string;
  disabled?: boolean;
  autoComplete?: string;
  onChange(value: string): void;
}

/** An ephemeral secret field, masked unless the user explicitly reveals it. */
export default function SecretInput({
  id,
  value,
  disabled = false,
  autoComplete = 'new-password',
  onChange,
}: SecretInputProps) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="secret-input">
      <input
        id={id}
        type={visible ? 'text' : 'password'}
        autoComplete={autoComplete}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
      <button
        type="button"
        className="ghost icon secret-input-toggle"
        aria-label={visible ? 'Hide password' : 'Show password'}
        aria-pressed={visible}
        disabled={disabled}
        onClick={() => setVisible((current) => !current)}
      >
        {visible ? (
          <svg className="ico" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3 3l18 18" />
            <path d="M10.6 10.6a2 2 0 002.8 2.8" />
            <path d="M9.9 5.2A11.7 11.7 0 0112 5c5.5 0 9.5 5 10 7-.2.8-1.3 2.5-3.2 4" />
            <path d="M6.2 6.2C3.8 7.8 2.3 10.4 2 12c.5 2 4.5 7 10 7 1.1 0 2.1-.2 3.1-.6" />
          </svg>
        ) : (
          <svg className="ico" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        )}
      </button>
    </div>
  );
}
