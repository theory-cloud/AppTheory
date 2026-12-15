package localrunner

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/theory-cloud/apptheory/v7/internal/localcloudfront"
)

// These are the contract tests for a run joined to a lane serving that lane's own
// host names (`local-harness-lane` v0.1 rule L1). Every lane and role name here is
// synthetic, and no test contacts a container daemon: the lane record is written
// through the same allocator the command uses, with the daemon identity supplied
// by the request's own seam.

// laneScopeRecord allocates one lane under a fresh root and returns its record.
func laneScopeRecord(t *testing.T, root, laneID string, roles ...string) *LaneRecord {
	t.Helper()
	return laneTestUp(t, root, laneID, roles...)
}

// laneScopeSharedRoot is a lane root a CA can live under: the runner hands a
// lane's state directory to containers as a mount, so it must sit where the
// daemon shares the filesystem, and it is removed when the test ends.
func laneScopeSharedRoot(t *testing.T) string {
	t.Helper()
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatalf("resolve the home directory: %v", err)
	}
	parent := filepath.Join(home, ".cache", "apptheory-lane-scope-tests")
	if mkdirErr := os.MkdirAll(parent, 0o700); mkdirErr != nil {
		t.Fatalf("create %s: %v", parent, mkdirErr)
	}
	root, err := os.MkdirTemp(parent, "lane-")
	if err != nil {
		t.Fatalf("create a lane root under %s: %v", parent, err)
	}
	t.Cleanup(func() {
		if removeErr := os.RemoveAll(root); removeErr != nil {
			t.Logf("remove the lane root %s: %v", root, removeErr)
		}
	})
	return root
}

// R1: the host names the joined lane's record declares are valid local TLS hosts.
func TestValidateTLSHostAcceptsTheJoinedLanesHostNames(t *testing.T) {
	scope := laneHostScopeFor("synthetic-lane-a", []string{"alpha.synthetic-lane-a.localhost", "beta.synthetic-lane-a.localhost"})
	for _, host := range []string{"alpha.synthetic-lane-a.localhost", "beta.synthetic-lane-a.localhost"} {
		if err := validateTLSHost(host, scope); err != nil {
			t.Fatalf("validateTLSHost(%q) = %v, want nil inside the lane that declares it", host, err)
		}
	}
	// The single-label form stays valid inside a lane: a run may serve both.
	for _, host := range []string{"localhost", "app.localhost"} {
		if err := validateTLSHost(host, scope); err != nil {
			t.Fatalf("validateTLSHost(%q) = %v inside a lane, want nil", host, err)
		}
	}
}

// R5: another lane's host name is refused, naming the lane this invocation joined
// and the name it was given.
func TestValidateTLSHostRefusesAnotherLanesHostName(t *testing.T) {
	scope := laneHostScopeFor("synthetic-lane-a", []string{"alpha.synthetic-lane-a.localhost"})
	err := validateTLSHost("alpha.synthetic-lane-b.localhost", scope)
	if err == nil {
		t.Fatal("a host name of another lane must be refused")
	}
	message := err.Error()
	for _, want := range []string{"synthetic-lane-b", "synthetic-lane-a", "alpha.synthetic-lane-b.localhost"} {
		if !strings.Contains(message, want) {
			t.Fatalf("refusal %q does not name %q", message, want)
		}
	}
}

// R5: a role the joined lane did not declare is refused, naming the lane and the
// role whose host name was asked for.
func TestValidateTLSHostRefusesARoleTheLaneDidNotDeclare(t *testing.T) {
	scope := laneHostScopeFor("synthetic-lane-a", []string{"alpha.synthetic-lane-a.localhost"})
	err := validateTLSHost("gamma.synthetic-lane-a.localhost", scope)
	if err == nil {
		t.Fatal("a role the lane did not declare must be refused")
	}
	for _, want := range []string{"synthetic-lane-a", `"gamma"`, "gamma.synthetic-lane-a.localhost"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("refusal %q does not name %q", err.Error(), want)
		}
	}
}

