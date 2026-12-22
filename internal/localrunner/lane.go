package localrunner

// Lanes, role addresses and teardown.
//
// This file is the mechanism behind `local-harness-lane` v0.1 rules L1, L2 and
// L8, and it names no application: a harness states which roles it needs, and the
// runner allocates the namespaces two lanes could otherwise share, publishes and
// resolves role addresses inside one lane, and removes exactly what the lane
// started.
//
//   - **L1 (a lane owns what two lanes could share).** One contiguous port block,
//     host names of the form `<role>.<lane>.localhost`, container and network
//     names carrying the lane's own prefix, its own state directory (the shared
//     directory a run is given, holding the CA and the IAM plane), and its own
//     owner.
//   - **L2 (a role address belongs to one lane).** A role is published in its
//     lane and resolved only in its lane, and the address carries the commit and
//     tree of what serves it.
//   - **L8 (teardown removes exactly what the lane started).** Ownership is the
//     lane's marker: containers and networks the lane's runs created are labeled
//     with it, and nothing else is stopped, removed or rewritten.
//   - **L5, applied to ports.** A lane holds its block only while a process with
//     its recorded pid, start instant and marker exists. A dead owner's block is
//     not held: the allocation may hand it to another lane, whose own listener
//     probe is what still refuses a port a leftover container answers on. The
//     claim stays in the book until the operator's prune removes it, and
//     `apptheory-local lane ports` reports a dead claim for what it is.
//
// Every record here is the contract's shape, written where the contract says it
// lives, so a harness in any language reads the same documents.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	// LaneRecordVersion is the record version every record here carries.
	LaneRecordVersion = "0.1"

	// LaneKind, RoleAddressKind and ReservationKind are the record kinds.
	LaneKind        = "lane"
	RoleAddressKind = "role_address"
	// ReservationKind is the reservation record kind.
	ReservationKind = "reservation"
	// AdmissionDecisionKind is the admission decision record kind.
	AdmissionDecisionKind = "admission_decision"

	// LaneAdmissionFraction is the fraction of the engine's memory limit a lane
	// may bring the total to. It is the contract's constant, not a policy knob.
	LaneAdmissionFraction = 0.75

	// DefaultLanePortBlock is how many ports a lane's block holds when the caller
	// does not ask for another size. A stack's public listeners, its backends and
	// its auxiliary surfaces each take one, and a block that is too small is
	// reported at allocation instead of at bind.
	DefaultLanePortBlock = 64

	laneRecordFileName  = "lane.json"
	laneRolesDirName    = "roles"
	laneSharedDirName   = "shared"
	lanePortScanLimit   = 512
	laneMarkerPattern   = 16
	laneInstantLayout   = "2006-01-02T15:04:05Z"
	laneStartTimeLayout = "Mon Jan _2 15:04:05 2006"

	// laneClaimDirName holds one claim file per block a lane holds. The name starts
	// with a dot, which no lane identifier may, so a claim directory can never be
	// mistaken for a lane.
	laneClaimDirName = ".claims"
)

// LaneOwner is who a record belongs to: the process, the instant the operating
// system reports it started, and the marker that names this lane's own records.
type LaneOwner struct {
	PID       int    `json:"pid"`
	StartedAt string `json:"started_at"`
	Marker    string `json:"marker"`
}

// LaneEngine is the daemon identity a lane is accounted against: the identifier
// the daemon reports for itself, never an address.
type LaneEngine struct {
	ID           string `json:"id"`
	Architecture string `json:"architecture"`
}

// LanePorts is one contiguous port block.
type LanePorts struct {
	First int `json:"first"`
	Last  int `json:"last"`
}

// LaneRecord is one lane: everything two lanes could otherwise share.
type LaneRecord struct {
	Version    string     `json:"version"`
	Kind       string     `json:"kind"`
	LaneID     string     `json:"lane_id"`
	Engine     LaneEngine `json:"engine"`
	NamePrefix string     `json:"name_prefix"`
	Hostnames  []string   `json:"hostnames"`
	Ports      LanePorts  `json:"ports"`
	StateDir   string     `json:"state_dir"`
	Owner      LaneOwner  `json:"owner"`
	CreatedAt  string     `json:"created_at"`
}

// JSON renders the record a harness reads.
func (record *LaneRecord) JSON() ([]byte, error) {
	return json.MarshalIndent(record, "", "  ")
}

// RoleAddress is one role's address inside one lane, with the commit and tree of
// what serves it.
type RoleAddress struct {
	Version     string    `json:"version"`
	Kind        string    `json:"kind"`
	LaneID      string    `json:"lane_id"`
	Role        string    `json:"role"`
	Address     string    `json:"address"`
	Commit      string    `json:"commit"`
	Tree        string    `json:"tree"`
	Owner       LaneOwner `json:"owner"`
	PublishedAt string    `json:"published_at"`
}

// JSON renders the record a harness reads.
func (address *RoleAddress) JSON() ([]byte, error) {
	return json.MarshalIndent(address, "", "  ")
}

// LaneRoot is the fixed host cache root lanes live under. It is one root for the
// whole host, so two lanes cannot each keep their own book.
func LaneRoot() (string, error) {
	cache, err := os.UserCacheDir()
	if err != nil {
		return "", fmt.Errorf("read the user cache directory: %w", err)
	}
	return filepath.Join(cache, "apptheory-local", "lanes"), nil
}

// laneDirectory is the directory one lane owns under the root.
func laneDirectory(root, laneID string) string {
	return filepath.Join(root, laneID)
}

// LaneIDPattern reports whether an identifier is one the contract names.
func LaneIDValid(laneID string) bool {
	if len(laneID) < 6 || len(laneID) > 41 {
		return false
	}
	for index, char := range laneID {
		switch {
		case char >= 'a' && char <= 'z', char >= '0' && char <= '9':
		case char == '-' && index > 0:
		default:
			return false
		}
	}
	return true
}

