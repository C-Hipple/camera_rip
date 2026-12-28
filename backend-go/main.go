package main

import (
	"bytes"
	"context"
	"embed"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"image/jpeg"
	"io"
	"io/fs"
	"io/ioutil"
	"log"
	"mime/multipart"
	"net"
	"net/http"
	"net/textproto"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nfnt/resize"
	"regexp"
)

//go:embed all:frontend/build
var frontend embed.FS

var (
	photoBaseDir      string
	thumbnailCacheDir string
	thumbnailSize     = 200
)

// Gallery upload settings, read from the environment at startup. The password
// stays on this side of the wire: the browser never sees it.
var (
	galleryBaseURL  string
	galleryPassword string
)

type cameraBrand struct {
	suffix string // DCIM folder suffix, e.g. "CANON", "OLYMP"
	rawExt string // RAW file extension including dot, e.g. ".CR3", ".ORF"
}

var supportedBrands = []cameraBrand{
	{suffix: "CANON", rawExt: ".CR3"},
	{suffix: "OLYMP", rawExt: ".ORF"},
	{suffix: "OMSYS", rawExt: ".ORF"},
}

func detectCameraBrand(folderName string) *cameraBrand {
	upper := strings.ToUpper(folderName)
	for i := range supportedBrands {
		if strings.HasSuffix(upper, supportedBrands[i].suffix) {
			return &supportedBrands[i]
		}
	}
	return nil
}

// isVideoFile reports whether name is a video clip the viewer can play.
func isVideoFile(name string) bool {
	return strings.HasSuffix(strings.ToLower(name), ".mp4")
}

// isPhotoFile reports whether name is a file the review UI can show: a viewable
// image, a video or a raw file.
func isPhotoFile(name string) bool {
	return isViewableFile(name) || isRawFile(name)
}

// isViewableFile reports whether a browser can show the file as it is.
func isViewableFile(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".png", ".jpg", ".jpeg", ".gif", ".mp4":
		return true
	}
	return false
}

func isRawFile(name string) bool {
	lower := strings.ToLower(name)
	for _, b := range supportedBrands {
		if strings.HasSuffix(lower, strings.ToLower(b.rawExt)) {
			return true
		}
	}
	return false
}

// extractEmbeddedJPEG returns the embedded JPEG preview bytes from a RAW file.
//
// Strategy:
//   - TIFF-based RAWs (ORF, etc.): parse TIFF IFDs and use tags 0x0201/0x0202
//     (JPEGInterchangeFormat / Length) for exact offset and length. This avoids
//     including raw sensor data that follows the JPEG in the file.
//   - ISOBMFF-based RAWs (CR3, etc.): scan for all JPEG SOI markers and return
//     the largest segment bounded by the next SOI (or EOF).
func extractEmbeddedJPEG(rawPath string) ([]byte, error) {
	data, err := os.ReadFile(rawPath)
	if err != nil {
		return nil, err
	}
	if len(data) < 8 {
		return nil, fmt.Errorf("file too small: %s", rawPath)
	}

	// TIFF magic: "II" (little-endian) or "MM" (big-endian)
	if (data[0] == 'I' && data[1] == 'I') || (data[0] == 'M' && data[1] == 'M') {
		if j, err := tiffExtractJPEG(data); err == nil {
			return j, nil
		}
	}

	return scanExtractJPEG(data, rawPath)
}

// tiffExtractJPEG walks TIFF IFD chains looking for tags 0x0201/0x0202 that
// point to an embedded JPEG preview (standard in EXIF / Olympus ORF IFD1).
func tiffExtractJPEG(data []byte) ([]byte, error) {
	var bo binary.ByteOrder
	if data[0] == 'I' {
		bo = binary.LittleEndian
	} else {
		bo = binary.BigEndian
	}
	if bo.Uint16(data[2:]) != 42 {
		return nil, fmt.Errorf("not a TIFF file")
	}

	ifdOff := bo.Uint32(data[4:])
	for ifdOff != 0 && int(ifdOff)+2 <= len(data) {
		n := int(bo.Uint16(data[ifdOff:]))
		base := int(ifdOff) + 2
		var jpegOff, jpegLen uint32
		for i := 0; i < n; i++ {
			e := base + i*12
			if e+12 > len(data) {
				break
			}
			tag := bo.Uint16(data[e:])
			val := bo.Uint32(data[e+8:])
			switch tag {
			case 0x0201:
				jpegOff = val
			case 0x0202:
				jpegLen = val
			}
		}
		if jpegOff > 0 && jpegLen > 0 && int(jpegOff)+int(jpegLen) <= len(data) {
			return data[jpegOff : jpegOff+jpegLen], nil
		}
		// Follow linked-list to next IFD
		nextOff := base + n*12
		if nextOff+4 > len(data) {
			break
		}
		ifdOff = bo.Uint32(data[nextOff:])
	}
	return nil, fmt.Errorf("JPEG offset/length tags not found in TIFF IFDs")
}

// scanExtractJPEG finds the largest JPEG segment in arbitrary binary data by
// locating all SOI markers and bounding each segment by the next SOI (or EOF).
// Used for ISOBMFF-based RAWs (CR3) where TIFF parsing doesn't apply.
func scanExtractJPEG(data []byte, rawPath string) ([]byte, error) {
	soi := []byte{0xFF, 0xD8, 0xFF}
	eoi := []byte{0xFF, 0xD9}

	var starts []int
	for off := 0; off+3 <= len(data); {
		idx := bytes.Index(data[off:], soi)
		if idx < 0 {
			break
		}
		starts = append(starts, off+idx)
		off = off + idx + 1
	}

	var best []byte
	for i, start := range starts {
		bound := len(data)
		if i+1 < len(starts) {
			bound = starts[i+1]
		}
		eoiIdx := bytes.LastIndex(data[start:bound], eoi)
		if eoiIdx < 3 {
			continue
		}
		seg := data[start : start+eoiIdx+2]
		if len(seg) > len(best) {
			best = seg
		}
	}
	if len(best) == 0 {
		return nil, fmt.Errorf("no embedded JPEG found in %s", rawPath)
	}
	return best, nil
}

// photoMetadata holds camera settings extracted from a photo's EXIF data,
// pre-formatted for display (e.g. "1/250s", "f/5.6", "ISO 400", "50mm").
type photoMetadata struct {
	ShutterSpeed string `json:"shutter_speed,omitempty"`
	Aperture     string `json:"aperture,omitempty"`
	ISO          string `json:"iso,omitempty"`
	FocalLength  string `json:"focal_length,omitempty"`
	// Orientation is the raw EXIF tag (1-8). The editor needs it to rotate
	// pixels the way a browser would; the UI never displays it.
	Orientation int `json:"-"`
	// Taken is when the shutter fired, to the fraction of a second the camera
	// records, read as UTC (see parseExifTime). Zero when the photo does not
	// say. Scene grouping compares it between photos; the UI never shows it.
	Taken time.Time `json:"-"`
}

// trimFloat formats v with at most one decimal place, dropping a trailing ".0"
// (5.6 -> "5.6", 8.0 -> "8").
func trimFloat(v float64) string {
	return strings.TrimSuffix(strconv.FormatFloat(v, 'f', 1, 64), ".0")
}

func formatShutterSpeed(num, den uint32) string {
	if num == 0 || den == 0 {
		return ""
	}
	if num >= den {
		return trimFloat(float64(num)/float64(den)) + "s"
	}
	return fmt.Sprintf("1/%.0fs", float64(den)/float64(num))
}

// parseExifTIFF extracts camera settings from a TIFF block (the payload of a
// JPEG APP1 EXIF segment, a TIFF-based RAW, or a CR3 CMT2 box). It walks the
// IFD0 chain and the Exif SubIFD (tag 0x8769) when present; CR3 CMT2 blocks
// carry the Exif tags directly in IFD0.
func parseExifTIFF(data []byte) (photoMetadata, error) {
	var meta photoMetadata
	if len(data) < 8 {
		return meta, fmt.Errorf("EXIF data too small")
	}
	var bo binary.ByteOrder
	switch {
	case data[0] == 'I' && data[1] == 'I':
		bo = binary.LittleEndian
	case data[0] == 'M' && data[1] == 'M':
		bo = binary.BigEndian
	default:
		return meta, fmt.Errorf("invalid TIFF byte order")
	}
	// 42 is standard TIFF; 0x4F52/0x5352 are Olympus ORF variants.
	switch bo.Uint16(data[2:]) {
	case 42, 0x4F52, 0x5352:
	default:
		return meta, fmt.Errorf("invalid TIFF magic")
	}

	// readRational reads a RATIONAL value referenced by the entry at e.
	readRational := func(e int) (uint32, uint32, bool) {
		off := int(bo.Uint32(data[e+8:]))
		if off < 0 || off+8 > len(data) {
			return 0, 0, false
		}
		return bo.Uint32(data[off:]), bo.Uint32(data[off+4:]), true
	}

	// readASCII reads the ASCII value of the entry at e, up to its NUL. Four
	// bytes or fewer are stored inline, where an offset would otherwise be.
	readASCII := func(e int) string {
		if bo.Uint16(data[e+2:]) != 2 { // ASCII
			return ""
		}
		count := int(bo.Uint32(data[e+4:]))
		off := e + 8
		if count > 4 {
			off = int(bo.Uint32(data[e+8:]))
		}
		if count <= 0 || off < 0 || off+count > len(data) {
			return ""
		}
		value := data[off : off+count]
		if i := bytes.IndexByte(value, 0); i >= 0 {
			value = value[:i]
		}
		return strings.TrimSpace(string(value))
	}

	// Each of the three timestamps EXIF can carry has its own sub-second
	// companion tag. The moment the shutter fired is wanted; the other two
	// stand in for it when it is missing, and match it on a camera's own files.
	var original, digitized, modified struct{ datetime, subsec string }

	var exifIFDOff uint32
	parseIFD := func(ifdOff uint32) {
		if int(ifdOff)+2 > len(data) {
			return
		}
		n := int(bo.Uint16(data[ifdOff:]))
		base := int(ifdOff) + 2
		for i := 0; i < n; i++ {
			e := base + i*12
			if e+12 > len(data) {
				break
			}
			switch bo.Uint16(data[e:]) {
			case 0x8769: // Exif SubIFD pointer
				exifIFDOff = bo.Uint32(data[e+8:])
			case 0x829A: // ExposureTime
				if num, den, ok := readRational(e); ok {
					meta.ShutterSpeed = formatShutterSpeed(num, den)
				}
			case 0x829D: // FNumber
				if num, den, ok := readRational(e); ok && den > 0 {
					meta.Aperture = "f/" + trimFloat(float64(num)/float64(den))
				}
			case 0x0112: // Orientation (SHORT, stored inline)
				meta.Orientation = int(bo.Uint16(data[e+8:]))
			case 0x8827: // ISO speed (SHORT, stored inline)
				meta.ISO = fmt.Sprintf("ISO %d", bo.Uint16(data[e+8:]))
			case 0x920A: // FocalLength
				if num, den, ok := readRational(e); ok && den > 0 && num > 0 {
					meta.FocalLength = trimFloat(float64(num)/float64(den)) + "mm"
				}
			case 0x9003: // DateTimeOriginal
				original.datetime = readASCII(e)
			case 0x9291: // SubSecTimeOriginal
				original.subsec = readASCII(e)
			case 0x9004: // DateTimeDigitized
				digitized.datetime = readASCII(e)
			case 0x9292: // SubSecTimeDigitized
				digitized.subsec = readASCII(e)
			case 0x0132: // DateTime, in IFD0
				modified.datetime = readASCII(e)
			case 0x9290: // SubSecTime
				modified.subsec = readASCII(e)
			}
		}
	}

	parseIFD(bo.Uint32(data[4:]))
	if exifIFDOff != 0 {
		parseIFD(exifIFDOff)
	}
	for _, stamp := range []struct{ datetime, subsec string }{original, digitized, modified} {
		if taken, ok := parseExifTime(stamp.datetime, stamp.subsec); ok {
			meta.Taken = taken
			break
		}
	}
	return meta, nil
}

// parseExifTime reads an EXIF timestamp ("2006:01:02 15:04:05") and the
// digits of its sub-second tag, which are a decimal fraction: "45" is 0.45 s,
// "045" is 0.045 s. EXIF times name no zone, so this is the camera's clock
// read as UTC, which is all comparing two shots from one camera needs. The
// all-zero and blank placeholders cameras write for an unset clock are
// rejected.
func parseExifTime(datetime, subsec string) (time.Time, bool) {
	taken, err := time.Parse("2006:01:02 15:04:05", datetime)
	if err != nil {
		return time.Time{}, false
	}
	digits := 0
	for digits < len(subsec) && digits < 9 && subsec[digits] >= '0' && subsec[digits] <= '9' {
		digits++
	}
	if digits > 0 {
		fraction, _ := strconv.Atoi(subsec[:digits])
		for i := digits; i < 9; i++ {
			fraction *= 10
		}
		taken = taken.Add(time.Duration(fraction))
	}
	return taken, true
}

