package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

const probeFixture = `{
  "streams": [
    {"codec_type": "video", "codec_name": "hevc", "width": 3840, "height": 2160,
     "avg_frame_rate": "30000/1001", "r_frame_rate": "30000/1001", "bit_rate": "100000000",
     "side_data_list": [{"side_data_type": "Display Matrix", "rotation": -90}]},
    {"codec_type": "audio", "codec_name": "aac", "bit_rate": "192000"}
  ],
  "format": {"duration": "30.000000", "bit_rate": "100200000",
             "tags": {"creation_time": "2026-05-01T07:12:00.000000Z", "location": "+51.5000-000.1200/"}}
}`

func TestParseProbe(t *testing.T) {
	probe, err := parseProbe([]byte(probeFixture), 375_000_000)
	if err != nil {
		t.Fatal(err)
	}
	// A phone held upright records sideways and says so; the copy is sized
	// the way the clip is seen.
	if probe.Width != 2160 || probe.Height != 3840 {
		t.Errorf("size = %dx%d, want 2160x3840 after the rotation", probe.Width, probe.Height)
	}
	if math.Abs(probe.FPS-29.97) > 0.01 || probe.Duration != 30 || probe.Codec != "hevc" {
		t.Errorf("probe = %+v", probe)
	}
	if probe.VideoBitrate != 100_000_000 || !probe.Audio || probe.CreatedAt != "2026-05-01T07:12:00.000000Z" {
		t.Errorf("probe = %+v", probe)
	}
}

