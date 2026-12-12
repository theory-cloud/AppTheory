package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"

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
  apptheory-local lane role publish --lane-id <id> --role <role> --port <n> --commit <sha> --tree <sha>
  apptheory-local lane role resolve --lane-id <id> --role <role> [--json]
  apptheory-local lane role list    --lane-id <id> [--json]
  apptheory-local lane down --lane-id <id>

"up" prints the lane record. "down" removes exactly what the lane started: the
containers and networks carrying its marker, its published role addresses and its
own directories, and nothing else. A role is published in a lane that declared it
and resolved only in its own lane.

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

// applyLane makes a run part of a lane: the lane's name prefix, state directory,
// host mappings and ownership marker, after comparing the daemon's identity with the
// lane's. The comparison happens before the run's first command, which is what L7
// requires of every command a lane runs; a harness compares again before each of its
// own commands with `lane check`.
func (c *commandConfig) applyLane(options *localrunner.Options) error {
	lane, err := localrunner.LoadLane(c.laneRoot, c.lane)
	if err != nil {
		return err
	}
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
	options.Lane = lane.LaneID
	options.LaneMarker = lane.Owner.Marker
	if len(c.peerHosts) == 0 {
		// The lane's own host names are the mapping the processes it starts need.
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
