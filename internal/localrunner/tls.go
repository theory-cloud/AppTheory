package localrunner

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Local TLS for the runner's public listeners.
//
// An opted-in run serves every public listener over HTTPS from a certificate
// that chains to a runner-generated local CA. The CA is an X.509 v3
// certificate with the basic constraints and key usage a CA needs
// (RFC 5280 section 4.2.1.9 and section 4.2.1.3):
// https://www.rfc-editor.org/rfc/rfc5280#section-4.2.1.9
// https://www.rfc-editor.org/rfc/rfc5280#section-4.2.1.3
//
// The public host name is a *.localhost name. OIDC issuers must use https
// (RFC 8414 section 2, https://www.rfc-editor.org/rfc/rfc8414#section-2), and a
// WebAuthn RP ID must be a valid domain that the caller origin is equal to or a
// registrable suffix of (https://www.w3.org/TR/webauthn-3/#rp-id). The
// `.localhost` name form is a secure context by definition:
// https://w3c.github.io/webappsec-secure-contexts/#is-origin-trustworthy
//
// The leaf validity stays below the 200-day cap the CA/Browser Forum Baseline
// Requirements put on subscriber certificates (section 6.3.2,
// https://cabforum.org/working-groups/server/baseline-requirements/requirements/),
// and the CA stays below the 825-day lifetime Apple documents for certificates
// it will trust (https://support.apple.com/en-us/103769). Neither limit is
// required for a locally trusted root; staying under both keeps the same CA
// acceptable to every browser that can install a local trust anchor.
const (
	// tlsDefaultHost is the public host every served listener answers at when
	// the run opts in. A client reaches it on the machine (macOS resolves the
	// whole *.localhost tree to loopback; systemd-resolved does the same on
	// Linux, RFC 6761 section 6.3) and inside a function container through the
	// runner's one add-host helper.
	// https://www.rfc-editor.org/rfc/rfc6761#section-6.3
	tlsDefaultHost = "app.localhost"

	// tlsLocalhostHost is the single-label secure-context name.
	tlsLocalhostHost = "localhost"

	// tlsTrustBundlePath is where every function container finds the run's
	// trust bundle. It is the same path the WebSocket management API's CA has
	// always used, so a run that serves both mounts one file.
	// https://docs.aws.amazon.com/lambda/latest/dg/configuration-envvars.html
	tlsTrustBundlePath = "/etc/apptheory-local/ca.pem"

	tlsCADirName = "tls"
	// sharedCADirName is the CA's directory inside a --shared-dir, beside the
	// IAM plane's "iam" directory.
	sharedCADirName = "ca"
	tlsCACertFile   = "ca.pem"
	tlsCAKeyFile    = "ca-key.pem"
	tlsLockFile     = "ca.lock"

	// tlsCAValidity and tlsLeafValidity are the documented lifetimes. The leaf
	// stays under the 200-day cap the CA/Browser Forum Baseline Requirements put
	// on subscriber certificates from 2026-03-15 (section 6.3.2), and the CA
	// stays under the 825-day lifetime Apple documents for TLS server
	// certificates. Neither limit binds a locally trusted root; staying under
	// both keeps the same CA acceptable to every browser that can install a
	// local trust anchor.
	// https://cabforum.org/working-groups/server/baseline-requirements/requirements/
	// https://support.apple.com/en-us/103769
	tlsCAValidity   = 825 * 24 * time.Hour
	tlsLeafValidity = 197 * 24 * time.Hour
)

