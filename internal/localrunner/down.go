package localrunner

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// `down` removes what one run started.
//
// The teardown of a killed run is the one verb that acts on objects the caller did
// not create in this process: the run's own cleanup is gone with the run, and
// something has to remove what it left. Before lanes there was one run of an
// application per host, so selecting by the application's label selected that run,
// and `down` removed every copy of the application on the engine - which was right
// while "every copy" could only be the one run.
//
// Lanes end that. Two lanes can hold two runs of the same application on one engine,
// and a verb that selects by the application removes the other lane's copy: six
// containers and their network, while its peers keep standing (the observation a
// two-lane harness recorded against contract `local-harness-lane` v0.2 rule L1, "a
// lane owns every namespace two lanes could otherwise share", applied to
// teardown). So the selection is the run's own identity:
//
//   - the run label every object the run created carries (`apptheory.local.run`),
//     and, when the run is in a lane, the lane's marker as well
//     (`apptheory.local.lane`), so a lane's teardown can only ever reach its own
//     copy;
//   - the run a caller names by its lane selection (`--lane`), which is how a
//     harness identifies every other verb it runs; or
//   - the run a leftover run record in the data directory attributes to a dead
//     owner, which is exactly what a killed run leaves behind.
//
// A caller that names none of those - no lane, no run record - is a caller that
// knows nothing of lanes, and it acts only where that caller's world still holds:
// when the engine holds exactly one run of the application and that run carries no
// lane. When the engine holds more than one, or the one run it holds belongs to a
// lane, the verb refuses by name, lists the runs and lanes it sees, and removes
// nothing: an operator reads the refusal and names the lane, or the sweep.
//
// The sweep is the only app-wide verb, it is explicit (`--all-runs`), and it is
// gated on the list: it prints every run of the application across runs and lanes
// with a digest, and removes nothing until the caller passes `--direction
// <record>#<digest>` naming a record that carries that digest and a list that still
// hashes to it - the shape the prune already uses for the same reason.

// DownRun is one run of an application, as the engine reports it: the run label its
// objects carry, the lane marker they carry (empty outside a lane), and what it left
// behind.
type DownRun struct {
	Run        string   `json:"run"`
	Lane       string   `json:"lane,omitempty"`
	Containers []string `json:"containers"`
	Networks   []string `json:"networks"`
	Images     []string `json:"images"`
}

// downRuns lists every run of this application the engine holds, ordered by run
// label so two invocations read the same list.
//
// Containers and networks are the two classes that answer which runs exist: an
// image's labels are readable only through a filter, and an engine that holds an
// image of a run holds the run's containers or its network too unless both were
// removed by hand, which is not a state this verb has to invent a run for.
func (r *Runner) downRuns(ctx context.Context) ([]*DownRun, error) {
	containers, err := r.docker.ListRunContainers(ctx, labelApp+"="+r.appHash)
	if err != nil {
		return nil, err
	}
	networks, err := r.docker.ListRunNetworks(ctx, labelApp+"="+r.appHash)
	if err != nil {
		return nil, err
	}
	byRun := map[string]*DownRun{}
	object := func(class string, entry RunObject) (*DownRun, error) {
		runID := strings.TrimSpace(entry.Run)
		if runID == "" {
			return nil, refuse("a %s of this application carries the application's label %s=%s and no run label, so it belongs to no one run and this verb removes what a run started: it removed nothing (%s)",
				class, labelApp, r.appHash, entry.ID)
		}
		lane := strings.TrimSpace(entry.Lane)
		run, ok := byRun[runID]
		if !ok {
			run = &DownRun{Run: runID, Lane: lane}
			byRun[runID] = run
		}
		if run.Lane != lane {
			return nil, refuse("run %s carries the lane marker %q on one object and %q on another (%s), so this verb cannot tell which lane it belongs to: it removed nothing",
				runID, run.Lane, lane, entry.ID)
		}
		return run, nil
	}
	for _, entry := range containers {
		run, objectErr := object("container", entry)
		if objectErr != nil {
			return nil, objectErr
		}
		run.Containers = append(run.Containers, entry.ID)
	}
	for _, entry := range networks {
		run, objectErr := object("network", entry)
		if objectErr != nil {
			return nil, objectErr
		}
		run.Networks = append(run.Networks, entry.ID)
	}
	runs := make([]*DownRun, 0, len(byRun))
	for _, run := range byRun {
		sort.Strings(run.Containers)
		sort.Strings(run.Networks)
		runs = append(runs, run)
	}
	sort.Slice(runs, func(i, j int) bool { return runs[i].Run < runs[j].Run })
	return runs, nil
}

