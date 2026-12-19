package postgres_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"testing"
	"time"

	"plotina/chat-service/internal/chat"
	"plotina/chat-service/internal/storage/postgres"
	"plotina/chat-service/migrations"
)

func TestPostgresCensorshipAndRecovery(t *testing.T) {
	pool, newPool := setupDatabase(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if _, err := pool.Exec(ctx, "INSERT INTO chat_censored_words(word) VALUES ('слово')"); err != nil {
		t.Fatal(err)
	}
	repository := postgres.NewRepository(pool)
	input := newMessage()
	input.Text = "слово!"
	input.DisplayName = "Alice"
	input.CensorshipEnabled = true
	first, err := repository.Append(ctx, input)
	if err != nil || first.Message.Text != "*****!" || first.Message.DisplayName != "Alice" {
		t.Fatalf("first=%+v err=%v", first, err)
	}
	pool.Close()
	pool = newPool()
	repository = postgres.NewRepository(pool)
	input.DisplayName = "Bob"
	input.CensorshipEnabled = false
	retry, err := repository.Append(ctx, input)
	if err != nil || !retry.Duplicate || retry.Message != first.Message {
		t.Fatalf("retry=%+v err=%v", retry, err)
	}
	if _, err := pool.Exec(ctx, "INSERT INTO chat_censored_words(word) VALUES ('invalid entry')"); err != nil {
		t.Fatal(err)
	}
	input.CensorshipEnabled = true
	if _, err := repository.Append(ctx, input); err != nil {
		t.Fatal("retry unexpectedly filtered:", err)
	}
	input.Text = first.Message.Text
	if _, err := repository.Append(ctx, input); !errors.Is(err, chat.ErrCommandIDConflict) {
		t.Fatalf("got %v", err)
	}
	input.CommandID = "c2"
	if _, err := repository.Append(ctx, input); !errors.Is(err, chat.ErrCensorshipUnavailable) {
		t.Fatalf("got %v", err)
	}
	if seq, err := repository.CurrentSeq(ctx, input.RoomID); err != nil || seq != 1 {
		t.Fatalf("filter failure consumed seq: %d %v", seq, err)
	}
	if _, err := pool.Exec(ctx, "DELETE FROM chat_censored_words WHERE word='invalid entry'"); err != nil {
		t.Fatal(err)
	}
	for i := 2; i <= 105; i++ {
		input.CommandID = fmt.Sprintf("c%d", i)
		if _, err := repository.Append(ctx, input); err != nil {
			t.Fatal(err)
		}
	}
	page, err := repository.ListAfter(ctx, input.RoomID, 0)
	if err != nil || len(page.Messages) != 100 || !page.HasMore || page.MessageSeq != 105 || page.Messages[0] != first.Message {
		t.Fatalf("page=%+v err=%v", page, err)
	}
	for i, message := range page.Messages {
		if message.MessageSeq != int64(i+1) {
			t.Fatal("wrong order")
		}
	}
	last, err := repository.ListAfter(ctx, input.RoomID, 100)
	if err != nil || len(last.Messages) != 5 || last.HasMore || last.Messages[0].MessageSeq != 101 {
		t.Fatalf("last=%+v err=%v", last, err)
	}
	for _, after := range []int64{105, 999} {
		empty, err := repository.ListAfter(ctx, input.RoomID, after)
		if err != nil || empty.Messages == nil || len(empty.Messages) != 0 || empty.HasMore || empty.AfterSeq != after {
			t.Fatalf("empty=%+v err=%v", empty, err)
		}
	}
	other, err := repository.ListAfter(ctx, "other-room", 0)
	if err != nil || len(other.Messages) != 0 || other.MessageSeq != 0 {
		t.Fatalf("other=%+v err=%v", other, err)
	}
	// A missing dictionary must fail closed too, without changing the counter.
	if _, err := pool.Exec(ctx, "DROP TABLE chat_censored_words"); err != nil {
		t.Fatal(err)
	}
	input.CommandID = "dictionary-down"
	if _, err := repository.Append(ctx, input); !errors.Is(err, chat.ErrCensorshipUnavailable) {
		t.Fatalf("got %v", err)
	}
	if seq, err := repository.CurrentSeq(ctx, input.RoomID); err != nil || seq != 105 {
		t.Fatalf("seq=%d err=%v", seq, err)
	}
}

func TestPostgresRussianDictionarySeed(t *testing.T) {
	pool, _ := setupDatabase(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var count int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM chat_censored_words WHERE word <> 'КрутыеБобры'").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 231 {
		t.Fatalf("seed entries=%d, want 231", count)
	}
	if err := migrations.Apply(ctx, pool); err != nil {
		t.Fatal("repeat migration:", err)
	}
}

func TestPostgresUpgradePreservesExistingMessages(t *testing.T) {
	pool, _ := setupDatabase(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	down, err := os.ReadFile("../../../migrations/002_author_and_dictionary.down.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, string(down)); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "DELETE FROM chat_schema_migrations WHERE name='002_author_and_dictionary.up.sql'"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO chat_room_counters(room_id,last_message_seq) VALUES ('old-room',1);
		INSERT INTO chat_messages(message_id,room_id,participant_id,message_seq,text,created_at)
		VALUES ('old-message','old-room','old-participant',1,'original',now());
		INSERT INTO chat_commands(room_id,participant_id,command_id,original_text,message_id)
		VALUES ('old-room','old-participant','old-command','original','old-message');`); err != nil {
		t.Fatal(err)
	}
	if err := migrations.Apply(ctx, pool); err != nil {
		t.Fatal(err)
	}
	repository := postgres.NewRepository(pool)
	input := chat.NewMessage{RoomID: "old-room", ParticipantID: "old-participant", CommandID: "old-command", Text: "original", DisplayName: "New name", CensorshipEnabled: true}
	retry, err := repository.Append(ctx, input)
	if err != nil || !retry.Duplicate || retry.Message.MessageSeq != 1 || retry.Message.DisplayName != "old-participant" || retry.Message.Text != "original" {
		t.Fatalf("upgrade changed saved result: %+v %v", retry, err)
	}
	input.CommandID = "new-command"
	next, err := repository.Append(ctx, input)
	if err != nil || next.Message.MessageSeq != 2 || next.Message.DisplayName != "New name" {
		t.Fatalf("new=%+v err=%v", next, err)
	}
}
