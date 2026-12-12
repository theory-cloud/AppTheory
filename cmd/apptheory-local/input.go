package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/theory-cloud/apptheory/v7/internal/localrunner"
)

const inputUsageText = `apptheory-local input resolves a repository at its derived revision.

Usage:
  apptheory-local input resolve --repository <owner/name> [--base-branch <branch>] --into <dir> [flags]
  apptheory-local input resolve --repository <owner/name> --tag <vX.Y.Z> --into <dir> [flags]

"resolve" resolves the address the fetch will really use, refuses anything that
is not one of the repository's two canonical addresses, observes the head through
the GitHub API - the one channel no configured rewrite reaches - fetches that
commit, and materializes exactly it into a fresh directory of the caller's own,
with no .git, no link and no escaping entry. It switches, resets and modifies
nothing in a checkout it reads, and it executes nothing it materializes. When the
API cannot answer the input is refused: there is no second channel, and no flag,
environment variable or argument supplies a head.

It reports the commit, the tree, the address used and the channel the head was
observed through. Every object it reads is read with replace refs disabled, so a
planted refs/replace/* ref cannot pass substituted bytes off as a genuine commit.

Flags:
`

// runInputCommand implements `apptheory-local input resolve`.
func runInputCommand(args []string) int {
	if len(args) == 0 {
		fmt.Fprint(os.Stderr, inputUsageText)
		return 2
	}
	action := args[0]
	switch action {
	case "resolve":
		return runInputResolve(args[1:])
	case commandHelpWord, "-h", commandHelp:
		fmt.Print(inputUsageText)
		return 0
	default:
		fmt.Fprintf(os.Stderr, "apptheory-local input: unknown action %q\n\n%s", action, inputUsageText)
		return 2
	}
}

func runInputResolve(args []string) int {
	flags := flag.NewFlagSet("apptheory-local input resolve", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	flags.Usage = func() {
		fmt.Print(inputUsageText)
		flags.PrintDefaults()
	}
	repository := flags.String("repository", "", "the repository to resolve, as <owner>/<name> (its one canonical identity)")
	baseBranch := flags.String("base-branch", "staging", "the base branch whose head is the input's revision")
	tag := flags.String("tag", "", "resolve a named release tag instead of a base-branch head")
	checkout := flags.String("checkout", "", "a registered checkout to read (default: derive and remove a throwaway one)")
	into := flags.String("into", "", "the caller-owned directory the commit is materialized into (created, or empty)")
	jsonOutput := flags.Bool("json", false, "print the resolution record as JSON")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if *repository == "" {
		fmt.Fprintln(os.Stderr, "apptheory-local input resolve: --repository is required")
		return 2
	}
	if *into == "" {
		fmt.Fprintln(os.Stderr, "apptheory-local input resolve: --into is required")
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	input, err := localrunner.ResolveHarnessInput(ctx, localrunner.HarnessInputRequest{
		Repository: *repository,
		BaseBranch: *baseBranch,
		Tag:        *tag,
		Checkout:   *checkout,
		Into:       *into,
		Stdout:     os.Stderr,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "apptheory-local input resolve: %v\n", err)
		return 1
	}
	if *jsonOutput {
		document, jsonErr := input.JSON()
		if jsonErr != nil {
			fmt.Fprintf(os.Stderr, "apptheory-local input resolve: %v\n", jsonErr)
			return 1
		}
		fmt.Println(string(document))
		return 0
	}
	fmt.Printf("repository: %s\n", input.Repository)
	if input.Tag != "" {
		fmt.Printf("ref:        tag %s\n", input.Tag)
	} else {
		fmt.Printf("ref:        %s\n", input.BaseBranch)
	}
	fmt.Printf("commit:     %s\n", input.Commit)
	fmt.Printf("tree:       %s\n", input.Tree)
	fmt.Printf("remote:     %s\n", input.Remote)
	if input.ConfiguredRemote != "" && input.ConfiguredRemote != input.Remote {
		fmt.Printf("configured: %s\n", input.ConfiguredRemote)
	}
	fmt.Printf("head via:   %s\n", input.HeadObservedVia)
	fmt.Printf("archive:    %s\n", input.ArchiveSHA256)
	fmt.Printf("directory:  %s\n", input.Directory)
	return 0
}
