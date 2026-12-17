import { useId, useState, type Ref } from "react";

import "./receipts.css";

export const MAX_NAME = 80;
export const MAX_ADDRESS = 160;
export const MAX_ADDRESS_LINES = 3;

export interface PayerValues {
  readonly name: string;
  readonly address: string;
  readonly personnummer: string;
}

export function isValidName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length >= 1 && trimmed.length <= MAX_NAME;
}

/** Empty is fine (optional); anything else must pass the injected validator. */
export function isPersonnummerOk(value: string, validate: (raw: string) => boolean): boolean {
  return value.trim() === "" || validate(value.trim());
}

export interface PayerFieldsProps {
  readonly values: PayerValues;
  readonly onChange: (next: PayerValues) => void;
  /** S12.1's validator is injected by the screen; the kit never imports the domain validator. */
  readonly validatePersonnummer: (raw: string) => boolean;
  /** Show the personnummer error even if the field was not blurred (after a failed submit). */
  readonly showErrors?: boolean;
  readonly personnummerRef?: Ref<HTMLInputElement>;
  /** Omit to hide the "Remember on This Device" toggle. */
  readonly remember?: { readonly checked: boolean; readonly onChange: (checked: boolean) => void };
}

/** Name, Address, Personnummer and the remember toggle, in one white card (§8.1 C "Payer"). */
export function PayerFields({
  values,
  onChange,
  validatePersonnummer,
  showErrors = false,
  personnummerRef,
  remember,
}: PayerFieldsProps) {
  const uid = useId();
  const [pnrTouched, setPnrTouched] = useState(false);
  const pnrError =
    (pnrTouched || showErrors) && !isPersonnummerOk(values.personnummer, validatePersonnummer);
  const errorId = `${uid}-pnr-error`;
  const rememberLabelId = `${uid}-remember-label`;
  const rememberSubId = `${uid}-remember-sub`;

  return (
    <div className="bcq-card bcq-rcpt-payer">
      <div className="bcq-rcpt-field">
        <label className="bcq-rcpt-label" htmlFor={`${uid}-name`}>
          Name
        </label>
        <input
          id={`${uid}-name`}
          type="text"
          className="bcq-rcpt-input"
          value={values.name}
          maxLength={MAX_NAME}
          autoComplete="name"
          required
          aria-required="true"
          onChange={(event) => {
            onChange({ ...values, name: event.target.value });
          }}
        />
      </div>

      <div className="bcq-rcpt-field">
        <label className="bcq-rcpt-label" htmlFor={`${uid}-address`}>
          Address
        </label>
        <textarea
          id={`${uid}-address`}
          className="bcq-rcpt-input bcq-rcpt-textarea"
          rows={3}
          value={values.address}
          maxLength={MAX_ADDRESS}
          placeholder="Street, postcode and town"
          autoComplete="street-address"
          onChange={(event) => {
            const lines = event.target.value.split("\n").slice(0, MAX_ADDRESS_LINES);
            onChange({ ...values, address: lines.join("\n") });
          }}
        />
      </div>

      <div className="bcq-rcpt-field">
        <label className="bcq-rcpt-label" htmlFor={`${uid}-pnr`}>
          Personnummer
        </label>
        <input
          id={`${uid}-pnr`}
          ref={personnummerRef}
          type="text"
          inputMode="numeric"
          className="bcq-rcpt-input bcq-rcpt-money"
          value={values.personnummer}
          placeholder="YYYYMMDD-XXXX"
          autoComplete="off"
          aria-invalid={pnrError ? "true" : undefined}
          aria-describedby={pnrError ? errorId : undefined}
          onChange={(event) => {
            onChange({ ...values, personnummer: event.target.value });
          }}
          onBlur={() => {
            setPnrTouched(true);
          }}
        />
        {pnrError ? (
          <p id={errorId} className="bcq-rcpt-error">
            Check the personnummer
          </p>
        ) : null}
      </div>

      {remember ? (
        <label className="bcq-rcpt-switch-card">
          <span className="bcq-rcpt-switch__text">
            <span id={rememberLabelId} className="bcq-rcpt-switch__label">
              Remember on This Device
            </span>
            <span id={rememberSubId} className="bcq-rcpt-switch__sub">
              Address and personnummer stay on this phone only.
            </span>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="bcq-switch"
            checked={remember.checked}
            aria-labelledby={rememberLabelId}
            aria-describedby={rememberSubId}
            onChange={(event) => {
              remember.onChange(event.target.checked);
            }}
          />
        </label>
      ) : null}
    </div>
  );
}