// jpegExtractExifTIFF returns the TIFF payload of a JPEG's APP1 EXIF segment.
func jpegExtractExifTIFF(data []byte) ([]byte, error) {
	if len(data) < 4 || data[0] != 0xFF || data[1] != 0xD8 {
		return nil, fmt.Errorf("not a JPEG")
	}
	exifHeader := []byte("Exif\x00\x00")
	off := 2
	for off+4 <= len(data) {
		if data[off] != 0xFF {
			break
		}
		marker := data[off+1]
		// Standalone markers without a length field.
		if marker == 0x01 || (marker >= 0xD0 && marker <= 0xD9) {
			off += 2
			continue
		}
		if marker == 0xDA { // start of scan — EXIF only appears before this
			break
		}
		segLen := int(binary.BigEndian.Uint16(data[off+2:]))
		if segLen < 2 || off+2+segLen > len(data) {
			break
		}
		if marker == 0xE1 && segLen >= 2+len(exifHeader)+8 && bytes.HasPrefix(data[off+4:], exifHeader) {
			return data[off+4+len(exifHeader) : off+2+segLen], nil
		}
		off += 2 + segLen
	}
	return nil, fmt.Errorf("no EXIF APP1 segment found")
}

// extractPhotoMetadata reads camera settings from a photo's EXIF data.
// JPEGs carry EXIF in an APP1 segment; TIFF-based RAWs (ORF) are parsed
// directly; ISOBMFF RAWs (CR3) store the Exif IFD as a bare TIFF block
// inside the CMT2 box.
func extractPhotoMetadata(path string) (photoMetadata, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return photoMetadata{}, err
	}
	return parsePhotoMetadata(data, path)
}

// parsePhotoMetadata is extractPhotoMetadata on a file's bytes, which may be
// only its first part: a JPEG's EXIF has to come before its image data, and a
// CR3's CMT2 box sits a few KiB in. Anything a truncated TIFF points past its
// end is skipped, not misread.
func parsePhotoMetadata(data []byte, path string) (photoMetadata, error) {
	if len(data) < 8 {
		return photoMetadata{}, fmt.Errorf("file too small: %s", path)
	}

	if (data[0] == 'I' && data[1] == 'I') || (data[0] == 'M' && data[1] == 'M') {
		return parseExifTIFF(data)
	}
	if data[0] == 0xFF && data[1] == 0xD8 {
		tiff, err := jpegExtractExifTIFF(data)
		if err != nil {
			return photoMetadata{}, err
		}
		return parseExifTIFF(tiff)
	}
	if idx := bytes.Index(data, []byte("CMT2")); idx >= 0 && idx+4 < len(data) {
		return parseExifTIFF(data[idx+4:])
	}
	return photoMetadata{}, fmt.Errorf("no EXIF data found in %s", path)
}

// rawAlreadyExported returns true if a raw file with the given base name (any supported
// extension) already exists in dir.
func rawAlreadyExported(dir, baseName string) bool {
	for _, b := range supportedBrands {
		if _, err := os.Stat(filepath.Join(dir, baseName+b.rawExt)); err == nil {
			return true
		}
	}
	return false
}

// safePhotoPath joins user-supplied path elements (e.g. a directory or filename
// from a request) under photoBaseDir and verifies the cleaned result stays
// within photoBaseDir. It guards every handler that builds a filesystem path
// from request input against traversal via "..". Returns the cleaned absolute
// path, or an error if the result would escape photoBaseDir. A first element
// that is an opened folder's id resolves inside that folder instead.
func safePhotoPath(elem ...string) (string, error) {
	if path, isFolder, err := folderPath(elem...); isFolder {
		return path, err
	}
	base, err := filepath.Abs(photoBaseDir)
	if err != nil {
		return "", err
	}
	abs, err := filepath.Abs(filepath.Join(append([]string{base}, elem...)...))
	if err != nil {
		return "", err
	}
	if abs != base && !strings.HasPrefix(abs, base+string(os.PathSeparator)) {
		return "", fmt.Errorf("path escapes photo base directory")
	}
	return abs, nil
}

type spaFileSystem struct {
	root http.FileSystem
}

func (fs *spaFileSystem) Open(name string) (http.File, error) {
	f, err := fs.root.Open(name)
	if os.IsNotExist(err) {
		return fs.root.Open("index.html")
	}
	return f, err
}

// printConnectionInfo lists the URLs the server is reachable at, including
// the LAN addresses another device on the same Wi-Fi (e.g. a phone) can use.
func printConnectionInfo(host, port string) {
	fmt.Println()
	fmt.Println("========================================")
	fmt.Println(" Camera Rip is running")
	fmt.Println("========================================")
	fmt.Printf("  On this machine:  http://localhost:%s\n", port)
	fmt.Println(mcpUsage(port))

	// A specific bind address is only reachable at that address
	if host != "" && host != "0.0.0.0" && host != "::" {
		fmt.Printf("  Bound to:         http://%s\n", net.JoinHostPort(host, port))
		fmt.Println("========================================")
		return
	}

	addrs, err := net.InterfaceAddrs()
	if err != nil {
		log.Printf("Could not list network interfaces: %v", err)
		return
	}
	lanURLs := []string{}
	for _, addr := range addrs {
		ipNet, ok := addr.(*net.IPNet)
		if !ok || ipNet.IP.IsLoopback() {
			continue
		}
		ip := ipNet.IP.To4()
		if ip == nil || ipNet.IP.IsLinkLocalUnicast() {
			continue
		}
		lanURLs = append(lanURLs, fmt.Sprintf("http://%s:%s", ip, port))
	}
	if len(lanURLs) > 0 {
		fmt.Println("  On your phone (same Wi-Fi):")
		for _, u := range lanURLs {
			fmt.Printf("      %s\n", u)
		}
	} else {
		fmt.Println("  No LAN address found - is Wi-Fi/Ethernet connected?")
	}
	fmt.Println("========================================")
	fmt.Println()
}

func main() {
	devMode := flag.Bool("dev", false, "Run in development mode (do not serve static files)")
	host := flag.String("host", "0.0.0.0", "Address to listen on (0.0.0.0 = every interface, so other devices on the network can connect)")
	port := flag.String("port", "5001", "Port to listen on")
	mcpStdio := flag.Bool("mcp", false, "Serve the photo editor to an agent over MCP on stdin/stdout instead of starting the web server")
	folder := flag.String("folder", "", "Review and edit the photos in this folder, wherever it is, without importing them")
	flag.Parse()

	userHomeDir, err := os.UserHomeDir()
	if err != nil {
		log.Fatalf("Failed to get user home directory: %v", err)
	}
	photoBaseDir = filepath.Join(userHomeDir, "Pictures", "photos")
	thumbnailCacheDir = filepath.Join(photoBaseDir, ".thumbnails")

	if err := os.MkdirAll(photoBaseDir, 0755); err != nil {
		log.Fatalf("Failed to create photo base directory: %v", err)
	}
	if err := os.MkdirAll(thumbnailCacheDir, 0755); err != nil {
		log.Fatalf("Failed to create thumbnail cache directory: %v", err)
	}

	if *folder != "" {
		path := *folder
		if !strings.HasPrefix(path, "~") { // which openFolder expands itself
			if path, err = filepath.Abs(path); err != nil {
				log.Fatalf("Failed to open folder %s: %v", *folder, err)
			}
		}
		if startFolder, err = openFolder(path); err != nil {
			log.Fatalf("Failed to open folder: %v", err)
		}
	}

	if *mcpStdio {
		runMCPStdio()
		return
	}

	loadGalleryConfig()
	loadFFmpeg()

	// No CORS wrapper: the agent endpoint is for local MCP clients, not pages.
	http.HandleFunc("/mcp", mcpHTTPHandler)
	http.HandleFunc("/api/directories", corsHandler(listDirectoriesHandler))
	http.HandleFunc("/api/browse-folders", localOnly(browseFoldersHandler))
	http.HandleFunc("/api/open-folder", localOnly(openFolderHandler))
	http.HandleFunc("/api/close-folder", localOnly(closeFolderHandler))
	http.HandleFunc("/api/photos", corsHandler(getPhotosHandler))
	http.HandleFunc("/api/save", corsHandler(saveSelectedPhotosHandler))
	http.HandleFunc("/api/import", corsHandler(importFromUSBHandler))
	http.HandleFunc("/api/import-preview", corsHandler(importPreviewHandler))
	http.HandleFunc("/api/export-raw", corsHandler(exportRawFilesHandler))
	http.HandleFunc("/api/export-raw-single", corsHandler(exportRawSingleFileHandler))
	http.HandleFunc("/api/export-status", corsHandler(exportStatusHandler))
	http.HandleFunc("/api/selected-photos", corsHandler(getSelectedPhotosHandler))
	http.HandleFunc("/api/delete-imported", corsHandler(deleteImportedHandler))
	http.HandleFunc("/api/sd-cleanup", corsHandler(sdCleanupHandler))
	http.HandleFunc("/api/sd-space", corsHandler(sdSpaceHandler))
	http.HandleFunc("/api/delete-photos", corsHandler(deletePhotosHandler))
	http.HandleFunc("/api/detect-blur", corsHandler(detectBlurHandler))
	http.HandleFunc("/api/scenes", corsHandler(scenesHandler))
	http.HandleFunc("/api/make-gif", corsHandler(makeGIFHandler))
	http.HandleFunc("/api/rename-directory", corsHandler(renameDirectoryHandler))
	http.HandleFunc("/api/photo-metadata", corsHandler(photoMetadataHandler))
	http.HandleFunc("/api/edits", corsHandler(editsHandler))
	http.HandleFunc("/api/edit-photo", corsHandler(editPhotoHandler))
	http.HandleFunc("/api/revert-photo", corsHandler(revertPhotoHandler))
	http.HandleFunc("/api/gallery-config", corsHandler(galleryConfigHandler))
	http.HandleFunc("/api/gallery-albums", corsHandler(galleryAlbumsHandler))
	http.HandleFunc("/api/gallery-upload", corsHandler(galleryUploadHandler))
	http.HandleFunc("/api/video-info", corsHandler(videoInfoHandler))
	http.HandleFunc("/photos/", corsHandler(servePhotoHandler))
	http.HandleFunc("/thumbnail/", corsHandler(serveThumbnailHandler))

	// Serve the frontend only if not in dev mode
	if !*devMode {
		fs, err := fs.Sub(frontend, "frontend/build")
		if err != nil {
			log.Fatalf("Failed to create sub file system: %v", err)
		}
		http.Handle("/", http.FileServer(&spaFileSystem{http.FS(fs)}))
	} else {
		log.Println("Running in dev mode. Frontend not served at root. Access via localhost:3000")
	}

	listenAddr := net.JoinHostPort(*host, *port)
	log.Printf("Starting server on %s", listenAddr)
	printConnectionInfo(*host, *port)
	if err := http.ListenAndServe(listenAddr, nil); err != nil {
		log.Fatalf("Failed to start server: %v", err)
	}
}

func corsHandler(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS, PUT, DELETE")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		if r.Method == "OPTIONS" {
			w.WriteHeader(http.StatusOK)
			return
		}
		h(w, r)
	}
}

// sessionDirectory is one photo session under photoBaseDir, or a folder opened
// from elsewhere. The counts let the directory selector label a session with
// how much of it survived review, e.g. "2025-12-11 Holiday Party (12 / 200)",
// without opening it.
type sessionDirectory struct {
	Name          string `json:"name"`
	PhotoCount    int    `json:"photo_count"`
	SelectedCount int    `json:"selected_count"`
	// The rest is only set for an opened folder, whose name is an id.
	Folder  bool   `json:"folder,omitempty"`
	Label   string `json:"label,omitempty"`
	Path    string `json:"path,omitempty"`
	Missing bool   `json:"missing,omitempty"`
	// Start marks the directory the server was started on with -folder.
	Start bool `json:"start,omitempty"`
}

