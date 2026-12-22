package mcpfacade

import "strings"

// The dynamic-client-registration redirect-URI rule, in the framework's own
// byte grammar.
//
// This is the framework's implementation of Factory's paired contract
// `contracts/dcr-redirect-rule/v0.1` (Linear THE-3923, vendored verbatim under
// `contract-tests/conformance/dcr-redirect-rule-v0.1`). The rule exists because
// three implementations of the identical admission had drifted: Autheory's
// provider rule and TheoryMCP's faithful port admitted the whole 127.0.0.0/8
// range and IPv4-mapped loopback spellings, while this runtime admitted only
// `127.0.0.1`, `::1` and `localhost`, so the effective rule on the facade was
// the narrowest of three and nobody had written down which one was true.
//
// The contract's rule is its own grammar: an implementation does not parse the
// URI with the language's parser (`net/url` here), does not trim it with an
// idiom, and does not case-fold it with a Unicode fold. The only two operations
// performed on text are an ASCII fold (A-Z to a-z, every other code point
// unchanged) and exact comparison. Parsers were measured disagreeing with each
// other — and with themselves across releases — on the same bytes, and a
// security rule cannot rest on which interpreter is running.
//
// Do not "fix" this file by handing the value to `net/url`. That is the shape
// the contract was written to retire: `net/url` calls `[::01]` loopback and
// refuses an interior tab with a different answer than Python's `urlsplit`, and
// this rule must give one answer in every language.

// DCRApplicationTypeWeb and DCRApplicationTypeNative are the only two values the
// contract knows for the client's `application_type` member. The member is
// judged as sent: nothing trims or folds it, so `" native "` is an unknown type
// like any other value outside this pair.
const (
	DCRApplicationTypeWeb    = "web"
	DCRApplicationTypeNative = "native"
)

// DCR redirect scheme text, ASCII-folded.
const (
	dcrRedirectSchemeHTTP  = "http"
	dcrRedirectSchemeHTTPS = "https"
)

// dcrRedirectLoopbackHosts is the contract's closed loopback set: exactly three
// canonical spellings, compared as text after an ASCII fold. Not the rest of
// 127.0.0.0/8; not an IPv4-mapped form; not the same address in another
// spelling; not a name that merely starts like an address.
var dcrRedirectLoopbackHosts = map[string]struct{}{
	"127.0.0.1": {},
	"::1":       {},
	"localhost": {},
}

// DCRRedirectReason is one of the contract's fifteen reason codes: the rule that
// decided a redirect-URI admission and the reason it gives. Every refusal and
// every admission carries exactly one.
type DCRRedirectReason string

// The contract's fifteen reason codes, in the contract's documented order.
const (
	DCRRedirectReasonApplicationTypeUnknown DCRRedirectReason = "application_type_unknown"
	DCRRedirectReasonEmpty                  DCRRedirectReason = "empty"
	DCRRedirectReasonWhitespacePresent      DCRRedirectReason = "whitespace_present"
	DCRRedirectReasonFragmentPresent        DCRRedirectReason = "fragment_present"
	DCRRedirectReasonControlCharacter       DCRRedirectReason = "control_character"
	DCRRedirectReasonNonASCII               DCRRedirectReason = "non_ascii"
	DCRRedirectReasonMalformedEscape        DCRRedirectReason = "malformed_escape"
	DCRRedirectReasonNotAbsolute            DCRRedirectReason = "not_absolute"
	DCRRedirectReasonSchemeNotAllowed       DCRRedirectReason = "scheme_not_allowed"
	DCRRedirectReasonUserinfoPresent        DCRRedirectReason = "userinfo_present"
	DCRRedirectReasonAuthorityNotCanonical  DCRRedirectReason = "authority_not_canonical"
	DCRRedirectReasonHostNotLoopback        DCRRedirectReason = "host_not_loopback"
	DCRRedirectReasonNotAllowlisted         DCRRedirectReason = "not_allowlisted"
	DCRRedirectReasonNativeLoopback         DCRRedirectReason = "native_loopback"
	DCRRedirectReasonAllowlistedWeb         DCRRedirectReason = "allowlisted_web"
)

// DCRRedirectVerdict is the rule's decision for one redirect URI: whether it is
// admitted, and the reason code that decided it. A caller that only needs the
// boolean reads Admitted; a caller that reports or audits the refusal reads
// Reason.
type DCRRedirectVerdict struct {
	Admitted bool
	Reason   DCRRedirectReason
}

