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
 * It is a test helper, not shipped code, so it stays in this package's test tree.
 */

const AGGREGATE_FUNCTIONS = new Set(["AVG", "COUNT", "MAX", "MIN", "SUM"]);
const WHERE_OPERATORS = new Set(["=", "!="]);
const UNQUOTED_IDENTIFIER = /^[A-Za-z0-9_]+$/;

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
  // quoted, because those are the documented quotation rules.
  const parseIdentifier = (what) => {
    const token = next();
    const unquoted =
      token.kind === "word" && UNQUOTED_IDENTIFIER.test(token.value);
    if (token.kind !== "identifier" && !unquoted) {
      throw new MetricsInsightsSyntaxError(
        `expected ${what} identifier, found ${token.kind === "eof" ? "end of query" : JSON.stringify(token.value)}`,
      );
    }
    return token.value;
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
  const metricName = parseIdentifier("metric");
  expectPunctuation(")");

  // FROM namespace | SCHEMA("namespace" [, labelKey ...])
  expectKeyword("FROM");
  let source;
  let schemaDimensions = [];
  const sourceToken = peek();
  if (sourceToken.kind === "word" && sourceToken.value.toUpperCase() === "SCHEMA") {
    position += 1;
    expectPunctuation("(");
    const namespace = parseIdentifier("schema namespace");
    schemaDimensions = [];
    while (peek().kind === ",") {
      position += 1;
      schemaDimensions.push(parseIdentifier("schema label key"));
    }
    expectPunctuation(")");
    source = { kind: "schema", namespace, dimensions: schemaDimensions };
  } else {
    source = { kind: "namespace", namespace: parseIdentifier("namespace") };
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
          `label values must be single-quoted; found ${JSON.stringify(value.value)} after ${key} ${operator.value}`,
        );
      }
      whereClause.push({ key, operator: operator.value, value: value.value });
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

  const groupBy = [];
  if (peek().kind === "word" && peek().value.toUpperCase() === "GROUP") {
    position += 1;
    expectKeyword("BY");
    for (;;) {
      groupBy.push(parseIdentifier("GROUP BY label key"));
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
    metricName,
    source,
    where: whereClause,
    groupBy,
    orderBy,
    limit,
  };
}

/** Parses a query, throwing MetricsInsightsSyntaxError with the reason. */
function assertMetricsInsightsQuery(query) {
  return parseMetricsInsightsQuery(query);
}

module.exports = {
  AGGREGATE_FUNCTIONS,
  MetricsInsightsSyntaxError,
  WHERE_OPERATORS,
  assertMetricsInsightsQuery,
  parseMetricsInsightsQuery,
};
