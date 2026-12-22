"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.trimRepeatedCharStart = trimRepeatedCharStart;
exports.trimRepeatedCharEnd = trimRepeatedCharEnd;
exports.trimRepeatedChar = trimRepeatedChar;
exports.collapseRepeatedChar = collapseRepeatedChar;
exports.stripTrailingPort = stripTrailingPort;
exports.quoteForMessage = quoteForMessage;
function trimRepeatedCharStart(value, char) {
    let start = 0;
    while (start < value.length && value[start] === char) {
        start += 1;
    }
    return start === 0 ? value : value.slice(start);
}
function trimRepeatedCharEnd(value, char) {
    let end = value.length;
    while (end > 0 && value[end - 1] === char) {
        end -= 1;
    }
    return end === value.length ? value : value.slice(0, end);
}
function trimRepeatedChar(value, char) {
    return trimRepeatedCharEnd(trimRepeatedCharStart(value, char), char);
}
function collapseRepeatedChar(value, char) {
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
function stripTrailingPort(value) {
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
function escapeMessageCharacter(character) {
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
function quoteForMessage(value) {
    return JSON.stringify(value).replace(/[<>\u2028\u2029]/g, escapeMessageCharacter);
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoic3RyaW5nLXV0aWxzLmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsic3RyaW5nLXV0aWxzLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7O0FBQUEsc0RBTUM7QUFFRCxrREFNQztBQUVELDRDQUVDO0FBRUQsb0RBWUM7QUFFRCw4Q0FhQztBQXFDRCwwQ0FFQztBQXRGRCxTQUFnQixxQkFBcUIsQ0FBQyxLQUFhLEVBQUUsSUFBWTtJQUMvRCxJQUFJLEtBQUssR0FBRyxDQUFDLENBQUM7SUFDZCxPQUFPLEtBQUssR0FBRyxLQUFLLENBQUMsTUFBTSxJQUFJLEtBQUssQ0FBQyxLQUFLLENBQUMsS0FBSyxJQUFJLEVBQUUsQ0FBQztRQUNyRCxLQUFLLElBQUksQ0FBQyxDQUFDO0lBQ2IsQ0FBQztJQUNELE9BQU8sS0FBSyxLQUFLLENBQUMsQ0FBQyxDQUFDLENBQUMsS0FBSyxDQUFDLENBQUMsQ0FBQyxLQUFLLENBQUMsS0FBSyxDQUFDLEtBQUssQ0FBQyxDQUFDO0FBQ2xELENBQUM7QUFFRCxTQUFnQixtQkFBbUIsQ0FBQyxLQUFhLEVBQUUsSUFBWTtJQUM3RCxJQUFJLEdBQUcsR0FBRyxLQUFLLENBQUMsTUFBTSxDQUFDO0lBQ3ZCLE9BQU8sR0FBRyxHQUFHLENBQUMsSUFBSSxLQUFLLENBQUMsR0FBRyxHQUFHLENBQUMsQ0FBQyxLQUFLLElBQUksRUFBRSxDQUFDO1FBQzFDLEdBQUcsSUFBSSxDQUFDLENBQUM7SUFDWCxDQUFDO0lBQ0QsT0FBTyxHQUFHLEtBQUssS0FBSyxDQUFDLE1BQU0sQ0FBQyxDQUFDLENBQUMsS0FBSyxDQUFDLENBQUMsQ0FBQyxLQUFLLENBQUMsS0FBSyxDQUFDLENBQUMsRUFBRSxHQUFHLENBQUMsQ0FBQztBQUM1RCxDQUFDO0FBRUQsU0FBZ0IsZ0JBQWdCLENBQUMsS0FBYSxFQUFFLElBQVk7SUFDMUQsT0FBTyxtQkFBbUIsQ0FBQyxxQkFBcUIsQ0FBQyxLQUFLLEVBQUUsSUFBSSxDQUFDLEVBQUUsSUFBSSxDQUFDLENBQUM7QUFDdkUsQ0FBQztBQUVELFNBQWdCLG9CQUFvQixDQUFDLEtBQWEsRUFBRSxJQUFZO0lBQzlELElBQUksR0FBRyxHQUFHLEVBQUUsQ0FBQztJQUNiLElBQUksZUFBZSxHQUFHLEtBQUssQ0FBQztJQUM1QixLQUFLLE1BQU0sT0FBTyxJQUFJLEtBQUssRUFBRSxDQUFDO1FBQzVCLE1BQU0sTUFBTSxHQUFHLE9BQU8sS0FBSyxJQUFJLENBQUM7UUFDaEMsSUFBSSxNQUFNLElBQUksZUFBZSxFQUFFLENBQUM7WUFDOUIsU0FBUztRQUNYLENBQUM7UUFDRCxHQUFHLElBQUksT0FBTyxDQUFDO1FBQ2YsZUFBZSxHQUFHLE1BQU0sQ0FBQztJQUMzQixDQUFDO0lBQ0QsT0FBTyxHQUFHLENBQUM7QUFDYixDQUFDO0FBRUQsU0FBZ0IsaUJBQWlCLENBQUMsS0FBYTtJQUM3QyxJQUFJLEdBQUcsR0FBRyxLQUFLLENBQUMsTUFBTSxDQUFDO0lBQ3ZCLE9BQU8sR0FBRyxHQUFHLENBQUMsRUFBRSxDQUFDO1FBQ2YsTUFBTSxJQUFJLEdBQUcsS0FBSyxDQUFDLFVBQVUsQ0FBQyxHQUFHLEdBQUcsQ0FBQyxDQUFDLENBQUM7UUFDdkMsSUFBSSxJQUFJLEdBQUcsRUFBRSxJQUFJLElBQUksR0FBRyxFQUFFLEVBQUUsQ0FBQztZQUMzQixNQUFNO1FBQ1IsQ0FBQztRQUNELEdBQUcsSUFBSSxDQUFDLENBQUM7SUFDWCxDQUFDO0lBQ0QsSUFBSSxHQUFHLEtBQUssS0FBSyxDQUFDLE1BQU0sSUFBSSxHQUFHLEtBQUssQ0FBQyxJQUFJLEtBQUssQ0FBQyxHQUFHLEdBQUcsQ0FBQyxDQUFDLEtBQUssR0FBRyxFQUFFLENBQUM7UUFDaEUsT0FBTyxLQUFLLENBQUM7SUFDZixDQUFDO0lBQ0QsT0FBTyxLQUFLLENBQUMsS0FBSyxDQUFDLENBQUMsRUFBRSxHQUFHLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFDakMsQ0FBQztBQUVEOzs7Ozs7Ozs7O0dBVUc7QUFDSCxTQUFTLHNCQUFzQixDQUFDLFNBQWlCO0lBQy9DLFFBQVEsU0FBUyxFQUFFLENBQUM7UUFDbEIsS0FBSyxHQUFHO1lBQ04sT0FBTyxTQUFTLENBQUM7UUFDbkIsS0FBSyxHQUFHO1lBQ04sT0FBTyxTQUFTLENBQUM7UUFDbkIsS0FBSyxRQUFRO1lBQ1gsT0FBTyxTQUFTLENBQUM7UUFDbkIsS0FBSyxRQUFRO1lBQ1gsT0FBTyxTQUFTLENBQUM7UUFDbkI7WUFDRSxPQUFPLFNBQVMsQ0FBQztJQUNyQixDQUFDO0FBQ0gsQ0FBQztBQUVEOzs7Ozs7OztHQVFHO0FBQ0gsU0FBZ0IsZUFBZSxDQUFDLEtBQWE7SUFDM0MsT0FBTyxJQUFJLENBQUMsU0FBUyxDQUFDLEtBQUssQ0FBQyxDQUFDLE9BQU8sQ0FBQyxtQkFBbUIsRUFBRSxzQkFBc0IsQ0FBQyxDQUFDO0FBQ3BGLENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyJleHBvcnQgZnVuY3Rpb24gdHJpbVJlcGVhdGVkQ2hhclN0YXJ0KHZhbHVlOiBzdHJpbmcsIGNoYXI6IHN0cmluZyk6IHN0cmluZyB7XG4gIGxldCBzdGFydCA9IDA7XG4gIHdoaWxlIChzdGFydCA8IHZhbHVlLmxlbmd0aCAmJiB2YWx1ZVtzdGFydF0gPT09IGNoYXIpIHtcbiAgICBzdGFydCArPSAxO1xuICB9XG4gIHJldHVybiBzdGFydCA9PT0gMCA/IHZhbHVlIDogdmFsdWUuc2xpY2Uoc3RhcnQpO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gdHJpbVJlcGVhdGVkQ2hhckVuZCh2YWx1ZTogc3RyaW5nLCBjaGFyOiBzdHJpbmcpOiBzdHJpbmcge1xuICBsZXQgZW5kID0gdmFsdWUubGVuZ3RoO1xuICB3aGlsZSAoZW5kID4gMCAmJiB2YWx1ZVtlbmQgLSAxXSA9PT0gY2hhcikge1xuICAgIGVuZCAtPSAxO1xuICB9XG4gIHJldHVybiBlbmQgPT09IHZhbHVlLmxlbmd0aCA/IHZhbHVlIDogdmFsdWUuc2xpY2UoMCwgZW5kKTtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIHRyaW1SZXBlYXRlZENoYXIodmFsdWU6IHN0cmluZywgY2hhcjogc3RyaW5nKTogc3RyaW5nIHtcbiAgcmV0dXJuIHRyaW1SZXBlYXRlZENoYXJFbmQodHJpbVJlcGVhdGVkQ2hhclN0YXJ0KHZhbHVlLCBjaGFyKSwgY2hhcik7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBjb2xsYXBzZVJlcGVhdGVkQ2hhcih2YWx1ZTogc3RyaW5nLCBjaGFyOiBzdHJpbmcpOiBzdHJpbmcge1xuICBsZXQgb3V0ID0gXCJcIjtcbiAgbGV0IHByZXZpb3VzV2FzQ2hhciA9IGZhbHNlO1xuICBmb3IgKGNvbnN0IGN1cnJlbnQgb2YgdmFsdWUpIHtcbiAgICBjb25zdCBpc0NoYXIgPSBjdXJyZW50ID09PSBjaGFyO1xuICAgIGlmIChpc0NoYXIgJiYgcHJldmlvdXNXYXNDaGFyKSB7XG4gICAgICBjb250aW51ZTtcbiAgICB9XG4gICAgb3V0ICs9IGN1cnJlbnQ7XG4gICAgcHJldmlvdXNXYXNDaGFyID0gaXNDaGFyO1xuICB9XG4gIHJldHVybiBvdXQ7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBzdHJpcFRyYWlsaW5nUG9ydCh2YWx1ZTogc3RyaW5nKTogc3RyaW5nIHtcbiAgbGV0IGVuZCA9IHZhbHVlLmxlbmd0aDtcbiAgd2hpbGUgKGVuZCA+IDApIHtcbiAgICBjb25zdCBjb2RlID0gdmFsdWUuY2hhckNvZGVBdChlbmQgLSAxKTtcbiAgICBpZiAoY29kZSA8IDQ4IHx8IGNvZGUgPiA1Nykge1xuICAgICAgYnJlYWs7XG4gICAgfVxuICAgIGVuZCAtPSAxO1xuICB9XG4gIGlmIChlbmQgPT09IHZhbHVlLmxlbmd0aCB8fCBlbmQgPT09IDAgfHwgdmFsdWVbZW5kIC0gMV0gIT09IFwiOlwiKSB7XG4gICAgcmV0dXJuIHZhbHVlO1xuICB9XG4gIHJldHVybiB2YWx1ZS5zbGljZSgwLCBlbmQgLSAxKTtcbn1cblxuLyoqXG4gKiBFc2NhcGUgb25lIGNoYXJhY3RlciBvZiBhIHJlZnVzYWwgbWVzc2FnZSdzIHF1b3RlZCB2YWx1ZS5cbiAqXG4gKiBgSlNPTi5zdHJpbmdpZnlgIHF1b3RlcyBhIHZhbHVlIGFuZCBlc2NhcGVzIHRoZSBjaGFyYWN0ZXJzIGEgSmF2YVNjcmlwdCBzdHJpbmdcbiAqIGxpdGVyYWwgY2FyZXMgYWJvdXQsIGJ1dCBpdCBsZWF2ZXMgYDxgLCBgPmAgYW5kIHRoZSB0d28gVW5pY29kZSBsaW5lXG4gKiBzZXBhcmF0b3JzIGludGFjdC4gQSB2YWx1ZSBjYXJyeWluZyBgPC9zY3JpcHQ+YCBvciBVKzIwMjggdGhlcmVmb3JlIHN1cnZpdmVzXG4gKiB0aGUgcXVvdGluZyBhbmQgY2FuIGVuZCB0aGUgc3RyaW5nIG9yIHRoZSBsaW5lIHdoZXJldmVyIHRoZSBtZXNzYWdlIGlzXG4gKiByZW5kZXJlZCwgYW5kIGEgcmVhZGVyIG9mIGEgQ29kZVFMIGBqcy9iYWQtY29kZS1zYW5pdGl6YXRpb25gIGZpbmRpbmcgc2Vlc1xuICogZXhhY3RseSB0aGF0IGdhcC4gVGhlIHZhbHVlIHN0YXlzIHJlYWRhYmxlIOKAlCBhbiBvcmRpbmFyeSBpZGVudGlmaWVyIGlzXG4gKiB1bmNoYW5nZWQg4oCUIHdoaWxlIG5vdGhpbmcgaW4gaXQgY2FuIGJyZWFrIG91dCBvZiB0aGUgcXVvdGVzIGl0IHNpdHMgaW4uXG4gKi9cbmZ1bmN0aW9uIGVzY2FwZU1lc3NhZ2VDaGFyYWN0ZXIoY2hhcmFjdGVyOiBzdHJpbmcpOiBzdHJpbmcge1xuICBzd2l0Y2ggKGNoYXJhY3Rlcikge1xuICAgIGNhc2UgXCI8XCI6XG4gICAgICByZXR1cm4gXCJcXFxcdTAwM0NcIjtcbiAgICBjYXNlIFwiPlwiOlxuICAgICAgcmV0dXJuIFwiXFxcXHUwMDNFXCI7XG4gICAgY2FzZSBcIlxcdTIwMjhcIjpcbiAgICAgIHJldHVybiBcIlxcXFx1MjAyOFwiO1xuICAgIGNhc2UgXCJcXHUyMDI5XCI6XG4gICAgICByZXR1cm4gXCJcXFxcdTIwMjlcIjtcbiAgICBkZWZhdWx0OlxuICAgICAgcmV0dXJuIGNoYXJhY3RlcjtcbiAgfVxufVxuXG4vKipcbiAqIFJlbmRlciBvbmUgdW50cnVzdGVkIHZhbHVlIGluc2lkZSBhIHJlZnVzYWwgbWVzc2FnZTogcXVvdGVkLCB3aXRoIHRoZVxuICogY2hhcmFjdGVycyBgSlNPTi5zdHJpbmdpZnlgIGxlYXZlcyBhbG9uZSBlc2NhcGVkIGFzIHdlbGwuXG4gKlxuICogQSByZWZ1c2FsIHRoYXQgcXVvdGVzIHRoZSB2YWx1ZSBpdCByZWZ1c2VkIGlzIGhvdyBhIG5hbWluZyBjb250cmFjdCBuYW1lcyB3aGF0XG4gKiBpdCByZWplY3RlZCwgYW5kIHRoZSB2YWx1ZSBpcyB3aGF0ZXZlciB0aGUgY2FsbGVyIHBhc3NlZC4gRXZlcnkgcmVmdXNhbCB0aGF0XG4gKiBpbnRlcnBvbGF0ZXMgaXQgZ29lcyB0aHJvdWdoIGhlcmUsIHNvIHRoZSBxdW90aW5nIGlzIHRoZSBzYW1lIGV2ZXJ5d2hlcmUgYW5kXG4gKiBjYW5ub3QgYmUgbWlzdGFrZW4gZm9yIHNhbml0aXphdGlvbiBpdCBkb2VzIG5vdCBkby5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHF1b3RlRm9yTWVzc2FnZSh2YWx1ZTogc3RyaW5nKTogc3RyaW5nIHtcbiAgcmV0dXJuIEpTT04uc3RyaW5naWZ5KHZhbHVlKS5yZXBsYWNlKC9bPD5cXHUyMDI4XFx1MjAyOV0vZywgZXNjYXBlTWVzc2FnZUNoYXJhY3Rlcik7XG59XG4iXX0=