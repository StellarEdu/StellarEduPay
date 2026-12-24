import { useState, useEffect, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { createPaymentPlan, getPaymentPlan, cancelPaymentPlan } from "../services/api";
import ConfirmationModal from "./ConfirmationModal";
import { IconAlertTriangle, IconCheck, IconX } from "./Icons";

const STROOPS_PER_XLM = 10000000;

// Parses a user-entered XLM amount. Rejects non-decimal notation (e.g. "1e3"),
// negatives, and anything that is not a finite number.
export function parseAmount(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  const raw = String(value ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) return null;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : null;
}

export function toStroops(amount) {
  return Math.round(Number(amount) * STROOPS_PER_XLM);
}

// Adds whole months without overflowing the day of month (Jan 31 -> Feb 28/29).
export function addMonthsClamped(date, months) {
  const year = date.getFullYear();
  const month = date.getMonth() + months;
  const day = date.getDate();
  const lastDay = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(day, lastDay));
}

// Emits a local YYYY-MM-DD string so the stored date matches the displayed date.
export function formatLocalDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export default function PaymentPlanForm({ student, onClose, onSave }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState("view"); // "view", "create", or "cancel"
  const [plan, setPlan] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  // Create form state
  const [totalAmount, setTotalAmount] = useState("");
  const [installmentCount, setInstallmentCount] = useState("3");
  const [installments, setInstallments] = useState([]);
  const [creating, setCreating] = useState(false);
  const [showCancelModal, setShowCancelModal] = useState(false);

  const loadPaymentPlan = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const { data } = await getPaymentPlan(student.studentId);
      setPlan(data);
      setMode("view");
    } catch (err) {
      if (err.response?.status === 404) {
        setPlan(null);
        setMode("create");
      } else {
        setError(t("paymentPlan.failedToLoad"));
      }
    } finally {
      setLoading(false);
    }
  }, [student?.studentId, t]);

  useEffect(() => {
    loadPaymentPlan();
  }, [loadPaymentPlan]);

  function generateInstallments(amount, count) {
    const numCount = Math.max(1, Math.min(12, parseInt(count, 10) || 1));
    const totalStroops = toStroops(amount);
    const baseStroops = Math.floor(totalStroops / numCount);
    const remainderStroops = totalStroops - baseStroops * numCount;
    const today = new Date();
    const newInstallments = [];

    for (let i = 0; i < numCount; i++) {
      const stroops = i === numCount - 1 ? baseStroops + remainderStroops : baseStroops;
      newInstallments.push({
        amount: stroops / STROOPS_PER_XLM,
        dueDate: formatLocalDate(addMonthsClamped(today, i + 1)),
      });
    }
    setInstallments(newInstallments);
  }

  function handleAmountChange(e) {
    const raw = e.target.value;
    setTotalAmount(raw);
    const amt = parseAmount(raw);
    if (amt !== null && amt > 0 && installmentCount) {
      generateInstallments(amt, installmentCount);
    }
  }

  function handleInstallmentCountChange(e) {
    const count = e.target.value;
    setInstallmentCount(count);
    const amt = parseAmount(totalAmount);
    if (amt !== null && amt > 0 && count) {
      generateInstallments(amt, count);
    }
  }

  function handleInstallmentAmountChange(index, value) {
    const newInstallments = [...installments];
    newInstallments[index].amount = value;
    setInstallments(newInstallments);
  }

  function handleInstallmentDateChange(index, value) {
    const newInstallments = [...installments];
    newInstallments[index].dueDate = value;
    setInstallments(newInstallments);
  }

  async function handleCreatePlan(e) {
    e.preventDefault();
    setError("");
    setSuccess("");

    if (!totalAmount || totalAmount <= 0) {
      setError(t("paymentPlan.totalAmountPositive"));
      return;
    }

    if (installments.length === 0) {
      setError(t("paymentPlan.installmentsRequired"));
      return;
    }

    const validInstallments = installments.every(inst => inst.amount > 0 && inst.dueDate);
    if (!validInstallments) {
      setError(t("paymentPlan.installmentsInvalid"));
      return;
    }

    setCreating(true);
    try {
      await createPaymentPlan(student.studentId, {
        totalAmount,
        installments: installments.map(inst => ({
          amount: inst.amount,
          dueDate: new Date(inst.dueDate).toISOString(),
        })),
      });
      setSuccess(t("paymentPlan.createdSuccess"));
      setTimeout(() => {
        loadPaymentPlan();
        if (onSave) onSave();
      }, 1000);
    } catch (err) {
      setError(err.response?.data?.error || t("paymentPlan.createFailed"));
    } finally {
      setCreating(false);
    }
  }

  function handleCancelPlan() {
    setShowCancelModal(true);
  }

  async function confirmCancelPlan() {
    setShowCancelModal(false);
    setError("");
    setSuccess("");
    setCreating(true);

    try {
      await cancelPaymentPlan(student.studentId);
      setSuccess(t("paymentPlan.cancelledSuccess"));
      setTimeout(() => {
        loadPaymentPlan();
        if (onSave) onSave();
      }, 1000);
    } catch (err) {
      setError(err.response?.data?.error || t("paymentPlan.cancelFailed"));
    } finally {
      setCreating(false);
    }
  }

  if (loading) {
    return <div style={{ padding: "1rem", textAlign: "center" }}>{t("paymentPlan.loading")}</div>;
  }

  return (
    <div style={{ marginTop: "2rem", paddingTop: "2rem", borderTop: "1px solid var(--border)" }}>
      <h3 style={{ marginTop: 0, marginBottom: "1rem" }}>{t("paymentPlan.title")}</h3>

      {error && (
        <div
          role="alert"
          style={{
            background: "var(--danger-bg, #fee2e2)",
            border: "1px solid var(--danger-border, #fecaca)",
            borderRadius: "6px",
            padding: "0.75rem 1rem",
            color: "var(--danger-text, #991b1b)",
            marginBottom: "1rem",
            fontSize: "0.875rem",
            display: "flex",
            alignItems: "center",
            gap: "0.5rem",
          }}
        >
          <IconAlertTriangle size={16} />
          {error}
        </div>
      )}

      {success && (
        <div
          role="status"
          style={{
            background: "var(--success-bg, #dcfce7)",
            border: "1px solid var(--success-border, #bbf7d0)",
            borderRadius: "6px",
            padding: "0.75rem 1rem",
            color: "var(--success-text, #166534)",
            marginBottom: "1rem",
            fontSize: "0.875rem",
            display: "flex",
            alignItems: "center",
            gap: "0.5rem",
          }}
        >
          <IconCheck size={16} />
          {success}
        </div>
      )}

      {mode === "view" && plan && (
        <div>
          <div style={{ marginBottom: "1.5rem", padding: "1rem", background: "var(--muted)", borderRadius: "6px" }}>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "1rem", marginBottom: "1rem" }}>
              <div>
                <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", textTransform: "uppercase", fontWeight: 600 }}>
                  {t("paymentPlan.totalAmount")}
                </div>
                <div style={{ fontSize: "1.25rem", fontWeight: 700, marginTop: "0.25rem" }}>
                  {plan.totalAmount.toFixed(2)} XLM
                </div>
              </div>
              <div>
                <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", textTransform: "uppercase", fontWeight: 600 }}>
                  {t("actions.status")}
                </div>
                <div style={{
                  fontSize: "1.25rem",
                  fontWeight: 700,
                  marginTop: "0.25rem",
                  color: plan.status === "active" ? "var(--success)" : "var(--danger)",
                  textTransform: "capitalize",
                }}>
                  {plan.status}
                </div>
              </div>
              <div>
                <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", textTransform: "uppercase", fontWeight: 600 }}>
                  {t("paymentPlan.paidTotal")}
                </div>
                <div style={{ fontSize: "1.25rem", fontWeight: 700, marginTop: "0.25rem" }}>
                  {plan.totalPaid?.toFixed(2) || 0} / {plan.totalAmount?.toFixed(2) || 0} XLM
                </div>
              </div>
              <div>
                <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", textTransform: "uppercase", fontWeight: 600 }}>
                  {t("paymentPlan.remaining")}
                </div>
                <div style={{ fontSize: "1.25rem", fontWeight: 700, marginTop: "0.25rem", color: "var(--warning)" }}>
                  {plan.remainingBalance?.toFixed(2) || 0} XLM
                </div>
              </div>
            </div>

            <div style={{ marginBottom: "1rem" }}>
              <div style={{ fontSize: "0.875rem", fontWeight: 600, marginBottom: "0.75rem" }}>{t("paymentPlan.installments")}</div>
              <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
                {plan.installments?.map((inst, i) => (
                  <div
                    key={i}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "30px 1fr 1fr 1fr",
                      gap: "0.75rem",
                      alignItems: "center",
                      padding: "0.75rem",
                      background: "var(--bg)",
                      borderRadius: "4px",
                      fontSize: "0.875rem",
                    }}
                  >
                    <div style={{ fontWeight: 600, color: "var(--text-muted)" }}>#{i + 1}</div>
                    <div>
                      <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>{t("paymentPlan.amount")}</div>
                      <div style={{ fontWeight: 600 }}>{inst.amount?.toFixed(2) || 0} XLM</div>
                    </div>
                    <div>
                      <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>{t("paymentPlan.dueDate")}</div>
                      <div style={{ fontWeight: 600 }}>
                        {inst.dueDate ? new Date(inst.dueDate).toLocaleDateString() : "—"}
                      </div>
                    </div>
                    <div>
                      <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>{t("actions.status")}</div>
                      <div style={{
                        fontWeight: 600,
                        color: inst.paid ? "var(--success)" : "var(--warning)",
                      }}>
                        {inst.paid ? t("paymentPlan.paid") : t("paymentPlan.pending")}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {plan.status === "active" && (
            <button
              onClick={() => setMode("cancel")}
              disabled={creating}
              className="btn btn-sm btn-danger"
              style={{ width: "100%" }}
            >
              {t("paymentPlan.cancelPlan")}
            </button>
          )}
        </div>
      )}

      {mode === "create" && !plan && (
        <form onSubmit={handleCreatePlan}>
          <div style={{ marginBottom: "1.25rem" }}>
            <label style={{
              display: "block",
              fontSize: "0.875rem",
              fontWeight: 600,
              marginBottom: "0.5rem",
            }}>
              {t("paymentPlan.totalAmountXlm")} <span style={{ color: "var(--danger)" }}>*</span>
            </label>
            <input
              type="number"
              min="0"
              step="0.0000001"
              value={totalAmount}
              onChange={handleAmountChange}
              placeholder={t("paymentPlan.totalAmountPlaceholder")}
              required
              disabled={creating}
              style={{
                width: "100%",
                padding: "0.75rem",
                border: "1px solid var(--border)",
                borderRadius: "6px",
                boxSizing: "border-box",
                background: "var(--bg)",
                color: "var(--text)",
                fontFamily: "inherit",
              }}
            />
          </div>

          <div style={{ marginBottom: "1.25rem" }}>
            <label style={{
              display: "block",
              fontSize: "0.875rem",
              fontWeight: 600,
              marginBottom: "0.5rem",
            }}>
              {t("paymentPlan.installmentCount")} <span style={{ color: "var(--danger)" }}>*</span>
            </label>
            <input
              type="number"
              min="1"
              max="12"
              value={installmentCount}
              onChange={handleInstallmentCountChange}
              placeholder={t("paymentPlan.installmentCountPlaceholder")}
              required
              disabled={creating}
              style={{
                width: "100%",
                padding: "0.75rem",
                border: "1px solid var(--border)",
                borderRadius: "6px",
                boxSizing: "border-box",
                background: "var(--bg)",
                color: "var(--text)",
                fontFamily: "inherit",
              }}
            />
          </div>

          {installments.length > 0 && (
            <div style={{ marginBottom: "1.25rem" }}>
              <div style={{ fontSize: "0.875rem", fontWeight: 600, marginBottom: "0.75rem" }}>
                {t("paymentPlan.installmentSchedule")}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
                {installments.map((inst, i) => (
                  <div
                    key={i}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "1fr 1fr",
                      gap: "0.75rem",
                      padding: "0.75rem",
                      background: "var(--muted)",
                      borderRadius: "6px",
                    }}
                  >
                    <div>
                      <label style={{ fontSize: "0.75rem", color: "var(--text-muted)", display: "block" }}>
                        {t("paymentPlan.installmentAmountNumber", { n: i + 1 })}
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.0000001"
                        value={inst.amount}
                        onChange={(e) => handleInstallmentAmountChange(i, e.target.value)}
                        required
                        disabled={creating}
                        style={{
                          width: "100%",
                          padding: "0.5rem",
                          border: "1px solid var(--border)",
                          borderRadius: "4px",
                          boxSizing: "border-box",
                          marginTop: "0.25rem",
                          background: "var(--bg)",
                          color: "var(--text)",
                          fontFamily: "inherit",
                        }}
                      />
                    </div>
                    <div>
                      <label style={{ fontSize: "0.75rem", color: "var(--text-muted)", display: "block" }}>
                        {t("paymentPlan.installmentDueDateNumber", { n: i + 1 })}
                      </label>
                      <input
                        type="date"
                        value={inst.dueDate}
                        onChange={(e) => handleInstallmentDateChange(i, e.target.value)}
                        required
                        disabled={creating}
                        style={{
                          width: "100%",
                          padding: "0.5rem",
                          border: "1px solid var(--border)",
                          borderRadius: "4px",
                          boxSizing: "border-box",
                          marginTop: "0.25rem",
                          background: "var(--bg)",
                          color: "var(--text)",
                          fontFamily: "inherit",
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <button
            type="submit"
            disabled={creating}
            className="btn btn-primary"
            style={{ width: "100%", marginBottom: "0.5rem" }}
          >
            {creating ? t("paymentPlan.creating") : t("paymentPlan.create")}
          </button>
          <button
            type="button"
            onClick={onClose}
            disabled={creating}
            className="btn btn-ghost"
            style={{ width: "100%" }}
          >
            {t("actions.cancel")}
          </button>
        </form>
      )}

      {mode === "cancel" && plan && (
        <div>
          <p style={{ marginBottom: "1rem", color: "var(--text-muted)" }}>
            {t("paymentPlan.cancelConfirmDetails")}
          </p>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.75rem" }}>
            <button
              onClick={() => setMode("view")}
              disabled={creating}
              className="btn btn-ghost"
            >
              {t("actions.back")}
            </button>
            <button
              onClick={handleCancelPlan}
              disabled={creating}
              className="btn btn-danger"
              aria-busy={creating}
            >
              {creating ? t("paymentPlan.cancelling") : t("paymentPlan.confirmCancel")}
            </button>
          </div>
        </div>
      )}

      {showCancelModal && (
        <ConfirmationModal
          title={t("paymentPlan.confirmCancel") || "Cancel Payment Plan?"}
          description={t("paymentPlan.cancelConfirm")}
          confirmLabel={creating ? t("paymentPlan.cancelling") : t("paymentPlan.confirmCancel")}
          cancelLabel={t("actions.cancel")}
          confirmVariant="danger"
          onConfirm={confirmCancelPlan}
          onCancel={() => setShowCancelModal(false)}
          loading={creating}
        />
      )}
    </div>
  );
}