func listDirectoriesHandler(w http.ResponseWriter, r *http.Request) {
	dirs, err := allDirectories()
	if err != nil {
		http.Error(w, "Failed to read photo base directory", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(dirs)
}

// allDirectories lists the sessions, newest first, then the opened folders.
func allDirectories() ([]sessionDirectory, error) {
	files, err := ioutil.ReadDir(photoBaseDir)
	if err != nil {
		return nil, err
	}

	dirs := []sessionDirectory{}
	for _, file := range files {
		if !file.IsDir() || file.Name() == ".thumbnails" {
			continue
		}
		sessionDir := filepath.Join(photoBaseDir, file.Name())
		dirs = append(dirs, sessionDirectory{
			Name:          file.Name(),
			PhotoCount:    countPhotoFiles(sessionDir),
			SelectedCount: countPhotoFiles(filepath.Join(sessionDir, "selected")),
		})
	}

	sort.Slice(dirs, func(i, j int) bool { return dirs[i].Name > dirs[j].Name })
	dirs = append(dirs, folderDirectories()...)
	for i := range dirs {
		dirs[i].Start = startFolder != "" && dirs[i].Name == startFolder
	}
	return dirs, nil
}

// validDirName reports whether name is usable as a photo session directory
// name: a single path segment that is not hidden (which also excludes the
// .thumbnails cache directory).
func validDirName(name string) bool {
	return name != "" && !strings.ContainsAny(name, `/\`) && !strings.HasPrefix(name, ".")
}

func renameDirectoryHandler(w http.ResponseWriter, r *http.Request) {
	var data struct {
		Directory string `json:"directory"`
		NewName   string `json:"new_name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&data); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	newName := strings.TrimSpace(data.NewName)
	if !validDirName(data.Directory) || !validDirName(newName) {
		http.Error(w, "Invalid directory name", http.StatusBadRequest)
		return
	}
	if newName == data.Directory {
		http.Error(w, "New name is the same as the current name", http.StatusBadRequest)
		return
	}

	oldPath, err := safePhotoPath(data.Directory)
	if err != nil {
		http.Error(w, "Invalid directory", http.StatusBadRequest)
		return
	}
	newPath, err := safePhotoPath(newName)
	if err != nil {
		http.Error(w, "Invalid new directory name", http.StatusBadRequest)
		return
	}

	if info, err := os.Stat(oldPath); err != nil || !info.IsDir() {
		http.Error(w, "Directory not found", http.StatusNotFound)
		return
	}
	if _, err := os.Stat(newPath); err == nil {
		http.Error(w, "A directory with that name already exists", http.StatusConflict)
		return
	}

	if err := os.Rename(oldPath, newPath); err != nil {
		log.Printf("Failed to rename directory %s to %s: %v", data.Directory, newName, err)
		http.Error(w, "Failed to rename directory", http.StatusInternalServerError)
		return
	}

	// Move the thumbnail cache along with the directory so existing thumbnails
	// stay valid and never need to be regenerated after a rename.
	oldThumbs := filepath.Join(thumbnailCacheDir, data.Directory)
	newThumbs := filepath.Join(thumbnailCacheDir, newName)
	if err := os.Rename(oldThumbs, newThumbs); err != nil && !os.IsNotExist(err) {
		log.Printf("Failed to move thumbnail cache from %s to %s: %v", oldThumbs, newThumbs, err)
	}

	log.Printf("Renamed directory %s to %s", data.Directory, newName)
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{
		"message":       "Renamed '" + data.Directory + "' to '" + newName + "'",
		"new_directory": newName,
	})
}

// listPhotoFiles returns the reviewable photos in dir, sorted: the viewable
// images, or the raw files when the folder holds no viewable image. Callers
// decide what a read error means, so the directory listing can score a session
// that has no selected/ folder yet as empty while the photo endpoints report it.
func listPhotoFiles(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}

	photos := []string{}
	rawFiles := []string{}
	for _, entry := range entries {
		if !entry.IsDir() && !strings.HasPrefix(entry.Name(), ".") {
			if entry.Type()&os.ModeSymlink != 0 && isDanglingLink(filepath.Join(dir, entry.Name())) {
				continue // its photo was deleted from selected/ by hand
			}
			if isViewableFile(entry.Name()) {
				photos = append(photos, entry.Name())
			} else if isRawFile(entry.Name()) {
				rawFiles = append(rawFiles, entry.Name())
			}
		}
	}

	// If the folder contains only RAW files (no viewable images), expose the RAWs directly.
	if len(photos) == 0 {
		photos = rawFiles
	}

	sort.Strings(photos)
	return photos, nil
}

// countPhotoFiles counts what listPhotoFiles would return, reading an
// unreadable directory as empty: a session nobody has exported from has no
// selected/ folder at all.
func countPhotoFiles(dir string) int {
	photos, err := listPhotoFiles(dir)
	if err != nil {
		return 0
	}
	return len(photos)
}

func getPhotosHandler(w http.ResponseWriter, r *http.Request) {
	directory := r.URL.Query().Get("directory")
	if directory == "" {
		http.Error(w, "Missing 'directory' query parameter", http.StatusBadRequest)
		return
	}

	targetDir, err := safePhotoPath(directory)
	if err != nil {
		http.Error(w, "Invalid directory", http.StatusBadRequest)
		return
	}
	photos, err := listPhotoFiles(targetDir)
	if err != nil {
		http.Error(w, "Failed to read photo directory", http.StatusInternalServerError)
		return
	}

	// Start async thumbnail generation for this directory
	if len(photos) > 0 {
		go func() {
			log.Printf("Starting background thumbnail generation for directory: %s (%d photos)", directory, len(photos))
			preGenerateThumbnails(directory, photos)
		}()
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(photos)
}

func getSelectedPhotosHandler(w http.ResponseWriter, r *http.Request) {
	directory := r.URL.Query().Get("directory")
	if directory == "" {
		http.Error(w, "Missing 'directory' query parameter", http.StatusBadRequest)
		return
	}

	if _, err := safePhotoPath(directory); err != nil {
		http.Error(w, "Invalid directory", http.StatusBadRequest)
		return
	}
	photos, err := savedPhotos(directory)
	if err != nil {
		// If the directory doesn't exist, it just means no photos have been selected yet.
		// Return an empty list.
		if os.IsNotExist(err) {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode([]string{})
			return
		}
		http.Error(w, "Failed to read selected photo directory", http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(photos)
}

func saveSelectedPhotosHandler(w http.ResponseWriter, r *http.Request) {
	var data struct {
		SelectedFiles []string `json:"selected_files"`
		Directory     string   `json:"directory"`
	}

	if err := json.NewDecoder(r.Body).Decode(&data); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if len(data.SelectedFiles) == 0 || data.Directory == "" {
		http.Error(w, "Missing 'selected_files' or 'directory' in request", http.StatusBadRequest)
		return
	}

	sourceDir, err := safePhotoPath(data.Directory)
	if err != nil {
		http.Error(w, "Invalid directory", http.StatusBadRequest)
		return
	}
	destinationDir := filepath.Join(sourceDir, "selected")

	if err := os.MkdirAll(destinationDir, 0755); err != nil {
		http.Error(w, "Failed to create destination directory", http.StatusInternalServerError)
		return
	}

	saved, failed, reason := 0, 0, ""
	kept := []string{} // not saved: selected/ has a different file of that name
	for _, filename := range data.SelectedFiles {
		if !validPhotoName(filename) || !isPhotoFile(filename) {
			log.Printf("Skipping invalid filename: %s", filename)
			failed++
			continue
		}
		sourcePath := filepath.Join(sourceDir, filename)
		destinationPath := filepath.Join(destinationDir, filename)
		if keepsOwnSelected(data.Directory, sourcePath, destinationPath) {
			if sameContents(sourcePath, destinationPath) {
				saved++
			} else {
				kept = append(kept, filename)
			}
			continue
		}
		err := ownPhoto(data.Directory, sourcePath)
		if err == nil {
			err = moveAndLink(sourcePath, destinationPath)
		}
		if err != nil {
			// The frontend resends everything saved so far, which can include
			// a photo since deleted from the session but kept in selected/.
			if _, statErr := os.Stat(destinationPath); statErr != nil || !os.IsNotExist(err) {
				log.Printf("Failed to move %s to selected: %v", sourcePath, err)
				failed++
				reason = failureReason(err)
				continue
			}
		}
		saved++
	}
	if failed > 0 {
		writeJSONError(w, http.StatusInternalServerError,
			fmt.Sprintf("Saved %d photos, but %d could not be moved to '%s'%s", saved, failed, destinationDir, reason))
		return
	}

	message := fmt.Sprintf("Saved %d files to '%s'", saved, destinationDir)
	if len(kept) > 0 {
		message += fmt.Sprintf("; %d left alone, because a different file of that name is there already", len(kept))
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{"message": message, "kept": kept})
}

func buildImportedFilesSet() map[string]bool {
	importedFiles := make(map[string]bool)

	dirs, err := ioutil.ReadDir(photoBaseDir)
	if err != nil {
		return importedFiles
	}

	for _, dir := range dirs {
		if dir.IsDir() && dir.Name() != ".thumbnails" {
			dirPath := filepath.Join(photoBaseDir, dir.Name())
			files, err := ioutil.ReadDir(dirPath)
			if err != nil {
				continue
			}

			for _, file := range files {
				// A link whose photo is gone is not an import: counting it
				// would let Delete Imported remove the card's only copy.
				if !file.IsDir() && !isDanglingLink(filepath.Join(dirPath, file.Name())) {
					importedFiles[file.Name()] = true
				}
			}
		}
	}

	return importedFiles
}

func importFromUSBHandler(w http.ResponseWriter, r *http.Request) {
	var data struct {
		Since            string `json:"since"`
		Until            string `json:"until"`
		SkipDuplicates   bool   `json:"skip_duplicates"`
		TargetDirectory  string `json:"target_directory"`
		NewDirectoryName string `json:"new_directory_name"`
		ImportVideos     bool   `json:"import_videos"`
		ImportRaws       bool   `json:"import_raws"`
	}
	if err := json.NewDecoder(r.Body).Decode(&data); err != nil && err != io.EOF {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	var sinceDate time.Time
	var untilDate time.Time
	var err error
	if data.Since != "" {
		sinceDate, err = time.Parse("2006-01-02", data.Since)
		if err != nil {
			http.Error(w, "Invalid date format. Please use YYYY-MM-DD.", http.StatusBadRequest)
			return
		}
	}
	if data.Until != "" {
		untilDate, err = time.Parse("2006-01-02", data.Until)
		if err != nil {
			http.Error(w, "Invalid date format. Please use YYYY-MM-DD.", http.StatusBadRequest)
			return
		}
		// Make until date inclusive by adding one day
		untilDate = untilDate.AddDate(0, 0, 1)
	}

	usbMountPoint := findUSBMountPoint()
	if usbMountPoint == "" {
		http.Error(w, "USB device with a camera DCIM directory (e.g. 100CANON, 100OLYMP) not found. Is it connected?", http.StatusNotFound)
		return
	}

	cameraDirs := findCameraDirectories(usbMountPoint)
	if len(cameraDirs) == 0 {
		http.Error(w, "Could not find a supported camera DCIM directory on USB device", http.StatusNotFound)
		return
	}

	// Determine destination directory: use target if specified, otherwise create new timestamped directory
	var destinationDir string
	var isNewBatch bool
	if data.TargetDirectory != "" {
		if isFolderID(data.TargetDirectory) {
			http.Error(w, "Photos cannot be imported into an opened folder", http.StatusBadRequest)
			return
		}
		destinationDir, err = safePhotoPath(data.TargetDirectory)
		if err != nil {
			http.Error(w, "Invalid target directory", http.StatusBadRequest)
			return
		}
		isNewBatch = false
		// Verify target directory exists
		if _, err := os.Stat(destinationDir); os.IsNotExist(err) {
			http.Error(w, "Target directory does not exist", http.StatusBadRequest)
			return
		}
	} else {
		// New batch: use the client-supplied folder name when given (a single
		// folder level under photoBaseDir), otherwise default to a timestamp.
		name := strings.TrimSpace(data.NewDirectoryName)
		if name == "" {
			name = time.Now().Format("2006-01-02_15-04-05")
		}
		if strings.HasPrefix(name, ".") || strings.ContainsAny(name, `/\`) {
			http.Error(w, "Invalid folder name: must not start with '.' or contain path separators", http.StatusBadRequest)
			return
		}
		destinationDir, err = safePhotoPath(name)
		if err != nil {
			http.Error(w, "Invalid folder name", http.StatusBadRequest)
			return
		}
		if _, err := os.Stat(destinationDir); err == nil {
			http.Error(w, "A folder named '"+name+"' already exists. Use 'Add to current batch' to import into an existing folder.", http.StatusBadRequest)
			return
		}
		isNewBatch = true
	}

	destinationDirCreated := !isNewBatch // If adding to existing, directory already exists

	// Read files from all camera DCIM directories, tracking which directory each file came from
	type fileWithDir struct {
		file os.FileInfo
		dir  string
	}
	var allFiles []fileWithDir
	for _, cameraDir := range cameraDirs {
		sourceDir := filepath.Join(usbMountPoint, "DCIM", cameraDir)
		files, err := ioutil.ReadDir(sourceDir)
		if err != nil {
			log.Printf("Failed to read directory %s: %v", sourceDir, err)
			continue
		}
		for _, file := range files {
			allFiles = append(allFiles, fileWithDir{file: file, dir: cameraDir})
		}
	}

	if len(allFiles) == 0 {
		http.Error(w, "No files found in camera DCIM directories", http.StatusNotFound)
		return
	}

	// Build set of already imported files once (if skip duplicates is enabled)
	var importedFiles map[string]bool
	if data.SkipDuplicates {
		importedFiles = buildImportedFilesSet()
		log.Printf("Skip duplicates enabled: found %d already imported files", len(importedFiles))
	}

	// Pre-pass: determine exactly which files will be copied so we can report a
	// total up front and stream per-file progress during the copy pass.
	type fileToCopy struct {
		src      string
		destName string
		isMedia  bool // jpg or raw — included in thumbnail generation
	}
	var toCopy []fileToCopy
	skippedDuplicates := 0
	for _, fileEntry := range allFiles {
		file := fileEntry.file
		if file.IsDir() || strings.HasPrefix(file.Name(), "._") {
			continue
		}
		lowerName := strings.ToLower(file.Name())
		// Process .jpg files always, and .mp4/.raw files only if enabled
		isJpg := strings.HasSuffix(lowerName, ".jpg")
		isMp4 := strings.HasSuffix(lowerName, ".mp4")
		isRaw := isRawFile(file.Name())

		if !isJpg && (!isMp4 || !data.ImportVideos) && (!isRaw || !data.ImportRaws) {
			continue
		}

		sourceDir := filepath.Join(usbMountPoint, "DCIM", fileEntry.dir)
		sourceFile := filepath.Join(sourceDir, file.Name())

		if !sinceDate.IsZero() || !untilDate.IsZero() {
			fileInfo, err := os.Stat(sourceFile)
			if err != nil {
				log.Printf("Failed to get file info: %v", err)
				continue
			}
			modTime := fileInfo.ModTime()
			if !sinceDate.IsZero() && modTime.Before(sinceDate) {
				continue
			}
			if !untilDate.IsZero() && !modTime.Before(untilDate) {
				continue
			}
		}

		dirPrefix := getDCIMPrefix(fileEntry.dir)
		destFilename := file.Name()
		if dirPrefix != "" {
			destFilename = dirPrefix + "_" + file.Name()
		}

		// Check if file has already been imported to any directory (O(1) lookup)
		if data.SkipDuplicates && importedFiles[destFilename] {
			skippedDuplicates++
			continue
		}

		// Skip if the file already exists in an existing destination directory.
		if destinationDirCreated {
			if _, err := os.Stat(filepath.Join(destinationDir, destFilename)); err == nil {
				continue
			}
		}

		toCopy = append(toCopy, fileToCopy{src: sourceFile, destName: destFilename, isMedia: isJpg || isRaw})
	}

	// Everything below streams newline-delimited JSON (NDJSON) progress events so
	// the client can show a live progress bar. Once the first line is written the
	// HTTP status is fixed at 200, so all hard failures above use http.Error.
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	flusher, _ := w.(http.Flusher)
	enc := json.NewEncoder(w)
	emit := func(event map[string]interface{}) {
		if err := enc.Encode(event); err != nil {
			return
		}
		if flusher != nil {
			flusher.Flush()
		}
	}

	dirName := filepath.Base(destinationDir)
	total := len(toCopy)

	// Nothing to copy: report why and stop (no directory is created).
	if total == 0 {
		var message string
		if !sinceDate.IsZero() || !untilDate.IsZero() {
			message = "No new files found in the selected date range"
		} else if skippedDuplicates > 0 {
			message = "All " + strconv.Itoa(skippedDuplicates) + " files have already been imported."
		} else {
			message = "No files found to import."
		}
		emit(map[string]interface{}{
			"type":               "done",
			"message":            message,
			"new_directory":      nil,
			"copied":             0,
			"skipped_duplicates": skippedDuplicates,
		})
		return
	}

	// Create the destination directory now that we know files will be copied.
	if !destinationDirCreated {
		if err := os.MkdirAll(destinationDir, 0755); err != nil {
			log.Printf("Failed to create destination directory: %v", err)
			emit(map[string]interface{}{"type": "error", "message": "Could not create destination directory"})
			return
		}
		destinationDirCreated = true
	}

	emit(map[string]interface{}{"type": "start", "total": total})

	// Throttle progress events to at most ~100 over the whole import.
	step := total / 100
	if step < 1 {
		step = 1
	}

	copiedCount := 0
	var copiedFiles []string
	for _, item := range toCopy {
		if err := copyFile(item.src, filepath.Join(destinationDir, item.destName)); err != nil {
			log.Printf("Failed to copy %s: %v", item.src, err)
			continue
		}
		copiedCount++
		if item.isMedia {
			copiedFiles = append(copiedFiles, item.destName)
		}
		if copiedCount == total || copiedCount%step == 0 {
			emit(map[string]interface{}{"type": "progress", "copied": copiedCount, "total": total})
		}
	}

	// Start async thumbnail generation for imported photos
	go func() {
		log.Printf("Starting background thumbnail generation for imported directory: %s (%d photos)", dirName, len(copiedFiles))
		preGenerateThumbnails(dirName, copiedFiles)
	}()

	message := "Successfully copied " + strconv.Itoa(copiedCount) + " new files"
	if !isNewBatch {
		message += " to " + dirName
	}
	message += "."
	if skippedDuplicates > 0 {
		message += " Skipped " + strconv.Itoa(skippedDuplicates) + " already imported."
	}

	var newDirectory interface{}
	if isNewBatch {
		newDirectory = dirName
	} else {
		newDirectory = nil
	}
	emit(map[string]interface{}{
		"type":               "done",
		"message":            message,
		"new_directory":      newDirectory,
		"copied":             copiedCount,
		"skipped_duplicates": skippedDuplicates,
	})
}

// copyFile copies a single file from src to dst, closing both handles before it
// returns. Using this (rather than inline defers inside a copy loop) keeps at
// most one source/destination file descriptor open at a time during an import.
func copyFile(src, dst string) error {
	source, err := os.Open(src)
	if err != nil {
		return err
	}
	defer source.Close()

	// Creating over a symlink would write to whatever it points at, so a link
	// left behind by a photo since deleted from selected/ goes first.
	if info, err := os.Lstat(dst); err == nil && info.Mode()&os.ModeSymlink != 0 {
		if err := os.Remove(dst); err != nil {
			return err
		}
	}

	destination, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer destination.Close()

	if _, err := io.Copy(destination, source); err != nil {
		return err
	}
	return nil
}

func importPreviewHandler(w http.ResponseWriter, r *http.Request) {
	var data struct {
		Since           string `json:"since"`
		Until           string `json:"until"`
		SkipDuplicates  bool   `json:"skip_duplicates"`
		TargetDirectory string `json:"target_directory"`
		ImportVideos    bool   `json:"import_videos"`
		ImportRaws      bool   `json:"import_raws"`
	}
	if err := json.NewDecoder(r.Body).Decode(&data); err != nil && err != io.EOF {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	var sinceDate time.Time
	var untilDate time.Time
	var err error
	if data.Since != "" {
		sinceDate, err = time.Parse("2006-01-02", data.Since)
		if err != nil {
			http.Error(w, "Invalid date format. Please use YYYY-MM-DD.", http.StatusBadRequest)
			return
		}
	}
	if data.Until != "" {
		untilDate, err = time.Parse("2006-01-02", data.Until)
		if err != nil {
			http.Error(w, "Invalid date format. Please use YYYY-MM-DD.", http.StatusBadRequest)
			return
		}
		// Make until date inclusive by adding one day
		untilDate = untilDate.AddDate(0, 0, 1)
	}

	usbMountPoint := findUSBMountPoint()
	if usbMountPoint == "" {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]interface{}{
			"total_files":     0,
			"files_to_import": 0,
			"files_to_skip":   0,
			"usb_connected":   false,
			"error":           "USB device with a camera DCIM directory not found",
		})
		return
	}

	cameraDirs := findCameraDirectories(usbMountPoint)
	if len(cameraDirs) == 0 {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]interface{}{
			"total_files":     0,
			"files_to_import": 0,
			"files_to_skip":   0,
			"usb_connected":   true,
			"error":           "Could not find supported camera directories on USB device",
		})
		return
	}

	// Determine destination directory for duplicate checking
	var destinationDir string
	if data.TargetDirectory != "" {
		if isFolderID(data.TargetDirectory) {
			http.Error(w, "Photos cannot be imported into an opened folder", http.StatusBadRequest)
			return
		}
		destinationDir, err = safePhotoPath(data.TargetDirectory)
		if err != nil {
			http.Error(w, "Invalid target directory", http.StatusBadRequest)
			return
		}
		// Verify target directory exists
		if _, err := os.Stat(destinationDir); os.IsNotExist(err) {
			http.Error(w, "Target directory does not exist", http.StatusBadRequest)
			return
		}
	}

	// Read files from all camera DCIM directories
	type fileWithDir struct {
		file os.FileInfo
		dir  string
	}
	var allFiles []fileWithDir
	for _, cameraDir := range cameraDirs {
		sourceDir := filepath.Join(usbMountPoint, "DCIM", cameraDir)
		files, err := ioutil.ReadDir(sourceDir)
		if err != nil {
			log.Printf("Failed to read directory %s: %v", sourceDir, err)
			continue
		}
		for _, file := range files {
			allFiles = append(allFiles, fileWithDir{file: file, dir: cameraDir})
		}
	}

	// Build set of already imported files once (if skip duplicates is enabled)
	var importedFiles map[string]bool
	if data.SkipDuplicates {
		importedFiles = buildImportedFilesSet()
	}

	totalFiles := 0
	filesToImport := 0
	skippedDuplicates := 0
	skippedByDate := 0
	skippedVideos := 0
	skippedRaws := 0
	// dailyBreakdown maps "YYYY-MM-DD" -> count of files that will be imported that day
	dailyBreakdown := make(map[string]int)

	for _, fileEntry := range allFiles {
		file := fileEntry.file
		if !file.IsDir() && !strings.HasPrefix(file.Name(), "._") {
			lowerName := strings.ToLower(file.Name())
			isJpg := strings.HasSuffix(lowerName, ".jpg")
			isMp4 := strings.HasSuffix(lowerName, ".mp4")
			isRaw := isRawFile(file.Name())

			// Count all potential files
			if isJpg || isMp4 || isRaw {
				totalFiles++
			}

			// Skip if not jpg and not importing videos/raws
			if !isJpg && (!isMp4 || !data.ImportVideos) && (!isRaw || !data.ImportRaws) {
				if isMp4 {
					skippedVideos++
				}
				if isRaw {
					skippedRaws++
				}
				continue
			}

			sourceDir := filepath.Join(usbMountPoint, "DCIM", fileEntry.dir)
			sourceFile := filepath.Join(sourceDir, file.Name())

			// Check date filter (range)
			var modTime time.Time
			if !sinceDate.IsZero() || !untilDate.IsZero() {
				fileInfo, err := os.Stat(sourceFile)
				if err != nil {
					skippedByDate++
					continue
				}
				modTime = fileInfo.ModTime()
				if !sinceDate.IsZero() && modTime.Before(sinceDate) {
					skippedByDate++
					continue
				}
				if !untilDate.IsZero() && !modTime.Before(untilDate) {
					skippedByDate++
					continue
				}
			} else {
				// Still need modTime for daily breakdown
				if fileInfo, err := os.Stat(sourceFile); err == nil {
					modTime = fileInfo.ModTime()
				}
			}

			dirPrefix := getDCIMPrefix(fileEntry.dir)
			destFilename := file.Name()
			if dirPrefix != "" {
				destFilename = dirPrefix + "_" + file.Name()
			}

			// Check if already imported
			if data.SkipDuplicates && importedFiles[destFilename] {
				skippedDuplicates++
				continue
			}

			// Check if file already exists in target destination
			if destinationDir != "" {
				destinationFile := filepath.Join(destinationDir, destFilename)
				if _, err := os.Stat(destinationFile); err == nil {
					skippedDuplicates++
					continue
				}
			}

			filesToImport++
			if !modTime.IsZero() {
				dateKey := modTime.Format("2006-01-02")
				dailyBreakdown[dateKey]++
			}
		}
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"total_files":        totalFiles,
		"files_to_import":    filesToImport,
		"skipped_duplicates": skippedDuplicates,
		"skipped_by_date":    skippedByDate,
		"skipped_videos":     skippedVideos,
		"skipped_raws":       skippedRaws,
		"usb_connected":      true,
		"daily_breakdown":    dailyBreakdown,
	})
}

func exportRawFilesHandler(w http.ResponseWriter, r *http.Request) {
	var data struct {
		Directory string `json:"directory"`
	}

	if err := json.NewDecoder(r.Body).Decode(&data); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if data.Directory == "" {
		http.Error(w, "Missing 'directory' in request", http.StatusBadRequest)
		return
	}

	// Find USB/SD card mount point. An opened folder has nothing to do with the
	// card: only the raw files already beside its photos are exported.
	usbMountPoint := ""
	if !isFolderID(data.Directory) {
		usbMountPoint = findUSBMountPoint()
		if usbMountPoint == "" {
			http.Error(w, "USB device with a camera DCIM directory (e.g. 100CANON, 100OLYMP) not found. Is the SD card connected?", http.StatusNotFound)
			return
		}

		if len(findCameraDirectories(usbMountPoint)) == 0 {
			http.Error(w, "Could not find a supported camera DCIM directory on USB device", http.StatusNotFound)
			return
		}
	}

	sourceDir, err := safePhotoPath(data.Directory)
	if err != nil {
		http.Error(w, "Invalid directory", http.StatusBadRequest)
		return
	}
	selectedDir := filepath.Join(sourceDir, "selected")
	rawDestDir := filepath.Join(selectedDir, "raw")

	// Check if selected directory exists and has files
	selectedFiles, err := ioutil.ReadDir(selectedDir)
	if err != nil {
		http.Error(w, "Selected directory not found or empty", http.StatusNotFound)
		return
	}

	// Filter for JPEG files in selected directory
	var jpegFiles []string
	for _, file := range selectedFiles {
		if !file.IsDir() {
			lowerName := strings.ToLower(file.Name())
			if strings.HasSuffix(lowerName, ".jpg") || strings.HasSuffix(lowerName, ".jpeg") {
				jpegFiles = append(jpegFiles, file.Name())
			}
		}
	}

	if len(jpegFiles) == 0 {
		http.Error(w, "No JPEG files found in selected directory", http.StatusNotFound)
		return
	}

	// Create raw destination directory
	if err := os.MkdirAll(rawDestDir, 0755); err != nil {
		http.Error(w, "Failed to create raw destination directory", http.StatusInternalServerError)
		return
	}

	copiedCount := 0
	skippedCount := 0
	notFoundCount := 0
	failedCount, reason := 0, ""

	for _, jpegFile := range jpegFiles {
		ext := filepath.Ext(jpegFile)
		baseName := strings.TrimSuffix(jpegFile, ext)

		// Skip if a raw file (any supported extension) is already at destination
		if rawAlreadyExported(rawDestDir, baseName) {
			skippedCount++
			continue
		}

		found, err := exportRaw(data.Directory, sourceDir, rawDestDir, baseName, usbMountPoint)
		if !found {
			log.Printf("Raw file not found for %s", baseName)
			notFoundCount++
			continue
		}
		if err != nil {
			log.Printf("Failed to export raw file for %s: %v", baseName, err)
			failedCount++
			reason = failureReason(err)
			continue
		}
		copiedCount++
	}
	if failedCount > 0 {
		writeJSONError(w, http.StatusInternalServerError,
			fmt.Sprintf("Exported %d raw files, but %d could not be put in '%s'%s", copiedCount, failedCount, rawDestDir, reason))
		return
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"message":        "Raw file export complete",
		"copied":         copiedCount,
		"skipped":        skippedCount,
		"not_found":      notFoundCount,
		"total_selected": len(jpegFiles),
	})
}

func exportRawSingleFileHandler(w http.ResponseWriter, r *http.Request) {
	var data struct {
		Directory string `json:"directory"`
		Filename  string `json:"filename"`
	}

	if err := json.NewDecoder(r.Body).Decode(&data); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if data.Directory == "" || data.Filename == "" {
		http.Error(w, "Missing 'directory' or 'filename' in request", http.StatusBadRequest)
		return
	}

	// Find USB/SD card mount point, which an opened folder does without
	usbMountPoint := ""
	if !isFolderID(data.Directory) {
		usbMountPoint = findUSBMountPoint()
		if usbMountPoint == "" {
			http.Error(w, "USB device with a camera DCIM directory (e.g. 100CANON, 100OLYMP) not found. Is the SD card connected?", http.StatusNotFound)
			return
		}
	}

	sourceDir, err := safePhotoPath(data.Directory)
	if err != nil {
		http.Error(w, "Invalid directory", http.StatusBadRequest)
		return
	}
	if strings.Contains(data.Filename, "..") || strings.ContainsAny(data.Filename, `/\`) {
		http.Error(w, "Invalid filename", http.StatusBadRequest)
		return
	}
	selectedDir := filepath.Join(sourceDir, "selected")
	rawDestDir := filepath.Join(selectedDir, "raw")

	// Create raw destination directory
	if err := os.MkdirAll(rawDestDir, 0755); err != nil {
		http.Error(w, "Failed to create raw destination directory", http.StatusInternalServerError)
		return
	}

	// Get the base filename without extension
	ext := filepath.Ext(data.Filename)
	baseName := strings.TrimSuffix(data.Filename, ext)

	// Skip if a raw file (any supported extension) is already at destination
	if rawAlreadyExported(rawDestDir, baseName) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]interface{}{
			"message": "Raw file already exported",
			"status":  "skipped",
		})
		return
	}

	found, err := exportRaw(data.Directory, sourceDir, rawDestDir, baseName, usbMountPoint)
	if !found {
		http.Error(w, "Raw file not found on SD card", http.StatusNotFound)
		return
	}
	if err != nil {
		log.Printf("Failed to export raw file for %s: %v", baseName, err)
		writeJSONError(w, http.StatusInternalServerError, "Failed to export raw file"+failureReason(err))
		return
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"message": "Raw file export complete",
		"status":  "copied",
	})
}

func exportStatusHandler(w http.ResponseWriter, r *http.Request) {
	directory := r.URL.Query().Get("directory")
	if directory == "" {
		http.Error(w, "Missing 'directory' query parameter", http.StatusBadRequest)
		return
	}

	sourceDir, err := safePhotoPath(directory)
	if err != nil {
		http.Error(w, "Invalid directory", http.StatusBadRequest)
		return
	}
	selectedDir := filepath.Join(sourceDir, "selected")
	rawDir := filepath.Join(selectedDir, "raw")

	// Count JPEG files in selected directory
	selectedCount := 0
	var jpegFiles []string
	if files, err := ioutil.ReadDir(selectedDir); err == nil {
		for _, file := range files {
			if !file.IsDir() {
				lowerName := strings.ToLower(file.Name())
				if strings.HasSuffix(lowerName, ".jpg") || strings.HasSuffix(lowerName, ".jpeg") {
					selectedCount++
					jpegFiles = append(jpegFiles, file.Name())
				}
			}
		}
	}

	// Count raw files in raw directory (any supported extension)
	rawCount := 0
	rawBaseSet := make(map[string]bool)
	if files, err := ioutil.ReadDir(rawDir); err == nil {
		for _, file := range files {
			if !file.IsDir() && isRawFile(file.Name()) {
				rawCount++
				base := strings.TrimSuffix(file.Name(), filepath.Ext(file.Name()))
				rawBaseSet[strings.ToLower(base)] = true
			}
		}
	}

	// Calculate missing raw files
	missingCount := 0
	for _, jpegFile := range jpegFiles {
		base := strings.TrimSuffix(jpegFile, filepath.Ext(jpegFile))
		if rawBaseSet[strings.ToLower(base)] {
			continue
		}
		// An opened folder's photos only have the raw files beside them, so
		// one without is not missing anything.
		if isFolderID(directory) && !rawAlreadyExported(sourceDir, base) {
			continue
		}
		missingCount++
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"selected_count": selectedCount,
		"raw_count":      rawCount,
		"missing_count":  missingCount,
	})
}

// --- Gallery upload ---
//
// Selected photographs and videos can be posted straight to a photo gallery
// that exposes the documented multipart POST /api/upload endpoint. The
// gallery's address and password come from the environment (GALLERY_BASE_URL /
// GALLERY_PASSWORD) and the password never reaches the browser: the frontend
// asks this server to do the upload, and only the password-free parts (title,
// tags, a video's poster frame) travel with it.

const (
	galleryUploadPath = "/api/upload"
	galleryAlbumsPath = "/api/albums"
	// galleryUploadTimeout is the base allowance for one upload, which grows
	// with the file at galleryMinThroughput: a 400 MB clip over a modest
	// upstream takes minutes, and should not be cut off at the two a
	// photograph needs.
	galleryUploadTimeout = 2 * time.Minute
	galleryMinThroughput = 256 << 10 // bytes per second, about 2 Mbit/s
	// The browser's request carries the poster frame as a data URL, so it is
	// the frame plus a third, plus the fields.
	galleryRequestLimit = 48 << 20
	maxPosterBytes      = 32 << 20
	// How often a streamed upload reports its progress.
	galleryProgressInterval = 200 * time.Millisecond
	// The album list is a small read the upload modal waits on, so it gets a
	// far shorter leash than an upload of a 40 MB photograph.
	galleryAlbumsTimeout = 15 * time.Second
	// Enough for the gallery's JSON answer; guards against a misconfigured
	// base URL pointing at something that streams forever.
	galleryResponseLimit = 1 << 20
)

// quoteEscaper escapes the two characters that would break out of a
// Content-Disposition filename parameter.
var quoteEscaper = strings.NewReplacer("\\", "\\\\", `"`, "\\\"")

func loadGalleryConfig() {
	galleryBaseURL = strings.TrimRight(strings.TrimSpace(os.Getenv("GALLERY_BASE_URL")), "/")
	galleryPassword = os.Getenv("GALLERY_PASSWORD")

	if !galleryConfigured() {
		log.Println("Gallery uploads disabled (set GALLERY_BASE_URL and GALLERY_PASSWORD to enable)")
		return
	}
	log.Printf("Gallery uploads enabled: %s%s", galleryBaseURL, galleryUploadPath)
	if !strings.HasPrefix(galleryBaseURL, "https://") {
		log.Println("Warning: GALLERY_BASE_URL is not https:// - the gallery password would be sent in clear text")
	}
}

func galleryConfigured() bool {
	return galleryBaseURL != "" && galleryPassword != ""
}

func writeJSONError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]string{"error": message})
}

// normalizeTags turns a free-form hashtag field into the comma separated list
// the gallery API expects. Both habits work: "film, golden hour" keeps
// multi-word tags intact, while "#film #mono" splits on the hashes. Blank and
// duplicate tags are dropped.
func normalizeTags(input string) string {
	var tags []string
	seen := make(map[string]bool)
	add := func(tag string) {
		tag = strings.TrimSpace(tag)
		key := strings.ToLower(tag)
		if tag == "" || seen[key] {
			return
		}
		seen[key] = true
		tags = append(tags, tag)
	}
	for _, piece := range strings.Split(input, ",") {
		// A piece holding hashes is a run of hashtags ("#film #mono"); one
		// without stays whole so multi-word tags survive.
		if strings.Contains(piece, "#") {
			for _, sub := range strings.Split(piece, "#") {
				add(sub)
			}
			continue
		}
		add(piece)
	}
	return strings.Join(tags, ", ")
}

// galleryContentType maps a filename to the type the gallery accepts.
func galleryContentType(filename string) string {
	switch strings.ToLower(filepath.Ext(filename)) {
	case ".png":
		return "image/png"
	case ".gif":
		return "image/gif"
	case ".mp4":
		return "video/mp4"
	default:
		return "image/jpeg"
	}
}

// galleryFile is one file on its way to the gallery: the name to send it
// under, its type and length, and how to read it. A video is read off the disk
// as it goes rather than into memory, since a clip runs to hundreds of
// megabytes.
type galleryFile struct {
	name        string
	contentType string
	size        int64
	video       bool
	open        func() (io.ReadCloser, error)
}

func bytesGalleryFile(name string, data []byte) *galleryFile {
	return &galleryFile{
		name:        name,
		contentType: galleryContentType(name),
		size:        int64(len(data)),
		open:        func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(data)), nil },
	}
}

// galleryUploadSource works out what to upload for a photo or video. RAW
// files travel as their embedded JPEG preview, since the gallery only takes
// JPEG, PNG and GIF photographs; MP4 clips travel as they are.
func galleryUploadSource(photoPath, filename string) (*galleryFile, error) {
	if isRawFile(filename) {
		jpegData, err := extractEmbeddedJPEG(photoPath)
		if err != nil {
			return nil, err
		}
		return bytesGalleryFile(strings.TrimSuffix(filename, filepath.Ext(filename))+".JPG", jpegData), nil
	}

	switch strings.ToLower(filepath.Ext(filename)) {
	case ".jpg", ".jpeg", ".png", ".gif":
		data, err := os.ReadFile(photoPath)
		if err != nil {
			return nil, err
		}
		return bytesGalleryFile(filename, data), nil
	case ".mp4":
		info, err := os.Stat(photoPath)
		if err != nil {
			return nil, err
		}
		return &galleryFile{
			name:        filename,
			contentType: "video/mp4",
			size:        info.Size(),
			video:       true,
			open:        func() (io.ReadCloser, error) { return os.Open(photoPath) },
		}, nil
	}
	return nil, fmt.Errorf("the gallery only accepts JPEG, PNG and GIF photos and MP4 videos")
}

// decodePoster reads the poster frame the browser grabbed from a video, sent
// as a data URL. Only a JPEG or PNG is passed on: anything else would be
// refused by the gallery after the whole video had gone up.
func decodePoster(dataURL string) ([]byte, error) {
	meta, payload, ok := strings.Cut(dataURL, ",")
	if !ok || !strings.HasPrefix(meta, "data:image/") || !strings.HasSuffix(meta, ";base64") {
		return nil, fmt.Errorf("it is not an image data URL")
	}
	if base64.StdEncoding.DecodedLen(len(payload)) > maxPosterBytes {
		return nil, fmt.Errorf("it is larger than %d MB", maxPosterBytes>>20)
	}
	data, err := base64.StdEncoding.DecodeString(payload)
	if err != nil {
		return nil, fmt.Errorf("it is not valid base64")
	}
	switch http.DetectContentType(data) {
	case "image/jpeg", "image/png":
		return data, nil
	}
	return nil, fmt.Errorf("it is not a JPEG or PNG")
}

// countingReader tells onRead how many bytes have been read so far.
type countingReader struct {
	r      io.Reader
	n      int64
	onRead func(int64)
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	if n > 0 {
		c.n += int64(n)
		if c.onRead != nil {
			c.onRead(c.n)
		}
	}
	return n, err
}

type readCloser struct {
	io.Reader
	io.Closer
}

// galleryBody assembles the multipart body the gallery expects: whichever of
// title/tags/album the user filled in, a video's poster frame, then the file
// itself. An empty album is left out entirely, which is what the gallery reads
// as "file it nowhere". Everything around the file is laid out up front, so
// the body's exact length is known and goes out as Content-Length while the
// file streams off the disk; onRead hears how much of the file has gone.
//
// The password is not in the body: it goes in the Authorization header, so a
// wrong one is refused before the gallery reads a byte of a 400 MB clip.
func galleryBody(file *galleryFile, poster []byte, title, tags, album string, onRead func(int64)) (io.ReadCloser, string, int64, error) {
	var head bytes.Buffer
	mw := multipart.NewWriter(&head)

	optional := []struct{ name, value string }{
		{"title", strings.TrimSpace(title)},
		{"tags", normalizeTags(tags)},
		{"album", strings.TrimSpace(album)},
	}
	for _, field := range optional {
		if field.value == "" {
			continue
		}
		if err := mw.WriteField(field.name, field.value); err != nil {
			return nil, "", 0, err
		}
	}

	if len(poster) > 0 {
		header := make(textproto.MIMEHeader)
		header.Set("Content-Disposition", `form-data; name="poster"; filename="poster.jpg"`)
		header.Set("Content-Type", http.DetectContentType(poster))
		part, err := mw.CreatePart(header)
		if err != nil {
			return nil, "", 0, err
		}
		if _, err := part.Write(poster); err != nil {
			return nil, "", 0, err
		}
	}

	// CreateFormFile would label the part application/octet-stream; the
	// gallery is happier being told what the file actually is.
	header := make(textproto.MIMEHeader)
	header.Set("Content-Disposition", fmt.Sprintf(`form-data; name="photo"; filename="%s"`, quoteEscaper.Replace(file.name)))
	header.Set("Content-Type", file.contentType)
	if _, err := mw.CreatePart(header); err != nil {
		return nil, "", 0, err
	}
	// The closing boundary is written now and cut off the end, to be sent
	// after the file.
	prefix := head.Len()
	if err := mw.Close(); err != nil {
		return nil, "", 0, err
	}
	tail := bytes.Clone(head.Bytes()[prefix:])
	head.Truncate(prefix)

	src, err := file.open()
	if err != nil {
		return nil, "", 0, err
	}
	body := readCloser{
		Reader: io.MultiReader(&head, &countingReader{r: src, onRead: onRead}, bytes.NewReader(tail)),
		Closer: src,
	}
	return body, mw.FormDataContentType(), int64(prefix) + file.size + int64(len(tail)), nil
}

// galleryTimeout is how long an upload of length bytes may take.
func galleryTimeout(length int64) time.Duration {
	return galleryUploadTimeout + time.Duration(length/galleryMinThroughput)*time.Second
}

// galleryProgress streams an upload's progress to the browser as NDJSON, the
// way an import reports its own. Reads of the file happen on the HTTP client's
// goroutine while the handler waits for the gallery's answer, so every write
// to the response goes through the mutex, and once the answer is in, stop
// keeps a late read from writing after it.
type galleryProgress struct {
	mu       sync.Mutex
	enc      *json.Encoder
	flusher  http.Flusher
	total    int64
	last     time.Time
	finished bool
	stopped  bool
}

func newGalleryProgress(w http.ResponseWriter) *galleryProgress {
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	flusher, _ := w.(http.Flusher)
	return &galleryProgress{enc: json.NewEncoder(w), flusher: flusher}
}

// begin says the upload of total bytes is starting. It is only known once a
// smaller copy, if one was asked for, has been made.
func (p *galleryProgress) begin(total int64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.total = total
	p.last = time.Time{}
	if !p.stopped {
		p.writeLocked(map[string]interface{}{"type": "start", "total": total})
	}
}

// transcoding reports how far ffmpeg has got making the smaller copy, in
// seconds of the clip, at most every galleryProgressInterval.
func (p *galleryProgress) transcoding(size string, done, total float64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.stopped {
		return
	}
	now := time.Now()
	if done < total && now.Sub(p.last) < galleryProgressInterval {
		return
	}
	p.last = now
	p.writeLocked(map[string]interface{}{"type": "transcoding", "size": size, "done": done, "duration": total})
}

func (p *galleryProgress) writeLocked(event map[string]interface{}) {
	if err := p.enc.Encode(event); err != nil {
		return
	}
	if p.flusher != nil {
		p.flusher.Flush()
	}
}

// send writes one event, unless the upload has already been answered.
func (p *galleryProgress) send(event map[string]interface{}) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.stopped {
		p.writeLocked(event)
	}
}

// read reports how much of the file has gone, at most every
// galleryProgressInterval, and says so once all of it has: the gallery then
// has the clip to clean and store, which takes a moment of its own.
func (p *galleryProgress) read(sent int64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.stopped || p.finished {
		return
	}
	now := time.Now()
	if sent < p.total && now.Sub(p.last) < galleryProgressInterval {
		return
	}
	p.last = now
	p.writeLocked(map[string]interface{}{"type": "progress", "sent": sent, "total": p.total})
	if sent >= p.total {
		p.finished = true
		p.writeLocked(map[string]interface{}{"type": "processing"})
	}
}

// end writes the last event and stops any more.
func (p *galleryProgress) end(event map[string]interface{}) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.stopped {
		p.writeLocked(event)
	}
	p.stopped = true
}