// LaneRoleValid reports whether a role name is one the contract names.
func LaneRoleValid(role string) bool {
	if len(role) < 2 || len(role) > 41 {
		return false
	}
	for index, char := range role {
		switch {
		case char >= 'a' && char <= 'z':
		case char >= '0' && char <= '9', char == '-':
			if index == 0 {
				return false
			}
		default:
			return false
		}
	}
	return true
}

// LaneUpRequest states one lane a harness needs.
type LaneUpRequest struct {
	LaneID     string
	Roles      []string
	NamePrefix string
	PortBlock  int
	PortBase   int
	Root       string
	DockerHost string
	Arch       string
	// OwnerPID is the process whose lifetime is the lane's. Zero reads the
	// invoking process's parent, which is the harness that started the runner.
	OwnerPID int
	// OwnerStartedAt is the instant the owner started. Empty reads it from the
	// operating system.
	OwnerStartedAt string
	Stdout         io.Writer

	// engine is the test seam for the daemon's identity, so this package's tests
	// need no daemon. No flag or argument reaches it.
	engine func(ctx context.Context) (LaneEngine, error)
}

// syntheticAddressSeed keeps the port scan deterministic per lane.
func lanePortSeed(laneID string) uint64 {
	hasher := fnv.New64a()
	_, _ = hasher.Write([]byte(laneID)) //nolint:errcheck // a hash write cannot fail
	return hasher.Sum64()
}

// laneRootOrDefault is the lane root a request names, or the default root.
func laneRootOrDefault(root string) (string, error) {
	if strings.TrimSpace(root) != "" {
		return root, nil
	}
	return LaneRoot()
}

// refuseOccupiedLaneDirectory refuses a lane directory that already exists. One
// that holds a record is a live lane. One that holds no record is not a lane
// this runner will write into: it is a teardown that has not finished or did not
// finish, and the record is what a reader would look for. Allocating over it
// would put a new lane's record in a tree another teardown may still be emptying,
// so the leftover is named instead - the operator sees the path to finish
// removing, and the new lane takes an id whose path is its own.
func refuseOccupiedLaneDirectory(directory, laneID string) error {
	if _, statErr := os.Stat(filepath.Join(directory, laneRecordFileName)); statErr == nil {
		return fmt.Errorf("lane %s already exists at %s; take it down or choose another id", laneID, directory)
	}
	if _, statErr := os.Lstat(directory); statErr == nil {
		return fmt.Errorf(
			"lane %s has a directory at %s with no %s: a half-removed lane tree is left there and is not a path a new lane claims; remove that directory or choose another id",
			laneID, directory, laneRecordFileName)
	} else if !os.IsNotExist(statErr) {
		return fmt.Errorf("inspect the lane directory %s: %w", directory, statErr)
	}
	return nil
}

// AllocateLane claims a lane's namespaces and writes its record.
func AllocateLane(ctx context.Context, req LaneUpRequest) (*LaneRecord, error) {
	laneID := strings.TrimSpace(req.LaneID)
	if !LaneIDValid(laneID) {
		return nil, fmt.Errorf("lane id %q is not a lane identifier: use 6 to 41 characters of a-z, 0-9 and -, starting with a letter or digit", laneID)
	}
	roles, roleErr := normalizeLaneRoles(req.Roles)
	if roleErr != nil {
		return nil, roleErr
	}
	root, rootErr := laneRootOrDefault(req.Root)
	if rootErr != nil {
		return nil, rootErr
	}
	if err := os.MkdirAll(root, 0o750); err != nil {
		return nil, fmt.Errorf("create the lane root %s: %w", root, err)
	}
	directory := laneDirectory(root, laneID)
	if occupiedErr := refuseOccupiedLaneDirectory(directory, laneID); occupiedErr != nil {
		return nil, occupiedErr
	}
	engine, err := laneEngineFor(ctx, &req)
	if err != nil {
		return nil, err
	}
	owner, err := laneOwner(req.OwnerPID, req.OwnerStartedAt, laneID)
	if err != nil {
		return nil, err
	}
	block := req.PortBlock
	if block <= 0 {
		block = DefaultLanePortBlock
	}
	if block < len(roles) {
		return nil, fmt.Errorf("a port block of %d cannot hold %d role(s)", block, len(roles))
	}
	ports, portsErr := allocateLanePorts(ctx, root, laneID, req.PortBase, block)
	if portsErr != nil {
		return nil, portsErr
	}
	record := &LaneRecord{
		Version:    LaneRecordVersion,
		Kind:       LaneKind,
		LaneID:     laneID,
		Engine:     engine,
		NamePrefix: firstNonEmpty(strings.TrimSpace(req.NamePrefix), laneID),
		Hostnames:  laneHostnames(laneID, roles),
		Ports:      ports,
		StateDir:   filepath.Join(directory, laneSharedDirName),
		Owner:      owner,
		CreatedAt:  time.Now().UTC().Format(laneInstantLayout),
	}
	// The lane's block is claimed before its record is written. A failure between
	// the two gives the claim back: a claim is only ever released by the lane that
	// made it, so a claim this lane abandoned would hold its block for good.
	for _, sub := range []string{laneRolesDirName, laneSharedDirName, filepath.Join(laneSharedDirName, "ca"), filepath.Join(laneSharedDirName, "iam")} {
		if mkdirErr := os.MkdirAll(filepath.Join(directory, sub), 0o750); mkdirErr != nil {
			releaseLanePortBlock(root, laneID, ports)
			return nil, fmt.Errorf("create the lane directory %s: %w", filepath.Join(directory, sub), mkdirErr)
		}
	}
	// The record is written last: a lane exists only when its record does.
	if err := writeJSONAtomic(filepath.Join(directory, laneRecordFileName), record); err != nil {
		releaseLanePortBlock(root, laneID, ports)
		return nil, err
	}
	return record, nil
}

