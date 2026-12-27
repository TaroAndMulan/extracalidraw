/**
 * Sharing the view (page, pan & zoom) between the people in a paper.
 *
 * - **Screens differ.** A view is sent as an area of the page (scene
 *   bounds); every screen fits that area in ("contain") between its toolbars
 *   (`freeArea`), so everyone sees at least what the person who moved it
 *   sees.
 * - **Everyone sees what's written.** A screen of another shape shows more
 *   than the shared area (a tablet, above and below a laptop's). When
 *   someone writes there, the area slides to it (`SharedArea.reveal`): the
 *   others' views follow, the writer's page stays still.
 * - **No drift.** In "together" mode anyone moves the view. If each move
 *   sent the mover's whole screen, a tall tablet following a wide laptop
 *   (and back) would zoom out a little more on every hand-over. Instead the
 *   shared area keeps its place on each screen (`SharedArea`): panning or
 *   zooming moves the area with the page, and that is what's sent.
 * - **One order.** Two people moving at once would each end up where the
 *   other was. The server numbers every move (`seq`); while a move of ours
 *   is on its way, others' moves wait, and only moves newer than ours are
 *   shown (`SharedViewTracker`). Everyone ends where the server's last move
 *   is.
 * - **Smooth.** Others' moves glide over a few frames (`ViewAnimator`)
 *   instead of jumping ten times a second.
 */

import { MAX_ZOOM, MIN_ZOOM, easeOut } from "@excalidraw/common";

import type {
  AppState,
  ExcalidrawImperativeAPI,
  NormalizedZoomValue,
} from "@excalidraw/excalidraw/types";

import type {
  SceneBounds,
  SharedView,
} from "../../../whiteboard-server/src/protocol";

export interface View {
  scrollX: number;
  scrollY: number;
  zoom: number;
}

export interface Size {
  width: number;
  height: number;
}

/** a rectangle on the canvas, in CSS pixels: [left, top, right, bottom] */
export type ScreenRect = readonly [number, number, number, number];

export const viewOf = (
  appState: Pick<AppState, "scrollX" | "scrollY" | "zoom">,
): View => ({
  scrollX: appState.scrollX,
  scrollY: appState.scrollY,
  zoom: appState.zoom.value,
});

export const toAppState = (view: View) => ({
  scrollX: view.scrollX,
  scrollY: view.scrollY,
  zoom: { value: view.zoom as NormalizedZoomValue },
});

/** what a view shows of the page */
export const visibleBounds = (view: View, size: Size): SceneBounds => [
  -view.scrollX,
  -view.scrollY,
  -view.scrollX + size.width / view.zoom,
  -view.scrollY + size.height / view.zoom,
];

/** where an area of the page is on the screen */
export const toScreen = (bounds: SceneBounds, view: View): ScreenRect => [
  (bounds[0] + view.scrollX) * view.zoom,
  (bounds[1] + view.scrollY) * view.zoom,
  (bounds[2] + view.scrollX) * view.zoom,
  (bounds[3] + view.scrollY) * view.zoom,
];

/** the area of the page under a rectangle of the screen */
export const toScene = (rect: ScreenRect, view: View): SceneBounds => [
  rect[0] / view.zoom - view.scrollX,
  rect[1] / view.zoom - view.scrollY,
  rect[2] / view.zoom - view.scrollX,
  rect[3] / view.zoom - view.scrollY,
];

const clampZoom = (zoom: number) =>
  Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

export const wholeScreen = (size: Size): ScreenRect => [
  0,
  0,
  size.width,
  size.height,
];

/** space between the toolbars and the shared area */
const TOOLBAR_GAP_PX = 8;

/** the part of the screen between the toolbars at the top and the bottom
 * (`top`, `bottom`: how far they reach into it) */
export const freeArea = (
  size: Size,
  { top, bottom }: { top: number; bottom: number },
): ScreenRect => {
  const from = top > 0 ? top + TOOLBAR_GAP_PX : 0;
  const to = size.height - (bottom > 0 ? bottom + TOOLBAR_GAP_PX : 0);
  // a tiny screen (or embed) that is mostly toolbars: better under them
  // than far too small
  return to - from < size.height / 2
    ? wholeScreen(size)
    : [0, from, size.width, to];
};

/** where something goes in the space left around it, horizontally and
 * vertically: 0 at the left/top, 1 at the right/bottom */
type Align = readonly [number, number];
const CENTERED: Align = [0.5, 0.5];

/** the view that shows all of `bounds` in a part of the screen ("contain"),
 * centered unless told otherwise */
