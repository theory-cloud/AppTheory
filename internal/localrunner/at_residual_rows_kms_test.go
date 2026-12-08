package localrunner

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/kms"
)

// Row 57. The KMS front owns the key material for the key types the runner
// creates, so it can answer Encrypt/Decrypt/GenerateDataKey without asking moto
// anything. That is exactly the hole this row names: a key that AWS would refuse
// to use (Disabled, or PendingDeletion) still produced plaintext and ciphertext,
// because the front never read the key's state.
//
// The fix reads the state through the front's own single resolution path, so
// every owned operation inherits the refusal, and the refusal is the documented
// KMSInvalidStateException instead of a plaintext answer.

// statefulMotoKMS is the smallest upstream that lets a test move one key
// between Enabled, Disabled and PendingDeletion: moto reports the state in
// DescribeKey's KeyMetadata, and the front must consult it before it uses the
// material it owns.
type statefulMotoKMS struct {
	mu    sync.Mutex
	state string
	id    string
	arn   string
}

func newStatefulMotoKMS() *statefulMotoKMS {
	return &statefulMotoKMS{state: "Enabled", id: "stateful-key-1", arn: "arn:aws:kms:us-east-1:123456789012:key/stateful-key-1"}
}

func (f *statefulMotoKMS) setState(state string) {
	f.mu.Lock()
	f.state = state
	f.mu.Unlock()
}

func (f *statefulMotoKMS) ServeHTTP(writer http.ResponseWriter, request *http.Request) {
	body := map[string]any{}
	_ = json.NewDecoder(request.Body).Decode(&body) //nolint:errcheck // fixture
	target := strings.TrimPrefix(request.Header.Get("X-Amz-Target"), kmsFrontTarget+".")
	f.mu.Lock()
	defer f.mu.Unlock()
	writer.Header().Set("Content-Type", kmsFrontJSONType)
	switch target {
	case "CreateKey", "DescribeKey":
		writeJSONFixture(writer, map[string]any{"KeyMetadata": map[string]any{
			"KeyId": f.id, "Arn": f.arn, "KeySpec": "SYMMETRIC_DEFAULT", "KeyUsage": "ENCRYPT_DECRYPT",
			"KeyManager": "CUSTOMER", "Origin": "AWS_KMS", "KeyState": f.state, "Enabled": f.state == "Enabled",
		}})
	default:
		writeKMSFixtureError(writer, "UnknownOperationException", target)
	}
}

// newStatefulFrontForTest wires one KMS front to the stateful upstream.
func newStatefulFrontForTest(t *testing.T) (*kmsFront, *statefulMotoKMS, *httptest.Server) {
	t.Helper()
	upstream := newStatefulMotoKMS()
	server := httptest.NewServer(upstream)
	t.Cleanup(server.Close)
	front, err := newKMSFront("", server.URL, func(string, ...any) {})
	if err != nil {
		t.Fatalf("new KMS front: %v", err)
	}
	proxy := httptest.NewServer(front)
	t.Cleanup(proxy.Close)
	return front, upstream, proxy
}

// TestRepro_AT57_DisabledAndPendingDeletionKeysAreRefused is the failing-first
// repro: after the key moves to Disabled, Encrypt and GenerateDataKey still
// answered with ciphertext and plaintext, and after PendingDeletion the stored
// ciphertext still decrypted.
func TestRepro_AT57_DisabledAndPendingDeletionKeysAreRefused(t *testing.T) {
	_, upstream, proxy := newStatefulFrontForTest(t)
	client := kmsClientFor(t, proxy.URL)
	keyID := createOwnedKey(t, client, "", kmsSpecSymmetricDefault, kmsUsageEncryptDecrypt)

	plaintext := []byte("top secret")
	encrypted, err := client.Encrypt(context.Background(), &kms.EncryptInput{
		KeyId:     aws.String(keyID),
		Plaintext: plaintext,
	})
	if err != nil {
		t.Fatalf("encrypt with an Enabled key: %v", err)
	}

	for _, state := range []string{"Disabled", "PendingDeletion"} {
		upstream.setState(state)
		t.Run(state, func(t *testing.T) {
			if _, err := client.Encrypt(context.Background(), &kms.EncryptInput{
				KeyId:     aws.String(keyID),
				Plaintext: plaintext,
			}); err == nil {
				t.Fatalf("Encrypt must be refused while the key is %s", state)
			} else if !strings.Contains(err.Error(), "KMSInvalidStateException") {
				t.Fatalf("Encrypt refusal for a %s key = %v, want KMSInvalidStateException", state, err)
			}
			if _, err := client.Decrypt(context.Background(), &kms.DecryptInput{
				CiphertextBlob: encrypted.CiphertextBlob,
			}); err == nil {
				t.Fatalf("Decrypt must be refused while the key is %s", state)
			} else if !strings.Contains(err.Error(), "KMSInvalidStateException") {
				t.Fatalf("Decrypt refusal for a %s key = %v, want KMSInvalidStateException", state, err)
			}
			if _, err := client.GenerateDataKey(context.Background(), &kms.GenerateDataKeyInput{
				KeyId:   aws.String(keyID),
				KeySpec: "AES_256",
			}); err == nil {
				t.Fatalf("GenerateDataKey must be refused while the key is %s", state)
			} else if !strings.Contains(err.Error(), "KMSInvalidStateException") {
				t.Fatalf("GenerateDataKey refusal for a %s key = %v, want KMSInvalidStateException", state, err)
			}
		})
	}
}

