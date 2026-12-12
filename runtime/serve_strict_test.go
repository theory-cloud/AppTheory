package apptheory

import (
	"context"
	"strings"
	"testing"
)

func TestHandleStrict_ReturnsErrorOnInvalidPattern(t *testing.T) {
	app := New()
	_, err := app.HandleStrict("GET", "/{proxy+}/x", func(*Context) (*Response, error) {
		return Text(200, "ok"), nil
	})
	if err == nil {
		t.Fatal("expected HandleStrict to return an error for invalid pattern")
	}
}

func TestHandleStrict_NilAppReturnsError(t *testing.T) {
	var app *App
	_, err := app.HandleStrict("GET", "/", func(*Context) (*Response, error) {
		return Text(200, "ok"), nil
	})
	if err == nil {
		t.Fatal("expected nil app to return an error")
	}
}

// TestHandleStrict_ReturnsCanonicalErrorWithoutPanic proves the supported
// posture: the Strict path reports a registration failure as a value, and the
// fluent path reports the same failure by panicking, so the two surfaces cannot
// drift apart.
func TestHandleStrict_ReturnsCanonicalErrorWithoutPanic(t *testing.T) {
	handler := func(*Context) (*Response, error) { return Text(200, "ok"), nil }

	cases := []struct {
		name    string
		message string
		strict  func(*App) error
		fluent  func(*App)
	}{
		{
			name:    "invalid pattern",
			message: "invalid route pattern",
			strict: func(app *App) error {
				_, err := app.GetStrict("/x/{}", handler)
				return err
			},
			fluent: func(app *App) { app.Get("/x/{}", handler) },
		},
		{
			name:    "duplicate route",
			message: "duplicate route",
			strict: func(app *App) error {
				if _, err := app.GetStrict("/dup/{id}", handler); err != nil {
					return err
				}
				_, err := app.HandleStrict("get", "/dup/:id", handler)
				return err
			},
			fluent: func(app *App) {
				app.Get("/dup/{id}", handler)
				app.Handle("get", "/dup/:id", handler)
			},
		},
		{
			name:    "nil handler",
			message: "route handler is nil",
			strict: func(app *App) error {
				_, err := app.GetStrict("/nil", nil)
				return err
			},
			fluent: func(app *App) { app.Get("/nil", nil) },
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// A panic on the Strict path escapes this goroutine and fails the test,
			// which is exactly the contract being pinned.
			err := tc.strict(New(WithTier(TierP0)))
			if err == nil {
				t.Fatal("expected the Strict path to return an error")
			}
			appErr, ok := err.(*AppTheoryError)
			if !ok {
				t.Fatalf("expected *AppTheoryError, got %T (%v)", err, err)
			}
			if appErr.Code != errorCodeBadRequest || appErr.StatusCode != 400 {
				t.Fatalf("unexpected route registration error: %#v", appErr)
			}
			if !strings.Contains(appErr.Message, tc.message) {
				t.Fatalf("expected message to contain %q, got %q", tc.message, appErr.Message)
			}

			func() {
				defer func() {
					panicValue := recover()
					if panicValue == nil {
						t.Fatal("expected the fluent path to fail closed")
					}
					fluentErr, ok := panicValue.(*AppTheoryError)
					if !ok {
						t.Fatalf("expected *AppTheoryError panic, got %T", panicValue)
					}
					if fluentErr.Code != appErr.Code || fluentErr.Message != appErr.Message {
						t.Fatalf("fluent and Strict errors diverged: %#v vs %#v", fluentErr, appErr)
					}
				}()
				tc.fluent(New(WithTier(TierP0)))
			}()
		})
	}
}

func TestHandleStrict_RegistersValidRouteAndServes(t *testing.T) {
	app := New()
	if _, err := app.GetStrict("/ping", func(*Context) (*Response, error) {
		return Text(200, "pong"), nil
	}); err != nil {
		t.Fatalf("expected GetStrict to succeed, got err: %v", err)
	}

	resp := app.Serve(context.Background(), Request{Method: "GET", Path: "/ping"})
	if resp.Status != 200 {
		t.Fatalf("expected status 200, got %d", resp.Status)
	}
}

func TestHandle_FailsClosedOnInvalidRegistrations(t *testing.T) {
	handler := func(*Context) (*Response, error) { return Text(200, "ok"), nil }

	cases := []struct {
		name string
		fn   func()
	}{
		{
			name: "invalid pattern",
			fn: func() {
				New(WithTier(TierP0)).Get("/x/{}", handler)
			},
		},
		{
			name: "duplicate route",
			fn: func() {
				app := New(WithTier(TierP0))
				app.Get("/dup/{id}", handler)
				app.Handle("get", "/dup/:id", handler)
			},
		},
		{
			name: "nil handler",
			fn: func() {
				New(WithTier(TierP0)).Get("/nil", nil)
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			defer func() {
				r := recover()
				if r == nil {
					t.Fatal("expected registration panic")
				}
				appErr, ok := r.(*AppTheoryError)
				if !ok {
					t.Fatalf("expected AppTheoryError panic, got %T", r)
				}
				if appErr.Code != errorCodeBadRequest || appErr.StatusCode != 400 {
					t.Fatalf("unexpected route registration error: %#v", appErr)
				}
			}()
			tc.fn()
		})
	}
}

