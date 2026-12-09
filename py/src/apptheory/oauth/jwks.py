"""Pure-Python RS256 JWT/JWKS validator with an OIDC discovery bootstrap.

No third-party crypto dependency is used: RSASSA-PKCS1-v1_5 verification is
implemented with integer arithmetic (``pow(signature, e, n)``) plus ``hashlib``.
Every failure path fails closed by raising :class:`OAuthBearerError`.
"""

from __future__ import annotations

import base64
import binascii
import functools
import hashlib
import hmac
import http.client
import ipaddress
import json as jsonlib
import re
import socket
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlparse

from apptheory.context import Context
from apptheory.oauth import (
    ERR_BEARER_TOKEN_EXPIRED,
    ERR_BEARER_TOKEN_INSUFFICIENT_SCOPE,
    ERR_BEARER_TOKEN_INVALID_AUDIENCE,
    ERR_INVALID_BEARER_TOKEN,
    ERR_INVALID_URL,
    BearerTokenClaims,
    BearerTokenClaimsValidator,
    OAuthBearerError,
    canonicalize_issuer_url,
)

HTTPGet = Callable[[str], tuple[int, dict[str, str], bytes]]

MAX_HTTP_RESPONSE_BYTES = 1 << 20
MAX_JWKS_KEYS = 64
HTTP_TIMEOUT_SECONDS = 10
# Bytes read from one response in a single step. The fetch deadline is re-armed
# before every step, so a trickling body cannot extend the total fetch.
_READ_CHUNK_BYTES = 64 * 1024
RS256 = "RS256"

# DER DigestInfo prefix for id-sha256: the AlgorithmIdentifier the PKCS#1 v1.5
# EMSA-PKCS1-v1_5 encoding carries ahead of the 32-byte SHA-256 digest.
_SHA256_DIGEST_INFO_PREFIX = bytes.fromhex("3031300d060960864801650304020105000420")
_BASE64URL_RE = re.compile(r"[A-Za-z0-9_-]*")

# Framework timing defaults, shared with the Go and TypeScript validators. The
# values are the documented defaults; callers override them explicitly.
_DEFAULT_CACHE_TTL_SECONDS = 900
_DEFAULT_REFRESH_COOLDOWN_SECONDS = 30

# Framework bounds on per-validator state, shared with the Go and TypeScript
# validators. A non-positive option means the framework default.
DEFAULT_MAX_KID_LENGTH = 256
DEFAULT_MAX_WINDOW_ENTRIES = 1024
DEFAULT_MAX_KEY_ENTRIES = 128
DEFAULT_MAX_UNKNOWN_KID_FETCHES = 32
DEFAULT_UNKNOWN_KID_FETCH_WINDOW_SECONDS = 60.0

# Explicit RFC 1918 and fc00::/7 membership, rather than ``is_private`` alone:
# from Python 3.13 ``IPv4Address.is_private`` also reports the documentation
# ranges (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24, ...), which would make
# this runtime disagree with Go and TypeScript about those addresses.
_PRIVATE_V4_NETWORKS = (
    ipaddress.IPv4Network("10.0.0.0/8"),
    ipaddress.IPv4Network("172.16.0.0/12"),
    ipaddress.IPv4Network("192.168.0.0/16"),
)
_PRIVATE_V6_NETWORK = ipaddress.IPv6Network("fc00::/7")


def classify_host_address(address: str) -> str:
    """Classifies one IP address literal as one of the shared host classes.

    The refused classes are loopback (``127.0.0.0/8``, ``::1``), link-local
    (``169.254.0.0/16``, ``fe80::/10``), private (``10.0.0.0/8``,
    ``172.16.0.0/12``, ``192.168.0.0/16``, ``fc00::/7``), unspecified
    (``0.0.0.0``, ``::``) and multicast (``224.0.0.0/4``, ``ff00::/8``);
    everything else is ``public``. An IPv4-mapped IPv6 address is classified by
    the IPv4 address it maps to, so ``::ffff:127.0.0.1`` is loopback. Anything
    that is not an address literal is ``invalid``, which is never connectable.
    """
    try:
        parsed = ipaddress.ip_address(str(address or "").strip())
    except ValueError:
        return "invalid"
    mapped = parsed.ipv4_mapped if isinstance(parsed, ipaddress.IPv6Address) else None
    if mapped is not None:
        parsed = mapped
    if parsed.is_loopback:
        return "loopback"
    if parsed.is_link_local:
        return "link_local"
    if _is_private_address(parsed):
        return "private"
    if parsed.is_unspecified:
        return "unspecified"
    if parsed.is_multicast:
        return "multicast"
    return "public"


