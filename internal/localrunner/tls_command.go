package localrunner

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
)

// Auxiliary-service certificates.
//
// An app-supplied auxiliary service (the first consumer is a local OIDC test
// IdP) can get a server certificate from the same CA an opted-in run uses, so a
// browser and a function container reach it over HTTPS and verify it with the
// run's trust bundle. `apptheory-local tls leaf` is the documented command; it
// requires the run's CA location because the CA must outlive a single run and be
// the same CA `apptheory-local run --tls` loads.
//
// The location is resolved by tlsCAStateDir, which every caller uses: the run
// (initTLS) and the two commands. Two resolutions would let the command sign an
// auxiliary service's certificate with a CA no run trusts.
//
// The command prints file paths, never key material.

// TLSCA creates or loads the local CA for a run's data directory and returns the
// certificate and key paths. An optional shared directory names the directory a
// co-resident run passes as --shared-dir; the CA is then <shared-dir>/ca, which
// is the CA those runs already trust.
func TLSCA(dataDir string, sharedDir ...string) (string, string, error) {
	state, err := openLocalCA(dataDir, sharedDir...)
	if err != nil {
		return "", "", err
	}
	return state.caPath, state.caKeyPath, nil
}

// TLSLeafRequest states one auxiliary-service certificate: the names it must
// cover, where its files go, and which CA signs it.
type TLSLeafRequest struct {
	// Names are the `*.localhost` names the certificate must cover.
	Names []string
	// OutDir receives cert.pem and key.pem.
	OutDir string
	// DataDir keeps the CA a run outside a lane loads.
	DataDir string
	// SharedDir names the directory co-resident runs share; its <SharedDir>/ca
	// is the CA every run loads.
	SharedDir string
	// LaneID selects the lane the auxiliary service belongs to. With it the names
	// may be that lane's declared host names, and the CA is the lane's own state
	// directory unless SharedDir is given. Empty means no lane selection: only
	// the single-label form is accepted and the CA resolves from DataDir and
	// SharedDir exactly as before.
	LaneID string
	// LaneRoot is the directory lanes live under.
	LaneRoot string
}

