package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/theory-cloud/apptheory/v7/internal/localrunner"
)

const pruneUsageText = `apptheory-local prune prints the plan for the local runner's book, and removes the
plan's dead items only when an operator names a direction.

The book has four classes, and every item of it carries its owner record from the
moment it exists: a lane (lane.json), a port-block claim (.claims/<first>-<last>,
whose owner record is the record of the lane it names), a reservation record
(arbiter/<engine>/<lane>.json), and a run directory (<runs>/<app>-<run>/owner.json).

A dry run is the plan. It names the window and the engine in force once, prints one
line per item - the item's identity (its path, or for a reservation record its engine
and key), its class, its owner state and its reason - in a stable order, and prints
last the plan digest: the SHA-256 of exactly those lines, in the order printed. It
removes nothing.

An apply needs --direction <record>#<plan digest>. The record is a file this process
can read, its text must carry that digest, and the plan the apply would make now must
hash to it; an apply is refused without the flag, when the record is missing or
unreadable, when the record does not carry the digest, and when the plan has changed.
An applied plan appends direction=<record>#<digest> to every line, so the digest it
must match is the one the dry run printed.

The prune removes a lane, a claim, a reservation record or a run directory only when
all of these hold: its owner record is readable; no process with its recorded pid
exists at all (a pid that exists with another start time is dead for L5 and kept, and
the line says so); it is older than --older-than, counted from the creation instant
its owner record carries; it is not itself a link; and no checkout - a .git, directory
or file, anywhere within the tree - lies within it. Everything else is live,
unreadable or unknown and is never removed. Each item is re-proved immediately before
its removal and kept when it is no longer dead, and every removal goes through the
runner's ownership proof with its root scoped to that one item. It never stops,
removes or rewrites anything a live owner holds, whatever its name, and it never
touches a container, a network or a volume: it issues no Docker request that changes
anything.

Every prune, dry or applied, writes a receipt under <cache root>/prune-receipts/ with
the plan digest, the direction's record and digest, the window, the engine, every item
with its class and reason, every removal with the proof it passed, and the caller the
runner observed (pid, parent pid, user, whether a terminal is attached, and the host's
boot time). The prune never removes a receipt.

A prune is refused inside a lane's, a run's or an adopting harness row's environment,
which it knows by the runner's own markers and by the marker a harness sets for its
rows: APPTHEORY_LOCAL_RUN_MARKER, APPTHEORY_LOCAL_LANE_MARKER and
APPTHEORY_LOCAL_HARNESS_MARKER. A lane started before this version and a harness that
has not adopted the contract set no marker, and no local tool can see a marker that was
never set; for those, the direction gate above is the control.

What the gate cannot check, stated plainly: a local tool cannot tell a person from
another process of the same user. A same-user process that writes its own record
carrying its own dry run's digest can still apply. That is a deliberate violation of
the rule, visible in the receipt afterwards and the operator's to judge.

Usage:
  apptheory-local prune --lane-root <dir> [--engine <id>] [--older-than <duration>]
                        [--apply --direction <record>#<plan digest>] [--docker-host <endpoint>] [--arch <arch>]

Flags:
`

const censusUsageText = `apptheory-local census reports what the local runner's book holds for one engine, by
class and by owner state (live, dead, unreadable, unknown), with counts and bytes. It
removes nothing and writes nothing.

The book is the one prune reads: lanes, port-block claims, reservation records for the
engine, and run directories. Lanes and reservation records carry the engine that
admitted them; a run directory and a claim are the host's, because the runner creates
both without contacting a daemon.

Given --marker <m> the census exits non-zero when anything carrying that marker
remains and zero when nothing does: a harness sets its own marker in the environment
of every row it runs and runs the census for it after its rows, so a run that left
something of its own behind fails. An item carries a marker when the marker appears in
its identity, in the owner marker its record carries, or in the harness marker its own
record kept.

Usage:
  apptheory-local census --lane-root <dir> [--engine <id>] [--marker <marker>] [--json]
                         [--docker-host <endpoint>] [--arch <arch>]

Flags:
`

// bookFlags are the flags both book commands share.
type bookFlags struct {
	root   string
	engine string
	docker string
	arch   string
}

func registerBookFlags(flags *flag.FlagSet, book *bookFlags) {
	flags.StringVar(&book.root, "lane-root", "", "the directory lanes live under (default: the user cache directory)")
	flags.StringVar(&book.engine, "engine", "", "the engine whose book this is (default: the engine the daemon reports)")
	flags.StringVar(&book.docker, "docker-host", "", "select the container daemon endpoint explicitly")
	flags.StringVar(&book.arch, "arch", "", "the architecture the proof needs (default: this host's)")
}