// normalizeLaneRoles validates the roles a lane declares, refusing a duplicate and
// an unusable name.
func normalizeLaneRoles(roles []string) ([]string, error) {
	if len(roles) == 0 {
		return nil, errors.New("a lane declares at least one role; pass --role for each role it serves")
	}
	seen := make(map[string]bool, len(roles))
	out := make([]string, 0, len(roles))
	for _, role := range roles {
		role = strings.TrimSpace(role)
		if !LaneRoleValid(role) {
			return nil, fmt.Errorf("role %q is not a role name: use a lowercase letter followed by a-z, 0-9 and -", role)
		}
		if seen[role] {
			return nil, fmt.Errorf("role %q is declared twice in one lane", role)
		}
		seen[role] = true
		out = append(out, role)
	}
	sort.Strings(out)
	return out, nil
}

// laneHostnames is the host names a lane owns: the lane is the parent domain of
// its applications' names, and no two lanes share a parent.
func laneHostnames(laneID string, roles []string) []string {
	hostnames := make([]string, 0, len(roles))
	for _, role := range roles {
		hostnames = append(hostnames, role+"."+laneID+".localhost")
	}
	return hostnames
}

// LaneHostName is one role's host name in one lane.
func LaneHostName(laneID, role string) string {
	return role + "." + laneID + ".localhost"
}

// LoadLane reads one lane's record.
func LoadLane(root, laneID string) (*LaneRecord, error) {
	root, err := laneRootOr(root)
	if err != nil {
		return nil, err
	}
	// The lane id is validated here, before it joins a path, exactly as a role is
	// validated before it joins one: an id is a name the contract defines, so an id
	// carrying a path separator or `..` can never resolve outside the lanes root.
	// Every caller that reaches a lane record comes through this function - `lane
	// admit`, `lane hosts`, `lane publish`, and applyLane - so one check covers them
	// all.
	if !LaneIDValid(laneID) {
		return nil, fmt.Errorf("lane id %q is not a lane identifier", laneID)
	}
	path := filepath.Join(laneDirectory(root, laneID), laneRecordFileName)
	encoded, err := os.ReadFile(path) //nolint:gosec // a validated lane id resolves to one record
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("lane %s does not exist under %s", laneID, root)
		}
		return nil, fmt.Errorf("read lane %s: %w", laneID, err)
	}
	record := &LaneRecord{}
	if err := json.Unmarshal(encoded, record); err != nil {
		return nil, fmt.Errorf("read lane %s: %w", laneID, err)
	}
	if record.LaneID != laneID {
		return nil, fmt.Errorf("the record at %s names lane %q, not %q", path, record.LaneID, laneID)
	}
	return record, nil
}

// laneRootOr fills in the default root.
func laneRootOr(root string) (string, error) {
	if strings.TrimSpace(root) != "" {
		return strings.TrimSpace(root), nil
	}
	return LaneRoot()
}

// PublishRoleAddress publishes one role's address in one lane, carrying the commit
// and tree of what serves it.
//
// The whole publication - the lane record it validates against, the check that no
// other role already serves the port, and the write - runs under the lane's lock,
// so a withdrawal of another role of the same lane can never read the record
// between this publication's port check and its write.
func PublishRoleAddress(root string, laneID, role string, port int, commit, tree string) (*RoleAddress, error) {
	resolvedRoot, err := laneRootOr(root)
	if err != nil {
		return nil, err
	}
	var address *RoleAddress
	err = withLaneLock(resolvedRoot, laneID, func() error {
		published, publishErr := publishRoleAddressLocked(resolvedRoot, laneID, role, port, commit, tree)
		if publishErr != nil {
			return publishErr
		}
		address = published
		return nil
	})
	if err != nil {
		return nil, err
	}
	return address, nil
}

// publishRoleAddressLocked is one publication, with the lane's lock already held.
func publishRoleAddressLocked(root string, laneID, role string, port int, commit, tree string) (*RoleAddress, error) {
	lane, err := LoadLane(root, laneID)
	if err != nil {
		return nil, err
	}
	role = strings.TrimSpace(role)
	if !LaneRoleValid(role) {
		return nil, fmt.Errorf("role %q is not a role name", role)
	}
	if !laneDeclaresRole(lane, laneID, role) {
		return nil, fmt.Errorf("lane %s does not declare role %q: a role is published in a lane that declared it, and the lane record's host names are the roles it serves", laneID, role)
	}
	if port < lane.Ports.First || port > lane.Ports.Last {
		return nil, fmt.Errorf("port %d is outside lane %s's block %d-%d", port, laneID, lane.Ports.First, lane.Ports.Last)
	}
	if !harnessInputCommitPattern.MatchString(strings.TrimSpace(commit)) || !harnessInputCommitPattern.MatchString(strings.TrimSpace(tree)) {
		return nil, errors.New("a role address carries the full 40-hex commit and tree of what serves it")
	}
	taken, err := roleForPort(root, laneID, port)
	if err != nil {
		return nil, err
	}
	if taken != "" && taken != role {
		return nil, fmt.Errorf("port %d in lane %s already serves role %q", port, laneID, taken)
	}
	address := &RoleAddress{
		Version:     LaneRecordVersion,
		Kind:        RoleAddressKind,
		LaneID:      laneID,
		Role:        role,
		Address:     fmt.Sprintf("https://%s:%d", LaneHostName(laneID, role), port),
		Commit:      strings.TrimSpace(commit),
		Tree:        strings.TrimSpace(tree),
		Owner:       lane.Owner,
		PublishedAt: time.Now().UTC().Format(laneInstantLayout),
	}
	if err := writeJSONAtomic(filepath.Join(laneDirectory(root, laneID), laneRolesDirName, role+".json"), address); err != nil {
		return nil, err
	}
	return address, nil
}