// JudgeDCRRedirectURI applies DCR redirect rule v0.1 to one redirect URI.
//
// applicationType is the client's `application_type` member as sent: nil is the
// member absent (the contract's `omitted` branch, the union of the two rules),
// and a pointer to the literal string the client sent otherwise — so a client
// that sends `" native "` or `"omitted"` is refused as
// application_type_unknown, exactly as the contract requires.
//
// httpsAllowlist is the deployment's closed https allowlist (contract R11). It
// is an input to the rule, not a constant of it: the contract governs how a
// member is matched — exact, byte-for-byte — and never which members a
// deployment admits. An empty allowlist admits no web client.
//
// The rules are applied in the contract's order and the first one that applies
// decides: R2 the application type as sent, R3 empty, R4 whitespace anywhere,
// R5 any `#`, R6 the other control code points, R7 any code point above
// U+007E, R8 a malformed percent-escape anywhere, R9 an absolute http or https
// URI with `//`, R10 the authority's shape, R11 the branch.
func JudgeDCRRedirectURI(
	redirectURI string,
	applicationType *string,
	httpsAllowlist []string,
) DCRRedirectVerdict {
	// R2 — the application type is judged first, as sent.
	if applicationType != nil {
		switch *applicationType {
		case DCRApplicationTypeWeb, DCRApplicationTypeNative:
		default:
			return dcrRedirectRefuse(DCRRedirectReasonApplicationTypeUnknown)
		}
	}

	parts := parseDCRRedirectURI(redirectURI)
	if parts.reason != "" {
		return dcrRedirectRefuse(parts.reason)
	}

	loopback := parts.scheme == dcrRedirectSchemeHTTP && dcrRedirectHostIsLoopback(parts.host)
	allowlisted := parts.scheme == dcrRedirectSchemeHTTPS && dcrRedirectAllowlisted(redirectURI, httpsAllowlist)

	switch {
	case applicationType == nil:
		// The member absent: the union of the two rules, never a widening of
		// either. An allowlisted https URI, then a loopback URI, then an http
		// URI that is not loopback, then anything else.
		switch {
		case allowlisted:
			return dcrRedirectAdmit(DCRRedirectReasonAllowlistedWeb)
		case loopback:
			return dcrRedirectAdmit(DCRRedirectReasonNativeLoopback)
		case parts.scheme == dcrRedirectSchemeHTTP:
			return dcrRedirectRefuse(DCRRedirectReasonHostNotLoopback)
		default:
			return dcrRedirectRefuse(DCRRedirectReasonNotAllowlisted)
		}
	case *applicationType == DCRApplicationTypeNative:
		// The native type: the loopback rule only. Nothing else admits a native
		// client — not the allowlist, not an https loopback.
		switch {
		case loopback:
			return dcrRedirectAdmit(DCRRedirectReasonNativeLoopback)
		case parts.scheme == dcrRedirectSchemeHTTP:
			return dcrRedirectRefuse(DCRRedirectReasonHostNotLoopback)
		default:
			return dcrRedirectRefuse(DCRRedirectReasonSchemeNotAllowed)
		}
	default:
		// The web type: the allowlist only, exact and byte-for-byte. The
		// loopback rule never admits a web client.
		if allowlisted {
			return dcrRedirectAdmit(DCRRedirectReasonAllowlistedWeb)
		}
		return dcrRedirectRefuse(DCRRedirectReasonNotAllowlisted)
	}
}

// dcrRedirectParts is the grammar's reading of one redirect URI: the ASCII-folded
// scheme and the host text, or the reason code that refused the value before a
// branch could be judged at all. The tail after the authority is never read.
type dcrRedirectParts struct {
	scheme string
	host   string
	reason DCRRedirectReason
}

// parseDCRRedirectURI applies rules R3 to R10 — every rule that judges the
// value's own bytes — and returns the scheme and host the branch rules need.
//
// R3 to R8 are whole-value rules and run in the contract's order, so the first
// refusal names one cause and never a compound one. R9 reads the scheme's shape
// and requires `//`, and R10 reads the authority's shape with the tail and port
// judged before an empty host.
func parseDCRRedirectURI(redirectURI string) dcrRedirectParts {
	if reason := dcrRedirectValueRefusal(redirectURI); reason != "" {
		return dcrRedirectParts{reason: reason}
	}

	scheme, authority, reason := dcrRedirectSplitAuthority(redirectURI)
	if reason != "" {
		return dcrRedirectParts{reason: reason}
	}

	host, reason := dcrRedirectAuthorityHost(authority)
	if reason != "" {
		return dcrRedirectParts{reason: reason}
	}

	return dcrRedirectParts{scheme: scheme, host: host}
}