func runPruneCommand(args []string) int {
	for _, arg := range args {
		if arg == "-h" || arg == "--help" || arg == commandHelpWord {
			fmt.Print(pruneUsageText)
			return 0
		}
	}
	flags := flag.NewFlagSet("apptheory-local prune", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	flags.Usage = func() {
		fmt.Print(pruneUsageText)
		flags.PrintDefaults()
	}
	book := &bookFlags{}
	registerBookFlags(flags, book)
	window := flags.Duration("older-than", 24*time.Hour, "only an item older than this window is dead (a window of 0 is refused)")
	apply := flags.Bool("apply", false, "remove the plan's dead items; needs --direction <record>#<plan digest>")
	direction := flags.String("direction", "", "the operator's direction: a record that carries the plan's digest, and the digest")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if flags.NArg() > 0 {
		fmt.Fprintf(os.Stderr, "apptheory-local prune: unexpected argument %q\n\n%s", flags.Arg(0), pruneUsageText)
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	result, err := localrunner.Prune(&localrunner.PruneRequest{
		Context:    ctx,
		LaneRoot:   book.root,
		EngineID:   book.engine,
		DockerHost: book.docker,
		Arch:       book.arch,
		OlderThan:  *window,
		Apply:      *apply,
		Direction:  *direction,
		Stdout:     os.Stdout,
	})
	if err != nil {
		// A refusal that still has a plan - the digest gate refusing an apply because
		// the book moved - prints the plan it saw, so the operator reads the line that
		// changed instead of a digest they cannot invert.
		if result != nil && len(result.Lines) > 0 {
			for _, line := range result.Lines {
				fmt.Fprintln(os.Stdout, line) //nolint:errcheck // the command's own output
			}
			fmt.Fprintf(os.Stdout, "plan digest: %s\n", result.Digest) //nolint:errcheck // the command's own output
		}
		fmt.Fprintf(os.Stderr, "apptheory-local prune: %v\n", err)
		return 1
	}
	result.Print(os.Stdout)
	return 0
}

func runCensusCommand(args []string) int {
	for _, arg := range args {
		if arg == "-h" || arg == "--help" || arg == commandHelpWord {
			fmt.Print(censusUsageText)
			return 0
		}
	}
	flags := flag.NewFlagSet("apptheory-local census", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	flags.Usage = func() {
		fmt.Print(censusUsageText)
		flags.PrintDefaults()
	}
	book := &bookFlags{}
	registerBookFlags(flags, book)
	marker := flags.String("marker", "", "fail when anything carrying this marker remains (a harness's own marker)")
	asJSON := flags.Bool("json", false, "print the report as JSON")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if flags.NArg() > 0 {
		fmt.Fprintf(os.Stderr, "apptheory-local census: unexpected argument %q\n\n%s", flags.Arg(0), censusUsageText)
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	report, err := localrunner.Census(&localrunner.CensusRequest{
		Context:    ctx,
		LaneRoot:   book.root,
		EngineID:   book.engine,
		DockerHost: book.docker,
		Arch:       book.arch,
		Marker:     *marker,
		Stdout:     os.Stdout,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "apptheory-local census: %v\n", err)
		return 1
	}
	if *asJSON {
		if err := writeCensusJSON(os.Stdout, report); err != nil {
			fmt.Fprintf(os.Stderr, "apptheory-local census: %v\n", err)
			return 1
		}
	} else {
		report.Print(os.Stdout)
	}
	if report.CensusFails() {
		fmt.Fprintf(os.Stderr, "apptheory-local census: %d item(s) still carry the marker %q\n", len(report.Marked), report.Marker)
		return 1
	}
	return 0
}

// writeCensusJSON prints the report as one JSON document.
func writeCensusJSON(out io.Writer, report *localrunner.CensusReport) error {
	encoded, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintln(out, string(encoded)); err != nil {
		return err
	}
	return nil
}

// bookCommandWords are the two words this file answers, so main's switch and its
// usage text name them in one place.
var bookCommandWords = []string{commandPrune, commandCensus}

// isBookCommand reports whether one word is one of the book's commands.
func isBookCommand(word string) bool {
	for _, name := range bookCommandWords {
		if strings.TrimSpace(word) == name {
			return true
		}
	}
	return false
}
