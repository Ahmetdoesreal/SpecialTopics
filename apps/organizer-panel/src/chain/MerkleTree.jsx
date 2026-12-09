import { formatNumber } from "@campus-tickets/ui";

/** Above this many transactions the tree is too wide to draw; the path is listed instead. */
export const TREE_MAX_LEAVES = 16;

const LEAF_W = 64;
const GAP = 10;
const ROW_H = 58;
const NODE_H = 26;

/**
 * Which node of each level lies on the path of the transaction at `index`, and
 * which is its sibling (the hash the proof carries). An odd level's last node
 * is paired with itself, so its sibling is itself.
 */
export function pathOf(levels, index) {
  return levels.map((level, depth) => {
    const at = index >> depth;
    const sibling = at % 2 === 0 ? Math.min(at + 1, level.length - 1) : at - 1;
    return { at, sibling: depth === levels.length - 1 ? null : sibling };
  });
}

/** Leaf-slot centre of node `i` at `depth`: the middle of the leaves under it. */
function centreOf(i, depth, leaves) {
  const first = i << depth;
  const last = Math.min(((i + 1) << depth) - 1, leaves - 1);
  const x = (slot) => slot * (LEAF_W + GAP) + LEAF_W / 2;
  return (x(first) + x(last)) / 2;
}

const short = (hash) => hash.slice(0, 4);

/**
 * PANEL-23: the block's Merkle tree with one transaction's path drawn in. The
 * transaction and every hash above it up to the root are filled; the sibling at
 * each level (what a proof carries) is outlined. `levels` runs from the txids
 * (level 0) up to the root, as display hex.
 */
export function MerkleTree({ levels, index, label }) {
  const path = pathOf(levels, index);
  const leaves = levels[0].length;
  const steps = levels.length - 1;
  const caption = `${formatNumber(leaves)} işlem · işlem ${formatNumber(index + 1)} köke ${formatNumber(steps)} adımda bağlanır`;

  if (leaves > TREE_MAX_LEAVES) {
    return (
      <figure className="panel__merkle" aria-label={label}>
        <figcaption className="panel__merkle-caption">{caption}</figcaption>
        <ol className="panel__merkle-steps">
          {path.slice(0, -1).map((step, depth) => (
            <li key={depth}>
              Seviye {depth}: <code>{short(levels[depth][step.at])}…</code> + kardeş{" "}
              <code>{short(levels[depth][step.sibling])}…</code>
            </li>
          ))}
          <li>
            Kök: <code>{levels[steps][0]}</code>
          </li>
        </ol>
      </figure>
    );
  }

  const width = leaves * (LEAF_W + GAP) - GAP;
  const height = steps * ROW_H + NODE_H;
  const y = (depth) => (steps - depth) * ROW_H;
  const edges = [];
  const nodes = [];
  levels.forEach((level, depth) => {
    level.forEach((hash, i) => {
      const cx = centreOf(i, depth, leaves);
      const onPath = path[depth].at === i;
      const isSibling = path[depth].sibling === i && !onPath;
      if (depth < steps) {
        const parent = i >> 1;
        const px = centreOf(parent, depth + 1, leaves);
        edges.push(
          <line
            key={`e${depth}-${i}`}
            className="panel__merkle-edge"
            data-path={onPath ? "true" : undefined}
            x1={cx}
            y1={y(depth)}
            x2={px}
            y2={y(depth + 1) + NODE_H}
          />,
        );
      }
      const w = depth === steps ? Math.min(width, 120) : LEAF_W;
      nodes.push(
        <g
          key={`n${depth}-${i}`}
          className="panel__merkle-node"
          data-role={onPath ? "path" : isSibling ? "sibling" : undefined}
        >
          <rect x={cx - w / 2} y={y(depth)} width={w} height={NODE_H} rx={4} />
          <text x={cx} y={y(depth) + NODE_H / 2} dominantBaseline="central" textAnchor="middle">
            {depth === steps ? `kök ${short(hash)}` : short(hash)}
          </text>
          <title>{depth === 0 ? `İşlem ${i + 1}: ${hash}` : depth === steps ? `Merkle kökü: ${hash}` : hash}</title>
        </g>,
      );
    });
  });

  return (
    <figure className="panel__merkle" aria-label={label}>
      <svg
        className="panel__merkle-svg"
        viewBox={`-2 -2 ${width + 4} ${height + 4}`}
        width={width + 4}
        role="img"
        aria-label={caption}
      >
        <g>{edges}</g>
        <g>{nodes}</g>
      </svg>
      <figcaption className="panel__merkle-caption">
        {`${caption}. Dolu kutular işlemin köke giden yolu, çerçeveli olanlar kanıtın taşıdığı kardeş hash'ler.`}
      </figcaption>
    </figure>
  );
}