// TLSLeaf issues a server certificate for the given names from the CA the run at
// the request's directories uses. It writes cert.pem and key.pem into OutDir and
// returns their paths.
func TLSLeaf(req TLSLeafRequest) (string, string, error) {
	if strings.TrimSpace(req.OutDir) == "" {
		return "", "", errors.New("an output directory is required (--out)")
	}
	scope, dataDir, sharedDir, err := tlsLeafScope(req)
	if err != nil {
		return "", "", err
	}
	normalized := make([]string, 0, len(req.Names))
	seen := map[string]struct{}{}
	for _, name := range req.Names {
		name = strings.ToLower(strings.TrimSpace(name))
		if nameErr := validateTLSHost(name, scope); nameErr != nil {
			return "", "", nameErr
		}
		if _, ok := seen[name]; ok {
			continue
		}
		seen[name] = struct{}{}
		normalized = append(normalized, name)
	}
	if len(normalized) == 0 {
		return "", "", errors.New("at least one --name is required")
	}
	outDir := req.OutDir
	state, err := openLocalCA(dataDir, sharedDir)
	if err != nil {
		return "", "", err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return "", "", fmt.Errorf("generate the auxiliary certificate key: %w", err)
	}
	certPEM, keyPEM, err := state.issueLeaf(key, normalized, []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")})
	if err != nil {
		return "", "", err
	}
	if err := os.MkdirAll(outDir, 0o700); err != nil {
		return "", "", fmt.Errorf("create the certificate directory %s: %w", outDir, err)
	}
	certPath := filepath.Join(outDir, "cert.pem")
	keyPath := filepath.Join(outDir, "key.pem")
	if err := os.WriteFile(certPath, certPEM, 0o644); err != nil { //nolint:gosec // a server certificate is public
		return "", "", fmt.Errorf("write %s: %w", certPath, err)
	}
	if err := writePrivateFile(keyPath, keyPEM); err != nil {
		return "", "", err
	}
	return certPath, keyPath, nil
}

// tlsLeafScope resolves one `tls leaf`'s name scope and CA directory. A lane
// selection makes the lane record's declared host names the names the leaf may
// carry, and the lane's own state directory the CA that signs it, so an
// auxiliary service in a lane is signed by the CA every run in that lane loads.
// Without a lane selection the returned scope is nil and the directory is the
// caller's data directory, exactly as before.
func tlsLeafScope(req TLSLeafRequest) (*laneHostScope, string, string, error) {
	laneID := strings.TrimSpace(req.LaneID)
	if laneID == "" {
		if strings.TrimSpace(req.LaneRoot) != "" {
			return nil, "", "", errors.New("--lane-root needs --lane-id: the root is where the named lane is read from")
		}
		return nil, req.DataDir, req.SharedDir, nil
	}
	lane, err := LoadLane(req.LaneRoot, laneID)
	if err != nil {
		return nil, "", "", err
	}
	// The lane's own CA is the one every run joined to the lane loads: the lane
	// hands its state directory to those runs as --shared-dir, so the CA is
	// <state-dir>/ca, not a second trust root beside it. An explicit --shared-dir
	// still names the directory, because that is the flag a co-resident harness
	// already passes.
	sharedDir := strings.TrimSpace(req.SharedDir)
	if sharedDir == "" {
		sharedDir = lane.StateDir
	}
	return laneHostScopeFor(lane.LaneID, lane.Hostnames), req.DataDir, sharedDir, nil
}

// tlsCAStateDir is the one decision about where a CA lives, for a run and for
// the commands that sign beside it:
//
//   - a shared directory wins: <shared-dir>/ca. That is the CA every co-resident
//     run loads, so the run and its auxiliary services share one trust root.
//   - a directory that already carries a run's shared CA is treated as that
//     shared directory, even when it is passed as the data directory: creating
//     <dir>/tls beside <dir>/ca would mint a second CA nobody trusts, and
//     reopening (never replacing) <dir>/ca keeps the decision another run
//     already made.
//   - otherwise the persistent data directory keeps its own CA at <data-dir>/tls,
//     and a run with neither keeps it in its scratch directory.
func tlsCAStateDir(scratchDir, dataDir, sharedDir string) (string, bool, error) {
	if shared := strings.TrimSpace(sharedDir); shared != "" {
		return filepath.Join(shared, sharedCADirName), true, nil
	}
	trimmed := strings.TrimSpace(dataDir)
	if trimmed != "" {
		absolute, err := filepath.Abs(trimmed)
		if err != nil {
			return "", false, fmt.Errorf("resolve the CA data directory %q: %w", trimmed, err)
		}
		if sharedCADir := filepath.Join(absolute, sharedCADirName); fileExists(filepath.Join(sharedCADir, tlsCACertFile)) {
			return sharedCADir, true, nil
		}
		return filepath.Join(absolute, tlsCADirName), true, nil
	}
	if scratch := strings.TrimSpace(scratchDir); scratch != "" {
		return filepath.Join(scratch, tlsCADirName), false, nil
	}
	return "", false, errors.New("--data-dir (or --shared-dir) is required: the local CA must persist so a run and an auxiliary service share it")
}

// openLocalCA resolves the CA state directory and opens the CA there.
func openLocalCA(dataDir string, sharedDir ...string) (*localTLS, error) {
	shared := ""
	if len(sharedDir) > 0 {
		shared = sharedDir[0]
	}
	if strings.TrimSpace(dataDir) != "" {
		dir, err := normalizeDataDir(dataDir)
		if err != nil {
			return nil, err
		}
		dataDir = dir
	}
	dir, _, err := tlsCAStateDir("", dataDir, shared)
	if err != nil {
		return nil, err
	}
	return newLocalCASigner(dir)
}

// fileExists reports whether path names an existing entry.
func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}
