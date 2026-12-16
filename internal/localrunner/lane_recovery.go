package localrunner

// A start in a lane recovers its own lane's leftovers.
//
// A stop cannot always finish: `SIGKILL` cannot be trapped, a harness that owns a
// session can escalate from a shutdown to a terminate to a kill, and a container
// whose runtime has already lost the Runtime API keeps its network endpoint whether
// it is running or exited. What is left behind is not a name a caller can guess: it
// is the set of objects carrying one lane's marker, and a record is what says
// whether anyone still owns them.
//
// So the recovery is the lane's own, and it runs before this run creates anything:
//
//   - it enumerates the containers and networks carrying this lane's marker, by
//     label, which is the only selector that finds an object in every state;
//   - it reads the owner of the run each container names - `<scratch>/runs/<app>-<run>
//     /owner.json`, the record a killed run leaves and a finished one removes - and,
//     when the whole lane's record names an owner that is gone, that owner too;
//   - it removes by identifier, containers before networks, only what is provably
//     dead: a live owner's objects are removed by nobody, and the lane is in use;
//   - when an object cannot be told apart - it carries the marker and no readable
//     record names an owner - it refuses, naming exactly what holds the network and
//     the one command that clears it.
//
// Nothing here selects by name. A name is what a restart collides on; an identifier
// is what a teardown removes.

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// laneRecoveryRemovals is what one recovery removed, for the run's own log.
type laneRecoveryRemovals struct {
	Containers []string
	Networks   []string
}

// laneLeftovers is what one lane holds before a start: the containers and networks
// carrying its marker, and what the records say about each one's owner.
type laneLeftovers struct {
	// dead are the objects this start removes: their owner is provably gone.
	dead []RunObject
	// live are the objects a live owner still holds; they are left alone.
	live []RunObject
	// unattributable are the objects no readable record names an owner for.
	unattributable []RunObject
	// networks are the networks carrying the marker, removed after the containers.
	networks []RunObject
}

// recoverLaneLeftovers removes what this run's lane left behind when the owner of
// what it found is dead, and refuses when it cannot tell whose the leftovers are.
//
// A run outside a lane has no marker to select by and does nothing here: its own
// teardown and `down` are its whole story.
func (r *Runner) recoverLaneLeftovers(ctx context.Context) error {
	marker := strings.TrimSpace(r.options.LaneMarker)
	if marker == "" {
		return nil
	}
	containers, networks, listErr := r.listLaneLeftovers(ctx, marker)
	if listErr != nil {
		return listErr
	}
	if len(containers) == 0 && len(networks) == 0 {
		return nil
	}
	leftovers, classifyErr := r.classifyLaneLeftovers(containers, networks)
	if classifyErr != nil {
		return classifyErr
	}
	if len(leftovers.unattributable) > 0 {
		// Nothing names an owner, so nothing here can be told apart. The refusal costs
		// one start; guessing costs a live lane its network.
		return refuse("lane %s holds %s and no readable record names their owner: it removed nothing; clear them with `apptheory-local lane down --lane-id %s`",
			r.options.Lane, laneObjectIdentities(leftovers.unattributable, leftovers.networks), r.options.Lane)
	}
	if len(leftovers.dead) == 0 {
		r.logf("lane %s: %d container(s) carry its marker and a live owner holds them; they were left alone",
			r.options.Lane, len(leftovers.live))
		return nil
	}
	removed, removeErr := r.removeLaneLeftovers(ctx, leftovers)
	if len(removed.Containers) > 0 {
		r.logf("lane %s: recovered what a dead owner left behind: %d container(s) %s",
			r.options.Lane, len(removed.Containers), joinNames(removed.Containers))
	}
	if removeErr != nil {
		return fmt.Errorf("lane %s: recover the objects a dead owner left behind: %w", r.options.Lane, removeErr)
	}
	remaining, networkErr := r.removeLaneLeftoverNetworks(ctx, marker, leftovers, removed)
	if networkErr != nil {
		return networkErr
	}
	if len(remaining) > 0 {
		return refuse("lane %s: %d object(s) carrying its marker survived the recovery: %s; clear them with `apptheory-local lane down --lane-id %s`",
			r.options.Lane, len(remaining), strings.Join(remaining, ", "), r.options.Lane)
	}
	return nil
}