def _is_private_address(parsed: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(parsed, ipaddress.IPv4Address):
        return any(parsed in network for network in _PRIVATE_V4_NETWORKS)
    return parsed in _PRIVATE_V6_NETWORK


def is_public_host_address(address: str) -> bool:
    """Reports whether one host address literal may be connected to."""
    return classify_host_address(address) == "public"


def _positive_or_default(value: int | None, default: int) -> int:
    if value is None:
        return default
    resolved = int(value)
    return resolved if resolved > 0 else default


def _positive_float_or_default(value: float | None, default: float) -> float:
    if value is None:
        return default
    try:
        resolved = float(value)
    except (TypeError, ValueError):
        return default
    return resolved if resolved > 0 else default


@dataclass(slots=True)
class JWKSValidatorOptions:
    issuer: str
    jwks_uri: str = ""
    discovery_url: str = ""
    http_get: HTTPGet | None = None
    # Disables the non-public-host check. Off by default; the framework never
    # enables it. Local development and the loopback test suites opt in.
    allow_private_hosts: bool = False
    # Bounds one discovery or JWKS fetch; the default matches the Go and
    # TypeScript validators. A non-positive value means the framework default,
    # so the three runtimes share one set of timing defaults.
    http_timeout_seconds: float = HTTP_TIMEOUT_SECONDS
    now: Callable[[], datetime] | None = None
    clock_skew_seconds: int = 0
    cache_ttl_seconds: int = 900
    refresh_cooldown_seconds: int = 30
    max_refresh_per_kid: int = 1
    # Bounds on per-validator state, shared with the Go and TypeScript
    # validators. A non-positive value means the framework default.
    max_kid_length: int = DEFAULT_MAX_KID_LENGTH
    max_window_entries: int = DEFAULT_MAX_WINDOW_ENTRIES
    max_key_entries: int = DEFAULT_MAX_KEY_ENTRIES
    max_unknown_kid_fetches: int = DEFAULT_MAX_UNKNOWN_KID_FETCHES
    unknown_kid_fetch_window_seconds: float = DEFAULT_UNKNOWN_KID_FETCH_WINDOW_SECONDS
    allowed_azp: list[str] = field(default_factory=list)
    # Derives the route-bound audience. A non-empty result must equal one aud
    # entry exactly. It is required: a validator that requires no audience
    # accepts every token its issuer signed, whichever resource the token was
    # minted for, so construction fails closed when it is unset and
    # allow_any_audience is not declared.
    required_audience: str | Callable[[Context], str] | None = None
    # Declares that this validator deliberately accepts tokens without binding
    # them to a resource. Off by default and never enabled by the framework.
    allow_any_audience: bool = False
    required_scopes: list[str] | Callable[[Context], list[str]] | None = None


@dataclass(slots=True)
class _CachedKey:
    n: int
    e: int
    expires_at: datetime


@dataclass
class _ResolutionWindow:
    """One ``kid``'s whole key-resolution, shared with every peer that follows it.

    ``settled`` releases the peers when the opening request's resolution ends -
    the fetch it started, any fetch it joined, and the publication-lag retry the
    contract permits - so a peer reaches the window's outcome instead of
    sampling a single fetch slot. ``settle`` runs in a ``finally``, so a
    rejecting or hanging resolution releases every peer at its bound too.
    """

    started_at: datetime
    settled: threading.Event = field(default_factory=threading.Event)

    def settle(self) -> None:
        self.settled.set()


def bootstrap_oidc_discovery(
    discovery_url: str,
    issuer: str,
    http_get: HTTPGet | None = None,
    *,
    timeout_seconds: float = HTTP_TIMEOUT_SECONDS,
) -> str:
    """Fetches an OIDC discovery document and returns its verified ``jwks_uri``.

    The fetch requires HTTPS, refuses any surfaced redirect, verifies the
    document's ``issuer`` equals the configured issuer (canonicalized), and
    requires a non-empty HTTPS ``jwks_uri``. Every failure fails closed. When no
    ``http_get`` is injected, the default transport is bounded by
    ``timeout_seconds``.
    """
    expected_issuer = canonicalize_issuer_url(issuer)
    if expected_issuer is None:
        raise OAuthBearerError(ERR_INVALID_URL, "configured issuer must be an absolute url")
    url = _normalize_secure_url(discovery_url)
    if url is None:
        raise OAuthBearerError(ERR_INVALID_URL, "discovery url must be an https absolute url")
    transport = http_get or functools.partial(
        _default_http_get,
        timeout=_positive_float_or_default(timeout_seconds, HTTP_TIMEOUT_SECONDS),
    )
    document = _http_get_document(transport, url)
    document_issuer = canonicalize_issuer_url(str(document.get("issuer") or ""))
    if document_issuer is None or document_issuer != expected_issuer:
        raise OAuthBearerError(ERR_INVALID_URL, "discovery issuer mismatch")
    raw_jwks_uri = document.get("jwks_uri")
    jwks_uri = _normalize_secure_url(raw_jwks_uri) if isinstance(raw_jwks_uri, str) else None
    if not isinstance(raw_jwks_uri, str) or not raw_jwks_uri.strip():
        raise OAuthBearerError(ERR_INVALID_URL, "discovery document is missing jwks_uri")
    if jwks_uri is None:
        raise OAuthBearerError(ERR_INVALID_URL, "jwks_uri must be an https absolute url")
    return jwks_uri


def new_jwks_validator(options: JWKSValidatorOptions) -> BearerTokenClaimsValidator:
    """Builds a route-aware RS256 bearer validator backed by a bounded JWKS cache.

    When ``jwks_uri`` is empty the OIDC discovery document at ``discovery_url``
    is fetched lazily on the first validation and its ``jwks_uri`` is trusted
    only after its issuer has been verified.
    """
    issuer = canonicalize_issuer_url(options.issuer)
    if issuer is None:
        raise ValueError(f"{ERR_INVALID_URL}: issuer must be an absolute URL")
    jwks_uri = str(_normalize_secure_url(options.jwks_uri) or "") if str(options.jwks_uri or "").strip() else ""
    discovery_url = (
        str(_normalize_secure_url(options.discovery_url) or "") if str(options.discovery_url or "").strip() else ""
    )
    if not jwks_uri and not discovery_url:
        raise ValueError(f"{ERR_INVALID_URL}: jwks_uri or discovery_url is required")
    if str(options.jwks_uri or "").strip() and not jwks_uri:
        raise ValueError(f"{ERR_INVALID_URL}: jwks_uri must be an https absolute URL")
    if str(options.discovery_url or "").strip() and not discovery_url:
        raise ValueError(f"{ERR_INVALID_URL}: discovery_url must be an https absolute URL")
    # The audience binding is part of what a JWKS validator is: refuse to build
    # one that would accept every token its issuer signed.
    if options.required_audience is None and not options.allow_any_audience:
        raise ValueError(
            "invalid bearer token: a jwks validator must bound the audience it accepts: "
            "set required_audience to the route-derived audience, or allow_any_audience to "
            "declare that these tokens carry none"
        )
    allowed_azp = {str(value).strip() for value in options.allowed_azp or [] if str(value).strip()}
    return _JWKSValidator(options, issuer, jwks_uri, discovery_url, allowed_azp).validate


class _JWKSValidator:
    def __init__(
        self,
        options: JWKSValidatorOptions,
        issuer: str,
        jwks_uri: str,
        discovery_url: str,
        allowed_azp: set[str],
    ) -> None:
        self._options = options
        self._issuer = issuer
        self._discovery_url = discovery_url
        self._allowed_azp = allowed_azp
        # An explicitly injected transport is caller-owned and is not re-timed
        # and never re-plumbed with the non-public-host guard; only the
        # framework default transport is bound to the configured timeout and
        # carries the guard. The documented override drops the guard by
        # switching the transport back to the stock connection class.
        self._http_get = options.http_get or functools.partial(
            _default_http_get,
            timeout=_positive_float_or_default(options.http_timeout_seconds, HTTP_TIMEOUT_SECONDS),
            allow_private_hosts=options.allow_private_hosts is True,
        )
        self._now = options.now or _utc_now
        self._skew = max(0, int(options.clock_skew_seconds or 0))
        # Non-positive values mean "use the framework default", matching Go and
        # TypeScript, so the three runtimes share one set of timing defaults.
        self._ttl_seconds = _positive_or_default(options.cache_ttl_seconds, _DEFAULT_CACHE_TTL_SECONDS)
        self._cooldown = timedelta(
            seconds=_positive_or_default(options.refresh_cooldown_seconds, _DEFAULT_REFRESH_COOLDOWN_SECONDS)
        )
        self._max_refresh_per_kid = _positive_or_default(options.max_refresh_per_kid, 1)
        self._max_kid_length = _positive_or_default(options.max_kid_length, DEFAULT_MAX_KID_LENGTH)
        self._max_window_entries = _positive_or_default(options.max_window_entries, DEFAULT_MAX_WINDOW_ENTRIES)
        self._max_key_entries = _positive_or_default(options.max_key_entries, DEFAULT_MAX_KEY_ENTRIES)
        self._max_unknown_kid_fetches = _positive_or_default(
            options.max_unknown_kid_fetches, DEFAULT_MAX_UNKNOWN_KID_FETCHES
        )
        self._fetch_window = timedelta(
            seconds=_positive_float_or_default(
                options.unknown_kid_fetch_window_seconds, DEFAULT_UNKNOWN_KID_FETCH_WINDOW_SECONDS
            )
        )
        self._jwks_uri = jwks_uri
        self._keys: dict[str, _CachedKey] = {}
        self._windows: dict[str, _ResolutionWindow] = {}
        self._fetch_window_start: datetime | None = None
        self._fetch_budget_used = 0
        # The bound one in-flight fetch can hold a peer. One refresh is one
        # transport call, and the default transport is already bound by this
        # timeout, so a waiter adds only scheduling slack to it; a fetch that
        # outlives the bound releases the waiter, which re-probes the cache and
        # fails closed as an unknown key rather than waiting indefinitely.
        self._fetch_timeout = _positive_float_or_default(options.http_timeout_seconds, HTTP_TIMEOUT_SECONDS)
        self._flight_wait_bound = self._fetch_timeout + 1.0
        # The bound on one kid's whole resolution: the max_refresh_per_kid + 1
        # fetches it may wait on, each bounded by the fetch timeout. A peer that
        # follows a window waits at most this long, so a rejecting or hanging
        # resolution releases every peer instead of stranding one.
        self._resolution_bound = (self._max_refresh_per_kid + 1) * self._fetch_timeout + 1.0
        # One validator serves every request in the execution environment, so
        # its cache, its per-kid windows and its unknown-kid fetch budget are
        # shared mutable state. Without this lock concurrent validation raises
        # "dictionary changed size during iteration" (a 500 on a valid token)
        # and lets every thread spend the same budget unit. The lock is
        # reentrant because _key_for calls the helpers below, and it is never
        # held across the network: a key-set fetch runs outside it, so a cached
        # kid keeps validating while one unknown kid's fetch is open.
        self._lock = threading.RLock()
        # The single in-flight key-set fetch, or None. Concurrent callers join
        # it instead of each spending a budget unit on their own fetch, which is
        # what keeps an unknown-kid burst from amplifying into fetch traffic.
        self._flight: threading.Event | None = None

    def validate(self, ctx: Context, token: str) -> BearerTokenClaims:
        header, claims, signing_input, signature = _parse_compact_jws(token)
        _require_rs256(header)
        kid = _require_kid(header)
        # The issuer is checked before the key lookup so a token for another
        # issuer can never steer a fetch, and again after verification so
        # nothing observed before the signature is what authorizes the request.
        _require_issuer(claims, self._issuer)
        now = _as_utc(self._now())
        key = self._key_for(kid, now)
        if key is None:
            raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN)
        if not _rsa_pkcs1_v15_sha256_verify(signing_input, signature, key.n, key.e):
            raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN)
        _require_issuer(claims, self._issuer)
        expires_at = _require_time_claims(claims, now, self._skew)
        audience = _require_audience(claims, _resolve_required_audience(self._options, ctx))
        _require_scopes(claims, _resolve_required_scopes(self._options, ctx))
        _require_authorized_party(claims, self._allowed_azp)
        return BearerTokenClaims(
            subject=str(claims.get("sub") or "").strip(),
            audience=audience,
            scopes=_claimed_scopes(claims),
            expires_at=expires_at,
        )

    def _take_fetch_budget(self, now: datetime) -> bool:
        """Consumes one unit of the global unknown-kid fetch budget.

        The window reopens once the configured window has elapsed since it
        opened; an exhausted budget refuses the fetch so a stream of distinct
        attacker-chosen kids cannot amplify token traffic into unbounded
        key-set traffic.
        """
        if self._fetch_window_start is None or now - self._fetch_window_start >= self._fetch_window:
            self._fetch_window_start = now
            self._fetch_budget_used = 0
        if self._fetch_budget_used >= self._max_unknown_kid_fetches:
            return False
        self._fetch_budget_used += 1
        return True

    def _refresh(self, now: datetime) -> bool:
        # Returns False when the global unknown-kid fetch budget refuses the
        # fetch; the caller then fails closed as an unknown key.
        #
        # The fetch is single-flight and the lock is not held across it: the
        # first caller owns the fetch, every other caller joins the same one
        # (consuming no budget unit) and is bounded by the fetch timeout plus
        # slack. Every caller re-probes the cache after the flight settles, so a
        # joined caller either finds the key the owner published or fails closed.
        with self._lock:
            flight = self._flight
            if flight is None:
                if not self._take_fetch_budget(now):
                    return False
                flight = threading.Event()
                self._flight = flight
                owner = True
            else:
                owner = False
        if not owner:
            flight.wait(self._flight_wait_bound)
            return True
        try:
            self._fetch_keys(now)
        finally:
            with self._lock:
                self._flight = None
            flight.set()
        return True

    def _fetch_keys(self, now: datetime) -> None:
        """Performs one key-set fetch and stores what it published.

        The network call and the document walk happen outside the cache lock;
        only the store is under it.
        """
        jwks_uri = self._jwks_uri
        if not jwks_uri:
            jwks_uri = bootstrap_oidc_discovery(self._discovery_url, self._issuer, self._http_get)
            with self._lock:
                self._jwks_uri = jwks_uri
        document = _http_get_document(self._http_get, jwks_uri)
        entries = document.get("keys")
        if not isinstance(entries, list) or not entries:
            raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN, "jwks document has no keys")
        if len(entries) > MAX_JWKS_KEYS:
            raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN, "jwks document has too many keys")
        expires_at = now + timedelta(seconds=self._ttl_seconds)
        refreshed: dict[str, _CachedKey] = {}
        for entry in entries:
            parsed = _parse_jwk(entry)
            if parsed is None:
                continue
            kid, modulus, exponent = parsed
            if len(kid) > self._max_kid_length:
                continue
            if kid in refreshed:
                continue
            refreshed[kid] = _CachedKey(n=modulus, e=exponent, expires_at=expires_at)
        with self._lock:
            for kid, entry in refreshed.items():
                # Re-store at the tail so every refresh orders the cache by the
                # document's key order, which keeps eviction deterministic.
                self._keys.pop(kid, None)
                self._keys[kid] = entry
            self._prune_keys(now)

    def _prune_keys(self, now: datetime) -> None:
        """Drops cache entries whose expiry has passed, then evicts the
        earliest-expiring entries until the cache holds at most
        ``max_key_entries`` entries."""
        for kid in [key for key, entry in self._keys.items() if now >= entry.expires_at]:
            del self._keys[kid]
        while len(self._keys) > self._max_key_entries:
            oldest = min(self._keys, key=lambda key: self._keys[key].expires_at)
            del self._keys[oldest]

    def _record_window(self, kid: str, now: datetime) -> _ResolutionWindow:
        """Opens and records a kid's resolution window, returning it.

        Entries older than the refresh cooldown are dropped, and a full map
        evicts its oldest entry first, so the map never holds more than
        ``max_window_entries`` entries however many distinct attacker-chosen
        kids arrive. The returned window is what peers follow, and the opener
        settles it when its whole permitted resolution ends.
        """
        for existing in [key for key, window in self._windows.items() if now - window.started_at >= self._cooldown]:
            del self._windows[existing]
        if len(self._windows) >= self._max_window_entries:
            oldest = min(self._windows, key=lambda key: self._windows[key].started_at)
            del self._windows[oldest]
        window = _ResolutionWindow(started_at=now)
        self._windows[kid] = window
        return window

    def _key_for(self, kid: str, now: datetime) -> _CachedKey | None:
        # A kid longer than max_kid_length is refused as unknown without
        # touching any map and without a fetch. An unknown kid opens one
        # resolution window per refresh cooldown: the first fetch populates the
        # cache and up to max_refresh_per_kid further fetches absorb key
        # publication lag. Every further unknown-kid token inside the cooldown
        # is rejected without another fetch, and the global unknown-kid fetch
        # budget caps the fetches distinct kids can trigger, so token traffic
        # cannot be amplified into key-set traffic.
        if len(kid) > self._max_kid_length:
            return None
        with self._lock:
            key = self._cached_key(kid, now)
            if key is not None:
                return key
            window = self._windows.get(kid)
        if window is not None and now - window.started_at < self._cooldown:
            # The window is open, but an open window does not mean the key set
            # has been seen: the request that opened it may still be fetching
            # the document that carries this kid, and it may still be inside the
            # publication-lag retry the contract permits. Refusing here would
            # fail a valid token only because a sibling request was
            # mid-resolution, which is the burst a Web Function actually sees.
            # So follow that resolution to its end: no fetch of our own, no
            # budget unit, and the refusal stands when nothing publishes the key.
            return self._follow_window(kid, window)
        with self._lock:
            window = self._record_window(kid, now)
        # The window is recorded before the fetch, so a failed or hung fetch
        # cannot be re-triggered by the same kid inside the cooldown. Everything
        # below runs without the cache lock: a refresh is network I/O, and a
        # cached kid must keep validating while one unknown kid's fetch is open.
        try:
            for _ in range(self._max_refresh_per_kid + 1):
                if not self._refresh(now):
                    return None
                with self._lock:
                    key = self._cached_key(kid, now)
                if key is not None:
                    return key
            return None
        finally:
            # Every peer following this window is released here, whether the
            # resolution found the key, spent its bound, or raised.
            window.settle()

    def _follow_window(self, kid: str, window: _ResolutionWindow) -> _CachedKey | None:
        """Reaches the outcome of a window another validation opened.

        Waits for that window's whole resolution - the fetch the opening request
        started, any fetch that request joined, and the publication-lag retry the
        contract permits - and then reads the cache the resolution filled.
        Following the window rather than one fetch slot is what makes the
        outcome the window's outcome: when the window's first step joined a fetch
        opened for a different kid, its own retry only starts after that fetch
        clears, so a peer watching only the slot would find it empty in between
        and refuse a key the window is about to publish.

        A settled window is not the end of the story either: a kid that missed
        stays inside its cooldown, and the rotation that carries it can reach the
        shared key set through a fetch a *different* kid opened moments later.
        That fetch is already paid for, so following it costs no budget unit.

        Both waits are bounded - the resolution by its own bound, the following
        by ``max_refresh_per_kid + 1`` fills inside that deadline - so a
        rejecting or hanging resolution releases the caller at its bound and a
        fill that does not publish this kid still ends in the refusal.
        """
        if not window.settled.wait(self._resolution_bound):
            return None
        deadline = time.monotonic() + self._resolution_bound
        for _ in range(self._max_refresh_per_kid + 1):
            with self._lock:
                found = self._cached_key(kid, _as_utc(self._now()))
                flight = self._flight
            if found is not None:
                return found
            if flight is None:
                return None
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not flight.wait(remaining):
                return None
        with self._lock:
            return self._cached_key(kid, _as_utc(self._now()))

    def _cached_key(self, kid: str, now: datetime) -> _CachedKey | None:
        entry = self._keys.get(kid)
        if entry is not None and now < entry.expires_at:
            return entry
        return None