// WithdrawRoleAddress removes one lane's published address for one role, and only
// when the stored record is exactly what the caller says it built: an address
// names what serves it (L2), so a harness withdraws the commit and tree it
// published, and nothing else.
//
// It removes that one record and nothing else: not the lane record, the
// reservation, the port-block claim, a directory, a container or another role's
// address. It compares no pid, because a harness's stop command is a later
// process than the one that published. After it, a role is not published, `lane
// role list` omits it, and the port a lane's block gave it can serve another role.
//
// The read, the comparison and the removal run under the lane's lock, which is
// the same lock `lane role publish` holds across its port-uniqueness check and
// its write. A publication that carries another tree therefore cannot land
// between this withdrawal's comparison and its removal: it either completes
// before the comparison, which then refuses it by name, or it waits until the
// record it would replace is gone.
func WithdrawRoleAddress(root, laneID, role, commit, tree string) (*RoleAddress, error) {
	resolvedRoot, err := laneRootOr(root)
	if err != nil {
		return nil, err
	}
	var address *RoleAddress
	err = withLaneLock(resolvedRoot, laneID, func() error {
		withdrawn, withdrawErr := withdrawRoleAddressLocked(resolvedRoot, laneID, role, commit, tree)
		if withdrawErr != nil {
			return withdrawErr
		}
		address = withdrawn
		return nil
	})
	if err != nil {
		return nil, err
	}
	return address, nil
}

// withdrawRoleAddressLocked is one withdrawal, with the lane's lock already held.
func withdrawRoleAddressLocked(root, laneID, role, commit, tree string) (*RoleAddress, error) {
	// The lane record is read first: withdrawal is a change to one lane, and a
	// lane that does not exist has no address to withdraw.
	if _, loadErr := LoadLane(root, laneID); loadErr != nil {
		return nil, loadErr
	}
	role = strings.TrimSpace(role)
	if !LaneRoleValid(role) {
		return nil, fmt.Errorf("role %q is not a role name", role)
	}
	commit = strings.TrimSpace(commit)
	tree = strings.TrimSpace(tree)
	if !harnessInputCommitPattern.MatchString(commit) || !harnessInputCommitPattern.MatchString(tree) {
		return nil, errors.New("a role address carries the full 40-hex commit and tree of what serves it")
	}
	address, err := ResolveRoleAddress(root, laneID, role)
	if err != nil {
		return nil, err
	}
	if address.Commit != commit || address.Tree != tree {
		return nil, fmt.Errorf(
			"lane %s records role %q at %s for commit %s tree %s, not commit %s tree %s: a withdrawal names exactly what was published, and what is recorded stands",
			laneID, role, address.Address, address.Commit, address.Tree, commit, tree)
	}
	if hook := laneLockTestHook; hook != nil {
		hook(laneID, "withdraw-compared")
	}
	path := filepath.Join(laneDirectory(root, laneID), laneRolesDirName, role+".json")
	if err := os.Remove(path); err != nil { //nolint:gosec // a validated lane id and role resolve to one record
		return nil, fmt.Errorf("withdraw role %q in lane %s: %w", role, laneID, err)
	}
	return address, nil
}

// laneDeclaresRole reports whether a lane's record names the role's host name.
func laneDeclaresRole(lane *LaneRecord, laneID, role string) bool {
	want := LaneHostName(laneID, role)
	for _, hostname := range lane.Hostnames {
		if hostname == want {
			return true
		}
	}
	return false
}

// roleForPort reports which role in a lane already serves a port.
func roleForPort(root, laneID string, port int) (string, error) {
	addresses, err := listRoleAddresses(root, laneID)
	if err != nil {
		return "", err
	}
	for _, address := range addresses {
		if strings.HasSuffix(address.Address, ":"+strconv.Itoa(port)) {
			return address.Role, nil
		}
	}
	return "", nil
}

// ResolveRoleAddress resolves a role inside its own lane. A role of another lane is
// refused: a process resolves only a role of its own lane.
func ResolveRoleAddress(root, laneID, role string) (*RoleAddress, error) {
	root, err := laneRootOr(root)
	if err != nil {
		return nil, err
	}
	if !LaneIDValid(laneID) {
		return nil, fmt.Errorf("lane id %q is not a lane identifier", laneID)
	}
	// The role is validated here, before it joins a path, exactly as publication
	// validates it: a role is a name the contract defines, so a name carrying a
	// path separator or `..` can never resolve outside the lane's own roles
	// directory.
	role = strings.TrimSpace(role)
	if !LaneRoleValid(role) {
		return nil, fmt.Errorf("role %q is not a role name", role)
	}
	address := &RoleAddress{}
	path := filepath.Join(laneDirectory(root, laneID), laneRolesDirName, role+".json")
	encoded, err := os.ReadFile(path) //nolint:gosec // a validated lane id and role resolve to one record
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("role %q is not published in lane %s", role, laneID)
		}
		return nil, fmt.Errorf("resolve role %q in lane %s: %w", role, laneID, err)
	}
	if err := json.Unmarshal(encoded, address); err != nil {
		return nil, fmt.Errorf("read the role address %s: %w", path, err)
	}
	if address.LaneID != laneID {
		return nil, fmt.Errorf("the address for role %q names lane %q but lane %s was asked: a role address belongs to one lane", role, address.LaneID, laneID)
	}
	if !strings.Contains(address.Address, "."+laneID+".localhost") {
		return nil, fmt.Errorf("the address %q for role %q carries no lane label for lane %s", address.Address, role, laneID)
	}
	return address, nil
}