// tlsTrustEnvironment is the trust-anchor variables one runtime reads, chosen
// per runtime instead of handed to every container. The set matters: the AWS
// SDK for Go v2 reads AWS_CA_BUNDLE during config loading and applies it only
// through its own buildable client, so a handler that supplies its own
// *http.Client (the shape a table mapper such as DynamORM uses) fails to load
// its config at all:
//
//	unable to add custom RootCAs HTTPClient, has no WithTransportOptions, *http.Client
//
// See resolveCustomCABundle in the pinned SDK:
// https://github.com/aws/aws-sdk-go-v2/blob/config/v1.33.13/config/resolve.go
//
// Go does not need that variable. crypto/x509 loads SSL_CERT_FILE into the
// system pool, which is what a default transport (and therefore a
// caller-supplied &http.Client{}) verifies against:
// https://pkg.go.dev/crypto/x509#SystemCertPool
//
// Node reads NODE_EXTRA_CA_CERTS, which the process adds to its default trust
// store at startup; the AWS SDK for JavaScript v3 uses Node's TLS stack and
// reads no CA-bundle variable of its own.
// https://nodejs.org/api/cli.html#node_extra_ca_certsfile
//
// Python's boto3/botocore read AWS_CA_BUNDLE and apply it through their own
// HTTP session (there is no caller-supplied-client failure path), requests
// reads REQUESTS_CA_BUNDLE, and ssl.create_default_context reads SSL_CERT_FILE
// through OpenSSL.
// https://docs.aws.amazon.com/sdkref/latest/guide/feature-custom-trust-store.html
// https://requests.readthedocs.io/en/latest/user/advanced/#ssl-cert-verification
// https://docs.python.org/3/library/ssl.html#ssl.create_default_context
//
// CURL_CA_BUNDLE is in every set because curl is a subprocess a handler can
// start on any runtime. https://curl.se/docs/manpage.html#--cacert
var (
	tlsTrustGo     = []string{"SSL_CERT_FILE", "CURL_CA_BUNDLE"}
	tlsTrustNode   = []string{"NODE_EXTRA_CA_CERTS", "CURL_CA_BUNDLE"}
	tlsTrustPython = []string{"SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "AWS_CA_BUNDLE", "CURL_CA_BUNDLE"}
	// tlsTrustImageFunction is the union a container-image function receives:
	// it declares no runtime, so the runner keeps handing it every variable
	// the pinned runtimes read, exactly as before the per-runtime split.
	tlsTrustImageFunction = []string{
		"AWS_CA_BUNDLE",
		"SSL_CERT_FILE",
		"NODE_EXTRA_CA_CERTS",
		"REQUESTS_CA_BUNDLE",
		"CURL_CA_BUNDLE",
	}
)

// tlsTrustEnvironment returns the variables one image class receives. An
// empty class is a container-image function, which declares no runtime: it gets
// the union of every runtime's variables, because the runner cannot know which
// runtime the image speaks.
func tlsTrustEnvironment(class string) []string {
	switch class {
	case imageClassGo:
		return tlsTrustGo
	case imageClassNode:
		return tlsTrustNode
	case imageClassPython:
		return tlsTrustPython
	default:
		return tlsTrustImageFunction
	}
}

// peerHostNames returns the normalized, deduplicated co-resident host names a
// run maps into its function containers, without its own host.
func (r *Runner) peerHostNames() []string {
	host := strings.ToLower(strings.TrimSpace(r.options.TLSHost))
	if host == "" {
		host = tlsDefaultHost
	}
	seen := map[string]bool{host: true}
	out := make([]string, 0, len(r.options.PeerHosts))
	for _, entry := range r.options.PeerHosts {
		name := strings.ToLower(strings.TrimSpace(entry))
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
	}
	return out
}

// localTLS is one run's certificate authority and the leaf certificates the
// public listeners present.
type localTLS struct {
	// dir holds the CA. It is 0700; the key inside it is 0600.
	dir       string
	caPath    string
	caKeyPath string
	host      string

	caPEM  []byte
	caKey  *ecdsa.PrivateKey
	caCert *x509.Certificate

	// publicLeaf is the certificate every public listener presents. One leaf
	// covers the run host plus loopback addresses, so a client that connects by
	// name or by IP verifies the same chain.
	publicLeaf    tls.Certificate
	publicLeafPEM []byte
	leafKey       *ecdsa.PrivateKey
}

// laneHostScope is the host-name scope of an invocation joined to a lane: the
// names that lane's record declares, and nothing else. It is the only widening
// `validateTLSHost` accepts, it is built from the lane record the contract
// defines (never from a flag), and an invocation outside a lane has none, so
// today's single-label rule is exactly what a run without `--lane` gets.
type laneHostScope struct {
	// lane is the identifier of the lane the invocation joined.
	lane string
	// names is the lane record's `hostnames`, the roles it declared.
	names map[string]bool
}

// laneHostScopeFor builds the scope of an invocation joined to laneID from the
// host names its record declares. It returns nil when there is no lane, which
// is the shape that keeps the single-label rule unchanged.
func laneHostScopeFor(laneID string, hostnames []string) *laneHostScope {
	laneID = strings.TrimSpace(laneID)
	if laneID == "" || len(hostnames) == 0 {
		return nil
	}
	scope := &laneHostScope{lane: laneID, names: make(map[string]bool, len(hostnames))}
	for _, name := range hostnames {
		if trimmed := strings.ToLower(strings.TrimSpace(name)); trimmed != "" {
			scope.names[trimmed] = true
		}
	}
	return scope
}

// localHostScope is the host-name scope these options carry: the host names the
// joined lane's record declares. Options outside a lane return nil, which is the
// shape that keeps the single-label rule unchanged.
func (options Options) localHostScope() *laneHostScope {
	return laneHostScopeFor(options.Lane, options.LaneHosts)
}

// declares reports whether the lane's record names host.
func (s *laneHostScope) declares(host string) bool {
	return s != nil && s.names[host]
}

// validateTLSHost rejects a public host that cannot be an OIDC issuer and a
// WebAuthn RP ID. It must be `localhost` or a `*.localhost` DNS name: no port,
// no scheme, no IP literal, no other domain.
//
// The one multi-label form it accepts is a lane's own name,
// `<role>.<lane>.localhost`, and only when scope is the lane the invocation
// joined and that lane's record declares the name (contract
// `local-harness-lane` v0.1 rule L1). The reason the single-label rule exists
// holds for that form: the name is still inside the loopback namespace RFC 6761
// section 6.3 reserves, the lane label is the lane identifier the contract
// defines, nothing is resolved through a hosts-file edit, and the origin hop
// keeps its dial-time loopback pin (loopbackDialContext).
// https://www.rfc-editor.org/rfc/rfc6761#section-6.3
func validateTLSHost(host string, scope *laneHostScope) error {
	host = strings.TrimSpace(host)
	if host == "" {
		return errors.New("the local TLS host must not be empty")
	}
	if host != strings.ToLower(host) {
		return fmt.Errorf("the local TLS host %q must be lower case", host)
	}
	if host == tlsLocalhostHost {
		return nil
	}
	if !strings.HasSuffix(host, ".localhost") {
		return fmt.Errorf("the local TLS host %q must be localhost or a *.localhost name", host)
	}
	label := strings.TrimSuffix(host, ".localhost")
	if label == "" {
		return fmt.Errorf("the local TLS host %q must be a single *.localhost label", host)
	}
	if !strings.Contains(label, ".") {
		return validateLocalLabel(host, label)
	}
	// A multi-label name is the lane form or nothing. Everything refused before
	// this change is refused with the message it always printed.
	role, laneID, shaped := splitLaneHostName(label)
	if !shaped || scope == nil {
		return fmt.Errorf("the local TLS host %q must be a single *.localhost label", host)
	}
	if laneID != scope.lane {
		return fmt.Errorf(
			"the local TLS host %q is a host name of lane %s, but this invocation joined lane %s: a lane's host names belong to that lane",
			host, laneID, scope.lane)
	}
	if !scope.declares(host) {
		return fmt.Errorf(
			"lane %s does not declare role %q, so the local TLS host %q is not one of its host names: declare the role at lane up or name a role the lane declares",
			scope.lane, role, host)
	}
	return nil
}

// validateLocalLabel checks the single `*.localhost` label's shape.
func validateLocalLabel(host, label string) error {
	for _, char := range label {
		switch {
		case char >= 'a' && char <= 'z', char >= '0' && char <= '9', char == '-':
		default:
			return fmt.Errorf("the local TLS host %q has an invalid character %q", host, char)
		}
	}
	if strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
		return fmt.Errorf("the local TLS host %q has a leading or trailing hyphen", host)
	}
	return nil
}

