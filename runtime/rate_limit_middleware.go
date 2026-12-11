package apptheory

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"strings"

	"github.com/theory-cloud/apptheory/v7/pkg/limited"
)

// RateLimitDecisionKey is the Context key used by RateLimitMiddleware to store the last LimitDecision.
const RateLimitDecisionKey = "rate_limit_decision"

const anonymousRateLimitIdentifier = "anonymous"
const rateLimitCredentialFingerprintAlgorithm = "hmac-sha256"

// rateLimitIdentifierDomain is a stable framework domain separator, not a verification secret.
// It keeps default sensitive-header-derived limiter keys deterministic without storing the source value itself.
const rateLimitIdentifierDomain = "apptheory/rate-limit/identifier-fingerprint/v1"

type RateLimitConfig struct {
	// Limiter is required. If nil, RateLimitMiddleware is a no-op.
	Limiter limited.RateLimiter

	// FailClosed controls behavior when the limiter returns an error.
	// If false (default), requests proceed on limiter errors.
	FailClosed bool

	ExtractIdentifier func(ctx *Context) string
	ExtractResource   func(ctx *Context) string
	ExtractOperation  func(ctx *Context) string

	OnError     func(ctx *Context, err error)
	OnSuccess   func(ctx *Context, decision *limited.LimitDecision)
	OnRateLimit func(ctx *Context, decision *limited.LimitDecision)
}

func RateLimitMiddleware(config RateLimitConfig) Middleware {
	cfg := normalizeRateLimitConfig(config)

	return func(next Handler) Handler {
		if next == nil || cfg.Limiter == nil {
			return next
		}

		return func(ctx *Context) (*Response, error) {
			key := limited.RateLimitKey{
				Identifier: cfg.ExtractIdentifier(ctx),
				Resource:   cfg.ExtractResource(ctx),
				Operation:  cfg.ExtractOperation(ctx),
				Metadata: map[string]string{
					"method": ctx.Request.Method,
					"path":   ctx.Request.Path,
					"tenant": ctx.TenantID,
				},
			}

			decision, err := checkRateLimit(ctx.Context(), cfg.Limiter, key)
			if err != nil {
				if cfg.OnError != nil {
					cfg.OnError(ctx, err)
				}
				if !cfg.FailClosed {
					return next(ctx)
				}
				return nil, &AppError{Code: errorCodeInternal, Message: errorMessageInternal}
			}

			ctx.Set(RateLimitDecisionKey, decision)

			if decision != nil && !decision.Allowed {
				if cfg.OnRateLimit != nil {
					cfg.OnRateLimit(ctx, decision)
				}
				return nil, &AppError{Code: errorCodeRateLimited, Message: errorMessageRateLimited}
			}

			if cfg.OnSuccess != nil {
				cfg.OnSuccess(ctx, decision)
			}

			return next(ctx)
		}
	}
}

func normalizeRateLimitConfig(in RateLimitConfig) RateLimitConfig {
	cfg := in

	if cfg.ExtractIdentifier == nil {
		cfg.ExtractIdentifier = defaultRateLimitIdentifier
	}
	if cfg.ExtractResource == nil {
		cfg.ExtractResource = defaultRateLimitResource
	}
	if cfg.ExtractOperation == nil {
		cfg.ExtractOperation = defaultRateLimitOperation
	}

	return cfg
}

func checkRateLimit(ctx context.Context, limiter limited.RateLimiter, key limited.RateLimitKey) (*limited.LimitDecision, error) {
	if limiter == nil {
		return &limited.LimitDecision{Allowed: true}, nil
	}

	if atomic, ok := limiter.(limited.AtomicRateLimiter); ok {
		return atomic.CheckAndIncrement(ctx, key)
	}

	decision, err := limiter.CheckLimit(ctx, key)
	if err != nil {
		return nil, err
	}

	if decision != nil && decision.Allowed {
		if err := limiter.RecordRequest(ctx, key); err != nil {
			_ = err
		}
	}

	return decision, nil
}

// defaultRateLimitIdentifier resolves the limiter identity for one request.
//
// The validated identity comes first, deliberately: it is the only source a
// caller cannot choose. A credential-derived identity is taken from the
// credential before it is validated, so a caller that already carries a
// validated identity could otherwise escape its own bucket for free by adding an
// `x-api-key` or `Authorization` header — a fresh value per request is a fresh
// bucket per request (scan row 47). Ordering the validated identity first closes
// that escape and leaves the fallbacks below it exactly as documented.
//
// The remaining order is credential, then tenant, then `anonymous`. Both of the
// middle sources can be caller-selected on a route whose auth hook did not set
// them, which is the documented limit of this default: a route that must hold a
// limit against an unauthenticated caller supplies its own `ExtractIdentifier`
// (or mounts the limiter behind authentication). See
// docs/features/http-runtime.md "Rate-limit / load-shed hooks".
func defaultRateLimitIdentifier(ctx *Context) string {
	if ctx == nil {
		return anonymousRateLimitIdentifier
	}

	if id := strings.TrimSpace(ctx.AuthIdentity); id != "" {
		return id
	}

	if apiKey := firstHeaderValue(ctx.Request.Headers, "x-api-key"); apiKey != "" {
		return fingerprintRateLimitCredentialIdentifier("api_key", apiKey)
	}

	auth := firstHeaderValue(ctx.Request.Headers, "authorization")
	if strings.HasPrefix(auth, "Bearer ") {
		if token := strings.TrimSpace(strings.TrimPrefix(auth, "Bearer ")); token != "" {
			return fingerprintRateLimitCredentialIdentifier("bearer", token)
		}
	}

	if tenant := strings.TrimSpace(ctx.TenantID); tenant != "" {
		return tenant
	}

	return anonymousRateLimitIdentifier
}

func fingerprintRateLimitCredentialIdentifier(kind, credentialValue string) string {
	kind = strings.TrimSpace(kind)
	if kind == "" {
		kind = "credential"
	}
	if credentialValue == "" {
		return ""
	}

	mac := hmac.New(sha256.New, []byte(rateLimitIdentifierDomain))
	_, _ = mac.Write([]byte(kind))
	_, _ = mac.Write([]byte{0})
	_, _ = mac.Write([]byte(credentialValue))
	return kind + ":" + rateLimitCredentialFingerprintAlgorithm + ":" + hex.EncodeToString(mac.Sum(nil))
}

func defaultRateLimitResource(ctx *Context) string {
	if ctx == nil {
		return "/"
	}
	return ctx.Request.Path
}

func defaultRateLimitOperation(ctx *Context) string {
	if ctx == nil {
		return ""
	}
	return ctx.Request.Method
}