export const fitView = (
  bounds: SceneBounds,
  screen: ScreenRect,
  align: Align = CENTERED,
): View => {
  const width = Math.max(bounds[2] - bounds[0], 1e-6);
  const height = Math.max(bounds[3] - bounds[1], 1e-6);
  const screenWidth = screen[2] - screen[0];
  const screenHeight = screen[3] - screen[1];
  const zoom = clampZoom(Math.min(screenWidth / width, screenHeight / height));
  const left = screen[0] + (screenWidth - width * zoom) * align[0];
  const top = screen[1] + (screenHeight - height * zoom) * align[1];
  return {
    zoom,
    scrollX: left / zoom - bounds[0],
    scrollY: top / zoom - bounds[1],
  };
};

const close = (a: number, b: number) =>
  Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

export const sameView = (a: View, b: View) =>
  close(a.scrollX, b.scrollX) &&
  close(a.scrollY, b.scrollY) &&
  close(a.zoom, b.zoom);

/**
 * a view between two others (`factor` 0 → `from`, 1 → `to`): zoom changes
 * geometrically and the pan follows it, so a zoom around a point looks like
 * one (as Excalidraw's own animations do)
 */
export const interpolateView = (from: View, to: View, factor: number): View => {
  if (factor >= 1) {
    return { ...to };
  }
  const zoom = from.zoom * Math.pow(to.zoom / from.zoom, factor);
  const m = close(from.zoom, to.zoom)
    ? factor
    : (zoom - from.zoom) / (to.zoom - from.zoom);
  return {
    zoom,
    scrollX:
      ((1 - m) * from.scrollX * from.zoom + m * to.scrollX * to.zoom) / zoom,
    scrollY:
      ((1 - m) * from.scrollY * from.zoom + m * to.scrollY * to.zoom) / zoom,
  };
};

/** when the area slides to where someone writes, it goes this much further
 * (of its size), so that it doesn't slide again with every letter… */
const REVEAL_MARGIN = 0.15;
/** …and at least this much */
const REVEAL_MIN_MARGIN_PX = 12;

/** where a stretch `from`–`to` starts once it's slid to contain `at`,
 * within `min`–`max` unless `at` itself is beyond */
const slideTo = (
  at: number,
  from: number,
  to: number,
  min: number,
  max: number,
) => {
  if (at >= from && at <= to) {
    return from;
  }
  const size = to - from;
  const margin = size * REVEAL_MARGIN;
  return at < from
    ? Math.max(at - margin, Math.min(min, at - REVEAL_MIN_MARGIN_PX))
    : Math.min(at + margin, Math.max(max, at + REVEAL_MIN_MARGIN_PX)) - size;
};

/** see `Align`: of a stretch of `size` starting at `from` */
const alignOf = (from: number, size: number, min: number, max: number) => {
  const space = max - min - size;
  return space > 1 ? Math.min(1, Math.max(0, (from - min) / space)) : 0.5;
};

/**
 * The shared area of the page and where it is on this screen. Showing
 * someone else's area fits it in; moving the view ourselves keeps the area
 * where it is on the screen, so it moves (and zooms) with the page.
 *
 * `free` is the part of the screen between the toolbars (`freeArea`).
 */
export class SharedArea {
  /** where the shared area is on this screen; `null`: not known yet */
  private rect: ScreenRect | null = null;
  /** where it goes on a screen that has space left around it: in the middle,
   * until it slid to where we write — then it stays there, so that the page
   * doesn't jump back when someone moves it a little */
  private align: Align = CENTERED;

  /** shows an area: the view to go to */
  show(bounds: SceneBounds, free: ScreenRect): View {
    const view = fitView(bounds, free, this.align);
    this.rect = toScreen(bounds, view);
    return view;
  }

  /** the area under the shared rectangle in a view (after we moved it) */
  boundsIn(view: View, free: ScreenRect): SceneBounds {
    return toScene(this.rect ?? free, view);
  }

  /** the screen changed size: shows the same area again */
  resize(view: View, free: ScreenRect): View {
    return this.show(this.boundsIn(view, free), free);
  }

  /** from now on, what we see (between the toolbars) is what we share */
  reset(free: ScreenRect) {
    this.rect = free;
    this.align = CENTERED;
  }

  /** whether the others see a spot of this screen too */
  covers(x: number, y: number) {
    const { rect } = this;
    return (
      !rect || (x >= rect[0] && y >= rect[1] && x <= rect[2] && y <= rect[3])
    );
  }

  /** slides the area (not the page) to a spot of this screen that the
   * others don't see */
  reveal(x: number, y: number, free: ScreenRect) {
    if (!this.rect || this.covers(x, y)) {
      return;
    }
    const [left, top, right, bottom] = this.rect;
    const width = right - left;
    const height = bottom - top;
    const newLeft = slideTo(x, left, right, free[0], free[2]);
    const newTop = slideTo(y, top, bottom, free[1], free[3]);
    this.rect = [newLeft, newTop, newLeft + width, newTop + height];
    this.align = [
      alignOf(newLeft, width, free[0], free[2]),
      alignOf(newTop, height, free[1], free[3]),
    ];
  }
}