def _rsa_pkcs1_v15_sha256_verify(message: bytes, signature: bytes, n: int, e: int) -> bool:
    """RSASSA-PKCS1-v1_5 (RFC 8017 §8.2.2) verification for SHA-256.

    Rebuilds the expected encoded message and compares it in constant time.
    """
    if n <= 0 or e <= 1:
        return False
    key_size = (n.bit_length() + 7) // 8
    digest_info = _SHA256_DIGEST_INFO_PREFIX + hashlib.sha256(bytes(message)).digest()
    padding_size = key_size - len(digest_info) - 3
    if padding_size < 8 or len(signature) != key_size:
        return False
    signature_int = int.from_bytes(bytes(signature), "big")
    if signature_int >= n:
        return False
    encoded = pow(signature_int, e, n).to_bytes(key_size, "big")
    expected = b"\x00\x01" + (b"\xff" * padding_size) + b"\x00" + digest_info
    return hmac.compare_digest(encoded, expected)


def _parse_compact_jws(token: str) -> tuple[dict[str, Any], dict[str, Any], bytes, bytes]:
    parts = str(token or "").strip().split(".")
    if len(parts) != 3:
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN)
    header_segment, payload_segment, signature_segment = parts
    if not header_segment or not payload_segment:
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN)
    try:
        header = _decode_json_object(header_segment)
        claims = _decode_json_object(payload_segment)
        signature = _b64url_decode(signature_segment)
    except (binascii.Error, UnicodeDecodeError, ValueError):
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN) from None
    # An unrecognized critical header must fail closed rather than be ignored.
    if header.get("crit") is not None:
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN)
    return header, claims, f"{header_segment}.{payload_segment}".encode("ascii"), signature


