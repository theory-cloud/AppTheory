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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoic3RyaW5nLXV0aWxzLmpzIiwic291cmNlcyI6WyJzdHJpbmctdXRpbHMudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7Ozs7Ozs7QUFBQSwrQkFBc0MsS0FBYSxFQUFFLElBQVk7SUFDL0QsSUFBSSxLQUFLLEdBQUcsQ0FBQyxDQUFDO0lBQ2QsT0FBTyxLQUFLLEdBQUcsS0FBSyxDQUFDLE1BQU0sSUFBSSxLQUFLLENBQUMsS0FBSyxDQUFDLEtBQUssSUFBSSxFQUFFLENBQUM7UUFDckQsS0FBSyxJQUFJLENBQUMsQ0FBQztJQUNiLENBQUM7SUFDRCxPQUFPLEtBQUssS0FBSyxDQUFDLENBQUMsQ0FBQyxDQUFDLEtBQUssQ0FBQyxDQUFDLENBQUMsS0FBSyxDQUFDLEtBQUssQ0FBQyxLQUFLLENBQUMsQ0FBQztBQUNsRCxDQUFDO0FBRUQsNkJBQW9DLEtBQWEsRUFBRSxJQUFZO0lBQzdELElBQUksR0FBRyxHQUFHLEtBQUssQ0FBQyxNQUFNLENBQUM7SUFDdkIsT0FBTyxHQUFHLEdBQUcsQ0FBQyxJQUFJLEtBQUssQ0FBQyxHQUFHLEdBQUcsQ0FBQyxDQUFDLEtBQUssSUFBSSxFQUFFLENBQUM7UUFDMUMsR0FBRyxJQUFJLENBQUMsQ0FBQztJQUNYLENBQUM7SUFDRCxPQUFPLEdBQUcsS0FBSyxLQUFLLENBQUMsTUFBTSxDQUFDLENBQUMsQ0FBQyxLQUFLLENBQUMsQ0FBQyxDQUFDLEtBQUssQ0FBQyxLQUFLLENBQUMsQ0FBQyxFQUFFLEdBQUcsQ0FBQyxDQUFDO0FBQzVELENBQUM7QUFFRCwwQkFBaUMsS0FBYSxFQUFFLElBQVk7SUFDMUQsT0FBTyxtQkFBbUIsQ0FBQyxxQkFBcUIsQ0FBQyxLQUFLLEVBQUUsSUFBSSxDQUFDLEVBQUUsSUFBSSxDQUFDLENBQUM7QUFDdkUsQ0FBQztBQUVELDhCQUFxQyxLQUFhLEVBQUUsSUFBWTtJQUM5RCxJQUFJLEdBQUcsR0FBRyxFQUFFLENBQUM7SUFDYixJQUFJLGVBQWUsR0FBRyxLQUFLLENBQUM7SUFDNUIsS0FBSyxNQUFNLE9BQU8sSUFBSSxLQUFLLEVBQUUsQ0FBQztRQUM1QixNQUFNLE1BQU0sR0FBRyxPQUFPLEtBQUssSUFBSSxDQUFDO1FBQ2hDLElBQUksTUFBTSxJQUFJLGVBQWUsRUFBRSxDQUFDO1lBQzlCLFNBQVM7UUFDWCxDQUFDO1FBQ0QsR0FBRyxJQUFJLE9BQU8sQ0FBQztRQUNmLGVBQWUsR0FBRyxNQUFNLENBQUM7SUFDM0IsQ0FBQztJQUNELE9BQU8sR0FBRyxDQUFDO0FBQ2IsQ0FBQztBQUVELDJCQUFrQyxLQUFhO0lBQzdDLElBQUksR0FBRyxHQUFHLEtBQUssQ0FBQyxNQUFNLENBQUM7SUFDdkIsT0FBTyxHQUFHLEdBQUcsQ0FBQyxFQUFFLENBQUM7UUFDZixNQUFNLElBQUksR0FBRyxLQUFLLENBQUMsVUFBVSxDQUFDLEdBQUcsR0FBRyxDQUFDLENBQUMsQ0FBQztRQUN2QyxJQUFJLElBQUksR0FBRyxFQUFFLElBQUksSUFBSSxHQUFHLEVBQUUsRUFBRSxDQUFDO1lBQzNCLE1BQU07UUFDUixDQUFDO1FBQ0QsR0FBRyxJQUFJLENBQUMsQ0FBQztJQUNYLENBQUM7SUFDRCxJQUFJLEdBQUcsS0FBSyxLQUFLLENBQUMsTUFBTSxJQUFJLEdBQUcsS0FBSyxDQUFDLElBQUksS0FBSyxDQUFDLEdBQUcsR0FBRyxDQUFDLENBQUMsS0FBSyxHQUFHLEVBQUUsQ0FBQztRQUNoRSxPQUFPLEtBQUssQ0FBQztJQUNmLENBQUM7SUFDRCxPQUFPLEtBQUssQ0FBQyxLQUFLLENBQUMsQ0FBQyxFQUFFLEdBQUcsR0FBRyxDQUFDLENBQUMsQ0FBQztBQUNqQyxDQUFDO0FBRUQ7Ozs7Ozs7Ozs7R0FVRztBQUNILFNBQVMsc0JBQXNCLENBQUMsU0FBaUI7SUFDL0MsUUFBUSxTQUFTLEVBQUUsQ0FBQztRQUNsQixLQUFLLEdBQUc7WUFDTixPQUFPLFNBQVMsQ0FBQztRQUNuQixLQUFLLEdBQUc7WUFDTixPQUFPLFNBQVMsQ0FBQztRQUNuQixLQUFLLFFBQVE7WUFDWCxPQUFPLFNBQVMsQ0FBQztRQUNuQixLQUFLLFFBQVE7WUFDWCxPQUFPLFNBQVMsQ0FBQztRQUNuQjtZQUNFLE9BQU8sU0FBUyxDQUFDO0lBQ3JCLENBQUM7QUFDSCxDQUFDO0FBRUQ7Ozs7Ozs7O0dBUUc7QUFDSCx5QkFBZ0MsS0FBYTtJQUMzQyxPQUFPLElBQUksQ0FBQyxTQUFTLENBQUMsS0FBSyxDQUFDLENBQUMsT0FBTyxDQUFDLG1CQUFtQixFQUFFLHNCQUFzQixDQUFDLENBQUM7QUFDcEYsQ0FBQyIsInNvdXJjZXNDb250ZW50IjpbImV4cG9ydCBmdW5jdGlvbiB0cmltUmVwZWF0ZWRDaGFyU3RhcnQodmFsdWU6IHN0cmluZywgY2hhcjogc3RyaW5nKTogc3RyaW5nIHtcbiAgbGV0IHN0YXJ0ID0gMDtcbiAgd2hpbGUgKHN0YXJ0IDwgdmFsdWUubGVuZ3RoICYmIHZhbHVlW3N0YXJ0XSA9PT0gY2hhcikge1xuICAgIHN0YXJ0ICs9IDE7XG4gIH1cbiAgcmV0dXJuIHN0YXJ0ID09PSAwID8gdmFsdWUgOiB2YWx1ZS5zbGljZShzdGFydCk7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiB0cmltUmVwZWF0ZWRDaGFyRW5kKHZhbHVlOiBzdHJpbmcsIGNoYXI6IHN0cmluZyk6IHN0cmluZyB7XG4gIGxldCBlbmQgPSB2YWx1ZS5sZW5ndGg7XG4gIHdoaWxlIChlbmQgPiAwICYmIHZhbHVlW2VuZCAtIDFdID09PSBjaGFyKSB7XG4gICAgZW5kIC09IDE7XG4gIH1cbiAgcmV0dXJuIGVuZCA9PT0gdmFsdWUubGVuZ3RoID8gdmFsdWUgOiB2YWx1ZS5zbGljZSgwLCBlbmQpO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gdHJpbVJlcGVhdGVkQ2hhcih2YWx1ZTogc3RyaW5nLCBjaGFyOiBzdHJpbmcpOiBzdHJpbmcge1xuICByZXR1cm4gdHJpbVJlcGVhdGVkQ2hhckVuZCh0cmltUmVwZWF0ZWRDaGFyU3RhcnQodmFsdWUsIGNoYXIpLCBjaGFyKTtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGNvbGxhcHNlUmVwZWF0ZWRDaGFyKHZhbHVlOiBzdHJpbmcsIGNoYXI6IHN0cmluZyk6IHN0cmluZyB7XG4gIGxldCBvdXQgPSBcIlwiO1xuICBsZXQgcHJldmlvdXNXYXNDaGFyID0gZmFsc2U7XG4gIGZvciAoY29uc3QgY3VycmVudCBvZiB2YWx1ZSkge1xuICAgIGNvbnN0IGlzQ2hhciA9IGN1cnJlbnQgPT09IGNoYXI7XG4gICAgaWYgKGlzQ2hhciAmJiBwcmV2aW91c1dhc0NoYXIpIHtcbiAgICAgIGNvbnRpbnVlO1xuICAgIH1cbiAgICBvdXQgKz0gY3VycmVudDtcbiAgICBwcmV2aW91c1dhc0NoYXIgPSBpc0NoYXI7XG4gIH1cbiAgcmV0dXJuIG91dDtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIHN0cmlwVHJhaWxpbmdQb3J0KHZhbHVlOiBzdHJpbmcpOiBzdHJpbmcge1xuICBsZXQgZW5kID0gdmFsdWUubGVuZ3RoO1xuICB3aGlsZSAoZW5kID4gMCkge1xuICAgIGNvbnN0IGNvZGUgPSB2YWx1ZS5jaGFyQ29kZUF0KGVuZCAtIDEpO1xuICAgIGlmIChjb2RlIDwgNDggfHwgY29kZSA+IDU3KSB7XG4gICAgICBicmVhaztcbiAgICB9XG4gICAgZW5kIC09IDE7XG4gIH1cbiAgaWYgKGVuZCA9PT0gdmFsdWUubGVuZ3RoIHx8IGVuZCA9PT0gMCB8fCB2YWx1ZVtlbmQgLSAxXSAhPT0gXCI6XCIpIHtcbiAgICByZXR1cm4gdmFsdWU7XG4gIH1cbiAgcmV0dXJuIHZhbHVlLnNsaWNlKDAsIGVuZCAtIDEpO1xufVxuXG4vKipcbiAqIEVzY2FwZSBvbmUgY2hhcmFjdGVyIG9mIGEgcmVmdXNhbCBtZXNzYWdlJ3MgcXVvdGVkIHZhbHVlLlxuICpcbiAqIGBKU09OLnN0cmluZ2lmeWAgcXVvdGVzIGEgdmFsdWUgYW5kIGVzY2FwZXMgdGhlIGNoYXJhY3RlcnMgYSBKYXZhU2NyaXB0IHN0cmluZ1xuICogbGl0ZXJhbCBjYXJlcyBhYm91dCwgYnV0IGl0IGxlYXZlcyBgPGAsIGA+YCBhbmQgdGhlIHR3byBVbmljb2RlIGxpbmVcbiAqIHNlcGFyYXRvcnMgaW50YWN0LiBBIHZhbHVlIGNhcnJ5aW5nIGA8L3NjcmlwdD5gIG9yIFUrMjAyOCB0aGVyZWZvcmUgc3Vydml2ZXNcbiAqIHRoZSBxdW90aW5nIGFuZCBjYW4gZW5kIHRoZSBzdHJpbmcgb3IgdGhlIGxpbmUgd2hlcmV2ZXIgdGhlIG1lc3NhZ2UgaXNcbiAqIHJlbmRlcmVkLCBhbmQgYSByZWFkZXIgb2YgYSBDb2RlUUwgYGpzL2JhZC1jb2RlLXNhbml0aXphdGlvbmAgZmluZGluZyBzZWVzXG4gKiBleGFjdGx5IHRoYXQgZ2FwLiBUaGUgdmFsdWUgc3RheXMgcmVhZGFibGUg4oCUIGFuIG9yZGluYXJ5IGlkZW50aWZpZXIgaXNcbiAqIHVuY2hhbmdlZCDigJQgd2hpbGUgbm90aGluZyBpbiBpdCBjYW4gYnJlYWsgb3V0IG9mIHRoZSBxdW90ZXMgaXQgc2l0cyBpbi5cbiAqL1xuZnVuY3Rpb24gZXNjYXBlTWVzc2FnZUNoYXJhY3RlcihjaGFyYWN0ZXI6IHN0cmluZyk6IHN0cmluZyB7XG4gIHN3aXRjaCAoY2hhcmFjdGVyKSB7XG4gICAgY2FzZSBcIjxcIjpcbiAgICAgIHJldHVybiBcIlxcXFx1MDAzQ1wiO1xuICAgIGNhc2UgXCI+XCI6XG4gICAgICByZXR1cm4gXCJcXFxcdTAwM0VcIjtcbiAgICBjYXNlIFwiXFx1MjAyOFwiOlxuICAgICAgcmV0dXJuIFwiXFxcXHUyMDI4XCI7XG4gICAgY2FzZSBcIlxcdTIwMjlcIjpcbiAgICAgIHJldHVybiBcIlxcXFx1MjAyOVwiO1xuICAgIGRlZmF1bHQ6XG4gICAgICByZXR1cm4gY2hhcmFjdGVyO1xuICB9XG59XG5cbi8qKlxuICogUmVuZGVyIG9uZSB1bnRydXN0ZWQgdmFsdWUgaW5zaWRlIGEgcmVmdXNhbCBtZXNzYWdlOiBxdW90ZWQsIHdpdGggdGhlXG4gKiBjaGFyYWN0ZXJzIGBKU09OLnN0cmluZ2lmeWAgbGVhdmVzIGFsb25lIGVzY2FwZWQgYXMgd2VsbC5cbiAqXG4gKiBBIHJlZnVzYWwgdGhhdCBxdW90ZXMgdGhlIHZhbHVlIGl0IHJlZnVzZWQgaXMgaG93IGEgbmFtaW5nIGNvbnRyYWN0IG5hbWVzIHdoYXRcbiAqIGl0IHJlamVjdGVkLCBhbmQgdGhlIHZhbHVlIGlzIHdoYXRldmVyIHRoZSBjYWxsZXIgcGFzc2VkLiBFdmVyeSByZWZ1c2FsIHRoYXRcbiAqIGludGVycG9sYXRlcyBpdCBnb2VzIHRocm91Z2ggaGVyZSwgc28gdGhlIHF1b3RpbmcgaXMgdGhlIHNhbWUgZXZlcnl3aGVyZSBhbmRcbiAqIGNhbm5vdCBiZSBtaXN0YWtlbiBmb3Igc2FuaXRpemF0aW9uIGl0IGRvZXMgbm90IGRvLlxuICovXG5leHBvcnQgZnVuY3Rpb24gcXVvdGVGb3JNZXNzYWdlKHZhbHVlOiBzdHJpbmcpOiBzdHJpbmcge1xuICByZXR1cm4gSlNPTi5zdHJpbmdpZnkodmFsdWUpLnJlcGxhY2UoL1s8PlxcdTIwMjhcXHUyMDI5XS9nLCBlc2NhcGVNZXNzYWdlQ2hhcmFjdGVyKTtcbn1cbiJdfQ==