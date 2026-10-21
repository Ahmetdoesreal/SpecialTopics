// @vitest-environment jsdom
// MODEL-12: Notice and form field components are accessible.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NOTICE_TONES, Notice, SelectField, TextField } from "../../packages/ui/src/index.js";

afterEach(cleanup);

describe("Notice", () => {
  it.each([
    ["info", "status"],
    ["success", "status"],
    ["warning", "alert"],
    ["danger", "alert"],
  ])("%s uses role=%s", (tone, role) => {
    render(<Notice tone={tone} title="Başlık">Mesaj</Notice>);
    const notice = screen.getByRole(role);
    expect(notice.classList.contains(`ct-notice--${tone}`)).toBe(true);
    expect(notice.textContent).toContain("Başlık");
    expect(notice.textContent).toContain("Mesaj");
  });

  it("covers every tone", () => {
    expect(NOTICE_TONES).toEqual(["info", "success", "warning", "danger"]);
  });

  it("renders a labelled dismiss button only with onDismiss", () => {
    const onDismiss = vi.fn();
    const { rerender } = render(<Notice title="x" />);
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<Notice title="x" onDismiss={onDismiss} dismissLabel="Kapat" />);
    fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("rejects unknown tones", () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<Notice tone="loud" />)).toThrow(/unknown tone/);
    quiet.mockRestore();
  });
});

describe("TextField", () => {
  it("associates the label with the input", () => {
    render(<TextField label="Kapasite" type="number" min={1} />);
    const input = screen.getByLabelText("Kapasite");
    expect(input.tagName).toBe("INPUT");
    expect(input.getAttribute("type")).toBe("number");
    expect(input.getAttribute("min")).toBe("1");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(input.hasAttribute("aria-describedby")).toBe(false);
  });

  it("links hint and error through aria-describedby and marks invalid", () => {
    render(<TextField id="cap" label="Kapasite" hint="En çok 300" error="Zorunlu alan" />);
    const input = screen.getByLabelText("Kapasite");
    expect(input.getAttribute("aria-describedby")).toBe("cap-hint cap-error");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById("cap-hint").textContent).toBe("En çok 300");
    expect(document.getElementById("cap-error").textContent).toBe("Zorunlu alan");
  });

  it("marks required fields without polluting the accessible name", () => {
    render(<TextField label="Ad" required />);
    const input = screen.getByRole("textbox", { name: "Ad" });
    expect(input.required).toBe(true);
  });

  it("forwards value, onChange and ref to the input", () => {
    const onChange = vi.fn();
    const ref = createRef();
    render(<TextField label="Ad" value="Fest" onChange={onChange} ref={ref} />);
    fireEvent.change(screen.getByLabelText("Ad"), { target: { value: "Fest 2" } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(ref.current).toBe(screen.getByLabelText("Ad"));
  });

  it("gives each unlabelled-id field its own id", () => {
    render(
      <>
        <TextField label="A" />
        <TextField label="B" />
      </>,
    );
    expect(screen.getByLabelText("A").id).not.toBe(screen.getByLabelText("B").id);
  });

  it("requires a label", () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<TextField />)).toThrow(/label is required/);
    quiet.mockRestore();
  });
});

describe("SelectField", () => {
  const options = [
    { value: "TRY", label: "Türk lirası" },
    { value: "EUR", label: "Euro" },
  ];

  it("renders options with an optional placeholder", () => {
    render(<SelectField label="Para birimi" options={options} placeholder="Seçin" />);
    const select = screen.getByRole("combobox", { name: "Para birimi" });
    expect([...select.options].map((o) => [o.value, o.text])).toEqual([
      ["", "Seçin"],
      ["TRY", "Türk lirası"],
      ["EUR", "Euro"],
    ]);
  });

  it("reports changes and errors", () => {
    const onChange = vi.fn();
    render(
      <SelectField label="Para birimi" options={options} error="Geçersiz" onChange={onChange} />,
    );
    const select = screen.getByLabelText("Para birimi");
    fireEvent.change(select, { target: { value: "EUR" } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(select.getAttribute("aria-invalid")).toBe("true");
  });
});
