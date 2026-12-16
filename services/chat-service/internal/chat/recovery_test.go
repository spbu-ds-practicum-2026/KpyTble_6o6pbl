package chat_test

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"plotina/chat-service/internal/chat"
	"plotina/chat-service/internal/rooms"
	"plotina/chat-service/internal/storage"
)

func TestCensorshipSnapshotAndRetries(t *testing.T) {
	ctx := context.Background()
	repository := storage.NewMemoryRepository()
	repository.SetCensoredWords([]string{"слово"})
	member := chat.Membership{RoomID: "room-1", ParticipantID: "p1", DisplayName: "Alice", Connected: true, CensorshipEnabled: true}
	serviceFor := func() *chat.Service {
		return chat.NewService(rooms.NewFakeMembershipChecker(map[string]chat.Membership{"token": member}), repository)
	}
	input := chat.SendCommand{RoomID: "room-1", SessionToken: "token", CommandID: "c1", Text: "слово!"}
	first, err := serviceFor().SendMessage(ctx, input)
	if err != nil || first.Message.Text != "*****!" || first.Message.DisplayName != "Alice" {
		t.Fatalf("first=%+v err=%v", first, err)
	}
	member.CensorshipEnabled = false
	member.DisplayName = "Bob"
	repository.SetCensoredWords([]string{"invalid entry"})
	retry, err := serviceFor().SendMessage(ctx, input)
	if err != nil || !retry.Duplicate || retry.Message != first.Message {
		t.Fatalf("retry=%+v err=%v", retry, err)
	}
	// Even with a broken dictionary and filtering enabled, an existing command
	// is returned without filtering. Changed raw text must still conflict.
	member.CensorshipEnabled = true
	if _, err := serviceFor().SendMessage(ctx, input); err != nil {
		t.Fatal(err)
	}
	input.Text = "*****!"
	if _, err := serviceFor().SendMessage(ctx, input); !errors.Is(err, chat.ErrCommandIDConflict) {
		t.Fatalf("got %v", err)
	}
	input.CommandID = "c2"
	if _, err := serviceFor().SendMessage(ctx, input); !errors.Is(err, chat.ErrCensorshipUnavailable) {
		t.Fatalf("got %v", err)
	}
	member.CensorshipEnabled = false
	next, err := serviceFor().SendMessage(ctx, input)
	if err != nil || next.Message.MessageSeq != 2 || next.Message.DisplayName != "Bob" {
		t.Fatalf("next=%+v err=%v", next, err)
	}
	page, err := serviceFor().GetChatMessages(ctx, "room-1", "token", 0)
	if err != nil || len(page.Messages) != 2 || page.Messages[0] != first.Message {
		t.Fatalf("page=%+v err=%v", page, err)
	}
	member.Connected = false
	input.CommandID = "c3"
	if _, err := serviceFor().SendMessage(ctx, input); !errors.Is(err, chat.ErrParticipantDisconnected) {
		t.Fatalf("got %v", err)
	}
	// A valid disconnected session may still read; only new sends require connected.
	if _, err := serviceFor().GetChatMessages(ctx, "room-1", "token", 0); err != nil {
		t.Fatal(err)
	}
}

func TestSingleLastMessageAfterCursor(t *testing.T) {
	service := newService()
	ctx := context.Background()
	for i := 1; i <= 11; i++ {
		input := command()
		input.CommandID = fmt.Sprintf("single-%d", i)
		if _, err := service.SendMessage(ctx, input); err != nil {
			t.Fatal(err)
		}
	}
	page, err := service.GetChatMessages(ctx, "room-1", "token-1", 10)
	if err != nil || page.AfterSeq != 10 || page.MessageSeq != 11 || page.HasMore ||
		len(page.Messages) != 1 || page.Messages[0].MessageSeq != 11 {
		t.Fatalf("page=%+v err=%v", page, err)
	}
}

func TestMessageRecoveryPaginationAndAccess(t *testing.T) {
	service := newService()
	ctx := context.Background()
	empty, err := service.GetChatMessages(ctx, "room-1", "token-1", 0)
	if err != nil || empty.Messages == nil || len(empty.Messages) != 0 || empty.HasMore || empty.MessageSeq != 0 {
		t.Fatalf("empty=%+v err=%v", empty, err)
	}
	for i := 1; i <= 105; i++ {
		input := command()
		input.CommandID = fmt.Sprintf("page-%d", i)
		if _, err := service.SendMessage(ctx, input); err != nil {
			t.Fatal(err)
		}
	}
	first, err := service.GetChatMessages(ctx, "room-1", "token-1", 0)
	if err != nil || len(first.Messages) != 100 || !first.HasMore || first.MessageSeq != 105 {
		t.Fatalf("first=%+v err=%v", first, err)
	}
	for i, message := range first.Messages {
		if message.MessageSeq != int64(i+1) {
			t.Fatal("messages are out of order")
		}
	}
	last, err := service.GetChatMessages(ctx, "room-1", "token-2", 100)
	if err != nil || len(last.Messages) != 5 || last.HasMore || last.Messages[0].MessageSeq != 101 {
		t.Fatalf("last=%+v err=%v", last, err)
	}
	for _, after := range []int64{105, 999} {
		page, err := service.GetChatMessages(ctx, "room-1", "token-1", after)
		if err != nil || len(page.Messages) != 0 || page.HasMore || page.AfterSeq != after || page.MessageSeq != 105 {
			t.Fatalf("page=%+v err=%v", page, err)
		}
	}
	for _, test := range []struct {
		room, token string
		after       int64
		want        error
	}{
		{"room-1", "", 0, chat.ErrUnauthorized}, {"room-1", "bad", 0, chat.ErrUnauthorized},
		{"room-2", "token-1", 0, chat.ErrForbidden}, {"room-1", "token-1", -1, chat.ErrInvalidCommand},
	} {
		if _, err := service.GetChatMessages(ctx, test.room, test.token, test.after); !errors.Is(err, test.want) {
			t.Fatalf("got %v want %v", err, test.want)
		}
	}
}