// galleryPhotoURL digs a viewable link out of a successful upload response so
// the UI can link straight to the photograph. The API documents "its public
// URLs" without pinning down the field names, so a few likely ones are tried,
// page-shaped keys first, and anything else is simply left unlinked.
func galleryPhotoURL(parsed map[string]interface{}) string {
	sources := []map[string]interface{}{parsed}
	if urls, ok := parsed["urls"].(map[string]interface{}); ok {
		sources = append(sources, urls)
	}
	for _, source := range sources {
		for _, key := range []string{"page_url", "page", "permalink", "html_url", "link", "url"} {
			if value, ok := source[key].(string); ok && value != "" {
				return absoluteGalleryURL(value)
			}
		}
	}
	return ""
}

func absoluteGalleryURL(u string) string {
	if strings.HasPrefix(u, "http://") || strings.HasPrefix(u, "https://") {
		return u
	}
	return galleryBaseURL + "/" + strings.TrimPrefix(u, "/")
}

// galleryErrorMessage turns a failed upload into something worth showing in a
// toast: the gallery's own {"error": "..."} when it sent one, otherwise a plain
// description of the status code.
func galleryErrorMessage(status int, parsed map[string]interface{}, body []byte) string {
	if message, ok := parsed["error"].(string); ok && message != "" {
		return message
	}
	switch status {
	case http.StatusUnauthorized:
		return "The gallery rejected the password (check GALLERY_PASSWORD)"
	case http.StatusRequestEntityTooLarge:
		return "The file is larger than the gallery's upload limit"
	case http.StatusTooManyRequests:
		return "The gallery is rate limiting uploads from this address, try again shortly"
	}
	snippet := strings.TrimSpace(string(body))
	if len(snippet) > 200 {
		snippet = snippet[:200]
	}
	if snippet == "" {
		return fmt.Sprintf("The gallery returned HTTP %d", status)
	}
	return fmt.Sprintf("The gallery returned HTTP %d: %s", status, snippet)
}

func galleryConfigHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"configured": galleryConfigured(),
		"base_url":   galleryBaseURL,
	})
}

// galleryAlbum is one album of the gallery's list, pared down to what the
// upload modal's dropdown needs.
type galleryAlbum struct {
	ID    string `json:"id"`
	Slug  string `json:"slug"`
	Title string `json:"title"`
	Count int    `json:"count"`
}

// fetchGalleryAlbums reads the album list from the gallery. The list is public
// there, so unlike an upload this carries no password.
func fetchGalleryAlbums() ([]galleryAlbum, error) {
	client := &http.Client{Timeout: galleryAlbumsTimeout}
	resp, err := client.Get(galleryBaseURL + galleryAlbumsPath)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, galleryResponseLimit))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		parsed := map[string]interface{}{}
		if err := json.Unmarshal(body, &parsed); err != nil {
			parsed = map[string]interface{}{}
		}
		// The gallery's own message beats anything this side could invent.
		return nil, fmt.Errorf("%s", galleryErrorMessage(resp.StatusCode, parsed, body))
	}

	var parsed struct {
		Albums []galleryAlbum `json:"albums"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("the gallery's album list was not the expected JSON")
	}

	// An album with neither an id nor a slug is nothing the upload could name,
	// and one with no title is nothing the dropdown could label, so the slug
	// stands in. A gallery with no albums yields an empty list, not nil, so the
	// frontend always gets an array to iterate.
	albums := make([]galleryAlbum, 0, len(parsed.Albums))
	for _, album := range parsed.Albums {
		if album.ID == "" && album.Slug == "" {
			continue
		}
		if album.ID == "" {
			album.ID = album.Slug
		}
		if album.Title == "" {
			album.Title = album.Slug
		}
		albums = append(albums, album)
	}
	return albums, nil
}

// galleryAlbumsHandler hands the frontend the albums a photo can be filed into,
// so the upload modal can offer them as a dropdown. It is a plain proxy: the
// gallery is the one place the list lives, and asking it on each open keeps an
// album created mid-session from being invisible here.
func galleryAlbumsHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		writeJSONError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	if !galleryConfigured() {
		writeJSONError(w, http.StatusServiceUnavailable, "Gallery uploads are not configured. Set GALLERY_BASE_URL and GALLERY_PASSWORD, then restart the server.")
		return
	}

	albums, err := fetchGalleryAlbums()
	if err != nil {
		log.Printf("Gallery albums: %v", err)
		writeJSONError(w, http.StatusBadGateway, fmt.Sprintf("Could not read the albums from %s: %v", galleryBaseURL, err))
		return
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{"albums": albums})
}

// galleryUploadHandler posts one photo or video to the gallery. A client that
// accepts application/x-ndjson gets the upload's progress streamed back as it
// goes (start, progress, processing, then done or error), which is what the
// frontend asks for with a video; anything else gets one JSON answer at the
// end, carrying the gallery's own status code on failure.
func galleryUploadHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		writeJSONError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	if !galleryConfigured() {
		writeJSONError(w, http.StatusServiceUnavailable, "Gallery uploads are not configured. Set GALLERY_BASE_URL and GALLERY_PASSWORD, then restart the server.")
		return
	}

	var data struct {
		Directory string `json:"directory"`
		Filename  string `json:"filename"`
		Title     string `json:"title"`
		Tags      string `json:"tags"`
		// Album is the id (or slug) of one of the albums /api/gallery-albums
		// listed, or empty for a photo that belongs to no album.
		Album string `json:"album"`
		// Poster is the frame of a video the browser grabbed to stand for it
		// in the gallery, as a data URL. Ignored for a photo.
		Poster string `json:"poster"`
		// Resolution names one of the smaller copies /api/video-info offered
		// (such as "1080p"), to upload instead of the clip itself. Empty
		// sends the clip as it is.
		Resolution string `json:"resolution"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, galleryRequestLimit)
	if err := json.NewDecoder(r.Body).Decode(&data); err != nil {
		writeJSONError(w, http.StatusBadRequest, "Invalid request body")
		return
	}
	if data.Directory == "" || data.Filename == "" {
		writeJSONError(w, http.StatusBadRequest, "Missing 'directory' or 'filename' in request")
		return
	}
	if strings.Contains(data.Filename, "..") || strings.ContainsAny(data.Filename, `/\`) {
		writeJSONError(w, http.StatusBadRequest, "Invalid filename")
		return
	}
	photoPath, err := safePhotoPath(data.Directory, data.Filename)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "Invalid photo path")
		return
	}

	file, err := galleryUploadSource(photoPath, data.Filename)
	if err != nil {
		log.Printf("Gallery upload: cannot read %s: %v", photoPath, err)
		writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("Could not read the file to upload: %v", err))
		return
	}
	var poster []byte
	if file.video && data.Poster != "" {
		if poster, err = decodePoster(data.Poster); err != nil {
			writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("The poster frame could not be used: %v", err))
			return
		}
	}
	if data.Resolution != "" {
		switch {
		case !file.video:
			writeJSONError(w, http.StatusBadRequest, "Only a video can be sent as a smaller copy")
			return
		case !transcodeAvailable():
			writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("A smaller copy needs ffmpeg (%s)", transcodeNote))
			return
		}
	}

	// From the first streamed line on the status is fixed at 200, so a
	// failure becomes an error event rather than a status code.
	var progress *galleryProgress
	var onRead func(int64)
	if strings.Contains(r.Header.Get("Accept"), "application/x-ndjson") {
		progress = newGalleryProgress(w)
		onRead = progress.read
	}
	fail := func(status int, message string) {
		if progress != nil {
			progress.end(map[string]interface{}{"type": "error", "status": status, "error": message})
			return
		}
		writeJSONError(w, status, message)
	}

	// A smaller copy is made first, into a temporary file that goes up in
	// place of the clip and is removed afterwards. It runs on the browser's
	// request, so cancelling the upload stops ffmpeg too.
	if data.Resolution != "" {
		var onTranscode func(done, total float64)
		if progress != nil {
			onTranscode = func(done, total float64) { progress.transcoding(data.Resolution, done, total) }
		}
		copied, cleanup, err := smallerCopy(r.Context(), photoPath, data.Filename, data.Resolution, onTranscode)
		if err != nil {
			if r.Context().Err() != nil {
				log.Printf("Gallery upload of %s cancelled while making the %s copy", data.Filename, data.Resolution)
				return
			}
			log.Printf("Gallery upload: could not make a %s copy of %s: %v", data.Resolution, data.Filename, err)
			fail(http.StatusInternalServerError, fmt.Sprintf("Could not make the %s copy: %v", data.Resolution, err))
			return
		}
		defer cleanup()
		file = copied
	}

	body, contentType, length, err := galleryBody(file, poster, data.Title, data.Tags, data.Album, onRead)
	if err != nil {
		log.Printf("Gallery upload: failed to build request body: %v", err)
		fail(http.StatusInternalServerError, "Failed to build the upload request")
		return
	}
	if progress != nil {
		progress.begin(file.size)
	}

	// The upload rides on the browser's request, so closing the tab or
	// pressing cancel stops it rather than leaving it running here.
	ctx, cancel := context.WithTimeout(r.Context(), galleryTimeout(length))
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "POST", galleryBaseURL+galleryUploadPath, body)
	if err != nil {
		body.Close()
		fail(http.StatusInternalServerError, "Invalid gallery URL: "+galleryBaseURL)
		return
	}
	req.ContentLength = length
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("Authorization", "Bearer "+galleryPassword)

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		switch {
		case r.Context().Err() != nil:
			log.Printf("Gallery upload of %s cancelled", data.Filename)
		case errors.Is(err, context.DeadlineExceeded):
			log.Printf("Gallery upload of %s timed out after %s", data.Filename, galleryTimeout(length))
			fail(http.StatusGatewayTimeout, "The gallery did not finish taking the upload in time")
		default:
			log.Printf("Gallery upload: request to %s failed: %v", galleryBaseURL+galleryUploadPath, err)
			fail(http.StatusBadGateway, "Could not reach the gallery at "+galleryBaseURL)
		}
		return
	}
	defer resp.Body.Close()

	respBody, err := io.ReadAll(io.LimitReader(resp.Body, galleryResponseLimit))
	if err != nil {
		fail(http.StatusBadGateway, "Could not read the gallery's response")
		return
	}
	parsed := map[string]interface{}{}
	if err := json.Unmarshal(respBody, &parsed); err != nil {
		parsed = map[string]interface{}{}
	}

	// The gallery's own status carries the diagnosis (401 wrong password, 413
	// too large, 429 rate limited), so it is passed through rather than
	// flattened into a generic failure.
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		message := galleryErrorMessage(resp.StatusCode, parsed, respBody)
		log.Printf("Gallery upload of %s rejected with HTTP %d: %s", data.Filename, resp.StatusCode, message)
		fail(resp.StatusCode, message)
		return
	}

	log.Printf("Uploaded %s to gallery %s", data.Filename, galleryBaseURL)
	result := map[string]interface{}{
		"status":  "uploaded",
		"url":     galleryPhotoURL(parsed),
		"gallery": parsed,
	}
	if progress != nil {
		result["type"] = "done"
		progress.end(result)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(result)
}

func deleteImportedHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	// Find USB/SD card mount point
	usbMountPoint := findUSBMountPoint()
	if usbMountPoint == "" {
		http.Error(w, "USB device with a camera DCIM directory (e.g. 100CANON, 100OLYMP) not found. Is it connected?", http.StatusNotFound)
		return
	}

	cameraDirs := findCameraDirectories(usbMountPoint)
	if len(cameraDirs) == 0 {
		http.Error(w, "Could not find a supported camera DCIM directory on USB device", http.StatusNotFound)
		return
	}

	// Build set of imported files using the same logic as the import handler
	importedFiles := buildImportedFilesSet()
	log.Printf("Delete imported: found %d already imported files", len(importedFiles))

	deletedCount := 0
	deletedRawCount := 0
	notFoundCount := 0
	errorCount := 0

	// Process files from all camera DCIM directories
	for _, cameraDir := range cameraDirs {
		sourceDir := filepath.Join(usbMountPoint, "DCIM", cameraDir)
		files, err := ioutil.ReadDir(sourceDir)
		if err != nil {
			log.Printf("Failed to read directory %s: %v", sourceDir, err)
			continue
		}

		for _, file := range files {
			if !file.IsDir() && !strings.HasPrefix(file.Name(), "._") {
				lowerName := strings.ToLower(file.Name())
				// Process both .jpg and .mp4 files
				isJpg := strings.HasSuffix(lowerName, ".jpg")
				isMp4 := strings.HasSuffix(lowerName, ".mp4")
				if !isJpg && !isMp4 {
					continue
				}

				dirPrefix := getDCIMPrefix(cameraDir)
				destFilename := file.Name()
				if dirPrefix != "" {
					destFilename = dirPrefix + "_" + file.Name()
				}

				// Only delete files that are in the imported set
				if importedFiles[destFilename] {
					filePath := filepath.Join(sourceDir, file.Name())
					if err := os.Remove(filePath); err == nil {
						deletedCount++
						log.Printf("Deleted imported file: %s", file.Name())

						// If it's a JPG, also try to delete the associated RAW file
						if isJpg {
							baseName := strings.TrimSuffix(file.Name(), filepath.Ext(file.Name()))
							if brand := detectCameraBrand(cameraDir); brand != nil {
								rawFilePath := filepath.Join(sourceDir, baseName+brand.rawExt)
								if err := os.Remove(rawFilePath); err == nil {
									deletedRawCount++
									log.Printf("Deleted associated RAW file: %s", baseName+brand.rawExt)
								}
							}
						}
					} else {
						if os.IsNotExist(err) {
							notFoundCount++
						} else {
							log.Printf("Failed to delete file %s: %v", filePath, err)
							errorCount++
						}
					}
				}
			}
		}
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"message":     "Delete operation complete",
		"deleted":     deletedCount,
		"deleted_raw": deletedRawCount,
		"not_found":   notFoundCount,
		"errors":      errorCount,
		"total_found": deletedCount + deletedRawCount + notFoundCount + errorCount,
	})
}

// sdCardSpace reports how full the connected SD card is. FreeBytes counts the
// space an unprivileged writer can still fill, so UsedBytes plus FreeBytes can
// fall a little short of TotalBytes on a filesystem that reserves blocks.
type sdCardSpace struct {
	USBConnected bool   `json:"usb_connected"`
	Name         string `json:"name,omitempty"`
	MountPoint   string `json:"mount_point,omitempty"`
	TotalBytes   uint64 `json:"total_bytes"`
	FreeBytes    uint64 `json:"free_bytes"`
	UsedBytes    uint64 `json:"used_bytes"`
	Error        string `json:"error,omitempty"`
}

// readSDCardSpace measures the filesystem the card is mounted on. The name is
// the volume label the OS mounted it under (e.g. "EOS_DIGITAL"), which is how
// the user recognises which card is in the reader.
func readSDCardSpace(mountPoint string) (sdCardSpace, error) {
	total, free, err := diskUsage(mountPoint)
	if err != nil {
		return sdCardSpace{}, err
	}
	var used uint64
	if total > free {
		used = total - free
	}
	return sdCardSpace{
		USBConnected: true,
		Name:         filepath.Base(mountPoint),
		MountPoint:   mountPoint,
		TotalBytes:   total,
		FreeBytes:    free,
		UsedBytes:    used,
	}, nil
}

// sdSpaceHandler reports the capacity of the connected SD card so the sidebar
// can show how much room is left before an import, and what deleting the
// imported files would win back.
func sdSpaceHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	usbMountPoint := findUSBMountPoint()
	if usbMountPoint == "" {
		json.NewEncoder(w).Encode(sdCardSpace{})
		return
	}

	space, err := readSDCardSpace(usbMountPoint)
	if err != nil {
		// The card is mounted, we just cannot measure it; report the failure
		// so the frontend hides the meter instead of drawing an empty card.
		log.Printf("Failed to read free space on %s: %v", usbMountPoint, err)
		json.NewEncoder(w).Encode(sdCardSpace{USBConnected: true, Error: "Could not read free space from the SD card"})
		return
	}
	json.NewEncoder(w).Encode(space)
}

// sdCleanupItem describes one junk directory found at the root of the SD card.
type sdCleanupItem struct {
	Name  string `json:"name"`
	Kind  string `json:"kind"` // "trash" or "system"
	Size  int64  `json:"size"`
	Files int    `json:"files"`
}

// sdCleanupTarget classifies hidden directories the OS leaves at the SD card
// root: trash folders (macOS .Trashes, Linux .Trash-<uid>) and macOS metadata
// folders that shadow deleted/indexed files and can grow large. Only names
// matching this fixed allowlist are ever deleted by the cleanup handler.
func sdCleanupTarget(name string) (kind string, ok bool) {
	if name == ".Trashes" || strings.HasPrefix(name, ".Trash-") {
		return "trash", true
	}
	switch name {
	case ".fseventsd", ".Spotlight-V100", ".TemporaryItems":
		return "system", true
	}
	return "", false
}

// scanSDCleanupTargets finds cleanup targets at the mount point root and
// measures their total size and file count.
func scanSDCleanupTargets(mountPoint string) []sdCleanupItem {
	items := []sdCleanupItem{}
	entries, err := ioutil.ReadDir(mountPoint)
	if err != nil {
		return items
	}
	for _, entry := range entries {
		kind, ok := sdCleanupTarget(entry.Name())
		if !ok || !entry.IsDir() {
			continue
		}
		item := sdCleanupItem{Name: entry.Name(), Kind: kind}
		filepath.Walk(filepath.Join(mountPoint, entry.Name()), func(path string, info os.FileInfo, err error) error {
			if err != nil || info == nil {
				return nil
			}
			if !info.IsDir() {
				item.Size += info.Size()
				item.Files++
			}
			return nil
		})
		items = append(items, item)
	}
	return items
}

// sdCleanupHandler reports (GET) and deletes (POST) trash and OS metadata
// folders at the root of the SD card. Deletion is restricted to the
// sdCleanupTarget allowlist — nothing under DCIM is ever touched.
func sdCleanupHandler(w http.ResponseWriter, r *http.Request) {
	usbMountPoint := findUSBMountPoint()

	switch r.Method {
	case http.MethodGet:
		if usbMountPoint == "" {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]interface{}{
				"usb_connected": false,
				"items":         []sdCleanupItem{},
				"total_size":    0,
			})
			return
		}
		items := scanSDCleanupTargets(usbMountPoint)
		var totalSize int64
		for _, item := range items {
			totalSize += item.Size
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]interface{}{
			"usb_connected": true,
			"items":         items,
			"total_size":    totalSize,
		})

	case http.MethodPost:
		if usbMountPoint == "" {
			http.Error(w, "USB device with a camera DCIM directory (e.g. 100CANON, 100OLYMP) not found. Is it connected?", http.StatusNotFound)
			return
		}
		items := scanSDCleanupTargets(usbMountPoint)
		deletedCount := 0
		errorCount := 0
		var freedBytes int64
		for _, item := range items {
			path := filepath.Join(usbMountPoint, item.Name)
			if err := os.RemoveAll(path); err != nil {
				log.Printf("Failed to delete %s from SD card: %v", path, err)
				errorCount++
				continue
			}
			log.Printf("Deleted %s from SD card (%d files, %d bytes)", item.Name, item.Files, item.Size)
			deletedCount++
			freedBytes += item.Size
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]interface{}{
			"message": "SD card cleanup complete",
			"deleted": deletedCount,
			"freed":   freedBytes,
			"errors":  errorCount,
		})

	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

func deletePhotosHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var data struct {
		Directory string   `json:"directory"`
		Files     []string `json:"files"`
	}

	if err := json.NewDecoder(r.Body).Decode(&data); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if data.Directory == "" {
		http.Error(w, "Missing 'directory' in request", http.StatusBadRequest)
		return
	}

	if len(data.Files) == 0 {
		http.Error(w, "No files specified for deletion", http.StatusBadRequest)
		return
	}

	// Security: ensure the target directory stays within the photo base directory.
	targetDir, err := safePhotoPath(data.Directory)
	if err != nil {
		http.Error(w, "Invalid directory", http.StatusBadRequest)
		return
	}
	deletedCount := 0
	notFoundCount := 0
	errorCount := 0

	for _, filename := range data.Files {
		// Security: only photos can be deleted, and only from this folder
		if !validPhotoName(filename) || !isPhotoFile(filename) {
			log.Printf("Skipping invalid filename: %s", filename)
			errorCount++
			continue
		}

		filePath := filepath.Join(targetDir, filename)

		// What is in unedited/ goes with the photo only if it is its original,
		// which takes the photo to tell.
		backupErr := checkFolderBackup(data.Directory, filename, filePath, filepath.Join(targetDir, uneditedDirName, filename))

		if err := os.Remove(filePath); err != nil {
			if os.IsNotExist(err) {
				notFoundCount++
			} else {
				log.Printf("Failed to delete file %s: %v", filePath, err)
				errorCount++
			}
		} else {
			deletedCount++
			log.Printf("Deleted file: %s", filename)

			// Also try to delete thumbnail if it exists
			thumbnailPath := filepath.Join(thumbnailCacheDir, data.Directory, filename)
			if err := os.Remove(thumbnailPath); err != nil && !os.IsNotExist(err) {
				log.Printf("Failed to delete thumbnail %s: %v", thumbnailPath, err)
			}

			// A deleted photo leaves nothing to revert to, so its backup in
			// unedited/ and its edit record go with it.
			if backupErr == nil {
				removeEditArtifacts(data.Directory, filename)
			}
		}
	}

	// Deleting every photo leaves an empty session behind; take the folder
	// with it rather than leave a "(0 / 0)" entry in the selector.
	directoryRemoved := false
	if deletedCount > 0 {
		directoryRemoved = removeSessionIfEmpty(data.Directory)
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"message":           "Delete operation complete",
		"deleted":           deletedCount,
		"not_found":         notFoundCount,
		"errors":            errorCount,
		"directory_removed": directoryRemoved,
	})
}

// removeSessionIfEmpty deletes a session folder, and its thumbnail cache, once
// no photos are left in it. Only bookkeeping may remain: the edit record,
// Finder droppings and empty subfolders. Anything else, above all a copy
// already exported to selected/, keeps the folder, so this never destroys
// work the photo deletion itself would not have.
func removeSessionIfEmpty(directory string) bool {
	if !validDirName(directory) {
		return false
	}
	dir, err := safePhotoPath(directory)
	if err != nil {
		return false
	}
	if photos, err := listPhotoFiles(dir); err != nil || len(photos) > 0 {
		return false
	}
	keep := false
	err = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		name := d.Name()
		if name == editsFileName || name == ".DS_Store" || strings.HasPrefix(name, "._") {
			return nil
		}
		keep = true
		return filepath.SkipAll
	})
	if err != nil || keep {
		return false
	}
	if err := os.RemoveAll(dir); err != nil {
		log.Printf("Failed to remove empty session %s: %v", dir, err)
		return false
	}
	log.Printf("Removed empty session folder: %s", directory)
	if thumbs, err := filepath.Abs(filepath.Join(thumbnailCacheDir, directory)); err == nil {
		os.RemoveAll(thumbs)
	}
	return true
}

// findCameraDirectories returns DCIM subdirectories whose suffix matches a supported brand
// (e.g. 100CANON, 101CANON, 100OLYMP).
func findCameraDirectories(mountPoint string) []string {
	var dirs []string
	dcimPath := filepath.Join(mountPoint, "DCIM")
	files, err := ioutil.ReadDir(dcimPath)
	if err != nil {
		return dirs
	}

	re := regexp.MustCompile(`^[0-9]{3}`)
	for _, file := range files {
		if file.IsDir() && re.MatchString(file.Name()) && detectCameraBrand(file.Name()) != nil {
			dirs = append(dirs, file.Name())
		}
	}
	return dirs
}

func findCameraDirectory(mountPoint string) string {
	dirs := findCameraDirectories(mountPoint)
	if len(dirs) > 0 {
		return dirs[0]
	}
	return ""
}

// findRawForJPG locates the RAW file on the camera card matching the given JPG base name.
// It prefers a DCIM folder whose 3-digit prefix matches the JPG's prefix, and falls back to
// scanning all camera folders.
func findRawForJPG(mountPoint, prefix, originalBaseName string) (rawPath, rawExt string, found bool) {
	cameraDirs := findCameraDirectories(mountPoint)

	check := func(dir string) (string, string, bool) {
		brand := detectCameraBrand(dir)
		if brand == nil {
			return "", "", false
		}
		candidate := filepath.Join(mountPoint, "DCIM", dir, originalBaseName+brand.rawExt)
		if _, err := os.Stat(candidate); err == nil {
			return candidate, brand.rawExt, true
		}
		return "", "", false
	}

	if prefix != "" {
		for _, dir := range cameraDirs {
			if !strings.HasPrefix(dir, prefix) {
				continue
			}
			if path, ext, ok := check(dir); ok {
				return path, ext, true
			}
		}
	}

	for _, dir := range cameraDirs {
		if path, ext, ok := check(dir); ok {
			return path, ext, true
		}
	}

	return "", "", false
}

func findUSBMountPoint() string {
	switch runtime.GOOS {
	case "darwin":
		volumesDir := "/Volumes"
		dirs, err := ioutil.ReadDir(volumesDir)
		if err != nil {
			return ""
		}
		for _, dir := range dirs {
			if dir.IsDir() {
				mountPoint := filepath.Join(volumesDir, dir.Name())
				if findCameraDirectory(mountPoint) != "" {
					return mountPoint
				}
			}
		}
	case "linux":
		mediaDir := filepath.Join("/media", os.Getenv("USER"))
		dirs, err := ioutil.ReadDir(mediaDir)
		if err != nil {
			return ""
		}
		for _, dir := range dirs {
			if dir.IsDir() {
				mountPoint := filepath.Join(mediaDir, dir.Name())
				if findCameraDirectory(mountPoint) != "" {
					return mountPoint
				}
			}
		}
	}
	return ""
}

// thumbnailLocks serializes generation of the same thumbnail. The import
// worker pool, the /api/photos worker pool, and on-demand /thumbnail/ requests
// can all race to generate the same file; without this, concurrent writers
// interleave on the same path and readers can be served a half-written JPEG.
var thumbnailLocks sync.Map

// thumbnailIsCurrent reports whether a cached thumbnail exists and still shows
// the photo as it is. A session's photos only change through the app, which
// drops the thumbnail, but anything may replace one in an opened folder, with an
// older photo as well as a newer, so there the thumbnail carries its photo's
// date and the two have to match.
func thumbnailIsCurrent(directory, photoPath, thumbnailPath string) bool {
	thumb, err := os.Stat(thumbnailPath)
	if err != nil {
		return false
	}
	if !isFolderID(directory) {
		return true
	}
	photo, err := os.Stat(photoPath)
	return err != nil || photo.ModTime().Equal(thumb.ModTime())
}

func generateThumbnail(directory, filename string) error {
	if isVideoFile(filename) {
		return fmt.Errorf("no thumbnail for video clips")
	}
	thumbnailDir := filepath.Join(thumbnailCacheDir, directory)
	thumbnailPath := filepath.Join(thumbnailDir, filename)

	lockAny, _ := thumbnailLocks.LoadOrStore(directory+"/"+filename, &sync.Mutex{})
	lock := lockAny.(*sync.Mutex)
	lock.Lock()
	defer lock.Unlock()

	photoPath, err := safePhotoPath(directory, filename)
	if err != nil {
		return err
	}

	// Check if thumbnail already exists (re-checked under the lock so a
	// goroutine that waited on a concurrent generation returns immediately)
	if thumbnailIsCurrent(directory, photoPath, thumbnailPath) {
		return nil // Already exists
	}

	info, err := os.Stat(photoPath)
	if err != nil {
		return err
	}
	img, err := decodePhoto(photoPath)
	if err != nil {
		return err
	}

	thumb := resize.Thumbnail(uint(thumbnailSize), uint(thumbnailSize), img, resize.Lanczos3)

	if err := os.MkdirAll(thumbnailDir, 0755); err != nil {
		return err
	}

	// Write to a temp file and rename so a concurrent /thumbnail/ request can
	// never observe (and serve) a partially written thumbnail.
	out, err := os.CreateTemp(thumbnailDir, "."+filename+".tmp")
	if err != nil {
		return err
	}
	if err := jpeg.Encode(out, thumb, nil); err != nil {
		out.Close()
		os.Remove(out.Name())
		return err
	}
	if err := out.Close(); err != nil {
		os.Remove(out.Name())
		return err
	}
	if isFolderID(directory) {
		if err := os.Chtimes(out.Name(), info.ModTime(), info.ModTime()); err != nil {
			os.Remove(out.Name())
			return err
		}
	}
	return os.Rename(out.Name(), thumbnailPath)
}

func preGenerateThumbnails(directory string, photos []string) {
	const numWorkers = 20
	var wg sync.WaitGroup
	photoChan := make(chan string, len(photos))

	// Start worker goroutines
	for i := 0; i < numWorkers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for filename := range photoChan {
				if isVideoFile(filename) {
					continue
				}
				if err := generateThumbnail(directory, filename); err != nil {
					log.Printf("Failed to generate thumbnail for %s: %v", filename, err)
				}
			}
		}()
	}

	// Send photos to workers
	for _, photo := range photos {
		photoChan <- photo
	}
	close(photoChan)

	// Wait for all workers to complete
	wg.Wait()
	log.Printf("Completed thumbnail generation for directory: %s (%d photos)", directory, len(photos))
}

func photoMetadataHandler(w http.ResponseWriter, r *http.Request) {
	directory := r.URL.Query().Get("directory")
	photo := r.URL.Query().Get("photo")
	if directory == "" || photo == "" {
		http.Error(w, "Missing 'directory' or 'photo' query parameter", http.StatusBadRequest)
		return
	}
	photoPath, err := safePhotoPath(directory, photo)
	if err != nil {
		http.Error(w, "Invalid photo path", http.StatusBadRequest)
		return
	}

	// Files without EXIF (PNGs, screenshots, stripped JPEGs) are normal —
	// return an empty object so the frontend simply shows nothing.
	meta, err := extractPhotoMetadata(photoPath)
	if err != nil {
		meta = photoMetadata{}
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(meta)
}

func servePhotoHandler(w http.ResponseWriter, r *http.Request) {
	// Paths are {directory}/{filename}, optionally with a subfolder in
	// between — "unedited" for the pristine backup of an edited photo.
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/photos/"), "/")
	if len(parts) < 2 {
		http.Error(w, "Invalid photo path", http.StatusBadRequest)
		return
	}
	filename := parts[len(parts)-1]
	if filename == "" {
		http.Error(w, "Invalid photo path", http.StatusBadRequest)
		return
	}
	photoPath, err := safePhotoPath(parts...)
	if err != nil {
		http.Error(w, "Invalid photo path", http.StatusBadRequest)
		return
	}
	// An opened folder can hold anything beside its photos, and this server is
	// reachable from the network.
	if !isPhotoFile(filename) {
		http.Error(w, "Not a photo", http.StatusNotFound)
		return
	}
	revalidate(w, parts[0], photoPath)

	if isRawFile(filename) {
		jpegData, err := extractEmbeddedJPEG(photoPath)
		if err != nil {
			http.Error(w, "Failed to extract preview from RAW file", http.StatusInternalServerError)
			log.Printf("Error extracting JPEG from RAW %s: %v", photoPath, err)
			return
		}
		w.Header().Set("Content-Type", "image/jpeg")
		w.Write(jpegData)
		return
	}

	http.ServeFile(w, r, photoPath)
}

func serveThumbnailHandler(w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/thumbnail/"), "/")
	if len(parts) < 2 {
		http.Error(w, "Invalid thumbnail path", http.StatusBadRequest)
		return
	}
	directory := parts[0]
	filename := parts[1]

	// Guard against traversal in the directory/filename segments.
	if strings.Contains(directory, "..") || strings.Contains(filename, "..") {
		http.Error(w, "Invalid thumbnail path", http.StatusBadRequest)
		return
	}

	thumbnailDir := filepath.Join(thumbnailCacheDir, directory)
	thumbnailPath := filepath.Join(thumbnailDir, filename)

	photoPath, err := safePhotoPath(directory, filename)
	if err != nil {
		http.Error(w, "Invalid thumbnail path", http.StatusBadRequest)
		return
	}

	// Generate thumbnail on-demand if it doesn't exist
	if !thumbnailIsCurrent(directory, photoPath, thumbnailPath) {
		if err := generateThumbnail(directory, filename); err != nil {
			http.Error(w, "Failed to generate thumbnail", http.StatusInternalServerError)
			log.Printf("Error generating thumbnail for %s/%s: %v", directory, filename, err)
			return
		}
	}

	revalidate(w, directory, thumbnailPath)

	// RAW thumbnails are JPEG bytes stored under the raw filename — set content type explicitly.
	if isRawFile(filename) {
		f, err := os.Open(thumbnailPath)
		if err != nil {
			http.Error(w, "Failed to serve thumbnail", http.StatusInternalServerError)
			return
		}
		defer f.Close()
		stat, err := f.Stat()
		if err != nil {
			http.Error(w, "Failed to stat thumbnail", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "image/jpeg")
		http.ServeContent(w, r, filename+".jpg", stat.ModTime(), f)
		return
	}

	http.ServeFile(w, r, thumbnailPath)
}

func getDCIMPrefix(dir string) string {
	if len(dir) >= 3 {
		prefix := dir[:3]
		if _, err := strconv.Atoi(prefix); err == nil {
			return prefix
		}
	}
	return ""
}

func splitPrefixedFilename(filename string) (prefix string, originalName string) {
	if len(filename) > 4 && filename[3] == '_' {
		p := filename[:3]
		if _, err := strconv.Atoi(p); err == nil {
			return p, filename[4:]
		}
	}
	return "", filename
}
