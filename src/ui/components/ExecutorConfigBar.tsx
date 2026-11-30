import { RefreshCw, SlidersHorizontal } from "lucide-react";
import type {
  CapabilitiesResponse,
  ModelOptionValues,
  ProviderOptionDescriptor,
  RuntimeMode,
} from "../types.js";

function reconcileOptionsForModel(
  descriptors: ProviderOptionDescriptor[],
  previous: ModelOptionValues,
): ModelOptionValues {
  const next: ModelOptionValues = {};
  for (const descriptor of descriptors) {
    const prevVal = previous[descriptor.id];
    if (descriptor.type === "boolean") {
      if (typeof prevVal === "boolean") {
        next[descriptor.id] = prevVal;
      } else if (typeof descriptor.defaultValue === "boolean") {
        next[descriptor.id] = descriptor.defaultValue;
      }
      continue;
    }
    const choices = descriptor.options ?? [];
    if (typeof prevVal === "string" && choices.some((c) => c.id === prevVal)) {
      next[descriptor.id] = prevVal;
    } else if (typeof descriptor.defaultValue === "string") {
      next[descriptor.id] = descriptor.defaultValue;
    } else if (choices[0]) {
      next[descriptor.id] = choices[0].id;
    }
  }
  return next;
}

export function ExecutorConfigBar({
  capabilities,
  loading,
  saving,
  onRefresh,
  onUpdateSettings,
}: {
  capabilities: CapabilitiesResponse | null;
  loading: boolean;
  saving: boolean;
  onRefresh: () => void;
  onUpdateSettings: (patch: {
    defaultProvider?: string;
    runtimeModeCeiling?: RuntimeMode;
    provider?: string;
    model?: string | null;
    options?: ModelOptionValues;
  }) => void;
}) {
  const providers = capabilities?.providers ?? [];
  const activeProviderId =
    capabilities?.defaults.defaultProvider ?? providers[0]?.provider ?? "codex";
  const providerCap =
    providers.find((p) => p.provider === activeProviderId) ?? providers[0] ?? null;

  const resolvedDefault = providerCap
    ? capabilities?.defaults.providers[providerCap.provider]
    : undefined;
  const models = providerCap?.models ?? [];
  const currentModelId = resolvedDefault?.model ?? models[0]?.id ?? "";
  const currentModel = models.find((m) => m.id === currentModelId) ?? models[0] ?? null;
  const currentOptions: ModelOptionValues = resolvedDefault?.options ?? {};
  const runtimeModeCeiling: RuntimeMode =
    capabilities?.settings?.runtimeModeCeiling ?? "auto";
  const busy = loading || saving;

  return (
    <div className="executor-bar">
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            fontSize: 11.5,
            fontWeight: 600,
            color: "var(--color-text-secondary, #71717a)",
          }}
        >
          <SlidersHorizontal size={12} />
          Default Executor
        </span>

        {providers.length > 0 && (
          <label className="config-field">
            <span className="config-label">Provider</span>
            <select
              className="select-sm"
              value={providerCap?.provider ?? ""}
              disabled={busy}
              onChange={(e) => onUpdateSettings({ defaultProvider: e.target.value })}
            >
              {providers.map((p) => (
                <option key={p.provider} value={p.provider}>
                  {p.displayName}
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="config-field">
          <span className="config-label">Model</span>
          <select
            className="select-sm mono"
            value={currentModelId}
            disabled={busy || models.length === 0}
            onChange={(e) => {
              if (!providerCap) return;
              const nextModelId = e.target.value;
              const nextModel = models.find((m) => m.id === nextModelId);
              const nextOptions = nextModel
                ? reconcileOptionsForModel(nextModel.options ?? [], currentOptions)
                : currentOptions;
              onUpdateSettings({
                provider: providerCap.provider,
                model: nextModelId,
                options: nextOptions,
              });
            }}
          >
            {models.length === 0 ? (
              <option value="">{loading ? "Loading..." : "No models"}</option>
            ) : (
              models.map((m) => (
                <option key={m.id} value={m.id} title={m.description}>
                  {m.displayName || m.id}
                </option>
              ))
            )}
          </select>
        </label>

        {(currentModel?.options ?? []).map((descriptor) => {
          if (descriptor.type !== "select" || !descriptor.options?.length) return null;
          const currentValue =
            typeof currentOptions[descriptor.id] === "string"
              ? String(currentOptions[descriptor.id])
              : String(descriptor.defaultValue ?? descriptor.options[0]!.id);
          return (
            <label key={descriptor.id} className="config-field">
              <span className="config-label">{descriptor.label}</span>
              <select
                className="select-sm"
                value={currentValue}
                disabled={busy}
                onChange={(e) => {
                  if (!providerCap) return;
                  onUpdateSettings({
                    provider: providerCap.provider,
                    model: currentModelId || null,
                    options: {
                      ...currentOptions,
                      [descriptor.id]: e.target.value,
                    },
                  });
                }}
              >
                {descriptor.options.map((choice) => (
                  <option key={choice.id} value={choice.id} title={choice.description}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
          );
        })}

        <label
          className="config-field"
          title="Maximum runtime permission ceiling allowed when delegating tasks (never exceeded by model calls)"
        >
          <span className="config-label">Access Ceiling</span>
          <select
            className="select-sm"
            value={runtimeModeCeiling}
            disabled={busy}
            onChange={(e) =>
              onUpdateSettings({ runtimeModeCeiling: e.target.value as RuntimeMode })
            }
          >
            <option value="approval-required">Approval required</option>
            <option value="auto-accept-edits">Auto edits</option>
            <option value="auto">Auto (workspace)</option>
            <option value="full-access">Full access (unsandboxed)</option>
          </select>
        </label>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
        {runtimeModeCeiling === "full-access" && (
          <span
            className="pill"
            title="Delegated tasks with runtimeMode full-access run without filesystem/network sandbox (Plan mode stays read-only)"
            style={{
              borderColor: "var(--color-border-warning, rgba(217, 119, 6, 0.5))",
              background: "var(--color-background-warning, rgba(217, 119, 6, 0.12))",
              color: "var(--color-text-warning, #b45309)",
            }}
          >
            Unsandboxed enabled
          </span>
        )}
        {providerCap && (
          <span
            className="pill"
            title={providerCap.authMessage}
            style={{
              maxWidth: 220,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            <span
              className={`status-dot ${providerCap.available && providerCap.authenticated ? "completed" : "waiting"}`}
            />
            {providerCap.authenticated
              ? providerCap.cliVersion
                ? `Ready · v${providerCap.cliVersion}`
                : "Ready"
              : "Auth required"}
          </span>
        )}
        <button
          type="button"
          className="btn"
          disabled={loading}
          onClick={onRefresh}
          title="Refresh provider models and options"
          style={{ padding: "4px 8px", fontSize: 11.5 }}
        >
          <RefreshCw size={12} />
          Refresh
        </button>
      </div>

      {providerCap && (!providerCap.available || !providerCap.authenticated) && (
        <div
          style={{
            flexBasis: "100%",
            padding: "5px 8px",
            borderRadius: 6,
            fontSize: 11.5,
            border: "1px solid var(--color-border-warning, rgba(217, 119, 6, 0.4))",
            background: "var(--color-background-warning, rgba(217, 119, 6, 0.08))",
            color: "var(--color-text-warning, #b45309)",
          }}
        >
          {providerCap.authMessage}
        </div>
      )}
    </div>
  );
}
