import { Button, Notice, SelectField, TextField } from "@campus-tickets/ui";
import { useState } from "react";
import { ApiError } from "../api/mockApi.js";
import { formatMoney } from "./money.js";
import {
  CURRENCIES,
  EMPTY_EVENT_FORM,
  FIELD_BY_POINTER,
  MAX_CAPACITY,
  validateEventForm,
} from "./validateEvent.js";

const FIELD_ORDER = Object.values(FIELD_BY_POINTER);
const fieldId = (field) => `event-${field}`;

function toFieldErrors(entries) {
  const fieldErrors = {};
  const other = [];
  for (const { pointer, message } of entries) {
    const field = FIELD_BY_POINTER[pointer];
    if (field && !fieldErrors[field]) fieldErrors[field] = message;
    else if (!field) other.push(message);
  }
  return { fieldErrors, other };
}

function focusFirstInvalid(fieldErrors) {
  const first = FIELD_ORDER.find((field) => fieldErrors[field]);
  if (first) document.getElementById(fieldId(first))?.focus();
}

/** Event creation form: capacity, price and resale cap, validated before submit. */
export function EventForm({ api, onCreated }) {
  const [values, setValues] = useState(EMPTY_EVENT_FORM);
  const [fieldErrors, setFieldErrors] = useState({});
  const [notice, setNotice] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  const bind = (field) => ({
    id: fieldId(field),
    value: values[field],
    error: fieldErrors[field],
    onChange: (event) => {
      const value = event.target.value;
      setValues((current) => ({ ...current, [field]: value }));
      setFieldErrors((current) => {
        if (!(field in current)) return current;
        const next = { ...current };
        delete next[field];
        return next;
      });
    },
  });

  function showErrors(fieldErrorsToShow, other = []) {
    setFieldErrors(fieldErrorsToShow);
    const count = Object.keys(fieldErrorsToShow).length + other.length;
    setNotice({
      tone: "danger",
      title: `Formda ${count} hata var.`,
      message: other.join(" ") || "İşaretli alanları düzeltin.",
    });
    focusFirstInvalid(fieldErrorsToShow);
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (submitting) return;
    setNotice(null);
    const { payload, errors } = validateEventForm(values);
    if (!payload) {
      const entries = Object.entries(errors).map(([pointer, error]) => ({ pointer, ...error }));
      showErrors(toFieldErrors(entries).fieldErrors);
      return;
    }
    setSubmitting(true);
    try {
      const created = await api.createEvent(payload);
      setValues(EMPTY_EVENT_FORM);
      setFieldErrors({});
      setNotice({
        tone: "success",
        title: "Etkinlik oluşturuldu.",
        message: `${created.name} · ${created.capacity} bilet · ${formatMoney(created.price)} ${created.currency}`,
      });
      onCreated?.(created);
    } catch (error) {
      if (error instanceof ApiError && error.status === 422) {
        const entries = (error.problem.errors ?? []).map((item) => ({
          pointer: item.field,
          message: item.message,
        }));
        const { fieldErrors: serverErrors, other } = toFieldErrors(entries);
        showErrors(serverErrors, other);
      } else {
        setNotice({
          tone: "danger",
          title: "Etkinlik oluşturulamadı.",
          message: "Sunucuya ulaşılamadı. Tekrar deneyin.",
        });
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} noValidate aria-label="Yeni etkinlik">
      {notice && (
        <Notice tone={notice.tone} title={notice.title} onDismiss={() => setNotice(null)} dismissLabel="Kapat">
          {notice.message}
        </Notice>
      )}
      <TextField label="Etkinlik adı" required autoComplete="off" {...bind("name")} />
      <TextField label="Mekân" autoComplete="off" {...bind("venue")} />
      <div className="panel__row">
        <TextField label="Başlangıç" type="datetime-local" required {...bind("startsAt")} />
        <TextField label="Bitiş" type="datetime-local" required {...bind("endsAt")} />
      </div>
      <TextField
        label="Kapasite"
        type="number"
        inputMode="numeric"
        min={1}
        max={MAX_CAPACITY}
        step={1}
        required
        hint={`En çok ${MAX_CAPACITY} bilet.`}
        {...bind("capacity")}
      />
      <div className="panel__row">
        <TextField
          label="Fiyat"
          inputMode="decimal"
          required
          hint="Ana birimde, ör. 250 veya 250,50."
          {...bind("price")}
        />
        <SelectField
          label="Para birimi"
          required
          options={CURRENCIES.map((code) => ({ value: code, label: code }))}
          {...bind("currency")}
        />
      </div>
      <TextField
        label="Yeniden satış üst sınırı"
        inputMode="decimal"
        required
        hint="Bilet en fazla bu fiyata devredilebilir; fiyatı aşamaz. En çok 3 devir."
        {...bind("resaleCap")}
      />
      <Button type="submit" size="lg" fullWidth disabled={submitting}>
        {submitting ? "Oluşturuluyor…" : "Etkinliği oluştur"}
      </Button>
    </form>
  );
}
