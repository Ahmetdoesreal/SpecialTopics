import { useLayoutEffect, useState } from "react";

/**
 * The size, in CSS pixels, at which a QR of `extent` modules (quiet zone
 * included) fills at most `available` CSS pixels with a whole number of device
 * pixels per module (WALLET-06).
 *
 * A QR squeezed to a fractional module width (398 px for 101 modules) is drawn
 * with modules of 3 and 4 pixels side by side; a camera then sees uneven
 * modules and the gate's decoder misses it. Whole device pixels keep every
 * module the same size, at any devicePixelRatio.
 */
export function fitQrSize(available, extent, { devicePixelRatio = 1, max = Infinity, minModulePx = 2 } = {}) {
  const ratio = devicePixelRatio > 0 ? devicePixelRatio : 1;
  const room = Math.min(available, max);
  const modulePx = Math.max(minModulePx, Math.floor((room * ratio) / extent));
  return (modulePx * extent) / ratio;
}

/**
 * `fitQrSize` for the element in `ref`, kept current as it resizes. Before the
 * first measurement (and where layout is unknown, as in tests) it is `fallback`.
 */
export function useFittedQrSize(ref, extent, { fallback, max, win = globalThis.window } = {}) {
  const [size, setSize] = useState(fallback);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const measure = () => {
      const style = win?.getComputedStyle?.(element);
      const padding = style ? (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0) : 0;
      const width = element.clientWidth - padding;
      if (width > 0) setSize(fitQrSize(width, extent, { devicePixelRatio: win?.devicePixelRatio ?? 1, max }));
    };
    measure();
    const Observer = win?.ResizeObserver;
    if (!Observer) return undefined;
    const observer = new Observer(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, extent, max, win]);
  return size;
}
