package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
)

// Opened folders: any folder on this machine can be reviewed and edited where
// it is, without having been imported. Opening one records its path under an
// id, and the id then goes wherever a session name would, so every handler that
// takes a directory works on it unchanged: safePhotoPath() is where the id
// turns back into a path.
//
// They are kept apart from everything to do with importing. An id starts with a
// dot, which validDirName() refuses, so an opened folder can never be renamed,
// removed once empty or imported into, and since it is not under photoBaseDir
// its photos never count as imported from a card.

const foldersFileName = ".folders.json"

var (
	folderIDPattern = regexp.MustCompile(`^\.folder-[0-9a-f]{12}$`)
	// foldersMu serializes the read-modify-write of the record. Reading goes
	// back to the file every time, so an MCP server started over stdio sees a
	// folder opened in the web UI.
	foldersMu sync.Mutex
	// startFolder is the id of the folder given with -folder, which the web UI
	// opens on instead of the newest session.
	startFolder string
)

// openedFolder is one entry of the record in photoBaseDir.
type openedFolder struct {
	ID   string `json:"id"`
	Path string `json:"path"`
}

func isFolderID(name string) bool {
	return folderIDPattern.MatchString(name)
}

// validSession reports whether name can stand for a set of photos to review: a
// session under photoBaseDir or an opened folder.
func validSession(name string) bool {
	return validDirName(name) || isFolderID(name)
}

// folderID is derived from the path, so a folder closed and opened again keeps
// its id.
func folderID(path string) string {
	sum := sha256.Sum256([]byte(path))
	return ".folder-" + hex.EncodeToString(sum[:])[:12]
}

func readFolders() []openedFolder {
	data, err := os.ReadFile(filepath.Join(photoBaseDir, foldersFileName))
	if err != nil {
		return nil
	}
	var folders []openedFolder
	if err := json.Unmarshal(data, &folders); err != nil {
		log.Printf("Ignoring unreadable folder record: %v", err)
		return nil
	}
	return folders
}

func writeFolders(folders []openedFolder) error {
	data, err := json.MarshalIndent(folders, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(photoBaseDir, foldersFileName), data)
}

// folderPath resolves a path whose first element is an opened folder's id.
// isFolder is false when it is not one, and the path belongs to a session. Only
// the folder itself and the subfolders the app makes in it are in reach: the
// folder may sit anywhere, with anything beside the photos.
func folderPath(elem ...string) (path string, isFolder bool, err error) {
	parts := strings.Split(filepath.ToSlash(filepath.Join(elem...)), "/")
	if !isFolderID(parts[0]) {
		return "", false, nil
	}
	// Handlers join file names onto a resolved directory themselves, and check
	// the directory they were given with isFolderID(), so it has to be the id
	// and nothing more: not a subfolder, nor another spelling of the id.
	if elem[0] != parts[0] {
		return "", true, fmt.Errorf("not an opened folder")
	}
	root := ""
	for _, f := range readFolders() {
		if f.ID == parts[0] {
			root = f.Path
		}
	}
	if root == "" {
		return "", true, fmt.Errorf("folder is not open")
	}

	rest := parts[1:]
	if len(rest) > 2 {
		return "", true, fmt.Errorf("path is not one of the folder's photos")
	}
	if len(rest) == 2 {
		switch rest[0] {
		case "selected", uneditedDirName, gifFolder:
		default:
			return "", true, fmt.Errorf("path is not one of the folder's photos")
		}
	}
	if len(rest) > 0 {
		if name := rest[len(rest)-1]; strings.HasPrefix(name, ".") && name != editsFileName {
			return "", true, fmt.Errorf("path is not one of the folder's photos")
		}
	}
	return filepath.Join(append([]string{root}, rest...)...), true, nil
}

