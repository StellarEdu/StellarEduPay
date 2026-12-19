import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import ConfirmationModal from "./ConfirmationModal";
import { registerStepUpPrompt } from "../services/stepUp";

/**
 * Re-authentication dialog for STEP_UP_REQUIRED responses (#2171).
 *
 * Mounted once in _app. services/stepUp.js calls the registered prompt when a
 * sensitive request needs a fresh password confirmation. The dialog resolves
 * with { password, mfaCode } or null when cancelled, and is shown again with
 * an error message if the confirmation fails.
 */
export default function StepUpPrompt() {
  const { t } = useTranslation();
  const [request, setRequest] = useState(null); // { resolve, error }
  const [password, setPassword] = useState("");
  const [mfaCode, setMfaCode] = useState("");
  const passwordRef = useRef(null);

  useEffect(
    () =>
      registerStepUpPrompt(
        ({ error } = {}) =>
          new Promise((resolve) => {
            setPassword("");
            setMfaCode("");
            setRequest({ resolve, error });
          })
      ),
    []
  );

  useEffect(() => {
    if (request) passwordRef.current?.focus();
  }, [request]);

  const close = useCallback(
    (value) => {
      if (!request) return;
      request.resolve(value);
      setRequest(null);
      setPassword("");
      setMfaCode("");
    },
    [request]
  );

  const onCancel = useCallback(() => close(null), [close]);
  const onConfirm = useCallback(() => {
    if (!password) return;
    close({ password, mfaCode: mfaCode.trim() || undefined });
  }, [close, password, mfaCode]);

  if (!request) return null;

  return (
    <ConfirmationModal
      title={t("stepUp.title")}
      description={t("stepUp.description")}
      confirmLabel={t("stepUp.confirm")}
      cancelLabel={t("stepUp.cancel")}
      confirmVariant="primary"
      onConfirm={onConfirm}
      onCancel={onCancel}
      disabled={!password}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onConfirm();
        }}
      >
        {request.error && (
          <p role="alert" className="form-error" style={{ color: "var(--danger, #b91c1c)", margin: "0 0 0.75rem" }}>
            {t(`errors.${request.error}`)}
          </p>
        )}
        <label className="form-label" htmlFor="step-up-password">
          {t("stepUp.passwordLabel")}
        </label>
        <input
          id="step-up-password"
          ref={passwordRef}
          type="password"
          autoComplete="current-password"
          className="form-input"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <label className="form-label" htmlFor="step-up-mfa" style={{ marginTop: "0.75rem", display: "block" }}>
          {t("stepUp.mfaCodeLabel")}
        </label>
        <input
          id="step-up-mfa"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]*"
          maxLength={6}
          className="form-input"
          value={mfaCode}
          onChange={(e) => setMfaCode(e.target.value)}
          aria-describedby="step-up-mfa-hint"
        />
        <small id="step-up-mfa-hint" style={{ display: "block", marginTop: "0.25rem", color: "var(--muted, #6b7280)" }}>
          {t("stepUp.mfaCodeHint")}
        </small>
        {/* Lets Enter submit from either field. */}
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
    </ConfirmationModal>
  );
}
