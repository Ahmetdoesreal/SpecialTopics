import { useState } from "react";
import { formatCount, formatPrice } from "../data/report.js";
import { KIND_LABELS, holderNames } from "../data/transferChain.js";
import { DataTable } from "./DataTable.jsx";
import { Legend } from "./Legend.jsx";
import { SERIES_COLORS } from "./palette.js";
import { Tooltip } from "./Tooltip.jsx";

/** Links by kind; the assignment takes the "minted" slot, a transfer the "transferred" one. */
export const LINK_COLORS = Object.freeze({
  assignment: SERIES_COLORS.minted,
  transfer: SERIES_COLORS.transferred,
});

const STEP = 168;
const PAD = 56;
const HEIGHT = 132;
const NODE_Y = 60;
const RADIUS = 12;

const shortKey = (key) => (key ? `${key.slice(0, 6)}…${key.slice(-4)}` : "—");
const shortTx = (txid) => `${txid.slice(0, 8)}…`;

export function formatMoment(iso) {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("tr-TR", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Istanbul",
  }).format(new Date(iso));
}

const priceText = (price) => (price === null || price === undefined ? "—" : formatPrice(price));

/** "Devir 2 · 180" — the label over a link, in text ink. */
function linkLabel(link, chain) {
  const transferNo = chain.links.filter((l) => l.kind === "transfer" && l.step <= link.step).length;
  const name = link.kind === "transfer" ? `${KIND_LABELS.transfer} ${transferNo}` : KIND_LABELS[link.kind];
  return link.price === null ? name : `${name} · ${priceText(link.price)}`;
}

/**
 * One ticket's chain: organizer → first holder (assignment) → each later holder
 * (transfers), left to right. Arrows are coloured by kind and labelled, so colour
 * is never the only cue; a move whose sender is not the previous holder is dashed
 * and labelled "eksik hareket". Hover or focus an arrow for its transaction.
 */
