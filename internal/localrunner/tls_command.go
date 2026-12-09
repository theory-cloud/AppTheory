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

// TLSLeaf issues a server certificate for the given `*.localhost` names from the
// CA the run at dataDir/sharedDir uses. It writes cert.pem and key.pem into
// outDir and returns their paths.
func TLSLeaf(dataDir string, names []string, outDir string, sharedDir ...string) (string, string, error) {
	if strings.TrimSpace(outDir) == "" {
		return "", "", errors.New("an output directory is required (--out)")
	}
	normalized := make([]string, 0, len(names))
	seen := map[string]struct{}{}
	for _, name := range names {
		name = strings.ToLower(strings.TrimSpace(name))
		if err := validateTLSHost(name); err != nil {
			return "", "", err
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
	state, err := openLocalCA(dataDir, sharedDir...)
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