// splitLaneHostName splits `<role>.<lane>` and reports whether both parts are
// names the contract defines. A label with more than two parts is not the lane
// form.
func splitLaneHostName(label string) (string, string, bool) {
	role, laneID, found := strings.Cut(label, ".")
	if !found || strings.Contains(laneID, ".") {
		return "", "", false
	}
	if !LaneRoleValid(role) || !LaneIDValid(laneID) {
		return "", "", false
	}
	return role, laneID, true
}

// tlsPlan is the verdict the run's TLS flags reach, before anything is created:
// whether the run serves TLS at all, the public host it serves, the auxiliary
// names it maps, and the mail surface's host. Plan reaches it without a CA, a
// listener or a container, which is what lets a plan preview a TLS run and agree
// with the run it previews.
type tlsPlan struct {
	enabled  bool
	public   bool
	host     string
	aux      []string
	mailHost string
}

// planTLS validates every name the run's TLS flags carry against the one host
// validator. It is the only place that decides the verdict, so `plan` and `run`
// cannot disagree: initTLS calls it before it creates a CA, and Plan calls it
// before it prints anything.
func (r *Runner) planTLS(spec *Spec) (tlsPlan, error) {
	plan := tlsPlan{public: r.options.TLS}
	plan.enabled = plan.public || specNeedsInternalHTTPS(spec) || r.options.Mail
	if !plan.enabled {
		return plan, nil
	}
	host := strings.ToLower(strings.TrimSpace(r.options.TLSHost))
	if host == "" {
		host = tlsDefaultHost
	}
	// The scope a run joined to a lane validates against: that lane's own host
	// names. A run outside a lane has none, so it validates exactly as before.
	scope := r.localHostScope()
	if plan.public {
		if err := validateTLSHost(host, scope); err != nil {
			return plan, err
		}
		plan.host = host
	}
	if r.options.Mail {
		mailHost, mailErr := r.mailHostName()
		if mailErr != nil {
			return plan, mailErr
		}
		plan.mailHost = mailHost
	}
	for _, name := range r.options.TLSAuxHosts {
		trimmed := strings.ToLower(strings.TrimSpace(name))
		if trimmed == "" || trimmed == host {
			continue
		}
		if err := validateTLSHost(trimmed, scope); err != nil {
			return plan, fmt.Errorf("--tls-aux %q: %w", name, err)
		}
		plan.aux = append(plan.aux, trimmed)
	}
	return plan, nil
}