// Down removes what one run of this application started, and removes nothing when it
// cannot identify that run.
//
// It returns how many containers, networks and images it removed. A caller that
// identifies no run, on an engine that holds more than one run of the application (or
// one run that belongs to a lane), is refused by name and nothing is removed.
func (r *Runner) Down(ctx context.Context) (int, error) {
	if err := r.docker.Available(ctx); err != nil {
		return 0, err
	}
	runs, err := r.downRuns(ctx)
	if err != nil {
		return 0, err
	}
	selection, err := r.downSelection(runs)
	if err != nil {
		return 0, err
	}
	if selection == nil {
		r.downReportNothing(runs)
		return r.removeSharedNetwork(ctx), nil
	}
	removed, err := r.removeRunObjects(ctx, selection)
	if err != nil {
		return removed, err
	}
	r.downReportOthers(runs, selection)
	return removed + r.removeSharedNetwork(ctx), nil
}

// downSelection answers which run this invocation removes, or nil when it removes
// none, or a refusal naming what it saw.
func (r *Runner) downSelection(runs []*DownRun) (*DownRun, error) {
	if len(runs) == 0 {
		return nil, nil
	}
	if lane := strings.TrimSpace(r.options.LaneMarker); lane != "" {
		mine := make([]*DownRun, 0, 1)
		for _, run := range runs {
			if run.Lane == lane {
				mine = append(mine, run)
			}
		}
		switch len(mine) {
		case 1:
			return mine[0], nil
		case 0:
			// This lane holds no run of the application; another lane's copy is not
			// this caller's to remove.
			return nil, nil
		default:
			return nil, refuse("lane %s holds %d runs of this application (%s), so the lane alone does not identify one: it removed nothing",
				r.options.Lane, len(mine), downRunList(mine))
		}
	}
	// No lane selection. A leftover run record in the data directory names the run a
	// killed invocation left, and only when its owner is dead: a live run's record is
	// not a leftover, and that run's own stop removes its objects.
	if run := r.downRunOfRecord(runs); run != nil {
		return run, nil
	}
	if len(runs) == 1 {
		if runs[0].Lane == "" {
			return runs[0], nil
		}
		return nil, refuse("this application holds one run on the engine and it belongs to lane %s (%s); a run in a lane is removed by a caller that names the lane with --lane: it removed nothing",
			runs[0].Lane, downRunList(runs))
	}
	return nil, refuse("this application holds %d runs on the engine (%s), so this verb cannot tell which one the caller means: name the lane with --lane, or name every run with --all-runs; it removed nothing",
		len(runs), downRunList(runs))
}

// downRunOfRecord returns the run a leftover run record attributes to a dead owner,
// when exactly one run of the application answers to one.
//
// The record is the run's own `<scratch>/runs/<app>-<run>/owner.json`, written once
// when the run's directory was created. A killed run leaves it; a run that tore
// itself down removes it. So a record whose owner is dead is a run that did not
// finish, which is the run this verb exists for.
func (r *Runner) downRunOfRecord(runs []*DownRun) *DownRun {
	dead := map[string]bool{}
	for _, runID := range r.deadRunRecords() {
		dead[runID] = true
	}
	matches := make([]*DownRun, 0, 1)
	for _, run := range runs {
		if dead[run.Run] {
			matches = append(matches, run)
		}
	}
	if len(matches) == 1 {
		return matches[0]
	}
	return nil
}

// deadRunRecords names the runs of this application whose leftover run record in the
// data directory this invocation was given has a dead owner.
func (r *Runner) deadRunRecords() []string {
	base := filepath.Join(r.options.ScratchDir, "runs")
	entries, err := os.ReadDir(base)
	if err != nil {
		return nil
	}
	prefix := r.appHash + "-"
	found := make([]string, 0, 1)
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || !strings.HasPrefix(name, prefix) {
			continue
		}
		runID := strings.TrimPrefix(name, prefix)
		if runID == "" || runID == r.runID {
			// This invocation's own directory is one run it must never take for the
			// caller's: `down` creates a directory of its own like every command.
			continue
		}
		record, readErr := ReadRunOwner(filepath.Join(base, name))
		if readErr != nil {
			continue
		}
		if record.RunID != name {
			continue
		}
		if state, _, _ := classifyOwner(&record.Owner, processExists); state != BookStateDead {
			continue
		}
		found = append(found, runID)
	}
	sort.Strings(found)
	return found
}

// downLabels are the labels one run's objects carry: this application, the run
// itself, and - in a lane - the lane's marker as well.
func downLabels(appHash string, run *DownRun) []string {
	labels := []string{labelApp + "=" + appHash, labelRun + "=" + run.Run}
	if run.Lane != "" {
		labels = append(labels, labelLane+"="+run.Lane)
	}
	return labels
}

