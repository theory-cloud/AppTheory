package localrunner

import (
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// ---------------------------------------------------------------------------
// Row 69: persistent SQS redrive targets ignored stack identity.
// ---------------------------------------------------------------------------

// TestRepro_AT69_RedriveTargetsAreStackScoped is the failing-first repro: two
// stacks declare the same logical ids (Queue plus its Dead letter queue), which
// is what a composed assembly of two same-named stacks looks like. The startup
// configuration resolved the redrive target by bare logical id, so the last
// stack's Dead won and both stacks' queues pointed at the same dead-letter
// queue: one stack's poison messages could be redelivered to the other stack's
// handler.
func TestRepro_AT69_RedriveTargetsAreStackScoped(t *testing.T) {
	spec := &Spec{Resources: []ResourceSpec{
		{
			Stack: "Alpha", LogicalID: "Queue", Type: typeSQSQueue,
			Properties: json.RawMessage(`{"RedrivePolicy":{"deadLetterTargetArn":{"Fn::GetAtt":["Dead","Arn"]},"maxReceiveCount":3}}`),
		},
		{Stack: "Alpha", LogicalID: "Dead", Type: typeSQSQueue},
		{
			Stack: "Beta", LogicalID: "Queue", Type: typeSQSQueue,
			Properties: json.RawMessage(`{"RedrivePolicy":{"deadLetterTargetArn":{"Fn::GetAtt":["Dead","Arn"]},"maxReceiveCount":5}}`),
		},
		{Stack: "Beta", LogicalID: "Dead", Type: typeSQSQueue},
	}}
	plans, err := localQueuePlans(spec)
	if err != nil {
		t.Fatalf("localQueuePlans: %v", err)
	}
	byStack := map[string]localQueuePlan{}
	for _, plan := range plans {
		if plan.resource.LogicalID == "Queue" {
			byStack[plan.resource.Stack] = plan
		}
	}
	if len(byStack) != 2 {
		t.Fatalf("want one planned queue per stack, got %+v", plans)
	}
	for _, stack := range []string{"Alpha", "Beta"} {
		plan, ok := byStack[stack]
		if !ok {
			t.Fatalf("stack %s has no planned queue: %+v", stack, plans)
		}
		want := localPhysicalName(stack, "Dead")
		if plan.deadLetterName != want {
			t.Fatalf("stack %s redrives to %q, want its own dead-letter queue %q",
				stack, plan.deadLetterName, want)
		}
	}
	if byStack["Alpha"].deadLetterName == byStack["Beta"].deadLetterName {
		t.Fatalf("both stacks redrive to %q: same-named stacks cross-deliver",
			byStack["Alpha"].deadLetterName)
	}
	if byStack["Alpha"].maxReceiveCount != 3 || byStack["Beta"].maxReceiveCount != 5 {
		t.Fatalf("maxReceiveCount = %d/%d, want 3/5",
			byStack["Alpha"].maxReceiveCount, byStack["Beta"].maxReceiveCount)
	}
}

// TestControl_AT69_RedriveTargetInAnotherStackIsRefused is the authorized
// refusal control: a redrive policy that names a logical id only the sibling
// stack declares must not silently resolve to that stack's queue. CloudFormation
// Fn::GetAtt is stack-local, so the reference cannot cross a stack boundary.
func TestControl_AT69_RedriveTargetInAnotherStackIsRefused(t *testing.T) {
	spec := &Spec{Resources: []ResourceSpec{
		{
			Stack: "Alpha", LogicalID: "Queue", Type: typeSQSQueue,
			Properties: json.RawMessage(`{"RedrivePolicy":{"deadLetterTargetArn":{"Fn::GetAtt":["Dead","Arn"]},"maxReceiveCount":3}}`),
		},
		{Stack: "Beta", LogicalID: "Dead", Type: typeSQSQueue},
	}}
	if _, err := localQueuePlans(spec); err == nil {
		t.Fatal("a redrive target only a sibling stack declares must be refused")
	} else if !strings.Contains(err.Error(), "redrive target") {
		t.Fatalf("refusal does not name the redrive target: %v", err)
	}
}

// TestControl_AT69_SingleStackRedriveStillPlans is the authorized-success
// control: within one stack the redrive target resolves exactly as before.
func TestControl_AT69_SingleStackRedriveStillPlans(t *testing.T) {
	spec := &Spec{Resources: []ResourceSpec{
		{
			Stack: "Only", LogicalID: "Queue", Type: typeSQSQueue,
			Properties: json.RawMessage(`{"RedrivePolicy":{"deadLetterTargetArn":{"Fn::GetAtt":["Dead","Arn"]},"maxReceiveCount":7}}`),
		},
		{Stack: "Only", LogicalID: "Dead", Type: typeSQSQueue},
	}}
	plans, err := localQueuePlans(spec)
	if err != nil {
		t.Fatalf("localQueuePlans: %v", err)
	}
	if len(plans) != 2 {
		t.Fatalf("want two planned queues, got %+v", plans)
	}
	for _, plan := range plans {
		if plan.resource.LogicalID != "Queue" {
			continue
		}
		if plan.deadLetterName != localPhysicalName("Only", "Dead") || plan.maxReceiveCount != 7 {
			t.Fatalf("redrive plan = %+v", plan)
		}
	}
}

// ---------------------------------------------------------------------------
// Row 73: the shared CA path must match the active run's shared directory.
// ---------------------------------------------------------------------------

// TestRepro_AT73_AuxiliaryLeafUsesTheRunsSharedCA is the failing-first repro: a
// run with --shared-dir keeps its CA at <shared-dir>/ca, but `tls leaf` pointed
// at that directory opened (and created) <dir>/tls instead, so the auxiliary
// service presented a certificate no run in the group trusts — and a second,
// private CA appeared inside the shared directory.
func TestRepro_AT73_AuxiliaryLeafUsesTheRunsSharedCA(t *testing.T) {
	shared := testSharedDir(t)
	runner := &Runner{
		options: Options{TLS: true, TLSHost: "app.localhost", SharedDir: shared},
		scratch: t.TempDir(),
	}
	if err := runner.initTLS(nil); err != nil {
		t.Fatalf("initTLS: %v", err)
	}
	runCAPath := filepath.Join(shared, sharedCADirName, tlsCACertFile)
	runCA, err := os.ReadFile(runCAPath) //nolint:gosec // the CA's own path, resolved by the code under test
	if err != nil {
		t.Fatalf("read the run's shared CA: %v", err)
	}

	out := filepath.Join(t.TempDir(), "aux")
	certPath, _, err := TLSLeaf(TLSLeafRequest{DataDir: shared, Names: []string{"idp.localhost"}, OutDir: out})
	if err != nil {
		t.Fatalf("TLSLeaf: %v", err)
	}
	state, err := openLocalCA(shared)
	if err != nil {
		t.Fatalf("openLocalCA: %v", err)
	}
	if state.caPath != runCAPath || string(state.caPEM) != string(runCA) {
		t.Fatalf("the auxiliary command opened %s, want the run's shared CA %s", state.caPath, runCAPath)
	}
	if _, statErr := os.Stat(filepath.Join(shared, tlsCADirName)); !os.IsNotExist(statErr) {
		t.Fatalf("the auxiliary command created a second CA beside the shared one: %v", statErr)
	}
	if err := verifyLeafAgainstCA(t, certPath, runCA, "idp.localhost"); err != nil {
		t.Fatalf("the auxiliary certificate does not verify against the run's shared CA: %v", err)
	}
}

// TestRepro_AT73_TheCACommandCannotReplaceAnotherRunsCA proves the second half
// of the row: pointed at a shared directory, `tls ca` reuses the CA that is
// there instead of replacing it with a fresh trust root the co-resident runs
// already decided to trust.
func TestRepro_AT73_TheCACommandCannotReplaceAnotherRunsCA(t *testing.T) {
	shared := testSharedDir(t)
	runner := &Runner{
		options: Options{TLS: true, TLSHost: "app.localhost", SharedDir: shared},
		scratch: t.TempDir(),
	}
	if err := runner.initTLS(nil); err != nil {
		t.Fatalf("initTLS: %v", err)
	}
	before, err := os.ReadFile(runner.tls.caPath)
	if err != nil {
		t.Fatalf("read the run CA: %v", err)
	}
	certPath, keyPath, err := TLSCA(shared)
	if err != nil {
		t.Fatalf("TLSCA: %v", err)
	}
	if certPath != runner.tls.caPath || keyPath != runner.tls.caKeyPath {
		t.Fatalf("tls ca reported %s/%s, want the run's shared CA %s/%s",
			certPath, keyPath, runner.tls.caPath, runner.tls.caKeyPath)
	}
	after, err := os.ReadFile(certPath) //nolint:gosec // the CA path the code under test reported
	if err != nil {
		t.Fatalf("read the CA again: %v", err)
	}
	if string(after) != string(before) {
		t.Fatal("tls ca replaced the shared CA another run already trusts")
	}
}

// TestControl_AT73_ExplicitSharedDirectoryIsTheRunsCA is the authorized-success
// control: the documented explicit form names the shared directory and opens
// exactly the CA a run with that --shared-dir uses.
func TestControl_AT73_ExplicitSharedDirectoryIsTheRunsCA(t *testing.T) {
	shared := t.TempDir()
	runner := &Runner{
		options: Options{TLS: true, TLSHost: "app.localhost", SharedDir: shared},
		scratch: t.TempDir(),
	}
	if err := runner.initTLS(nil); err != nil {
		t.Fatalf("initTLS: %v", err)
	}
	dataDir := testSharedDir(t)
	out := filepath.Join(t.TempDir(), "aux")
	certPath, _, err := TLSLeaf(TLSLeafRequest{DataDir: dataDir, Names: []string{"idp.localhost"}, OutDir: out, SharedDir: shared})
	if err != nil {
		t.Fatalf("TLSLeaf with an explicit shared directory: %v", err)
	}
	if err := verifyLeafAgainstCA(t, certPath, runner.tls.caPEM, "idp.localhost"); err != nil {
		t.Fatalf("the explicitly shared leaf does not verify against the run's CA: %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, tlsCADirName)); !os.IsNotExist(statErr) {
		t.Fatalf("naming the shared directory must not create a second CA in the data directory: %v", statErr)
	}
}

// TestControl_AT73_DataDirWithoutASharedCAKeepsTodaysLocation is the second
// authorized-success control: a caller with neither a shared directory nor an
// existing shared CA keeps the documented <data-dir>/tls location.
func TestControl_AT73_DataDirWithoutASharedCAKeepsTodaysLocation(t *testing.T) {
	dataDir := testSharedDir(t)
	out := filepath.Join(t.TempDir(), "aux")
	certPath, _, err := TLSLeaf(TLSLeafRequest{DataDir: dataDir, Names: []string{"idp.localhost"}, OutDir: out})
	if err != nil {
		t.Fatalf("TLSLeaf: %v", err)
	}
	state, err := openLocalCA(dataDir)
	if err != nil {
		t.Fatalf("openLocalCA: %v", err)
	}
	if state.dir != filepath.Join(dataDir, tlsCADirName) {
		t.Fatalf("CA directory = %s, want <data-dir>/%s", state.dir, tlsCADirName)
	}
	if err := verifyLeafAgainstCA(t, certPath, state.caPEM, "idp.localhost"); err != nil {
		t.Fatalf("the auxiliary certificate does not verify: %v", err)
	}
}

// ---------------------------------------------------------------------------
// Row 74: custom-resource refusal uses exact resource semantics.
// ---------------------------------------------------------------------------

// TestRepro_AT74_SubstringPropertyKeysAreNotRefused is the failing-first repro:
// the refusal matched any property key containing "microvm", so an unrelated
// custom resource (here one that tracks MicroVM build metadata in a property of
// its own choosing) was refused as if it targeted the MicroVM managed provider.
func TestRepro_AT74_SubstringPropertyKeysAreNotRefused(t *testing.T) {
	stack := assemblyStack{Name: "Stack", Template: template{Resources: map[string]templateResource{
		"Migrate": {Type: "Custom::Migration", Properties: json.RawMessage(
			`{"ServiceToken":{"Fn::GetAtt":["Provider","Arn"]},` +
				`"MicrovmImageNotes":"operator note: the microVM image catalog is rebuilt weekly",` +
				`"TargetMicrovmCount":3}`)},
	}}}
	if reason := customResourceMicrovmRefusal(stack, stack.Template.Resources["Migrate"]); reason != "" {
		t.Fatalf("a property key that merely contains \"microvm\" was refused: %q", reason)
	}
}

// TestControl_AT74_TheConstructsInlineImagePropertyIsStillRefused is the
// authorized-refusal control: the property the provider-framework construct
// actually declares (`MicrovmImageProperties`, cdk/lib/microvm-image.ts) is
// still refused by name.
func TestControl_AT74_TheConstructsInlineImagePropertyIsStillRefused(t *testing.T) {
	stack := assemblyStack{Name: "Stack", Template: template{Resources: map[string]templateResource{
		"Prune": {Type: typeCloudFormationCustomResource, Properties: json.RawMessage(
			`{"ServiceToken":{"Fn::GetAtt":["Provider","Arn"]},` +
				`"MicrovmImageProperties":{"BaseImageArn":"arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1"}}`)},
	}}}
	reason := customResourceMicrovmRefusal(stack, stack.Template.Resources["Prune"])
	if !strings.Contains(reason, "MicroVM managed provider") || !strings.Contains(reason, "MicrovmImageProperties") {
		t.Fatalf("the construct's inline image property must still be refused by name: %q", reason)
	}
}

// TestControl_AT74_ReferencesToRefusedTypesStillRefuse keeps the first half of
// the refusal intact: a property that references a refused resource type is
// refused whichever property name carries the reference.
func TestControl_AT74_ReferencesToRefusedTypesStillRefuse(t *testing.T) {
	stack := assemblyStack{Name: "Stack", Template: template{Resources: map[string]templateResource{
		"Image": {Type: typeMicrovmImage},
		"Prune": {Type: typeCloudFormationCustomResource, Properties: json.RawMessage(
			`{"ServiceToken":{"Fn::GetAtt":["Provider","Arn"]},"Whatever":{"Ref":"Image"}}`)},
	}}}
	reason := customResourceMicrovmRefusal(stack, stack.Template.Resources["Prune"])
	if !strings.Contains(reason, typeMicrovmImage) {
		t.Fatalf("a reference to a refused type must be refused by name: %q", reason)
	}
}

// verifyLeafAgainstCA parses one issued leaf and proves it chains to caPEM for
// host: the trust decision a browser or a function container would make.
func verifyLeafAgainstCA(t *testing.T, certPath string, caPEM []byte, host string) error {
	t.Helper()
	certPEM, err := os.ReadFile(certPath) //nolint:gosec // the test owns the path
	if err != nil {
		return err
	}
	block, _ := pem.Decode(certPEM)
	if block == nil {
		return errNotPEM
	}
	leaf, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(caPEM) {
		return errNotPEM
	}
	_, err = leaf.Verify(x509.VerifyOptions{Roots: roots, DNSName: host})
	return err
}

var errNotPEM = errors.New("the certificate is not PEM")
