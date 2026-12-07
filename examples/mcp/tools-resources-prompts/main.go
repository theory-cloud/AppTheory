package main

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/aws/aws-lambda-go/lambda"
	apptheory "github.com/theory-cloud/apptheory/v7/runtime"
	"github.com/theory-cloud/apptheory/v7/runtime/mcp"
)

type echoArgs struct {
	Message string `json:"message"`
}

func buildServer() *mcp.Server {
	srv := mcp.NewServer("tools-resources-prompts", "dev")

	_ = srv.Registry().RegisterTool(mcp.ToolDef{
		Name:        "echo",
		Description: "Echo back the provided message.",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"message":{"type":"string"}},"required":["message"]}`),
	}, mcp.WrapTool(mcp.ToolLifecycleOptions[echoArgs]{
		Name:       "echo",
		StrictJSON: true,
		Validate: func(_ context.Context, args echoArgs) error {
			if strings.TrimSpace(args.Message) == "" {
				return errors.New("message is required")
			}
			return nil
		},
	}, func(_ context.Context, in echoArgs) (*mcp.ToolResult, error) {
		return &mcp.ToolResult{
			Content: []mcp.ContentBlock{{Type: "text", Text: in.Message}},
		}, nil
	}))

	_ = srv.Resources().RegisterResource(mcp.ResourceDef{
		URI:      "file://hello.txt",
		Name:     "hello",
		MimeType: "text/plain",
	}, func(_ context.Context) ([]mcp.ResourceContent, error) {
		return []mcp.ResourceContent{{
			URI:      "file://hello.txt",
			MimeType: "text/plain",
			Text:     "hello world",
		}}, nil
	})

	_ = srv.Prompts().RegisterPrompt(mcp.PromptDef{
		Name:        "greet",
		Description: "Return a greeting message.",
		Arguments: []mcp.PromptArgument{
			{Name: "name", Required: true},
		},
	}, func(_ context.Context, args json.RawMessage) (*mcp.PromptResult, error) {
		var in struct {
			Name string `json:"name"`
		}
		_ = json.Unmarshal(args, &in)
		return &mcp.PromptResult{
			Messages: []mcp.PromptMessage{{
				Role:    "user",
				Content: mcp.ContentBlock{Type: "text", Text: "hello " + in.Name},
			}},
		}, nil
	})

	return srv
}

func buildApp() *apptheory.App {
	app := apptheory.New()
	h := buildServer().Handler()
	// examples-lint: allow unauthenticated-route this example demonstrates the MCP tool/resource/prompt surface over the transport; authorization is the auth-facade example's subject, and the row drives it over loopback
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
