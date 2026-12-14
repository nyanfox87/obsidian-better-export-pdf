import type * as electron from "electron";
import { PageSize } from "./constant";

/**
 * Keep wide blocks (tables, display math, diagrams, embeds...) inside the printable width.
 *
 * Chromium clips anything that runs past the right page edge, and the clipped part is lost
 * from the PDF entirely (not even in the text layer). Before printing we lay the export root
 * out at the real printable width, measure every top-level block, and:
 *   1. let long unbreakable words in table cells / math wrap, if that alone is not enough
 *   2. shrink the block with CSS `zoom` (text stays vector and selectable).
 */

const CSS_PX_PER_INCH = 96;
/** Chromium's "default" margins: 1cm (≈0.4in) on each side. */
const DEFAULT_MARGIN_INCH = 1 / 2.54;
/** Shrink down to this before breaking words inside table cells. */
const READABLE_ZOOM = 0.5;
/** A block is considered to fit at this available/needed ratio. */
const FITS = 0.995;
/** Never shrink further than this. */
const MIN_ZOOM = 0.35;
/** Small safety gap for differences between screen and print layout. */
const SAFETY = 0.97;

const FIT_ATTR = "data-bep-fit";

function floorZoom(value: number): number {
  return Math.floor(value * 1000) / 1000;
}

/** A "word" this long (hashes, URLs, base64...) is fine to break anywhere. */
const LONG_TOKEN = 24;

/** Let only the cells holding over-long tokens break; ordinary words stay whole. */
function breakLongTokens(block: HTMLElement): boolean {
  let marked = false;
  block.querySelectorAll<HTMLElement>("td, th").forEach((cell) => {
    const text = cell.textContent ?? "";
    if (text.split(/\s+/).some((word) => word.length > LONG_TOKEN)) {
      cell.classList.add("bep-fit-break");
      marked = true;
    }
  });
  if (marked) {
    block.setAttribute(FIT_ATTR, "");
  }
  return marked;
}
const STYLE_ID = "bep-fit-style";

const FIT_CSS = `
.print .bep-fit-wrap td,
.print .bep-fit-wrap th,
.print .bep-fit-wrap li,
.print .bep-fit-wrap p {
  overflow-wrap: anywhere !important;
  word-break: break-word !important;
}
.print td, .print th {
  overflow-wrap: break-word;
}
.print .bep-fit-break {
  overflow-wrap: anywhere !important;
  word-break: break-all !important;
}
.print img, .print video, .print iframe {
  max-width: 100% !important;
}
.print img {
  height: auto;
}
/* Mermaid zoom buttons and other on-screen controls are useless on paper. */
.print .pele-zoom,
.print .copy-code-button,
.print .edit-block-button,
.print .insta-toc-toolbar-host {
  display: none !important;
}
@media print {
  .print [${FIT_ATTR}] {
    max-width: none;
  }
}
`;

function pageWidthInches(options: electron.PrintToPDFOptions): number {
  const size = options.pageSize;
  let width = 210 / 25.4;
  let height = 297 / 25.4;
  if (typeof size === "string") {
    const mm = PageSize[size];
    if (mm) {
      width = mm[0] / 25.4;
      height = mm[1] / 25.4;
    }
  } else if (size && typeof size === "object") {
    width = Number(size.width) || width;
    height = Number(size.height) || height;
  }
  return options.landscape ? height : width;
}

function horizontalMarginsInches(options: electron.PrintToPDFOptions): number {
  const margins = options.margins as
    | { marginType?: string; left?: number; right?: number }
    | undefined;
  switch (margins?.marginType) {
    case "none":
      return 0;
    case "printableArea":
      return 0.25 * 2;
    case "custom":
      return (Number(margins.left) || 0) + (Number(margins.right) || 0);
    default:
      return DEFAULT_MARGIN_INCH * 2;
  }
}

/** Width of the printable area in CSS px, as Chromium lays the page out. */
export function printableWidthPx(options: electron.PrintToPDFOptions): number {
  const scale = options.scale && options.scale > 0 ? options.scale : 1;
  const inches = pageWidthInches(options) - horizontalMarginsInches(options);
  return Math.max(1, (inches * CSS_PX_PER_INCH) / scale);
}

function ensureStyle(doc: Document) {
  let style = doc.getElementById(STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement("style");
    style.id = STYLE_ID;
    doc.head.appendChild(style);
  }
  // Always refresh: a reloaded plugin must not keep an older copy of these rules.
  if (style.textContent !== FIT_CSS) {
    style.textContent = FIT_CSS;
  }
}

/** Remove the injected rules (plugin unload). */
export function removeFitStyle(doc: Document = document) {
  doc.getElementById(STYLE_ID)?.remove();
}

/** Blocks we measure: each rendered Markdown section and HR sit directly under the view. */
function blocksOf(root: HTMLElement): HTMLElement[] {
  const views = Array.from(root.querySelectorAll<HTMLElement>(".markdown-preview-view"));
  const containers = views.length ? views : [root];
  const blocks: HTMLElement[] = [];
  for (const view of containers) {
    for (const child of Array.from(view.children) as HTMLElement[]) {
      // v1 / merged documents nest notes in <section>
      if (child.tagName === "SECTION") {
        blocks.push(...(Array.from(child.children) as HTMLElement[]));
      } else {
        blocks.push(child);
      }
    }
  }
  return blocks.filter((el) => el.nodeType === 1 && el.tagName !== "HR" && !el.classList.contains("md-print-anchor"));
}