// ListRoleAddresses lists every role published in one lane.
func ListRoleAddresses(root, laneID string) ([]*RoleAddress, error) {
	root, err := laneRootOr(root)
	if err != nil {
		return nil, err
	}
	return listRoleAddresses(root, laneID)
}

// listRoleAddresses reads one lane's published addresses, sorted by role.
func listRoleAddresses(root, laneID string) ([]*RoleAddress, error) {
	entries, err := os.ReadDir(filepath.Join(laneDirectory(root, laneID), laneRolesDirName))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("list the roles of lane %s: %w", laneID, err)
	}
	addresses := make([]*RoleAddress, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		encoded, readErr := os.ReadFile(filepath.Join(laneDirectory(root, laneID), laneRolesDirName, entry.Name())) //nolint:gosec // a directory this package wrote
		if readErr != nil {
			return nil, fmt.Errorf("read the role address %s: %w", entry.Name(), readErr)
		}
		address := &RoleAddress{}
		if decodeErr := json.Unmarshal(encoded, address); decodeErr != nil {
			return nil, fmt.Errorf("read the role address %s: %w", entry.Name(), decodeErr)
		}
		addresses = append(addresses, address)
	}
	sort.Slice(addresses, func(i, j int) bool { return addresses[i].Role < addresses[j].Role })
	return addresses, nil
}

// laneResourceRemover is the daemon surface teardown needs: the containers and
// networks carrying one lane's marker, and their removal.
type laneResourceRemover interface {
	ListContainers(ctx context.Context, label string) ([]string, error)
	RemoveContainerByID(ctx context.Context, id string) error
	ListNetworks(ctx context.Context, label string) ([]string, error)
	RemoveNetworkByID(ctx context.Context, id string) error
}

// RemoveLane takes one lane down: everything the lane started, and nothing else.
func RemoveLane(ctx context.Context, root, laneID, dockerHost, arch string, stdout io.Writer) (int, error) {
	return removeLaneWith(ctx, root, laneID, NewDocker(DockerSelection{FlagHost: dockerHost, RequiredArch: arch, Log: stdout}))
}

// removeLaneWith is RemoveLane with the daemon surface supplied, which is what this
// package's tests use.
func removeLaneWith(ctx context.Context, root, laneID string, docker laneResourceRemover) (int, error) {
	root, err := laneRootOr(root)
	if err != nil {
		return 0, err
	}
	lane, err := LoadLane(root, laneID)
	if err != nil {
		return 0, err
	}
	removed := 0
	// Containers and networks are the lane's only when they carry its marker.
	containers, err := docker.ListContainers(ctx, laneContainerLabel(lane.Owner.Marker))
	if err != nil {
		return removed, err
	}
	for _, container := range containers {
		if removeErr := docker.RemoveContainerByID(ctx, container); removeErr != nil {
			return removed, removeErr
		}
		removed++
	}
	networks, err := docker.ListNetworks(ctx, laneContainerLabel(lane.Owner.Marker))
	if err != nil {
		return removed, err
	}
	for _, network := range networks {
		if removeErr := docker.RemoveNetworkByID(ctx, network); removeErr != nil {
			return removed, removeErr
		}
		removed++
	}
	// The lane's own reservation record, and only when it is still the one this
	// lane wrote.
	removeLaneReservation(root, lane)
	// The lane's claim on its port block, again only when it is still this lane's.
	releaseLanePortBlock(root, lane.LaneID, lane.Ports)
	// The lane's own files, confined to the lane directory this package owns. The
	// proof runs over that directory alone: no lane's teardown reads a sibling
	// lane's tree, so a sibling coming up or going down cannot stall this one and
	// cannot make its proof fail mid-walk.
	//
	// The record goes last. `lane.json` is the only thing that says a lane
	// exists, so a teardown that removed it first - which is what path order did,
	// the record's name sorts before the directories beside it - reported the lane
	// gone while `shared/` was still being deleted, and a teardown that failed
	// left a directory no reader could find. With the record kept to the end, a
	// reader sees a lane (mid-teardown, with its record) or a directory that is
	// gone, and a failed teardown leaves the record behind to say the lane is
	// still there.
	directory := laneDirectory(root, laneID)
	if err := removeOwnedDirectoryKeeping(directory, laneRecordFileName); err != nil {
		return removed, err
	}
	return removed, nil
}

// removeLaneReservation removes a lane's own reservation record from the engine's
// registry, and only when the record still carries the lane's own marker.
func removeLaneReservation(root string, lane *LaneRecord) {
	cacheRoot := filepath.Dir(root)
	path := filepath.Join(arbiterDirectory(cacheRoot, lane.Engine.ID), lane.LaneID+laneRecordSuffix)
	record, err := readReservation(path)
	if err != nil {
		return
	}
	if record.Owner.Marker != lane.Owner.Marker {
		return
	}
	_ = os.Remove(path) //nolint:errcheck // the lane's own record, best effort at teardown
}

// laneContainerLabel is the label that marks a resource as one lane's.
func laneContainerLabel(marker string) string {
	return labelLane + "=" + marker
}

// laneEngineFor resolves the daemon identity, through the test seam when one is
// set.
func laneEngineFor(ctx context.Context, req *LaneUpRequest) (LaneEngine, error) {
	if req.engine != nil {
		return req.engine(ctx)
	}
	return laneEngine(ctx, req.DockerHost, req.Arch, req.Stdout)
}

