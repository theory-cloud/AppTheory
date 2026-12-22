package localrunner

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// The prune and the census: contract local-harness-lane v0.2, rule L9.
//
// A lane, a port-block claim, a reservation record and a run directory are the
// four classes of the local runner's book. Whoever holds one owns it, and the only
// thing that removes one whose owner is gone is the prune an operator runs: it is
// stricter than admission's test, it is a dry run unless a plan the operator saw is
// named by digest, it re-proves every item immediately before removing it, and it
// leaves a receipt that records the caller. The census reports the same book and
// removes nothing.
//
// Nothing here stops, removes or rewrites anything a live owner holds, and nothing
// here reaches a container, a network or a volume: the prune issues no Docker
// request that changes anything, and its only Docker read is the daemon's own
// identity when the caller does not name the engine.

// BookItemClass is one of the book's four classes.
type BookItemClass string

const (
	// BookLane is a lane's directory, `<lanes>/<lane>`.
	BookLane BookItemClass = "lane"
	// BookPortClaim is a port block's claim, `<lanes>/.claims/<first>-<last>`.
	BookPortClaim BookItemClass = "port-block-claim"
	// BookReservation is one reservation record,
	// `<cache>/arbiter/<engine>/<lane>.json`.
	BookReservation BookItemClass = "reservation-record"
	// BookRunDirectory is a run's own directory, `<cache>/runs/<app>-<run>`.
	BookRunDirectory BookItemClass = "run-directory"
)

// The owner states a book item is reported in. The first four are the contract's
// names; `dead` is L5's, so a reused pid is dead here and still kept by the prune.
const (
	BookStateLive       = "live"
	BookStateDead       = "dead"
	BookStateUnreadable = "unreadable"
	BookStateUnknown    = "unknown"
)

// PruneReceiptKind is the receipt record's kind, and pruneReceiptsDirName is the
// directory under the cache root the prune writes them to. The prune never removes
// a receipt, so that directory is never a book item.
const (
	PruneReceiptKind      = "prune_receipt"
	pruneReceiptsDirName  = "prune-receipts"
	defaultPruneWindow    = 24 * time.Hour
	pruneDigestPrefixLen  = 12
	pruneDirectionDigest  = "#"
	pruneBootTimeFallback = "unknown"
	// pruneCommandTimeout bounds the one host command the prune reads: the boot time
	// its receipt records.
	pruneCommandTimeout = 10 * time.Second
)

// BookItem is one item of the book, with everything the plan line, the receipt and
// the census need.
type BookItem struct {
	// Class is the item's class.
	Class BookItemClass `json:"class"`
	// Path is where the item lives.
	Path string `json:"path"`
	// Identity is what the plan line names: the path, or for a reservation record
	// its engine and key.
	Identity string `json:"identity"`
	// Engine and Key are the reservation record's engine and key, empty for the
	// classes that are not per-engine.
	Engine string `json:"engine,omitempty"`
	Key    string `json:"key,omitempty"`
	// Owner is the owner record the item carries, nil when it carries none this
	// runner can test.
	Owner *LaneOwner `json:"owner,omitempty"`
	// CreatedAt is the creation instant the owner record carries. It is written
	// once by the runner and never rewritten, and an item's age is counted from it.
	CreatedAt string `json:"created_at,omitempty"`
	// Harness is the harness marker the item's own record carries, where the class
	// has room for one (a run directory's owner record does).
	Harness string `json:"harness,omitempty"`
	// State is live, dead, unreadable or unknown.
	State string `json:"state"`
	// Void is true only when no process with the recorded pid exists at all. It is
	// the one deadness the prune accepts; a reused pid is dead for L5 and kept.
	Void bool `json:"void"`
	// BaseReason is the owner-state reason the plan's reason is built from. It is
	// kept apart so that a re-proof composes the same words again instead of
	// stacking a second sentence on the first.
	BaseReason string `json:"-"`
	// Reason says why the item is in this state, in the plan's own words.
	Reason string `json:"reason"`
	// Bytes is the item's own size.
	Bytes int64 `json:"bytes"`
	// Action is what the prune does with the item: kept, removed, or - in a dry run
	// - what it would do.
	Action string `json:"action,omitempty"`
	// Proof is the ownership proof a removal passed.
	Proof string `json:"proof,omitempty"`
}

// Action names.
const (
	PruneKeep    = "kept"
	PruneRemove  = "remove"
	PruneRemoved = "removed"
)

// PruneRequest is one invocation of the prune.
type PruneRequest struct {
	// Context bounds the work. There is no timeout: the prune never stops part way.
	Context context.Context
	// LaneRoot is the directory lanes live under; empty takes the host's. The book
	// is derived from it exactly as the lane commands derive theirs.
	LaneRoot string
	// EngineID names the engine the book belongs to. Empty reads the daemon's own
	// identity, which is L7's rule.
	EngineID   string
	DockerHost string
	Arch       string
	// OlderThan is the window an item must predate. It is never zero.
	OlderThan time.Duration
	// Now is the instant ages are counted from.
	Now time.Time
	// Apply removes the plan's dead items. Without it the prune is a dry run.
	Apply bool
	// Direction is the operator's direction: `<record>#<plan digest>`.
	Direction string
	// Stdout receives the plan. Both commands print there.
	Stdout io.Writer

	// engine reads the daemon's identity when EngineID names no engine, and exists
	// tests a pid, so this package's tests can hold a book still.
	engine func(context.Context) (string, error)
	exists func(pid int) bool
	// removeItem is the removal a proof-scoped delete is reached through.
	removeItem func(item *BookItem) error
}