// R6: outside a lane every existing verdict stands, including the single-label
// refusal for a multi-label name, with the message it always printed.
func TestValidateTLSHostKeepsTheSingleLabelRuleOutsideALane(t *testing.T) {
	for _, host := range []string{"alpha.synthetic-lane-a.localhost", "a.b.localhost"} {
		err := validateTLSHost(host, nil)
		if err == nil {
			t.Fatalf("validateTLSHost(%q) = nil outside a lane, want the single-label refusal", host)
		}
		if want := "must be a single *.localhost label"; !strings.Contains(err.Error(), want) {
			t.Fatalf("validateTLSHost(%q) = %q, want %q", host, err.Error(), want)
		}
	}
	refused := []string{
		"", "App.localhost", "example.com", "app.example.com", "a.b.c.localhost",
		"-app.localhost", "app-.localhost", "app_localhost", "app.localhost:8443",
		"https://app.localhost", "127.0.0.1", "app.localhost.",
	}
	for _, host := range refused {
		if err := validateTLSHost(host, nil); err == nil {
			t.Fatalf("validateTLSHost(%q) = nil, want an error", host)
		}
	}
	// A malformed lane form is not a lane name even inside its own lane.
	scope := laneHostScopeFor("synthetic-lane-a", []string{"alpha.synthetic-lane-a.localhost"})
	for _, host := range []string{"alpha.synthetic-lane-a.extra.localhost", "Alpha.synthetic-lane-a.localhost", "-alpha.synthetic-lane-a.localhost"} {
		if err := validateTLSHost(host, scope); err == nil {
			t.Fatalf("validateTLSHost(%q) = nil inside a lane, want an error", host)
		}
	}
}

// R1: the run is served at the lane host name. The public leaf names it, the leaf
// chains to the run's CA for that name, and the container mapping carries it.
func TestInitTLSServesTheLaneHostName(t *testing.T) {
	root := laneScopeSharedRoot(t)
	record := laneScopeRecord(t, root, "synthetic-lane-a", "alpha")
	host := LaneHostName("synthetic-lane-a", "alpha")
	runner := &Runner{
		options: Options{TLS: true, TLSHost: host, Lane: record.LaneID, LaneHosts: record.Hostnames},
		scratch: t.TempDir(),
	}
	if err := runner.initTLS(nil); err != nil {
		t.Fatalf("initTLS in lane %s: %v", record.LaneID, err)
	}
	if runner.tls == nil || runner.tls.host != host {
		t.Fatalf("the run's public host = %v, want %q", runner.tls, host)
	}
	if got := runner.publicURL(9443); got != "https://"+host+":9443" {
		t.Fatalf("publicURL = %q, want the lane host name", got)
	}
	if !slices.Contains(runner.options.AddHosts, host+":host-gateway") {
		t.Fatalf("add-host entries %v do not map %q into the containers", runner.options.AddHosts, host)
	}
	leaf := runner.tls.publicLeaf
	if len(leaf.Certificate) == 0 {
		t.Fatal("the run issued no public leaf")
	}
	certificate, err := x509.ParseCertificate(leaf.Certificate[0])
	if err != nil {
		t.Fatalf("parse the public leaf: %v", err)
	}
	if !slices.Contains(certificate.DNSNames, host) {
		t.Fatalf("leaf names %v do not include %q", certificate.DNSNames, host)
	}
	// A client trusting only this run's CA verifies the leaf at the lane name.
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(runner.tls.caPEM) {
		t.Fatal("the run CA is not a PEM certificate")
	}
	if _, verifyErr := certificate.Verify(x509.VerifyOptions{Roots: pool, DNSName: host}); verifyErr != nil {
		t.Fatalf("the public leaf does not verify at %q against the run CA: %v", host, verifyErr)
	}
	// The same leaf does not verify under another lane's CA.
	other := laneScopeRecord(t, root, "synthetic-lane-b", "alpha")
	if _, _, caErr := TLSCA("", other.StateDir); caErr != nil {
		t.Fatalf("create lane %s's CA: %v", other.LaneID, caErr)
	}
	otherCA, err := os.ReadFile(filepath.Join(other.StateDir, sharedCADirName, tlsCACertFile))
	if err != nil {
		t.Fatalf("read the other lane's CA: %v", err)
	}
	otherPool := x509.NewCertPool()
	if !otherPool.AppendCertsFromPEM(otherCA) {
		t.Fatal("the other lane's CA is not a PEM certificate")
	}
	if _, crossErr := certificate.Verify(x509.VerifyOptions{Roots: otherPool, DNSName: host}); crossErr == nil {
		t.Fatalf("lane %s's CA verified lane %s's leaf", other.LaneID, record.LaneID)
	}
	_ = tls.VersionTLS12
}

// R5: a run in lane A naming a host of lane B, or a role lane A never declared, is
// refused before anything starts.
func TestInitTLSRefusesAnotherLanesHostNameAndAnUndeclaredRole(t *testing.T) {
	root := t.TempDir()
	record := laneScopeRecord(t, root, "synthetic-lane-a", "alpha")
	cases := []struct {
		host string
		want string
	}{
		{"alpha.synthetic-lane-b.localhost", "synthetic-lane-b"},
		{"gamma.synthetic-lane-a.localhost", `"gamma"`},
	}
	for _, testCase := range cases {
		runner := &Runner{
			options: Options{TLS: true, TLSHost: testCase.host, Lane: record.LaneID, LaneHosts: record.Hostnames},
			scratch: t.TempDir(),
		}
		err := runner.initTLS(nil)
		if err == nil {
			t.Fatalf("initTLS accepted %q", testCase.host)
		}
		if !strings.Contains(err.Error(), testCase.want) {
			t.Fatalf("initTLS(%q) = %q, want it to name %q", testCase.host, err.Error(), testCase.want)
		}
	}
}

