package main

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// withTestFolder starts an empty photo library and opens a folder outside it
// holding the given files, returning the folder's id and path.
func withTestFolder(t *testing.T, files map[string][]byte) (id, dir string) {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	oldBase, oldThumbs := photoBaseDir, thumbnailCacheDir
	photoBaseDir = filepath.Join(root, "photos")
	thumbnailCacheDir = filepath.Join(photoBaseDir, ".thumbnails")
	t.Cleanup(func() { photoBaseDir, thumbnailCacheDir = oldBase, oldThumbs })
	dir = filepath.Join(root, "calendar")
	for _, d := range []string{thumbnailCacheDir, dir} {
		if err := os.MkdirAll(d, 0755); err != nil {
			t.Fatal(err)
		}
	}
	for name, data := range files {
		if err := os.WriteFile(filepath.Join(dir, name), data, 0644); err != nil {
			t.Fatal(err)
		}
	}
	id, err = openFolder(dir)
	if err != nil {
		t.Fatal(err)
	}
	return id, dir
}

func pngBytes(t *testing.T, c color.Color) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	for i := 0; i < 64; i++ {
		img.Set(i%8, i/8, c)
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func postBody(t *testing.T, h http.HandlerFunc, body interface{}) *httptest.ResponseRecorder {
	t.Helper()
	data, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	h(w, httptest.NewRequest("POST", "/", bytes.NewReader(data)))
	return w
}

func readBytes(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestOpenFolderIsListedAfterTheSessions(t *testing.T) {
	id, dir := withTestFolder(t, map[string][]byte{"a.jpg": nil, "b.JPG": nil, "notes.txt": nil, ".trashed-c.jpg": nil})
	writeTestFile(t, filepath.Join(photoBaseDir, "2026-01-01 Hike"), "100_IMG_0001.JPG")

	if again, err := openFolder(dir + "/"); err != nil || again != id {
		t.Errorf("opening the folder twice = %q, %v, want %q", again, err, id)
	}
	var got []sessionDirectory
	if err := json.Unmarshal(getDirectories(t).Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	want := []sessionDirectory{
		{Name: "2026-01-01 Hike", PhotoCount: 1},
		{Name: id, PhotoCount: 2, Folder: true, Label: "calendar", Path: dir},
	}
	if len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("directories = %+v, want %+v", got, want)
	}

	// A folder on an unplugged drive stays listed, so its marks survive.
	if err := os.Rename(dir, dir+"-away"); err != nil {
		t.Fatal(err)
	}
	if dirs := folderDirectories(); len(dirs) != 1 || !dirs[0].Missing {
		t.Errorf("a folder that is gone is listed as %+v, want it missing", dirs)
	}
}

func TestFoldersWithOneNameAreToldApart(t *testing.T) {
	_, dir := withTestFolder(t, nil)
	other := filepath.Join(filepath.Dir(dir), "2027", "calendar")
	if err := os.MkdirAll(other, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := openFolder(other); err != nil {
		t.Fatal(err)
	}
	dirs := folderDirectories()
	if len(dirs) != 2 || dirs[0].Label == dirs[1].Label {
		t.Errorf("labels are not distinct: %+v", dirs)
	}
}

func TestOpenFolderPaths(t *testing.T) {
	_, dir := withTestFolder(t, map[string][]byte{"a.jpg": nil})
	session := filepath.Join(photoBaseDir, "2026-01-01 Hike")
	writeTestFile(t, session, "100_IMG_0001.JPG")

	// A session is already on the list under its own name.
	if name, err := openFolder(session); err != nil || name != "2026-01-01 Hike" {
		t.Errorf("opening a session = %q, %v, want its name", name, err)
	}
	for _, path := range []string{"", "calendar", photoBaseDir, thumbnailCacheDir, filepath.Join(dir, "a.jpg"), filepath.Join(dir, "nope")} {
		if name, err := openFolder(path); err == nil {
			t.Errorf("openFolder(%q) = %q, want an error", path, name)
		}
	}
	if n := len(readFolders()); n != 1 {
		t.Errorf("%d folders on record, want 1", n)
	}
}

func TestFolderPathsStayOnThePhotos(t *testing.T) {
	id, dir := withTestFolder(t, map[string][]byte{"a.jpg": []byte("photo"), "secret.txt": []byte("secret"), ".hidden.jpg": nil})
	writeTestFile(t, filepath.Join(dir, "private"), "b.jpg")

	for _, elem := range [][]string{{id}, {id, "a.jpg"}, {id, "selected"}, {id, "selected", "a.jpg"}, {id, "unedited", "a.jpg"}, {id, "gifs", "a.gif"}, {id, editsFileName}} {
		got, err := safePhotoPath(elem...)
		if want := filepath.Join(append([]string{dir}, elem[1:]...)...); err != nil || got != want {
			t.Errorf("safePhotoPath(%v) = %q, %v, want %q", elem, got, err, want)
		}
	}
	for _, elem := range [][]string{{id, "private", "b.jpg"}, {id + "/private/b.jpg"}, {id, ".hidden.jpg"}, {id, "../../x"}, {id + "/private"}, {id + "/"}, {"./" + id}, {id + "/", "a.jpg"}, {".folder-000000000000"}, {id, "selected", "raw", "a.CR3"}} {
		if got, err := safePhotoPath(elem...); err == nil && !strings.HasPrefix(got, photoBaseDir) {
			t.Errorf("safePhotoPath(%v) = %q, want an error", elem, got)
		}
	}

	get := func(path string) int {
		w := httptest.NewRecorder()
		servePhotoHandler(w, httptest.NewRequest("GET", path, nil))
		return w.Code
	}
	if code := get("/photos/" + id + "/a.jpg"); code != http.StatusOK {
		t.Errorf("serving a photo returned %d", code)
	}
	for _, path := range []string{"/secret.txt", "/private/b.jpg", "/.hidden.jpg"} {
		if code := get("/photos/" + id + path); code == http.StatusOK {
			t.Errorf("%s was served", path)
		}
	}

	// Nor can a directory that is more than the id, where the handlers join the
	// file name on themselves.
	for _, directory := range []string{id + "/private", id + "/", id + "/selected/../private"} {
		body := map[string]interface{}{"directory": directory, "files": []string{"a.jpg", "b.jpg"}, "selected_files": []string{"a.jpg", "b.jpg"}}
		for name, h := range map[string]http.HandlerFunc{"delete": deletePhotosHandler, "save": saveSelectedPhotosHandler} {
			if w := postBody(t, h, body); w.Code != http.StatusBadRequest {
				t.Errorf("%s in %q returned %d, want 400", name, directory, w.Code)
			}
		}
	}
	readBytes(t, filepath.Join(dir, "private", "b.jpg"))
	readBytes(t, filepath.Join(dir, "a.jpg"))

	// Nor can the delete endpoint take anything but photos.
	postBody(t, deletePhotosHandler, map[string]interface{}{"directory": id, "files": []string{"secret.txt", ".hidden.jpg"}})
	readBytes(t, filepath.Join(dir, "secret.txt"))
	readBytes(t, filepath.Join(dir, ".hidden.jpg"))
}

func TestReviewAndEditInAFolder(t *testing.T) {
	original := pngBytes(t, color.RGBA{60, 60, 60, 255})
	id, dir := withTestFolder(t, map[string][]byte{"jan.png": original, "feb.png": original})

	if _, _, err := applyPhotoEdit(id, "jan.png", photoEdit{Exposure: 1}); err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(readBytes(t, filepath.Join(dir, "jan.png")), original) {
		t.Error("the edit did not reach the photo")
	}
	if !bytes.Equal(readBytes(t, filepath.Join(dir, uneditedDirName, "jan.png")), original) {
		t.Error("the original was not kept")
	}

	save(t, id, `"jan.png"`)
	if countPhotoFiles(filepath.Join(dir, "selected")) != 1 {
		t.Error("the photo was not saved to the folder's selected/")
	}
	if err := generateThumbnail(id, "feb.png"); err != nil {
		t.Errorf("thumbnail: %v", err)
	}
	w := httptest.NewRecorder()
	scenesHandler(w, httptest.NewRequest("GET", "/api/scenes?directory="+id, nil))
	if w.Code != http.StatusOK {
		t.Errorf("scenes returned %d: %s", w.Code, w.Body)
	}
	if err := checkSession(id); err != nil {
		t.Errorf("the MCP tools refuse the folder: %v", err)
	}
	if err := revertPhoto(id, "jan.png"); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(readBytes(t, filepath.Join(dir, "jan.png")), original) {
		t.Error("revert did not restore the original")
	}
}

// A folder of picks may be links into the library. Working on them must leave
// the library's photos alone.
func TestLinkedPhotosAreCopiedBeforeTheyChange(t *testing.T) {
	original := pngBytes(t, color.RGBA{60, 60, 60, 255})
	id, dir := withTestFolder(t, nil)
	session := filepath.Join(photoBaseDir, "2026-01-01 Hike")
	if err := os.MkdirAll(session, 0755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"edit.png", "save.png"} {
		if err := os.WriteFile(filepath.Join(session, name), original, 0644); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join(session, name), filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}

	if _, _, err := applyPhotoEdit(id, "edit.png", photoEdit{Exposure: 1}); err != nil {
		t.Fatal(err)
	}
	save(t, id, `"save.png"`)
	save(t, id, `"save.png"`) // the frontend resends what is saved already

	for _, name := range []string{"edit.png", "save.png"} {
		path := filepath.Join(session, name)
		if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() {
			t.Errorf("%s was moved out of its session", name)
		}
		if !bytes.Equal(readBytes(t, path), original) {
			t.Errorf("%s was changed in its session", name)
		}
	}
	if bytes.Equal(readBytes(t, filepath.Join(dir, "edit.png")), original) {
		t.Error("the folder's copy was not edited")
	}
	if info, err := os.Lstat(filepath.Join(dir, "selected", "save.png")); err != nil || !info.Mode().IsRegular() {
		t.Error("selected/ does not hold the photo itself")
	}
}

// A folder can arrive with a selected/ that has nothing to do with the app.
func TestAFoldersOwnSelectedFilesAreKept(t *testing.T) {
	id, dir := withTestFolder(t, map[string][]byte{"a.png": pngBytes(t, color.Gray{Y: 100})})
	theirs := filepath.Join(dir, "selected", "a.png")
	if err := os.Mkdir(filepath.Dir(theirs), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(theirs, []byte("retouched by hand"), 0644); err != nil {
		t.Fatal(err)
	}

	saveMessage := func() string {
		return postBody(t, saveSelectedPhotosHandler, map[string]interface{}{"directory": id, "selected_files": []string{"a.png"}}).Body.String()
	}
	if got := saveMessage(); !strings.Contains(got, "Saved 0 files") || !strings.Contains(got, "1 left alone") {
		t.Errorf("save said %s, want the skipped photo mentioned", got)
	}
	listed := func() string {
		w := httptest.NewRecorder()
		getSelectedPhotosHandler(w, httptest.NewRequest("GET", "/?directory="+id, nil))
		return strings.TrimSpace(w.Body.String())
	}
	if got := listed(); got != "[]" {
		t.Errorf("saved photos = %s, though selected/ has a different picture", got)
	}
	if _, _, err := applyPhotoEdit(id, "a.png", photoEdit{Exposure: 1}); err != nil {
		t.Fatal(err)
	}
	if err := revertPhoto(id, "a.png"); err != nil {
		t.Fatal(err)
	}
	if got := string(readBytes(t, theirs)); got != "retouched by hand" {
		t.Error("the file already in selected/ was overwritten")
	}

	// A plain copy of the photo is as good as saved.
	if err := os.WriteFile(theirs, readBytes(t, filepath.Join(dir, "a.png")), 0644); err != nil {
		t.Fatal(err)
	}
	if got := saveMessage(); !strings.Contains(got, "Saved 1 files") || strings.Contains(got, "left alone") {
		t.Errorf("save said %s, want it counted as saved", got)
	}
	if got := listed(); got != `["a.png"]` {
		t.Errorf("saved photos = %s, want the identical copy listed", got)
	}

	// Until an edit the copy does not get, and again once that is undone.
	if _, _, err := applyPhotoEdit(id, "a.png", photoEdit{Exposure: 1}); err != nil {
		t.Fatal(err)
	}
	if got := listed(); got != "[]" {
		t.Errorf("saved photos = %s, though the copy lacks the edit", got)
	}
	if err := revertPhoto(id, "a.png"); err != nil {
		t.Fatal(err)
	}
	if got := listed(); got != `["a.png"]` {
		t.Errorf("saved photos = %s after reverting, want the copy listed again", got)
	}
}

// Nor is an unedited/ the folder came with the app's backup of anything.
func TestAFoldersOwnUneditedFilesAreKept(t *testing.T) {
	retouched, camera := pngBytes(t, color.White), pngBytes(t, color.Black)
	id, dir := withTestFolder(t, map[string][]byte{"a.png": retouched})
	photo, theirs := filepath.Join(dir, "a.png"), filepath.Join(dir, uneditedDirName, "a.png")
	if err := os.Mkdir(filepath.Dir(theirs), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(theirs, camera, 0644); err != nil {
		t.Fatal(err)
	}
	unchanged := func(when string) {
		t.Helper()
		if !bytes.Equal(readBytes(t, photo), retouched) || !bytes.Equal(readBytes(t, theirs), camera) {
			t.Fatalf("%s changed the user's files", when)
		}
	}

	w := httptest.NewRecorder()
	editsHandler(w, httptest.NewRequest("GET", "/?directory="+id, nil))
	if got := strings.TrimSpace(w.Body.String()); got != "{}" {
		t.Errorf("edits = %s, want none", got)
	}
	if data, err := readOriginal(id, "a.png"); err != nil || !bytes.Equal(data, retouched) {
		t.Errorf("the original was read from the user's unedited/ (%v)", err)
	}
	if _, _, err := applyPhotoEdit(id, "a.png", photoEdit{Exposure: 1}); err == nil {
		t.Error("the edit went ahead with nowhere to keep the original")
	}
	unchanged("an edit")
	if _, _, err := applyPhotoEdit(id, "a.png", photoEdit{}); err != nil {
		t.Error(err)
	}
	if err := revertPhoto(id, "a.png"); err != nil {
		t.Error(err)
	}
	unchanged("a revert")
	postBody(t, deletePhotosHandler, map[string]interface{}{"directory": id, "files": []string{"a.png"}})
	if !bytes.Equal(readBytes(t, theirs), camera) {
		t.Error("deleting the photo took the user's unedited/ file with it")
	}
}

func TestAPhotoReplacedSinceItsEditIsKept(t *testing.T) {
	id, dir := withTestFolder(t, map[string][]byte{"a.png": pngBytes(t, color.RGBA{60, 60, 60, 255})})
	library := filepath.Join(photoBaseDir, "a.png")
	replacement := pngBytes(t, color.White)
	if err := os.WriteFile(library, replacement, 0644); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 2; i++ { // editing again is not a replacement
		if _, _, err := applyPhotoEdit(id, "a.png", photoEdit{Exposure: float64(i) / 2}); err != nil {
			t.Fatal(err)
		}
	}

	photo := filepath.Join(dir, "a.png")
	if err := os.Remove(photo); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(library, photo); err != nil {
		t.Fatal(err)
	}
	if _, _, err := applyPhotoEdit(id, "a.png", photoEdit{Exposure: 1}); err == nil {
		t.Error("the edit rendered the old original over the new photo")
	}
	if err := revertPhoto(id, "a.png"); err == nil {
		t.Error("the revert put the old original over the new photo")
	}
	if !bytes.Equal(readBytes(t, library), replacement) || !bytes.Equal(readBytes(t, photo), replacement) {
		t.Fatal("the new photo was changed")
	}

	// Deleting the new photo is no reason to delete the old one's original.
	original := filepath.Join(dir, uneditedDirName, "a.png")
	postBody(t, deletePhotosHandler, map[string]interface{}{"directory": id, "files": []string{"a.png"}})
	readBytes(t, original)
	if err := os.Symlink(library, photo); err != nil {
		t.Fatal(err)
	}

	// Moving the old original away, as the message says, clears the way.
	if err := os.Rename(original, filepath.Join(dir, "old.png")); err != nil {
		t.Fatal(err)
	}
	if n := len(readEdits(id)); n != 0 {
		t.Errorf("%d photos still count as edited, want 0", n)
	}
	if _, _, err := applyPhotoEdit(id, "a.png", photoEdit{Exposure: -1}); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(readBytes(t, library), replacement) {
		t.Error("the edit was written through the link into the library")
	}
	if !bytes.Equal(readBytes(t, original), replacement) {
		t.Error("the new photo was not kept as the original")
	}

	// Its own original does go with it.
	postBody(t, deletePhotosHandler, map[string]interface{}{"directory": id, "files": []string{"a.png"}})
	if _, err := os.Stat(original); !os.IsNotExist(err) {
		t.Error("deleting an edited photo left its original behind")
	}
}

// Opening a folder that contains the library, such as ~/Pictures, puts the
// library's photos under it without making them its own.
func TestLinksFurtherDownInTheFolderAreCopiedToo(t *testing.T) {
	original := pngBytes(t, color.RGBA{60, 60, 60, 255})
	_, dir := withTestFolder(t, nil)
	id, err := openFolder(filepath.Dir(dir))
	if err != nil {
		t.Fatal(err)
	}
	dir = filepath.Dir(dir)
	session := filepath.Join(photoBaseDir, "2026-01-01 Hike")
	if err := os.MkdirAll(session, 0755); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{filepath.Join(session, "edit.png"), filepath.Join(session, "save.png"), filepath.Join(dir, "beside.png")} {
		if err := os.WriteFile(path, original, 0644); err != nil {
			t.Fatal(err)
		}
	}
	links := map[string]string{
		"edit.png": filepath.Join(session, "edit.png"),
		"save.png": filepath.Join(session, "save.png"),
		"link.png": filepath.Join(dir, "beside.png"),
	}
	for name, target := range links {
		if err := os.Symlink(target, filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}

	save(t, id, `"save.png"`)
	for _, name := range []string{"edit.png", "link.png", "save.png"} { // the last is saved already
		if _, _, err := applyPhotoEdit(id, name, photoEdit{Exposure: 1}); err != nil {
			t.Fatal(err)
		}
	}
	for name, target := range links {
		if info, err := os.Lstat(target); err != nil || !info.Mode().IsRegular() || !bytes.Equal(readBytes(t, target), original) {
			t.Errorf("working on %s changed the photo it links to", name)
		}
	}
	assertMoved(t, filepath.Join(dir, "save.png"), filepath.Join(dir, "selected", "save.png"), string(readBytes(t, filepath.Join(dir, "save.png"))))
}

func TestFoldersStayOutOfImporting(t *testing.T) {
	id, dir := withTestFolder(t, map[string][]byte{"100_IMG_0001.JPG": []byte("x"), "100_IMG_0001.CR3": []byte("raw"), "100_IMG_0002.JPG": nil})

	if len(buildImportedFilesSet()) != 0 {
		t.Error("a folder's photos count as imported, so the card's copies could be deleted")
	}
	w := postBody(t, renameDirectoryHandler, map[string]string{"directory": id, "new_name": "x"})
	if w.Code != http.StatusBadRequest {
		t.Errorf("rename returned %d, want 400", w.Code)
	}

	// Raw files come from beside the photo, with no card needed.
	save(t, id, `"100_IMG_0001.JPG","100_IMG_0002.JPG"`)
	status := func() (got struct {
		Missing int `json:"missing_count"`
	}) {
		w := httptest.NewRecorder()
		exportStatusHandler(w, httptest.NewRequest("GET", "/?directory="+id, nil))
		json.Unmarshal(w.Body.Bytes(), &got)
		return got
	}
	if got := status(); got.Missing != 1 {
		t.Errorf("%d raws missing, want the 1 beside its photo", got.Missing)
	}
	if w := postBody(t, exportRawFilesHandler, map[string]string{"directory": id}); w.Code != http.StatusOK {
		t.Fatalf("export returned %d: %s", w.Code, w.Body)
	}
	assertMoved(t, filepath.Join(dir, "100_IMG_0001.CR3"), filepath.Join(dir, "selected", "raw", "100_IMG_0001.CR3"), "raw")
	if got := status(); got.Missing != 0 {
		t.Errorf("%d raws missing after the export, want 0", got.Missing)
	}

	// Emptying the folder keeps it: it is the user's, not a session.
	postBody(t, deletePhotosHandler, map[string]interface{}{"directory": id, "files": []string{"100_IMG_0001.JPG", "100_IMG_0002.JPG"}})
	os.RemoveAll(filepath.Join(dir, "selected"))
	if removeSessionIfEmpty(id) {
		t.Error("an emptied folder was removed")
	}
}

func TestThumbnailFollowsAPhotoRewrittenElsewhere(t *testing.T) {
	id, dir := withTestFolder(t, map[string][]byte{"a.png": pngBytes(t, color.Black)})
	if err := generateThumbnail(id, "a.png"); err != nil {
		t.Fatal(err)
	}
	thumb := filepath.Join(thumbnailCacheDir, id, "a.png")
	before := readBytes(t, thumb)
	photo := filepath.Join(dir, "a.png")
	get := func(etag string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/thumbnail/"+id+"/a.png", nil)
		r.Header.Set("If-None-Match", etag)
		w := httptest.NewRecorder()
		serveThumbnailHandler(w, r)
		return w
	}
	// A file manager keeps the date of what it copies, so the replacement can
	// be the older file.
	etag := ""
	for _, age := range []time.Duration{-time.Minute, time.Hour} {
		c := color.White
		if age > 0 {
			c = color.Gray16{0x7fff}
		}
		if err := os.WriteFile(photo, pngBytes(t, c), 0644); err != nil {
			t.Fatal(err)
		}
		date := time.Now().Add(-age)
		if err := os.Chtimes(photo, date, date); err != nil {
			t.Fatal(err)
		}
		w := get(etag)
		if w.Code != http.StatusOK || bytes.Equal(w.Body.Bytes(), before) {
			t.Errorf("the old thumbnail was served (%d)", w.Code)
		}
		before, etag = w.Body.Bytes(), w.Header().Get("ETag")
		if w.Header().Get("Cache-Control") != "no-cache" {
			t.Error("the browser may keep showing its own copy")
		}
	}
	if w := get(etag); w.Code != http.StatusNotModified {
		t.Errorf("an unchanged thumbnail returned %d, want 304", w.Code)
	}
}

// In a folder an unrecorded backup is taken for the user's own file, so an edit
// that fails must not leave one.
func TestAFailedEditLeavesTheFolderAsItWas(t *testing.T) {
	good := pngBytes(t, color.RGBA{60, 60, 60, 255})
	id, dir := withTestFolder(t, map[string][]byte{"broken.png": good[:len(good)/2], "good.png": good})
	noBackups := func() {
		t.Helper()
		if _, err := os.Stat(filepath.Join(dir, uneditedDirName)); !os.IsNotExist(err) {
			t.Error("a backup was left behind")
		}
	}

	if _, _, err := applyPhotoEdit(id, "broken.png", photoEdit{Exposure: 1}); err == nil {
		t.Fatal("a broken photo was edited")
	}
	noBackups()

	// A folder where the record should go stops it from being written.
	record := filepath.Join(dir, editsFileName)
	if err := os.MkdirAll(filepath.Join(record, "x"), 0755); err != nil {
		t.Fatal(err)
	}
	if _, _, err := applyPhotoEdit(id, "good.png", photoEdit{Exposure: 1}); err == nil {
		t.Error("the edit was reported saved without its record")
	}
	noBackups()
	if !bytes.Equal(readBytes(t, filepath.Join(dir, "good.png")), good) {
		t.Error("the photo was rewritten with no way back")
	}
	if err := os.RemoveAll(record); err != nil {
		t.Fatal(err)
	}
	if _, _, err := applyPhotoEdit(id, "good.png", photoEdit{Exposure: 1}); err != nil {
		t.Errorf("the edit still fails once the record can be written: %v", err)
	}
}

func TestCloseFolderLeavesItsPhotos(t *testing.T) {
	id, dir := withTestFolder(t, map[string][]byte{"a.png": pngBytes(t, color.Black)})
	if err := generateThumbnail(id, "a.png"); err != nil {
		t.Fatal(err)
	}
	if w := postBody(t, closeFolderHandler, map[string]string{"directory": id}); w.Code != http.StatusOK {
		t.Fatalf("close returned %d: %s", w.Code, w.Body)
	}
	readBytes(t, filepath.Join(dir, "a.png"))
	if _, err := os.Stat(filepath.Join(thumbnailCacheDir, id)); !os.IsNotExist(err) {
		t.Error("the thumbnails were left behind")
	}
	if _, err := safePhotoPath(id, "a.png"); err == nil {
		t.Error("a closed folder can still be read")
	}
	for _, name := range []string{"2026-01-01 Hike", "", ".folder-../../x"} {
		if w := postBody(t, closeFolderHandler, map[string]string{"directory": name}); w.Code != http.StatusBadRequest {
			t.Errorf("closing %q returned %d, want 400", name, w.Code)
		}
	}
}

func TestBrowseFolders(t *testing.T) {
	_, dir := withTestFolder(t, map[string][]byte{"a.jpg": nil})
	for _, name := range []string{"march", "April", ".cache"} {
		if err := os.Mkdir(filepath.Join(dir, name), 0755); err != nil {
			t.Fatal(err)
		}
	}
	w := httptest.NewRecorder()
	browseFoldersHandler(w, httptest.NewRequest("GET", "/?path="+url.QueryEscape(dir), nil))
	var got struct {
		Path, Parent string
		Folders      []struct{ Name, Path string }
		PhotoCount   int `json:"photo_count"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Path != dir || got.Parent != filepath.Dir(dir) || got.PhotoCount != 1 ||
		len(got.Folders) != 2 || got.Folders[0].Name != "April" || got.Folders[1].Path != filepath.Join(dir, "march") {
		t.Errorf("listing = %+v", got)
	}
}

func TestFolderEndpointsAreLocalOnly(t *testing.T) {
	tests := []struct {
		name, remote, host, origin string
		want                       int
	}{
		{"this machine", "127.0.0.1:5000", "localhost:5001", "", http.StatusOK},
		{"the dev server's page", "127.0.0.1:5000", "localhost:5001", "http://localhost:3000", http.StatusOK},
		{"IPv6", "[::1]:5000", "[::1]:5001", "", http.StatusOK},
		{"the LAN", "192.168.1.20:5000", "192.168.1.10:5001", "", http.StatusForbidden},
		{"another site's page", "127.0.0.1:5000", "localhost:5001", "https://evil.example", http.StatusForbidden},
		{"DNS rebinding", "127.0.0.1:5000", "evil.example:5001", "", http.StatusForbidden},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			r := httptest.NewRequest("GET", "/api/browse-folders", nil)
			r.RemoteAddr, r.Host = tt.remote, tt.host
			if tt.origin != "" {
				r.Header.Set("Origin", tt.origin)
			}
			w := httptest.NewRecorder()
			localOnly(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })(w, r)
			if w.Code != tt.want {
				t.Errorf("got %d, want %d", w.Code, tt.want)
			}
			if got := w.Header().Get("Access-Control-Allow-Origin"); tt.want == http.StatusOK && got != tt.origin {
				t.Errorf("allowed origin %q, want %q", got, tt.origin)
			}
		})
	}
}

// A FAT or exFAT drive takes the move but not the link it should leave.
func TestADriveWithoutLinksSaysWhy(t *testing.T) {
	photo := pngBytes(t, color.Black)
	id, dir := withTestFolder(t, map[string][]byte{"a.png": photo, "b.jpg": []byte("jpeg"), "b.CR3": []byte("raw")})
	save(t, id, `"b.jpg"`)
	symlink = func(string, string) error { return os.ErrPermission }
	defer func() { symlink = os.Symlink }()

	why := errNoLink.Error()
	w := postBody(t, saveSelectedPhotosHandler, map[string]interface{}{"directory": id, "selected_files": []string{"a.png"}})
	if w.Code != 500 || !strings.Contains(w.Body.String(), why) {
		t.Errorf("save: %d %s, want the reason", w.Code, w.Body)
	}
	w = postBody(t, exportRawFilesHandler, map[string]interface{}{"directory": id})
	if w.Code != 500 || !strings.Contains(w.Body.String(), why) {
		t.Errorf("export: %d %s, want the reason", w.Code, w.Body)
	}
	w = postBody(t, exportRawSingleFileHandler, map[string]interface{}{"directory": id, "filename": "b.jpg"})
	if w.Code != 500 || !strings.Contains(w.Body.String(), why) {
		t.Errorf("single export: %d %s, want the reason", w.Code, w.Body)
	}
	if !bytes.Equal(readBytes(t, filepath.Join(dir, "a.png")), photo) || string(readBytes(t, filepath.Join(dir, "b.CR3"))) != "raw" {
		t.Error("a file was not put back where it was")
	}
	for _, left := range []string{"selected/a.png", "selected/raw/b.CR3"} {
		if _, err := os.Stat(filepath.Join(dir, left)); !os.IsNotExist(err) {
			t.Errorf("%s was left behind", left)
		}
	}
}