// listLaneLeftovers lists the containers and networks carrying one lane's marker.
func (r *Runner) listLaneLeftovers(ctx context.Context, marker string) ([]RunObject, []RunObject, error) {
	listCtx, cancel := context.WithTimeout(ctx, cleanupStepTimeout)
	defer cancel()
	containers, err := r.docker.ListRunContainers(listCtx, labelLane+"="+marker)
	if err != nil {
		return nil, nil, fmt.Errorf("lane %s: list the containers carrying its marker: %w", r.options.Lane, err)
	}
	networkCtx, cancelNetworks := context.WithTimeout(ctx, cleanupStepTimeout)
	defer cancelNetworks()
	networks, err := r.docker.ListRunNetworks(networkCtx, labelLane+"="+marker)
	if err != nil {
		return nil, nil, fmt.Errorf("lane %s: list the networks carrying its marker: %w", r.options.Lane, err)
	}
	return containers, networks, nil
}

// classifyLaneLeftovers decides, for each object carrying the marker, whether its
// owner is dead, alive, or named by no record this run can read.
//
// A container names the run that created it, and that run's own record is what says
// whether the process that made it is still there. A lane whose record names a dead
// owner is dead whole: everything carrying its marker is that owner's.
func (r *Runner) classifyLaneLeftovers(containers, networks []RunObject) (laneLeftovers, error) {
	leftovers := laneLeftovers{networks: networks}
	deadOwners := r.deadLaneRunOwners()
	laneDead, _ := r.laneOwnerIsDead()
	for _, container := range containers {
		run := strings.TrimSpace(container.Run)
		switch {
		case laneDead:
			// The lane's own record names an owner that is gone, so nothing carrying its
			// marker has a live owner.
			leftovers.dead = append(leftovers.dead, container)
		case run == "":
			// A container of a lane with no run label belongs to no run this start can
			// test, so it is not this start's to remove.
			leftovers.unattributable = append(leftovers.unattributable, container)
		case deadOwners[run]:
			leftovers.dead = append(leftovers.dead, container)
		default:
			leftovers.live = append(leftovers.live, container)
		}
	}
	return leftovers, nil
}

// laneOwnerIsDead reports whether the lane's own record names an owner that is
// gone, and the reason its owner state says so.
func (r *Runner) laneOwnerIsDead() (bool, string) {
	root, err := laneRootOr(r.options.LaneRoot)
	if err != nil {
		return false, ""
	}
	lane, err := LoadLane(root, r.options.Lane)
	if err != nil {
		return false, ""
	}
	state, _, reason := classifyOwner(&lane.Owner, processExists)
	return state == BookStateDead, reason
}

// deadLaneRunOwners names the runs whose own record, in this run's scratch root,
// carries a dead owner: the runs a killed session left behind.
//
// The record is the run's own `<scratch>/runs/<app>-<run>/owner.json`, written once
// when the run's directory was created and removed by a run that tore itself down.
// A record whose owner answers is a live run, and its objects are left alone.
func (r *Runner) deadLaneRunOwners() map[string]bool {
	dead := map[string]bool{}
	base := filepath.Join(r.options.ScratchDir, "runs")
	entries, err := os.ReadDir(base)
	if err != nil {
		return dead
	}
	prefix := r.appHash + "-"
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || !strings.HasPrefix(name, prefix) {
			continue
		}
		runID := strings.TrimPrefix(name, prefix)
		if runID == "" || runID == r.runID {
			continue
		}
		record, readErr := ReadRunOwner(filepath.Join(base, name))
		if readErr != nil {
			continue
		}
		if record.RunID != name {
			continue
		}
		if state, _, _ := classifyOwner(&record.Owner, processExists); state == BookStateDead {
			dead[runID] = true
		}
	}
	return dead
}

