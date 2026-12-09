package localrunner

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"strings"
	"testing"
	"time"
)

// countingReader records how many bytes were handed to the reader, so a test can
// prove the ingress stopped consuming an over-long line instead of allocating it.
type countingReader struct {
	source io.Reader
	read   int
}

func (r *countingReader) Read(p []byte) (int, error) {
	n, err := r.source.Read(p)
	r.read += n
	return n, err
}

// TestRepro_AT21_AnOverlongCommandLineIsBoundedWhileItIsRead pins scan row 21.
// The ingress used to read a command line with ReadString('\n') and check its
// length afterwards, so a peer that never sent a newline grew the allocation
// until the connection ended. The bound has to be applied by the reader, and an
// over-long line has to be abandoned within a fixed budget.
func TestRepro_AT21_AnOverlongCommandLineIsBoundedWhileItIsRead(t *testing.T) {
	// A terminated line just over the bound is refused by name, and the reader
	// consumed at most the line bound plus the discard budget.
	overlong := strings.Repeat("A", smtpMaxLineBytes+1) + "\r\n"
	source := &countingReader{source: bytes.NewReader([]byte(overlong + "NOOP\r\n"))}
	reader := bufio.NewReaderSize(source, smtpMaxLineBytes)
	if _, err := readSMTPCommandLine(reader); !errors.Is(err, errSMTPLineTooLong) {
		t.Fatalf("an over-long terminated line must be refused as too long: %v", err)
	}
	if source.read > smtpMaxLineBytes+smtpMaxDiscardBytes {
		t.Fatalf("the ingress consumed %d bytes of an over-long line; the bound is %d",
			source.read, smtpMaxLineBytes+smtpMaxDiscardBytes)
	}
	// The connection is still usable: the next line is read normally.
	next, err := readSMTPCommandLine(reader)
	if err != nil || next != "NOOP" {
		t.Fatalf("the line after an over-long one must still be read: %q %v", next, err)
	}

	// A line that never ends is abandoned within the discard budget rather than
	// buffered to the message ceiling.
	endless := &countingReader{source: io.LimitReader(zeroSource{}, 1<<30)}
	endlessReader := bufio.NewReaderSize(endless, smtpMaxLineBytes)
	if _, unboundedErr := readSMTPCommandLine(endlessReader); !errors.Is(unboundedErr, errSMTPLineUnbounded) {
		t.Fatalf("an unterminated line must be abandoned: %v", unboundedErr)
	}
	// One reader buffer of slack: bufio hands back whole buffer-sized chunks, so
	// the last chunk that crosses the budget has already been consumed.
	if endless.read > smtpMaxLineBytes+smtpMaxDiscardBytes+smtpMaxLineBytes {
		t.Fatalf("the ingress consumed %d bytes of an unterminated line; the bound is %d",
			endless.read, smtpMaxLineBytes+smtpMaxDiscardBytes)
	}

	// Ordinary success control: a legal command line round-trips unchanged.
	legal := bufio.NewReaderSize(strings.NewReader("RCPT TO:<person@example.test>\r\n"), smtpMaxLineBytes)
	line, err := readSMTPCommandLine(legal)
	if err != nil || line != "RCPT TO:<person@example.test>" {
		t.Fatalf("a legal line must be read unchanged: %q %v", line, err)
	}
}

// zeroSource yields zero bytes forever, standing in for a peer that keeps the
// connection open without ever producing a newline.
type zeroSource struct{}

func (zeroSource) Read(p []byte) (int, error) {
	for index := range p {
		p[index] = 'B'
	}
	return len(p), nil
}

// TestRepro_AT21_TheSessionRefusesAnOverlongLineAndKeepsServing pins the same
// row at the protocol level: an over-long command line gets the SES 500 answer
// and the next command still works, so the refusal is a protocol answer rather
// than a dropped or wedged connection.
func TestRepro_AT21_TheSessionRefusesAnOverlongLineAndKeepsServing(t *testing.T) {
	runner := &Runner{}
	client, server := net.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		runner.handleSMTP(context.Background(), server)
	}()
	defer func() { _ = client.Close() }() //nolint:errcheck // the test owns the pipe
	_ = client.SetDeadline(time.Now().Add(10 * time.Second))

	reader := bufio.NewReader(client)
	if banner, err := reader.ReadString('\n'); err != nil || !strings.HasPrefix(banner, "220 ") {
		t.Fatalf("the greeting must be a 220 banner: %q %v", banner, err)
	}
	if _, err := client.Write([]byte(strings.Repeat("A", smtpMaxLineBytes+64) + "\r\n")); err != nil {
		t.Fatalf("write the over-long line: %v", err)
	}
	reply, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("read the refusal: %v", err)
	}
	if !strings.HasPrefix(reply, "500 ") {
		t.Fatalf("an over-long command line must be refused with 500, got %q", reply)
	}
	if _, err := client.Write([]byte("QUIT\r\n")); err != nil {
		t.Fatalf("write QUIT: %v", err)
	}
	quit, quitErr := reader.ReadString('\n')
	if quitErr != nil {
		t.Fatalf("read the QUIT answer: %v", quitErr)
	}
	if !strings.HasPrefix(quit, "221 ") {
		t.Fatalf("the session must keep serving after an over-long line, got %q", quit)
	}
	<-done
}