// openFolder records a folder and returns the name to use for it as a
// directory. A session's own folder needs no record: its name is returned.
func openFolder(path string) (string, error) {
	path, err := resolveFolder(path)
	if err != nil {
		return "", err
	}

	if base, err := filepath.EvalSymlinks(photoBaseDir); err == nil {
		if rel, err := filepath.Rel(base, path); err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
			if rel == "." {
				return "", fmt.Errorf("that is the photo library itself; its sessions are already listed")
			}
			if strings.HasPrefix(rel, ".") {
				return "", fmt.Errorf("that folder belongs to Camera Rip")
			}
			if validDirName(rel) {
				return rel, nil
			}
		}
	}

	id := folderID(path)
	foldersMu.Lock()
	defer foldersMu.Unlock()
	folders := readFolders()
	for _, f := range folders {
		if f.ID == id {
			return id, nil
		}
	}
	if err := writeFolders(append(folders, openedFolder{ID: id, Path: path})); err != nil {
		return "", fmt.Errorf("could not remember the folder: %v", err)
	}
	log.Printf("Opened folder %s as %s", path, id)
	return id, nil
}

// closeFolder forgets a folder and drops its thumbnails. The folder and
// everything in it stay as they are.
func closeFolder(id string) error {
	foldersMu.Lock()
	defer foldersMu.Unlock()
	kept := []openedFolder{}
	for _, f := range readFolders() {
		if f.ID != id {
			kept = append(kept, f)
		}
	}
	if err := writeFolders(kept); err != nil {
		return err
	}
	return os.RemoveAll(filepath.Join(thumbnailCacheDir, id))
}

// resolveFolder turns what the user typed into the real path of a folder that
// can be read. A leading ~ is the home folder.
func resolveFolder(path string) (string, error) {
	path = strings.TrimSpace(path)
	if path == "~" || strings.HasPrefix(path, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		path = filepath.Join(home, path[1:])
	}
	if !filepath.IsAbs(path) {
		return "", fmt.Errorf("give the folder's full path, starting with / or ~")
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		if os.IsNotExist(err) {
			return "", fmt.Errorf("there is no folder at %s", path)
		}
		return "", fmt.Errorf("cannot open %s: %v", path, err)
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", fmt.Errorf("cannot open %s: %v", path, err)
	}
	if !info.IsDir() {
		return "", fmt.Errorf("%s is a file, not a folder", path)
	}
	dir, err := os.Open(resolved)
	if err != nil {
		return "", fmt.Errorf("cannot read %s: %v", path, err)
	}
	dir.Close()
	return resolved, nil
}

// folderDirectories lists the opened folders the way sessions are listed, by
// label. A folder that is gone, say on a drive that is not plugged in, stays
// listed as missing rather than losing the marks made in it.
func folderDirectories() []sessionDirectory {
	folders := readFolders()
	sameName := map[string]int{}
	for _, f := range folders {
		sameName[filepath.Base(f.Path)]++
	}
	dirs := []sessionDirectory{}
	for _, f := range folders {
		label := filepath.Base(f.Path)
		if sameName[label] > 1 {
			label = filepath.Join(filepath.Base(filepath.Dir(f.Path)), label)
		}
		info, err := os.Stat(f.Path)
		dirs = append(dirs, sessionDirectory{
			Name:          f.ID,
			PhotoCount:    countPhotoFiles(f.Path),
			SelectedCount: countPhotoFiles(filepath.Join(f.Path, "selected")),
			Folder:        true,
			Label:         label,
			Path:          f.Path,
			Missing:       err != nil || !info.IsDir(),
		})
	}
	sort.Slice(dirs, func(i, j int) bool {
		if dirs[i].Label != dirs[j].Label {
			return dirs[i].Label < dirs[j].Label
		}
		return dirs[i].Path < dirs[j].Path
	})
	return dirs
}

// ownPhoto makes sure a photo about to be moved or rewritten in an opened
// folder is the folder's own. One that is a symlink to a file elsewhere, such
// as a session's keeper linked into a folder of picks, is replaced by a copy
// first, so working in the folder never changes the photo it was linked from.
func ownPhoto(directory, path string) error {
	if !isFolderID(directory) {
		return nil
	}
	if info, err := os.Lstat(path); err != nil || info.Mode()&os.ModeSymlink == 0 {
		return err
	}
	target, err := filepath.EvalSymlinks(path)
	if err != nil {
		return err
	}
	dir, err := filepath.EvalSymlinks(filepath.Dir(path))
	if err != nil {
		return err
	}
	// Only the links the app leaves behind lead to the photo itself: the file of
	// the same name in selected/, or in selected/raw/. Any other target is some
	// other photo, even one further down inside this folder.
	for _, saved := range []string{filepath.Join(dir, "selected"), filepath.Join(dir, "selected", "raw")} {
		if saved, err := filepath.EvalSymlinks(saved); err == nil && target == filepath.Join(saved, filepath.Base(path)) {
			return nil
		}
	}

	tmp, err := os.CreateTemp(dir, ".own.tmp")
	if err != nil {
		return err
	}
	tmp.Close()
	if err := copyFile(target, tmp.Name()); err != nil {
		os.Remove(tmp.Name())
		return err
	}
	if err := os.Chmod(tmp.Name(), 0644); err != nil {
		os.Remove(tmp.Name())
		return err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		os.Remove(tmp.Name())
		return err
	}
	return nil
}

