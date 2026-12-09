package localrunner

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"testing"
)

// ---------------------------------------------------------------------------
// Row 77: the 16 KB frame boundary and a straddling delimiter.
// ---------------------------------------------------------------------------

// TestRepro_AT77_DelimiterStraddlingThe16KBBoundaryFrames is the failing-first
// repro. The prelude is one byte shorter than the 16 KB window and the 8-byte
// delimiter straddles the chunk boundary: the first chunk ends one byte into it.
// The decoder declared the whole stream unframed as soon as the buffer reached
// 16384 bytes, so a valid framed response was forwarded with its JSON prelude as
// the body.
func TestRepro_AT77_DelimiterStraddlingThe16KBBoundaryFrames(t *testing.T) {
	metadata := `{"statusCode":202}`
	metadata += string(bytes.Repeat([]byte(" "), streamFrameMetadataMax-1-len(metadata)))
	if len(metadata) != streamFrameMetadataMax-1 {
		t.Fatalf("metadata length: %d", len(metadata))
	}
	stream := append([]byte(metadata), streamFrameDelimiter...)
	stream = append(stream, []byte("payload")...)
	// The delimiter starts at 16383, so the first chunk carries byte 16383 (the
	// delimiter's first byte) and the second carries the remaining seven.
	first := append([]byte(nil), stream[:streamFrameMetadataMax]...)
	second := append([]byte(nil), stream[streamFrameMetadataMax:]...)

	decoder := &streamFrameDecoder{}
	if got := decoder.Feed(first); got != nil {
		t.Fatalf("an undecided prelude must not forward bytes: forwarded %d bytes", len(got))
	}
	if decoder.done {
		t.Fatal("the decoder classified the stream before the delimiter was complete")
	}
	got := decoder.Feed(second)
	if !decoder.Framed() {
		t.Fatal("a delimiter that starts inside the first 16 KB must frame the stream")
	}
	if string(got) != "payload" {
		t.Fatalf("payload = %q, want %q", got, "payload")
	}
	parsed, err := decoder.Metadata()
	if err != nil {
		t.Fatalf("metadata: %v", err)
	}
	if parsed.StatusCode == nil || *parsed.StatusCode != 202 {
		t.Fatalf("status = %v, want 202", parsed.StatusCode)
	}
}

// TestRepro_AT77_Exactly16KBWithoutADelimiterIsStillUndecided covers the other
// side of the boundary: a chunk of exactly 16384 bytes whose last bytes are the
// start of a delimiter is not yet a stream without a prelude.
func TestRepro_AT77_Exactly16KBWithoutADelimiterIsStillUndecided(t *testing.T) {
	metadata := `{"statusCode":200}`
	metadata += string(bytes.Repeat([]byte(" "), streamFrameMetadataMax-4-len(metadata)))
	if len(metadata) != streamFrameMetadataMax-4 {
		t.Fatalf("metadata length: %d", len(metadata))
	}
	decoder := &streamFrameDecoder{}
	// The first chunk is exactly 16384 bytes and ends with the delimiter's first
	// four bytes: the delimiter starts at 16380, inside the window.
	first := append([]byte(metadata), 0, 0, 0, 0)
	if len(first) != streamFrameMetadataMax {
		t.Fatalf("chunk length: %d", len(first))
	}
	if got := decoder.Feed(first); got != nil {
		t.Fatalf("the decoder forwarded %d bytes before deciding", len(got))
	}
	if decoder.done {
		t.Fatal("a partly received delimiter at the 16 KB boundary must not decide the stream")
	}
	if got := decoder.Feed([]byte{0, 0, 0, 0}); len(got) != 0 || !decoder.Framed() {
		t.Fatalf("the completed delimiter must frame the stream: %d bytes framed=%v", len(got), decoder.Framed())
	}
}

// TestControl_AT77_DelimiterAfterTheFirst16KBIsStillRaw is the negative control:
// the documented rule is unchanged, so a delimiter that starts at or beyond
// 16384 does not frame the stream and every byte is the payload.
func TestControl_AT77_DelimiterAfterTheFirst16KBIsStillRaw(t *testing.T) {
	decoder := &streamFrameDecoder{}
	stream := append(bytes.Repeat([]byte("x"), streamFrameMetadataMax), streamFrameDelimiter...)
	stream = append(stream, []byte("payload")...)
	got := decoder.Feed(stream)
	if decoder.Framed() {
		t.Fatal("a delimiter at or beyond 16384 must not frame the stream")
	}
	if !bytes.Equal(got, stream) {
		t.Fatalf("the whole stream is the payload: %d bytes, want %d", len(got), len(stream))
	}
}

