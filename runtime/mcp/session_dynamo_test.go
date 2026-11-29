package mcp

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/stretchr/testify/mock"
	"github.com/stretchr/testify/require"

	tableerrors "github.com/theory-cloud/tabletheory/v7/pkg/errors"
	tablemocks "github.com/theory-cloud/tabletheory/v7/pkg/mocks"
)

func TestDynamoSessionStore_Get_Success(t *testing.T) {
	db := new(tablemocks.MockDB)
	q := new(tablemocks.MockQuery)

	db.On("Model", mock.Anything).Return(q)
	q.On("WithContext", mock.Anything).Return(q)
	q.On("Where", "SessionID", "=", "sess-123").Return(q)
	q.On("First", mock.Anything).Run(func(args mock.Arguments) {
		out, ok := args.Get(0).(*sessionRecord)
		require.True(t, ok)
		out.SessionID = "sess-123"
		out.CreatedAt = time.Now().Add(-time.Minute).UTC()
		out.ExpiresAt = time.Now().Add(time.Hour).UTC().Unix()
		out.Data = map[string]string{"key": "value"}
	}).Return(nil)

	store := NewDynamoSessionStore(db)
	sess, err := store.Get(context.Background(), "sess-123")
	require.NoError(t, err)
	require.Equal(t, "sess-123", sess.ID)
	require.Equal(t, "value", sess.Data["key"])
}

func TestDynamoSessionStore_Get_NotFound(t *testing.T) {
	db := new(tablemocks.MockDB)
	q := new(tablemocks.MockQuery)

	db.On("Model", mock.Anything).Return(q)
	q.On("WithContext", mock.Anything).Return(q)
	q.On("Where", "SessionID", "=", "missing").Return(q)
	q.On("First", mock.Anything).Return(tableerrors.ErrItemNotFound)

	store := NewDynamoSessionStore(db)
	_, err := store.Get(context.Background(), "missing")
	require.ErrorIs(t, err, ErrSessionNotFound)
}

func TestDynamoSessionStore_Get_Expired(t *testing.T) {
	db := new(tablemocks.MockDB)
	q := new(tablemocks.MockQuery)

	db.On("Model", mock.Anything).Return(q)
	q.On("WithContext", mock.Anything).Return(q)
	q.On("Where", "SessionID", "=", "expired").Return(q)
	q.On("First", mock.Anything).Run(func(args mock.Arguments) {
		out, ok := args.Get(0).(*sessionRecord)
		require.True(t, ok)
		out.SessionID = "expired"
		out.CreatedAt = time.Now().Add(-2 * time.Hour).UTC()
		out.ExpiresAt = time.Now().Add(-1 * time.Minute).UTC().Unix()
	}).Return(nil)

	store := NewDynamoSessionStore(db)
	_, err := store.Get(context.Background(), "expired")
	require.ErrorIs(t, err, ErrSessionNotFound)
}

func TestDynamoSessionStore_Put_UpsertsSession(t *testing.T) {
	db := new(tablemocks.MockDB)
	q := new(tablemocks.MockQuery)

	db.On("Model", mock.Anything).Return(q)
	q.On("WithContext", mock.Anything).Return(q)
	q.On("CreateOrUpdate").Return(nil)

	store := NewDynamoSessionStore(db)
	err := store.Put(context.Background(), &Session{
		ID:        "sess-456",
		CreatedAt: time.Now().UTC(),
		ExpiresAt: time.Now().Add(time.Hour).UTC(),
		Data:      map[string]string{"foo": "bar"},
	})
	require.NoError(t, err)
	q.AssertNotCalled(t, "Create")
	q.AssertCalled(t, "CreateOrUpdate")
}

func TestDynamoSessionStore_Put_NilSession(t *testing.T) {
	db := new(tablemocks.MockDB)
	store := NewDynamoSessionStore(db)
	err := store.Put(context.Background(), nil)
	require.ErrorIs(t, err, ErrSessionNotFound)
}

func TestDynamoSessionStore_Delete_Success(t *testing.T) {
	db := new(tablemocks.MockDB)
	q := new(tablemocks.MockQuery)

	db.On("Model", mock.Anything).Return(q)
	q.On("WithContext", mock.Anything).Return(q)
	q.On("Where", "SessionID", "=", "sess-789").Return(q)
	q.On("Delete").Return(nil)

	store := NewDynamoSessionStore(db)
	err := store.Delete(context.Background(), "sess-789")
	require.NoError(t, err)
}

func TestSessionRecord_TableName_Default(t *testing.T) {
	t.Setenv("MCP_SESSION_TABLE", "")
	require.Equal(t, "mcp-sessions", sessionRecord{}.TableName())
}

func TestSessionRecord_TableName_EnvOverride(t *testing.T) {
	t.Setenv("MCP_SESSION_TABLE", "custom-sessions")
	require.Equal(t, "custom-sessions", sessionRecord{}.TableName())
}

func TestSessionRecord_TheoryDBTagsMatchCanonicalSessionTableSchema(t *testing.T) {
	tp := reflect.TypeOf(sessionRecord{})

	sessionID, ok := tp.FieldByName("SessionID")
	require.True(t, ok)
	require.Equal(t, "pk,attr:sessionId", sessionID.Tag.Get("theorydb"))

	createdAt, ok := tp.FieldByName("CreatedAt")
	require.True(t, ok)
	require.Equal(t, "created_at,attr:createdAt", createdAt.Tag.Get("theorydb"))

	expiresAt, ok := tp.FieldByName("ExpiresAt")
	require.True(t, ok)
	require.Equal(t, "ttl,attr:expiresAt", expiresAt.Tag.Get("theorydb"))

	data, ok := tp.FieldByName("Data")
	require.True(t, ok)
	require.Equal(t, "attr:data,omitempty", data.Tag.Get("theorydb"))
}