def _decode_json_object(segment: str) -> dict[str, Any]:
    decoded = jsonlib.loads(_b64url_decode(segment).decode("utf-8"))
    if not isinstance(decoded, dict):
        raise ValueError("expected a JSON object")
    return decoded


def _require_rs256(header: dict[str, Any]) -> None:
    if header.get("alg") != RS256:
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN)


def _require_kid(header: dict[str, Any]) -> str:
    kid = header.get("kid")
    if not isinstance(kid, str) or not kid.strip():
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN)
    return kid.strip()


def _require_issuer(claims: dict[str, Any], expected_issuer: str) -> None:
    token_issuer = canonicalize_issuer_url(str(claims.get("iss") or ""))
    if token_issuer is None or token_issuer != expected_issuer:
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN)


def _require_time_claims(claims: dict[str, Any], now: datetime, skew: int) -> datetime:
    now_seconds = now.timestamp()
    exp = _numeric_date(claims.get("exp"))
    if exp is None:
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN)
    if now_seconds >= exp + skew:
        raise OAuthBearerError(ERR_BEARER_TOKEN_EXPIRED)
    nbf = _numeric_date(claims.get("nbf"))
    if nbf is not None and now_seconds + skew < nbf:
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN)
    return datetime.fromtimestamp(exp, tz=UTC)