// initTLS creates or reuses the run's local CA. When the run opted in it also
// prepares the public leaf and maps the public host into every function
// container through the one add-host helper, so a handler reaches the same
// https URL a browser uses. A run that needs only an internal HTTPS endpoint
// (a CloudFormation custom resource reports its result over https) still gets
// the CA and the mounted trust bundle, but its public listeners stay on plain
// HTTP and no public host is mapped.
//
//nolint:gocyclo,gocognit // one branch per opt-in combination.
func (r *Runner) initTLS(spec *Spec) error {
	plan, err := r.planTLS(spec)
	if err != nil {
		return err
	}
	if !plan.enabled {
		return nil
	}
	public := plan.public
	host := plan.host
	scope := r.localHostScope()
	// A co-resident run shares one CA with its peers, so a function in one run
	// verifies the leaves another run serves. The shared directory is the same
	// one the IAM plane uses, and the CA sits beside it:
	//
	//	<shared-dir>/iam/...   the shared IAM plane
	//	<shared-dir>/ca/       the shared CA (ca.pem, ca-key.pem, trust-bundle.pem)
	//
	// A run without --shared-dir keeps today's location exactly. tlsCAStateDir is
	// the one place that decides, and the `tls ca|leaf` commands resolve through
	// it too, so an auxiliary service can never be signed by a CA no run loads.
	dir, persistent, err := tlsCAStateDir(r.scratch, r.dataDir, r.options.SharedDir)
	if err != nil {
		return err
	}
	state, err := newLocalCASigner(dir)
	if err != nil {
		return err
	}
	if public {
		state.host = host
		if leafErr := state.issuePublicLeaf(tlsOriginNames(spec, scope), scope); leafErr != nil {
			return leafErr
		}
	}
	r.tls = state
	r.publicTLS = public
	bundle, err := r.writeTLSTrustBundle()
	if err != nil {
		return err
	}
	r.tlsBundlePath = bundle
	validity := "ephemeral"
	if persistent {
		validity = "persistent"
	}
	if !public {
		r.logf("local TLS: internal control endpoints only; CA %s (%s); trust bundle %s", state.caPath, validity, bundle)
		return nil
	}
	if public {
		r.addHostEntry(host)
	}
	if r.options.Mail {
		mailHost := plan.mailHost
		r.addHostEntry(mailHost)
		if !public {
			// The mail surface is the run's only HTTPS listener; reporting its
			// host keeps describe honest without turning public TLS on.
			state.host = mailHost
		}
	}
	auxiliary := make([]string, 0, len(plan.aux))
	for _, trimmed := range plan.aux {
		r.addHostEntry(trimmed)
		auxiliary = append(auxiliary, trimmed)
	}
	// A co-resident run's public host is mapped exactly like the run's own: a
	// container reaches it at the same host address, and the shared CA verifies
	// the sibling's leaf.
	peers := r.peerHostNames()
	for _, name := range peers {
		r.addHostEntry(name)
	}
	if public {
		r.logf("local TLS: https://%s for every public listener; CA %s (%s); trust bundle %s", host, state.caPath, validity, bundle)
	} else {
		r.logf("local TLS: CA %s (%s) for the mail surface; trust bundle %s", state.caPath, validity, bundle)
	}
	if len(auxiliary) > 0 {
		r.logf("local TLS: auxiliary host names mapped into function containers: %s", strings.Join(auxiliary, ", "))
	}
	if len(peers) > 0 {
		r.logf("local TLS: co-resident host names mapped into function containers: %s", strings.Join(peers, ", "))
	}
	return nil
}

