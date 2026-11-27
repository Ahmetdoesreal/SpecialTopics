import qrcode from "qrcode-generator";
import { useMemo } from "react";

export const QR_ERROR_LEVELS = Object.freeze(["L", "M", "Q", "H"]);

// qrcode-generator keeps only the low byte of each UTF-16 unit in Byte mode.
// Encode to UTF-8 first and pass one char per byte so non-ASCII text survives.
function utf8ByteString(text) {
  return String.fromCharCode(...new TextEncoder().encode(text));
}

// Text made only of the QR alphanumeric set (digits, A-Z, space and $%*+-./:) is
// encoded in Alphanumeric mode: 5.5 bits a character instead of 8, so a smaller
// code (GATE-06: the compact gate answer is base45, which uses exactly this set).
const ALPHANUMERIC = /^[0-9A-Z $%*+\-./:]+$/;

/** QR modules for ``value`` as rows of booleans (true = dark), without quiet zone. */
export function qrMatrix(value, level = "M") {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("qrMatrix: value must be a non-empty string");
  }
  if (!QR_ERROR_LEVELS.includes(level)) {
    throw new Error(`qrMatrix: unknown error correction level "${level}"`);
  }
  const qr = qrcode(0, level); // type 0 = smallest version that fits
  if (ALPHANUMERIC.test(value)) qr.addData(value, "Alphanumeric");
  else qr.addData(utf8ByteString(value), "Byte");
  qr.make();
  const count = qr.getModuleCount();
  return Array.from({ length: count }, (_, row) =>
    Array.from({ length: count }, (_, col) => qr.isDark(row, col)),
  );
}

/** SVG path drawing every dark module as a 1x1 square, offset by ``margin``. */
export function qrPath(matrix, margin) {
  const parts = [];
  matrix.forEach((cells, row) => {
    cells.forEach((dark, col) => {
      if (dark) parts.push(`M${col + margin} ${row + margin}h1v1h-1z`);
    });
  });
  return parts.join("");
}

/**
 * Renders ``value`` as a QR code SVG. Colors stay dark-on-white regardless of
 * the app theme: scanners need that polarity and a quiet zone (``margin``).
 */
export function QrCode({ value, label, size = 256, level = "M", margin = 4, className, ...rest }) {
  const matrix = useMemo(() => qrMatrix(value, level), [value, level]);
  if (!label) {
    throw new Error("QrCode: label is required for screen readers");
  }
  const extent = matrix.length + margin * 2;
  const classes = ["ct-qr", className].filter(Boolean).join(" ");
  return (
    <svg
      role="img"
      aria-label={label}
      className={classes}
      width={size}
      height={size}
      viewBox={`0 0 ${extent} ${extent}`}
      shapeRendering="crispEdges"
      {...rest}
    >
      <rect width={extent} height={extent} fill="#ffffff" />
      <path d={qrPath(matrix, margin)} fill="#000000" />
    </svg>
  );
}
