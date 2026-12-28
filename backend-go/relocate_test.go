package main

import (
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

func mustRead(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// assertMoved checks that the bytes live at dst and src is a relative link to it.
func assertMoved(t *testing.T, src, dst, contents string) {
	t.Helper()
	if info, err := os.Lstat(dst); err != nil || !info.Mode().IsRegular() {
		t.Fatalf("%s is not a regular file (%v)", dst, err)
	}
	link, err := os.Readlink(src)
	if err != nil {
		t.Fatalf("%s is not a symlink: %v", src, err)
	}
	if filepath.IsAbs(link) {
		t.Errorf("link %q is absolute, so renaming the session would break it", link)
	}
	if mustRead(t, src) != contents {
		t.Errorf("reading through %s gives the wrong contents", src)
	}
}

func save(t *testing.T, directory, files string) int {
	t.Helper()
	return postJSON(t, saveSelectedPhotosHandler, "/api/save",
		`{"directory":"`+directory+`","selected_files":[`+files+`]}`).Code
}

func TestSaveMovesAndLinks(t *testing.T) {
	directory := withTestSession(t, "a.jpg", []byte("photo"))
	dir := filepath.Join(photoBaseDir, directory)
	src, dst := filepath.Join(dir, "a.jpg"), filepath.Join(dir, "selected", "a.jpg")

	// The frontend resends saved photos, so the second save must not harm them.
	for i := 0; i < 2; i++ {
		if code := save(t, directory, `"a.jpg"`); code != http.StatusOK {
			t.Fatalf("save %d returned %d", i, code)
		}
		assertMoved(t, src, dst, "photo")
	}
	if n := countPhotoFiles(dir); n != 1 {
		t.Errorf("session lists %d photos, want 1", n)
	}

	renamed := dir + " renamed"
	if err := os.Rename(dir, renamed); err != nil {
		t.Fatal(err)
	}
	if got := mustRead(t, filepath.Join(renamed, "a.jpg")); got != "photo" {
		t.Errorf("after a rename the link reads %q", got)
	}
}

func TestSaveCollapsesAnOlderCopy(t *testing.T) {
	directory := withTestSession(t, "a.jpg", []byte("photo"))
	dir := filepath.Join(photoBaseDir, directory)
	writeTestFile(t, filepath.Join(dir, "selected"), "a.jpg")
	save(t, directory, `"a.jpg"`)
	assertMoved(t, filepath.Join(dir, "a.jpg"), filepath.Join(dir, "selected", "a.jpg"), "photo")
}

func TestSaveReportsFailures(t *testing.T) {
	directory := withTestSession(t, "a.jpg", []byte("photo"))
	dir := filepath.Join(photoBaseDir, directory)
	if code := save(t, directory, `"missing.jpg"`); code != http.StatusInternalServerError {
		t.Errorf("saving a missing photo returned %d", code)
	}
	// Deleted from the session but kept in selected/: already saved.
	save(t, directory, `"a.jpg"`)
	postDeletePhotos(t, directory, "a.jpg")
	if code := save(t, directory, `"a.jpg"`); code != http.StatusOK {
		t.Errorf("resending a kept export returned %d", code)
	}
	if got := mustRead(t, filepath.Join(dir, "selected", "a.jpg")); got != "photo" {
		t.Errorf("export now reads %q", got)
	}
}

func TestEditingASavedPhotoKeepsTheLink(t *testing.T) {
	original := gradientPNG(t, 60, 40)
	directory := withTestSession(t, "shot.png", original)
	dir := filepath.Join(photoBaseDir, directory)
	src, dst := filepath.Join(dir, "shot.png"), filepath.Join(dir, "selected", "shot.png")
	save(t, directory, `"shot.png"`)

	w := postJSON(t, editPhotoHandler, "/api/edit-photo",
		`{"directory":"`+directory+`","photo":"shot.png","crop":{"x":0,"y":0,"w":0.5,"h":1}}`)
	if w.Code != http.StatusOK {
		t.Fatalf("edit returned %d: %s", w.Code, w.Body.String())
	}
	edited := mustRead(t, dst)
	if img := decodeBytes(t, []byte(edited)); img.Bounds().Dx() != 30 {
		t.Errorf("saved photo is %d wide, want 30", img.Bounds().Dx())
	}
	assertMoved(t, src, dst, edited)
	if mustRead(t, filepath.Join(dir, uneditedDirName, "shot.png")) != string(original) {
		t.Error("the backup is not the original")
	}

	if err := revertPhoto(directory, "shot.png"); err != nil {
		t.Fatal(err)
	}
	assertMoved(t, src, dst, string(original))
}

func TestDanglingLinks(t *testing.T) {
	directory := withTestSession(t, "a.jpg", []byte("photo"))
	dir := filepath.Join(photoBaseDir, directory)
	src, dst := filepath.Join(dir, "a.jpg"), filepath.Join(dir, "selected", "a.jpg")
	save(t, directory, `"a.jpg"`)
	if !buildImportedFilesSet()["a.jpg"] {
		t.Error("a linked photo should count as imported")
	}
	if err := os.Remove(dst); err != nil {
		t.Fatal(err)
	}
	if n := countPhotoFiles(dir); n != 0 {
		t.Errorf("session lists %d photos, want the dangling link skipped", n)
	}
	if buildImportedFilesSet()["a.jpg"] {
		t.Error("a dangling link counts as imported, so the card's copy could be deleted")
	}

	// Importing it again must not write through the link into selected/.
	card := filepath.Join(t.TempDir(), "a.jpg")
	if err := os.WriteFile(card, []byte("again"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := copyFile(card, src); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Lstat(src); err != nil || !info.Mode().IsRegular() {
		t.Error("the re-import is not a file in the session folder")
	}
	if _, err := os.Stat(dst); !os.IsNotExist(err) {
		t.Error("the re-import landed in selected/")
	}
}

func TestExportRaw(t *testing.T) {
	directory := withTestSession(t, "100_IMG_0001.CR3", []byte("imported"))
	dir := filepath.Join(photoBaseDir, directory)
	rawDir := filepath.Join(dir, "selected", "raw")
	if err := os.MkdirAll(rawDir, 0755); err != nil {
		t.Fatal(err)
	}
	card := t.TempDir()
	writeTestFile(t, filepath.Join(card, "DCIM", "100CANON"), "IMG_0001.CR3")
	writeTestFile(t, filepath.Join(card, "DCIM", "100CANON"), "IMG_0002.CR3")

	// Saved first, so the raw is already a link when it is exported.
	save(t, directory, `"100_IMG_0001.CR3"`)
	if found, err := exportRaw(directory, dir, rawDir, "100_IMG_0001", card); !found || err != nil {
		t.Fatalf("exportRaw = %v, %v", found, err)
	}
	moved := filepath.Join(rawDir, "100_IMG_0001.CR3")
	assertMoved(t, filepath.Join(dir, "100_IMG_0001.CR3"), moved, "imported")
	assertMoved(t, filepath.Join(dir, "selected", "100_IMG_0001.CR3"), moved, "imported")

	if found, err := exportRaw(directory, dir, rawDir, "100_IMG_0002", card); !found || err != nil {
		t.Fatalf("exportRaw from the card = %v, %v", found, err)
	}
	if info, err := os.Lstat(filepath.Join(card, "DCIM", "100CANON", "IMG_0002.CR3")); err != nil || !info.Mode().IsRegular() {
		t.Error("the card's raw file was touched")
	}
	if found, _ := exportRaw(directory, dir, rawDir, "100_IMG_0003", card); found {
		t.Error("found a raw file that does not exist")
	}
}
