package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
)

// Saving a photo to selected/ moves it there and leaves a symlink where it was,
// so a session never holds the same bytes twice while everything that reads the
// session folder still finds the photo under its own name.

// relocateMu keeps two overlapping saves from moving the same file at once.
var relocateMu sync.Mutex

// errNoLink is what moveAndLink returns when the file could be moved but not
// linked, which is how a FAT or exFAT drive answers. There is no falling back to
// a copy: an edit made after saving would leave it behind, out of date.
var errNoLink = errors.New("the drive may not support symbolic links, which FAT and exFAT ones don't")

// symlink is a variable so tests can stand in for such a drive.
var symlink = os.Symlink

// moveAndLink moves the file at src to dst and leaves a relative symlink to it
// behind, replacing whatever dst held. It does nothing when the two are already
// one file, so repeating it is safe. When src is itself a link, the real file
// moves and its old place becomes the next link in the chain.
func moveAndLink(src, dst string) error {
	relocateMu.Lock()
	defer relocateMu.Unlock()

	srcInfo, err := os.Stat(src)
	if err != nil {
		return err
	}
	if !srcInfo.Mode().IsRegular() {
		return fmt.Errorf("%s is not a regular file", src)
	}
	if dstInfo, err := os.Stat(dst); err == nil && os.SameFile(srcInfo, dstInfo) {
		return nil
	}

	// A relative link is read from the folder it really sits in, so both ends
	// are resolved before working out the path between them. Being relative is
	// what lets the session be renamed or the library moved.
	from, err := filepath.EvalSymlinks(src)
	if err != nil {
		return err
	}
	dstDir, err := filepath.EvalSymlinks(filepath.Dir(dst))
	if err != nil {
		return err
	}
	to := filepath.Join(dstDir, filepath.Base(dst))
	link, err := filepath.Rel(filepath.Dir(from), to)
	if err != nil {
		return err
	}

	if err := os.Rename(from, to); err != nil {
		return err
	}
	if err := symlink(link, from); err != nil {
		if undo := os.Rename(to, from); undo != nil {
			log.Printf("Could not move %s back to %s: %v", to, from, undo)
		}
		return fmt.Errorf("%w: %w", errNoLink, err)
	}
	return nil
}

// failureReason is what to add to a message about files that could not be moved:
// something the user can act on, or nothing if the log is all there is.
func failureReason(err error) string {
	if errors.Is(err, errNoLink) {
		return ": " + errNoLink.Error()
	}
	return ""
}

// isDanglingLink reports whether path is a symlink whose file is gone, which is
// what the session keeps when a photo is deleted from selected/ by hand.
func isDanglingLink(path string) bool {
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSymlink == 0 {
		return false
	}
	_, err = os.Stat(path)
	return errors.Is(err, os.ErrNotExist)
}

// exportRaw puts the raw file for a photo in rawDestDir. One already imported
// into the session is moved and linked; otherwise it is copied off the card.
// found is false when neither has it, or when there is no card to look on.
func exportRaw(directory, sessionDir, rawDestDir, baseName, usbMountPoint string) (found bool, err error) {
	for _, b := range supportedBrands {
		imported := filepath.Join(sessionDir, baseName+b.rawExt)
		if _, err := os.Stat(imported); err == nil {
			if err := ownPhoto(directory, imported); err != nil {
				return true, err
			}
			return true, moveAndLink(imported, filepath.Join(rawDestDir, baseName+b.rawExt))
		}
	}
	if usbMountPoint == "" {
		return false, nil
	}
	prefix, originalBaseName := splitPrefixedFilename(baseName)
	cardPath, rawExt, ok := findRawForJPG(usbMountPoint, prefix, originalBaseName)
	if !ok {
		return false, nil
	}
	return true, copyFile(cardPath, filepath.Join(rawDestDir, baseName+rawExt))
}