def _require_authorized_party(claims: dict[str, Any], allowed_azp: set[str]) -> None:
    # A present azp that is not a JSON string is a malformed claim rather than an
    # absent one, so it cannot read as the allow-listed client_id. Go and
    # TypeScript refuse the same value at their claim decode, whether or not an
    # allow-list is configured, so the type rule is enforced here unconditionally
    # too.
    value = claims.get("azp")
    if value is not None and not isinstance(value, str):
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN)
    if not allowed_azp:
        return
    # An azp that is absent (the key missing or JSON null) or empty falls back to
    # client_id, which is how the Go and TypeScript decoders read it. A present
    # azp is otherwise compared as it stands: a blank (whitespace) value is
    # refused rather than allowed to steer the check onto the client_id claim.
    # The allow-list holds trimmed values, so the comparison trims too.
    if not value:
        client_id = claims.get("client_id")
        value = client_id if isinstance(client_id, str) else ""
    trimmed = value.strip()
    if not trimmed or trimmed not in allowed_azp:
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN)


def _require_audience(claims: dict[str, Any], required: str) -> str:
    values = _claimed_audiences(claims)
    if required:
        if required not in values:
            raise OAuthBearerError(ERR_BEARER_TOKEN_INVALID_AUDIENCE)
        return required
    return values[0] if values else ""