// keepsOwnSelected reports whether an opened folder already had a file of its own
// where a photo is about to be saved. In a session that can only be an older
// copy of the photo, which saving replaces; a folder may have come with a
// selected/ of the user's making, and nothing in it is the app's to overwrite.
func keepsOwnSelected(directory, photo, selected string) bool {
	if !isFolderID(directory) {
		return false
	}
	there, err := os.Stat(selected)
	if err != nil {
		return false
	}
	here, err := os.Stat(photo)
	return err == nil && !os.SameFile(here, there)
}

// sameContents reports whether two files hold the same bytes. It reads them a
// piece at a time, since either may be a long video.
func sameContents(a, b string) bool {
	fileA, err := os.Open(a)
	if err != nil {
		return false
	}
	defer fileA.Close()
	fileB, err := os.Open(b)
	if err != nil {
		return false
	}
	defer fileB.Close()
	infoA, errA := fileA.Stat()
	infoB, errB := fileB.Stat()
	if errA != nil || errB != nil || infoA.Size() != infoB.Size() {
		return false
	}
	bufA, bufB := make([]byte, 64<<10), make([]byte, 64<<10)
	for {
		n, errA := io.ReadFull(fileA, bufA)
		m, errB := io.ReadFull(fileB, bufB)
		if !bytes.Equal(bufA[:n], bufB[:m]) {
			return false
		}
		if errA != nil || errB != nil {
			ended := func(err error) bool { return err == io.EOF || err == io.ErrUnexpectedEOF }
			return ended(errA) && ended(errB)
		}
	}
}

// savedPhotos lists the photos that are in selected/. A file an opened folder
// came with there counts only while it is the same as the photo of its name:
// saving and editing leave it alone, so it may be another picture, or the photo
// without its edits, and calling that saved would let it be used by mistake.
func savedPhotos(directory string) ([]string, error) {
	dir, err := safePhotoPath(directory)
	if err != nil {
		return nil, err
	}
	names, err := listPhotoFiles(filepath.Join(dir, "selected"))
	if err != nil {
		return nil, err
	}
	saved := []string{}
	for _, name := range names {
		photo, selected := filepath.Join(dir, name), filepath.Join(dir, "selected", name)
		if !keepsOwnSelected(directory, photo, selected) || sameContents(photo, selected) {
			saved = append(saved, name)
		}
	}
	return saved, nil
}

// ownsBackup reports whether unedited/photo is a backup the app made. In a
// session nothing else writes there. A folder may have come with an unedited/ of
// the user's making, so there it takes a record of the edit to say so.
func ownsBackup(directory, photo string) bool {
	if !isFolderID(directory) {
		return true
	}
	editsMu.Lock()
	defer editsMu.Unlock()
	_, ok := readEdits(directory)[photo]
	return ok
}

// checkFolderBackup refuses to rewrite a photo in an opened folder when what is
// in unedited/ is not the original of the photo as it stands: a file of the
// user's own, or the original of a photo since replaced by another program.
// Rendering from it would overwrite a photo there is no other copy of.
func checkFolderBackup(directory, photo, photoPath, originalPath string) error {
	if !isFolderID(directory) {
		return nil
	}
	if _, err := os.Stat(originalPath); err != nil {
		return nil // nothing there to mistake for it
	}
	editsMu.Lock()
	edit, recorded := readEdits(directory)[photo]
	editsMu.Unlock()
	if !recorded {
		return failEdit(http.StatusConflict, fmt.Sprintf(
			"This folder already has its own %s/%s, which is where the original would be kept. Move or rename that file first.", uneditedDirName, photo))
	}
	if edit.Rendered == "" {
		return nil
	}
	data, err := os.ReadFile(photoPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return failEdit(http.StatusInternalServerError, "Failed to read the photo")
	}
	if contentSum(data) != edit.Rendered {
		return failEdit(http.StatusConflict, fmt.Sprintf(
			"%s was changed by another program since it was edited here, so %s/%s is no longer its original. Move or rename that file first.", photo, uneditedDirName, photo))
	}
	return nil
}

