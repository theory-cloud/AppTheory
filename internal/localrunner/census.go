package localrunner

import (
	"context"
	"fmt"
	"io"
	"sort"
	"strings"
	"time"
)

// The census: contract local-harness-lane v0.2, L9's last paragraph.
//
// `apptheory-local census` reports what the book holds for one engine, by class and
// by owner state, with counts and bytes, and removes nothing. Given a harness's own
// marker it exits non-zero when anything carrying that marker remains, which is how
// a harness runs the census after its rows and fails when it left something of its
// own behind.

// CensusRequest is one invocation of the census.
type CensusRequest struct {
	Context    context.Context
	LaneRoot   string
	EngineID   string
	DockerHost string
	Arch       string
	// Marker is a harness's own marker. Empty reports the book and asks nothing.
	Marker string
	Now    time.Time
	Stdout io.Writer

	engine func(context.Context) (string, error)
	exists func(pid int) bool
}

// CensusState is one owner state's share of one class.
type CensusState struct {
	State string `json:"state"`
	Count int    `json:"count"`
	Bytes int64  `json:"bytes"`
}

// CensusClass is one class of the book.
type CensusClass struct {
	Class  BookItemClass `json:"class"`
	Count  int           `json:"count"`
	Bytes  int64         `json:"bytes"`
	States []CensusState `json:"states"`
}

// CensusReport is what the book holds for one engine.
type CensusReport struct {
	Engine     string        `json:"engine"`
	LanesRoot  string        `json:"lanes_root"`
	CacheRoot  string        `json:"cache_root"`
	Total      CensusClass   `json:"total"`
	Classes    []CensusClass `json:"classes"`
	Marker     string        `json:"marker,omitempty"`
	Marked     []*BookItem   `json:"marked,omitempty"`
	ReadAt     string        `json:"read_at"`
	Removes    string        `json:"removes"`
	EngineNote string        `json:"engine_note"`
}

// censusOrder is the order the four classes are reported in, so two censuses over
// one book print the same report.
var censusOrder = []BookItemClass{BookLane, BookPortClaim, BookReservation, BookRunDirectory}

// censusStates is the order the four owner states are reported in.
var censusStates = []string{BookStateLive, BookStateDead, BookStateUnreadable, BookStateUnknown}

// Census reads the book for one engine and reports it. It creates no run directory,
// writes nothing and removes nothing.
func Census(request *CensusRequest) (*CensusReport, error) {
	if request.Context == nil {
		request.Context = context.Background()
	}
	// The census is not refused inside a lane, a run or a harness row: L9 refuses the
	// prune there, and the census removes nothing - a harness runs it from inside its
	// own row environment, which is the whole point of the marker it names.
	lanesRoot, cacheRoot, err := bookRoots(request.LaneRoot)
	if err != nil {
		return nil, err
	}
	engine, err := resolvePruneEngine(request.Context, &PruneRequest{
		EngineID:   request.EngineID,
		DockerHost: request.DockerHost,
		Arch:       request.Arch,
		engine:     request.engine,
	})
	if err != nil {
		return nil, err
	}
	book, err := ReadBook(&PruneRequest{exists: request.exists, Now: request.Now}, lanesRoot, cacheRoot, engine)
	if err != nil {
		return nil, err
	}
	now := request.Now
	if now.IsZero() {
		now = time.Now().UTC()
	}
	report := &CensusReport{
		Engine:     engine,
		LanesRoot:  lanesRoot,
		CacheRoot:  cacheRoot,
		Marker:     strings.TrimSpace(request.Marker),
		ReadAt:     now.UTC().Format(laneInstantLayout),
		Removes:    "nothing",
		EngineNote: "lanes and reservation records for this engine; run directories and port-block claims are the host's",
	}
	report.fill(book)
	return report, nil
}

