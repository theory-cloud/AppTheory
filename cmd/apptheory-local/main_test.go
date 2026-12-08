package main

import (
	"crypto/x509"
	"encoding/pem"
	"os"
	"path/filepath"
	"testing"

	"github.com/theory-cloud/apptheory/v7/internal/localrunner"
)

func TestMemoryCellReportsUnresolvedLimits(t *testing.T) {
	cases := []struct {
		name     string
		function localrunner.FunctionSpec
		want     string
	}{
		{
			name:     "literal limit",
			function: localrunner.FunctionSpec{MemoryMB: 256},
			want:     " 256 MB",
		},
		{
			name: "Ref",
			function: localrunner.FunctionSpec{
				MemoryMB:             128,
				UnresolvedMemorySize: true,
				MemorySizeExpression: "Ref",
			},
			want: "unresolved (Ref)",
		},
		{
			name: "unrecognized expression",
			function: localrunner.FunctionSpec{
				MemoryMB:             128,
				UnresolvedMemorySize: true,
			},
			want: "unresolved",
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			if got := memoryCell(testCase.function); got != testCase.want {
				t.Fatalf("memoryCell(%+v) = %q, want %q", testCase.function, got, testCase.want)
			}
		})
	}
}

// Row 73: the auxiliary-certificate commands must be able to name the run's
// shared directory, because that is where the CA every co-resident run loads
// lives. Without the flag the command signs with a CA of its own choosing, which
// is how an auxiliary service ends up holding a certificate no run trusts.
func TestRepro_AT73_TLSCommandsAcceptTheRunsSharedDirectory(t *testing.T) {
	// The CA writer refuses a directory Docker does not share with the daemon, so
	// the fixture lives under the operator's home rather than the test temp root.
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatalf("resolve the home directory: %v", err)
	}
	root, err := os.MkdirTemp(home, ".apptheory-at73-")
	if err != nil {
		t.Fatalf("create the row-73 fixture root: %v", err)
	}
	t.Cleanup(func() {
		if removeErr := os.RemoveAll(root); removeErr != nil {
			t.Logf("remove the row-73 fixture root %s: %v", root, removeErr)
		}
	})
	sharedDir := filepath.Join(root, "shared")
	dataDir := filepath.Join(root, "data")
	outDir := filepath.Join(root, "leaf")

	if code := runTLSCommand([]string{"ca", "--data-dir", dataDir, "--shared-dir", sharedDir}); code != 0 {
		t.Fatalf("tls ca --shared-dir exited %d, want 0", code)
	}
	sharedCA := filepath.Join(sharedDir, "ca", "ca.pem")
	if _, statErr := os.Stat(sharedCA); statErr != nil {
		t.Fatalf("the run's shared CA was not created at %s: %v", sharedCA, statErr)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, "tls", "ca.pem")); statErr == nil {
		t.Fatalf("tls ca minted a second CA under %s beside the run's shared CA", dataDir)
	}

	if code := runTLSCommand([]string{"leaf", "--data-dir", dataDir, "--name", "idp.localhost", "--out", outDir, "--shared-dir", sharedDir}); code != 0 {
		t.Fatalf("tls leaf --shared-dir exited %d, want 0", code)
	}
	certPEM, err := os.ReadFile(filepath.Join(outDir, "cert.pem")) //nolint:gosec // this test's own fixture path
	if err != nil {
		t.Fatalf("read the issued certificate: %v", err)
	}
	block, _ := pem.Decode(certPEM)
	if block == nil {
		t.Fatal("the issued certificate is not PEM")
	}
	certificate, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatalf("parse the issued certificate: %v", err)
	}
	caPEM, err := os.ReadFile(sharedCA) //nolint:gosec // this test's own fixture path
	if err != nil {
		t.Fatalf("read the run's shared CA: %v", err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caPEM) {
		t.Fatal("the run's shared CA is not PEM")
	}
	if _, err := certificate.Verify(x509.VerifyOptions{
		Roots:     pool,
		DNSName:   "idp.localhost",
		KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}); err != nil {
		t.Fatalf("the auxiliary leaf does not verify against the run's shared CA: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "tls", "ca.pem")); err == nil {
		t.Fatalf("tls leaf minted a second CA under %s beside the run's shared CA", dataDir)
	}
}
