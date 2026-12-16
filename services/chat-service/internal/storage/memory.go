package storage

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"sync"
	"time"

	"plotina/chat-service/internal/censorship"
	"plotina/chat-service/internal/chat"
)

// MemoryRepository is temporary storage for local development and tests.
// Data is lost on restart; the mutex coordinates only this instance.
type MemoryRepository struct {
	mu        sync.Mutex
	sequences map[string]int64
	commands  map[commandKey]chat.Message
	originals map[commandKey]string
	messages  map[string][]chat.Message
	words     []string
}

type commandKey struct {
	roomID        string
	participantID string
	commandID     string
}

func NewMemoryRepository() *MemoryRepository {
	return &MemoryRepository{
		sequences: make(map[string]int64),
		commands:  make(map[commandKey]chat.Message),
		originals: make(map[commandKey]string),
		messages:  make(map[string][]chat.Message),
	}
}

func (r *MemoryRepository) CurrentSeq(ctx context.Context, roomID string) (int64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	return r.sequences[roomID], nil
}

func (r *MemoryRepository) Append(ctx context.Context, input chat.NewMessage) (chat.SendResult, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if err := ctx.Err(); err != nil {
		return chat.SendResult{}, err
	}

	key := commandKey{roomID: input.RoomID, participantID: input.ParticipantID, commandID: input.CommandID}
	if message, ok := r.commands[key]; ok {
		if r.originals[key] != input.Text {
			return chat.SendResult{}, chat.ErrCommandIDConflict
		}
		return chat.SendResult{CommandID: input.CommandID, Duplicate: true, Message: message}, nil
	}
	text := input.Text
	if input.CensorshipEnabled {
		var err error
		text, err = censorship.Filter(input.Text, r.words)
		if err != nil {
			return chat.SendResult{}, err
		}
	}

	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return chat.SendResult{}, err
	}
	message := chat.Message{
		MessageID:     hex.EncodeToString(id[:]),
		RoomID:        input.RoomID,
		ParticipantID: input.ParticipantID,
		Text:          text,
		DisplayName:   input.DisplayName,
		CreatedAt:     time.Now().UTC(),
		MessageSeq:    r.sequences[input.RoomID] + 1,
	}
	r.sequences[input.RoomID] = message.MessageSeq
	r.commands[key] = message
	r.originals[key] = input.Text
	r.messages[input.RoomID] = append(r.messages[input.RoomID], message)

	return chat.SendResult{CommandID: input.CommandID, Message: message}, nil
}

// SetCensoredWords is a development/test helper, not a public dictionary API.
func (r *MemoryRepository) SetCensoredWords(words []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.words = append([]string(nil), words...)
}

func (r *MemoryRepository) ListAfter(ctx context.Context, roomID string, afterSeq int64) (chat.Messages, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return chat.Messages{}, err
	}
	result := chat.Messages{AfterSeq: afterSeq, MessageSeq: r.sequences[roomID], Messages: []chat.Message{}}
	for _, message := range r.messages[roomID] {
		if message.MessageSeq <= afterSeq {
			continue
		}
		if len(result.Messages) == 100 {
			result.HasMore = true
			break
		}
		result.Messages = append(result.Messages, message)
	}
	return result, nil
}
