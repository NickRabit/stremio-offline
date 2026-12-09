import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Carousel } from "./carousel";
import { setLocale } from "./i18n";
import { applyUiScale } from "./ui-scale";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  applyUiScale(1);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const defineSize = (element: HTMLElement, name: "scrollWidth" | "clientWidth" | "offsetWidth", value: number) => {
  Object.defineProperty(element, name, { configurable: true, value });
};

const pointer = (type: string, clientX: number, clientY: number, pointerType = "mouse") => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0 });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  Object.defineProperty(event, "pointerId", { value: 7 });
  return event;
};

const renderCarousel = async ({ drag = true, arrows = true, overflows = true }: {
  drag?: boolean;
  arrows?: boolean;
  overflows?: boolean;
} = {}) => {
  const strip = createRef<HTMLDivElement>();
  const onCardClick = vi.fn();
  await act(async () => {
    root.render(<Carousel strip={strip} drag={drag} arrows={arrows}>
      <div ref={strip} className="test-strip">
        {[0, 1, 2, 3].map((index) => <button type="button" key={index} onClick={onCardClick}>
          <img alt=""/>
          {index === 0 && <span className="browse-menu">menu</span>}
        </button>)}
      </div>
    </Carousel>);
  });
  const element = strip.current!;
  const cards = element.querySelectorAll<HTMLElement>("button");
  defineSize(element, "scrollWidth", overflows ? 400 : 100);
  defineSize(element, "clientWidth", 100);
  defineSize(cards[0]!, "offsetWidth", 40);
  const scrollBy = vi.fn();
  Object.defineProperty(element, "scrollBy", { configurable: true, value: scrollBy });
  Object.defineProperty(element, "setPointerCapture", { configurable: true, value: vi.fn() });
  Object.defineProperty(element, "releasePointerCapture", { configurable: true, value: vi.fn() });
  await act(async () => { element.dispatchEvent(new Event("scroll")); });
  return { strip: element, cards, onCardClick, scrollBy };
};

const move = async (x: number, y: number) => {
  await act(async () => { window.dispatchEvent(pointer("pointermove", x, y)); });
};

const release = async (x: number, y: number) => {
  await act(async () => { window.dispatchEvent(pointer("pointerup", x, y)); });
};

const dragCards = async (cards: NodeListOf<HTMLElement>) => {
  await act(async () => { cards[0]!.dispatchEvent(pointer("pointerdown", 200, 100)); });
  await move(180, 100);
  await move(160, 100);
  // The browser emits the click in the same task as pointerup, before the zero-delay suppressor
  // expires. Keep both synthetic events in one act so a flushed timer cannot change the sequence.
  await act(async () => {
    window.dispatchEvent(pointer("pointerup", 160, 100));
    cards[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
};

it("drags sideways without activating the card", async () => {
  const { strip, cards, onCardClick } = await renderCarousel();
  await dragCards(cards);
  expect(strip.scrollLeft).toBe(40);
  expect(onCardClick).not.toHaveBeenCalled();
  expect(strip.classList.contains("carousel-dragging")).toBe(false);
});

it("leaves a click below the drag threshold alone", async () => {
  const { strip, cards, onCardClick } = await renderCarousel();
  await act(async () => { cards[0]!.dispatchEvent(pointer("pointerdown", 200, 100)); });
  await move(197, 100);
  await release(197, 100);
  await act(async () => { cards[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
  expect(strip.scrollLeft).toBe(0);
  expect(onCardClick).toHaveBeenCalledTimes(1);
});

it("allows a genuine click after a drag", async () => {
  const { cards, onCardClick } = await renderCarousel();
  await dragCards(cards);
  await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 0)); });
  await act(async () => { cards[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
  expect(onCardClick).toHaveBeenCalledTimes(1);
});

it("ignores touch and pen pointers", async () => {
  const { strip, cards } = await renderCarousel();
  for (const pointerType of ["touch", "pen"]) {
    await act(async () => { cards[0]!.dispatchEvent(pointer("pointerdown", 200, 100, pointerType)); });
    await move(160, 100);
    await release(160, 100);
    expect(strip.scrollLeft).toBe(0);
  }
});

it("does not start from the card menu", async () => {
  const { strip, cards } = await renderCarousel();
  const menu = cards[0]!.querySelector<HTMLElement>(".browse-menu")!;
  await act(async () => { menu.dispatchEvent(pointer("pointerdown", 200, 100)); });
  await move(160, 100);
  await release(160, 100);
  expect(strip.scrollLeft).toBe(0);
});

it("shows each arrow only when its direction can move", async () => {
  const plain = await renderCarousel({ overflows: false });
  expect(plain.strip.parentElement!.querySelector<HTMLElement>(".carousel-arrow.previous")!.hasAttribute("hidden")).toBe(true);
  expect(plain.strip.parentElement!.querySelector<HTMLElement>(".carousel-arrow.next")!.hasAttribute("hidden")).toBe(true);

  await act(async () => root.unmount());
  root = createRoot(host);
  const { strip, scrollBy } = await renderCarousel();
  const previous = strip.parentElement!.querySelector<HTMLButtonElement>(".carousel-arrow.previous")!;
  const next = strip.parentElement!.querySelector<HTMLButtonElement>(".carousel-arrow.next")!;
  expect(previous.hasAttribute("hidden")).toBe(true);
  expect(next.hasAttribute("hidden")).toBe(false);

  await act(async () => { next.click(); });
  expect(scrollBy).toHaveBeenCalledWith(expect.objectContaining({ left: 60 }));

  await act(async () => {
    strip.scrollLeft = 300;
    strip.dispatchEvent(new Event("scroll"));
  });
  expect(next.hasAttribute("hidden")).toBe(true);
  expect(previous.hasAttribute("hidden")).toBe(false);
});

it("leaves a drag-disabled strip untouched", async () => {
  const { strip, cards } = await renderCarousel({ drag: false });
  await act(async () => { cards[0]!.dispatchEvent(pointer("pointerdown", 200, 100)); });
  await move(160, 100);
  await release(160, 100);
  expect(strip.scrollLeft).toBe(0);
});

it("prevents image dragging inside the strip", async () => {
  const { strip } = await renderCarousel();
  const image = strip.querySelector("img")!;
  const event = new Event("dragstart", { bubbles: true, cancelable: true });
  image.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
});
