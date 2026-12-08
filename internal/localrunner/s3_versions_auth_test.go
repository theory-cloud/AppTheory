package localrunner

import (
	"net/http"
	"strings"
	"testing"
)

// TestRepro_AT20_VersionedPathsVerifyTheCallerSignature pins scan row 20. The
// version log, the version listing, a read or delete by version id and the
// versioning configuration are answered by the front itself, so s3proxy — the
// only component that verified a SigV4 signature before — never saw them. They
// now require a signature the front can verify.
func TestRepro_AT20_VersionedPathsVerifyTheCallerSignature(t *testing.T) {
	upstream := newFakeS3VersionUpstream()
	front, _ := newVersionedFront(t, upstream)
	if err := front.versions.setEnabled("bucket", true); err != nil {
		t.Fatalf("setEnabled: %v", err)
	}

	// An unsigned versioned read is refused instead of served.
	unsigned := frontRequest(t, front, http.MethodGet, "/bucket/doc.md?versionId=v0000000000000001", "",
		map[string]string{"Authorization": unsignedRequestSentinel})
	if unsigned.Code != http.StatusForbidden || !strings.Contains(unsigned.Body.String(), "SignatureDoesNotMatch") {
		t.Fatalf("an unsigned versioned read = %d %s, want 403 SignatureDoesNotMatch", unsigned.Code, unsigned.Body.String())
	}

	// A signature the front cannot verify is refused by name.
	tampered := frontRequest(t, front, http.MethodGet, "/bucket?versioning", "", map[string]string{
		"Authorization": "AWS4-HMAC-SHA256 Credential=dummy/20260101/us-east-1/s3/aws4_request, " +
			"SignedHeaders=host;x-amz-date, Signature=00",
		"X-Amz-Date":           "20260101T000000Z",
		"X-Amz-Content-Sha256": "",
	})
	if tampered.Code != http.StatusForbidden || !strings.Contains(tampered.Body.String(), "SignatureDoesNotMatch") {
		t.Fatalf("a mismatched signature = %d %s, want 403 SignatureDoesNotMatch", tampered.Code, tampered.Body.String())
	}

	// A presigned request carries its signature where this front implements no
	// verification for these paths, so it fails closed with a message that names
	// the working form.
	presigned := frontRequest(t, front, http.MethodGet,
		"/bucket/doc.md?versionId=v0000000000000001&X-Amz-Signature=abc&X-Amz-Credential=dummy", "",
		map[string]string{"Authorization": unsignedRequestSentinel})
	if presigned.Code != http.StatusForbidden || !strings.Contains(presigned.Body.String(), "presigned") {
		t.Fatalf("a presigned versioned read = %d %s, want a fail-closed 403 naming the presigned form",
			presigned.Code, presigned.Body.String())
	}

	// The version listing is refused unsigned too, so the whole answered surface
	// is covered rather than one branch.
	unsignedListing := frontRequest(t, front, http.MethodGet, "/bucket?versions", "",
		map[string]string{"Authorization": unsignedRequestSentinel})
	if unsignedListing.Code != http.StatusForbidden {
		t.Fatalf("an unsigned version listing = %d %s, want 403", unsignedListing.Code, unsignedListing.Body.String())
	}

	// Ordinary success controls: a request signed the way an SDK client signs it
	// still writes, reads back by version id and lists the history.
	put := frontRequest(t, front, http.MethodPut, "/bucket/doc.md", "body", nil)
	if put.Code != http.StatusOK {
		t.Fatalf("a signed put = %d %s", put.Code, put.Body.String())
	}
	versionID := put.Header().Get("x-amz-version-id")
	if versionID == "" {
		t.Fatal("a signed put recorded no version id")
	}
	read := frontRequest(t, front, http.MethodGet, "/bucket/doc.md?versionId="+versionID, "", nil)
	if read.Code != http.StatusOK || read.Body.String() != "body" {
		t.Fatalf("a signed read by version id = %d %q", read.Code, read.Body.String())
	}
	list := frontRequest(t, front, http.MethodGet, "/bucket?versions", "", nil)
	if list.Code != http.StatusOK || !strings.Contains(list.Body.String(), versionID) {
		t.Fatalf("a signed version listing = %d %s", list.Code, list.Body.String())
	}
}
