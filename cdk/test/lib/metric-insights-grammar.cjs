/**
 * A strict parser for the documented CloudWatch Metrics Insights query grammar.
 *
 * The grammar is taken from "Query components and syntax in CloudWatch Metrics
 * Insights" and from that page's "Supported operators" list:
 *
 *   SELECT FUNCTION(metricName)
 *   FROM namespace | SCHEMA("namespace" [, labelKey ...])
 *   [ WHERE labelKey OPERATOR labelValue [AND ...] ]
 *   [ GROUP BY labelKey [, ...] ]
 *   [ ORDER BY FUNCTION() [DESC | ASC] ]
 *   [ LIMIT number ]
 *
 * where FUNCTION is AVG|COUNT|MAX|MIN|SUM, OPERATOR is `=` or `!=` joined by
 * `AND`, and a label value is always single-quoted.
 *
 * The parser exists so a construct's generated query is checked against the
 * documented language rather than against a shape someone remembered. It
 * deliberately rejects `IN`, `OR`, comparison operators outside the documented
 * set, and parenthesised grouping: a query using any of those is not accepted by
 * the service, so it returns no data, and an alarm over no data never fires.
 *
 * It also enforces the documented quotation rule for reserved keywords:
 *
 *   "The following are reserved keywords in CloudWatch Metrics Insights. If any
 *    of these words are in a namespace, metric name, or label key in a query,
 *    you must enclose them in double quote marks. Reserved keywords are not
 *    case sensitive."
 *
 * The list itself is vendored from
 * https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/cloudwatch-metrics-insights-reserved-keywords.html
 * into `metric-insights-reserved-keywords.json` next to this file, so the check
 * is the published list rather than a hand-picked handful: `OPERATION` and
 * `METHOD` are on it, and so are `PATH`, `TYPE`, `STATE`, `SOURCE`, `ERROR`,
 * `RESULT`, and `REQUEST`. A keyword outside that list may appear unquoted.
 *
 * It is a test helper, not shipped code, so it stays in this package's test tree.
 */

const fs = require("node:fs");
const path = require("node:path");

const AGGREGATE_FUNCTIONS = new Set(["AVG", "COUNT", "MAX", "MIN", "SUM"]);
const WHERE_OPERATORS = new Set(["=", "!="]);
const UNQUOTED_IDENTIFIER = /^[A-Za-z0-9_]+$/;

const RESERVED_KEYWORDS_DOCUMENT = JSON.parse(
  fs.readFileSync(path.join(__dirname, "metric-insights-reserved-keywords.json"), "utf8"),
);
const RESERVED_KEYWORDS = new Set(
  RESERVED_KEYWORDS_DOCUMENT.keywords.map((keyword) => String(keyword).toUpperCase()),
);

/** The URL the vendored reserved keyword list was taken from. */
const RESERVED_KEYWORDS_SOURCE = RESERVED_KEYWORDS_DOCUMENT.source;

/** The date the vendored reserved keyword list was retrieved. */
const RESERVED_KEYWORDS_RETRIEVED = RESERVED_KEYWORDS_DOCUMENT.retrieved;

/** True when the word is a reserved keyword, case-insensitively. */
function isReservedKeyword(word) {
  return RESERVED_KEYWORDS.has(String(word).toUpperCase());
}

class MetricsInsightsSyntaxError extends Error {}

function tokenize(query) {
  const tokens = [];
  let index = 0;
  const text = String(query);

  const readQuoted = (quote) => {
    let value = "";
    index += 1;
    while (index < text.length) {
      const character = text[index];
      if (character === "\\") {
        const next = text[index + 1];
        if (next === undefined) {
          throw new MetricsInsightsSyntaxError("unterminated escape sequence");
        }
        value += next;
        index += 2;
        continue;
      }
      if (character === quote) {
        index += 1;
        return value;
      }
      value += character;
      index += 1;
    }
    throw new MetricsInsightsSyntaxError(`unterminated ${quote} literal`);
  };

  while (index < text.length) {
    const character = text[index];
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    if (character === "'" || character === '"') {
      const quote = character;
      tokens.push({ kind: quote === "'" ? "literal" : "identifier", value: readQuoted(quote) });
      continue;
    }
    if ("(),*".includes(character)) {
      tokens.push({ kind: character, value: character });
      index += 1;
      continue;
    }
    if ("<>!=".includes(character)) {
      const two = text.slice(index, index + 2);
      if (two === "!=" || two === "<=" || two === ">=") {
        tokens.push({ kind: "operator", value: two });
        index += 2;
        continue;
      }
      if (character === "=" || character === "<" || character === ">") {
        tokens.push({ kind: "operator", value: character });
        index += 1;
        continue;
      }
      throw new MetricsInsightsSyntaxError(`unexpected character ${JSON.stringify(character)}`);
    }
    const rest = text.slice(index);
    const word = /^[A-Za-z0-9_.]+/.exec(rest);
    if (word) {
      const value = word[0];
      if (/^[0-9]+$/.test(value)) {
        tokens.push({ kind: "number", value });
      } else if (/^[0-9]/.test(value)) {
        throw new MetricsInsightsSyntaxError(
          `unquoted value ${JSON.stringify(value)}: label values must be single-quoted`,
        );
      } else {
        tokens.push({ kind: "word", value });
      }
      index += value.length;
      continue;
    }
    throw new MetricsInsightsSyntaxError(`unexpected character ${JSON.stringify(character)}`);
  }
  tokens.push({ kind: "eof", value: "" });
  return tokens;
}

