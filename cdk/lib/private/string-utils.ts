export function trimRepeatedCharStart(value: string, char: string): string {
  let start = 0;
  while (start < value.length && value[start] === char) {
    start += 1;
  }
  return start === 0 ? value : value.slice(start);
}

export function trimRepeatedCharEnd(value: string, char: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === char) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function trimRepeatedChar(value: string, char: string): string {
  return trimRepeatedCharEnd(trimRepeatedCharStart(value, char), char);
}

export function collapseRepeatedChar(value: string, char: string): string {
  let out = "";
  let previousWasChar = false;
  for (const current of value) {
    const isChar = current === char;
    if (isChar && previousWasChar) {
      continue;
    }
    out += current;
    previousWasChar = isChar;
  }
  return out;
}

export function stripTrailingPort(value: string): string {
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code < 48 || code > 57) {
      break;
    }
    end -= 1;
  }
  if (end === value.length || end === 0 || value[end - 1] !== ":") {
    return value;
  }
  return value.slice(0, end - 1);
}

/**
 * Escape one character of a refusal message's quoted value.
 *
 * `JSON.stringify` quotes a value and escapes the characters a JavaScript string
 * literal cares about, but it leaves `<`, `>` and the two Unicode line
 * separators intact. A value carrying `</script>` or U+2028 therefore survives
 * the quoting and can end the string or the line wherever the message is
 * rendered, and a reader of a CodeQL `js/bad-code-sanitization` finding sees
 * exactly that gap. The value stays readable — an ordinary identifier is
 * unchanged — while nothing in it can break out of the quotes it sits in.
 */
function escapeMessageCharacter(character: string): string {
  switch (character) {
    case "<":
      return "\\u003C";
    case ">":
      return "\\u003E";
    case "\u2028":
      return "\\u2028";
    case "\u2029":
      return "\\u2029";
    default:
      return character;
  }
}

/**
 * Render one untrusted value inside a refusal message: quoted, with the
 * characters `JSON.stringify` leaves alone escaped as well.
 *
 * A refusal that quotes the value it refused is how a naming contract names what
 * it rejected, and the value is whatever the caller passed. Every refusal that
 * interpolates it goes through here, so the quoting is the same everywhere and
 * cannot be mistaken for sanitization it does not do.
 */
export function quoteForMessage(value: string): string {
  return JSON.stringify(value).replace(/[<>\u2028\u2029]/g, escapeMessageCharacter);
}