const WIDE_SELECTOR =
  "table, pre, mjx-container, .math-block, svg, img, iframe, video, .mermaid, .callout, .el-table, .table-wrapper, .block-language-dataview, .dataview";

/**
 * available / needed width for a block, in viewport px (so it stays right once `zoom` is applied).
 * `needed` is the right-most point any descendant reaches, including content hidden behind
 * overflow:auto/hidden, which the printer would clip.
 */
function ratioOf(block: HTMLElement): number {
  const parent = block.parentElement;
  if (!parent) {
    return 1;
  }
  const view = block.ownerDocument.defaultView;
  const pcs = view?.getComputedStyle(parent);
  const parentBox = parent.getBoundingClientRect();
  const available =
    parentBox.width - (parseFloat(pcs?.paddingLeft ?? "0") || 0) - (parseFloat(pcs?.paddingRight ?? "0") || 0);
  const box = block.getBoundingClientRect();
  const left = box.left;
  let needed = box.width;
  const own = block.offsetWidth ? box.width / block.offsetWidth : 1;
  needed = Math.max(needed, block.scrollWidth * own);
  for (const el of Array.from(block.querySelectorAll<HTMLElement>(WIDE_SELECTOR))) {
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) {
      continue;
    }
    const factor = el.offsetWidth ? r.width / el.offsetWidth : own;
    const scroll = (el.scrollWidth || 0) * factor;
    needed = Math.max(needed, r.right - left, r.left - left + scroll);
  }
  if (!available || !needed) {
    return 1;
  }
  return available / needed;
}

function applyZoom(block: HTMLElement, zoom: number) {
  block.style.setProperty("zoom", String(zoom));
  block.setAttribute(FIT_ATTR, String(zoom));
}

function resetFit(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>(`[${FIT_ATTR}]`).forEach((el) => {
    el.style.removeProperty("zoom");
    el.classList.remove("bep-fit-wrap");
    el.querySelectorAll(".bep-fit-break").forEach((cell) => cell.classList.remove("bep-fit-break"));
    el.removeAttribute(FIT_ATTR);
  });
}

export type FitReport = { block: HTMLElement; zoom: number; wrapped: boolean }[];

/**
 * Lay `root` out at `widthPx` and shrink/wrap blocks that would be clipped.
 * Safe to call again (e.g. after changing page size in the preview): it resets earlier fits.
 */
export function fitWideContent(root: HTMLElement, widthPx: number): FitReport {
  const doc = root.ownerDocument;
  ensureStyle(doc);
  resetFit(root);

  const savedStyle = root.getAttribute("style");
  // Measure at the printable width. Keep it out of sight and out of the flow while we do.
  root.style.setProperty("width", `${widthPx}px`, "important");
  root.style.setProperty("max-width", `${widthPx}px`, "important");
  root.style.setProperty("box-sizing", "border-box", "important");
  const hidden = doc.defaultView?.getComputedStyle(root).display === "none";
  if (hidden) {
    root.style.setProperty("display", "block", "important");
    root.style.setProperty("position", "absolute", "important");
    root.style.setProperty("left", "-100000px", "important");
    root.style.setProperty("top", "0", "important");
    root.style.setProperty("visibility", "hidden", "important");
  }

  const report: FitReport = [];
  try {
    for (const block of blocksOf(root)) {
      let ratio = ratioOf(block);
      if (ratio >= FITS) {
        continue;
      }
      // 0. a table that is only too wide because of a long URL/hash: break that token, no zoom
      if (breakLongTokens(block)) {
        ratio = ratioOf(block);
        if (ratio >= FITS) {
          report.push({ block, zoom: 1, wrapped: true });
          continue;
        }
      }
      // 1. shrink, but not below what stays comfortably readable
      let zoom = Math.max(READABLE_ZOOM, floorZoom(ratio * SAFETY));
      applyZoom(block, zoom);
      // 2. still too wide at that size: let long words in cells break, laid out at the zoomed width
      let wrapped = false;
      if (ratioOf(block) < FITS) {
        block.classList.add("bep-fit-wrap");
        wrapped = true;
      }
      // 3. last resort (e.g. a huge equation or diagram): shrink further
      for (let i = 0; i < 4; i++) {
        const left = ratioOf(block);
        if (left >= FITS || zoom <= MIN_ZOOM) {
          break;
        }
        zoom = Math.max(MIN_ZOOM, floorZoom(zoom * left * SAFETY));
        applyZoom(block, zoom);
      }
      report.push({ block, zoom, wrapped });
    }
  } finally {
    if (savedStyle === null) {
      root.removeAttribute("style");
    } else {
      root.setAttribute("style", savedStyle);
    }
  }
  if (report.length) {
    console.debug(
      "better-export-pdf: fitted wide blocks",
      report.map(({ block, zoom, wrapped }) => ({ zoom, wrapped, text: block.textContent?.slice(0, 40) })),
    );
  }
  return report;
}
