package localrunner

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// A run directory's owner record, and the environment markers the prune reads.
//
// L9 makes one statement about every item of the local runner's book: it carries
// its owner record from the moment it exists, so that nothing the runner creates
// is ever unknown to the prune. Three of the four classes already did, because
// each names the lane that holds it and the lane's record carries `owner` and
// `created_at`:
//
//   - a lane, at `<lanes>/<lane>/lane.json` (LaneRecord.Owner, LaneRecord.CreatedAt);
//   - a port-block claim, at `<lanes>/.claims/<first>-<last>`, whose content names
//     the lane whose record is the claim's owner record;
//   - a reservation record, at `<cache>/arbiter/<engine>/<lane>.json`
//     (Reservation.Owner, Reservation.CreatedAt).
//
// A run directory did not. `NewRunner` created `<scratch>/runs/<app>-<run>` and
// nothing wrote down whose it was, so a run that died without tearing itself down
// - a killed process, a harness that crashed - left a directory no reader could
// attribute. This file is that record: written once, when the directory is
// created, and never rewritten.
//
// Nothing here is a new record kind of the contract: `owner.json` lives inside the
// run's own scratch directory, beside the work tree, and the contract's
// `schema.json` describes the registry's records, not a run's private scratch. The
// claim file is likewise the runner's own shape.
const (
	// runOwnerFileName is the owner record's name inside the run's own directory.
	// The directory holds the work tree (`work`) and this one file, so the
	// teardown's last step - remove the directory without recursion - still fails
	// when anything else is beside them, and that failure is reported.
	runOwnerFileName = "owner.json"

	// RunOwnerKind is the record's kind.
	RunOwnerKind = "run_owner"

	// RunMarkerEnv is the variable a run sets in the environment of every process
	// it starts, carrying the marker of its own owner record, so that anything
	// descended from a run can tell the prune it is inside one.
	RunMarkerEnv = "APPTHEORY_LOCAL_RUN_MARKER"

	// LaneMarkerEnv is the variable a harness sets for the rows it runs inside one
	// lane. The lane's own marker is what its containers and networks carry
	// (labelLane); this is the shape the prune can read from a process's
	// environment.
	LaneMarkerEnv = "APPTHEORY_LOCAL_LANE_MARKER"

	// HarnessMarkerEnv is the variable a harness sets in the environment of every
	// row it runs (L9's last sentence). The prune refuses inside a row, and the
	// census reports what a harness carrying that marker has left in the book.
	HarnessMarkerEnv = "APPTHEORY_LOCAL_HARNESS_MARKER"

	// runMarkerPattern is how many random bytes a run marker carries.
	runMarkerPattern = 8
)

// RunOwnerRecord is one run directory's owner record.
//
// Owner is the same shape every other record carries: the process, the instant
// the operating system reports it started, and a marker unique to this run. The
// marker is what makes a removal provable - the record is removed by its own run,
// and reported by any other.
type RunOwnerRecord struct {
	Version   string    `json:"version"`
	Kind      string    `json:"kind"`
	RunID     string    `json:"run_id"`
	Root      string    `json:"root"`
	Owner     LaneOwner `json:"owner"`
	CreatedAt string    `json:"created_at"`
	// Harness is the harness marker that was in the environment when the
	// directory was created, empty when there was none. It is how a harness's
	// census names what that harness left behind: a run's directory name is a
	// hash and cannot carry the marker, and this private record can.
	Harness string `json:"harness,omitempty"`
}

// JSON renders the record.
func (record *RunOwnerRecord) JSON() ([]byte, error) {
	return json.MarshalIndent(record, "", "  ")
}

// runMarker mints one run's ownership marker.
func runMarker(runID string) (string, error) {
	raw := make([]byte, runMarkerPattern)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("mint the run marker: %w", err)
	}
	return "run:" + runID + ":" + hex.EncodeToString(raw), nil
}

// runOwnerPath is where one run's owner record lives.
func runOwnerPath(directory string) string {
	return filepath.Join(directory, runOwnerFileName)
}

