package localrunner

import (
	"strings"
	"testing"

	"github.com/theory-cloud/apptheory/v7/internal/localcloudfront"
)

// These are the controls for the origin rule on a run joined to a lane: a declared
// origin domain that is another lane's host name is refused by name, while a
// declared origin of the joined lane and a single-label declared origin still pass.

// originTestDistribution is one distribution whose single custom origin declares
// domain.
func originTestDistribution(domain string) *Spec {
	return &Spec{CloudFront: []*localcloudfront.Distribution{{
		LogicalID: "Distribution",
		Enabled:   true,
		DefaultBehavior: &localcloudfront.Behavior{
			PathPattern:    "*",
			TargetOriginID: "origin",
			CachePolicy:    &localcloudfront.Policy{Kind: localcloudfront.PolicyCache, Cache: &localcloudfront.CachePolicy{DefaultTTL: 60}},
		},
		Origins: []*localcloudfront.DistributionOrigin{{
			ID:         "origin",
			DomainName: domain,
			Kind:       localcloudfront.OriginCustom,
			Custom:     &localcloudfront.CustomOrigin{},
		}},
	}}}
}

// TestADeclaredOriginOfAnotherLaneIsRefusedByName is finding E's origin rule: a
// distribution that declares another lane's host name used to be served through its
// mapped target, under a name that other lane's certificate carries and this run's
// does not. It is now refused, naming the origin, the name and both lanes.
func TestADeclaredOriginOfAnotherLaneIsRefusedByName(t *testing.T) {
	root := t.TempDir()
	lane := laneScopeRecord(t, root, "synthetic-lane-a", "alpha", "api")
	foreign := LaneHostName("synthetic-lane-b", "api")
	spec := originTestDistribution(foreign)
	runner := &Runner{options: Options{
		Lane:      lane.LaneID,
		LaneHosts: lane.Hostnames,
		Origins:   map[string]string{foreign: "https://127.0.0.1:9443"},
	}}
	if err := runner.applyOriginOverrides(spec); err != nil {
		t.Fatalf("apply the origin overrides: %v", err)
	}
	if spec.CloudFront[0].Servable() {
		t.Fatalf("another lane's declared origin name was served instead of refused: %+v", spec.CloudFront[0].Origins)
	}
	reason := strings.Join(spec.CloudFront[0].Refusals, "; ")
	for _, needle := range []string{foreign, "synthetic-lane-b", "synthetic-lane-a"} {
		if !strings.Contains(reason, needle) {
			t.Fatalf("the refusal %q does not name %q", reason, needle)
		}
	}
	if len(spec.Skipped) != 1 || !strings.Contains(spec.Skipped[0].Reason, foreign) {
		t.Fatalf("the plan records %+v, want the distribution skipped with the refusal", spec.Skipped)
	}

	// The joined lane's own declared name still passes, and so does a single-label
	// declared origin: the refusal is about whose name it is, not about the form.
	for _, domain := range []string{LaneHostName(lane.LaneID, "api"), "auth-api.localhost"} {
		own := originTestDistribution(domain)
		owner := &Runner{options: Options{
			Lane:      lane.LaneID,
			LaneHosts: lane.Hostnames,
			Origins:   map[string]string{domain: "https://127.0.0.1:9443"},
		}}
		if err := owner.applyOriginOverrides(own); err != nil {
			t.Fatalf("apply the origin overrides for %q: %v", domain, err)
		}
		if !own.CloudFront[0].Servable() {
			t.Fatalf("the declared origin %q was refused: %+v", domain, own.CloudFront[0].Refusals)
		}
		if own.CloudFront[0].Origins[0].LocalURL != "https://127.0.0.1:9443" {
			t.Fatalf("the declared origin %q was not mapped: %q", domain, own.CloudFront[0].Origins[0].LocalURL)
		}
	}
}

// TestARunOutsideALaneRefusesEveryLaneNameAsAnOrigin states the other half: an
// invocation that joined no lane has no lane host names, so any lane's declared
// origin name is another lane's.
func TestARunOutsideALaneRefusesEveryLaneNameAsAnOrigin(t *testing.T) {
	domain := LaneHostName("synthetic-lane-a", "api")
	spec := originTestDistribution(domain)
	runner := &Runner{options: Options{Origins: map[string]string{domain: "https://127.0.0.1:9443"}}}
	if err := runner.applyOriginOverrides(spec); err != nil {
		t.Fatalf("apply the origin overrides: %v", err)
	}
	if spec.CloudFront[0].Servable() {
		t.Fatal("a run outside a lane served a lane's declared origin name")
	}
	if !strings.Contains(strings.Join(spec.CloudFront[0].Refusals, "; "), "joined no lane") {
		t.Fatalf("the refusal does not say the run joined no lane: %+v", spec.CloudFront[0].Refusals)
	}
}