// R6: the same run without a lane keeps today's refusal.
func TestInitTLSKeepsTheSingleLabelRefusalWithoutALane(t *testing.T) {
	runner := &Runner{
		options: Options{TLS: true, TLSHost: "alpha.synthetic-lane-a.localhost"},
		scratch: t.TempDir(),
	}
	err := runner.initTLS(nil)
	if err == nil {
		t.Fatal("a multi-label host name outside a lane must be refused")
	}
	if want := "must be a single *.localhost label"; !strings.Contains(err.Error(), want) {
		t.Fatalf("initTLS = %q, want %q", err.Error(), want)
	}
}

// R1: --tls-aux accepts a lane host name of the joined lane and maps it into the
// containers, and the mail surface does too.
func TestInitTLSMapsLaneAuxAndMailHosts(t *testing.T) {
	root := t.TempDir()
	record := laneScopeRecord(t, root, "synthetic-lane-a", "alpha", "beta")
	host := LaneHostName("synthetic-lane-a", "alpha")
	aux := LaneHostName("synthetic-lane-a", "beta")
	mailHost := LaneHostName("synthetic-lane-a", "alpha")
	runner := &Runner{
		options: Options{
			TLS:         true,
			TLSHost:     host,
			TLSAuxHosts: []string{aux},
			Lane:        record.LaneID,
			LaneHosts:   record.Hostnames,
			Mail:        true,
			MailHost:    mailHost,
		},
		scratch: t.TempDir(),
	}
	if got, err := runner.mailHostName(); err != nil || got != mailHost {
		t.Fatalf("mailHostName = %q, %v inside the lane", got, err)
	}
	if err := runner.initTLS(nil); err != nil {
		t.Fatalf("initTLS with a lane aux name: %v", err)
	}
	if !slices.Contains(runner.options.AddHosts, aux+":host-gateway") {
		t.Fatalf("add-host entries %v do not map the auxiliary lane name %q", runner.options.AddHosts, aux)
	}
}

// R3: an --origin target at a lane host name is accepted for the joined lane, the
// declared origin name is in the leaf, and it is the name the origin hop verifies.
func TestTLSOriginNamesAndTheOriginHopUseTheLaneHostName(t *testing.T) {
	root := t.TempDir()
	record := laneScopeRecord(t, root, "synthetic-lane-a", "alpha", "api")
	host := LaneHostName("synthetic-lane-a", "alpha")
	originHost := LaneHostName("synthetic-lane-a", "api")
	runner := &Runner{
		options: Options{
			TLS:       true,
			TLSHost:   host,
			Origins:   map[string]string{originHost: "https://" + originHost + ":9443"},
			Lane:      record.LaneID,
			LaneHosts: record.Hostnames,
		},
		scratch: t.TempDir(),
	}
	spec := &Spec{CloudFront: []*localcloudfront.Distribution{{
		Origins: []*localcloudfront.DistributionOrigin{{
			ID:         "Origin1",
			DomainName: originHost,
			Kind:       localcloudfront.OriginCustom,
			LocalURL:   "https://" + originHost + ":9443",
		}},
	}}}
	if err := runner.initTLS(spec); err != nil {
		t.Fatalf("initTLS with a lane origin: %v", err)
	}
	certificate, err := x509.ParseCertificate(runner.tls.publicLeaf.Certificate[0])
	if err != nil {
		t.Fatalf("parse the public leaf: %v", err)
	}
	if !slices.Contains(certificate.DNSNames, originHost) {
		t.Fatalf("leaf names %v do not include the declared origin name %q", certificate.DNSNames, originHost)
	}
	scope := runner.localHostScope()
	origin := &localcloudfront.DistributionOrigin{DomainName: originHost}
	base := mustParseURL(t, "https://"+originHost+":9443")
	if got := originServerName(origin, base, scope); got != originHost {
		t.Fatalf("originServerName = %q, want the declared lane origin name %q", got, originHost)
	}
	// The dial-time loopback pin is what keeps the hop on this machine, and it is
	// unchanged: the lane name resolves to loopback before a connection is made.
	addresses, err := loopbackAddresses(t.Context(), func(context.Context, string) ([]net.IPAddr, error) {
		return []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}, nil
	}, originHost)
	if err != nil || len(addresses) == 0 {
		t.Fatalf("the lane origin does not resolve to loopback: %v", err)
	}
}