// newLocalTLS loads the CA in dir, creating it on first use, and issues the
// public leaf. A CA that exists is reused byte for byte, so a browser or an
// identity provider that trusted run 1 still trusts run 2. originNames are the
// distribution origins a CloudFront hop has to verify against the declared
// origin domain name, which is the name CloudFront's certificate rule uses.
func newLocalTLS(dir, host string, originNames ...string) (*localTLS, error) {
	// No lane scope: this constructor loads a CA for a caller that names its own
	// host, so it accepts exactly the names it accepted before a run could join
	// a lane.
	if err := validateTLSHost(host, nil); err != nil {
		return nil, err
	}
	state, err := newLocalCASigner(dir)
	if err != nil {
		return nil, err
	}
	state.host = host
	if err := state.issuePublicLeaf(originNames, nil); err != nil {
		return nil, err
	}
	return state, nil
}

// localHostScope is the host-name scope this run joined a lane with. A run
// outside a lane returns nil, so the single-label rule stays the whole rule.
func (r *Runner) localHostScope() *laneHostScope {
	return r.options.localHostScope()
}

// newLocalCASigner loads or creates the CA in dir and returns the signer. It
// issues no leaf; the `tls ca` command and an auxiliary-service leaf both use
// it.
func newLocalCASigner(dir string) (*localTLS, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create the local TLS directory %s: %w", dir, err)
	}
	// MkdirAll leaves an existing directory's mode alone.
	if err := os.Chmod(dir, 0o700); err != nil { //nolint:gosec // the CA key lives here
		return nil, fmt.Errorf("make the local TLS directory %s private: %w", dir, err)
	}
	state := &localTLS{
		dir:       dir,
		caPath:    filepath.Join(dir, tlsCACertFile),
		caKeyPath: filepath.Join(dir, tlsCAKeyFile),
	}
	if err := state.loadOrCreateCA(); err != nil {
		return nil, err
	}
	return state, nil
}

// loadOrCreateCA reuses an existing CA or creates one. A malformed or expired
// CA fails closed: regenerating silently would invalidate a trust decision the
// caller already made.
func (s *localTLS) loadOrCreateCA() error {
	certPEM, certErr := os.ReadFile(s.caPath) //nolint:gosec // the caller owns the run directory
	keyPEM, keyErr := os.ReadFile(s.caKeyPath)
	switch {
	case certErr == nil && keyErr == nil:
		return s.loadCA(certPEM, keyPEM)
	case os.IsNotExist(certErr) && os.IsNotExist(keyErr):
		return s.createCA()
	case certErr != nil && !os.IsNotExist(certErr):
		return fmt.Errorf("read the local CA certificate %s: %w", s.caPath, certErr)
	case keyErr != nil && !os.IsNotExist(keyErr):
		return fmt.Errorf("read the local CA key %s: %w", s.caKeyPath, keyErr)
	default:
		// One file exists. A co-resident run may be in the middle of creating
		// the shared CA, so serialize through the lock and re-read there
		// instead of failing on a half-written pair.
		return s.createCA()
	}
}