def _require_scopes(claims: dict[str, Any], required: list[str]) -> None:
    if any(scope not in _claimed_scopes(claims) for scope in required):
        raise OAuthBearerError(ERR_BEARER_TOKEN_INSUFFICIENT_SCOPE)


def _claimed_audiences(claims: dict[str, Any]) -> list[str]:
    claim = claims.get("aud")
    if isinstance(claim, str):
        return [claim.strip()] if claim.strip() else []
    if isinstance(claim, list):
        return [value.strip() for value in claim if isinstance(value, str) and value.strip()]
    return []


def _claimed_scopes(claims: dict[str, Any]) -> list[str]:
    scopes: list[str] = []
    seen: set[str] = set()
    for source in (claims.get("scope"), claims.get("scp")):
        raw = [source] if isinstance(source, str) else source if isinstance(source, list) else []
        for value in raw:
            if not isinstance(value, str):
                continue
            for scope in value.split():
                if scope not in seen:
                    seen.add(scope)
                    scopes.append(scope)
    return scopes


def _resolve_required_audience(options: JWKSValidatorOptions, ctx: Context) -> str:
    configured = options.required_audience
    if configured is None:
        return ""
    if isinstance(configured, str):
        return configured.strip()
    return str(configured(ctx) or "").strip()


def _resolve_required_scopes(options: JWKSValidatorOptions, ctx: Context) -> list[str]:
    configured = options.required_scopes
    if configured is None:
        return []
    values = configured if isinstance(configured, list) else configured(ctx)
    return [str(scope).strip() for scope in values or [] if str(scope).strip()]