// PruneResult is what one invocation did.
type PruneResult struct {
	Engine    string
	Window    time.Duration
	LanesRoot string
	CacheRoot string
	Digest    string
	// Lines are the lines the digest covers: the window, the engine, and one line per
	// item carrying its identity, class, state and action. Nothing here is read from
	// the clock.
	Lines []string
	// Printed are the lines the operator reads: the same window and engine, and one
	// line per item carrying the hashed fields and, after planCommentarySep, why the
	// item is in that state.
	Printed     []string
	Items       []*BookItem
	Applied     bool
	Direction   string
	ReceiptPath string
	// Refusal names why an apply was refused after the book was read. A refusal
	// leaves a receipt like any other prune.
	Refusal string
}

// Refusal is one reason the prune or the census declines to act. The text names
// which check refused, so an operator knows what to correct.
type Refusal struct{ Reason string }

func (refusal *Refusal) Error() string { return refusal.Reason }

func refuse(format string, args ...any) error {
	return &Refusal{Reason: fmt.Sprintf(format, args...)}
}

// bookRoots derives the two directories the book lives under from the lanes root,
// exactly as the lane commands derive them: `<lanes>` and its parent, the cache
// root.
//
// A lanes root whose parent is the filesystem root is refused by name. The cache root
// is where the book's run directories, reservation records and receipts live, so
// `--lane-root /tmp` would put them in `/` and the plan would list every entry of `/tmp`
// as an unknown lane (ADV-1420-09). The parent is not optional: it is the root the
// book's other two classes and the prune's own receipts are written under, so a lanes
// root at that depth leaves the prune nowhere to write that is its own.
func bookRoots(laneRoot string) (lanesRoot, cacheRoot string, err error) {
	resolved := strings.TrimSpace(laneRoot)
	if resolved == "" {
		if resolved, err = LaneRoot(); err != nil {
			return "", "", err
		}
	}
	absolute, err := filepath.Abs(resolved)
	if err != nil {
		return "", "", fmt.Errorf("resolve the lanes root %s: %w", resolved, err)
	}
	cacheRoot = filepath.Dir(absolute)
	if filepath.Dir(cacheRoot) == cacheRoot {
		return "", "", refuse("the lanes root %s has the filesystem root %s as its cache root: the book's run directories, reservation records and receipts would be written in %s itself, and a plan would list every entry under %s; name a lanes root with a directory of its own above it, for example %s",
			absolute, cacheRoot, cacheRoot, absolute, filepath.Join(absolute, "lanes"))
	}
	return absolute, cacheRoot, nil
}

// resolvePruneEngine answers which engine the book belongs to: the one the caller
// names, or the one the daemon reports for itself (L7).
func resolvePruneEngine(ctx context.Context, request *PruneRequest) (string, error) {
	if named := strings.TrimSpace(request.EngineID); named != "" {
		return named, nil
	}
	read := request.engine
	if read == nil {
		read = func(ctx context.Context) (string, error) {
			info, err := EngineIdentity(ctx, request.DockerHost, request.Arch)
			if err != nil {
				return "", err
			}
			return info.ID, nil
		}
	}
	id, err := read(ctx)
	if err != nil {
		return "", fmt.Errorf("read the engine the book belongs to (name one with --engine to report a book without a daemon): %w", err)
	}
	if strings.TrimSpace(id) == "" {
		return "", errors.New("the daemon reported no engine identifier, so no book can be named")
	}
	return id, nil
}

// ReadBook reads every item of the book for one engine.
//
// Lanes and reservation records are per-engine, because their own records carry the
// engine that admitted them. A run directory and a port-block claim are not: the
// runner creates both without contacting a daemon, deliberately, so neither carries
// an engine. They are the host's, and every engine's book lists them. That is what
// this function means, and what the plan's engine line says.
func ReadBook(request *PruneRequest, lanesRoot, cacheRoot, engine string) ([]*BookItem, error) {
	exists := request.exists
	if exists == nil {
		exists = processExists
	}
	items := []*BookItem{}

	// Lanes, and the claims they hold.
	laneRecords := map[string]*LaneRecord{}
	entries, err := os.ReadDir(lanesRoot)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("list the lanes under %s: %w", lanesRoot, err)
	}
	for _, entry := range entries {
		if !entry.IsDir() || entry.Name() == laneClaimDirName {
			continue
		}
		path := filepath.Join(lanesRoot, entry.Name())
		// The lane's record is its own owner record and its claims' owner record, so
		// it is read whether or not the lane belongs to this engine's book: a claim
		// names the lane that holds it, and a lane another engine admitted still holds
		// its block.
		record, recordErr := LoadLane(lanesRoot, entry.Name())
		if recordErr == nil {
			laneRecords[entry.Name()] = record
		}
		if item := laneItemFrom(path, record, recordErr, engine, exists); item != nil {
			items = append(items, item)
		}
	}
	items = append(items, readClaimItems(filepath.Join(lanesRoot, laneClaimDirName), lanesRoot, laneRecords, exists)...)

	// Reservation records, for this engine only.
	items = append(items, readReservationItems(arbiterDirectory(cacheRoot, engine), engine, exists)...)

	// Run directories, which carry their own owner record.
	items = append(items, readRunItems(filepath.Join(cacheRoot, "runs"), exists)...)

	sortBook(items)
	return items, nil
}

// sortBook puts the book in the one order the plan prints: by class, then by
// identity. A stable order is what makes two dry runs over one book print one
// digest.
func sortBook(items []*BookItem) {
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].Class != items[j].Class {
			return items[i].Class < items[j].Class
		}
		return items[i].Identity < items[j].Identity
	})
}

// linkItem is the item a link where an item should be is classed as: it is listed so
// that an operator sees it, and it is never followed and never removed.
func linkItem(class BookItemClass, path string) *BookItem {
	item := &BookItem{Class: class, Path: path, Identity: path, State: BookStateUnknown}
	item.BaseReason = "a link where an item should be: a link is never followed and never removed"
	item.Reason = item.BaseReason
	item.Bytes = fileBytes(path)
	return item
}

