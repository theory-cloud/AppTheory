/**
 * Shared helpers for the CloudWatch Metrics Insights queries AppTheory constructs
 * issue over its own EMF schema.
 *
 * AppTheory owns the dimension tuples it emits, so a construct that alarms or
 * graphs those metrics has to name the emitted tuple exactly: Metrics Insights
 * `FROM SCHEMA(...)` matches only a metric whose dimension set is exactly the
 * listed set, and a query that names a dimension the runtime does not emit
 * silently returns no data. Keeping the query construction in one place is what
 * makes that rule checkable instead of per-construct folklore.
 */

/** Escapes a value that will be placed inside a double-quoted identifier. */
export function escapeDoubleQuoted(input: string): string {
  return String(input).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Escapes a value that will be placed inside a single-quoted literal. */
export function escapeSingleQuoted(input: string): string {
  return String(input).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/**
 * Builds a Metrics Insights aggregate query over one AppTheory EMF metric.
 *
 * `dimensions` are the schema dimensions the runtime emits for that metric, in
 * the order the runtime declares them. `filters` are the values to constrain;
 * an empty filter set constrains nothing but the schema, which is the intended
 * "every value of this dimension" shape.
 */
export function metricInsightsQuery(
  namespace: string,
  dimensions: readonly string[],
  metricName: string,
  aggregate: "MAX" | "SUM",
  filters: Readonly<Record<string, string | readonly string[]>>,
): string {
  const where = Object.entries(filters)
    .map(([key, value]) => {
      if (Array.isArray(value)) {
        const items = (value as readonly string[]).map(
          (item) => `'${escapeSingleQuoted(item)}'`,
        );
        return `${key} IN (${items.join(", ")})`;
      }
      return `${key} = '${escapeSingleQuoted(String(value))}'`;
    })
    .filter(Boolean)
    .join(" AND ");
  return [
    `SELECT ${aggregate}(${metricName})`,
    `FROM SCHEMA("${escapeDoubleQuoted(namespace)}", ${dimensions.join(", ")})`,
    where ? `WHERE ${where}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** Trims a configured dimension value, falling back when it is blank. */
export function normalized(input: string | undefined, fallback: string): string {
  const value = String(input ?? "").trim();
  return value || fallback;
}
