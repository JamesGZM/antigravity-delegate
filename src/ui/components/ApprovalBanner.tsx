import { useState } from "react";
import { ShieldAlert, Check, CheckCheck, Send, X } from "lucide-react";
import type { ApprovalDecision, PendingApproval, UserInputAnswers } from "../types.js";

function UserInputPromptCard({
  item,
  busy,
  onDecision,
}: {
  item: PendingApproval;
  busy: boolean;
  onDecision: (
    approvalId: string,
    decision: ApprovalDecision,
    answers?: UserInputAnswers,
  ) => void;
}) {
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string>>({});
  const [customTexts, setCustomTexts] = useState<Record<string, string>>({});
  const questions = item.questions ?? [];

  const handleSubmit = () => {
    const answers: UserInputAnswers = {};
    for (const q of questions) {
      const custom = (customTexts[q.id] ?? "").trim();
      const picked = selectedOptions[q.id];
      const vals: string[] = [];
      if (picked) vals.push(picked);
      if (custom && custom !== picked) vals.push(custom);
      answers[q.id] = vals;
    }
    onDecision(item.approvalId, "accept", answers);
  };

  return (
    <div className="approval-banner">
      <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 12 }}>
        <ShieldAlert size={14} />
        <span>{item.title}</span>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 8 }}>
        {questions.map((q) => {
          const picked = selectedOptions[q.id];
          return (
            <div key={q.id} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ fontSize: 12, fontWeight: 500 }}>{q.question}</div>
              {q.options && q.options.length > 0 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {q.options.map((opt) => (
                    <button
                      key={opt.label}
                      type="button"
                      className={`btn ${picked === opt.label ? "btn-primary" : ""}`}
                      disabled={busy}
                      title={opt.description}
                      onClick={() =>
                        setSelectedOptions((prev) => ({
                          ...prev,
                          [q.id]: prev[q.id] === opt.label ? "" : opt.label,
                        }))
                      }
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
              {(q.isOther !== false || !q.options || q.options.length === 0) && (
                <input
                  type={q.isSecret ? "password" : "text"}
                  value={customTexts[q.id] ?? ""}
                  onChange={(e) =>
                    setCustomTexts((prev) => ({ ...prev, [q.id]: e.target.value }))
                  }
                  placeholder={
                    q.options?.length ? "Or enter a custom answer..." : "Type your answer..."
                  }
                  disabled={busy}
                  style={{
                    padding: "6px 8px",
                    borderRadius: 6,
                    border: "1px solid var(--color-border-primary, rgba(128,128,128,0.28))",
                    background: "var(--color-background-primary, transparent)",
                    color: "inherit",
                    fontSize: 12,
                  }}
                />
              )}
            </div>
          );
        })}
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
        <button type="button" className="btn btn-success" disabled={busy} onClick={handleSubmit}>
          <Send size={12} />
          Submit Answer
        </button>
        <button
          type="button"
          className="btn btn-danger"
          disabled={busy}
          onClick={() => onDecision(item.approvalId, "decline")}
        >
          <X size={13} />
          Cancel
        </button>
      </div>
    </div>
  );
}

export function ApprovalBanner({
  approvals,
  busyId,
  onDecision,
}: {
  approvals: PendingApproval[];
  busyId: string | null;
  onDecision: (
    approvalId: string,
    decision: ApprovalDecision,
    answers?: UserInputAnswers,
  ) => void;
}) {
  const active = approvals.filter((a) => !a.resolvedDecision);
  if (active.length === 0) return null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {active.map((item) => {
        const busy = busyId === item.approvalId;
        if (item.kind === "user_input" && item.questions && item.questions.length > 0) {
          return (
            <UserInputPromptCard
              key={item.approvalId}
              item={item}
              busy={busy}
              onDecision={onDecision}
            />
          );
        }

        return (
          <div key={item.approvalId} className="approval-banner">
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 12 }}>
              <ShieldAlert size={14} />
              <span>{item.title}</span>
            </div>
            {item.command && (
              <pre
                className="mono pre-wrap"
                style={{
                  margin: "6px 0 0",
                  padding: "6px 8px",
                  borderRadius: 6,
                  fontSize: 11.5,
                  background: "var(--color-background-primary, rgba(0,0,0,0.06))",
                }}
              >
                {item.command}
              </pre>
            )}
            {item.reason && (
              <div style={{ marginTop: 4, fontSize: 12, color: "var(--color-text-secondary, inherit)" }}>
                {item.reason}
              </div>
            )}
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
              <button
                type="button"
                className="btn btn-success"
                disabled={busy}
                onClick={() => onDecision(item.approvalId, "accept")}
              >
                <Check size={13} />
                Approve
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => onDecision(item.approvalId, "acceptForSession")}
              >
                <CheckCheck size={13} />
                Approve Session
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy}
                onClick={() => onDecision(item.approvalId, "decline")}
              >
                <X size={13} />
                Decline
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
