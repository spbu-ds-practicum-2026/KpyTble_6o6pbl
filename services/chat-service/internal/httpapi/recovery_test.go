package httpapi_test

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"plotina/chat-service/internal/chat"
	"plotina/chat-service/internal/httpapi"
	"plotina/chat-service/internal/rooms"
	"plotina/chat-service/internal/storage"
)

func TestRecoveryHTTPParameters(t *testing.T) {
	checker := rooms.NewFakeMembershipChecker(map[string]chat.Membership{"t": {RoomID: "r", ParticipantID: "p", DisplayName: "Имя", Connected: true}})
	handler := httpapi.NewHandler(chat.NewService(checker, storage.NewMemoryRepository()))
	for _, query := range []string{"", "afterSeq=-1", "afterSeq=1.5", "afterSeq=abc", "afterSeq=1&afterSeq=2", "afterSeq=0&toSeq=10", "afterSeq=9223372036854775808", "afterSeq=%2B1"} {
		req := httptest.NewRequest("GET", "/rooms/r/messages?"+query, nil)
		req.Header.Set("Authorization", "Bearer t")
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, req)
		if recorder.Code != 422 {
			t.Fatalf("query=%s status=%d body=%s", query, recorder.Code, recorder.Body.String())
		}
	}
	for _, token := range []string{"", "bad", "t"} {
		req := httptest.NewRequest("GET", "/rooms/r/messages?afterSeq=0", nil)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, req)
		if token != "t" {
			if recorder.Code != 401 {
				t.Fatal(recorder.Code)
			}
			continue
		}
		var result chat.Messages
		if err := json.Unmarshal(recorder.Body.Bytes(), &result); err != nil || recorder.Code != 200 || result.Messages == nil || result.MessageSeq != 0 {
			t.Fatalf("body=%s err=%v", recorder.Body.String(), err)
		}
	}
}

func TestHTTPFilteredTextAndAuthorInAllResponses(t *testing.T) {
	repository := storage.NewMemoryRepository()
	repository.SetCensoredWords([]string{"bad"})
	member := chat.Membership{RoomID: "r", ParticipantID: "p", DisplayName: "Alice", Connected: true, CensorshipEnabled: true}
	handler := httpapi.NewHandler(chat.NewService(rooms.NewFakeMembershipChecker(map[string]chat.Membership{"t": member}), repository))
	request := func(method, path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer t")
		req.Header.Set("Content-Type", "application/json")
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, req)
		return recorder
	}
	for i := 0; i < 2; i++ {
		response := request("POST", "/rooms/r/messages", `{"command_id":"c","text":"bad!"}`)
		var result chat.SendResult
		if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil || response.Code != 200 || result.Message.Text != "***!" || result.Message.DisplayName != "Alice" || result.Duplicate != (i == 1) {
			t.Fatalf("body=%s err=%v", response.Body.String(), err)
		}
	}
	response := request("GET", "/rooms/r/messages?afterSeq=0", "")
	var page chat.Messages
	if err := json.Unmarshal(response.Body.Bytes(), &page); err != nil || response.Code != 200 || len(page.Messages) != 1 || page.Messages[0].Text != "***!" || page.Messages[0].DisplayName != "Alice" {
		t.Fatalf("body=%s err=%v", response.Body.String(), err)
	}
	repository.SetCensoredWords([]string{"invalid entry"})
	response = request("POST", "/rooms/r/messages", `{"command_id":"c2","text":"bad!"}`)
	if response.Code != 503 || !strings.Contains(response.Body.String(), `"code":"censorship_unavailable"`) {
		t.Fatal(response.Body.String())
	}
}
