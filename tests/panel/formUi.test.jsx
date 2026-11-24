// @vitest-environment jsdom
// PANEL-03: form UI across the panel. Every control has a visible label, errors
// and hints are announced with the field, the right keyboard opens on a phone,
// and submitting works from the keyboard and reports progress.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../apps/organizer-panel/src/App.jsx";
import { createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import { EventForm } from "../../apps/organizer-panel/src/events/EventForm.jsx";
import { QUIET, seededApi } from "./panelSetup.js";

afterEach(cleanup);

function described(control) {
  return (control.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? `(missing #${id})`);
}

function visibleLabel(control) {
  if (control.labels?.length) return [...control.labels].map((l) => l.textContent.trim()).join(" ");
  return control.getAttribute("aria-label") ?? "";
}

async function fullPanel() {
  const { api } = await seededApi();
  render(<App api={api} {...QUIET} />);
  await act(async () => {});
  for (const name of ["Etkinlik detayı", "Bilet atama", "Kayıp bilet", "Yeniden satış kuralı", "Bilet mint"]) {
    const select = within(screen.getByRole("region", { name })).queryByLabelText("Etkinlik");
    if (!select) continue;
    const wanted = name === "Bilet mint" || name === "Yeniden satış kuralı" ? /Caz/ : /Bahar/;
    const option = [...select.options].find((o) => wanted.test(o.text));
    if (option) fireEvent.change(select, { target: { value: option.value } });
  }
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

describe("every control in the panel", () => {
  it("has a label the user can see (not only a placeholder)", async () => {
    await fullPanel();
    const controls = document.querySelectorAll("main input, main select, main textarea");
    expect(controls.length).toBeGreaterThan(10);
    for (const control of controls) {
      const label = visibleLabel(control);
      expect(label, control.outerHTML.slice(0, 120)).not.toBe("");
      expect(label).not.toBe(control.getAttribute("placeholder"));
    }
  });

  it("links every hint to its field", async () => {
    await fullPanel();
    const hints = document.querySelectorAll("main .ct-field__hint");
    expect(hints.length).toBeGreaterThan(3);
    for (const hint of hints) {
      const field = hint.closest(".ct-field").querySelector("input, select, textarea");
      expect(described(field)).toContain(hint.textContent);
    }
  });

  it("gives every button a name and a type, so none submits by accident", async () => {
    await fullPanel();
    for (const button of document.querySelectorAll("main button")) {
      expect(button.textContent.trim() || button.getAttribute("aria-label"), button.outerHTML).toBeTruthy();
      expect(["button", "submit"]).toContain(button.getAttribute("type"));
    }
  });
});

describe("the event form", () => {
  function renderForm(api = createMockApi()) {
    render(<EventForm api={api} />);
    return api;
  }

  function fill(values) {
    for (const [label, value] of Object.entries(values)) {
      fireEvent.change(screen.getByLabelText(label, { exact: false }), { target: { value } });
    }
  }

  const VALID = {
    "Etkinlik adı": "Bahar Şenliği",
    Başlangıç: "2027-05-14T18:00",
    Bitiş: "2027-05-14T23:00",
    Kapasite: "120",
    Fiyat: "250",
    "Yeniden satış üst sınırı": "250",
  };

  it("opens the number keyboard on phones for numbers and money", () => {
    renderForm();
    expect(screen.getByLabelText("Kapasite", { exact: false }).getAttribute("inputmode")).toBe("numeric");
    expect(screen.getByLabelText("Fiyat", { exact: false }).getAttribute("inputmode")).toBe("decimal");
    expect(screen.getByLabelText("Yeniden satış üst sınırı", { exact: false }).getAttribute("inputmode")).toBe(
      "decimal",
    );
    expect(screen.getByLabelText("Başlangıç", { exact: false }).getAttribute("type")).toBe("datetime-local");
  });

  it("marks required fields for assistive tech and only visually with the star", () => {
    renderForm();
    const name = screen.getByLabelText("Etkinlik adı", { exact: false });
    expect(name.required).toBe(true);
    const star = name.labels[0].querySelector(".ct-field__required");
    expect(star.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByLabelText("Mekân").required).toBe(false);
  });

  it("announces each error with its field and keeps the hint", () => {
    renderForm();
    fill({ ...VALID, Kapasite: "301" });
    fireEvent.submit(screen.getByRole("form", { name: "Yeni etkinlik" }));
    const capacity = screen.getByLabelText("Kapasite", { exact: false });
    expect(capacity.getAttribute("aria-invalid")).toBe("true");
    const texts = described(capacity);
    expect(texts[0]).toBe("En çok 300 bilet.");
    expect(texts[1]).toMatch(/300/);
    expect(document.activeElement).toBe(capacity);
    expect(screen.getByRole("alert").textContent).toContain("Formda 1 hata var.");
    // Fixing the value clears the error state at once.
    fireEvent.change(capacity, { target: { value: "300" } });
    expect(capacity.getAttribute("aria-invalid")).toBeNull();
    expect(described(capacity)).toEqual(["En çok 300 bilet."]);
  });

  it("submits with the keyboard (Enter in a field submits the form)", async () => {
    const api = renderForm();
    fill(VALID);
    const form = screen.getByRole("form", { name: "Yeni etkinlik" });
    await act(async () => {
      form.requestSubmit();
    });
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Etkinlik oluşturuldu."));
    expect((await api.listEvents()).map((e) => e.name)).toEqual(["Bahar Şenliği"]);
  });

  it("is marked busy while the request runs", async () => {
    let release;
    const api = createMockApi();
    const slow = {
      ...api,
      createEvent: (input) =>
        new Promise((resolve, reject) => {
          release = () => api.createEvent(input).then(resolve, reject);
        }),
    };
    renderForm(slow);
    fill(VALID);
    const form = screen.getByRole("form", { name: "Yeni etkinlik" });
    await act(async () => {
      fireEvent.submit(form);
    });
    expect(form.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("button", { name: "Oluşturuluyor…" }).disabled).toBe(true);
    await act(async () => {
      release();
    });
    await waitFor(() => expect(form.getAttribute("aria-busy")).toBeNull());
  });

  it("puts the first wrong field in view on a small screen when several are wrong", () => {
    renderForm();
    fill({ ...VALID, "Etkinlik adı": "", Fiyat: "abc" });
    fireEvent.submit(screen.getByRole("form", { name: "Yeni etkinlik" }));
    expect(document.activeElement).toBe(screen.getByLabelText("Etkinlik adı", { exact: false }));
    const invalid = [...document.querySelectorAll("[aria-invalid='true']")].map((c) => c.id);
    expect(invalid).toEqual(["event-name", "event-price"]);
  });
});
