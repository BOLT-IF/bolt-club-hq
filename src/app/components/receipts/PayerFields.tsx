import { useId, useState, type Ref } from "react";

import {
  MAX_ADDRESS,
  MAX_ADDRESS_LINES,
  MAX_PAYER_NAME as MAX_NAME,
} from "../../../domain/receipts/validation";

import "./receipts.css";

export { MAX_ADDRESS, MAX_ADDRESS_LINES, MAX_NAME };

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
  /** Show errors even if the field was not blurred (after a failed submit). */
  readonly showErrors?: boolean;
  readonly personnummerRef?: Ref<HTMLInputElement>;
  /** Lock Name to the member's profile display name (member issue/reissue). */
  readonly readOnlyName?: boolean;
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
  readOnlyName = false,
  remember,
}: PayerFieldsProps) {
  const uid = useId();
  const [nameDirty, setNameDirty] = useState(false);
  const [addressTruncated, setAddressTruncated] = useState(false);
  const [pnrTouched, setPnrTouched] = useState(false);
  const nameError = (nameDirty || showErrors) && !isValidName(values.name);
  const pnrError =
    (pnrTouched || showErrors) && !isPersonnummerOk(values.personnummer, validatePersonnummer);
  const nameErrorId = `${uid}-name-error`;
  const addressWarnId = `${uid}-addr-warn`;
  const errorId = `${uid}-pnr-error`;
  const rememberLabelId = `${uid}-remember-label`;
  const rememberSubId = `${uid}-remember-sub`;

  return (
    <div className="bcq-card bcq-rcpt-payer">
      <div className="bcq-rcpt-field">
        {readOnlyName ? (
          <>
            <span className="bcq-rcpt-label">Name</span>
            <div className="bcq-rcpt-static-value">{values.name}</div>
            <p className="bcq-rcpt-helper bcq-rcpt-helper--flush">
              Uses your profile name. Update it in Profile if needed.
            </p>
          </>
        ) : (
          <>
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
              aria-invalid={nameError ? "true" : undefined}
              aria-describedby={nameError ? nameErrorId : undefined}
              onChange={(event) => {
                setNameDirty(true);
                onChange({ ...values, name: event.target.value });
              }}
            />
            {nameError ? (
              <p id={nameErrorId} className="bcq-rcpt-error" role="alert">
                Enter a name (1–80 characters).
              </p>
            ) : null}
          </>
        )}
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
          aria-describedby={addressTruncated ? addressWarnId : undefined}
          onChange={(event) => {
            const rawLines = event.target.value.replace(/\r\n?/g, "\n").split("\n");
            setAddressTruncated(rawLines.length > MAX_ADDRESS_LINES);
            onChange({ ...values, address: rawLines.slice(0, MAX_ADDRESS_LINES).join("\n") });
          }}
        />
        {addressTruncated ? (
          <p id={addressWarnId} className="bcq-rcpt-helper" role="status">
            {`Address can have up to ${String(MAX_ADDRESS_LINES)} lines. Extra lines were removed.`}
          </p>
        ) : null}
      </div>

      <div className="bcq-rcpt-field">
        <label className="bcq-rcpt-label" htmlFor={`${uid}-pnr`}>
          Personnummer
        </label>
        <input
          id={`${uid}-pnr`}
          ref={personnummerRef}
          type="text"
          inputMode="text"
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
          <p id={errorId} className="bcq-rcpt-error" role="alert">
            Invalid personnummer. Use YYYYMMDD-XXXX or YYMMDD-XXXX.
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