// removeLaneLeftovers removes the dead owners' containers by identifier, in any
// state, before anything touches the network.
func (r *Runner) removeLaneLeftovers(ctx context.Context, leftovers laneLeftovers) (laneRecoveryRemovals, error) {
	removed := laneRecoveryRemovals{}
	for _, container := range leftovers.dead {
		if strings.TrimSpace(container.ID) == "" {
			continue
		}
		removeCtx, cancel := context.WithTimeout(ctx, cleanupStepTimeout)
		err := r.docker.RemoveContainerByID(removeCtx, container.ID)
		cancel()
		if err != nil {
			return removed, err
		}
		removed.Containers = append(removed.Containers, container.ID)
	}
	return removed, nil
}

// removeLaneLeftoverNetworks removes the lane's networks by identifier once no
// container carrying the marker remains, and names what still holds one otherwise.
//
// The gate is a listing, not an assumption: a network is the object a container
// holds, and removing it while a live owner's container is attached would take a
// lane that is in use.
func (r *Runner) removeLaneLeftoverNetworks(ctx context.Context, marker string, leftovers laneLeftovers, removed laneRecoveryRemovals) ([]string, error) {
	remaining, err := r.listLaneLeftoverContainers(ctx, marker)
	if err != nil {
		return nil, err
	}
	if len(remaining) > 0 {
		if len(leftovers.networks) > 0 {
			r.logf("lane %s: %d network(s) carrying its marker were left in place: %d container(s) still hold them: %s",
				r.options.Lane, len(leftovers.networks), len(remaining), joinNames(remaining))
		}
		return remaining, nil
	}
	for _, network := range leftovers.networks {
		if strings.TrimSpace(network.ID) == "" {
			continue
		}
		removeCtx, cancel := context.WithTimeout(ctx, cleanupStepTimeout)
		err := r.docker.RemoveNetworkByID(removeCtx, network.ID)
		cancel()
		if err != nil {
			return nil, fmt.Errorf("lane %s: remove network %s: %w", r.options.Lane, network.ID, err)
		}
		removed.Networks = append(removed.Networks, network.ID)
	}
	if len(removed.Networks) > 0 {
		r.logf("lane %s: recovered %d network(s) %s its dead owner left", r.options.Lane, len(removed.Networks), joinNames(removed.Networks))
	}
	return nil, nil
}

// listLaneLeftoverContainers lists, by identifier, the containers still carrying one
// lane's marker.
func (r *Runner) listLaneLeftoverContainers(ctx context.Context, marker string) ([]string, error) {
	listCtx, cancel := context.WithTimeout(ctx, cleanupStepTimeout)
	defer cancel()
	listed, err := r.docker.ListRunContainers(listCtx, labelLane+"="+marker)
	if err != nil {
		return nil, fmt.Errorf("lane %s: list what the recovery left: %w", r.options.Lane, err)
	}
	return laneObjectIDs(listed), nil
}

// laneObjectIdentities names a set of objects with what each one carries, so a
// refusal a reader acts on says which run each object belongs to rather than only
// that something is there.
func laneObjectIdentities(containers, networks []RunObject) string {
	parts := make([]string, 0, len(containers)+len(networks))
	for _, container := range containers {
		parts = append(parts, fmt.Sprintf("container %s run=%s", container.ID, emptyAsNone(container.Run)))
	}
	for _, network := range networks {
		parts = append(parts, fmt.Sprintf("network %s run=%s", network.ID, emptyAsNone(network.Run)))
	}
	sort.Strings(parts)
	return strings.Join(parts, ", ")
}

// laneObjectIDs lists the identifiers of a set of objects, sorted, for a report.
func laneObjectIDs(objects []RunObject) []string {
	ids := make([]string, 0, len(objects))
	for _, object := range objects {
		if id := strings.TrimSpace(object.ID); id != "" {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	return ids
}

// emptyAsNone renders an empty label value as "-", so a report never reads as a
// missing field.
func emptyAsNone(value string) string {
	if trimmed := strings.TrimSpace(value); trimmed != "" {
		return trimmed
	}
	return "-"
}