// loadCA parses a complete pair and applies the CA's expiry rule.
func (s *localTLS) loadCA(certPEM, keyPEM []byte) error {
	caCert, caKey, err := parseCA(certPEM, keyPEM)
	if err != nil {
		return fmt.Errorf("load the local CA in %s: %w", s.dir, err)
	}
	if time.Now().After(caCert.NotAfter) {
		return fmt.Errorf("the local CA in %s expired on %s; remove %s to create a new one", s.dir, caCert.NotAfter.UTC().Format(time.RFC3339), s.dir)
	}
	s.caPEM, s.caCert, s.caKey = certPEM, caCert, caKey
	return nil
}

// parseCA parses the certificate and key and proves they belong together.
func parseCA(certPEM, keyPEM []byte) (*x509.Certificate, *ecdsa.PrivateKey, error) {
	block, _ := pem.Decode(certPEM)
	if block == nil || block.Type != "CERTIFICATE" {
		return nil, nil, errors.New("the CA certificate is not a PEM certificate")
	}
	caCert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil, nil, fmt.Errorf("parse the CA certificate: %w", err)
	}
	if !caCert.IsCA {
		return nil, nil, errors.New("the CA certificate does not set the CA basic constraint")
	}
	keyBlock, _ := pem.Decode(keyPEM)
	if keyBlock == nil || keyBlock.Type != "EC PRIVATE KEY" {
		return nil, nil, errors.New("the CA key is not a PEM EC private key")
	}
	caKey, err := x509.ParseECPrivateKey(keyBlock.Bytes)
	if err != nil {
		return nil, nil, fmt.Errorf("parse the CA key: %w", err)
	}
	if !caKey.PublicKey.Equal(caCert.PublicKey) {
		return nil, nil, errors.New("the CA key does not match the CA certificate")
	}
	return caCert, caKey, nil
}

// createCA generates the run's CA once and writes it with the documented
// permissions. A lock file serializes two runs that share one --data-dir.
func (s *localTLS) createCA() error {
	unlock, err := lockTLSDirectory(s.dir)
	if err != nil {
		return err
	}
	defer unlock()
	// Another run may have created the CA while this one waited.
	certPEM, certErr := os.ReadFile(s.caPath) //nolint:gosec // the caller owns the run directory
	keyPEM, keyErr := os.ReadFile(s.caKeyPath)
	if certErr == nil && keyErr == nil {
		return s.loadCA(certPEM, keyPEM)
	}
	// A half pair is not a creation race any more: the lock is held, so no
	// sibling is writing. Replacing it would invalidate a trust decision the
	// caller already made, so it fails closed.
	if certErr == nil {
		return fmt.Errorf("the local CA key %s is missing beside %s; remove %s to create a new CA", s.caKeyPath, s.caPath, s.dir)
	}
	if keyErr == nil {
		return fmt.Errorf("the local CA certificate %s is missing beside %s; remove %s to create a new CA", s.caPath, s.caKeyPath, s.dir)
	}

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return fmt.Errorf("generate the local CA key: %w", err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return fmt.Errorf("generate the local CA serial: %w", err)
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName:   "AppTheory Local Development CA",
			Organization: []string{"AppTheory local runner"},
		},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(tlsCAValidity),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign | x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLen:            0,
		MaxPathLenZero:        true,
		SubjectKeyId:          publicKeyID(&key.PublicKey),
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return fmt.Errorf("create the local CA certificate: %w", err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return fmt.Errorf("marshal the local CA key: %w", err)
	}
	certPEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM = pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	caCert, err := x509.ParseCertificate(der)
	if err != nil {
		return fmt.Errorf("parse the created CA certificate: %w", err)
	}
	if err := writePrivateFile(s.caKeyPath, keyPEM); err != nil {
		return err
	}
	if err := os.WriteFile(s.caPath, certPEM, 0o644); err != nil { //nolint:gosec // a CA certificate is public
		return fmt.Errorf("write the local CA certificate %s: %w", s.caPath, err)
	}
	s.caPEM, s.caCert, s.caKey = certPEM, caCert, key
	return nil
}

