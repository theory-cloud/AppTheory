package main

import (
	"context"
	"strings"
	"time"

	"github.com/aws/aws-lambda-go/lambdacontext"

	apptheory "github.com/theory-cloud/apptheory/v7/runtime"
)

func newAppTheoryFixtureAppP1(
	now time.Time,
	limits FixtureLimits,
	cors FixtureCORSConfig,
	httpErrorFormat string,
	requestIDSource string,
) *apptheory.App {
	opts := []apptheory.Option{
		apptheory.WithTier(apptheory.TierP1),
		apptheory.WithClock(fixedClock{now: now}),
		apptheory.WithIDGenerator(fixedIDGenerator{id: "req_test_123"}),
		apptheory.WithLimits(apptheory.Limits{
			MaxRequestBytes:  limits.MaxRequestBytes,
			MaxResponseBytes: limits.MaxResponseBytes,
		}),
		apptheory.WithCORS(apptheory.CORSConfig{
			AllowedOrigins:   cors.AllowedOrigins,
			AllowCredentials: cors.AllowCredentials,
			AllowHeaders:     cors.AllowHeaders,
			AllowMethods:     cors.AllowMethods,
		}),
		apptheory.WithAuthHook(func(ctx *apptheory.Context) (string, error) {
			authz := strings.TrimSpace(headerFirstValue(ctx.Request.Headers, "authorization"))
			if authz == "" {
				return "", apptheory.NewAppTheoryError("app.unauthorized", "unauthorized")
			}
			if strings.TrimSpace(headerFirstValue(ctx.Request.Headers, "x-force-forbidden")) != "" {
				return "", apptheory.NewAppTheoryError("app.forbidden", "forbidden")
			}
			return authorizedIdentity, nil
		}),
	}
	if strings.TrimSpace(httpErrorFormat) != "" {
		opts = append(opts, apptheory.WithHTTPErrorFormat(apptheory.HTTPErrorFormat(httpErrorFormat)))
	}
	if strings.TrimSpace(requestIDSource) != "" {
		opts = append(opts, apptheory.WithRequestIDSource(apptheory.RequestIDSource(requestIDSource)))
	}

	return apptheory.New(opts...)
}

func fixtureContext(now time.Time, remainingMS int) (context.Context, context.CancelFunc) {
	ctx := context.Background()
	if remainingMS <= 0 {
		return ctx, nil
	}
	return context.WithDeadline(ctx, now.Add(time.Duration(remainingMS)*time.Millisecond))
}

func fixtureLambdaContext(requestID string) context.Context {
	ctx := context.Background()
	if trimmed := strings.TrimSpace(requestID); trimmed != "" {
		ctx = lambdacontext.NewContext(ctx, &lambdacontext.LambdaContext{AwsRequestID: trimmed})
	}
	return ctx
}
