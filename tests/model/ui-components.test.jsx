// @vitest-environment jsdom
// MODEL-11: Button and Card render accessible, themed markup.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUTTON_SIZES, BUTTON_VARIANTS, Button, Card } from "../../packages/ui/src/index.js";

afterEach(cleanup);

describe("Button", () => {
  it("renders a primary md button that does not submit forms by default", () => {
    render(<Button>Mint</Button>);
    const button = screen.getByRole("button", { name: "Mint" });
    expect(button.getAttribute("type")).toBe("button");
    expect(button.className).toBe("ct-button ct-button--primary ct-button--md");
  });

  it.each(BUTTON_VARIANTS)("applies the %s variant class", (variant) => {
    render(<Button variant={variant}>Go</Button>);
    expect(screen.getByRole("button").classList.contains(`ct-button--${variant}`)).toBe(true);
  });

  it.each(BUTTON_SIZES)("applies the %s size class", (size) => {
    render(<Button size={size}>Go</Button>);
    expect(screen.getByRole("button").classList.contains(`ct-button--${size}`)).toBe(true);
  });

  it("supports full width, extra classes and submit type", () => {
    render(
      <Button fullWidth className="extra" type="submit">
        Save
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Save" });
    expect(button.classList.contains("ct-button--full")).toBe(true);
    expect(button.classList.contains("extra")).toBe(true);
    expect(button.getAttribute("type")).toBe("submit");
  });

  it("calls onClick and forwards refs and aria attributes", () => {
    const onClick = vi.fn();
    const ref = createRef();
    render(
      <Button onClick={onClick} ref={ref} aria-describedby="hint">
        Scan
      </Button>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Scan" }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(ref.current).toBe(screen.getByRole("button"));
    expect(ref.current.getAttribute("aria-describedby")).toBe("hint");
  });

  it("does not fire onClick when disabled", () => {
    const onClick = vi.fn();
    render(
      <Button onClick={onClick} disabled>
        Mint
      </Button>,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(onClick).not.toHaveBeenCalled();
  });

  it("rejects unknown variants and sizes", () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<Button variant="ghost">x</Button>)).toThrow(/unknown variant/);
    expect(() => render(<Button size="xl">x</Button>)).toThrow(/unknown size/);
    quiet.mockRestore();
  });
});

describe("Card", () => {
  it("renders a region labelled by its title", () => {
    render(<Card title="Spring Fest 2027">300 tickets</Card>);
    const region = screen.getByRole("region", { name: "Spring Fest 2027" });
    expect(region.tagName).toBe("SECTION");
    expect(region.className).toBe("ct-card");
    expect(screen.getByRole("heading", { level: 2, name: "Spring Fest 2027" })).toBeTruthy();
    expect(region.textContent).toContain("300 tickets");
  });

  it("supports heading level, footer, element and extra props", () => {
    render(
      <Card title="Gate" headingLevel={3} footer="Last sync 18:02" as="article" data-testid="c">
        body
      </Card>,
    );
    const card = screen.getByTestId("c");
    expect(card.tagName).toBe("ARTICLE");
    expect(screen.getByRole("heading", { level: 3, name: "Gate" })).toBeTruthy();
    expect(card.querySelector(".ct-card__footer").textContent).toBe("Last sync 18:02");
  });

  it("renders without a title or label", () => {
    render(<Card data-testid="plain">content</Card>);
    const card = screen.getByTestId("plain");
    expect(card.hasAttribute("aria-labelledby")).toBe(false);
    expect(card.querySelector("h2")).toBeNull();
  });

  it("gives each titled card a unique label", () => {
    render(
      <>
        <Card title="A">a</Card>
        <Card title="B">b</Card>
      </>,
    );
    expect(screen.getByRole("region", { name: "A" })).not.toBe(
      screen.getByRole("region", { name: "B" }),
    );
  });

  it("rejects invalid heading levels", () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<Card title="x" headingLevel={7} />)).toThrow(/headingLevel/);
    quiet.mockRestore();
  });
});
