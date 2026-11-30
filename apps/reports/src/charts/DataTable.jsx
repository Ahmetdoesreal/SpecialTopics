import { Table } from "@campus-tickets/ui";
/**
 * The table view: every value the chart shows, readable without colour. The
 * shared ui Table (MODEL-13): on phones each row becomes a labelled card.
 */
export function DataTable({ caption, columns, rows }) {
  return (
    <Table className="chart__table" caption={caption}>
      <thead>
        <tr>
          {columns.map((col) => (
            <th key={col.key} scope="col" className={col.numeric ? "is-numeric" : undefined}>
              {col.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.key}>
            {columns.map((col, i) => {
              const Cell = i === 0 ? "th" : "td";
              return (
                <Cell
                  key={col.key}
                  scope={i === 0 ? "row" : undefined}
                  className={col.numeric ? "is-numeric" : undefined}
                >
                  {row[col.key]}
                </Cell>
              );
            })}
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