// laneItemFrom classifies one lane directory, and reports nil when the lane belongs
// to another engine's book.
func laneItemFrom(path string, record *LaneRecord, readErr error, engine string, exists func(int) bool) *BookItem {
	if info, statErr := os.Lstat(path); statErr == nil && info.Mode()&os.ModeSymlink != 0 {
		return linkItem(BookLane, path)
	}
	item := &BookItem{Class: BookLane, Path: path, Identity: path}
	if readErr != nil {
		item.State = BookStateUnknown
		// A lane directory whose record is simply absent carries no owner it can
		// test; one whose record is there and unreadable is unreadable.
		if _, statErr := os.Lstat(filepath.Join(path, laneRecordFileName)); statErr == nil {
			item.State = BookStateUnreadable
		}
		item.BaseReason = fmt.Sprintf("no owner record it can test: %v", readErr)
		item.Reason = item.BaseReason
		item.Bytes = treeBytes(path)
		return item
	}
	owner := record.Owner
	item.Owner = &owner
	item.CreatedAt = record.CreatedAt
	if record.Engine.ID != engine {
		// Another engine admitted this lane, so it is not this book's.
		return nil
	}
	item.classify(&owner, exists)
	item.Bytes = treeBytes(path)
	return item
}

// readClaimItems reads every port-block claim, whose owner record is the record of
// the lane the claim names.
func readClaimItems(dir, lanesRoot string, lanes map[string]*LaneRecord, exists func(int) bool) []*BookItem {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	items := []*BookItem{}
	for _, entry := range entries {
		if entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		path := filepath.Join(dir, entry.Name())
		if info, statErr := os.Lstat(path); statErr == nil && info.Mode()&os.ModeSymlink != 0 {
			items = append(items, linkItem(BookPortClaim, path))
			continue
		}
		item := &BookItem{Class: BookPortClaim, Path: path, Identity: path}
		held, readErr := os.ReadFile(path) //nolint:gosec // a path this package built under its own root
		if readErr != nil {
			item.State = BookStateUnreadable
			item.BaseReason = fmt.Sprintf("no owner record it can test: the claim could not be read: %v", readErr)
			item.Reason = item.BaseReason
			item.Bytes = fileBytes(path)
			items = append(items, item)
			continue
		}
		laneID := strings.TrimSpace(string(held))
		record, ok := lanes[laneID]
		if !ok {
			// The lane's own record is the claim's owner record, and there is none.
			item.State = BookStateUnknown
			item.BaseReason = fmt.Sprintf("no owner record it can test: the claim names lane %q, which has no record under %s", laneID, lanesRoot)
			item.Reason = item.BaseReason
			item.Bytes = fileBytes(path)
			items = append(items, item)
			continue
		}
		owner := record.Owner
		item.Owner = &owner
		item.CreatedAt = record.CreatedAt
		item.classify(&owner, exists)
		item.BaseReason = fmt.Sprintf("held by lane %s: %s", laneID, item.BaseReason)
		item.Reason = item.BaseReason
		item.Bytes = fileBytes(path)
		items = append(items, item)
	}
	return items
}

// readReservationItems reads one engine's reservation records.
func readReservationItems(dir, engine string, exists func(int) bool) []*BookItem {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	items := []*BookItem{}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), laneRecordSuffix) {
			continue
		}
		path := filepath.Join(dir, entry.Name())
		item := &BookItem{
			Class:    BookReservation,
			Path:     path,
			Identity: engine + "/" + strings.TrimSuffix(entry.Name(), laneRecordSuffix),
			Engine:   engine,
			Key:      strings.TrimSuffix(entry.Name(), laneRecordSuffix),
		}
		record, readErr := readReservation(path)
		if readErr != nil {
			item.State = BookStateUnreadable
			item.BaseReason = fmt.Sprintf("no owner record it can test: %v", readErr)
			item.Reason = item.BaseReason
			item.Bytes = fileBytes(path)
			items = append(items, item)
			continue
		}
		owner := record.Owner
		item.Owner = &owner
		item.CreatedAt = record.CreatedAt
		item.classify(&owner, exists)
		item.Bytes = fileBytes(path)
		items = append(items, item)
	}
	return items
}

// readRunItems reads every run directory and the owner record it carries.
func readRunItems(dir string, exists func(int) bool) []*BookItem {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	items := []*BookItem{}
	for _, entry := range entries {
		// A link where a run directory should be is listed and never followed: the
		// entry's own type says so, so nothing beneath it is read.
		if !entry.IsDir() && entry.Type()&os.ModeSymlink == 0 {
			continue
		}
		path := filepath.Join(dir, entry.Name())
		if info, statErr := os.Lstat(path); statErr == nil && info.Mode()&os.ModeSymlink != 0 {
			items = append(items, linkItem(BookRunDirectory, path))
			continue
		}
		item := &BookItem{Class: BookRunDirectory, Path: path, Identity: path}
		record, readErr := ReadRunOwner(path)
		if readErr != nil {
			item.State = BookStateUnknown
			if _, statErr := os.Lstat(filepath.Join(path, runOwnerFileName)); statErr == nil {
				item.State = BookStateUnreadable
			}
			item.BaseReason = fmt.Sprintf("no owner record it can test: %v", readErr)
			item.Reason = item.BaseReason
			item.Bytes = treeBytes(path)
			items = append(items, item)
			continue
		}
		owner := record.Owner
		item.Owner = &owner
		item.CreatedAt = record.CreatedAt
		item.Harness = record.Harness
		item.classify(&owner, exists)
		item.Bytes = treeBytes(path)
		items = append(items, item)
	}
	return items
}

