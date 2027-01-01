// @vitest-environment happy-dom
// On a phone the chart is wider than its scroll container. These mount the
// real chart and point at it; happy-dom has no layout, so the geometry is
// stubbed: the SVG drawn 480 px wide inside a 300 px box that sits 16 px in.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ScoreTimeChart from "@/components/score-time-chart";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BOX_LEFT = 16;
const BOX_WIDTH = 300;
const SVG_WIDTH = 480;

type Matrix = { scale: number; shift: number; inverse: () => Matrix };
const matrix = (scale: number, shift: number): Matrix => ({
  scale,
  shift,
  inverse: () => matrix(1 / scale, -shift / scale),
});
class FakeDOMPoint {
  constructor(
    public x: number,
    public y: number,
  ) {}
  matrixTransform(m: Matrix) {
    return new FakeDOMPoint(this.x * m.scale + m.shift, this.y);
  }
}

/** The callback of every element still observed; a test calls it to resize. */
const observed = new Map<Element, () => void>();
class FakeResizeObserver {
  private seen: Element[] = [];
  constructor(private callback: () => void) {}
  observe(el: Element) {
    this.seen.push(el);
    observed.set(el, this.callback);
  }
  disconnect() {
    this.seen.forEach((el) => observed.delete(el));
  }
}

let container: HTMLDivElement;
let root: Root;
let svg: SVGSVGElement;
let box: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("DOMPoint", FakeDOMPoint);
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <ScoreTimeChart
        series={[
          {
            playerId: "alice",
            name: "alice",
            image: null,
            points: [
              { t: "2026-08-01T00:00:00.000Z", score: 10 },
              { t: "2026-08-01T08:00:00.000Z", score: 90 },
            ],
          },
        ]}
      />,
    ),
  );
  svg = container.querySelector("svg")!;
  box = svg.parentElement!;
  box.getBoundingClientRect = () => new DOMRect(BOX_LEFT, 0, BOX_WIDTH, 200);
  Object.defineProperty(box, "clientWidth", { value: BOX_WIDTH });
  setOuterWidth(BOX_WIDTH);
  const drawn = SVG_WIDTH / svg.viewBox.baseVal.width;
  svg.getScreenCTM = () => matrix(drawn, BOX_LEFT - box.scrollLeft) as unknown as DOMMatrix;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const setOuterWidth = (value: number) =>
  Object.defineProperty(box, "offsetWidth", { value, configurable: true });

/** A tap `visible` px from the left edge of the part on screen. */
const tap = (visible: number) =>
  act(() => {
    const at = { bubbles: true, clientX: BOX_LEFT + visible, clientY: 50 };
    svg.dispatchEvent(new PointerEvent("pointerout", at)); // the finger lifts
    svg.dispatchEvent(new MouseEvent("click", at));
  });
const readout = () => box.querySelector<HTMLElement>(":scope > div");

describe("ScoreTimeChart on a touch screen", () => {
  it("leaves finger drags to the browser, so they scroll", () => {
    expect(svg.getAttribute("class")).not.toMatch(/\btouch-/);
  });

  it("shows the scores at a tap, and keeps them up after the finger lifts", () => {
    expect(readout()).toBeNull();
    tap(150);
    expect(readout()?.textContent).toContain("alice");
  });

  it("clears the scores when the pointer leaves", () => {
    tap(150);
    expect(readout()).not.toBeNull();
    act(() => void svg.dispatchEvent(new PointerEvent("pointerout", { bubbles: true })));
    expect(readout()).toBeNull();
  });

  it("clears the scores when the chart is resized, and a new tap brings them back", () => {
    tap(150);
    expect(readout()).not.toBeNull();
    setOuterWidth(BOX_WIDTH + 200);
    act(() => observed.get(box)?.());
    expect(readout()).toBeNull();
    tap(150);
    expect(readout()).not.toBeNull();
  });

  it("keeps the scores when a scrollbar narrows the inside of the box but not the box", () => {
    setOuterWidth(BOX_WIDTH + 200);
    act(() => observed.get(box)?.());
    tap(150);
    act(() => observed.get(box)?.());
    expect(readout()).not.toBeNull();
  });

  it("clears the scores when the chart is scrolled under the pointer", () => {
    tap(150);
    expect(readout()).not.toBeNull();
    act(() => void box.dispatchEvent(new Event("scroll")));
    expect(readout()).toBeNull();
  });

  it("puts the readout at the tapped spot of a scrolled chart, on the side with room on screen", () => {
    box.scrollLeft = 180;
    tap(120);
    // 62% of the way along the drawing, yet only 40% across the screen.
    expect(parseFloat(readout()!.style.left)).toBeCloseTo(300);
    expect(readout()!.style.transform).toBe("translateX(10px)");

    tap(240);
    expect(parseFloat(readout()!.style.left)).toBeCloseTo(420);
    expect(readout()!.style.transform).toBe("translateX(calc(-100% - 10px))");
  });

  it("keeps the readout inside the part on screen", () => {
    box.scrollLeft = 180;
    tap(90);
    expect(readout()!.style.maxWidth).toMatch(/^min\(240px, calc\(70(\.0+\d*)?% - 10px\)\)$/);
  });
});
