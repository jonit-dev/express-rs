package main

import (
	"compress/gzip"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"math/rand/v2"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/andybalholm/brotli"
)

type item struct {
	ID    int      `json:"id"`
	Name  string   `json:"name"`
	Price float64  `json:"price"`
	Tags  []string `json:"tags"`
}

var defaultItems = func() []item {
	out := make([]item, 40)
	for i := range out {
		out[i] = item{
			ID:    i,
			Name:  "item-" + strconv.Itoa(i),
			Price: float64(i) * 3.5,
			Tags:  []string{"a", "b"},
		}
	}
	return out
}()

var hits atomic.Int64

var brotliPool = sync.Pool{
	New: func() any {
		return brotli.NewWriterLevel(io.Discard, 4)
	},
}

var gzipPool = sync.Pool{
	New: func() any {
		w, _ := gzip.NewWriterLevel(io.Discard, gzip.DefaultCompression)
		return w
	},
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: go-workloads <workload>")
		os.Exit(1)
	}
	workload := os.Args[1]
	if workload == "tls" {
		serveTLS()
		return
	}
	handler, ok := buildWorkload(workload)
	if !ok {
		fmt.Fprintf(os.Stderr, "unknown workload %s\n", workload)
		os.Exit(1)
	}

	port := os.Getenv("PORT")
	if port == "" {
		port = "3918"
	}
	ln, err := net.Listen("tcp", "127.0.0.1:"+port)
	if err != nil {
		log.Fatal(err)
	}

	fmt.Println("ready")
	_ = os.Stdout.Sync()

	srv := &http.Server{Handler: handler}
	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}

