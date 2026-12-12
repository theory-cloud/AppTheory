package main

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/aws/aws-lambda-go/lambda"
	apptheory "github.com/theory-cloud/apptheory/v7/runtime"
	"github.com/theory-cloud/apptheory/v7/runtime/mcp"
)

type countdownArgs struct {
	Steps int `json:"steps"`
}

func buildServer() *mcp.Server {
	srv := mcp.NewServer("resumable-sse", "dev",
		// On Lambda, cap the initial keepalive listener before the function deadline.
		// Replay/resume GET requests with Last-Event-ID keep the normal replay path.
		mcp.WithInitialSessionListenerBudget(mcp.InitialSessionListenerBudgetOptions{
			SafetyBuffer: 5 * time.Second,
			MaxDuration:  25 * time.Second,
		}),
	)

	_ = srv.Registry().RegisterStreamingTool(mcp.ToolDef{
		Name:        "countdown",
		Description: "Emits progress events then returns a result.",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"steps":{"type":"integer","minimum":1}}}`),
	}, mcp.WrapStreamingTool(mcp.ToolLifecycleOptions[countdownArgs]{
		Name:       "countdown",
		StrictJSON: true,
	}, func(ctx context.Context, in countdownArgs, emit func(mcp.SSEEvent)) (*mcp.ToolResult, error) {
		if in.Steps <= 0 {
			in.Steps = 3
		}

		for i := 1; i <= in.Steps; i++ {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			default:
			}

			emit(mcp.SSEEvent{Data: map[string]any{
				"seq":     i,
				"total":   in.Steps,
				"message": fmt.Sprintf("step %d/%d", i, in.Steps),
			}})
			// The harness asserts the first event crosses the local transport
			// before this countdown finishes, so the gap is observable.
			time.Sleep(500 * time.Millisecond)
		}

		return &mcp.ToolResult{
			Content: []mcp.ContentBlock{{Type: "text", Text: "done"}},
		}, nil
	}))

	return srv
}

func buildApp() *apptheory.App {
	app := apptheory.New()
	h := buildServer().Handler()
	// examples-lint: allow unauthenticated-route this example demonstrates resumable MCP streaming over the transport; authorization is the auth-facade example's subject, and the row drives it over loopback
	app.Post("/mcp", h)
	app.Get("/mcp", h)
	app.Delete("/mcp", h)
	return app
}

func main() {
	app := buildApp()
	lambda.Start(func(ctx context.Context, event json.RawMessage) (any, error) {
		return app.HandleLambda(ctx, event)
	})
}
