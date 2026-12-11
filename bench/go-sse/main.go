package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
)

var (
	openBytes = []byte(": open\n\n")
	pingBytes = []byte(": ping\n\n")
)

func parseHeartbeatMs() time.Duration {
	raw := os.Getenv("HEARTBEAT_MS")
	if raw == "" {
		return 15000 * time.Millisecond
	}
	ms, err := strconv.Atoi(raw)
	if err != nil {
		fmt.Fprintf(os.Stderr, "invalid HEARTBEAT_MS %q: %v\n", raw, err)
		os.Exit(1)
	}
	return time.Duration(ms) * time.Millisecond
}

func sseHandler(heartbeatInterval time.Duration) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "streaming unsupported", http.StatusInternalServerError)
			return
		}

		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")

		if _, err := w.Write(openBytes); err != nil {
			return
		}
		flusher.Flush()

		ctx := r.Context()
		if heartbeatInterval <= 0 {
			<-ctx.Done()
			return
		}

		ticker := time.NewTicker(heartbeatInterval)
		defer ticker.Stop()

		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if _, err := w.Write(pingBytes); err != nil {
					return
				}
				flusher.Flush()
			}
		}
	}
}

// wsHandler is the usual gorilla/websocket shape (its chat example): the handler goroutine reads, a second goroutine
// writes. Defaults everywhere: no compression, default buffer sizes. RX-24 AC-4.
func wsHandler(heartbeatInterval time.Duration) http.HandlerFunc {
	upgrader := websocket.Upgrader{}
	return func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		if err := conn.WriteMessage(websocket.TextMessage, []byte("open")); err != nil {
			return
		}
		done := make(chan struct{})
		go func() {
			defer close(done)
			for {
				if _, _, err := conn.ReadMessage(); err != nil {
					return
				}
			}
		}()
		if heartbeatInterval <= 0 {
			<-done
			return
		}
		ticker := time.NewTicker(heartbeatInterval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				if err := conn.WriteMessage(websocket.TextMessage, []byte("ping")); err != nil {
					return
				}
			}
		}
	}
}

func main() {
	heartbeatInterval := parseHeartbeatMs()
	port := os.Getenv("PORT")
	if port == "" {
		port = "0"
	}

	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", port))
	if err != nil {
		fmt.Fprintf(os.Stderr, "listen error: %v\n", err)
		os.Exit(1)
	}

	mux := http.NewServeMux()
	handler := sseHandler(heartbeatInterval)
	mux.HandleFunc("/sse", handler)
	mux.HandleFunc("/events", handler)
	mux.HandleFunc("/ws", wsHandler(heartbeatInterval))

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	srv := &http.Server{
		Handler:     mux,
		BaseContext: func(net.Listener) context.Context { return ctx },
	}

	serveErr := make(chan error, 1)
	go func() {
		err := srv.Serve(ln)
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErr <- err
			return
		}
		serveErr <- nil
	}()

	actualPort := ln.Addr().(*net.TCPAddr).Port
	fmt.Printf("ready %d\n", actualPort)

	select {
	case err := <-serveErr:
		if err != nil {
			fmt.Fprintf(os.Stderr, "server error: %v\n", err)
			os.Exit(1)
		}
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			_ = srv.Close()
		}
		if err := <-serveErr; err != nil {
			fmt.Fprintf(os.Stderr, "server error: %v\n", err)
			os.Exit(1)
		}
	}
}