func serveTLS() {
	cert, err := tls.LoadX509KeyPair(os.Getenv("TLS_CERT"), os.Getenv("TLS_KEY"))
	if err != nil {
		log.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /users/{id}", handleHello)

	port := os.Getenv("PORT")
	if port == "" {
		port = "3928"
	}
	protos := []string{"h2", "http/1.1"}
	srv := &http.Server{Handler: mux}
	if os.Getenv("PROTO") == "h1" {
		protos = []string{"http/1.1"}
		srv.TLSNextProto = make(map[string]func(*http.Server, *tls.Conn, http.Handler))
	}
	tlsCfg := &tls.Config{
		Certificates: []tls.Certificate{cert},
		NextProtos:   protos,
	}
	srv.TLSConfig = tlsCfg
	tcpLn, err := net.Listen("tcp", "127.0.0.1:"+port)
	if err != nil {
		log.Fatal(err)
	}
	ln := tls.NewListener(tcpLn, tlsCfg)

	fmt.Println("ready")
	_ = os.Stdout.Sync()

	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}

func buildWorkload(name string) (http.Handler, bool) {
	mux := http.NewServeMux()
	switch name {
	case "hello":
		mux.HandleFunc("GET /users/{id}", handleHello)
		return mux, true
	case "hello-pure":
		mux.HandleFunc("GET /users/{id}", handleHelloPure)
		return mux, true
	case "routes-pure":
		for i := range 1000 {
			route := i
			mux.HandleFunc("GET /r"+strconv.Itoa(route)+"/{id}", func(w http.ResponseWriter, r *http.Request) {
				writeJSON(w, http.StatusOK, struct {
					Route int     `json:"route"`
					ID    string  `json:"id"`
					N     float64 `json:"n"`
				}{Route: route, ID: r.PathValue("id"), N: rand.Float64()})
			})
		}
		return mux, true
	case "routes-1000":
		for i := range 1000 {
			route := i
			mux.HandleFunc("GET /r"+strconv.Itoa(route)+"/{id}", func(w http.ResponseWriter, r *http.Request) {
				writeJSON(w, http.StatusOK, struct {
					Route int    `json:"route"`
					ID    string `json:"id"`
					N     int64  `json:"n"`
				}{
					Route: route,
					ID:    r.PathValue("id"),
					N:     hits.Add(1),
				})
			})
		}
		return mux, true
	case "realistic-stack":
		mux.HandleFunc("GET /api/items/{id}", handleRealistic)
		return helmetMiddleware(corsMiddleware(morganMiddleware(mux))), true
	case "static-br":
		fs := http.FileServer(http.Dir(resolvePublicDir()))
		return compressMiddleware(fs), true
	case "json-post":
		mux.HandleFunc("POST /orders", handleOrderPost)
		return corsMiddleware(mux), true
	case "api":
		mux.HandleFunc("GET /api/items/{id}", handleAPI)
		return corsMiddleware(compressMiddleware(mux)), true
	case "dynamic-gzip", "dynamic-br":
		mux.HandleFunc("GET /dyn/{id}", handleDynamic)
		return compressMiddleware(mux), true
	case "validate-shape":
		mux.HandleFunc("POST /validate", handleValidate)
		return mux, true
	default:
		return nil, false
	}
}

func resolvePublicDir() string {
	if p := os.Getenv("PUBLIC_DIR"); p != "" {
		return p
	}
	if info, err := os.Stat("bench/public"); err == nil && info.IsDir() {
		return "bench/public"
	}
	if info, err := os.Stat("../public"); err == nil && info.IsDir() {
		return "../public"
	}
	return filepath.Clean("bench/public")
}

func handleHello(w http.ResponseWriter, r *http.Request) {
	var qPtr *string
	if q := r.URL.Query(); q.Has("q") {
		val := q.Get("q")
		qPtr = &val
	}
	writeJSON(w, http.StatusOK, struct {
		ID string  `json:"id"`
		Q  *string `json:"q,omitempty"`
		N  int64   `json:"n"`
	}{
		ID: r.PathValue("id"),
		Q:  qPtr,
		N:  hits.Add(1),
	})
}

// handleHelloPure is hello with rand.Float64() as the per-request value, like the JS Math.random() route.
func handleHelloPure(w http.ResponseWriter, r *http.Request) {
	var qPtr *string
	if q := r.URL.Query(); q.Has("q") {
		val := q.Get("q")
		qPtr = &val
	}
	writeJSON(w, http.StatusOK, struct {
		ID string  `json:"id"`
		Q  *string `json:"q,omitempty"`
		N  float64 `json:"n"`
	}{ID: r.PathValue("id"), Q: qPtr, N: rand.Float64()})
}

func handleRealistic(w http.ResponseWriter, r *http.Request) {
	var sid string
	if c, err := r.Cookie("sid"); err == nil {
		sid = c.Value
	}
	writeJSON(w, http.StatusOK, struct {
		ID    string `json:"id"`
		Sid   string `json:"sid,omitempty"`
		N     int64  `json:"n"`
		Items []item `json:"items"`
	}{
		ID:    r.PathValue("id"),
		Sid:   sid,
		N:     hits.Add(1),
		Items: defaultItems,
	})
}

func handleAPI(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, struct {
		ID    string `json:"id"`
		Items []item `json:"items"`
	}{
		ID:    r.PathValue("id"),
		Items: defaultItems,
	})
}

type dynamicRow struct {
	ID    int      `json:"id"`
	Name  string   `json:"name"`
	Score int64    `json:"score"`
	Tags  []string `json:"tags"`
}

// handleDynamic builds the same fresh ~22 KB body per request as the JS dynamic route.
func handleDynamic(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	n := hits.Add(1)
	rows := make([]dynamicRow, 300)
	for i := range rows {
		rows[i] = dynamicRow{
			ID:    i,
			Name:  "row-" + id + "-" + strconv.FormatInt(n, 10) + "-" + strconv.Itoa(i),
			Score: (int64(i)*7 + n) % 1000,
			Tags:  []string{"alpha", "beta", "t" + strconv.FormatInt((int64(i)+n)%17, 10)},
		}
	}
	writeJSON(w, http.StatusOK, struct {
		ID   string       `json:"id"`
		N    int64        `json:"n"`
		Rows []dynamicRow `json:"rows"`
	}{ID: id, N: n, Rows: rows})
}

