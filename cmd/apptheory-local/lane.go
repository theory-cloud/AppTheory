package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/theory-cloud/apptheory/v7/internal/localrunner"
)

const laneUsageText = `apptheory-local lane allocates a lane's own namespaces and publishes the role
addresses inside it, so more than one harness can run on this host at once.

A lane owns everything two lanes could otherwise share: one contiguous port
block, host names of the form <role>.<lane>.localhost, container and network names
carrying its own prefix, its own state directory (the shared directory a run is
given, holding the CA and the IAM plane), and its own owner. Nothing here names an
application: a harness states which roles it needs.

Usage:
  apptheory-local lane up   --lane-id <id> --role <role> [--role <role>...] [flags]
  apptheory-local lane hosts --lane-id <id> [--json]
  apptheory-local lane role publish  --lane-id <id> --role <role> --port <n> --commit <sha> --tree <sha> [--json]
  apptheory-local lane role withdraw --lane-id <id> --role <role> --commit <sha> --tree <sha> [--json]
  apptheory-local lane role resolve  --lane-id <id> --role <role> [--json]
  apptheory-local lane role list     --lane-id <id> [--json]
  apptheory-local lane admit --lane-id <id> [--reserve-bytes <n>] [--wait <duration>] [flags]
  apptheory-local lane check --lane-id <id> [flags]
  apptheory-local lane arbiter [--json] [flags]
  apptheory-local lane ports [--json] [flags]
  apptheory-local lane down --lane-id <id>

"admit" reserves the stack's claim on the engine, re-reads every live record and
admits the lane only if usage + reservations + its own reserve fits
floor(0.75 x the engine's memory limit); otherwise it waits a bounded time and is
refused. Every decision is printed as the contract's record, with every number.
"check" compares the daemon's identity with the lane's and refuses the command
when the engine changed under the lane. "arbiter" reports the registry and prints
one manual remedy for one named record it could not read; it deletes nothing.
"ports" reports the port book - every lane's block and every block claim, with the
state of its owner and whether it still holds its span - classed the way the
allocation classes it, so a harness reads one answer and not an approximation of
it. It deletes nothing either.

"up" prints the lane record. "down" removes exactly what the lane started: the
containers and networks carrying its marker, its published role addresses and its
own directories, and nothing else. A role is published in a lane that declared it
and resolved only in its own lane.

"role publish" writes one role's address, carrying the commit and tree of what
serves it. "role withdraw" removes exactly that address, and only when the stored
record carries the commit and tree the caller names, so a harness's stop command
(a later process than the one that published) withdraws what it built without
touching the lane, its reservation, its port-block claim or another role's
address. One role per port: a port in a lane's block serves one role at a time,
and withdrawing an address frees its port for another role.

Flags:
`

// runLaneCommand implements `apptheory-local lane ...`.
func runLaneCommand(args []string) int {
	if len(args) == 0 {
		fmt.Fprint(os.Stderr, laneUsageText)
		return 2
	}
	action := args[0]
	switch action {
	case "up":
		return runLaneUp(args[1:])
	case commandDown:
		return runLaneDown(args[1:])
	case "hosts":
		return runLaneHosts(args[1:])
	case "role":
		return runLaneRole(args[1:])
	case "admit":
		return runLaneAdmit(args[1:])
	case "check":
		return runLaneCheck(args[1:])
	case "arbiter":
		return runLaneArbiter(args[1:])
	case "ports":
		return runLanePorts(args[1:])
	case commandHelpWord, "-h", commandHelp:
		fmt.Print(laneUsageText)
		return 0
	default:
		fmt.Fprintf(os.Stderr, "apptheory-local lane: unknown action %q\n\n%s", action, laneUsageText)
		return 2
	}
}

// laneFlags are the flags every lane action shares.
type laneFlags struct {
	laneID string
	root   string
	json   bool
	arch   string
	docker string
}