export function TransferChainChart({ chain }) {
  const [tip, setTip] = useState(null);
  const name = holderNames(chain);
  const width = PAD * 2 + STEP * Math.max(chain.links.length, 1);
  const x = (i) => PAD + i * STEP;
  const kinds = [...new Set(chain.links.map((l) => l.kind))];

  const show = (link) =>
    setTip({
      x: (x(link.from) + x(link.to)) / 2,
      y: NODE_Y - 20,
      title: linkLabel(link, chain),
      rows: [
        { label: "Gönderen", value: name(chain.stops[link.from].pubkey) },
        { label: "Alan", value: name(chain.stops[link.to].pubkey) },
        { label: "İşlem", value: shortTx(link.txid) },
        { label: "Zaman", value: formatMoment(link.at) },
        { label: "Blok", value: link.blockHeight === null ? "onay bekliyor" : formatCount(link.blockHeight) },
        ...(link.gap ? [{ label: "Uyarı", value: "önceki sahip değil" }] : []),
      ],
    });

  return (
    <figure className="chart chain">
      {kinds.length > 1 && (
        <Legend items={kinds.map((kind) => ({ key: kind, label: KIND_LABELS[kind], color: LINK_COLORS[kind] }))} />
      )}
      <div className="chart__plot chain__plot">
        <svg
          viewBox={`0 0 ${width} ${HEIGHT}`}
          style={{ minWidth: `${Math.min(width, 640)}px` }}
          role="img"
          aria-label={`${chain.ticketId} biletinin devir zinciri: ${chain.links.length} hareket`}
          onMouseLeave={() => setTip(null)}
        >
          <defs>
            {Object.entries(LINK_COLORS).map(([kind, color]) => (
              <marker
                key={kind}
                id={`chain-arrow-${kind}`}
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="8"
                markerHeight="8"
                orient="auto"
              >
                <path d="M0,0 L8,4 L0,8 z" fill={color} />
              </marker>
            ))}
          </defs>
          {chain.links.map((link) => {
            const x1 = x(link.from) + RADIUS + 4;
            const x2 = x(link.to) - RADIUS - 4;
            return (
              <g
                key={link.step}
                className="chart__hit chain__link"
                data-kind={link.kind}
                data-gap={link.gap || undefined}
                tabIndex={0}
                role="button"
                aria-label={`${linkLabel(link, chain)}: ${name(chain.stops[link.from].pubkey)} → ${name(chain.stops[link.to].pubkey)}`}
                onMouseEnter={() => show(link)}
                onFocus={() => show(link)}
                onBlur={() => setTip(null)}
              >
                <rect x={x1} y={NODE_Y - 36} width={x2 - x1} height={52} fill="transparent" />
                <line
                  x1={x1}
                  x2={x2}
                  y1={NODE_Y}
                  y2={NODE_Y}
                  stroke={LINK_COLORS[link.kind]}
                  strokeWidth={2}
                  strokeDasharray={link.gap ? "6 4" : undefined}
                  markerEnd={`url(#chain-arrow-${link.kind})`}
                />
                <text x={(x1 + x2) / 2} y={NODE_Y - 12} textAnchor="middle" className="chart__category">
                  {linkLabel(link, chain)}
                </text>
                {link.gap && (
                  <text x={(x1 + x2) / 2} y={NODE_Y + 20} textAnchor="middle">
                    eksik hareket
                  </text>
                )}
              </g>
            );
          })}
          {chain.stops.map((stop, i) => (
            <g key={stop.step} className="chain__stop" data-current={i === chain.stops.length - 1 || undefined}>
              <circle
                cx={x(i)}
                cy={NODE_Y}
                r={RADIUS}
                fill="var(--ct-color-surface-raised)"
                stroke={i === chain.stops.length - 1 ? "var(--ct-color-text)" : "var(--ct-color-border-strong)"}
                strokeWidth={2}
              />
              <text x={x(i)} y={NODE_Y + 32} textAnchor="middle" className="chart__value">
                {name(stop.pubkey)}
              </text>
              <text x={x(i)} y={NODE_Y + 48} textAnchor="middle">
                {stop.pubkey ? shortKey(stop.pubkey) : "basım"}
              </text>
            </g>
          ))}
        </svg>
        <Tooltip tip={tip} width={width} height={HEIGHT} />
      </div>
      {!chain.consistent && (
        <figcaption className="reports__hint chain__warning">
          Zincir kayıtlarla tutmuyor: bir hareket eksik ya da son sahip bilinen sahiple aynı değil.
        </figcaption>
      )}
    </figure>
  );
}

/** The same chain as a table: one row per move. */
export function TransferChainTable({ chain }) {
  const name = holderNames(chain);
  return (
    <DataTable
      caption={`${chain.ticketId} · devir zinciri`}
      columns={[
        { key: "step", label: "Adım", numeric: true },
        { key: "kind", label: "Tür" },
        { key: "from", label: "Gönderen" },
        { key: "to", label: "Alan" },
        { key: "price", label: "Fiyat", numeric: true },
        { key: "at", label: "Zaman" },
        { key: "block", label: "Blok", numeric: true },
        { key: "txid", label: "İşlem" },
      ]}
      rows={chain.links.map((link) => ({
        key: link.step,
        step: link.step,
        kind: link.gap ? `${KIND_LABELS[link.kind]} (eksik hareket)` : KIND_LABELS[link.kind],
        from: <span title={chain.stops[link.from].pubkey ?? ""}>{name(chain.stops[link.from].pubkey)}</span>,
        to: <span title={chain.stops[link.to].pubkey ?? ""}>{name(chain.stops[link.to].pubkey)}</span>,
        price: priceText(link.price),
        at: formatMoment(link.at),
        block: link.blockHeight === null ? "—" : formatCount(link.blockHeight),
        txid: <code title={link.txid}>{shortTx(link.txid)}</code>,
      }))}
    />
  );
}