// dcrRedirectValueRefusal applies R3 to R8 — the rules that judge the value's
// own bytes before any part of it is read — in the contract's order, so a
// refusal names one cause and never a compound one.
func dcrRedirectValueRefusal(redirectURI string) DCRRedirectReason {
	// R3 — the empty string.
	if redirectURI == "" {
		return DCRRedirectReasonEmpty
	}

	// R4 — no whitespace anywhere: the six ASCII whitespace code points.
	for index := 0; index < len(redirectURI); index++ {
		switch redirectURI[index] {
		case '\t', '\n', '\v', '\f', '\r', ' ':
			return DCRRedirectReasonWhitespacePresent
		}
	}

	// R5 — any `#`, the empty fragment marker included.
	if strings.Contains(redirectURI, "#") {
		return DCRRedirectReasonFragmentPresent
	}

	// R6 — no other control code point. R4 has already taken the six that are
	// whitespace, and a byte above U+007F is a non-ASCII code point (R7), not a
	// control one.
	for index := 0; index < len(redirectURI); index++ {
		if value := redirectURI[index]; value < 0x20 || value == 0x7F {
			return DCRRedirectReasonControlCharacter
		}
	}

	// R7 — no code point above U+007E: the rule reads ASCII only, before any
	// comparison, so a look-alike a Unicode fold would read as ASCII is refused
	// here.
	for index := 0; index < len(redirectURI); index++ {
		if redirectURI[index] > 0x7E {
			return DCRRedirectReasonNonASCII
		}
	}

	// R8 — every `%` starts a two-digit hexadecimal escape.
	for index := 0; index < len(redirectURI); index++ {
		if redirectURI[index] != '%' {
			continue
		}
		if index+2 >= len(redirectURI) ||
			!dcrRedirectHexDigit(redirectURI[index+1]) ||
			!dcrRedirectHexDigit(redirectURI[index+2]) {
			return DCRRedirectReasonMalformedEscape
		}
	}

	return ""
}

// dcrRedirectSplitAuthority applies R9: the text before the first `:` is the
// scheme when it has a scheme's shape, the scheme ASCII-folded must be http or
// https, exactly `//` must follow the colon, and the authority runs from there
// to the first `/`, `?` or the end of the value.
func dcrRedirectSplitAuthority(redirectURI string) (string, string, DCRRedirectReason) {
	colon := strings.IndexByte(redirectURI, ':')
	if colon < 0 || !dcrRedirectSchemeShape(redirectURI[:colon]) {
		return "", "", DCRRedirectReasonNotAbsolute
	}
	scheme := dcrRedirectASCIIFold(redirectURI[:colon])
	if scheme != dcrRedirectSchemeHTTP && scheme != dcrRedirectSchemeHTTPS {
		return "", "", DCRRedirectReasonSchemeNotAllowed
	}
	after := redirectURI[colon+1:]
	if !strings.HasPrefix(after, "//") {
		return "", "", DCRRedirectReasonNotAbsolute
	}
	rest := after[2:]
	end := len(rest)
	for index := 0; index < len(rest); index++ {
		if rest[index] == '/' || rest[index] == '?' {
			end = index
			break
		}
	}
	return scheme, rest[:end], ""
}

// dcrRedirectAuthorityHost applies R10: the authority's shape.
//
// By R4 to R7 the authority is printable ASCII without whitespace, and by R8
// every escape in it is well-formed; this rule reads its shape only. An `@`
// anywhere is a userinfo component, and a `%` or a `\` anywhere is not
// canonical — the authority is compared as text and never decoded. A host in
// brackets is the text between `[` and the first `]`, and it must be an IP
// literal's text (hexadecimal digits, `:` and `.`, with at least one `:`),
// followed by nothing, by `:` and digits, or by `:` alone. Otherwise a trailing
// `:` and digits — or `:` alone — is the port and the host is what precedes it,
// carrying no `:`, `[` or `]`. The shape of the tail and the port is judged
// before the empty host, so `[]:x` and `:x` name the tail's shape rather than
// the empty host.
func dcrRedirectAuthorityHost(authority string) (string, DCRRedirectReason) {
	if authority == "" {
		return "", DCRRedirectReasonNotAbsolute
	}
	if strings.ContainsRune(authority, '@') {
		return "", DCRRedirectReasonUserinfoPresent
	}
	if strings.ContainsAny(authority, "%\\") {
		return "", DCRRedirectReasonAuthorityNotCanonical
	}

	if strings.HasPrefix(authority, "[") {
		return dcrRedirectBracketedHost(authority)
	}

	host := authority
	if colon := strings.LastIndexByte(authority, ':'); colon >= 0 {
		if !dcrRedirectAllDigits(authority[colon+1:]) {
			return "", DCRRedirectReasonAuthorityNotCanonical
		}
		host = authority[:colon]
	}
	if strings.ContainsAny(host, ":[]") {
		return "", DCRRedirectReasonAuthorityNotCanonical
	}
	if host == "" {
		return "", DCRRedirectReasonNotAbsolute
	}
	return host, ""
}