// laneEngine reads the daemon's own identity: the identifier it reports for
// itself, and the architecture it reports. It is read from the daemon, never from
// the spelling of an endpoint.
func laneEngine(ctx context.Context, dockerHost, arch string, _ io.Writer) (LaneEngine, error) {
	info, err := EngineIdentity(ctx, dockerHost, arch)
	if err != nil {
		return LaneEngine{}, err
	}
	return LaneEngine{ID: info.ID, Architecture: info.Architecture}, nil
}

// laneOwner resolves the process a lane belongs to, and the instant the operating
// system reports that process started.
func laneOwner(pid int, startedAt, laneID string) (LaneOwner, error) {
	if pid == 0 {
		pid = os.Getppid()
	}
	if pid <= 0 {
		return LaneOwner{}, errors.New("a lane is owned by a process, and no owner pid could be resolved")
	}
	instant := strings.TrimSpace(startedAt)
	if instant == "" {
		resolved, err := processStartInstant(pid)
		if err != nil {
			return LaneOwner{}, err
		}
		instant = resolved
	}
	marker, err := laneMarker(laneID)
	if err != nil {
		return LaneOwner{}, err
	}
	return LaneOwner{PID: pid, StartedAt: instant, Marker: marker}, nil
}

// labelLane marks every container and network one lane's runs created, so a lane
// removes exactly what it started and nothing else.
const labelLane = "apptheory.local.lane"

// jobLabels are the labels every resource one run creates carries: the run, the app,
// the runner's management marker, and the lane's marker when the run is in a lane.
func jobLabels(runID, appHash, laneMarker string) map[string]string {
	labels := map[string]string{
		labelRun:     runID,
		labelApp:     appHash,
		labelManaged: "true",
	}
	if laneMarker != "" {
		labels[labelLane] = laneMarker
	}
	return labels
}

// LaneMarker mints one lane's ownership marker. A claim and a lane share theirs.
func LaneMarker(laneID string) (string, error) {
	return laneMarker(laneID)
}

// laneMarker mints this lane's ownership marker.
func laneMarker(laneID string) (string, error) {
	raw := make([]byte, laneMarkerPattern/2)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("mint the lane marker: %w", err)
	}
	return "lane:" + laneID + ":" + hex.EncodeToString(raw), nil
}

// ProcessStartInstant is the instant the operating system reports a process started,
// in UTC. It is what an owner record carries and what liveness compares.
func ProcessStartInstant(pid int) (string, error) {
	return processStartInstant(pid)
}

// processStartInstant reads the instant the operating system reports a process
// started, in UTC at the resolution the operating system keeps. It is the one
// comparison L5 makes: a live pid whose start instant differs is a reused pid.
func processStartInstant(pid int) (string, error) {
	command := exec.CommandContext(context.Background(), "ps", "-o", "lstart=", "-p", strconv.Itoa(pid)) //nolint:gosec // a pid this process resolved
	command.Env = append(os.Environ(), "LC_ALL=C", "LANG=C")
	stdout, stderr, err := runAndCollect(command)
	if err != nil {
		return "", fmt.Errorf("read the start time of process %d: %s", pid, firstNonEmpty(dockerFirstLine(stderr), dockerFirstLine(stdout), err.Error()))
	}
	parsed, err := time.ParseInLocation(laneStartTimeLayout, strings.TrimSpace(stdout), time.Local)
	if err != nil {
		return "", fmt.Errorf("read the start time of process %d: %w", pid, err)
	}
	return parsed.UTC().Format(laneInstantLayout), nil
}

// lanePortIsFree reports whether a loopback listener can bind a port. The probe is
// the only honest answer to "is this port taken": a record alone misses the process
// that is not a lane.
func lanePortIsFree(ctx context.Context, port int) bool {
	var config net.ListenConfig
	listener, err := config.Listen(ctx, "tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return false
	}
	_ = listener.Close() //nolint:errcheck // the probe is over
	return true
}

// allocateLanePorts claims one contiguous block that no other lane declares, no
// process on this host is listening on, and no other allocation holds. The block a
// lane gets is derived from its own identifier, so two lanes started at the same
// moment do not scan the same range first.
//
// Probing a block and recording it are one step: the block is claimed by creating a
// file for it exclusively, so of two allocations that reach the same block at the
// same moment exactly one holds it, and the other scans on to the next free block.
// The record written afterwards is the contract's, not the claim.
func allocateLanePorts(ctx context.Context, root, laneID string, requestedBase, block int) (LanePorts, error) {
	taken, err := liveLanePorts(root, laneID)
	if err != nil {
		return LanePorts{}, err
	}
	start := requestedBase
	if start == 0 {
		start = lanePortScanStart(laneID, block)
	}
	if start < 1024 || start+block-1 > 65535 {
		return LanePorts{}, fmt.Errorf("a port block of %d cannot start at %d", block, start)
	}
	for attempt := 0; attempt < lanePortScanLimit; attempt++ {
		candidate := start + attempt*block
		if candidate+block-1 > 65535 {
			candidate = 1024 + (attempt*block)%(65535-block-1024)
		}
		if !laneBlockAvailable(ctx, candidate, block, taken) {
			continue
		}
		ports := LanePorts{First: candidate, Last: candidate + block - 1}
		claimed, claimErr := claimLanePortBlock(root, laneID, ports)
		if claimErr != nil {
			return LanePorts{}, claimErr
		}
		if claimed {
			return ports, nil
		}
	}
	return LanePorts{}, fmt.Errorf("no free port block of %d ports was found for lane %s after %d attempts", block, laneID, lanePortScanLimit)
}