// classify records L5's answer on one item, and starts the item's reason from it.
func (item *BookItem) classify(owner *LaneOwner, exists func(int) bool) {
	item.State, item.Void, item.BaseReason = classifyOwner(owner, exists)
	item.Reason = item.BaseReason
}

// classifyOwner answers L5's question for one owner record: live, dead, unreadable
// or unknown. Void is true only when no process with the recorded pid exists at all,
// which is the one deadness the prune accepts.
func classifyOwner(owner *LaneOwner, exists func(int) bool) (state string, void bool, reason string) {
	if owner == nil || owner.PID <= 0 {
		return BookStateUnknown, false, "no owner record it can test"
	}
	if !exists(owner.PID) {
		return BookStateDead, true, fmt.Sprintf("no process with pid %d exists", owner.PID)
	}
	instant, err := processStartInstant(owner.PID)
	if err != nil {
		return BookStateLive, false, fmt.Sprintf("process %d answers and its start time could not be read: %v", owner.PID, err)
	}
	if instant == owner.StartedAt {
		return BookStateLive, false, fmt.Sprintf("process %d is running with the recorded start time", owner.PID)
	}
	// A live pid with another start time is a reused pid: dead for L5. It is still
	// a process with that pid, so the prune keeps it.
	return BookStateDead, false, fmt.Sprintf("pid %d exists with another start time (%s, recorded %s): a reused pid is dead for L5 and kept by the prune", owner.PID, instant, owner.StartedAt)
}

// processExists reports whether a process with this pid exists at all. It is the
// kernel's signal-0 probe: it asks, and signals nothing.
//
// A pid this process may not signal - pid 1, or another user's process - exists all
// the same, and the kernel says so with EPERM; anything other than "no such process"
// is therefore answered as existing, because an item is removed only when its pid is
// provably gone.
func processExists(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := signalZero(pid)
	if err == nil {
		return true
	}
	if errors.Is(err, os.ErrProcessDone) || errors.Is(err, syscall.ESRCH) {
		return false
	}
	return true
}

// fileBytes is one file's size, or zero when it cannot be read.
func fileBytes(path string) int64 {
	info, err := os.Lstat(path)
	if err != nil {
		return 0
	}
	return info.Size()
}

// treeBytes is the size of everything under one directory, links counted as the
// entries they are and never followed.
func treeBytes(path string) int64 {
	var total int64
	// An entry this process may not read is reported as zero rather than failing the
	// census: the counts are a report, not a proof, and a tree that shrank under the
	// walk is not an error either.
	if err := filepath.WalkDir(path, func(_ string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if entry.IsDir() {
			return nil
		}
		if info, infoErr := entry.Info(); infoErr == nil {
			total += info.Size()
		}
		return nil
	}); err != nil {
		return total
	}
	return total
}

// planLine is one line of the plan as it is hashed: the item's identity, its class,
// its owner state and the action the prune takes.
//
// None of those four is read from the clock, and that is deliberate. The apply's
// direction gate compares this plan's digest with the one the operator recorded, so a
// digest that moved with the clock would refuse a plan of an unchanged book the
// moment the operator looked away: two dry runs of one book, seconds apart, would
// never agree. Fixed at one second's resolution, every age in the plan did exactly
// that (ADV-1420-01). The action is hashed with the rest because it is what the gate
// protects - the set of items the apply would remove, not only their names.
func planLine(item *BookItem) string {
	return fmt.Sprintf("%s class=%s state=%s action=%s", item.Identity, item.Class, item.State, item.Action)
}

// planCommentary is the line an operator reads: the hashed line, then why the item is
// in that state, which is commentary and is not hashed.
//
// The reason carries the item's age at one second's resolution on purpose - that is
// how a plan says why something would go - so it stays outside the digest. The
// printed plan still says why each item would go; it is only the digest that does not
// read the clock.
func planCommentary(item *BookItem) string {
	return planLine(item) + planCommentarySep + item.Reason
}

// planCommentarySep separates a hashed plan line from the commentary printed after
// it. It never appears inside a line the digest covers.
const planCommentarySep = "  # "

// pruneReasonFor decides what the prune does with one item and says why, in the
// words the plan prints and the receipt keeps.
//
// The test is stricter than admission's: an item is dead for the prune only when its
// owner record is readable, no process with its recorded pid exists at all, it is
// older than the window, it is not itself a link, and no checkout lies within it.
func pruneReasonFor(item *BookItem, now time.Time, window time.Duration) (action, reason string) {
	switch item.State {
	case BookStateUnreadable:
		return PruneKeep, "unreadable: a record that cannot be read is never removed"
	case BookStateUnknown:
		return PruneKeep, item.BaseReason
	case BookStateLive:
		return PruneKeep, item.BaseReason
	}
	if !item.Void {
		// Dead for L5, kept by the prune: a process with that pid exists.
		return PruneKeep, item.BaseReason + "; the prune removes only an item no process holds at all"
	}
	created, err := time.Parse(laneInstantLayout, item.CreatedAt)
	if err != nil {
		return PruneKeep, fmt.Sprintf("its owner record carries no creation instant it can read (%q), so its age is unknown", item.CreatedAt)
	}
	age := now.Sub(created)
	if age < window {
		return PruneKeep, fmt.Sprintf("dead but inside the window: created %s, %s old, the window is %s",
			item.CreatedAt, roundDuration(age), window)
	}
	if info, statErr := os.Lstat(item.Path); statErr == nil && info.Mode()&os.ModeSymlink != 0 {
		return PruneKeep, "a link: a link is never followed and never removed"
	}
	if checkout, checkErr := containedCheckoutOrSelf(item.Path); checkErr != nil {
		return PruneKeep, fmt.Sprintf("it cannot be proved free of a checkout: %v", checkErr)
	} else if checkout != "" {
		return PruneKeep, fmt.Sprintf("a checkout lies within it (%s): its history is not cleanup state", checkout)
	}
	return PruneRemove, fmt.Sprintf("%s; created %s, %s old, past the %s window; no link and no checkout within",
		item.BaseReason, item.CreatedAt, roundDuration(age), window)
}