/**
 * Orders the moves of the shared view. The server numbers each move (`seq`)
 * and sends them out in that order; it acknowledges ours in the same order.
 * So anything that arrives while a move of ours is on its way was numbered
 * before it — showing it would undo ours here only — and anything after our
 * move's acknowledgement is newer.
 */
export class SharedViewTracker {
  /** the newest move the server numbered (ours or someone else's) */
  latest: SharedView | null = null;
  /** our moves on their way, oldest first */
  private sending: Omit<SharedView, "seq">[] = [];
  /** the newest of others' moves that arrived meanwhile */
  private waiting: SharedView | null = null;

  /** (re)joined the paper: the server's current view */
  reset(latest: SharedView | null) {
    this.latest = latest;
    this.sending = [];
    this.waiting = null;
  }

  get isSending() {
    return this.sending.length > 0;
  }

  sent(view: Omit<SharedView, "seq">) {
    this.sending.push(view);
  }

  /** the server numbered our oldest move (`null`: refused it); returns
   * someone else's move to show now, if there is a newer one */
  acked(seq: number | null): SharedView | null {
    const view = this.sending.shift();
    if (view && seq !== null) {
      this.remember({ ...view, seq });
    }
    if (this.sending.length || !this.waiting) {
      return null;
    }
    const waiting = this.waiting;
    this.waiting = null;
    return this.remember(waiting) ? waiting : null;
  }

  /** someone else moved the view: returns it when it should be shown now */
  received(view: SharedView): SharedView | null {
    if (this.sending.length) {
      if (!this.waiting || view.seq > this.waiting.seq) {
        this.waiting = view;
      }
      return null;
    }
    return this.remember(view) ? view : null;
  }

  private remember(view: SharedView) {
    if (this.latest && view.seq <= this.latest.seq) {
      return false;
    }
    this.latest = view;
    return true;
  }
}

type API = Pick<ExcalidrawImperativeAPI, "getAppState" | "updateScene">;

/** how many views we set are remembered, to recognize them when the editor
 * reports them back (frames of an animation may be reported late) */
const EXPECTED_VIEWS = 8;

/**
 * Moves the editor's view for others' moves: jumps, or glides over a few
 * frames. Remembers the views it set, so that the editor reporting them
 * back (`onScrollChange`) isn't taken for the user moving the view.
 */
export class ViewAnimator {
  private frame: number | null = null;
  private expected: View[] = [];
  private cacheIgnoresZoom = false;

  constructor(private getAPI: () => API | null) {}

  /** whether the editor is at a view set here (not moved by the user) */
  isExpected(view: View) {
    return this.expected.some((expected) => sameView(expected, view));
  }

  /** a view the editor is about to report that isn't the user's doing */
  expect(view: View) {
    this.expected.push(view);
    if (this.expected.length > EXPECTED_VIEWS) {
      this.expected.shift();
    }
  }

  get isAnimating() {
    return this.frame !== null;
  }

  /** goes to a view: at once (`duration` 0) or gliding */
  go(target: View, duration: number) {
    const api = this.getAPI();
    if (!api) {
      return;
    }
    // continue from the last view set here unless the user moved since (the
    // editor applies views a little later, so its own may lag behind)
    const current = viewOf(api.getAppState());
    const start =
      this.isExpected(current) && this.expected.length
        ? this.expected[this.expected.length - 1]
        : current;
    this.stop();
    if (duration <= 0 || sameView(start, target)) {
      this.set(api, target);
      return;
    }
    const startedAt = performance.now();
    const zooms = !close(start.zoom, target.zoom);
    const step = (now: number) => {
      const progress = Math.min(1, (now - startedAt) / duration);
      const done = progress >= 1;
      this.frame = done ? null : requestAnimationFrame(step);
      // while zooming, frames scale cached bitmaps of elements instead of
      // drawing each again (as Excalidraw's own animations do)
      this.set(
        api,
        interpolateView(start, target, easeOut(progress)),
        zooms && !done,
      );
    };
    this.frame = requestAnimationFrame(step);
  }

  /** stops gliding (e.g. the user took over) */
  stop() {
    if (this.frame !== null) {
      cancelAnimationFrame(this.frame);
      this.frame = null;
    }
    if (this.cacheIgnoresZoom) {
      this.cacheIgnoresZoom = false;
      this.getAPI()?.updateScene({
        appState: { shouldCacheIgnoreZoom: false },
      });
    }
  }

  private set(api: API, view: View, cacheIgnoresZoom = false) {
    this.expect(view);
    this.cacheIgnoresZoom = cacheIgnoresZoom;
    api.updateScene({
      appState: {
        ...toAppState(view),
        shouldCacheIgnoreZoom: cacheIgnoresZoom,
      },
    });
  }
}