// laneBlockClaimPath is where one block's claim lives: the block's own bounds name
// the file, so two lanes asking for the same block ask for the same file.
//
// A claim carries its owner record by naming it: the file's content is the lane
// identifier, and that lane's own record (`<lanes>/<lane>/lane.json`) carries the
// owner and the creation instant - the same pair a lane, a reservation record and
// a run directory carry. A claim is therefore never an item with no owner it can
// be tested against, and its age is the age of the lane that holds it.
func laneBlockClaimPath(root string, ports LanePorts) string {
	return filepath.Join(root, laneClaimDirName, fmt.Sprintf("%d-%d", ports.First, ports.Last))
}

// claimLanePortBlock takes one block for one lane in a single step: the claim file
// is created exclusively, so a block is never handed to two lanes, whatever runs
// beside this allocation. A claim a live lane made is never taken over, and neither
// is one whose holder cannot be tested: the lane that made it may be between its
// claim and its record, and a block this runner cannot vouch for is a block it does
// not hand out. A claim whose holder is dead is taken over in place, which is L5
// applied to ports.
//
// A claim file's name is the block's own bounds, so two blocks that overlap at
// different alignments carry different names and the exclusive create alone would
// hand both out. The scan for an overlapping claim and the create therefore run
// under one cross-process lock over the claims directory: a candidate block is
// taken only when no claim on the directory overlaps it at all.
func claimLanePortBlock(root, laneID string, ports LanePorts) (bool, error) {
	claimed := false
	err := withClaimsLock(root, func() error {
		_, claim, overlapErr := overlappingLaneClaim(root, ports, laneID)
		if overlapErr != nil {
			return overlapErr
		}
		if claim != "" {
			// Another lane already holds a block this one would share, so the
			// allocation scans on to the next candidate.
			return nil
		}
		path := laneBlockClaimPath(root, ports)
		file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640) //nolint:gosec // a path this package built under its own root
		if err == nil {
			_, writeErr := file.WriteString(laneID + "\n")
			closeErr := file.Close()
			if writeErr != nil || closeErr != nil {
				_ = os.Remove(path) //nolint:errcheck // the claim could not be written, so it is not this lane's
				return fmt.Errorf("claim port block %d-%d for lane %s: %w", ports.First, ports.Last, laneID, errors.Join(writeErr, closeErr))
			}
			claimed = true
			return nil
		}
		if !errors.Is(err, os.ErrExist) {
			return fmt.Errorf("claim port block %d-%d for lane %s: %w", ports.First, ports.Last, laneID, err)
		}
		// The block is already claimed. It is this lane's when the claim names it, and
		// it is this lane's to take when the holder is dead: L5 applies to ports as it
		// does to a reservation, so a dead owner's claim holds nothing and its block
		// is allocatable again. The claim file keeps its name - its span - and its
		// holder is re-proved dead under this lock and written in one truncating
		// write: nothing here removes a record it did not start, and a claim whose
		// holder cannot be tested is left alone, so the allocation scans on.
		held, readErr := os.ReadFile(path) //nolint:gosec // a path this package built under its own root
		holder := ""
		if readErr == nil {
			holder = strings.TrimSpace(string(held))
		}
		if holder == laneID {
			claimed = true
			return nil
		}
		if readErr != nil || claimHolderHolds(root, holder) {
			return nil
		}
		if writeErr := os.WriteFile(path, []byte(laneID+"\n"), 0o640); writeErr != nil { //nolint:gosec // a path this package built under its own root
			return fmt.Errorf("take over port block %d-%d from the dead lane %q for lane %s: %w", ports.First, ports.Last, holder, laneID, writeErr)
		}
		claimed = true
		return nil
	})
	if err != nil {
		return false, err
	}
	return claimed, nil
}

// releaseLanePortBlock gives one block back, and only when the claim on it is still
// this lane's own.
func releaseLanePortBlock(root, laneID string, ports LanePorts) {
	path := laneBlockClaimPath(root, ports)
	held, err := os.ReadFile(path) //nolint:gosec // a path this package built under its own root
	if err != nil || strings.TrimSpace(string(held)) != laneID {
		return
	}
	_ = os.Remove(path) //nolint:errcheck // the lane's own claim, best effort at teardown
}

// lanePortScanStart derives a scan start from the lane identifier.
func lanePortScanStart(laneID string, block int) int {
	span := (60000 - 1024) / block
	if span <= 1 {
		return 1024
	}
	return 1024 + int(lanePortSeed(laneID)%uint64(span))*block //nolint:gosec // the modulus bounds the value to the span
}

// laneBlockAvailable reports whether a whole block is free.
func laneBlockAvailable(ctx context.Context, start, block int, taken map[int]string) bool {
	for port := start; port < start+block; port++ {
		if owner, used := taken[port]; used && owner != "" {
			return false
		}
		if !lanePortIsFree(ctx, port) {
			return false
		}
	}
	return true
}

// liveLanePorts collects the ports every other lane's record declares. L5 applies:
// a record whose owner is gone holds nothing, so its block is allocatable again,
// while a record whose owner cannot be tested (no record, or a pid whose start
// instant cannot be read) holds its block - a block this runner cannot vouch for is
// a block it does not hand out. A dead lane's leftover containers, if it left any,
// still answer the listener probe in laneBlockAvailable.
func liveLanePorts(root, exceptLaneID string) (map[int]string, error) {
	entries, err := os.ReadDir(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return map[int]string{}, nil
		}
		return nil, fmt.Errorf("list the lanes under %s: %w", root, err)
	}
	taken := map[int]string{}
	for _, entry := range entries {
		if !entry.IsDir() || entry.Name() == exceptLaneID {
			continue
		}
		encoded, readErr := os.ReadFile(filepath.Join(root, entry.Name(), laneRecordFileName)) //nolint:gosec // a directory this package wrote
		if readErr != nil {
			continue
		}
		record := &LaneRecord{}
		if decodeErr := json.Unmarshal(encoded, record); decodeErr != nil {
			continue
		}
		if !laneRecordHoldsPorts(record) {
			continue
		}
		for port := record.Ports.First; port <= record.Ports.Last; port++ {
			taken[port] = record.LaneID
		}
	}
	return taken, nil
}