// containedCheckoutOrSelf reports a `.git` at the item or anywhere beneath it. A
// checkout is a `.git`, directory or file, and git's own worktree indirection
// (`.git` as a file pointing at the real directory) is the same entry.
func containedCheckoutOrSelf(path string) (string, error) {
	if _, err := os.Lstat(filepath.Join(path, ".git")); err == nil {
		return path, nil
	}
	return containedCheckout(path)
}

// roundDuration renders a duration for a plan line without the sub-second noise.
func roundDuration(d time.Duration) time.Duration {
	if d < 0 {
		return 0
	}
	if d < time.Second {
		return d.Round(time.Millisecond)
	}
	return d.Round(time.Second)
}

// prunePreparation is everything a prune settles before it reads the book: the
// window, the two roots, the direction and the engine.
type prunePreparation struct {
	window    time.Duration
	lanesRoot string
	cacheRoot string
	engine    string
	direction *PruneDirection
}

// preparePrune answers those questions, and refuses where the caller may not prune at
// all before anything of the book is read.
func preparePrune(request *PruneRequest) (*prunePreparation, error) {
	if request.Context == nil {
		request.Context = context.Background()
	}
	// The refusals come before the book is read, so a prune that may not run never
	// looks at anything.
	if err := refuseInsideAnOwnerEnvironment(); err != nil {
		return nil, err
	}
	window := request.OlderThan
	if window == 0 {
		window = defaultPruneWindow
	}
	if window <= 0 {
		return nil, refuse("--older-than %s is not a window: the prune never removes an item created now", window)
	}
	lanesRoot, cacheRoot, err := bookRoots(request.LaneRoot)
	if err != nil {
		return nil, err
	}
	direction, err := parsePruneDirection(request)
	if err != nil {
		return nil, err
	}
	engine, err := resolvePruneEngine(request.Context, request)
	if err != nil {
		return nil, err
	}
	return &prunePreparation{window: window, lanesRoot: lanesRoot, cacheRoot: cacheRoot, engine: engine, direction: direction}, nil
}

// Prune plans the book and, when the caller asks, removes the plan's dead items.
func Prune(request *PruneRequest) (*PruneResult, error) {
	prepared, err := preparePrune(request)
	if err != nil {
		return nil, err
	}
	window, lanesRoot, cacheRoot, engine, direction := prepared.window, prepared.lanesRoot, prepared.cacheRoot, prepared.engine, prepared.direction
	items, err := ReadBook(request, lanesRoot, cacheRoot, engine)
	if err != nil {
		return nil, err
	}
	now := request.Now
	if now.IsZero() {
		now = time.Now().UTC()
	}
	for _, item := range items {
		item.Action, item.Reason = pruneReasonFor(item, now, window)
	}

	lines := planLines(items, window, engine)
	printed := planPrintedLines(items, window, engine)
	digest := digestOf(lines)

	result := &PruneResult{
		Engine:    engine,
		Window:    window,
		LanesRoot: lanesRoot,
		CacheRoot: cacheRoot,
		Digest:    digest,
		Lines:     lines,
		Printed:   printed,
		Items:     items,
		Applied:   request.Apply,
	}

	if request.Apply && direction != nil && direction.Digest != digest {
		// A refusal leaves a receipt too: the direction, the caller and the plan that
		// no longer matches are exactly what an operator has to see afterwards. The
		// current plan comes back with the refusal, so the operator reads the line that
		// changed instead of a digest they cannot invert.
		result.Refusal = fmt.Sprintf("the plan has changed: it now hashes to %s and the direction %s names %s; nothing was removed",
			digest, direction.Record, direction.Digest)
		receiptPath, receiptErr := writePruneReceipt(result, request, direction)
		result.ReceiptPath = receiptPath
		if receiptErr != nil {
			return result, receiptErr
		}
		return result, refuse("%s; the current plan holds %d item(s), %d of them to remove",
			result.Refusal, len(items), countAction(items, PruneRemove))
	}
	if direction != nil {
		result.Direction = direction.Record + pruneDirectionDigest + direction.Digest
	}

	if request.Apply {
		applyPlan(items, lanesRoot, window, request)
	}
	result.ReceiptPath, err = writePruneReceipt(result, request, direction)
	if err != nil {
		return result, err
	}
	return result, nil
}

// applyPlan removes the plan's dead items, each re-proved immediately before its
// removal: the owner record is read again from disk, the pid is asked again, and the
// window, the link and the checkout tests run again. An item that is no longer dead
// is kept, and the line says why.
//
// The order is the one removal needs, not the one the plan prints: a port-block
// claim's owner record is the record of the lane it names, so the claims go before
// the lanes they belong to. The receipt keeps the plan's own order.
func applyPlan(items []*BookItem, lanesRoot string, window time.Duration, request *PruneRequest) {
	remove := request.removeItem
	if remove == nil {
		remove = removeBookItem
	}
	exists := request.exists
	if exists == nil {
		exists = processExists
	}
	for _, item := range removalOrder(items) {
		action, reason := reproveBookItem(item, lanesRoot, exists, time.Now().UTC(), window)
		item.Reason = reason
		if action != PruneRemove {
			item.Action = PruneKeep
			continue
		}
		if removeErr := remove(item); removeErr != nil {
			item.Action = PruneKeep
			item.Reason = fmt.Sprintf("%s; its removal was refused: %v", item.Reason, removeErr)
			continue
		}
		item.Action = PruneRemoved
	}
}

