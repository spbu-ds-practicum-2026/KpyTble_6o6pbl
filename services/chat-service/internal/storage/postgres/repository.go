package postgres

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"plotina/chat-service/internal/censorship"
	"plotina/chat-service/internal/chat"
)

type Repository struct {
	pool *pgxpool.Pool
}

var _ chat.MessageRepository = (*Repository)(nil)

func NewRepository(pool *pgxpool.Pool) *Repository {
	return &Repository{pool: pool}
}

func (r *Repository) CurrentSeq(ctx context.Context, roomID string) (int64, error) {
	var seq int64
	err := r.pool.QueryRow(ctx, `
		SELECT last_message_seq FROM chat_room_counters WHERE room_id = $1`, roomID).Scan(&seq)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("read room counter: %w", err)
	}
	return seq, nil
}

func (r *Repository) Append(ctx context.Context, input chat.NewMessage) (chat.SendResult, error) {
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return chat.SendResult{}, fmt.Errorf("begin message transaction: %w", err)
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = tx.Rollback(cleanup)
	}()

	if _, err := tx.Exec(ctx, `
		INSERT INTO chat_room_counters (room_id) VALUES ($1)
		ON CONFLICT (room_id) DO NOTHING`, input.RoomID); err != nil {
		return chat.SendResult{}, fmt.Errorf("ensure room counter: %w", err)
	}
	var seq int64
	if err := tx.QueryRow(ctx, `
		SELECT last_message_seq FROM chat_room_counters
		WHERE room_id = $1 FOR UPDATE`, input.RoomID).Scan(&seq); err != nil {
		return chat.SendResult{}, fmt.Errorf("lock room counter: %w", err)
	}

	// All commands in this room take the same row lock before checking retries.
	// This also serializes concurrent copies across different service instances.
	var message chat.Message
	var originalText string
	err = tx.QueryRow(ctx, `
		SELECT c.original_text, m.message_id, m.room_id, m.participant_id,
		       m.message_seq, m.text, m.created_at, m.display_name
		FROM chat_commands c
		JOIN chat_messages m ON m.message_id = c.message_id
		WHERE c.room_id = $1 AND c.participant_id = $2 AND c.command_id = $3`,
		input.RoomID, input.ParticipantID, input.CommandID,
	).Scan(&originalText, &message.MessageID, &message.RoomID, &message.ParticipantID,
		&message.MessageSeq, &message.Text, &message.CreatedAt, &message.DisplayName)
	if err == nil {
		if originalText != input.Text {
			return chat.SendResult{}, chat.ErrCommandIDConflict
		}
		if err := tx.Commit(ctx); err != nil {
			return chat.SendResult{}, fmt.Errorf("commit repeated command: %w", err)
		}
		message.CreatedAt = message.CreatedAt.UTC()
		return chat.SendResult{CommandID: input.CommandID, Duplicate: true, Message: message}, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return chat.SendResult{}, fmt.Errorf("find command result: %w", err)
	}
	text := input.Text
	if input.CensorshipEnabled {
		words, err := readWords(ctx, tx)
		if err != nil {
			return chat.SendResult{}, fmt.Errorf("%w: dictionary unavailable", chat.ErrCensorshipUnavailable)
		}
		text, err = censorship.Filter(input.Text, words)
		if err != nil {
			return chat.SendResult{}, err
		}
	}

	if err := tx.QueryRow(ctx, `
		UPDATE chat_room_counters SET last_message_seq = last_message_seq + 1
		WHERE room_id = $1 RETURNING last_message_seq`, input.RoomID).Scan(&seq); err != nil {
		return chat.SendResult{}, fmt.Errorf("increment room counter: %w", err)
	}
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return chat.SendResult{}, fmt.Errorf("generate message ID: %w", err)
	}
	message = chat.Message{
		MessageID: hex.EncodeToString(id[:]), RoomID: input.RoomID,
		ParticipantID: input.ParticipantID, Text: text, MessageSeq: seq, DisplayName: input.DisplayName,
		// PostgreSQL stores timestamps with microsecond precision. Truncate before
		// returning so a retry reads back the exact same timestamp.
		CreatedAt: time.Now().UTC().Truncate(time.Microsecond),
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO chat_messages (message_id, room_id, participant_id, message_seq, text, created_at, display_name)
		VALUES ($1, $2, $3, $4, $5, $6, $7)`,
		message.MessageID, message.RoomID, message.ParticipantID, message.MessageSeq,
		message.Text, message.CreatedAt, message.DisplayName); err != nil {
		return chat.SendResult{}, fmt.Errorf("save message: %w", err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO chat_commands (room_id, participant_id, command_id, original_text, message_id)
		VALUES ($1, $2, $3, $4, $5)`,
		input.RoomID, input.ParticipantID, input.CommandID, input.Text, message.MessageID); err != nil {
		return chat.SendResult{}, fmt.Errorf("save command result: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return chat.SendResult{}, fmt.Errorf("commit message: %w", err)
	}
	return chat.SendResult{CommandID: input.CommandID, Message: message}, nil
}

func readWords(ctx context.Context, tx pgx.Tx) ([]string, error) {
	rows, err := tx.Query(ctx, "SELECT word FROM chat_censored_words ORDER BY word")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var words []string
	for rows.Next() {
		var word string
		if err := rows.Scan(&word); err != nil {
			return nil, err
		}
		words = append(words, word)
	}
	return words, rows.Err()
}

// ListAfter reads tail and page from one snapshot. New commits cannot create
// a page whose messages are beyond its reported tail.
func (r *Repository) ListAfter(ctx context.Context, roomID string, afterSeq int64) (chat.Messages, error) {
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return chat.Messages{}, err
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = tx.Rollback(cleanup)
	}()
	result := chat.Messages{AfterSeq: afterSeq, Messages: []chat.Message{}}
	err = tx.QueryRow(ctx, "SELECT last_message_seq FROM chat_room_counters WHERE room_id=$1", roomID).Scan(&result.MessageSeq)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return chat.Messages{}, err
	}
	rows, err := tx.Query(ctx, `SELECT message_id, room_id, participant_id, display_name, text, created_at, message_seq
		FROM chat_messages WHERE room_id=$1 AND message_seq>$2 AND message_seq<=$3
		ORDER BY message_seq LIMIT 101`, roomID, afterSeq, result.MessageSeq)
	if err != nil {
		return chat.Messages{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var message chat.Message
		if err := rows.Scan(&message.MessageID, &message.RoomID, &message.ParticipantID, &message.DisplayName,
			&message.Text, &message.CreatedAt, &message.MessageSeq); err != nil {
			return chat.Messages{}, err
		}
		message.CreatedAt = message.CreatedAt.UTC()
		if len(result.Messages) < 100 {
			result.Messages = append(result.Messages, message)
		} else {
			result.HasMore = true
		}
	}
	if err := rows.Err(); err != nil {
		return chat.Messages{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return chat.Messages{}, err
	}
	return result, nil
}