type orderRequest struct {
	User *struct {
		ID   *float64 `json:"id"`
		Name *string  `json:"name"`
	} `json:"user"`
	Items []*float64 `json:"items"`
}

func validateOrder(req *orderRequest) string {
	if req.User == nil || req.User.ID == nil {
		return "user.id must be an integer"
	}
	idVal := *req.User.ID
	if math.IsNaN(idVal) || math.IsInf(idVal, 0) || math.Trunc(idVal) != idVal {
		return "user.id must be an integer"
	}
	if req.User.Name == nil || *req.User.Name == "" {
		return "user.name must be a non-empty string"
	}
	if len(req.Items) < 1 || len(req.Items) > 100 {
		return "items must hold 1 to 100 numbers"
	}
	for _, x := range req.Items {
		if x == nil || math.IsNaN(*x) || math.IsInf(*x, 0) {
			return "items must be numbers"
		}
	}
	return ""
}

func handleOrderPost(w http.ResponseWriter, r *http.Request) {
	var req orderRequest
	dec := json.NewDecoder(io.LimitReader(r.Body, 1<<20))
	if err := dec.Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid order body"})
		return
	}
	if msg := validateOrder(&req); msg != "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": msg})
		return
	}
	var total float64
	for _, x := range req.Items {
		total += *x
	}
	writeJSON(w, http.StatusCreated, struct {
		ID    int64   `json:"id"`
		User  string  `json:"user"`
		Total float64 `json:"total"`
	}{
		ID:    hits.Add(1),
		User:  *req.User.Name,
		Total: total,
	})
}