// dcrRedirectBracketedHost reads an authority whose host is in brackets: the
// text between `[` and the first `]`, followed by nothing, by `:` and digits, or
// by `:` alone — and it must be an IP literal's text, hexadecimal digits, `:`
// and `.` with at least one `:`. The shape of the tail is judged before the
// empty host, so `[]:x` names the tail's shape rather than the empty host.
func dcrRedirectBracketedHost(authority string) (string, DCRRedirectReason) {
	closing := strings.IndexByte(authority, ']')
	if closing < 0 {
		return "", DCRRedirectReasonAuthorityNotCanonical
	}
	host := authority[1:closing]
	tail := authority[closing+1:]
	if tail != "" && (tail[0] != ':' || !dcrRedirectAllDigits(tail[1:])) {
		return "", DCRRedirectReasonAuthorityNotCanonical
	}
	if host == "" {
		return "", DCRRedirectReasonNotAbsolute
	}
	if !strings.Contains(host, ":") || !dcrRedirectIPLiteralShape(host) {
		return "", DCRRedirectReasonAuthorityNotCanonical
	}
	return host, ""
}

// dcrRedirectSchemeShape reports whether the text before a colon has a scheme's
// shape: a letter, then letters, digits, `+`, `-` or `.`.
func dcrRedirectSchemeShape(text string) bool {
	if text == "" {
		return false
	}
	for index := 0; index < len(text); index++ {
		value := text[index]
		switch {
		case value >= 'A' && value <= 'Z', value >= 'a' && value <= 'z':
			continue
		case index > 0 && (value >= '0' && value <= '9' || value == '+' || value == '-' || value == '.'):
			continue
		default:
			return false
		}
	}
	return true
}

// dcrRedirectIPLiteralShape reports whether bracketed host text is an IP
// literal's text: hexadecimal digits, `:` and `.`.
func dcrRedirectIPLiteralShape(text string) bool {
	for index := 0; index < len(text); index++ {
		value := text[index]
		switch {
		case value >= '0' && value <= '9',
			value >= 'A' && value <= 'F',
			value >= 'a' && value <= 'f',
			value == ':', value == '.':
			continue
		default:
			return false
		}
	}
	return true
}

// dcrRedirectAllDigits reports whether every byte is an ASCII decimal digit. An
// empty tail is all digits: `http://127.0.0.1:/cb` is a colon with no port text.
func dcrRedirectAllDigits(text string) bool {
	for index := 0; index < len(text); index++ {
		if text[index] < '0' || text[index] > '9' {
			return false
		}
	}
	return true
}

// dcrRedirectHexDigit reports whether a byte is an ASCII hexadecimal digit.
func dcrRedirectHexDigit(value byte) bool {
	switch {
	case value >= '0' && value <= '9', value >= 'A' && value <= 'F', value >= 'a' && value <= 'f':
		return true
	default:
		return false
	}
}

// dcrRedirectASCIIFold is the contract's only case operation: A-Z to a-z, every
// other byte unchanged. A Unicode fold would read `localhoſt` as `localhost`,
// which is why this rule does not use one.
func dcrRedirectASCIIFold(text string) string {
	needsFold := false
	for index := 0; index < len(text); index++ {
		if text[index] >= 'A' && text[index] <= 'Z' {
			needsFold = true
			break
		}
	}
	if !needsFold {
		return text
	}
	folded := []byte(text)
	for index, value := range folded {
		if value >= 'A' && value <= 'Z' {
			folded[index] = value + ('a' - 'A')
		}
	}
	return string(folded)
}

// dcrRedirectHostIsLoopback reports whether a host text, ASCII-folded, is one of
// the contract's three canonical loopback spellings.
func dcrRedirectHostIsLoopback(host string) bool {
	_, ok := dcrRedirectLoopbackHosts[dcrRedirectASCIIFold(host)]
	return ok
}

// dcrRedirectAllowlisted reports whether the value is an exact, byte-for-byte
// member of the deployment's closed allowlist. No normalization of any kind —
// the scheme's case included — makes a different string a member.
func dcrRedirectAllowlisted(redirectURI string, httpsAllowlist []string) bool {
	for _, member := range httpsAllowlist {
		if member == redirectURI {
			return true
		}
	}
	return false
}

func dcrRedirectRefuse(reason DCRRedirectReason) DCRRedirectVerdict {
	return DCRRedirectVerdict{Admitted: false, Reason: reason}
}

func dcrRedirectAdmit(reason DCRRedirectReason) DCRRedirectVerdict {
	return DCRRedirectVerdict{Admitted: true, Reason: reason}
}