func TestParseProbeEstimatesAMissingBitrate(t *testing.T) {
	data := `{"streams": [{"codec_type": "video", "codec_name": "h264", "width": 1920, "height": 1080, "avg_frame_rate": "30/1"},
	                      {"codec_type": "audio", "bit_rate": "128000"}],
	          "format": {"duration": "10", "bit_rate": "8128000"}}`
	probe, err := parseProbe([]byte(data), 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	if probe.VideoBitrate != 8_000_000 {
		t.Errorf("video bitrate = %d, want the file's rate less the sound's", probe.VideoBitrate)
	}
	if _, err := parseProbe([]byte(`{"streams": [{"codec_type": "audio"}], "format": {}}`), 1); err == nil {
		t.Error("a file with no video stream was probed as a video")
	}
}

func TestVideoOptions(t *testing.T) {
	// 30 seconds of 4K at 100 Mbit/s, the way a camera records it.
	probe := &videoProbe{Width: 3840, Height: 2160, Duration: 30, FPS: 29.97, VideoBitrate: 100_000_000, Audio: true}
	size := int64(375_000_000)
	options := videoOptions(probe, size)
	var names []string
	for _, o := range options {
		names = append(names, o.Name)
	}
	if strings.Join(names, ",") != "2160p,1440p,1080p,720p,480p" {
		t.Fatalf("options = %v", names)
	}
	hd, _ := findVideoOption(options, "1080p")
	if hd.Width != 1920 || hd.Height != 1080 || hd.VideoBitrate != 6_000_000 {
		t.Errorf("1080p = %+v", hd)
	}
	want := int64(30 * float64(6_000_000+128_000) / 8 * 1.02)
	if hd.EstimatedBytes != want {
		t.Errorf("1080p estimate = %d, want %d", hd.EstimatedBytes, want)
	}
	for i := 1; i < len(options); i++ {
		if options[i].EstimatedBytes >= options[i-1].EstimatedBytes {
			t.Errorf("%s is estimated no smaller than %s", options[i].Name, options[i-1].Name)
		}
	}

	// Upright: the short side is the width.
	portrait := videoOptions(&videoProbe{Width: 1080, Height: 1920, Duration: 10, FPS: 30, VideoBitrate: 20_000_000}, 25_000_000)
	if o, ok := findVideoOption(portrait, "720p"); !ok || o.Width != 720 || o.Height != 1280 {
		t.Errorf("upright 720p = %+v (%v)", o, ok)
	}
	if _, ok := findVideoOption(portrait, "1440p"); ok {
		t.Error("a 1080p clip was offered a larger copy")
	}

	// 60 fps gets half again the bitrate.
	fast := videoOptions(&videoProbe{Width: 1920, Height: 1080, Duration: 10, FPS: 59.94, VideoBitrate: 60_000_000}, 75_000_000)
	if o, _ := findVideoOption(fast, "1080p"); o.VideoBitrate != 9_000_000 {
		t.Errorf("1080p60 bitrate = %d, want 9000000", o.VideoBitrate)
	}

	// A lean clip is not re-encoded at its own size for nothing, and a
	// smaller copy never gets more bits per pixel than the clip had.
	lean := videoOptions(&videoProbe{Width: 1920, Height: 1080, Duration: 30, FPS: 30, VideoBitrate: 2_000_000}, 7_500_000)
	if _, ok := findVideoOption(lean, "1080p"); ok {
		t.Error("a 2 Mbit/s 1080p clip was offered a 1080p copy")
	}
	if o, ok := findVideoOption(lean, "720p"); !ok || o.VideoBitrate >= 1_000_000 {
		t.Errorf("lean 720p = %+v (%v), want under the clip's own rate scaled down", o, ok)
	}

	if videoOptions(nil, 1) != nil || videoOptions(&videoProbe{Width: 1920, Height: 1080}, 1) != nil {
		t.Error("options offered without a length to estimate from")
	}
}

// withFFmpeg finds the real ffmpeg for a test, or skips it.
func withFFmpeg(t *testing.T) {
	t.Helper()
	saved := [3]string{ffmpegPath, ffprobePath, transcodeNote}
	t.Cleanup(func() { ffmpegPath, ffprobePath, transcodeNote = saved[0], saved[1], saved[2] })
	loadFFmpeg()
	if !transcodeAvailable() {
		t.Skipf("no usable ffmpeg: %s", transcodeNote)
	}
}

func withoutFFmpeg(t *testing.T) {
	t.Helper()
	saved := [3]string{ffmpegPath, ffprobePath, transcodeNote}
	t.Cleanup(func() { ffmpegPath, ffprobePath, transcodeNote = saved[0], saved[1], saved[2] })
	ffmpegPath, ffprobePath, transcodeNote = "", "", "ffmpeg is not installed"
}

// makeTestClip records three seconds of noisy 720p with sound, a location and
// a recording time, at a bitrate high enough that smaller copies are worth
// making.
func makeTestClip(t *testing.T, path string) {
	t.Helper()
	out, err := exec.Command(ffmpegPath, "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30,noise=alls=40:allf=t",
		"-f", "lavfi", "-i", "sine=frequency=440",
		"-t", "3", "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "15M", "-pix_fmt", "yuv420p",
		"-c:a", "aac", "-metadata", "location=+51.5000-000.1200/",
		"-metadata", "creation_time=2026-05-01T07:12:00Z", "-movflags", "+use_metadata_tags", path).CombinedOutput()
	if err != nil {
		t.Fatalf("making the test clip: %v\n%s", err, out)
	}
}

// fakeLimitedGallery is a gallery that publishes its limits and records the
// upload it is sent.
type fakeLimitedGallery struct {
	mu       sync.Mutex
	filename string
	body     []byte
	uploads  int
}

func newFakeLimitedGallery(t *testing.T, maxVideo int64) (*httptest.Server, *fakeLimitedGallery) {
	t.Helper()
	got := &fakeLimitedGallery{}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/limits", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]int64{"max_upload_bytes": 25 << 20, "max_video_bytes": maxVideo})
	})
	mux.HandleFunc("/api/upload", func(w http.ResponseWriter, r *http.Request) {
		got.mu.Lock()
		defer got.mu.Unlock()
		got.uploads++
		if err := r.ParseMultipartForm(32 << 20); err != nil {
			t.Errorf("gallery could not parse the upload: %v", err)
			return
		}
		file, header, err := r.FormFile("photo")
		if err != nil {
			t.Errorf("no photo part: %v", err)
			return
		}
		defer file.Close()
		got.filename = header.Filename
		got.body, _ = io.ReadAll(file)
		w.WriteHeader(http.StatusCreated)
		w.Write([]byte(`{"id":"9","url":"/photo/9"}`))
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return server, got
}

func getVideoInfo(t *testing.T, directory, filename string) map[string]interface{} {
	t.Helper()
	req := httptest.NewRequest("GET", "/api/video-info?directory="+directory+"&filename="+filename, nil)
	w := httptest.NewRecorder()
	videoInfoHandler(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("video info = %d: %s", w.Code, w.Body.String())
	}
	var info map[string]interface{}
	if err := json.Unmarshal(w.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	return info
}

func TestVideoInfoWithoutFFmpeg(t *testing.T) {
	withoutFFmpeg(t)
	server, _ := newFakeLimitedGallery(t, 100<<20)
	directory := withTestPhoto(t, "100_MVI_0042.MP4", testClip())
	galleryBaseURL, galleryPassword = server.URL, "hunter2"

	info := getVideoInfo(t, directory, "100_MVI_0042.MP4")
	if info["size"] != float64(len(testClip())) || info["transcode_available"] != false || info["probe"] != nil {
		t.Errorf("info = %v", info)
	}
	if options := info["options"].([]interface{}); len(options) != 0 {
		t.Errorf("options offered without ffmpeg: %v", options)
	}
	if info["gallery_max_bytes"] != float64(100<<20) || info["transcode_note"] != "ffmpeg is not installed" {
		t.Errorf("info = %v", info)
	}

	// An upload asking for a copy is refused before the gallery hears of it.
	w := postGalleryUpload(t, `{"directory":"`+directory+`","filename":"100_MVI_0042.MP4","resolution":"720p"}`)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "ffmpeg") {
		t.Errorf("upload asking for a copy without ffmpeg = %d: %s", w.Code, w.Body.String())
	}
}

func TestVideoInfoAndSmallerCopyWithFFmpeg(t *testing.T) {
	withFFmpeg(t)
	server, got := newFakeLimitedGallery(t, 100<<20)
	directory := withTestPhoto(t, "placeholder.JPG", []byte("x"))
	clip := filepath.Join(photoBaseDir, directory, "100_MVI_0042.MP4")
	makeTestClip(t, clip)
	galleryBaseURL, galleryPassword = server.URL, "hunter2"

	info := getVideoInfo(t, directory, "100_MVI_0042.MP4")
	probe, _ := info["probe"].(map[string]interface{})
	if probe == nil || probe["width"] != float64(1280) || probe["height"] != float64(720) || probe["audio"] != true {
		t.Fatalf("probe = %v", info["probe"])
	}
	var small map[string]interface{}
	for _, o := range info["options"].([]interface{}) {
		if o.(map[string]interface{})["name"] == "480p" {
			small = o.(map[string]interface{})
		}
	}
	if small == nil || small["width"] != float64(854) || small["height"] != float64(480) {
		t.Fatalf("options = %v, want a 854x480 copy", info["options"])
	}
	estimate := small["estimated_bytes"].(float64)

	// Upload the 480p copy, with progress, the way the form does.
	poster := "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(testPosterJPEG(t))
	w, events := postGalleryUploadStreamed(t, `{"directory":"`+directory+`","filename":"100_MVI_0042.MP4","resolution":"480p","poster":"`+poster+`"}`)
	if len(events) == 0 || events[len(events)-1]["type"] != "done" {
		t.Fatalf("events = %v (%d %s)", events, w.Code, w.Body.String())
	}
	sawTranscoding := false
	for _, e := range events {
		if e["type"] == "transcoding" {
			sawTranscoding = true
			if e["size"] != "480p" || e["duration"].(float64) < 2.9 {
				t.Errorf("transcoding event = %v", e)
			}
		}
		if e["type"] == "start" && !sawTranscoding {
			t.Error("the upload started before the copy was made")
		}
	}
	if !sawTranscoding {
		t.Errorf("no transcoding progress in %v", events)
	}

	got.mu.Lock()
	defer got.mu.Unlock()
	if got.filename != "100_MVI_0042-480p.mp4" {
		t.Errorf("gallery received %q, want the copy's name", got.filename)
	}
	original, _ := os.ReadFile(clip)
	if len(got.body) == 0 || len(got.body) >= len(original) {
		t.Fatalf("copy is %d bytes, clip %d", len(got.body), len(original))
	}
	if float64(len(got.body)) > estimate*1.5 {
		t.Errorf("copy is %d bytes, well over its %.0f estimate", len(got.body), estimate)
	}
	if bytes.Contains(got.body, []byte("+51.5000")) {
		t.Error("the copy still says where the clip was recorded")
	}

	// What went up is a 480p H.264 clip with sound, its recording time kept.
	sent := filepath.Join(t.TempDir(), "sent.mp4")
	os.WriteFile(sent, got.body, 0o644)
	sentProbe, err := probeVideo(context.Background(), sent)
	if err != nil {
		t.Fatal(err)
	}
	if sentProbe.Width != 854 || sentProbe.Height != 480 || sentProbe.Codec != "h264" || !sentProbe.Audio ||
		!strings.HasPrefix(sentProbe.CreatedAt, "2026-05-01T07:12:00") {
		t.Errorf("copy = %+v", sentProbe)
	}

	// The temporary copy is gone once it has been sent.
	leftovers, _ := filepath.Glob(filepath.Join(os.TempDir(), "camera-rip-copy-*.mp4"))
	if len(leftovers) > 0 {
		t.Errorf("temporary copies left behind: %v", leftovers)
	}
}

func TestSmallerCopyRefusesASizeItWasNotOffered(t *testing.T) {
	withFFmpeg(t)
	directory := withTestPhoto(t, "placeholder.JPG", []byte("x"))
	clip := filepath.Join(photoBaseDir, directory, "100_MVI_0042.MP4")
	makeTestClip(t, clip)
	server, got := newFakeLimitedGallery(t, 100<<20)
	galleryBaseURL, galleryPassword = server.URL, "hunter2"

	// 1080p is larger than this 720p clip.
	_, events := postGalleryUploadStreamed(t, `{"directory":"`+directory+`","filename":"100_MVI_0042.MP4","resolution":"1080p"}`)
	last := events[len(events)-1]
	if last["type"] != "error" || !strings.Contains(last["error"].(string), "1080p") {
		t.Errorf("last event = %v", last)
	}
	if got.uploads != 0 {
		t.Error("something went to the gallery")
	}

	// A photo cannot be made smaller this way at all.
	photoDir := withTestPhoto(t, "100_IMG_0001.JPG", []byte("jpeg-bytes"))
	if w := postGalleryUpload(t, `{"directory":"`+photoDir+`","filename":"100_IMG_0001.JPG","resolution":"720p"}`); w.Code != http.StatusBadRequest {
		t.Errorf("a photo with a resolution = %d, want 400", w.Code)
	}
}