func registerLaneFlags(flags *flag.FlagSet, lane *laneFlags, withEngine bool) {
	flags.StringVar(&lane.laneID, "lane-id", "", "the lane's identifier (6 to 41 characters of a-z, 0-9 and -)")
	flags.StringVar(&lane.root, "lane-root", "", "the directory lanes live under (default: the user cache directory)")
	flags.BoolVar(&lane.json, "json", false, "print the record as JSON")
	if withEngine {
		flags.StringVar(&lane.docker, "docker-host", "", "select this container daemon endpoint explicitly")
		flags.StringVar(&lane.arch, "arch", "", "the architecture the proof needs (default: this host's)")
	}
}

func runLaneUp(args []string) int {
	flags := flag.NewFlagSet("apptheory-local lane up", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	flags.Usage = func() {
		fmt.Print(laneUsageText)
		flags.PrintDefaults()
	}
	lane := &laneFlags{}
	registerLaneFlags(flags, lane, true)
	var roles stringList
	flags.Var(&roles, "role", "a role this lane serves (repeatable; each gets <role>.<lane>.localhost)")
	namePrefix := flags.String("name-prefix", "", "container and network name prefix (default: the lane id)")
	portBlock := flags.Int("port-block", 0, fmt.Sprintf("how many ports the lane's block holds (default %d)", localrunner.DefaultLanePortBlock))
	portBase := flags.Int("port-base", 0, "start the lane's block at this port (default: derive it from the lane id)")
	ownerPID := flags.Int("owner-pid", 0, "the process whose lifetime is the lane's (default: the invoking process's parent, which is the harness)")
	ownerStarted := flags.String("owner-started-at", "", "the instant the operating system reports the owner started (default: read it from the operating system)")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if lane.laneID == "" {
		fmt.Fprintln(os.Stderr, "apptheory-local lane up: --lane-id is required")
		return 2
	}
	if len(roles) == 0 {
		fmt.Fprintln(os.Stderr, "apptheory-local lane up: declare at least one --role")
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	record, err := localrunner.AllocateLane(ctx, localrunner.LaneUpRequest{
		LaneID:         lane.laneID,
		Roles:          roles,
		NamePrefix:     *namePrefix,
		PortBlock:      *portBlock,
		PortBase:       *portBase,
		Root:           lane.root,
		DockerHost:     lane.docker,
		Arch:           lane.arch,
		OwnerPID:       *ownerPID,
		OwnerStartedAt: *ownerStarted,
		Stdout:         os.Stderr,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "apptheory-local lane up: %v\n", err)
		return 1
	}
	if lane.json {
		document, jsonErr := record.JSON()
		if jsonErr != nil {
			fmt.Fprintf(os.Stderr, "apptheory-local lane up: %v\n", jsonErr)
			return 1
		}
		fmt.Println(string(document))
		return 0
	}
	fmt.Printf("lane:        %s\n", record.LaneID)
	fmt.Printf("engine:      %s (%s)\n", record.Engine.ID, record.Engine.Architecture)
	fmt.Printf("name prefix: %s\n", record.NamePrefix)
	fmt.Printf("ports:       %d-%d\n", record.Ports.First, record.Ports.Last)
	fmt.Printf("state dir:   %s\n", record.StateDir)
	fmt.Printf("owner:       pid=%d started_at=%s marker=%s\n", record.Owner.PID, record.Owner.StartedAt, record.Owner.Marker)
	fmt.Println("hostnames:")
	for _, hostname := range record.Hostnames {
		fmt.Printf("  https://%s -> 127.0.0.1\n", hostname)
	}
	fmt.Printf("run with:    --lane %s\n", record.LaneID)
	return 0
}

func runLaneAdmit(args []string) int {
	flags := flag.NewFlagSet("apptheory-local lane admit", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	flags.Usage = func() {
		fmt.Print(laneUsageText)
		flags.PrintDefaults()
	}
	lane := &laneFlags{}
	registerLaneFlags(flags, lane, true)
	reserveBytes := flags.Int64("reserve-bytes", 0, "what this stack reserves, in bytes (omit for the runner's default; a declared zero is refused)")
	wait := flags.Duration("wait", 0, "how long a claim that does not fit waits before it is refused (default 5m)")
	cacheRoot := flags.String("cache-root", "", "the runner's cache root, where the registry lives (default: one level above the lanes root)")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if lane.laneID == "" {
		fmt.Fprintln(os.Stderr, "apptheory-local lane admit: --lane-id is required")
		return 2
	}
	// A declared reserve is passed through even when it is zero, so the runner can
	// refuse it: zero is not a declaration. An omitted flag takes the default.
	var reserve *int64
	explicitReserve := false
	flags.Visit(func(visited *flag.Flag) {
		if visited.Name == "reserve-bytes" {
			explicitReserve = true
		}
	})
	if explicitReserve {
		reserve = reserveBytes
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	root := *cacheRoot
	if root == "" {
		derived, deriveErr := localrunner.CacheRoot(lane.root)
		if deriveErr != nil {
			fmt.Fprintf(os.Stderr, "apptheory-local lane admit: %v\n", deriveErr)
			return 1
		}
		root = derived
	}
	// A claim belongs to a lane, so it is written under that lane's own owner.
	record, err := localrunner.LoadLane(lane.root, lane.laneID)
	if err != nil {
		fmt.Fprintf(os.Stderr, "apptheory-local lane admit: %v\n", err)
		return 1
	}
	admission, err := localrunner.AdmitLane(ctx, localrunner.AdmissionRequest{
		LaneID:     lane.laneID,
		Reserve:    reserve,
		Root:       root,
		DockerHost: lane.docker,
		Arch:       lane.arch,
		Owner:      &record.Owner,
		Wait:       *wait,
		Stdout:     os.Stderr,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "apptheory-local lane admit: %v\n", err)
		return 1
	}
	if admission.Decision == nil {
		fmt.Fprintln(os.Stderr, "apptheory-local lane admit: no decision was reached")
		return 1
	}
	printAdmissionDecision(lane.json, admission.Decision)
	if admission.Decision.Decision != "admitted" {
		return 1
	}
	return 0
}

func runLaneCheck(args []string) int {
	flags := flag.NewFlagSet("apptheory-local lane check", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	flags.Usage = func() {
		fmt.Print(laneUsageText)
		flags.PrintDefaults()
	}
	lane := &laneFlags{}
	registerLaneFlags(flags, lane, true)
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if lane.laneID == "" {
		fmt.Fprintln(os.Stderr, "apptheory-local lane check: --lane-id is required")
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	engine, err := localrunner.CheckLaneEngine(ctx, lane.root, lane.laneID, lane.docker, lane.arch)
	if err != nil {
		fmt.Fprintf(os.Stderr, "apptheory-local lane check: %v\n", err)
		return 1
	}
	if lane.json {
		document, jsonErr := json.MarshalIndent(engine, "", "  ")
		if jsonErr != nil {
			fmt.Fprintf(os.Stderr, "apptheory-local lane check: %v\n", jsonErr)
			return 1
		}
		fmt.Println(string(document))
		return 0
	}
	fmt.Printf("lane %s: engine %s (%s)\n", lane.laneID, engine.ID, engine.Architecture)
	return 0
}

func runLaneArbiter(args []string) int {
	flags := flag.NewFlagSet("apptheory-local lane arbiter", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	flags.Usage = func() {
		fmt.Print(laneUsageText)
		flags.PrintDefaults()
	}
	lane := &laneFlags{}
	registerLaneFlags(flags, lane, true)
	cacheRoot := flags.String("cache-root", "", "the runner's cache root, where the registry lives (default: the user cache directory)")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	root := *cacheRoot
	if root == "" {
		derived, deriveErr := localrunner.CacheRoot(lane.root)
		if deriveErr != nil {
			fmt.Fprintf(os.Stderr, "apptheory-local lane arbiter: %v\n", deriveErr)
			return 1
		}
		root = derived
	}
	report, err := localrunner.ReportArbiter(ctx, root, lane.docker, lane.arch)
	if err != nil {
		fmt.Fprintf(os.Stderr, "apptheory-local lane arbiter: %v\n", err)
		return 1
	}
	if lane.json {
		document, jsonErr := json.MarshalIndent(report, "", "  ")
		if jsonErr != nil {
			fmt.Fprintf(os.Stderr, "apptheory-local lane arbiter: %v\n", jsonErr)
			return 1
		}
		fmt.Println(string(document))
		return 0
	}
	fmt.Printf("engine:  %s (%s)\n", report.Engine.ID, report.Engine.Architecture)
	fmt.Printf("registry: %s\n", report.Registry)
	fmt.Printf("default reserve: %d bytes\n", report.DefaultBytes)
	for _, record := range report.Records {
		state := "dead"
		if record.Unreadable {
			state = "unreadable"
		} else if record.Live {
			state = "live"
		}
		laneID := ""
		if record.Record != nil {
			laneID = record.Record.LaneID
		}
		fmt.Printf("  %-11s %-28s counted=%d bytes %s\n", state, laneID, record.Counted, record.Path)
		if record.Remedy != "" {
			fmt.Printf("    remedy: %s\n", record.Remedy)
		}
	}
	return 0
}

func printAdmissionDecision(asJSON bool, decision *localrunner.AdmissionDecision) {
	if asJSON {
		document, err := decision.JSON()
		if err != nil {
			fmt.Fprintf(os.Stderr, "apptheory-local lane admit: %v\n", err)
			return
		}
		fmt.Println(string(document))
		return
	}
	fmt.Println(decision.Summary())
	for _, note := range decision.Notes {
		fmt.Printf("  %s\n", note)
	}
}

// runLanePorts implements `apptheory-local lane ports`: the port book, as the
// allocation reads it.
func runLanePorts(args []string) int {
	flags := flag.NewFlagSet("apptheory-local lane ports", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	flags.Usage = func() {
		fmt.Print(laneUsageText)
		flags.PrintDefaults()
	}
	lane := &laneFlags{}
	registerLaneFlags(flags, lane, false)
	if err := flags.Parse(args); err != nil {
		return 2
	}
	book, err := localrunner.ReadPortBook(lane.root)
	if err != nil {
		fmt.Fprintf(os.Stderr, "apptheory-local lane ports: %v\n", err)
		return 1
	}
	if lane.json {
		document, jsonErr := json.MarshalIndent(book, "", "  ")
		if jsonErr != nil {
			fmt.Fprintf(os.Stderr, "apptheory-local lane ports: %v\n", jsonErr)
			return 1
		}
		fmt.Println(string(document))
		return 0
	}
	fmt.Printf("lane root: %s\n", book.LaneRoot)
	for _, entry := range book.Lanes {
		fmt.Printf("  lane   %-32s %d-%d %-10s %s\n", entry.LaneID, entry.First, entry.Last, entry.State, heldLine(entry.Holds))
	}
	for _, entry := range book.Claims {
		fmt.Printf("  claim  %-32s %d-%d %-10s %s\n", entry.LaneID, entry.First, entry.Last, entry.State, heldLine(entry.Holds))
	}
	return 0
}

// heldLine says what one book entry means for the allocation.
func heldLine(holds bool) string {
	if holds {
		return "held"
	}
	return "ignored (dead owner)"
}

func runLaneDown(args []string) int {
	flags := flag.NewFlagSet("apptheory-local lane down", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	flags.Usage = func() {
		fmt.Print(laneUsageText)
		flags.PrintDefaults()
	}
	lane := &laneFlags{}
	registerLaneFlags(flags, lane, true)
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if lane.laneID == "" {
		fmt.Fprintln(os.Stderr, "apptheory-local lane down: --lane-id is required")
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	removed, err := localrunner.RemoveLane(ctx, lane.root, lane.laneID, lane.docker, lane.arch, os.Stderr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "apptheory-local lane down: %v\n", err)
		return 1
	}
	fmt.Printf("apptheory-local: lane %s removed %d container(s) and network(s)\n", lane.laneID, removed)
	return 0
}

func runLaneHosts(args []string) int {
	flags := flag.NewFlagSet("apptheory-local lane hosts", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	flags.Usage = func() {
		fmt.Print(laneUsageText)
		flags.PrintDefaults()
	}
	lane := &laneFlags{}
	registerLaneFlags(flags, lane, false)
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if lane.laneID == "" {
		fmt.Fprintln(os.Stderr, "apptheory-local lane hosts: --lane-id is required")
		return 2
	}
	record, err := localrunner.LoadLane(lane.root, lane.laneID)
	if err != nil {
		fmt.Fprintf(os.Stderr, "apptheory-local lane hosts: %v\n", err)
		return 1
	}
	if lane.json {
		document, jsonErr := json.MarshalIndent(record.Hostnames, "", "  ")
		if jsonErr != nil {
			fmt.Fprintf(os.Stderr, "apptheory-local lane hosts: %v\n", jsonErr)
			return 1
		}
		fmt.Println(string(document))
		return 0
	}
	// One line per host name: the mapping a process needs, and the flag a run
	// takes to give the same mapping to the containers it starts.
	for _, hostname := range record.Hostnames {
		fmt.Printf("%s 127.0.0.1 --peer-host %s\n", hostname, hostname)
	}
	return 0
}

func runLaneRole(args []string) int {
	if len(args) == 0 {
		fmt.Fprint(os.Stderr, laneUsageText)
		return 2
	}
	action := args[0]
	switch action {
	case "publish":
		return runLaneRolePublish(args[1:])
	case "withdraw":
		return runLaneRoleWithdraw(args[1:])
	case "resolve":
		return runLaneRoleResolve(args[1:])
	case "list":
		return runLaneRoleList(args[1:])
	default:
		fmt.Fprintf(os.Stderr, "apptheory-local lane role: unknown action %q\n\n%s", action, laneUsageText)
		return 2
	}
}

func runLaneRolePublish(args []string) int {
	flags := flag.NewFlagSet("apptheory-local lane role publish", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	lane := &laneFlags{}
	registerLaneFlags(flags, lane, false)
	role := flags.String("role", "", "the role this address serves")
	port := flags.Int("port", 0, "the port, inside the lane's block, the role listens on")
	commit := flags.String("commit", "", "the commit of what serves the role")
	tree := flags.String("tree", "", "the tree of what serves the role")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if lane.laneID == "" || *role == "" {
		fmt.Fprintln(os.Stderr, "apptheory-local lane role publish: --lane-id and --role are required")
		return 2
	}
	address, err := localrunner.PublishRoleAddress(lane.root, lane.laneID, *role, *port, *commit, *tree)
	if err != nil {
		fmt.Fprintf(os.Stderr, "apptheory-local lane role publish: %v\n", err)
		return 1
	}
	printRoleAddress(lane.json, address)
	return 0
}

func runLaneRoleWithdraw(args []string) int {
	flags := flag.NewFlagSet("apptheory-local lane role withdraw", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	lane := &laneFlags{}
	registerLaneFlags(flags, lane, false)
	role := flags.String("role", "", "the role whose address is withdrawn")
	commit := flags.String("commit", "", "the commit of what serves the role; it must match the record")
	tree := flags.String("tree", "", "the tree of what serves the role; it must match the record")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if lane.laneID == "" || *role == "" {
		fmt.Fprintln(os.Stderr, "apptheory-local lane role withdraw: --lane-id and --role are required")
		return 2
	}
	address, err := localrunner.WithdrawRoleAddress(lane.root, lane.laneID, *role, *commit, *tree)
	if err != nil {
		fmt.Fprintf(os.Stderr, "apptheory-local lane role withdraw: %v\n", err)
		return 1
	}
	if lane.json {
		printRoleAddress(true, address)
		return 0
	}
	fmt.Printf("withdrawn %-16s %-52s commit=%s tree=%s\n", address.Role, address.Address, address.Commit, address.Tree)
	return 0
}

func runLaneRoleResolve(args []string) int {
	flags := flag.NewFlagSet("apptheory-local lane role resolve", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	lane := &laneFlags{}
	registerLaneFlags(flags, lane, false)
	role := flags.String("role", "", "the role to resolve, in its own lane")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if lane.laneID == "" || *role == "" {
		fmt.Fprintln(os.Stderr, "apptheory-local lane role resolve: --lane-id and --role are required")
		return 2
	}
	address, err := localrunner.ResolveRoleAddress(lane.root, lane.laneID, *role)
	if err != nil {
		fmt.Fprintf(os.Stderr, "apptheory-local lane role resolve: %v\n", err)
		return 1
	}
	printRoleAddress(lane.json, address)
	return 0
}

func runLaneRoleList(args []string) int {
	flags := flag.NewFlagSet("apptheory-local lane role list", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	lane := &laneFlags{}
	registerLaneFlags(flags, lane, false)
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if lane.laneID == "" {
		fmt.Fprintln(os.Stderr, "apptheory-local lane role list: --lane-id is required")
		return 2
	}
	addresses, err := localrunner.ListRoleAddresses(lane.root, lane.laneID)
	if err != nil {
		fmt.Fprintf(os.Stderr, "apptheory-local lane role list: %v\n", err)
		return 1
	}
	if lane.json {
		document, jsonErr := json.MarshalIndent(addresses, "", "  ")
		if jsonErr != nil {
			fmt.Fprintf(os.Stderr, "apptheory-local lane role list: %v\n", jsonErr)
			return 1
		}
		fmt.Println(string(document))
		return 0
	}
	for _, address := range addresses {
		printRoleAddress(false, address)
	}
	return 0
}

func printRoleAddress(asJSON bool, address *localrunner.RoleAddress) {
	if asJSON {
		document, err := address.JSON()
		if err != nil {
			fmt.Fprintf(os.Stderr, "apptheory-local lane role: %v\n", err)
			return
		}
		fmt.Println(string(document))
		return
	}
	fmt.Printf("%-16s %-52s commit=%s tree=%s\n", address.Role, address.Address, address.Commit, address.Tree)
}

// admitRun applies admission to a run, a session and an invoke. A process inside a
// lane holds the claim its harness was admitted on, and `applyLane` refuses a lane
// that holds none; a process outside one reserves the runner's own default, because
// admission holds for every process that goes through the runner. The returned
// function releases the claim.
func (c *commandConfig) admitRun(ctx context.Context, command string) (func(), error) {
	if command != commandRun && command != commandSession && command != commandInvoke {
		return func() {}, nil
	}
	if c.lane != "" {
		// The lane's claim is the harness's; the run holds nothing of its own.
		return func() {}, nil
	}
	admission, err := c.admitUnlanedRun(ctx)
	if err != nil {
		return func() {}, err
	}
	if admission.Decision != nil && admission.Decision.Decision != laneAdmittedDecision {
		for _, note := range admission.Decision.Notes {
			fmt.Fprintf(os.Stderr, "apptheory-local: %s\n", note)
		}
		return func() {}, fmt.Errorf("the run is not admitted: %s", admission.Decision.Summary())
	}
	return func() {
		if releaseErr := admission.Release(); releaseErr != nil {
			fmt.Fprintf(os.Stderr, "apptheory-local: %v\n", releaseErr)
		}
	}, nil
}

// unlanedRunLaneID mints the lane identifier a run outside a lane reserves under.
// It carries the pid so the log names the process, and a random suffix so a record
// a killed run left behind can never collide with this invocation's.
func unlanedRunLaneID(pid int) string {
	return fmt.Sprintf("run-%08x-%s", pid, randomSuffix())
}

// randomSuffix mints the four random bytes that keep one invocation's lane
// identifier apart from a killed invocation's leftover record.
func randomSuffix() string {
	var raw [4]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Sprintf("%08x", time.Now().UnixNano()&0xffffffff)
	}
	return hex.EncodeToString(raw[:])
}

// laneAdmittedDecision is the decision the contract names for a lane the engine can
// hold.
const laneAdmittedDecision = "admitted"

// admitUnlanedRun reserves the runner's default before a run that is not part of an
// admitted lane starts, because admission holds for every process that goes through
// the runner. The claim belongs to this process, so it lasts exactly as long as the
// run does.
func (c *commandConfig) admitUnlanedRun(ctx context.Context) (*localrunner.Admission, error) {
	pid := os.Getpid()
	started, err := localrunner.ProcessStartInstant(pid)
	if err != nil {
		return nil, err
	}

	laneID := unlanedRunLaneID(pid)
	marker, err := localrunner.LaneMarker(laneID)
	if err != nil {
		return nil, err
	}
	cacheRoot, err := localrunner.CacheRoot(c.laneRoot)
	if err != nil {
		return nil, err
	}
	return localrunner.AdmitLane(ctx, localrunner.AdmissionRequest{
		// A run outside a lane is a lane of its own. Its identifier carries a random
		// suffix as well as the pid, because a record left by a killed run stays in
		// the registry (the contract says a dead owner's record is ignored, never
		// deleted), and a reused pid must not collide with it.
		LaneID: laneID,
		Root:   cacheRoot,
		Owner:  &localrunner.LaneOwner{PID: pid, StartedAt: started, Marker: marker},
		// The run's daemon selection is the runner's own, so the claim is made
		// against the same daemon the run will use.
		DockerHost: c.dockerHost,
		Stdout:     os.Stderr,
	})
}

// applyLane makes a run part of a lane: the lane's name prefix, state directory,
// host mappings and ownership marker, after comparing the daemon's identity with the
// lane's. The comparison happens before the run's first command, which is what L7
// requires of every command a lane runs; a harness compares again before each of its
// own commands with `lane check`.
func (c *commandConfig) applyLane(options *localrunner.Options, command string) error {
	lane, err := localrunner.LoadLane(c.laneRoot, c.lane)
	if err != nil {
		return err
	}
	// The lane's identity is what its record declares: its identifier, its
	// ownership marker and its host names. It is applied from the record before the
	// daemon is compared, because every check below returns an error, so a lane
	// this command may not join starts nothing with them, and the host names are
	// never a permission the daemon grants.
	options.Lane = lane.LaneID
	// The root the lane was read from is the root this run recovers from: a lane
	// allocated under another root names no owner this run can test otherwise.
	options.LaneRoot = c.laneRoot
	options.LaneMarker = lane.Owner.Marker
	options.LaneHosts = append([]string(nil), lane.Hostnames...)
	info, err := localrunner.EngineIdentity(context.Background(), options.DockerHost, lane.Engine.Architecture)
	if err != nil {
		return err
	}
	if info.ID != lane.Engine.ID {
		return fmt.Errorf("lane %s was admitted on engine %s but the daemon reached now reports %s; the command is refused",
			lane.LaneID, lane.Engine.ID, info.ID)
	}
	if strings.TrimSpace(c.namePrefix) == "" {
		options.NamePrefix = lane.NamePrefix
	}
	if strings.TrimSpace(c.sharedDir) == "" {
		options.SharedDir = lane.StateDir
	}
	if command != commandDown {
		// `down` is the recovery path for a run that died inside its lane, so it is
		// the one command a lane's record names a run for without the lane's
		// reservation having to be live: a killed harness leaves a dead reservation,
		// and the objects its run left are exactly what a caller runs `down` for.
		// Every command that starts something still needs the live reservation.
		held, heldErr := localrunner.AdmissionHeld(context.Background(), c.laneRoot, lane.LaneID, options.DockerHost, lane.Engine.Architecture)
		if heldErr != nil {
			return heldErr
		}
		if !held {
			return fmt.Errorf("lane %s holds no live reservation on this engine: admit it first with `apptheory-local lane admit --lane-id %s` (a run outside a lane reserves the runner's default itself)",
				lane.LaneID, lane.LaneID)
		}
	}
	if command != commandPlan && command != commandDown && len(c.peerHosts) == 0 {
		// The lane's own host names are the mapping the processes it starts need.
		// A plan starts no container, so the lane's published addresses are not a
		// mapping it has to give: it previews the run without inventing one, and the
		// names it validates are the lane's declared host names, which is the verdict
		// it shares with the run.
		addresses, listErr := localrunner.ListRoleAddresses(c.laneRoot, lane.LaneID)
		if listErr != nil {
			return listErr
		}
		for _, address := range addresses {
			c.peerHosts = append(c.peerHosts, localrunner.LaneHostName(lane.LaneID, address.Role))
		}
		options.PeerHosts = append([]string(nil), c.peerHosts...)
	}
	return nil
}