// RX-25 AC-4: an auth header and two JSON fields -> 401/400 or a shaped 200 with a fresh timestamp.
func handleValidate(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Authorization") != "Bearer bench" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
		return
	}
	var req struct {
		Name *string  `json:"name"`
		Qty  *float64 `json:"qty"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid body"})
		return
	}
	if req.Name == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "name is required"})
		return
	}
	if req.Qty == nil || *req.Qty < 1 || *req.Qty > 100 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "qty must be 1 to 100"})
		return
	}
	writeJSON(w, http.StatusOK, struct {
		OK   bool    `json:"ok"`
		Name string  `json:"name"`
		Qty  float64 `json:"qty"`
		At   int64   `json:"at"`
	}{true, "item-" + *req.Name, *req.Qty, time.Now().UnixMilli()})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

const cspHeader = "default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';img-src 'self' data:;object-src 'none';script-src 'self';script-src-attr 'none';style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests"

func helmetMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", cspHeader)
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		h.Set("Origin-Agent-Cluster", "?1")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-DNS-Prefetch-Control", "off")
		h.Set("X-Download-Options", "noopen")
		h.Set("X-Frame-Options", "SAMEORIGIN")
		h.Set("X-Permitted-Cross-Domain-Policies", "none")
		h.Set("X-Xss-Protection", "0")
		next.ServeHTTP(w, r)
	})
}

func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Access-Control-Allow-Origin", "*")
		if r.Method == http.MethodOptions {
			h.Set("Access-Control-Allow-Methods", "GET,HEAD,PUT,PATCH,POST,DELETE")
			h.Add("Vary", "Access-Control-Request-Headers")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

type logRecorder struct {
	http.ResponseWriter
	status int
	bytes  int
}

func (rec *logRecorder) WriteHeader(status int) {
	rec.status = status
	rec.ResponseWriter.WriteHeader(status)
}

func (rec *logRecorder) Write(p []byte) (int, error) {
	if rec.status == 0 {
		rec.status = http.StatusOK
	}
	n, err := rec.ResponseWriter.Write(p)
	rec.bytes += n
	return n, err
}

func morganMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rec := &logRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r)
		host, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil {
			host = r.RemoteAddr
		}
		ref := r.Referer()
		if ref == "" {
			ref = "-"
		}
		ua := r.UserAgent()
		if ua == "" {
			ua = "-"
		}
		_, _ = fmt.Fprintf(
			io.Discard,
			"%s - - [%s] \"%s %s %s\" %d %d \"%s\" \"%s\"\n",
			host,
			time.Now().UTC().Format("02/Jan/2006:15:04:05 +0000"),
			r.Method,
			r.RequestURI,
			r.Proto,
			rec.status,
			rec.bytes,
			ref,
			ua,
		)
	})
}

type writeCloser interface {
	io.WriteCloser
	Reset(io.Writer)
}

type compressWriter struct {
	http.ResponseWriter
	enc         string
	pool        *sync.Pool
	cw          writeCloser
	wroteHeader bool
	bypass      bool
}

func (c *compressWriter) WriteHeader(status int) {
	if c.wroteHeader {
		return
	}
	c.wroteHeader = true
	h := c.ResponseWriter.Header()
	if status < 200 || status == http.StatusNoContent || status == http.StatusNotModified ||
		status == http.StatusPartialContent || status >= 400 || h.Get("Content-Encoding") != "" {
		c.bypass = true
		c.ResponseWriter.WriteHeader(status)
		return
	}
	h.Set("Content-Encoding", c.enc)
	h.Del("Content-Length")
	h.Del("Accept-Ranges")
	cw := c.pool.Get().(writeCloser)
	cw.Reset(c.ResponseWriter)
	c.cw = cw
	c.ResponseWriter.WriteHeader(status)
}

func (c *compressWriter) Write(p []byte) (int, error) {
	if !c.wroteHeader {
		c.WriteHeader(http.StatusOK)
	}
	if c.bypass || c.cw == nil {
		return c.ResponseWriter.Write(p)
	}
	return c.cw.Write(p)
}

func (c *compressWriter) Close() {
	if c.cw != nil {
		_ = c.cw.Close()
		c.cw.Reset(io.Discard)
		c.pool.Put(c.cw)
		c.cw = nil
	}
}

func negotiateEncoding(header string) string {
	hasBr, hasGzip := false, false
	for part := range strings.SplitSeq(header, ",") {
		name, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		name = strings.ToLower(strings.TrimSpace(name))
		if qDisabled(params) {
			continue
		}
		if name == "br" {
			hasBr = true
		} else if name == "gzip" {
			hasGzip = true
		}
	}
	if hasBr {
		return "br"
	}
	if hasGzip {
		return "gzip"
	}
	return ""
}

func qDisabled(params string) bool {
	for param := range strings.SplitSeq(params, ";") {
		k, v, ok := strings.Cut(strings.TrimSpace(param), "=")
		if ok && strings.EqualFold(strings.TrimSpace(k), "q") {
			if q, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && q <= 0 {
				return true
			}
		}
	}
	return false
}

func compressMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		addVary(w.Header(), "Accept-Encoding")
		enc := negotiateEncoding(r.Header.Get("Accept-Encoding"))
		if enc == "" || r.Method == http.MethodHead {
			next.ServeHTTP(w, r)
			return
		}
		pool := &gzipPool
		if enc == "br" {
			pool = &brotliPool
		}
		cw := &compressWriter{ResponseWriter: w, enc: enc, pool: pool}
		defer cw.Close()
		next.ServeHTTP(cw, r)
	})
}

func addVary(h http.Header, val string) {
	for _, existing := range h.Values("Vary") {
		for token := range strings.SplitSeq(existing, ",") {
			if strings.EqualFold(strings.TrimSpace(token), val) {
				return
			}
		}
	}
	h.Add("Vary", val)
}
