package main

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"io"
	"os"
	"path/filepath"
	"strings"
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

// captureStreams runs one command and returns what it wrote to stdout and
// stderr, with the process streams swapped for pipes.
func captureStreams(t *testing.T, run func() int) (int, string, string) {
	t.Helper()
	outReader, outWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("stdout pipe: %v", err)
	}
	errReader, errWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("stderr pipe: %v", err)
	}
	originalOut, originalErr := os.Stdout, os.Stderr
	os.Stdout, os.Stderr = outWriter, errWriter
	code := run()
	os.Stdout, os.Stderr = originalOut, originalErr
	if closeErr := outWriter.Close(); closeErr != nil {
		t.Fatalf("close stdout pipe: %v", closeErr)
	}
	if closeErr := errWriter.Close(); closeErr != nil {
		t.Fatalf("close stderr pipe: %v", closeErr)
	}
	stdout, err := io.ReadAll(outReader)
	if err != nil {
		t.Fatalf("read stdout: %v", err)
	}
	stderr, err := io.ReadAll(errReader)
	if err != nil {
		t.Fatalf("read stderr: %v", err)
	}
	if closeErr := outReader.Close(); closeErr != nil {
		t.Fatalf("close stdout reader: %v", closeErr)
	}
	if closeErr := errReader.Close(); closeErr != nil {
		t.Fatalf("close stderr reader: %v", closeErr)
	}
	return code, string(stdout), string(stderr)
}

// stubDockerProfile replaces the selection for one test and restores it after.
func stubDockerProfile(t *testing.T, profile *localrunner.DockerProfile, err error) *localrunner.DockerSelection {
	t.Helper()
	captured := &localrunner.DockerSelection{}
	original := selectDockerDaemon
	selectDockerDaemon = func(_ context.Context, selection localrunner.DockerSelection) (*localrunner.DockerProfile, error) {
		*captured = selection
		return profile, err
	}
	t.Cleanup(func() { selectDockerDaemon = original })
	return captured
}

// TestDockerProfileCommandPrintsTheRecord covers `--format json`: one JSON object
// carrying the model, and the flags reach the selection.
func TestDockerProfileCommandPrintsTheRecord(t *testing.T) {
	profile := &localrunner.DockerProfile{
		Schema:       localrunner.DockerProfileSchema,
		HostArch:     "arm64",
		RequiredArch: "arm64",
		Mode:         localrunner.DockerModeDiscovered,
		Source:       localrunner.DockerSourceColimaProfile,
		Endpoint:     "unix:///Users/host/.colima/default/docker.sock",
		ServerArch:   "arm64",
		Considered: []localrunner.DockerDaemon{{
			Source:     localrunner.DockerSourceColimaProfile,
			Name:       "default",
			Endpoint:   "unix:///Users/host/.colima/default/docker.sock",
			ServerArch: "arm64",
		}},
	}
	selection := stubDockerProfile(t, profile, nil)
	code, stdout, stderr := captureStreams(t, func() int {
		return run([]string{"docker-profile", "--arch", "arm64", "--docker-host", "unix:///Users/host/.colima/default/docker.sock"})
	})
	if code != 0 {
		t.Fatalf("docker-profile exit %d: %s", code, stderr)
	}
	if strings.TrimSpace(stderr) != "" {
		t.Fatalf("a successful selection writes nothing to stderr: %q", stderr)
	}
	var record map[string]any
	if err := json.Unmarshal([]byte(stdout), &record); err != nil {
		t.Fatalf("stdout must be one JSON object: %v (%q)", err, stdout)
	}
	if record["schema"] != localrunner.DockerProfileSchema {
		t.Fatalf("schema: %v", record["schema"])
	}
	if record["endpoint"] != profile.Endpoint || record["serverArch"] != "arm64" {
		t.Fatalf("record: %v", record)
	}
	if selection.RequiredArch != "arm64" || selection.FlagHost != profile.Endpoint {
		t.Fatalf("the flags must reach the selection: %+v", selection)
	}
}

// TestDockerProfileCommandPrintsOneEnvLine covers `--format env`.
func TestDockerProfileCommandPrintsOneEnvLine(t *testing.T) {
	profile := &localrunner.DockerProfile{
		Schema:     localrunner.DockerProfileSchema,
		Endpoint:   "unix:///Users/host/.colima/default/docker.sock",
		ServerArch: "arm64",
	}
	stubDockerProfile(t, profile, nil)
	code, stdout, stderr := captureStreams(t, func() int {
		return run([]string{"docker-profile", "--format", "env"})
	})
	if code != 0 {
		t.Fatalf("docker-profile exit %d: %s", code, stderr)
	}
	expected := "DOCKER_HOST=unix:///Users/host/.colima/default/docker.sock\n"
	if stdout != expected {
		t.Fatalf("stdout = %q, want %q", stdout, expected)
	}
}

// TestDockerProfileCommandRefusalExitsOneWithNothingOnStdout covers the refusal
// contract a consumer harness relies on: the table goes to stderr, stdout stays
// empty, and the exit code is 1.
func TestDockerProfileCommandRefusalExitsOneWithNothingOnStdout(t *testing.T) {
	refusal := &localrunner.DockerProfileRefused{
		Profile: &localrunner.DockerProfile{Schema: localrunner.DockerProfileSchema},
		Reason:  "no reachable daemon serves arm64",
	}
	stubDockerProfile(t, nil, refusal)
	code, stdout, stderr := captureStreams(t, func() int {
		return run([]string{"docker-profile"})
	})
	if code != 1 {
		t.Fatalf("a refusal exits 1, got %d", code)
	}
	if stdout != "" {
		t.Fatalf("a refusal writes nothing to stdout: %q", stdout)
	}
	if !strings.Contains(stderr, "no reachable daemon serves arm64") || !strings.Contains(stderr, "server architecture") {
		t.Fatalf("the refusal must print its reason and table: %s", stderr)
	}
}

// TestDockerProfileCommandRejectsAnUnknownFormat keeps the machine contract
// closed: an unknown --format is a usage error, not a partial answer.
func TestDockerProfileCommandRejectsAnUnknownFormat(t *testing.T) {
	code, stdout, _ := captureStreams(t, func() int {
		return run([]string{"docker-profile", "--format", "yaml"})
	})
	if code != 2 || stdout != "" {
		t.Fatalf("unknown --format: exit %d, stdout %q", code, stdout)
	}
}