// lockTLSDirectory takes an exclusive lock file next to the CA. It is released
// when the returned function runs. A lock left by a crashed run is removed once
// it is older than two minutes.
func lockTLSDirectory(dir string) (func(), error) {
	path := filepath.Join(dir, tlsLockFile)
	deadline := time.Now().Add(10 * time.Second)
	for {
		file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600) //nolint:gosec // the lock file holds no secret
		if err == nil {
			_ = file.Close()                           //nolint:errcheck // the lock is the file's existence
			return func() { _ = os.Remove(path) }, nil //nolint:errcheck // best-effort unlock
		}
		if !os.IsExist(err) {
			return nil, fmt.Errorf("lock the local TLS directory %s: %w", dir, err)
		}
		if info, statErr := os.Stat(path); statErr == nil && time.Since(info.ModTime()) > 2*time.Minute {
			_ = os.Remove(path) //nolint:errcheck // a crashed run left the lock
			continue
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("the local TLS directory %s is locked by another run (%s exists)", dir, path)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// issuePublicLeaf issues the certificate the run's public listeners present.
// It names the run host, every declared CloudFront origin domain that is a
// local name, and both loopback addresses, so a browser, curl, a Go, Node or
// Python client, and the runner's own CloudFront origin hop all verify the
// same chain.
func (s *localTLS) issuePublicLeaf(originNames []string, scope *laneHostScope) error {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return fmt.Errorf("generate the local TLS leaf key: %w", err)
	}
	names := []string{s.host}
	seen := map[string]bool{s.host: true}
	for _, name := range originNames {
		name = strings.ToLower(strings.TrimSpace(name))
		if name == "" || seen[name] {
			continue
		}
		if nameErr := validateTLSHost(name, scope); nameErr != nil {
			// An origin domain outside the local name space keeps the run
			// certificate it has; the origin hop verifies the mapped host
			// instead. Signing an arbitrary public name with a local CA is not
			// something this runner does.
			continue
		}
		seen[name] = true
		names = append(names, name)
	}
	certPEM, keyPEM, err := s.issueLeaf(key, names, []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")})
	if err != nil {
		return err
	}
	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return fmt.Errorf("load the local TLS leaf: %w", err)
	}
	s.publicLeaf, s.publicLeafPEM, s.leafKey = pair, certPEM, key
	return nil
}

// issueCertificate issues one leaf for an explicit set of names. The WebSocket
// management API and an auxiliary service use it.
func (s *localTLS) issueCertificate(names []string, ips []net.IP) (tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("generate a local TLS key: %w", err)
	}
	certPEM, keyPEM, err := s.issueLeaf(key, names, ips)
	if err != nil {
		return tls.Certificate{}, err
	}
	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("load a local TLS certificate: %w", err)
	}
	return pair, nil
}