// removeRunObjects removes the containers, networks and images of one run, and only
// those: every class is listed again by the labels that identify the selection before
// it is removed, so a listing is what authorizes a removal.
func (r *Runner) removeRunObjects(ctx context.Context, run *DownRun) (int, error) {
	labels := downLabels(r.appHash, run)
	removed := 0
	containers, err := r.docker.ListContainersByLabels(ctx, labels)
	if err != nil {
		return removed, err
	}
	for _, container := range containers {
		if removeErr := r.docker.RemoveContainer(ctx, container); removeErr != nil {
			r.logf("down: container %s of run %s was not removed: %v", container, run.Run, removeErr)
			continue
		}
		removed++
	}
	networks, err := r.docker.ListNetworkIDsByLabels(ctx, labels)
	if err != nil {
		return removed, err
	}
	for _, network := range networks {
		if removeErr := r.docker.RemoveNetworkByID(ctx, network); removeErr != nil {
			r.logf("down: network %s of run %s was not removed: %v", network, run.Run, removeErr)
			continue
		}
		removed++
	}
	images, err := r.docker.ListImagesByLabels(ctx, labels)
	if err != nil {
		return removed, err
	}
	for _, image := range images {
		// An image another run still uses is not removed, and it is not counted: the
		// count is what `down` reports it removed, and a refusal is reported by name
		// instead (ADV-1420-10). The container and network loops above keep the same
		// rule.
		if removeErr := r.docker.RemoveImage(ctx, image); removeErr != nil {
			r.logf("down: image %s of run %s was not removed: %v", image, run.Run, removeErr)
			continue
		}
		removed++
	}
	return removed, nil
}

// removeSharedNetwork removes the shared network this invocation named, which belongs
// to no run: a run's own cleanup leaves it for its siblings, and this verb is the
// explicit last step.
func (r *Runner) removeSharedNetwork(ctx context.Context) int {
	if !r.sharedNetwork {
		return 0
	}
	removeCtx, cancel := context.WithTimeout(ctx, cleanupStepTimeout)
	defer cancel()
	if err := r.docker.RemoveNetwork(removeCtx, r.network); err != nil {
		r.logf("down: the shared network %s was not removed: %v", r.network, err)
	}
	return 0
}

// downReportNothing says what it left alone, so a caller reads why nothing happened
// instead of a silent zero.
func (r *Runner) downReportNothing(runs []*DownRun) {
	if len(runs) == 0 {
		return
	}
	if lane := strings.TrimSpace(r.options.LaneMarker); lane != "" {
		r.logf("down: lane %s holds no run of this application; left alone: %s", r.options.Lane, downRunList(runs))
	}
}

// downReportOthers names the runs of the application this invocation did not touch.
func (r *Runner) downReportOthers(runs []*DownRun, selection *DownRun) {
	others := make([]*DownRun, 0, len(runs))
	for _, run := range runs {
		if run.Run != selection.Run {
			others = append(others, run)
		}
	}
	if len(others) == 0 {
		return
	}
	r.logf("down: left other runs of this application alone: %s", downRunList(others))
}

// downRunList renders runs and their lanes for a refusal or a report.
func downRunList(runs []*DownRun) string {
	parts := make([]string, 0, len(runs))
	for _, run := range runs {
		if run.Lane == "" {
			parts = append(parts, fmt.Sprintf("run %s (no lane)", run.Run))
			continue
		}
		parts = append(parts, fmt.Sprintf("run %s (lane %s)", run.Run, run.Lane))
	}
	return strings.Join(parts, ", ")
}

// DownPlan is every run of this application the engine holds, as the app-wide sweep
// would remove them: one line per run, in a stable order, and the digest of exactly
// those lines.
//
// It is a listing and nothing else: building it removes nothing.
type DownPlan struct {
	App       string    `json:"app"`
	Runs      []DownRun `json:"runs"`
	Lines     []string  `json:"lines"`
	Digest    string    `json:"digest"`
	Direction string    `json:"direction,omitempty"`
}

// DownPlan lists every run of the application across runs and lanes.
func (r *Runner) DownPlan(ctx context.Context) (*DownPlan, error) {
	if err := r.docker.Available(ctx); err != nil {
		return nil, err
	}
	runs, err := r.downRuns(ctx)
	if err != nil {
		return nil, err
	}
	plan := &DownPlan{App: r.appHash, Runs: make([]DownRun, 0, len(runs))}
	for _, run := range runs {
		images, imageErr := r.docker.ListImagesByLabels(ctx, downLabels(r.appHash, run))
		if imageErr != nil {
			return nil, imageErr
		}
		plan.Runs = append(plan.Runs, DownRun{
			Run:        run.Run,
			Lane:       run.Lane,
			Containers: append([]string{}, run.Containers...),
			Networks:   append([]string{}, run.Networks...),
			Images:     images,
		})
	}
	plan.Lines = downPlanLines(plan)
	plan.Digest = digestOf(plan.Lines)
	return plan, nil
}