// TestControl_AT77_APlainStreamIsStillRaw keeps the no-prelude case: a stream
// that carries no delimiter anywhere is payload, decided as soon as no delimiter
// can still start inside the window.
func TestControl_AT77_APlainStreamIsStillRaw(t *testing.T) {
	decoder := &streamFrameDecoder{}
	got := decoder.Feed(bytes.Repeat([]byte("x"), streamFrameMetadataMax))
	if !bytes.Equal(got, bytes.Repeat([]byte("x"), streamFrameMetadataMax)) {
		t.Fatalf("plain stream forwarded %d bytes", len(got))
	}
	if decoder.done != true || decoder.Framed() {
		t.Fatalf("plain stream: done=%v framed=%v", decoder.done, decoder.Framed())
	}
}

// TestControl_AT77_ShortPreludeIsStillFramed keeps the ordinary case working.
func TestControl_AT77_ShortPreludeIsStillFramed(t *testing.T) {
	decoder := &streamFrameDecoder{}
	stream := append([]byte(`{"statusCode":201}`), streamFrameDelimiter...)
	stream = append(stream, []byte("one\n")...)
	if got := decoder.Feed(stream[:12]); got != nil {
		t.Fatalf("a partial prelude must not forward bytes: %q", got)
	}
	if got := decoder.Feed(stream[12:]); string(got) != "one\n" || !decoder.Framed() {
		t.Fatalf("payload = %q framed=%v", got, decoder.Framed())
	}
}

// ---------------------------------------------------------------------------
// Rows 78 and 79: one decision — an invocation's outcome is its own fact, not a
// function of how many bytes it produced.
// ---------------------------------------------------------------------------

// TestRepro_AT78_AnEmptyFunctionURLStreamIsNotAnError is the failing-first repro
// for row 78: a RESPONSE_STREAM Function URL whose runtime writes no bytes ends
// without a prelude. The sink tried to decode an empty buffered body, failed, and
// answered the gateway with an error, which the gateway serves as a 502.
func TestRepro_AT78_AnEmptyFunctionURLStreamIsNotAnError(t *testing.T) {
	reader, writer := io.Pipe()
	head := make(chan streamHead, 1)
	sink := &functionURLPipeSink{writer: writer, head: head}
	go func() {
		_ = sink.Start(streamIntegrationContentType, true) //nolint:errcheck // test setup
		_ = sink.End("", nil)                              //nolint:errcheck // the stream carried no bytes
		_ = writer.Close()                                 //nolint:errcheck // end of stream
	}()
	result := <-head
	if result.err != nil {
		t.Fatalf("an empty stream ended in an error instead of an empty response: %v", result.err)
	}
	if result.status != http.StatusOK {
		t.Fatalf("status = %d, want 200", result.status)
	}
	body, err := io.ReadAll(reader)
	if err != nil || len(body) != 0 {
		t.Fatalf("body = %q (%v), want an empty body", body, err)
	}
}

// TestRepro_AT79_ASinkFailureAfterBytesIsReported is the failing-first repro for
// row 79: the viewer stopped reading after the first chunk. The runtime API
// records the sink failure, but FunctionProcess.InvokeStream dropped it because
// the invocation had produced bytes, so the caller saw a clean success.
func TestRepro_AT79_ASinkFailureAfterBytesIsReported(t *testing.T) {
	api := testRuntimeAPI(t, 30)
	process := &FunctionProcess{Function: FunctionSpec{LogicalID: "Fn", Timeout: 30}, Container: "fn", api: api}
	// The body is large enough that the runtime API forwards more than one
	// chunk, so the sink accepts the first and fails on the second.
	body := append(bytes.Repeat([]byte("first\n"), 12000), []byte("second\n")...)
	go func() {
		next := nextInvocation(t, api)
		requestID := next.header.Get(runtimeRequestIDHeader)
		request, err := http.NewRequestWithContext(t.Context(), http.MethodPost,
			api.HostURL()+runtimeAPIVersionPath+"/invocation/"+requestID+"/response",
			bytes.NewReader(body))
		if err != nil {
			return
		}
		request.TransferEncoding = []string{"chunked"}
		request.Header.Set(runtimeResponseModeHeader, runtimeStreamingValue)
		request.Header.Set("Content-Type", "text/event-stream")
		response, err := http.DefaultClient.Do(request)
		if err == nil {
			_ = response.Body.Close() //nolint:errcheck // test cleanup
		}
	}()
	sink := &failingChunkSink{failAfter: 1}
	result, err := process.InvokeStream(t.Context(), []byte(`{}`), sink)
	if err == nil {
		t.Fatalf("a sink failure after %d bytes was suppressed: body=%q result=%+v",
			sink.written, result.Body, result)
	}
	if !errors.Is(err, errSinkGone) {
		t.Fatalf("error = %v, want the sink's own failure", err)
	}
	if len(result.Body) == 0 {
		t.Fatal("the caller must still see the bytes the runtime wrote")
	}
	if sink.written == 0 {
		t.Fatal("the sink must have accepted at least one chunk before it failed")
	}
}

// errSinkGone is the failure a disconnected viewer produces.
var errSinkGone = errors.New("client gone")

