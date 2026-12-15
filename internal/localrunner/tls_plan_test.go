package localrunner

import (
	"strings"
	"testing"
)

// These are the controls for finding E's `plan` gap: `plan` takes the flags `run`
// takes for the same arguments and reaches the run's verdict, because both call one
// verdict function. The verdict is `planTLS`; `initTLS` cannot create a CA without
// it, and `Plan` cannot print a plan without it.

// TestPlanReachesTheRunsTLSVerdict holds plan and run to the same verdict for the
// joined lane's declared names and for another lane's.
func TestPlanReachesTheRunsTLSVerdict(t *testing.T) {
	root := t.TempDir()
	lane := laneScopeRecord(t, root, "synthetic-lane-a", "alpha", "api")
	spec := &Spec{}
	joined := LaneHostName(lane.LaneID, "alpha")

	accepted := &Runner{
		options: Options{TLS: true, TLSHost: joined, Lane: lane.LaneID, LaneHosts: lane.Hostnames},
		scratch: t.TempDir(),
		dataDir: t.TempDir(),
	}
	plan, err := accepted.planTLS(spec)
	if err != nil {
		t.Fatalf("plan refused the joined lane's own host name %q: %v", joined, err)
	}
	if !plan.enabled || !plan.public || plan.host != joined {
		t.Fatalf("plan verdict = %+v, want a public TLS plan at %q", plan, joined)
	}
	// The run reaches the same verdict, because initTLS asks the same function.
	if err := accepted.initTLS(spec); err != nil {
		t.Fatalf("run refused the name the plan accepted: %v", err)
	}

	foreign := LaneHostName("synthetic-lane-b", "api")
	refused := &Runner{
		options: Options{TLS: true, TLSHost: foreign, Lane: lane.LaneID, LaneHosts: lane.Hostnames},
		scratch: t.TempDir(),
		dataDir: t.TempDir(),
	}
	planErr := func() error {
		_, err := refused.planTLS(spec)
		return err
	}()
	if planErr == nil {
		t.Fatalf("plan accepted another lane's host name %q", foreign)
	}
	runErr := refused.initTLS(spec)
	if runErr == nil {
		t.Fatalf("run accepted another lane's host name %q", foreign)
	}
	if planErr.Error() != runErr.Error() {
		t.Fatalf("plan and run disagree on %q:\nplan: %v\nrun:  %v", foreign, planErr, runErr)
	}
	if !strings.Contains(planErr.Error(), "synthetic-lane-b") {
		t.Fatalf("the refusal does not name the lane the host name belongs to: %v", planErr)
	}
}

// TestPlanValidatesTheAuxiliaryAndMailNames states the rest of the flags a TLS run
// takes: the auxiliary names and the mail host reach the verdict through plan too.
func TestPlanValidatesTheAuxiliaryAndMailNames(t *testing.T) {
	root := t.TempDir()
	lane := laneScopeRecord(t, root, "synthetic-lane-a", "alpha", "api")
	spec := &Spec{}
	joined := LaneHostName(lane.LaneID, "alpha")
	aux := LaneHostName(lane.LaneID, "api")

	runner := &Runner{options: Options{
		TLS:         true,
		TLSHost:     joined,
		TLSAuxHosts: []string{aux},
		Lane:        lane.LaneID,
		LaneHosts:   lane.Hostnames,
	}}
	plan, err := runner.planTLS(spec)
	if err != nil {
		t.Fatalf("plan refused the lane's auxiliary name %q: %v", aux, err)
	}
	if len(plan.aux) != 1 || plan.aux[0] != aux {
		t.Fatalf("plan auxiliary names = %v, want %q", plan.aux, aux)
	}

	foreignAux := LaneHostName("synthetic-lane-b", "api")
	badAux := &Runner{options: Options{
		TLS:         true,
		TLSHost:     joined,
		TLSAuxHosts: []string{foreignAux},
		Lane:        lane.LaneID,
		LaneHosts:   lane.Hostnames,
	}}
	if _, err := badAux.planTLS(spec); err == nil || !strings.Contains(err.Error(), "--tls-aux") {
		t.Fatalf("plan accepted another lane's auxiliary name %q: %v", foreignAux, err)
	}

	badMail := &Runner{options: Options{Mail: true, MailHost: foreignAux, Lane: lane.LaneID, LaneHosts: lane.Hostnames}}
	if _, err := badMail.planTLS(spec); err == nil || !strings.Contains(err.Error(), "--mail-host") {
		t.Fatalf("plan accepted another lane's mail host %q: %v", foreignAux, err)
	}
	goodMail := &Runner{options: Options{Mail: true, MailHost: "mail.localhost"}}
	if plan, err := goodMail.planTLS(spec); err != nil || plan.mailHost != "mail.localhost" {
		t.Fatalf("plan refused a single-label mail host: %v (%+v)", err, plan)
	}
}