// Print writes the plan, with the direction appended to every line when there is
// one, and the digest last - the shape the prune's plan has.
func (plan *DownPlan) Print(out io.Writer) {
	for _, line := range plan.Lines {
		if plan.Direction != "" {
			fmt.Fprintf(out, "%s direction=%s\n", line, plan.Direction) //nolint:errcheck // the plan is the command's own output
			continue
		}
		fmt.Fprintln(out, line) //nolint:errcheck // the plan is the command's own output
	}
	fmt.Fprintf(out, "plan digest: %s\n", plan.Digest) //nolint:errcheck // the plan is the command's own output
}

// downPlanLines renders one line per run of the application.
func downPlanLines(plan *DownPlan) []string {
	lines := make([]string, 0, 1+len(plan.Runs))
	lines = append(lines, fmt.Sprintf("app: %s runs: %d", plan.App, len(plan.Runs)))
	for _, run := range plan.Runs {
		lane := run.Lane
		if lane == "" {
			lane = "-"
		}
		lines = append(lines, fmt.Sprintf("run: %s lane: %s containers: %d networks: %d images: %d",
			run.Run, lane, len(run.Containers), len(run.Networks), len(run.Images)))
	}
	return lines
}

// DownEveryRun removes every run of the application across runs and lanes, and only
// when the caller's direction names the digest of the list it was shown.
//
// It returns the plan it acted on, when the gate let it act, and how many objects it
// removed. A refusal is returned with the plan it saw, so a caller reads the line that
// changed instead of a digest it cannot invert.
func (r *Runner) DownEveryRun(ctx context.Context, direction string) (*DownPlan, int, error) {
	// A direction that is not a direction is refused before the daemon is asked
	// anything, as the prune refuses at its gate.
	record, digest, named, gateErr := parseDownDirection(direction)
	if gateErr != nil {
		return nil, 0, gateErr
	}
	// The list is read next, so a caller that has named no digest yet reads exactly
	// what it would remove: the runs, their lanes, and what each one left. Reading it
	// removes nothing.
	plan, err := r.DownPlan(ctx)
	if err != nil {
		return nil, 0, err
	}
	if !named {
		return plan, 0, refuse("--all-runs needs --direction <record>#<plan digest>: this is the list it would remove, and it removed nothing; name a record that carries the digest above to remove it")
	}
	if recordErr := directionRecordCarries(record, digest); recordErr != nil {
		return plan, 0, recordErr
	}
	if digest != plan.Digest {
		return plan, 0, refuse("the direction names the digest %s and the runs of this application hash to %s now: read the plan again and name the record that carries it; it removed nothing",
			digest, plan.Digest)
	}
	plan.Direction = strings.TrimSpace(direction)
	removed := 0
	for index := range plan.Runs {
		run := &DownRun{Run: plan.Runs[index].Run, Lane: plan.Runs[index].Lane}
		count, removeErr := r.removeRunObjects(ctx, run)
		removed += count
		if removeErr != nil {
			return plan, removed, removeErr
		}
	}
	return plan, removed + r.removeSharedNetwork(ctx), nil
}

// parseDownDirection reads the sweep's direction: the record, the digest, and
// whether the caller named one at all.
//
// It reads no file and asks no daemon, so a direction that is not a direction is
// refused before anything is read, and the shape is the prune's: `<record>#<plan
// digest>`.
func parseDownDirection(direction string) (record, digest string, named bool, err error) {
	raw := strings.TrimSpace(direction)
	if raw == "" {
		return "", "", false, nil
	}
	record, digest, found := strings.Cut(raw, pruneDirectionDigest)
	if !found || strings.TrimSpace(record) == "" || strings.TrimSpace(digest) == "" {
		return "", "", false, refuse("--direction %q is not <record>#<plan digest>", raw)
	}
	return strings.TrimSpace(record), strings.TrimSpace(digest), true, nil
}

// directionRecordCarries enforces the rest of the gate: the record the caller named
// can be read, and its text carries the digest.
func directionRecordCarries(record, digest string) error {
	body, readErr := os.ReadFile(record) //nolint:gosec // a record the caller names, read where the runner runs
	if readErr != nil {
		return refuse("the direction's record %s cannot be read: %v", record, readErr)
	}
	if !strings.Contains(string(body), digest) {
		return refuse("the direction's record %s does not carry the plan digest %s", record, digest)
	}
	return nil
}