// removalOrder is the plan's dead items in the order they are removed: claims first,
// then everything whose owner record is its own, then lanes - a lane's removal takes
// its claims' owner record with it.
func removalOrder(items []*BookItem) []*BookItem {
	rank := func(item *BookItem) int {
		switch item.Class {
		case BookPortClaim:
			return 0
		case BookLane:
			return 2
		}
		return 1
	}
	ordered := make([]*BookItem, 0, len(items))
	for _, wanted := range []int{0, 1, 2} {
		for _, item := range items {
			if item.Action == PruneRemove && rank(item) == wanted {
				ordered = append(ordered, item)
			}
		}
	}
	return ordered
}

// reproveBookItem tests one item again, immediately before its removal.
//
// It re-reads the owner record from disk - an operator may have edited it, and the
// runner may have died differently - asks the kernel again whether the recorded pid
// exists, and runs the window, the link and the checkout tests again. An item whose
// owner came back, whose record stopped being readable, or that now carries a
// checkout is kept, and the reason says so.
func reproveBookItem(item *BookItem, lanesRoot string, exists func(int) bool, now time.Time, window time.Duration) (string, string) {
	if _, err := os.Lstat(item.Path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			// It is already gone: there is nothing left to prove or to remove.
			return PruneRemove, item.Reason + "; it is already gone"
		}
		return PruneKeep, fmt.Sprintf("it could not be inspected again: %v", err)
	}
	owner, createdAt, readErr := rereadOwner(item, lanesRoot)
	if readErr != nil {
		item.State = BookStateUnknown
		item.Void = false
		item.BaseReason = fmt.Sprintf("no owner record it can test: %v", readErr)
		return PruneKeep, item.BaseReason
	}
	item.Owner = owner
	item.CreatedAt = createdAt
	item.classify(owner, exists)
	return pruneReasonFor(item, now, window)
}

// rereadOwner reads one item's owner record again.
func rereadOwner(item *BookItem, lanesRoot string) (*LaneOwner, string, error) {
	switch item.Class {
	case BookLane:
		record, err := LoadLane(filepath.Dir(item.Path), filepath.Base(item.Path))
		if err != nil {
			return nil, "", err
		}
		owner := record.Owner
		return &owner, record.CreatedAt, nil
	case BookPortClaim:
		held, err := os.ReadFile(item.Path) //nolint:gosec // a path this package built under its own root
		if err != nil {
			return nil, "", err
		}
		record, err := LoadLane(lanesRoot, strings.TrimSpace(string(held)))
		if err != nil {
			return nil, "", fmt.Errorf("the claim names lane %q, whose record cannot be read: %w", strings.TrimSpace(string(held)), err)
		}
		owner := record.Owner
		return &owner, record.CreatedAt, nil
	case BookReservation:
		record, err := readReservation(item.Path)
		if err != nil {
			return nil, "", err
		}
		owner := record.Owner
		return &owner, record.CreatedAt, nil
	case BookRunDirectory:
		record, err := ReadRunOwner(item.Path)
		if err != nil {
			return nil, "", err
		}
		owner := record.Owner
		return &owner, record.CreatedAt, nil
	}
	return nil, "", fmt.Errorf("class %q carries no owner record this runner can read", item.Class)
}

// countAction counts the items the plan gives one action.
func countAction(items []*BookItem, action string) int {
	count := 0
	for _, item := range items {
		if item.Action == action {
			count++
		}
	}
	return count
}

// planLines is the plan as text: the window once, the engine once, one line per
// item, and nothing else. The digest covers exactly these lines, in this order, and
// nothing the clock decides.
func planLines(items []*BookItem, window time.Duration, engine string) []string {
	lines := make([]string, 0, len(items)+2)
	lines = append(lines, planHeaderLines(window, engine)...)
	for _, item := range items {
		lines = append(lines, planLine(item))
	}
	return lines
}

// planPrintedLines is the plan as the operator reads it: the same header and the same
// item lines, each item line followed by the reason it carries. The digest covers
// planLines, so the commentary is printed outside it.
func planPrintedLines(items []*BookItem, window time.Duration, engine string) []string {
	lines := make([]string, 0, len(items)+2)
	lines = append(lines, planHeaderLines(window, engine)...)
	for _, item := range items {
		lines = append(lines, planCommentary(item))
	}
	return lines
}

// planHeaderLines are the two lines both the hashed and the printed plan start with.
func planHeaderLines(window time.Duration, engine string) []string {
	return []string{
		fmt.Sprintf("window: %s", window),
		fmt.Sprintf("engine: %s (lanes and reservation records for this engine; run directories and port-block claims are the host's)", engine),
	}
}

// digestOf is the SHA-256 of the plan lines in the order printed.
func digestOf(lines []string) string {
	sum := sha256.New()
	for _, line := range lines {
		sum.Write([]byte(line))
		sum.Write([]byte("\n"))
	}
	return hex.EncodeToString(sum.Sum(nil))
}

// Print writes the plan, with the direction appended to every line when there is
// one, and the digest last. A refused apply prints its plan too: the operator reads
// the line that changed instead of a digest they cannot invert.
func (result *PruneResult) Print(out io.Writer) {
	for _, line := range result.printedLines() {
		if result.Direction != "" {
			fmt.Fprintf(out, "%s direction=%s\n", line, result.Direction) //nolint:errcheck // the plan is the command's own output
			continue
		}
		fmt.Fprintln(out, line) //nolint:errcheck // the plan is the command's own output
	}
	label := "plan digest"
	applied := result.Applied && result.Refusal == ""
	if applied {
		label = "applied plan digest"
	}
	fmt.Fprintf(out, "%s: %s\n", label, result.Digest) //nolint:errcheck // the plan is the command's own output
	if applied {
		fmt.Fprintf(out, "receipt: %s\n", result.ReceiptPath) //nolint:errcheck // the plan is the command's own output
	}
}