def _parse_jwk(entry: Any) -> tuple[str, int, int] | None:
    if not isinstance(entry, dict) or str(entry.get("kty") or "").strip().upper() != "RSA":
        return None
    use = str(entry.get("use") or "").strip()
    if use and use.lower() != "sig":
        return None
    alg = str(entry.get("alg") or "").strip()
    if alg and alg != RS256:
        return None
    kid = str(entry.get("kid") or "").strip()
    if not kid:
        return None
    modulus_raw = entry.get("n")
    exponent_raw = entry.get("e")
    if not isinstance(modulus_raw, str) or not isinstance(exponent_raw, str):
        return None
    try:
        modulus_bytes = _b64url_decode(modulus_raw)
        exponent_bytes = _b64url_decode(exponent_raw)
    except (binascii.Error, ValueError):
        return None
    modulus = int.from_bytes(modulus_bytes, "big")
    exponent = int.from_bytes(exponent_bytes, "big")
    if not modulus_bytes or not 3 <= exponent <= 0x7FFFFFFF:
        return None
    return kid, modulus, exponent


def _b64url_decode(segment: str) -> bytes:
    text = str(segment or "")
    if not _BASE64URL_RE.fullmatch(text):
        raise ValueError("segment is not base64url")
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _numeric_date(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return float(value)


def _http_get_document(http_get: HTTPGet, url: str) -> dict[str, Any]:
    status, _headers, body = _http_get_bytes(http_get, url)
    if status != 200:
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN, f"unexpected http status {status}")
    try:
        document = jsonlib.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN, "invalid json document") from None
    if not isinstance(document, dict):
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN, "invalid json document")
    return document


def _http_get_bytes(http_get: HTTPGet, url: str) -> tuple[int, dict[str, str], bytes]:
    if _normalize_secure_url(url) is None:
        raise OAuthBearerError(ERR_INVALID_URL, "endpoint must be an https absolute url")
    try:
        status, headers, body = http_get(url)
    except OAuthBearerError:
        raise
    except Exception as exc:
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN, "endpoint fetch failed") from exc
    code = int(status) if isinstance(status, int) and not isinstance(status, bool) else 0
    if 300 <= code < 400:
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN, "redirect refused")
    if not isinstance(body, bytes | bytearray) or len(body) > MAX_HTTP_RESPONSE_BYTES:
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN, "endpoint response is unusable")
    return code, dict(headers or {}), bytes(body)


def _default_http_get(
    url: str, timeout: float = HTTP_TIMEOUT_SECONDS, *, allow_private_hosts: bool = False
) -> tuple[int, dict[str, str], bytes]:
    # The caller validates that the URL is https before reaching this transport.
    budget = _positive_float_or_default(timeout, HTTP_TIMEOUT_SECONDS)
    # One deadline covers the whole exchange — the response head *and* its body.
    # The socket timeout bounds every single read, and the loop below stops
    # reading once the deadline has passed, so a response that delivers headers
    # and then stalls or trickles cannot stretch the total fetch past the fetch
    # timeout the way the per-read socket timeout alone allowed.
    deadline = time.monotonic() + budget
    request = urllib.request.Request(url, method="GET", headers={"accept": "application/json"})  # noqa: S310
    opener = urllib.request.build_opener(
        _RefuseRedirectHandler(),
        _GuardedHTTPSHandler(allow_private_hosts=allow_private_hosts),
    )
    try:
        with opener.open(request, timeout=budget) as response:
            body = _read_body_before(response, deadline)
            headers = {str(key).lower(): str(value) for key, value in response.headers.items()}
            return int(response.status), headers, body
    except urllib.error.HTTPError as exc:
        try:
            body = _read_body_before(exc, deadline)
        except Exception:  # noqa: BLE001
            body = b""
        return int(exc.code or 0), {}, body


def _read_body_before(response: Any, deadline: float) -> bytes:
    """Reads one response body, never past ``deadline``.

    ``HTTPResponse.read`` refills until it holds the requested amount, so a
    per-read socket timeout alone lets a slow trickle extend the total fetch
    without bound. This reads in bounded chunks instead, re-arming the socket
    timeout with the remaining budget before each chunk and stopping once the
    deadline has passed.
    """
    chunks: list[bytes] = []
    total = 0
    limit = MAX_HTTP_RESPONSE_BYTES + 1
    while total < limit:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("endpoint fetch timed out while reading the response")
        _arm_read_deadline(response, remaining)
        chunk = response.read1(min(_READ_CHUNK_BYTES, limit - total))
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
    return b"".join(chunks)