// writeRunOwner writes this run's owner record, once, into the directory it owns.
//
// The create is exclusive: a directory that already carries a record is not one
// this run made, and is reported instead of overwritten. The creation instant is
// written once here and never rewritten, because it is what the prune's window is
// counted from.
func (r *Runner) writeRunOwner() error {
	startedAt, err := processStartInstant(os.Getpid())
	if err != nil {
		return fmt.Errorf("record the run's owner: %w", err)
	}
	record := &RunOwnerRecord{
		Version:   LaneRecordVersion,
		Kind:      RunOwnerKind,
		RunID:     r.appHash + "-" + r.runID,
		Root:      r.scratchRoot,
		Owner:     LaneOwner{PID: os.Getpid(), StartedAt: startedAt, Marker: r.marker},
		CreatedAt: r.clock.Now().UTC().Format(laneInstantLayout),
		Harness:   strings.TrimSpace(os.Getenv(HarnessMarkerEnv)),
	}
	encoded, err := record.JSON()
	if err != nil {
		return fmt.Errorf("encode the run's owner record: %w", err)
	}
	path := runOwnerPath(r.scratchRoot)
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600) //nolint:gosec // a path this package built under the run's own directory
	if err != nil {
		return fmt.Errorf("create the run's owner record %s: %w", path, err)
	}
	if _, err := file.Write(encoded); err != nil {
		_ = file.Close() //nolint:errcheck // the write already failed
		return fmt.Errorf("write the run's owner record %s: %w", path, err)
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("close the run's owner record %s: %w", path, err)
	}
	return nil
}

// ReadRunOwner reads one run directory's owner record.
//
// A missing record, an unreadable file and a record of another kind are all
// errors: the caller's question is always "what does this record say", and the
// answer "nothing" is one the census reports as unknown and the prune never
// removes.
func ReadRunOwner(directory string) (*RunOwnerRecord, error) {
	path := runOwnerPath(directory)
	encoded, err := os.ReadFile(path) //nolint:gosec // a path this package built under its own cache root
	if err != nil {
		return nil, fmt.Errorf("read the run owner record %s: %w", path, err)
	}
	record := &RunOwnerRecord{}
	if err := json.Unmarshal(encoded, record); err != nil {
		return nil, fmt.Errorf("decode the run owner record %s: %w", path, err)
	}
	if record.Kind != RunOwnerKind {
		return nil, fmt.Errorf("the record at %s is kind %q, not %q", path, record.Kind, RunOwnerKind)
	}
	if record.Owner.PID <= 0 || strings.TrimSpace(record.Owner.Marker) == "" {
		return nil, fmt.Errorf("the record at %s carries no owner", path)
	}
	return record, nil
}

// errForeignRunOwner is what a run reports when the record in its own directory is
// not the record it wrote.
var errForeignRunOwner = errors.New("the record in the run's directory was not written by this run")

// removeOwnRunOwner removes this run's own owner record, and only that one.
//
// It is the step before the directory itself is removed without recursion. A
// record whose marker is another run's is left exactly where it is and reported:
// a run never sweeps a record it did not write, which is the same rule its work
// tree already follows.
func removeOwnRunOwner(directory, marker string) error {
	path := runOwnerPath(directory)
	record, err := ReadRunOwner(directory)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		// An unreadable record is reported, never removed: it is not provably this
		// run's.
		return err
	}
	if record.Owner.Marker != marker {
		return fmt.Errorf("%w: %s carries marker %q", errForeignRunOwner, path, record.Owner.Marker)
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove the run's owner record %s: %w", path, err)
	}
	return nil
}

// markerEnvironment is the environment a run's children inherit, so that a process
// descended from a run carries its marker.
func (r *Runner) markerEnvironment() map[string]string {
	env := map[string]string{RunMarkerEnv: r.marker}
	if harness := strings.TrimSpace(os.Getenv(HarnessMarkerEnv)); harness != "" {
		env[HarnessMarkerEnv] = harness
	}
	return env
}