// printedLines is what Print writes per line: the commentary when the plan carries it,
// and the hashed lines alone for a result built without it.
func (result *PruneResult) printedLines() []string {
	if len(result.Printed) > 0 {
		return result.Printed
	}
	return result.Lines
}

// PruneDirection is one operator direction: a record, and the plan digest that
// record carries.
type PruneDirection struct {
	Record string
	Digest string
}

// parsePruneDirection enforces the gate: an apply needs a direction, the record must
// be readable, and its text must carry the digest.
func parsePruneDirection(request *PruneRequest) (*PruneDirection, error) {
	raw := strings.TrimSpace(request.Direction)
	if raw == "" {
		if request.Apply {
			return nil, refuse("--apply needs --direction <record>#<plan digest>: run the prune as a dry run, read its plan, and name the record that carries its digest")
		}
		return nil, nil
	}
	record, digest, found := strings.Cut(raw, pruneDirectionDigest)
	if !found || strings.TrimSpace(record) == "" || strings.TrimSpace(digest) == "" {
		return nil, refuse("--direction %q is not <record>#<plan digest>", raw)
	}
	record = strings.TrimSpace(record)
	digest = strings.TrimSpace(digest)
	body, err := os.ReadFile(record) //nolint:gosec // a record the operator names, read where the runner runs
	if err != nil {
		return nil, refuse("the direction's record %s cannot be read: %v", record, err)
	}
	if !strings.Contains(string(body), digest) {
		return nil, refuse("the direction's record %s does not carry the plan digest %s", record, digest)
	}
	return &PruneDirection{Record: record, Digest: digest}, nil
}

// refuseInsideAnOwnerEnvironment refuses a prune run from inside a lane's, a run's
// or an adopting harness row's environment.
//
// It knows them by the markers the runner and a harness set: the run's own marker
// in every process it starts, the lane marker a harness sets for the rows inside one
// lane, and the harness marker a harness sets for every row it runs. A lane started
// before this version and a harness that has not adopted the contract set none, and
// no local tool can see a marker that was never set: for those, the direction gate
// is the control.
func refuseInsideAnOwnerEnvironment() error {
	for _, name := range []string{RunMarkerEnv, LaneMarkerEnv, HarnessMarkerEnv} {
		if marker := strings.TrimSpace(os.Getenv(name)); marker != "" {
			return refuse("the prune is refused here: %s is set to %q, so this process is inside a run, a lane or a harness row, and only an operator runs the prune", name, marker)
		}
	}
	return nil
}

// removeBookItem removes one item through the runner's ownership proof, scoped to
// that item.
//
// A directory goes through `removeOwnedDirectory`, which is the docs/162 proof with
// the item itself as the owned root: it refuses a protected path, a symlink and a
// checkout, here or anywhere beneath, and empties the item entry by entry before
// removing it without recursion. `removeOwnedTree` cannot be used directly here
// because it requires a strict descendant, so its root would have to be the item's
// parent - which would make one item's proof read every sibling in the book. A
// record is removed without recursion.
func removeBookItem(item *BookItem) error {
	info, err := os.Lstat(item.Path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			item.Proof = "already gone"
			return nil
		}
		return err
	}
	if info.IsDir() {
		// A lane directory holds its record beside everything else it owns, and the
		// record is what says the lane exists. Prune removes a dead lane's directory
		// the same way `lane down` does: the record goes last, so a reader never sees
		// a lane that is gone while its tree is still being emptied.
		if _, recordErr := os.Lstat(filepath.Join(item.Path, laneRecordFileName)); recordErr == nil {
			if err := removeOwnedDirectoryKeeping(item.Path, laneRecordFileName); err != nil {
				return err
			}
			item.Proof = "removeOwnedDirectory: " + item.Path
			return nil
		}
		if err := removeOwnedDirectory(item.Path); err != nil {
			return err
		}
		item.Proof = "removeOwnedDirectory: " + item.Path
		return nil
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return errors.New("the item is a link; a link is never removed")
	}
	if err := os.Remove(item.Path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	item.Proof = "os.Remove (not recursive): " + item.Path
	return nil
}

// PruneCaller is the caller the runner observed, so the actor classes can be told
// apart after the fact.
type PruneCaller struct {
	PID       int    `json:"pid"`
	ParentPID int    `json:"parent_pid"`
	User      string `json:"user"`
	Terminal  bool   `json:"terminal"`
	BootTime  string `json:"boot_time"`
}

// observeCaller records who ran the prune.
func observeCaller() PruneCaller {
	caller := PruneCaller{PID: os.Getpid(), ParentPID: os.Getppid(), User: "unknown", BootTime: pruneBootTimeFallback}
	if current, err := user.Current(); err == nil && strings.TrimSpace(current.Username) != "" {
		caller.User = current.Username
	} else if name := strings.TrimSpace(os.Getenv("USER")); name != "" {
		caller.User = name
	}
	if info, err := os.Stdin.Stat(); err == nil && info.Mode()&os.ModeCharDevice != 0 {
		caller.Terminal = true
	}
	if boot, err := bootTime(); err == nil {
		caller.BootTime = boot
	}
	return caller
}