func contentSum(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// revalidate has the browser ask for an opened folder's file again each time it
// is shown, rather than guess how long its copy is good for: from the date of a
// photo taken last year that guess is weeks, edits and replacements included.
// The tag tells a replacement by an older photo apart, which a date alone cannot.
func revalidate(w http.ResponseWriter, directory, path string) {
	if !isFolderID(directory) {
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	if info, err := os.Stat(path); err == nil {
		w.Header().Set("ETag", fmt.Sprintf(`"%x-%x"`, info.ModTime().UnixNano(), info.Size()))
	}
}

// localOnly guards the endpoints that take any path on this machine. The web UI
// itself is offered to the LAN and to any page's scripts; these answer only a
// browser on this machine showing a page served from it. Checking the Host as
// well as the Origin is what stops DNS rebinding, since a same-origin GET
// carries no Origin.
func localOnly(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if name, _, err := net.SplitHostPort(host); err == nil {
			host = name
		}
		origin := r.Header.Get("Origin")
		if !isLoopbackRequest(r) || !isLocalHostname(strings.Trim(host, "[]")) || !allowedMCPOrigin(origin) {
			writeJSONError(w, http.StatusForbidden,
				"Folders can only be opened from the computer Camera Rip runs on, at http://localhost. Elsewhere, start it with -folder.")
			return
		}
		if origin != "" {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
			w.Header().Set("Vary", "Origin")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusOK)
			return
		}
		h(w, r)
	}
}

// openFolderHandler opens the folder at {path} and answers with the name to
// use for it and the directory list it now appears in.
func openFolderHandler(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path string `json:"path"`
	}
	if !decodePost(w, r, &req) {
		return
	}
	name, err := openFolder(req.Path)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	replyWithDirectories(w, name)
}

// closeFolderHandler takes {directory}, an opened folder's id, off the list.
func closeFolderHandler(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Directory string `json:"directory"`
	}
	if !decodePost(w, r, &req) {
		return
	}
	if !isFolderID(req.Directory) {
		writeJSONError(w, http.StatusBadRequest, "Only an opened folder can be closed")
		return
	}
	if err := closeFolder(req.Directory); err != nil {
		log.Printf("Failed to close folder %s: %v", req.Directory, err)
		writeJSONError(w, http.StatusInternalServerError, "Failed to close the folder")
		return
	}
	replyWithDirectories(w, "")
}

func decodePost(w http.ResponseWriter, r *http.Request, v interface{}) bool {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return false
	}
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		writeJSONError(w, http.StatusBadRequest, "Invalid request body")
		return false
	}
	return true
}

func replyWithDirectories(w http.ResponseWriter, directory string) {
	dirs, err := allDirectories()
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "Failed to read photo base directory")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{"directory": directory, "directories": dirs})
}

// browseFoldersHandler lists the folders inside ?path=, for picking one to
// open. Without a path it starts in ~/Pictures, or the home folder.
func browseFoldersHandler(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Query().Get("path")
	if path == "" {
		path = "~/Pictures"
		if _, err := resolveFolder(path); err != nil {
			path = "~"
		}
	}
	dir, err := resolveFolder(path)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("cannot read %s: %v", path, err))
		return
	}

	type subfolder struct {
		Name string `json:"name"`
		Path string `json:"path"`
	}
	folders := []subfolder{}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		full := filepath.Join(dir, entry.Name())
		// Stat rather than the entry's own type, so a link to a folder counts.
		if info, err := os.Stat(full); err == nil && info.IsDir() {
			folders = append(folders, subfolder{Name: entry.Name(), Path: full})
		}
	}
	sort.Slice(folders, func(i, j int) bool {
		return strings.ToLower(folders[i].Name) < strings.ToLower(folders[j].Name)
	})

	parent := filepath.Dir(dir)
	if parent == dir {
		parent = ""
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"path":        dir,
		"parent":      parent,
		"folders":     folders,
		"photo_count": countPhotoFiles(dir),
	})
}
