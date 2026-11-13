import { Button, Notice, SelectField, TextField } from "@campus-tickets/ui";
import { useState } from "react";
import { ApiError } from "../api/mockApi.js";
import { formatMoney } from "../events/money.js";
import { failureNotice, problemFieldErrors } from "../events/serverErrors.js";
import { capFromRule, capPercent, eventInput, ruleForCap } from "./resaleRule.js";

const MODE_OPTIONS = [
  { value: "percent", label: "Fiyatın yüzdesi" },
  { value: "amount", label: "Sabit tutar" },
];

function RuleForm({ api, event, onSaved }) {
  const [rule, setRule] = useState(() => ruleForCap(event.resale_cap, event.price));
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [saving, setSaving] = useState(false);
  const result = capFromRule(rule, event.price);
  const changed = result.cap !== undefined && result.cap !== event.resale_cap;

  const update = (patch) => {
    setRule((current) => ({ ...current, ...patch }));
    setError(null);
    setNotice(null);
  };

  async function handleSubmit(submitEvent) {
    submitEvent.preventDefault();
    if (saving) return;
    if (result.error) {
      setError(result.error);
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const saved = await api.replaceEvent(event.id, eventInput(event, { resale_cap: result.cap }));
      setNotice({
        tone: "success",
        title: "Yeniden satış kuralı kaydedildi.",
        message: `Üst sınır ${formatMoney(saved.resale_cap)} ${saved.currency}.`,
      });
      onSaved?.(saved);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 422) {
        const errors = problemFieldErrors(failure.problem);
        const own = errors.find((item) => item.pointer === "/resale_cap");
        setError(own?.message ?? null);
        setNotice({
          tone: "danger",
          title: "Kural kaydedilmedi.",
          message: errors.filter((item) => item !== own).map((item) => item.message).join(" ") ||
            "İşaretli alanı düzeltin.",
        });
      } else {
        setNotice(failureNotice(failure, "Kural kaydedilmedi."));
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} noValidate aria-label="Yeniden satış kuralı">
      {notice && (
        <Notice tone={notice.tone} title={notice.title} onDismiss={() => setNotice(null)} dismissLabel="Kapat">
          {notice.message}
        </Notice>
      )}
      <div className="panel__row">
        <SelectField
          id="resale-mode"
          label="Üst sınır türü"
          options={MODE_OPTIONS}
          value={rule.mode}
          onChange={(change) => update({ mode: change.target.value, value: "" })}
        />
        <TextField
          id="resale-value"
          label={rule.mode === "percent" ? "Yüzde" : `Tutar (${event.currency})`}
          inputMode={rule.mode === "percent" ? "numeric" : "decimal"}
          autoComplete="off"
          value={rule.value}
          error={error}
          hint={`Bilet fiyatı ${formatMoney(event.price)} ${event.currency}.`}
          onChange={(change) => update({ value: change.target.value })}
        />
      </div>
      <dl className="panel__summary">
        <dt>Üst sınır</dt>
        <dd data-testid="resale-cap">
          {result.cap === undefined
            ? "—"
            : `${formatMoney(result.cap)} ${event.currency} (fiyatın %${capPercent(result.cap, event.price)})`}
        </dd>
        <dt>Devir sınırı</dt>
        <dd>En çok {event.max_transfers ?? 3} devir</dd>
      </dl>
      <Button type="submit" disabled={saving || !changed}>
        {saving ? "Kaydediliyor…" : "Kuralı kaydet"}
      </Button>
    </form>
  );
}

/**
 * Edit the resale cap of a draft event. After minting the rule is in the
 * tickets' terms and the API refuses changes (409), so only drafts are listed.
 */
export function ResaleRuleEditor({ api, events, onSaved }) {
  const drafts = events.filter((event) => event.status === "draft");
  const [selectedId, setSelectedId] = useState("");
  const selected = drafts.find((event) => event.id === selectedId) ?? drafts[0];

  if (!selected) {
    return <p className="panel__hint">Kural yalnızca taslak etkinliklerde değişir; taslak etkinlik yok.</p>;
  }
  return (
    <div className="panel__resale">
      <SelectField
        id="resale-event"
        label="Etkinlik"
        options={drafts.map((event) => ({ value: event.id, label: event.name }))}
        value={selected.id}
        onChange={(change) => setSelectedId(change.target.value)}
      />
      {/* Keyed by event and price only: a saved cap coming back from the list keeps the form (and its notice). */}
      <RuleForm key={`${selected.id}:${selected.price}`} api={api} event={selected} onSaved={onSaved} />
      <p className="panel__hint">Mint başladıktan sonra kural biletlere yazılır ve değiştirilemez.</p>
    </div>
  );
}
