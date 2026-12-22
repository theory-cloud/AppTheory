export declare function trimRepeatedCharStart(value: string, char: string): string;
export declare function trimRepeatedCharEnd(value: string, char: string): string;
export declare function trimRepeatedChar(value: string, char: string): string;
export declare function collapseRepeatedChar(value: string, char: string): string;
export declare function stripTrailingPort(value: string): string;
/**
 * Render one untrusted value inside a refusal message: quoted, with the
 * characters `JSON.stringify` leaves alone escaped as well.
 *
 * A refusal that quotes the value it refused is how a naming contract names what
 * it rejected, and the value is whatever the caller passed. Every refusal that
 * interpolates it goes through here, so the quoting is the same everywhere and
 * cannot be mistaken for sanitization it does not do.
 */
export declare function quoteForMessage(value: string): string;
