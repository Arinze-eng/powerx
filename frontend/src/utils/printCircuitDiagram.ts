/**
 * Browser-native export for the live circuit canvas.
 *
 * We deliberately use the browser print pipeline instead of rasterising the
 * canvas. The live DOM keeps custom-element artwork, SVG wires, labels and
 * shadow DOM intact, and the user can choose "Save as PDF" in every browser
 * that supports the editor, including mobile browsers.
 */

interface PrintSnapshot {
  bodyClass: string;
  world: {
    transform: string;
    width: string;
    height: string;
  };
  canvas: {
    overflow: string;
    width: string;
    height: string;
  };
}

export interface CircuitPrintBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

const PRINT_PADDING = 48;
const WORLD_WIDTH = 4000;
const WORLD_HEIGHT = 3000;

function finite(value: number): boolean {
  return Number.isFinite(value);
}

/** Convert a viewport rectangle into the unscaled .canvas-world coordinate system. */
function toWorldRect(rect: DOMRect, worldRect: DOMRect, scale: number) {
  return {
    minX: (rect.left - worldRect.left) / scale,
    minY: (rect.top - worldRect.top) / scale,
    maxX: (rect.right - worldRect.left) / scale,
    maxY: (rect.bottom - worldRect.top) / scale,
  };
}

/**
 * Measure all rendered parts and SVG wires, not just what is currently in the
 * viewport. This is important for AI-generated layouts that may span a large
 * canvas or contain a wire routed beyond a component's footprint.
 */
export function measureCircuitPrintBounds(canvas: HTMLElement): CircuitPrintBounds {
  const world = canvas.querySelector<HTMLElement>('.canvas-world');
  if (!world) {
    return {
      minX: 0,
      minY: 0,
      maxX: WORLD_WIDTH,
      maxY: WORLD_HEIGHT,
      width: WORLD_WIDTH,
      height: WORLD_HEIGHT,
    };
  }

  const worldRect = world.getBoundingClientRect();
  const computed = window.getComputedStyle(world);
  const transform = new DOMMatrixReadOnly(computed.transform === 'none' ? undefined : computed.transform);
  const scale = Math.abs(transform.a) || 1;
  const bounds = {
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
  };

  const include = (rect: { minX: number; minY: number; maxX: number; maxY: number }) => {
    if (![rect.minX, rect.minY, rect.maxX, rect.maxY].every(finite)) return;
    bounds.minX = Math.min(bounds.minX, rect.minX);
    bounds.minY = Math.min(bounds.minY, rect.minY);
    bounds.maxX = Math.max(bounds.maxX, rect.maxX);
    bounds.maxY = Math.max(bounds.maxY, rect.maxY);
  };

  canvas.querySelectorAll<HTMLElement>('[data-component-id], [data-board-id]').forEach((element) => {
    include(toWorldRect(element.getBoundingClientRect(), worldRect, scale));
  });

  // WireLayer is an SVG in world coordinates. getBBox() includes routed
  // waypoints and is not clipped by the current viewport.
  const wireLayer = world.querySelector<SVGSVGElement>('.wire-layer');
  if (wireLayer) {
    try {
      const box = wireLayer.getBBox();
      include({ minX: box.x, minY: box.y, maxX: box.x + box.width, maxY: box.y + box.height });
    } catch {
      // Some browsers return an empty box while SVG fonts/custom elements are
      // still settling. Component bounds remain a useful fallback.
    }
  }

  if (!finite(bounds.minX) || !finite(bounds.minY)) {
    bounds.minX = 0;
    bounds.minY = 0;
    bounds.maxX = Math.min(WORLD_WIDTH, Math.max(800, canvas.clientWidth / scale));
    bounds.maxY = Math.min(WORLD_HEIGHT, Math.max(600, canvas.clientHeight / scale));
  }

  const minX = Math.floor(bounds.minX - PRINT_PADDING);
  const minY = Math.floor(bounds.minY - PRINT_PADDING);
  const maxX = Math.ceil(bounds.maxX + PRINT_PADDING);
  const maxY = Math.ceil(bounds.maxY + PRINT_PADDING);
  return { minX, minY, maxX, maxY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
}

/**
 * Open the browser print sheet with the complete circuit fitted to the page.
 * The user selects "Save as PDF" (or a printer) in the native browser UI.
 */
export function printFullCircuitDiagram(): boolean {
  const canvas = document.querySelector<HTMLElement>('.canvas-content');
  const world = canvas?.querySelector<HTMLElement>('.canvas-world');
  if (!canvas || !world) return false;
  if (!canvas.querySelector('[data-component-id], [data-board-id]')) return false;

  const bounds = measureCircuitPrintBounds(canvas);
  const snapshot: PrintSnapshot = {
    bodyClass: document.body.className,
    world: {
      transform: world.style.transform,
      width: world.style.width,
      height: world.style.height,
    },
    canvas: {
      overflow: canvas.style.overflow,
      width: canvas.style.width,
      height: canvas.style.height,
    },
  };

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    world.style.transform = snapshot.world.transform;
    world.style.width = snapshot.world.width;
    world.style.height = snapshot.world.height;
    canvas.style.overflow = snapshot.canvas.overflow;
    canvas.style.width = snapshot.canvas.width;
    canvas.style.height = snapshot.canvas.height;
    document.body.className = snapshot.bodyClass;
    window.removeEventListener('afterprint', restore);
  };

  // Move the world origin to the printable bounds and remove editor pan/zoom.
  // Print CSS below makes the canvas itself the only visible page content.
  world.style.transform = `translate(${-bounds.minX}px, ${-bounds.minY}px) scale(1)`;
  world.style.width = `${bounds.width}px`;
  world.style.height = `${bounds.height}px`;
  canvas.style.overflow = 'visible';
  canvas.style.width = `${bounds.width}px`;
  canvas.style.height = `${bounds.height}px`;
  document.body.classList.add('circuit-print-mode');
  window.addEventListener('afterprint', restore, { once: true });

  // Let the browser apply print styles and let custom elements finish their
  // layout before opening the native print sheet.
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => window.print());
  });

  // Safari/iOS has historically been inconsistent about firing afterprint.
  window.setTimeout(restore, 60_000);
  return true;
}