// fill counts the book into the report, class by class and state by state, and
// collects what carries the marker.
func (report *CensusReport) fill(book []*BookItem) {
	for _, class := range censusOrder {
		entry := CensusClass{Class: class}
		for _, state := range censusStates {
			entry.States = append(entry.States, CensusState{State: state})
		}
		for _, item := range book {
			if item.Class != class {
				continue
			}
			entry.Count++
			entry.Bytes += item.Bytes
			for index := range entry.States {
				if entry.States[index].State != item.State {
					continue
				}
				entry.States[index].Count++
				entry.States[index].Bytes += item.Bytes
			}
			if report.Marker != "" && itemCarriesMarker(item, report.Marker) {
				report.Marked = append(report.Marked, item)
			}
		}
		report.Classes = append(report.Classes, entry)
		report.Total.Count += entry.Count
		report.Total.Bytes += entry.Bytes
	}
	// The total's states are summed the same way, so a report reads top to bottom.
	for _, state := range censusStates {
		total := CensusState{State: state}
		for _, class := range report.Classes {
			for _, entry := range class.States {
				if entry.State != state {
					continue
				}
				total.Count += entry.Count
				total.Bytes += entry.Bytes
			}
		}
		report.Total.States = append(report.Total.States, total)
	}
	report.Total.Class = "total"
	sort.SliceStable(report.Marked, func(i, j int) bool {
		return report.Marked[i].Identity < report.Marked[j].Identity
	})
}

// itemCarriesMarker reports whether one item carries a harness's marker: in its own
// identity, in the marker its owner record carries, or in the harness marker its own
// record kept.
func itemCarriesMarker(item *BookItem, marker string) bool {
	if strings.Contains(item.Identity, marker) || strings.Contains(item.Path, marker) {
		return true
	}
	if item.Owner != nil && strings.Contains(item.Owner.Marker, marker) {
		return true
	}
	return strings.Contains(item.Harness, marker)
}

// Marked reports the items that carry the census's marker, which is what a harness
// fails on.
func (report *CensusReport) MarkedRemain() bool {
	return len(report.Marked) > 0
}

// CensusFails answers whether this census must fail the caller: it does exactly when
// a marker was named and something still carries it.
func (report *CensusReport) CensusFails() bool {
	return strings.TrimSpace(report.Marker) != "" && report.MarkedRemain()
}

// Print writes the census as text, one line per class and one per state, with counts
// and bytes.
func (report *CensusReport) Print(out io.Writer) {
	fmt.Fprintf(out, "engine: %s (%s)\n", report.Engine, report.EngineNote) //nolint:errcheck // the command's own output
	fmt.Fprintf(out, "book:   %s\n", report.LanesRoot)                      //nolint:errcheck // the command's own output
	fmt.Fprintf(out, "reads:  the book; removes nothing\n")                 //nolint:errcheck // the command's own output
	for _, class := range report.Classes {
		fmt.Fprintf(out, "%-18s %4d item(s) %12d bytes\n", string(class.Class), class.Count, class.Bytes) //nolint:errcheck // the command's own output
		for _, state := range class.States {
			fmt.Fprintf(out, "  %-12s %4d item(s) %12d bytes\n", state.State, state.Count, state.Bytes) //nolint:errcheck // the command's own output
		}
	}
	fmt.Fprintf(out, "%-18s %4d item(s) %12d bytes\n", "total", report.Total.Count, report.Total.Bytes) //nolint:errcheck // the command's own output
	for _, state := range report.Total.States {
		fmt.Fprintf(out, "  %-12s %4d item(s) %12d bytes\n", state.State, state.Count, state.Bytes) //nolint:errcheck // the command's own output
	}
	if strings.TrimSpace(report.Marker) == "" {
		return
	}
	if len(report.Marked) == 0 {
		fmt.Fprintf(out, "marker %q: nothing carrying it remains\n", report.Marker) //nolint:errcheck // the command's own output
		return
	}
	fmt.Fprintf(out, "marker %q: %d item(s) still carry it\n", report.Marker, len(report.Marked)) //nolint:errcheck // the command's own output
	for _, item := range report.Marked {
		fmt.Fprintf(out, "  %s class=%s state=%s\n", item.Identity, item.Class, item.State) //nolint:errcheck // the command's own output
	}
}