function parseMetricsInsightsQuery(query) {
  const tokens = tokenize(query);
  let position = 0;

  const peek = () => tokens[position];
  const next = () => tokens[position++];

  const expectKeyword = (keyword) => {
    const token = peek();
    if (token.kind !== "word" || token.value.toUpperCase() !== keyword) {
      throw new MetricsInsightsSyntaxError(
        `expected ${keyword}, found ${token.kind === "eof" ? "end of query" : JSON.stringify(token.value)}`,
      );
    }
    position += 1;
  };

  const expectPunctuation = (punctuation) => {
    const token = peek();
    if (token.kind !== punctuation) {
      throw new MetricsInsightsSyntaxError(
        `expected ${JSON.stringify(punctuation)}, found ${token.kind === "eof" ? "end of query" : JSON.stringify(token.value)}`,
      );
    }
    position += 1;
  };

  // A metric name, namespace, or label key is either double-quoted or a bare
  // run of ASCII letters, digits, and underscores. Everything else has to be
  // quoted, because those are the documented quotation rules. A bare word that
  // happens to be a reserved keyword has to be quoted as well, which is the
  // rule this helper is most often asked to check.
  const parseIdentifier = (what) => {
    const token = next();
    if (token.kind === "identifier") {
      return { value: token.value, quoted: true };
    }
    const unquoted = token.kind === "word" && UNQUOTED_IDENTIFIER.test(token.value);
    if (!unquoted) {
      throw new MetricsInsightsSyntaxError(
        `expected ${what} identifier, found ${token.kind === "eof" ? "end of query" : JSON.stringify(token.value)}`,
      );
    }
    if (isReservedKeyword(token.value)) {
      throw new MetricsInsightsSyntaxError(
        `reserved keyword ${JSON.stringify(token.value)} must be double-quoted when used as a ${what}`,
      );
    }
    return { value: token.value, quoted: false };
  };

  const parseAggregateFunction = (what) => {
    const token = next();
    if (token.kind !== "word" || !AGGREGATE_FUNCTIONS.has(token.value.toUpperCase())) {
      throw new MetricsInsightsSyntaxError(
        `expected an aggregate function in ${what}, found ${JSON.stringify(token.value)}`,
      );
    }
    return token.value.toUpperCase();
  };

  // SELECT FUNCTION(metricName)
  expectKeyword("SELECT");
  const aggregate = parseAggregateFunction("SELECT");
  expectPunctuation("(");
  const metric = parseIdentifier("metric name");
  expectPunctuation(")");

  // FROM namespace | SCHEMA("namespace" [, labelKey ...])
  expectKeyword("FROM");
  let source;
  if (peek().kind === "word" && peek().value.toUpperCase() === "SCHEMA") {
    position += 1;
    expectPunctuation("(");
    const namespace = parseIdentifier("schema namespace");
    const dimensionIdentifiers = [];
    while (peek().kind === ",") {
      position += 1;
      dimensionIdentifiers.push(parseIdentifier("schema label key"));
    }
    expectPunctuation(")");
    source = {
      kind: "schema",
      namespace: namespace.value,
      namespaceQuoted: namespace.quoted,
      dimensions: dimensionIdentifiers.map((identifier) => identifier.value),
      dimensionIdentifiers,
    };
  } else {
    const namespace = parseIdentifier("namespace");
    source = { kind: "namespace", namespace: namespace.value, namespaceQuoted: namespace.quoted };
  }

  const whereClause = [];
  if (peek().kind === "word" && peek().value.toUpperCase() === "WHERE") {
    position += 1;
    for (;;) {
      const key = parseIdentifier("WHERE label key");
      const operator = next();
      if (operator.kind !== "operator") {
        throw new MetricsInsightsSyntaxError(
          `expected a WHERE operator, found ${JSON.stringify(operator.value)}`,
        );
      }
      if (!WHERE_OPERATORS.has(operator.value)) {
        throw new MetricsInsightsSyntaxError(
          `operator ${JSON.stringify(operator.value)} is not in the documented WHERE operator set (=, !=)`,
        );
      }
      const value = next();
      if (value.kind !== "literal") {
        throw new MetricsInsightsSyntaxError(
          `label values must be single-quoted; found ${JSON.stringify(value.value)} after ${key.value} ${operator.value}`,
        );
      }
      whereClause.push({
        key: key.value,
        keyQuoted: key.quoted,
        operator: operator.value,
        value: value.value,
      });
      const joiner = peek();
      if (joiner.kind === "word" && joiner.value.toUpperCase() === "AND") {
        position += 1;
        continue;
      }
      if (joiner.kind === "word" && joiner.value.toUpperCase() === "OR") {
        throw new MetricsInsightsSyntaxError(
          "OR is not in the documented WHERE operator set (=, !=, AND)",
        );
      }
      break;
    }
  }

  const groupByIdentifiers = [];
  if (peek().kind === "word" && peek().value.toUpperCase() === "GROUP") {
    position += 1;
    expectKeyword("BY");
    for (;;) {
      groupByIdentifiers.push(parseIdentifier("GROUP BY label key"));
      if (peek().kind !== ",") break;
      position += 1;
    }
  }

  let orderBy = null;
  if (peek().kind === "word" && peek().value.toUpperCase() === "ORDER") {
    position += 1;
    expectKeyword("BY");
    const functionName = parseAggregateFunction("ORDER BY");
    expectPunctuation("(");
    expectPunctuation(")");
    let direction = "ASC";
    const directionToken = peek();
    if (directionToken.kind === "word") {
      const upper = directionToken.value.toUpperCase();
      if (upper !== "ASC" && upper !== "DESC") {
        throw new MetricsInsightsSyntaxError(
          `expected ASC or DESC in ORDER BY, found ${JSON.stringify(directionToken.value)}`,
        );
      }
      direction = upper;
      position += 1;
    }
    orderBy = { function: functionName, direction };
  }

  let limit = null;
  if (peek().kind === "word" && peek().value.toUpperCase() === "LIMIT") {
    position += 1;
    const token = next();
    if (token.kind !== "number") {
      throw new MetricsInsightsSyntaxError(
        `expected a number after LIMIT, found ${JSON.stringify(token.value)}`,
      );
    }
    limit = Number(token.value);
    if (limit < 1 || limit > 500) {
      throw new MetricsInsightsSyntaxError(`LIMIT must be between 1 and 500, found ${limit}`);
    }
  }

  const trailing = peek();
  if (trailing.kind !== "eof") {
    throw new MetricsInsightsSyntaxError(
      `unexpected trailing ${JSON.stringify(trailing.value)} in clause list`,
    );
  }

  return {
    aggregate,
    metricName: metric.value,
    metricNameQuoted: metric.quoted,
    source,
    where: whereClause,
    groupBy: groupByIdentifiers.map((identifier) => identifier.value),
    groupByIdentifiers,
    orderBy,
    limit,
  };
}