// bootTime reads the instant the host booted, at the resolution the host reports it.
func bootTime() (string, error) {
	switch runtime.GOOS {
	case "darwin":
		ctx, cancel := context.WithTimeout(context.Background(), pruneCommandTimeout)
		defer cancel()
		out, err := exec.CommandContext(ctx, "sysctl", "-n", "kern.boottime").Output() //nolint:gosec // a fixed command with fixed arguments
		if err != nil {
			return "", err
		}
		// `{ sec = 1700000000, usec = 0 } Tue Nov  7 ...`
		text := string(out)
		start := strings.Index(text, "sec = ")
		if start < 0 {
			return "", fmt.Errorf("unexpected kern.boottime %q", text)
		}
		rest := text[start+len("sec = "):]
		end := strings.IndexAny(rest, ",}")
		if end < 0 {
			return "", fmt.Errorf("unexpected kern.boottime %q", text)
		}
		seconds, err := strconv.ParseInt(strings.TrimSpace(rest[:end]), 10, 64)
		if err != nil {
			return "", err
		}
		return time.Unix(seconds, 0).UTC().Format(laneInstantLayout), nil
	default:
		body, err := os.ReadFile("/proc/stat") //nolint:gosec // the kernel's own summary
		if err != nil {
			return "", err
		}
		for _, line := range strings.Split(string(body), "\n") {
			if !strings.HasPrefix(line, "btime ") {
				continue
			}
			seconds, err := strconv.ParseInt(strings.TrimSpace(strings.TrimPrefix(line, "btime ")), 10, 64)
			if err != nil {
				return "", err
			}
			return time.Unix(seconds, 0).UTC().Format(laneInstantLayout), nil
		}
		return "", errors.New("/proc/stat carries no btime")
	}
}

// PruneReceipt is one prune's receipt, written for a dry run and for an apply.
type PruneReceipt struct {
	Version    string                 `json:"version"`
	Kind       string                 `json:"kind"`
	CreatedAt  string                 `json:"created_at"`
	Applied    bool                   `json:"applied"`
	PlanDigest string                 `json:"plan_digest"`
	Direction  *PruneReceiptDirection `json:"direction,omitempty"`
	Window     string                 `json:"window"`
	Engine     string                 `json:"engine"`
	LanesRoot  string                 `json:"lanes_root"`
	CacheRoot  string                 `json:"cache_root"`
	Items      []*BookItem            `json:"items"`
	Removals   []PruneRemoval         `json:"removals"`
	Caller     PruneCaller            `json:"caller"`
	Note       string                 `json:"note,omitempty"`
}

// PruneReceiptDirection is the direction a receipt records.
type PruneReceiptDirection struct {
	Record string `json:"record"`
	Digest string `json:"digest"`
}

// PruneRemoval is one removal and the proof it passed.
type PruneRemoval struct {
	Identity string        `json:"identity"`
	Class    BookItemClass `json:"class"`
	Proof    string        `json:"proof"`
	At       string        `json:"at"`
}

// createReceiptFile creates one receipt's file.
//
// One receipt per prune, even when two prunes of one book finish in the same second:
// the name is the instant and the plan digest, and a second one of those takes the
// next free suffix rather than overwriting the first. The prune never removes a
// receipt, so nothing else ever frees a name.
func createReceiptFile(dir string, now time.Time, digest string) (string, *os.File, error) {
	base := fmt.Sprintf("%s-%s", now.UTC().Format("20060102T150405Z"), digest[:pruneDigestPrefixLen])
	for attempt := 1; attempt <= 100; attempt++ {
		name := base + ".json"
		if attempt > 1 {
			name = fmt.Sprintf("%s-%d.json", base, attempt)
		}
		path := filepath.Join(dir, name)
		file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600) //nolint:gosec // a path this package built under its own cache root
		if err == nil {
			return path, file, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return "", nil, fmt.Errorf("create the receipt %s: %w", path, err)
		}
	}
	return "", nil, fmt.Errorf("create a receipt for the plan under %s: every name it tried is taken", dir)
}

// writePruneReceipt writes the receipt under `<cache root>/prune-receipts/`. It is
// written for every prune, dry or applied, and the prune never removes one.
func writePruneReceipt(result *PruneResult, request *PruneRequest, direction *PruneDirection) (string, error) {
	dir := filepath.Join(result.CacheRoot, pruneReceiptsDirName)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return "", fmt.Errorf("create the receipt directory %s: %w", dir, err)
	}
	now := request.Now
	if now.IsZero() {
		now = time.Now().UTC()
	}
	receipt := &PruneReceipt{
		Version:    LaneRecordVersion,
		Kind:       PruneReceiptKind,
		CreatedAt:  now.UTC().Format(laneInstantLayout),
		Applied:    result.Applied,
		PlanDigest: result.Digest,
		Window:     result.Window.String(),
		Engine:     result.Engine,
		LanesRoot:  result.LanesRoot,
		CacheRoot:  result.CacheRoot,
		Items:      result.Items,
		Caller:     observeCaller(),
	}
	if direction != nil {
		receipt.Direction = &PruneReceiptDirection{Record: direction.Record, Digest: direction.Digest}
	}
	for _, item := range result.Items {
		if item.Action != PruneRemoved {
			continue
		}
		receipt.Removals = append(receipt.Removals, PruneRemoval{
			Identity: item.Identity,
			Class:    item.Class,
			Proof:    item.Proof,
			At:       now.UTC().Format(laneInstantLayout),
		})
	}
	switch {
	case result.Refusal != "":
		receipt.Note = "refused: " + result.Refusal
	case !result.Applied:
		receipt.Note = "a dry run: the plan was printed and nothing was removed"
	}
	encoded, err := json.MarshalIndent(receipt, "", "  ")
	if err != nil {
		return "", fmt.Errorf("encode the receipt: %w", err)
	}
	path, file, err := createReceiptFile(dir, now, result.Digest)
	if err != nil {
		return "", err
	}
	if _, err := file.Write(encoded); err != nil {
		_ = file.Close() //nolint:errcheck // the write already failed
		return "", fmt.Errorf("write the receipt %s: %w", path, err)
	}
	if err := file.Close(); err != nil {
		return "", fmt.Errorf("close the receipt %s: %w", path, err)
	}
	return path, nil
}