// Row 27: docs/core-patterns.md overstated what registration guarantees. The
// guarantee is narrower, and this test holds the corrected claim: a refused
// registration reports the canonical AppTheoryError, registers nothing for that
// entry, leaves every route that did register serving — so the table is partial,
// the runtime publishes no completeness signal, and a request whose own route was
// refused can still be answered by a less specific route that remains registered.
func TestRepro_AT27RefusedRouteLeavesADocumentedPartialTable(t *testing.T) {
	ok := func(*Context) (*Response, error) { return Text(200, "ok"), nil }

	app := New(WithTier(TierP0))
	app.Get("/before", ok)
	app.Get("/{proxy+}", ok)

	// The conditionally registered, authorization-bearing route is refused: its
	// handler is missing, which registration cannot distinguish from a typo.
	if _, err := app.GetStrict("/admin/secret", nil); err == nil {
		t.Fatal("expected the registration to be refused")
	} else {
		appErr, isAppTheoryError := err.(*AppTheoryError)
		if !isAppTheoryError {
			t.Fatalf("expected *AppTheoryError, got %T (%v)", err, err)
		}
		if appErr.Code != errorCodeBadRequest || appErr.StatusCode != 400 {
			t.Fatalf("expected the canonical registration error, got %#v", appErr)
		}
		if !strings.Contains(appErr.Message, "route handler is nil") {
			t.Fatalf("expected the error to name the refused entry's reason, got %q", appErr.Message)
		}
	}

	// The table is partial, not broken: registration still works afterwards and
	// every route that did register keeps serving.
	app.Get("/after", ok)
	for _, path := range []string{"/before", "/after"} {
		if resp := app.Serve(context.Background(), Request{Method: "GET", Path: path}); resp.Status != 200 {
			t.Fatalf("expected %s to serve from the partial table, got %d body=%s", path, resp.Status, resp.Body)
		}
	}

	// The documented hazard: the refused path is served by the less specific route
	// that is still registered, so a registration that never happened does not make
	// the path unreachable. This is what "log and continue" hides.
	refusedPath := app.Serve(context.Background(), Request{Method: "GET", Path: "/admin/secret"})
	if refusedPath.Status != 200 || string(refusedPath.Body) != "ok" {
		t.Fatalf("expected the still-registered catch-all route to answer the refused path, got %d body=%s", refusedPath.Status, refusedPath.Body)
	}

	// With nothing less specific registered the refused path is simply absent, and
	// a 404 is not a completeness signal: the runtime never reports that the
	// intended table failed to install.
	bare := New(WithTier(TierP0))
	bare.Get("/before", ok)
	if _, err := bare.GetStrict("/admin/secret", nil); err == nil {
		t.Fatal("expected the registration to be refused")
	}
	if got := bare.Serve(context.Background(), Request{Method: "GET", Path: "/admin/secret"}).Status; got != 404 {
		t.Fatalf("expected 404 for the path only the refused entry matched, got %d", got)
	}
	if got := bare.Serve(context.Background(), Request{Method: "GET", Path: "/before"}).Status; got != 200 {
		t.Fatalf("expected the registered route to still serve, got %d", got)
	}
}

// Control for row 27: an app whose registrations all succeeded serves its whole
// route table, including its not-found and method-not-allowed decisions.
func TestControl_AT27CompleteRouteTableStillServes(t *testing.T) {
	handler := func(*Context) (*Response, error) { return Text(200, "ok"), nil }

	app := New(WithTier(TierP1))
	if _, err := app.GetStrict("/ping", handler); err != nil {
		t.Fatalf("expected GetStrict to succeed, got err: %v", err)
	}
	if _, err := app.GetStrict("/badge/{id}", handler); err != nil {
		t.Fatalf("expected GetStrict to succeed, got err: %v", err)
	}

	resp := app.Serve(context.Background(), Request{Method: "GET", Path: "/ping"})
	if resp.Status != 200 {
		t.Fatalf("expected 200 from a complete route table, got %d body=%s", resp.Status, resp.Body)
	}
	resp = app.Serve(context.Background(), Request{Method: "GET", Path: "/badge/7"})
	if resp.Status != 200 {
		t.Fatalf("expected 200 from a registered parameter route, got %d body=%s", resp.Status, resp.Body)
	}
	resp = app.Serve(context.Background(), Request{Method: "GET", Path: "/missing"})
	if resp.Status != 404 {
		t.Fatalf("expected 404 from a complete route table, got %d", resp.Status)
	}
	resp = app.Serve(context.Background(), Request{Method: "POST", Path: "/ping"})
	if resp.Status != 405 {
		t.Fatalf("expected 405 from a complete route table, got %d", resp.Status)
	}
}