// issueLeaf signs one server certificate with the CA key.
func (s *localTLS) issueLeaf(key *ecdsa.PrivateKey, names []string, ips []net.IP) ([]byte, []byte, error) {
	if len(names) == 0 {
		return nil, nil, errors.New("a local TLS certificate needs at least one DNS name")
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, nil, fmt.Errorf("generate a local TLS serial: %w", err)
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName:   names[0],
			Organization: []string{"AppTheory local runner"},
		},
		NotBefore:      now.Add(-time.Hour),
		NotAfter:       now.Add(tlsLeafValidity),
		KeyUsage:       x509.KeyUsageDigitalSignature,
		ExtKeyUsage:    []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:       append([]string(nil), names...),
		IPAddresses:    append([]net.IP(nil), ips...),
		SubjectKeyId:   publicKeyID(&key.PublicKey),
		AuthorityKeyId: s.caCert.SubjectKeyId,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, s.caCert, &key.PublicKey, s.caKey)
	if err != nil {
		return nil, nil, fmt.Errorf("create a local TLS certificate: %w", err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return nil, nil, fmt.Errorf("marshal a local TLS key: %w", err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	return certPEM, keyPEM, nil
}

// publicURL is the URL a person or a browser uses for one served listener.
func (r *Runner) publicURL(port int) string {
	if r.tls == nil || !r.publicTLS {
		return fmt.Sprintf("http://127.0.0.1:%d", port)
	}
	return fmt.Sprintf("https://%s:%d", r.tls.host, port)
}

// tlsWebSocketURL is the ws/wss URL of one WebSocket API.
func (r *Runner) tlsWebSocketURL(port int, stage string) string {
	if r.tls == nil || !r.publicTLS {
		return fmt.Sprintf("ws://127.0.0.1:%d/%s", port, stage)
	}
	return fmt.Sprintf("wss://%s:%d/%s", r.tls.host, port, stage)
}

// serverTLSConfig is the TLS configuration one public listener serves. It is
// nil when the run did not opt in, which keeps the plain-HTTP listener
// byte-for-byte identical.
func (r *Runner) serverTLSConfig() *tls.Config {
	if r.tls == nil || !r.publicTLS {
		// A run that created the CA only for its internal HTTPS endpoints keeps
		// every public listener on plain HTTP.
		return nil
	}
	return &tls.Config{
		Certificates: []tls.Certificate{r.tls.publicLeaf},
		MinVersion:   tls.VersionTLS12,
		// HTTP/2 is negotiated when the client offers it; ServeTLS adds h2 to
		// NextProtos. An explicit list documents the intent and keeps an
		// intervening TLS config from dropping it.
		NextProtos: []string{"h2", "http/1.1"},
	}
}

// tlsTrustMounts mounts the run's CA into a function container. The path is the
// one every tlsTrustEnvironment variable points at.
func (r *Runner) tlsTrustMounts() []string {
	if r.tls == nil {
		return nil
	}
	return []string{r.tls.caPath + ":" + tlsTrustBundlePath + ":ro"}
}

// writeTLSTrustBundle copies the CA certificate to a stable, world-readable
// path under the run directory. The session reports it, and docs explain how a
// host client (curl, Go, Node, Python) points at it.
func (r *Runner) writeTLSTrustBundle() (string, error) {
	if r.tls == nil {
		return "", nil
	}
	path := filepath.Join(r.tls.dir, "trust-bundle.pem")
	if err := writePublicFileAtomic(path, r.tls.caPEM); err != nil {
		return "", fmt.Errorf("write the local TLS trust bundle %s: %w", path, err)
	}
	return path, nil
}

// writePublicFileAtomic replaces a world-readable file through a rename, so a
// co-resident run reading the shared trust bundle never sees a partial write.
func writePublicFileAtomic(path string, contents []byte) error {
	temp, err := os.CreateTemp(filepath.Dir(path), ".trust-bundle-*")
	if err != nil {
		return err
	}
	name := temp.Name()
	defer func() { _ = os.Remove(name) }() //nolint:errcheck // best effort after a failed rename
	if _, err := temp.Write(contents); err != nil {
		_ = temp.Close() //nolint:errcheck // the write already failed
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(name, 0o644); err != nil { //nolint:gosec // a CA certificate is public
		return err
	}
	return os.Rename(name, path)
}

// publicKeyID is the RFC 5280 section 4.2.1.2 method 1 key identifier: the
// SHA-256 of the subject public key bits.
// https://www.rfc-editor.org/rfc/rfc5280#section-4.2.1.2
func publicKeyID(public *ecdsa.PublicKey) []byte {
	der, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		return nil
	}
	sum := sha256.Sum256(der)
	return sum[:]
}

// writePrivateFile writes a key with 0600 from the first byte.
//
// The file is created in the destination directory with its final mode, filled,
// synced, and only then renamed into place, so a reader never observes a
// partially written or more broadly readable key and a crash cannot leave one
// behind at the umask default (THE-3780 row 05, F4).
func writePrivateFile(path string, contents []byte) error {
	directory := filepath.Dir(path)
	file, err := os.CreateTemp(directory, "."+filepath.Base(path)+".*")
	if err != nil {
		return fmt.Errorf("write %s: %w", path, err)
	}
	temporary := file.Name()
	cleanup := func() {
		_ = file.Close()         //nolint:errcheck // the reported error is the caller's
		_ = os.Remove(temporary) //nolint:errcheck // best-effort removal of our own temporary
	}
	if err := file.Chmod(0o600); err != nil { //nolint:gosec // a private key file
		cleanup()
		return fmt.Errorf("write %s: %w", path, err)
	}
	if _, err := file.Write(contents); err != nil {
		cleanup()
		return fmt.Errorf("write %s: %w", path, err)
	}
	if err := file.Sync(); err != nil {
		cleanup()
		return fmt.Errorf("write %s: %w", path, err)
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(temporary) //nolint:errcheck // best-effort removal of our own temporary
		return fmt.Errorf("write %s: %w", path, err)
	}
	if err := os.Rename(temporary, path); err != nil {
		_ = os.Remove(temporary) //nolint:errcheck // best-effort removal of our own temporary
		return fmt.Errorf("write %s: %w", path, err)
	}
	return nil
}