// laneRecordHoldsPorts reports whether a lane's record still holds its port block.
//
// It is L5's test, the one admission applies to a reservation, applied to ports: a
// lane is live only while a process exists with the recorded pid and start time. A
// lane that died without taking its namespaces down therefore stops holding its
// block, exactly as a dead lane's reservation stops counting toward the engine's
// memory - and the claim on the block stays in the book until the operator's prune
// removes it. A record whose pid answers but whose start time cannot be read is not
// dead: it holds, the same way such a reservation counts conservatively.
func laneRecordHoldsPorts(record *LaneRecord) bool {
	if record == nil {
		return true
	}
	live, _ := processIsLive(record.Owner)
	return live
}

// laneHolderState reports whether the lane a book entry names still holds its
// ports, and the state its owner is in. A lane with no readable record is unknown,
// and an unknown holder holds: the entry may be a lane between its claim and its
// record, which is a lane this allocation cannot vouch for either way.
func laneHolderState(root, laneID string) (bool, string) {
	if strings.TrimSpace(laneID) == "" {
		return true, BookStateUnknown
	}
	record, err := LoadLane(root, laneID)
	if err != nil || record == nil {
		return true, BookStateUnknown
	}
	if laneRecordHoldsPorts(record) {
		return true, BookStateLive
	}
	return false, BookStateDead
}

// PortBookEntry is one span the port book knows about, as the allocator reads it.
type PortBookEntry struct {
	First  int    `json:"first"`
	Last   int    `json:"last"`
	LaneID string `json:"lane_id"`
	State  string `json:"state"`
	// Holds is whether the span is still this entry's: true for a live owner and
	// for one that cannot be tested, false for a dead one.
	Holds bool   `json:"holds"`
	Path  string `json:"path,omitempty"`
}

// PortBook is every port block this host's book knows about: the lanes' own blocks
// and the block claims, each with the state of its owner. It is a reading, not a
// decision: nothing here removes, takes over or rewrites an entry.
type PortBook struct {
	LaneRoot string          `json:"lane_root"`
	Lanes    []PortBookEntry `json:"lanes"`
	Claims   []PortBookEntry `json:"claims"`
}

// ReadPortBook reports the port book, classed the way the allocation classes it.
//
// It is the one place a harness reads the book from: the liveness test is this
// package's - the same pair of pid and start instant admission applies - so a
// harness never reimplements it.
func ReadPortBook(root string) (*PortBook, error) {
	resolved, err := laneRootOr(root)
	if err != nil {
		return nil, err
	}
	book := &PortBook{LaneRoot: resolved, Lanes: []PortBookEntry{}, Claims: []PortBookEntry{}}
	if book.Lanes, err = readPortBookLanes(resolved); err != nil {
		return nil, err
	}
	if book.Claims, err = readPortBookClaims(resolved); err != nil {
		return nil, err
	}
	sort.SliceStable(book.Lanes, func(i, j int) bool { return book.Lanes[i].First < book.Lanes[j].First })
	sort.SliceStable(book.Claims, func(i, j int) bool { return book.Claims[i].First < book.Claims[j].First })
	return book, nil
}

// readPortBookLanes reads every lane's own record as the allocation reads it.
func readPortBookLanes(resolved string) ([]PortBookEntry, error) {
	entries, err := os.ReadDir(resolved)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("list the lanes under %s: %w", resolved, err)
	}
	lanes := make([]PortBookEntry, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() || entry.Name() == laneClaimDirName {
			continue
		}
		record, recordErr := LoadLane(resolved, entry.Name())
		if recordErr != nil || record == nil {
			// A directory with no readable record names no span this allocation can
			// place: it is reported as unknown and holds nothing.
			lanes = append(lanes, PortBookEntry{
				LaneID: entry.Name(),
				State:  BookStateUnknown,
				Holds:  true,
				Path:   filepath.Join(resolved, entry.Name()),
			})
			continue
		}
		holds, state := laneHolderState(resolved, record.LaneID)
		lanes = append(lanes, PortBookEntry{
			First:  record.Ports.First,
			Last:   record.Ports.Last,
			LaneID: record.LaneID,
			State:  state,
			Holds:  holds,
			Path:   filepath.Join(resolved, record.LaneID),
		})
	}
	return lanes, nil
}

// readPortBookClaims reads every block claim, whose owner is the lane it names.
func readPortBookClaims(resolved string) ([]PortBookEntry, error) {
	claims, err := os.ReadDir(filepath.Join(resolved, laneClaimDirName))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("read the port claim directory under %s: %w", resolved, err)
	}
	entries := make([]PortBookEntry, 0, len(claims))
	for _, claim := range claims {
		if claim.IsDir() || strings.HasPrefix(claim.Name(), ".") {
			continue
		}
		first, last, ok := parseLaneClaimName(claim.Name())
		if !ok {
			continue
		}
		path := filepath.Join(resolved, laneClaimDirName, claim.Name())
		held, readErr := os.ReadFile(path) //nolint:gosec // a file this package wrote
		laneID := ""
		if readErr == nil {
			laneID = strings.TrimSpace(string(held))
		}
		holds, state := laneHolderState(resolved, laneID)
		if readErr != nil {
			// L6: an unreadable record is never deleted and is reported; here it is
			// unreadable, so it holds.
			holds, state = true, BookStateUnreadable
		}
		entries = append(entries, PortBookEntry{
			First:  first,
			Last:   last,
			LaneID: laneID,
			State:  state,
			Holds:  holds,
			Path:   path,
		})
	}
	return entries, nil
}