// failingChunkSink accepts failAfter chunks and then fails, as a viewer that
// hangs up mid-stream does.
type failingChunkSink struct {
	failAfter int
	chunks    int
	written   int
	started   bool
}

func (s *failingChunkSink) Start(string, bool) error {
	s.started = true
	return nil
}

func (s *failingChunkSink) Chunk(chunk []byte) error {
	if s.chunks >= s.failAfter {
		return errSinkGone
	}
	s.chunks++
	s.written += len(chunk)
	return nil
}

func (s *failingChunkSink) End(string, []byte) error { return nil }

// TestControl_AT78_49_ADecodableStreamIsStillDelivered proves the empty-stream
// fix did not turn a real decode failure into a success: a non-empty payload that
// is not a Function URL response is still an error (the gateway's 502), and a
// non-empty framed stream is still delivered with its declared status.
func TestControl_AT78_49_ADecodableStreamIsStillDelivered(t *testing.T) {
	// A non-empty, undecodable buffered body stays a 502.
	if result := drainPipeSink(t, func(sink *functionURLPipeSink) {
		_ = sink.Start("application/json", false)       //nolint:errcheck // test setup: a buffered response
		_ = sink.Chunk([]byte(`{"statusCode":"nope"}`)) //nolint:errcheck // test
		_ = sink.End("", nil)                           //nolint:errcheck // test
	}); result.err == nil {
		t.Fatalf("an undecodable non-empty response must stay an error, got %+v", result)
	}

	// An empty stream that failed before producing any byte is still a failure:
	// the empty-stream answer must not swallow a real transport error.
	if result := drainPipeSink(t, func(sink *functionURLPipeSink) {
		_ = sink.Start(streamIntegrationContentType, true) //nolint:errcheck // test setup
		sink.finish(errSinkGone)
		_ = sink.End("", nil) //nolint:errcheck // test
	}); result.err == nil {
		t.Fatalf("an empty stream with a transport failure must stay an error, got %+v", result)
	}

	// A framed stream is still delivered with the prelude's status.
	result := drainPipeSink(t, func(sink *functionURLPipeSink) {
		_ = sink.Start(streamIntegrationContentType, true)                            //nolint:errcheck // test setup
		_ = sink.Chunk(append([]byte(`{"statusCode":204}`), streamFrameDelimiter...)) //nolint:errcheck // test
		_ = sink.End("", nil)                                                         //nolint:errcheck // test
	})
	if result.err != nil || result.status != http.StatusNoContent {
		t.Fatalf("a framed stream must be delivered: %+v", result)
	}
}

// drainPipeSink runs one sink script and returns the head it produced, with every
// variable owned by the call so the script's goroutine and the reader never share
// one.
func drainPipeSink(t *testing.T, script func(*functionURLPipeSink)) streamHead {
	t.Helper()
	reader, writer := io.Pipe()
	head := make(chan streamHead, 1)
	sink := &functionURLPipeSink{writer: writer, head: head}
	go func() {
		script(sink)
		_ = writer.Close() //nolint:errcheck // end of stream
	}()
	result := <-head
	_, _ = io.Copy(io.Discard, reader) //nolint:errcheck // drain so the script can finish
	return result
}

// TestControl_AT78_49_ASinkThatAcceptsEveryByteStillSucceeds is the
// authorized-success control for row 79: with no sink failure the invocation is
// a success, with the complete body, exactly as before.
func TestControl_AT78_49_ASinkThatAcceptsEveryByteStillSucceeds(t *testing.T) {
	api := testRuntimeAPI(t, 30)
	process := &FunctionProcess{Function: FunctionSpec{LogicalID: "Fn", Timeout: 30}, Container: "fn", api: api}
	go func() {
		next := nextInvocation(t, api)
		requestID := next.header.Get(runtimeRequestIDHeader)
		request, err := http.NewRequestWithContext(t.Context(), http.MethodPost,
			api.HostURL()+runtimeAPIVersionPath+"/invocation/"+requestID+"/response",
			bytes.NewReader([]byte("one\ntwo\n")))
		if err != nil {
			return
		}
		request.TransferEncoding = []string{"chunked"}
		request.Header.Set(runtimeResponseModeHeader, runtimeStreamingValue)
		request.Header.Set("Content-Type", "text/event-stream")
		response, err := http.DefaultClient.Do(request)
		if err == nil {
			_ = response.Body.Close() //nolint:errcheck // test cleanup
		}
	}()
	sink := &recordingSink{chunks: make(chan []byte, 4)}
	result, err := process.InvokeStream(t.Context(), []byte(`{}`), sink)
	if err != nil {
		t.Fatalf("invoke stream: %v", err)
	}
	if !result.Streamed || string(result.Body) != "one\ntwo\n" {
		t.Fatalf("result = %+v", result)
	}
	if !sink.ended {
		t.Fatal("the sink did not see the end of the stream")
	}
}