// TestControl_AT57_EnabledKeyStillEncryptsAndDecrypts is the authorized-success
// control: the state check must not refuse a key AWS would use, and the
// ciphertext written before the key was disabled must open again once it is
// Enabled.
func TestControl_AT57_EnabledKeyStillEncryptsAndDecrypts(t *testing.T) {
	_, upstream, proxy := newStatefulFrontForTest(t)
	client := kmsClientFor(t, proxy.URL)
	keyID := createOwnedKey(t, client, "", kmsSpecSymmetricDefault, kmsUsageEncryptDecrypt)

	plaintext := []byte("still readable")
	encrypted, err := client.Encrypt(context.Background(), &kms.EncryptInput{
		KeyId:     aws.String(keyID),
		Plaintext: plaintext,
	})
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	upstream.setState("Disabled")
	if _, disabledErr := client.Encrypt(context.Background(), &kms.EncryptInput{
		KeyId: aws.String(keyID), Plaintext: plaintext,
	}); disabledErr == nil {
		t.Fatal("a disabled key must be refused")
	}
	upstream.setState("Enabled")
	decrypted, err := client.Decrypt(context.Background(), &kms.DecryptInput{
		CiphertextBlob: encrypted.CiphertextBlob,
		KeyId:          aws.String(keyID),
	})
	if err != nil {
		t.Fatalf("decrypt with a re-Enabled key: %v", err)
	}
	if string(decrypted.Plaintext) != string(plaintext) {
		t.Fatalf("plaintext = %q, want %q", decrypted.Plaintext, plaintext)
	}
	dataKey, err := client.GenerateDataKey(context.Background(), &kms.GenerateDataKeyInput{
		KeyId: aws.String(keyID), KeySpec: "AES_256",
	})
	if err != nil {
		t.Fatalf("generate data key with an Enabled key: %v", err)
	}
	if len(dataKey.Plaintext) != 32 {
		t.Fatalf("data key length = %d, want 32", len(dataKey.Plaintext))
	}
}

// TestControl_AT57_RefusalNeverReturnsCiphertext asserts the refusal path
// carries no key material at all: the response body is the documented error
// document, not a plaintext or a ciphertext blob.
func TestControl_AT57_RefusalNeverReturnsCiphertext(t *testing.T) {
	_, upstream, proxy := newStatefulFrontForTest(t)
	client := kmsClientFor(t, proxy.URL)
	keyID := createOwnedKey(t, client, "", kmsSpecSymmetricDefault, kmsUsageEncryptDecrypt)
	encrypted, err := client.Encrypt(context.Background(), &kms.EncryptInput{
		KeyId: aws.String(keyID), Plaintext: []byte("secret"),
	})
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	upstream.setState("PendingDeletion")
	response, err := client.Decrypt(context.Background(), &kms.DecryptInput{
		CiphertextBlob: encrypted.CiphertextBlob,
	})
	if err == nil {
		plaintext := base64.StdEncoding.EncodeToString(response.Plaintext)
		if strings.Contains(plaintext, base64.StdEncoding.EncodeToString([]byte("secret"))) {
			t.Fatalf("a pending-deletion key returned the plaintext: %q", plaintext)
		}
		t.Fatal("a pending-deletion key must be refused")
	}
	if !strings.Contains(err.Error(), "KMSInvalidStateException") {
		t.Fatalf("refusal = %v, want KMSInvalidStateException", err)
	}
}