def _arm_read_deadline(response: Any, remaining: float) -> None:
    """Arms the response's socket with the remaining fetch budget.

    ``HTTPResponse`` reads through a buffered reader over a ``SocketIO`` and
    exposes no public accessor for that socket, so the socket is reached through
    the reader; an ``HTTPError`` wraps the response one level deeper. The chain
    is walked defensively: if the internals change shape the arm is skipped and
    each read falls back to the socket timeout the response was opened with.

    Certificate and host verification are untouched: the socket's timeout is the
    only attribute set here.
    """
    candidate: Any = response
    for _ in range(4):
        if isinstance(candidate, socket.socket):
            candidate.settimeout(remaining)
            return
        raw = getattr(candidate, "raw", None)
        inner = getattr(raw, "_sock", None)
        if isinstance(inner, socket.socket):
            inner.settimeout(remaining)
            return
        candidate = getattr(candidate, "fp", None)
        if candidate is None:
            return


class _RefuseRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Never follows a redirect: the surfaced 3xx fails closed upstream."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        return None


_AddressInfo = tuple[
    socket.AddressFamily,
    socket.SocketKind,
    int,
    str,
    tuple[str, int] | tuple[str, int, int, int] | tuple[int, bytes],
]


def _public_addresses(host: str, port: int | None) -> list[_AddressInfo]:
    """Resolves ``host`` and keeps only the addresses that are public."""
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [info for info in infos if is_public_host_address(str(info[4][0]))]


def _guarded_create_connection(
    address: tuple[str, int],
    timeout: float | None = None,
    source_address: tuple[str, int] | None = None,
) -> socket.socket:
    """Dials one address, but only after resolving and classifying it.

    Resolving the name, classifying every address it resolves to, and opening
    the socket are one step, so there is no window in which a name could
    resolve to a public address for the check and to a non-public one for the
    connection.
    """
    host, port = address
    addresses = _public_addresses(host, port)
    if not addresses:
        raise OAuthBearerError(ERR_INVALID_BEARER_TOKEN, "endpoint host is not a public address")
    last_error: OSError | None = None
    for family, socktype, proto, _canonical, sockaddr in addresses:
        candidate = socket.socket(family, socktype, proto)
        try:
            if timeout is not None:
                candidate.settimeout(timeout)
            if source_address:
                candidate.bind(source_address)
            candidate.connect(sockaddr)
        except OSError as exc:
            candidate.close()
            last_error = exc
            continue
        return candidate
    raise last_error or OSError(f"connection to {host!r} failed")


class _GuardedHTTPSConnection(http.client.HTTPSConnection):
    """An HTTPS connection that only ever dials a public address.

    The certificate is still verified against the URL's host name: the
    inherited ``connect`` wraps the socket returned here with
    ``server_hostname`` set to the host, never to the address dialed.
    """

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        # HTTPConnection.__init__ binds the dialer as an instance attribute, so
        # the guard replaces that binding rather than shadowing a class method:
        # connect() then reaches the resolver only through _create_connection.
        self._create_connection = _guarded_create_connection


class _GuardedHTTPSHandler(urllib.request.HTTPSHandler):
    """An HTTPS handler whose connections refuse non-public addresses.

    ``allow_private_hosts`` switches the handler back to the stock connection
    class, so the framework's documented override drops the guard instead of
    re-plumbing an injected transport.
    """

    def __init__(self, *, allow_private_hosts: bool = False, context: Any = None, check_hostname: bool | None = None):
        super().__init__(context=context, check_hostname=check_hostname)
        self._allow_private_hosts = allow_private_hosts
        # HTTPSHandler builds its own default context when none is given. Read it
        # back through getattr so the connection this handler opens shares that
        # context (including any check_hostname override) instead of building a
        # second one.
        if context is None:
            context = getattr(self, "_context", None)
        self._framework_context = context

    def https_open(self, req):  # type: ignore[override]
        connection = http.client.HTTPSConnection if self._allow_private_hosts else _GuardedHTTPSConnection
        return self.do_open(connection, req, context=self._framework_context)


def _normalize_secure_url(raw: str) -> str | None:
    """Returns the normalized HTTPS URL, or None when it is not a usable one."""
    parsed = urlparse(str(raw or "").strip())
    if parsed.scheme.lower() != "https" or not parsed.hostname:
        return None
    if parsed.username is not None or parsed.password is not None or parsed.fragment:
        return None
    return parsed._replace(scheme="https", fragment="").geturl()


def _as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def _utc_now() -> datetime:
    return datetime.now(UTC)


__all__ = [
    "JWKSValidatorOptions",
    "bootstrap_oidc_discovery",
    "new_jwks_validator",
]
