package main

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// testPosterJPEG is a small real JPEG, the kind of frame the browser grabs.
func testPosterJPEG(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 64, 36)), nil); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// testClip stands in for an MP4 off the card: big enough that the upload is
// read in many pieces, with a recognisable pattern so a byte out of place
// shows.
func testClip() []byte {
	clip := make([]byte, 3<<20)
	for i := range clip {
		clip[i] = byte(i * 7)
	}
	return clip
}

// postGalleryUploadStreamed asks for the upload's progress as NDJSON, the way
// the frontend does for a video, and returns the events in order.
func postGalleryUploadStreamed(t *testing.T, body string) (*httptest.ResponseRecorder, []map[string]interface{}) {
	t.Helper()
	req := httptest.NewRequest("POST", "/api/gallery-upload", strings.NewReader(body))
	req.Header.Set("Accept", "application/x-ndjson")
	w := httptest.NewRecorder()
	galleryUploadHandler(w, req)

	var events []map[string]interface{}
	if !strings.HasPrefix(w.Header().Get("Content-Type"), "application/x-ndjson") {
		return w, nil
	}
	scanner := bufio.NewScanner(bytes.NewReader(w.Body.Bytes()))
	for scanner.Scan() {
		var event map[string]interface{}
		if err := json.Unmarshal(scanner.Bytes(), &event); err != nil {
			t.Fatalf("bad NDJSON line %q: %v", scanner.Text(), err)
		}
		events = append(events, event)
	}
	return w, events
}

func TestGalleryUploadStreamsAVideoWithItsPoster(t *testing.T) {
	var got galleryUploadRequest
	server := newFakeGallery(t, http.StatusCreated, `{"id":"7","kind":"video","url":"/photo/7"}`, &got)
	defer server.Close()

	clip := testClip()
	poster := testPosterJPEG(t)
	directory := withTestPhoto(t, "100_MVI_0042.MP4", clip)
	galleryBaseURL = server.URL
	galleryPassword = "hunter2"

	dataURL := "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(poster)
	w, events := postGalleryUploadStreamed(t, `{"directory":"`+directory+`","filename":"100_MVI_0042.MP4","title":"Heron","poster":"`+dataURL+`"}`)
	if w.Code != http.StatusOK || len(events) == 0 {
		t.Fatalf("status %d, events %v: %s", w.Code, events, w.Body.String())
	}

	if !bytes.Equal(got.body, clip) {
		t.Errorf("the gallery received %d bytes that differ from the %d-byte clip", len(got.body), len(clip))
	}
	if got.contentType != "video/mp4" || got.filename != "100_MVI_0042.MP4" {
		t.Errorf("video part = %q as %q", got.filename, got.contentType)
	}
	if !bytes.Equal(got.poster, poster) {
		t.Error("the poster frame did not arrive intact")
	}
	if got.password != "hunter2" || got.bodyPassword != "" {
		t.Errorf("password in header %q, in body %q; want it in the header only", got.password, got.bodyPassword)
	}
	if got.chunked || got.contentLength <= int64(len(clip)) {
		t.Errorf("chunked=%v length=%d: want the whole body's length declared up front", got.chunked, got.contentLength)
	}

	// start, some progress, processing once it has all gone, then done.
	if events[0]["type"] != "start" || events[0]["total"] != float64(len(clip)) {
		t.Errorf("first event = %v", events[0])
	}
	sawAll, sawProcessing := false, false
	for _, e := range events {
		if e["type"] == "progress" && e["sent"] == float64(len(clip)) {
			sawAll = true
		}
		if e["type"] == "processing" {
			sawProcessing = sawAll
		}
	}
	if !sawAll || !sawProcessing {
		t.Errorf("events %v: want progress to reach the whole clip, then processing", events)
	}
	last := events[len(events)-1]
	if last["type"] != "done" || last["url"] != server.URL+"/photo/7" {
		t.Errorf("last event = %v, want done with the page's url", last)
	}
}

func TestGalleryUploadStreamedFailureCarriesTheGallerysStatus(t *testing.T) {
	var got galleryUploadRequest
	server := newFakeGallery(t, http.StatusRequestEntityTooLarge, `{"error":"video is larger than 500 MB"}`, &got)
	defer server.Close()
	directory := withTestPhoto(t, "100_MVI_0042.MP4", testClip())
	galleryBaseURL = server.URL
	galleryPassword = "hunter2"

	_, events := postGalleryUploadStreamed(t, `{"directory":"`+directory+`","filename":"100_MVI_0042.MP4"}`)
	if len(events) == 0 {
		t.Fatal("no events")
	}
	last := events[len(events)-1]
	if last["type"] != "error" || last["status"] != float64(http.StatusRequestEntityTooLarge) || last["error"] != "video is larger than 500 MB" {
		t.Errorf("last event = %v, want the gallery's 413 and its message", last)
	}
	if got.poster != nil {
		t.Error("a poster was sent though none was given")
	}
}

func TestGalleryUploadRefusesABadPosterBeforeSendingAnything(t *testing.T) {
	var calls int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
	}))
	defer server.Close()
	directory := withTestPhoto(t, "100_MVI_0042.MP4", testClip())
	galleryBaseURL = server.URL
	galleryPassword = "hunter2"

	notAnImage := "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString([]byte("not a jpeg at all"))
	w, _ := postGalleryUploadStreamed(t, `{"directory":"`+directory+`","filename":"100_MVI_0042.MP4","poster":"`+notAnImage+`"}`)
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400: %s", w.Code, w.Body.String())
	}
	if atomic.LoadInt32(&calls) != 0 {
		t.Error("the clip went to the gallery despite a poster it would refuse")
	}
}

func TestGalleryUploadIgnoresAPosterForAPhoto(t *testing.T) {
	var got galleryUploadRequest
	server := newFakeGallery(t, http.StatusCreated, `{"id":"1"}`, &got)
	defer server.Close()
	directory := withTestPhoto(t, "100_IMG_0001.JPG", []byte("jpeg-bytes"))
	galleryBaseURL = server.URL
	galleryPassword = "hunter2"

	dataURL := "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(testPosterJPEG(t))
	if w := postGalleryUpload(t, `{"directory":"`+directory+`","filename":"100_IMG_0001.JPG","poster":"`+dataURL+`"}`); w.Code != http.StatusOK {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	if got.poster != nil {
		t.Error("a photo went up with a poster frame")
	}
}

func TestDecodePoster(t *testing.T) {
	jpegBytes := testPosterJPEG(t)
	good := "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(jpegBytes)
	if data, err := decodePoster(good); err != nil || !bytes.Equal(data, jpegBytes) {
		t.Errorf("decodePoster(jpeg) = %d bytes, %v", len(data), err)
	}
	for name, input := range map[string]string{
		"no comma":   "data:image/jpeg;base64",
		"not data":   "https://example.com/frame.jpg",
		"not base64": "data:image/jpeg;base64,***",
		"not image":  "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString([]byte("hello")),
		"plain text": "data:text/plain;base64," + base64.StdEncoding.EncodeToString(jpegBytes),
	} {
		if _, err := decodePoster(input); err == nil {
			t.Errorf("%s: decodePoster accepted %q", name, input)
		}
	}
}

func TestGalleryTimeoutGrowsWithTheFile(t *testing.T) {
	if galleryTimeout(10<<20) >= galleryTimeout(400<<20) {
		t.Error("a 400 MB clip gets no more time than a 10 MB photo")
	}
	if got := galleryTimeout(0); got != galleryUploadTimeout {
		t.Errorf("galleryTimeout(0) = %s, want the base %s", got, galleryUploadTimeout)
	}
}