/** Parses a query, throwing MetricsInsightsSyntaxError with the reason. */
function assertMetricsInsightsQuery(query) {
  return parseMetricsInsightsQuery(query);
}

/**
 * Every identifier in a parsed query that is not double-quoted, as
 * `[where-it-appeared, identifier]` pairs. Empty for a fully quoted query.
 *
 * Quoting everything is the only shape that cannot drift: an AppTheory construct
 * cannot know which label values its user will configure, so it cannot know
 * which keys will be reserved, and quoting all of them is one rule instead of a
 * list to keep in step with a documentation page.
 */
function unquotedIdentifiers(parsed) {
  const unquoted = [];
  if (!parsed.metricNameQuoted) unquoted.push(["metric name", parsed.metricName]);
  if (!parsed.source.namespaceQuoted) unquoted.push(["namespace", parsed.source.namespace]);
  for (const identifier of parsed.source.dimensionIdentifiers ?? []) {
    if (!identifier.quoted) unquoted.push(["schema label key", identifier.value]);
  }
  for (const predicate of parsed.where) {
    if (!predicate.keyQuoted) unquoted.push(["WHERE label key", predicate.key]);
  }
  for (const identifier of parsed.groupByIdentifiers ?? []) {
    if (!identifier.quoted) unquoted.push(["GROUP BY label key", identifier.value]);
  }
  return unquoted;
}

module.exports = {
  AGGREGATE_FUNCTIONS,
  MetricsInsightsSyntaxError,
  RESERVED_KEYWORDS,
  RESERVED_KEYWORDS_RETRIEVED,
  RESERVED_KEYWORDS_SOURCE,
  WHERE_OPERATORS,
  assertMetricsInsightsQuery,
  isReservedKeyword,
  parseMetricsInsightsQuery,
  unquotedIdentifiers,
};
