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
 *
 * The same reasoning applies to the filter values. The documented Metrics
 * Insights `WHERE` grammar admits equality and inequality predicates joined by
 * `AND` — there is no `IN`, no `OR`, and no parenthesised grouping — so a
 * construct that wants "this dimension is one of these values" cannot express it
 * in a single query. The supported shape is one query per value combination,
 * which the caller combines into one metric with a math expression. A query the
 * service cannot parse returns no data, and an alarm over no data never fires,
 * so generating only the documented shape is what keeps these alarms alive.
 *
 * The same is true of quoting, and it is the reason every identifier below is
 * double-quoted rather than written bare. CloudWatch publishes a long reserved
 * keyword list; "if any of these words are in a namespace, metric name, or label
 * key in a query, you must enclose them in double quote marks. Reserved keywords
 * are not case sensitive."
 * (https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/cloudwatch-metrics-insights-reserved-keywords.html)
 *
 * AppTheory's own schemas are not exempt: `operation` is a reserved keyword and
 * so is `method`, and those are the two label keys the refusal schema and the
 * request schema name. A builder that quotes only the keys it happens to know
 * about has to be revisited every time a schema grows or the published list
 * moves. Quoting every identifier is one rule, it is always legal (a quoted
 * identifier is an identifier), and it cannot drift.
 */

/** A filter over one label key: one value, or the set of values to match. */
export type MetricInsightsFilters = Readonly<
  Record<string, string | readonly string[]>
>;

/**
 * The documented `WHERE` operators this helper will emit.
 *
 * `=` is the only operator AppTheory needs, and it is the only one the helper
 * emits: an inequality predicate cannot express "one of these values" and the
 * grouping form does not exist in the language.
 */
const METRIC_INSIGHTS_EQUALITY = "=";

/** Escapes a value that will be placed inside a double-quoted identifier. */
export function escapeDoubleQuoted(input: string): string {
  return String(input).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Escapes a value that will be placed inside a single-quoted literal. */
export function escapeSingleQuoted(input: string): string {
  return String(input).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/**
 * Renders an identifier — a namespace, a metric name, or a label key — as a
 * double-quoted Metrics Insights identifier.
 *
 * Every identifier this module emits goes through here. That is deliberate: the
 * reserved keyword list is long and case insensitive, the schemas AppTheory
 * queries name reserved words (`operation`, `method`), and quoting only the
 * reserved ones would mean shipping a copy of a documentation page that has to
 * stay in step with AWS. Quoting all of them is the only shape that cannot
 * silently become an unparseable query.
 *
 * The same function is what any future `GROUP BY` clause must use.
 */
export function quotedIdentifier(input: string): string {
  return `"${escapeDoubleQuoted(input)}"`;
}

/**
 * Builds one Metrics Insights aggregate query over one AppTheory EMF metric.
 *
 * `dimensions` are the schema dimensions the runtime emits for that metric, in
 * the order the runtime declares them. `filters` are single values to constrain;
 * an empty filter set constrains nothing but the schema, which is the intended
 * "every value of this dimension" shape.
 *
 * Use {@link metricInsightsQueries} when a filter key has more than one value:
 * this function deliberately accepts one value per key, because the documented
 * grammar has no way to spell a value set inside a single query.
 */
export function metricInsightsQuery(
  namespace: string,
  dimensions: readonly string[],
  metricName: string,
  aggregate: "MAX" | "SUM",
  filters: Readonly<Record<string, string>>,
): string {
  const where = Object.entries(filters)
    .map(
      ([key, value]) =>
        `${quotedIdentifier(key)} ${METRIC_INSIGHTS_EQUALITY} '${escapeSingleQuoted(value)}'`,
    )
    .join(" AND ");
  return [
    `SELECT ${aggregate}(${quotedIdentifier(metricName)})`,
    `FROM SCHEMA(${quotedIdentifier(namespace)}, ${dimensions.map(quotedIdentifier).join(", ")})`,
    where ? `WHERE ${where}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Builds every Metrics Insights query one filter set needs, one query per value
 * combination, in a stable order.
 *
 * A label key with several values is expressed the only way the documented
 * grammar allows: once per value, as its own query. A filter set with two keys
 * of two and three values therefore produces six queries, and the caller sums
 * them. Summing is exact rather than approximate here because a metric series
 * carries exactly one value per dimension, so each matching series is named by
 * exactly one query and counted once.
 *
 * The array form is de-duplicated and blank entries are dropped, so a repeated
 * value cannot inflate the query count and an empty configured value cannot
 * silently widen the filter to "every value".
 */
export function metricInsightsQueries(
  namespace: string,
  dimensions: readonly string[],
  metricName: string,
  aggregate: "MAX" | "SUM",
  filters: MetricInsightsFilters,
): string[] {
  const keys: string[] = [];
  const valueLists: string[][] = [];
  for (const [key, value] of Object.entries(filters)) {
    const values = (Array.isArray(value) ? [...value] : [value as string])
      .map((entry) => String(entry ?? "").trim())
      .filter((entry) => entry.length > 0)
      .filter((entry, index, all) => all.indexOf(entry) === index);
    if (values.length === 0) continue;
    keys.push(key);
    valueLists.push(values);
  }

  let combinations: Record<string, string>[] = [{}];
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    const next: Record<string, string>[] = [];
    for (const combination of combinations) {
      for (const value of valueLists[index]) {
        next.push({ ...combination, [key]: value });
      }
    }
    combinations = next;
  }

  const queries = combinations.map((combination) =>
    metricInsightsQuery(namespace, dimensions, metricName, aggregate, combination),
  );
  return queries.filter((query, index) => queries.indexOf(query) === index);
}

/**
 * The maximum number of Metrics Insights queries one alarm may evaluate.
 *
 * A CloudWatch alarm based on a metric math expression can reference at most ten
 * metrics, and each Metrics Insights query is one metric. The limit exists in
 * CloudWatch, not in this package, so a construct that would exceed it refuses
 * at synthesis instead of shipping an alarm CloudWatch rejects at deploy time.
 */
export const METRIC_MATH_ALARM_METRIC_LIMIT = 10;

/** Trims a configured dimension value, falling back when it is blank. */
export function normalized(input: string | undefined, fallback: string): string {
  const value = String(input ?? "").trim();
  return value || fallback;
}