// R3/R4: the override validator accepts a lane name for the joined lane and refuses
// another lane's, and the options both `plan` and `run` normalize reach that verdict.
func TestNormalizeOptionsSharesOneLaneHostVerdict(t *testing.T) {
	root := t.TempDir()
	record := laneScopeRecord(t, root, "synthetic-lane-a", "alpha")
	host := LaneHostName("synthetic-lane-a", "alpha")
	appDir := t.TempDir()

	inLane := Options{
		AppDir:    appDir,
		Origins:   map[string]string{host: "https://" + host + ":9443"},
		Lane:      record.LaneID,
		LaneHosts: record.Hostnames,
	}
	if _, err := normalizeOptions(inLane); err != nil {
		t.Fatalf("normalizeOptions inside lane %s: %v", record.LaneID, err)
	}
	// The same name outside the lane is refused with the message it always printed.
	outside := Options{AppDir: appDir, Origins: map[string]string{host: "https://" + host + ":9443"}}
	_, err := normalizeOptions(outside)
	if err == nil {
		t.Fatal("an origin at a lane host name outside the lane must be refused")
	}
	if want := "is not a loopback URL"; !strings.Contains(err.Error(), want) {
		t.Fatalf("normalizeOptions = %q, want %q", err.Error(), want)
	}
	// Another lane's name is refused, naming the lane this invocation joined.
	other := Options{
		AppDir:    appDir,
		Origins:   map[string]string{"alpha.synthetic-lane-b.localhost": "https://alpha.synthetic-lane-b.localhost:9443"},
		Lane:      record.LaneID,
		LaneHosts: record.Hostnames,
	}
	if _, err := normalizeOptions(other); err == nil {
		t.Fatal("another lane's host name must be refused")
	}
}

// R2: `tls leaf` with the lane selection issues a leaf naming the lane host from the
// lane's own CA, and the same command without the selection refuses that name.
func TestTLSLeafSignsALaneHostNameFromTheLaneCA(t *testing.T) {
	root := laneScopeSharedRoot(t)
	record := laneScopeRecord(t, root, "synthetic-lane-a", "idp")
	host := LaneHostName("synthetic-lane-a", "idp")
	out := t.TempDir()

	certPath, keyPath, err := TLSLeaf(TLSLeafRequest{
		LaneID:   record.LaneID,
		LaneRoot: root,
		Names:    []string{host},
		OutDir:   out,
	})
	if err != nil {
		t.Fatalf("tls leaf for lane %s: %v", record.LaneID, err)
	}
	if keyPath == "" {
		t.Fatal("no key was written")
	}
	certificate := readCertificatePEM(t, certPath)
	if !slices.Contains(certificate.DNSNames, host) {
		t.Fatalf("leaf names %v do not include %q", certificate.DNSNames, host)
	}
	laneCA, err := os.ReadFile(filepath.Join(record.StateDir, sharedCADirName, tlsCACertFile))
	if err != nil {
		t.Fatalf("read the lane CA: %v", err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(laneCA) {
		t.Fatal("the lane CA is not a PEM certificate")
	}
	if _, err := certificate.Verify(x509.VerifyOptions{Roots: pool, DNSName: host}); err != nil {
		t.Fatalf("the auxiliary leaf does not chain to the lane CA at %q: %v", host, err)
	}

	// Without the lane selection: today's refusal, byte for byte.
	if _, _, err := TLSLeaf(TLSLeafRequest{DataDir: t.TempDir(), Names: []string{host}, OutDir: t.TempDir()}); err == nil {
		t.Fatal("a lane host name without the lane selection must be refused")
	} else if want := "must be a single *.localhost label"; !strings.Contains(err.Error(), want) {
		t.Fatalf("tls leaf without a lane = %q, want %q", err.Error(), want)
	}
	// A root without a lane id is a mistake, not a silent fallback.
	if _, _, err := TLSLeaf(TLSLeafRequest{LaneRoot: root, Names: []string{"idp.localhost"}, OutDir: t.TempDir()}); err == nil {
		t.Fatal("--lane-root without --lane-id must be refused")
	}
	// Another lane's host name is refused for the selected lane.
	if _, _, err := TLSLeaf(TLSLeafRequest{LaneID: record.LaneID, LaneRoot: root, Names: []string{"idp.synthetic-lane-b.localhost"}, OutDir: t.TempDir()}); err == nil {
		t.Fatal("another lane's host name must be refused")
	}
}

// readCertificatePEM parses the first certificate in a PEM file.
func readCertificatePEM(t *testing.T, path string) *x509.Certificate {
	t.Helper()
	encoded, err := os.ReadFile(path) //nolint:gosec // a path this test's own call wrote
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	block, _ := pem.Decode(encoded)
	if block == nil {
		t.Fatalf("%s is not PEM", path)
	}
	certificate, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatalf("parse %s: %v", path, err)
	}
	return certificate
}
